const crypto = require('node:crypto');
const {
  MAX_BODY_BYTES,
  OTP_TTL_MS,
  RESEND_COOLDOWN_MS,
  EMAIL_RATE_WINDOW_MS,
  EMAIL_RATE_MAX,
  IP_SEND_WINDOW_MS,
  IP_SEND_MAX,
  isAllowedOrigin,
  getClientIp,
  sendJson,
  readJsonBody,
  normalizeAndValidateEmail,
  isStaticBlockedEmail,
  generateNumericOtp,
  hashEmailKey,
  hashIpKey,
  hashOtpCode,
  parseServiceAccount,
  getGoogleAccessToken,
  firestoreGetDoc,
  firestorePatchDoc,
  lookupFirebaseUserByEmail,
  isFirebaseUserStaffOrAdmin,
  getSmtpConfig,
  sendOtpEmail,
} = require('../_lib/email-otp');

function createSendCodeHandler({
  fetchImpl = globalThis.fetch,
  sendMailImpl = null,
  env = process.env,
  nowFn = () => Date.now(),
  otpGenerator = generateNumericOtp,
} = {}) {
  return async function sendCodeHandler(req, res) {
    if (!req || req.method !== 'POST') {
      return sendJson(res, 405, {
        error: 'METHOD_NOT_ALLOWED',
        message: 'Use POST.',
      });
    }

    if (!isAllowedOrigin(req)) {
      return sendJson(res, 403, {
        error: 'FORBIDDEN_ORIGIN',
        message: 'Cross-origin requests are not allowed.',
      });
    }

    let rawBody;
    try {
      rawBody = await readJsonBody(req, MAX_BODY_BYTES);
    } catch (err) {
      return sendJson(res, 400, {
        error: err?.code === 'TOO_LARGE' ? 'PAYLOAD_TOO_LARGE' : 'INVALID_JSON',
        message: err?.message || 'Invalid JSON body.',
      });
    }

    if (!rawBody || typeof rawBody !== 'object' || Array.isArray(rawBody)) {
      return sendJson(res, 400, {
        error: 'INVALID_REQUEST',
        message: 'Request body must be a JSON object.',
      });
    }

    // Silent honeypot drop for naive form bots
    const honeypot = typeof rawBody.website === 'string'
      ? rawBody.website.trim()
      : typeof rawBody.company === 'string'
        ? rawBody.company.trim()
        : '';
    if (honeypot) {
      return sendJson(res, 200, {
        ok: true,
        expiresInSeconds: Math.round(OTP_TTL_MS / 1000),
        cooldownSeconds: Math.round(RESEND_COOLDOWN_MS / 1000),
      });
    }

    const email = normalizeAndValidateEmail(rawBody.email);
    if (!email) {
      return sendJson(res, 400, {
        error: 'INVALID_EMAIL',
        message: 'Please enter a valid email address.',
      });
    }

    if (isStaticBlockedEmail(email)) {
      return sendJson(res, 403, {
        error: 'ADMIN_USE_PORTAL',
        message: 'Staff and admin accounts must sign in via the Admin Portal.',
      });
    }

    const otpSecret = typeof env.OTP_SECRET === 'string' ? env.OTP_SECRET.trim() : '';
    const serviceAccount = parseServiceAccount(env);
    const smtpConfig = sendMailImpl ? null : getSmtpConfig(env);

    if (otpSecret.length < 16 || !serviceAccount || (!sendMailImpl && !smtpConfig)) {
      return sendJson(res, 503, {
        error: 'AUTH_NOT_CONFIGURED',
        message: 'Email login service is not configured yet.',
      });
    }

    const now = Number(nowFn());
    const clientIp = getClientIp(req);
    const ipHash = hashIpKey(clientIp, otpSecret);
    const emailHash = hashEmailKey(email, otpSecret);
    const ipDocId = `send_ip_${ipHash}`;

    let accessToken;
    let recentIpHits = [];
    let stage = 'oauth';
    try {
      accessToken = await getGoogleAccessToken(serviceAccount, { fetchImpl, now });

      stage = 'ip_rate_limit';
      const ipDoc = await firestoreGetDoc({
        projectId: serviceAccount.projectId,
        collection: 'authRateLimits',
        docId: ipDocId,
        accessToken,
        fetchImpl,
      });

      const rawIpHits = Array.isArray(ipDoc.data?.timestamps) ? ipDoc.data.timestamps : [];
      recentIpHits = rawIpHits
        .map((ts) => Number(ts))
        .filter((ts) => Number.isFinite(ts) && ts > now - IP_SEND_WINDOW_MS)
        .sort((a, b) => a - b);

      if (recentIpHits.length >= IP_SEND_MAX) {
        const oldest = recentIpHits[0] || now;
        const retryAfterSeconds = Math.max(1, Math.ceil((oldest + IP_SEND_WINDOW_MS - now) / 1000));
        if (typeof res.setHeader === 'function') {
          res.setHeader('Retry-After', String(retryAfterSeconds));
        }
        return sendJson(res, 429, {
          error: 'RATE_LIMITED',
          message: 'Too many code requests from this network. Please try again later.',
          retryAfterSeconds,
        });
      }
    } catch (err) {
      console.error('OTP send-code error:', stage, err?.code || '', String(err?.message || '').slice(0, 160));
      return sendJson(res, 502, {
        error: 'AUTH_STORAGE_ERROR',
        stage,
        message: 'Login service temporarily unavailable. Please try again shortly.',
      });
    }

    let previousLastSentAtMs = 0;
    let recentEmailSends = [];
    stage = 'otp_read';
    try {
      const otpDoc = await firestoreGetDoc({
        projectId: serviceAccount.projectId,
        collection: 'authOtps',
        docId: emailHash,
        accessToken,
        fetchImpl,
      });

      previousLastSentAtMs = Number(otpDoc.data?.lastSentAtMs || 0);
      if (previousLastSentAtMs > 0 && now - previousLastSentAtMs < RESEND_COOLDOWN_MS) {
        const retryAfterSeconds = Math.max(
          1,
          Math.ceil((previousLastSentAtMs + RESEND_COOLDOWN_MS - now) / 1000)
        );
        if (typeof res.setHeader === 'function') {
          res.setHeader('Retry-After', String(retryAfterSeconds));
        }
        return sendJson(res, 429, {
          error: 'COOLDOWN_ACTIVE',
          message: `Please wait ${retryAfterSeconds} seconds before requesting a new code.`,
          retryAfterSeconds,
        });
      }

      const rawEmailSends = Array.isArray(otpDoc.data?.sendTimestamps)
        ? otpDoc.data.sendTimestamps
        : [];
      recentEmailSends = rawEmailSends
        .map((ts) => Number(ts))
        .filter((ts) => Number.isFinite(ts) && ts > now - EMAIL_RATE_WINDOW_MS)
        .sort((a, b) => a - b);

      if (recentEmailSends.length >= EMAIL_RATE_MAX) {
        const oldest = recentEmailSends[0] || now;
        const retryAfterSeconds = Math.max(
          1,
          Math.ceil((oldest + EMAIL_RATE_WINDOW_MS - now) / 1000)
        );
        if (typeof res.setHeader === 'function') {
          res.setHeader('Retry-After', String(retryAfterSeconds));
        }
        return sendJson(res, 429, {
          error: 'RATE_LIMITED',
          message: 'Too many login codes sent to this email. Please try again in a few minutes.',
          retryAfterSeconds,
        });
      }

      stage = 'auth_lookup';
      const existingUser = await lookupFirebaseUserByEmail({
        projectId: serviceAccount.projectId,
        email,
        accessToken,
        fetchImpl,
      });

      if (existingUser) {
        stage = 'staff_check';
        const blockedStaff = await isFirebaseUserStaffOrAdmin({
          projectId: serviceAccount.projectId,
          userRecord: existingUser,
          accessToken,
          fetchImpl,
        });
        if (blockedStaff) {
          return sendJson(res, 403, {
            error: 'ADMIN_USE_PORTAL',
            message: 'Staff and admin accounts must sign in via the Admin Portal.',
          });
        }
      }
    } catch (err) {
      console.error('OTP send-code error:', stage, err?.code || '', String(err?.message || '').slice(0, 160));
      return sendJson(res, 502, {
        error: 'AUTH_STORAGE_ERROR',
        stage,
        message: 'Login service temporarily unavailable. Please try again shortly.',
      });
    }

    const code = String(otpGenerator()).trim();
    const salt = crypto.randomBytes(16).toString('hex');
    const codeHash = hashOtpCode(email, code, salt, otpSecret);

    const nextOtpData = {
      emailHash,
      codeHash,
      salt,
      createdAtMs: now,
      expiresAtMs: now + OTP_TTL_MS,
      attempts: 0,
      consumed: false,
      lastSentAtMs: now,
      sendTimestamps: [...recentEmailSends, now],
    };

    stage = 'otp_write';
    try {
      const [otpSave, ipSave] = await Promise.all([
        firestorePatchDoc({
          projectId: serviceAccount.projectId,
          collection: 'authOtps',
          docId: emailHash,
          data: nextOtpData,
          accessToken,
          fetchImpl,
        }),
        firestorePatchDoc({
          projectId: serviceAccount.projectId,
          collection: 'authRateLimits',
          docId: ipDocId,
          data: {
            timestamps: [...recentIpHits, now],
            updatedAtMs: now,
          },
          accessToken,
          fetchImpl,
        }),
      ]);

      if (!otpSave.ok || !ipSave.ok) {
        console.error('OTP send-code write failed:', otpSave.status, ipSave.status);
        return sendJson(res, 502, {
          error: 'AUTH_STORAGE_ERROR',
          stage,
          message: 'Could not prepare login code. Please try again shortly.',
        });
      }
    } catch (err) {
      console.error('OTP send-code error:', stage, err?.code || '', String(err?.message || '').slice(0, 160));
      return sendJson(res, 502, {
        error: 'AUTH_STORAGE_ERROR',
        stage,
        message: 'Could not prepare login code. Please try again shortly.',
      });
    }

    stage = 'smtp';
    try {
      if (sendMailImpl) {
        await sendMailImpl({ to: email, code, env });
      } else {
        await sendOtpEmail({ smtpConfig, to: email, code });
      }
    } catch (err) {
      console.error('OTP send-code error:', stage, err?.code || '', String(err?.message || '').slice(0, 160));
      // Roll back the email cooldown & OTP hash on SMTP failure so the user can retry.
      try {
        await firestorePatchDoc({
          projectId: serviceAccount.projectId,
          collection: 'authOtps',
          docId: emailHash,
          data: {
            emailHash,
            codeHash: '',
            salt: '',
            createdAtMs: now,
            expiresAtMs: 0,
            attempts: 0,
            consumed: true,
            lastSentAtMs: previousLastSentAtMs,
            sendTimestamps: recentEmailSends,
          },
          accessToken,
          fetchImpl,
        });
      } catch {
        // Ignore rollback failure
      }
      return sendJson(res, 502, {
        error: 'EMAIL_DELIVERY_FAILED',
        stage,
        message: 'Could not send login code right now. Please try again shortly.',
      });
    }

    return sendJson(res, 200, {
      ok: true,
      expiresInSeconds: Math.round(OTP_TTL_MS / 1000),
      cooldownSeconds: Math.round(RESEND_COOLDOWN_MS / 1000),
    });
  };
}

const defaultHandler = createSendCodeHandler();
defaultHandler.createSendCodeHandler = createSendCodeHandler;
module.exports = defaultHandler;
