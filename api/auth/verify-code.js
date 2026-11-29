const {
  MAX_BODY_BYTES,
  MAX_VERIFY_ATTEMPTS,
  IP_VERIFY_WINDOW_MS,
  IP_VERIFY_MAX,
  isAllowedOrigin,
  getClientIp,
  sendJson,
  readJsonBody,
  normalizeAndValidateEmail,
  isStaticBlockedEmail,
  hashEmailKey,
  hashIpKey,
  hashOtpCode,
  safeEqualHex,
  parseServiceAccount,
  createFirebaseCustomToken,
  getGoogleAccessToken,
  firestoreGetDoc,
  firestorePatchDoc,
  lookupFirebaseUserByEmail,
  createFirebaseVerifiedUser,
  markFirebaseUserVerified,
  isFirebaseUserStaffOrAdmin,
} = require('../_lib/email-otp');

function createVerifyCodeHandler({
  fetchImpl = globalThis.fetch,
  env = process.env,
  nowFn = () => Date.now(),
} = {}) {
  return async function verifyCodeHandler(req, res) {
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
        error: 'INVALID_INPUT',
        message: 'Email and 6-digit code are required.',
      });
    }

    const email = normalizeAndValidateEmail(rawBody.email);
    const code = typeof rawBody.code === 'string' ? rawBody.code.trim() : '';
    if (!email || !/^\d{6}$/.test(code)) {
      return sendJson(res, 400, {
        error: 'INVALID_INPUT',
        message: 'Please enter a valid email and 6-digit numeric code.',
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
    if (otpSecret.length < 16 || !serviceAccount) {
      return sendJson(res, 503, {
        error: 'AUTH_NOT_CONFIGURED',
        message: 'Email login service is not configured yet.',
      });
    }

    const now = Number(nowFn());
    const clientIp = getClientIp(req);
    const ipHash = hashIpKey(clientIp, otpSecret);
    const emailHash = hashEmailKey(email, otpSecret);
    const ipDocId = `verify_ip_${ipHash}`;

    let accessToken;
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
      const recentIpHits = rawIpHits
        .map((ts) => Number(ts))
        .filter((ts) => Number.isFinite(ts) && ts > now - IP_VERIFY_WINDOW_MS)
        .sort((a, b) => a - b);

      if (recentIpHits.length >= IP_VERIFY_MAX) {
        const oldest = recentIpHits[0] || now;
        const retryAfterSeconds = Math.max(
          1,
          Math.ceil((oldest + IP_VERIFY_WINDOW_MS - now) / 1000)
        );
        if (typeof res.setHeader === 'function') {
          res.setHeader('Retry-After', String(retryAfterSeconds));
        }
        return sendJson(res, 429, {
          error: 'RATE_LIMITED',
          message: 'Too many verification attempts. Please wait a few minutes and try again.',
          retryAfterSeconds,
        });
      }

      await firestorePatchDoc({
        projectId: serviceAccount.projectId,
        collection: 'authRateLimits',
        docId: ipDocId,
        data: {
          timestamps: [...recentIpHits, now],
          updatedAtMs: now,
        },
        accessToken,
        fetchImpl,
      });
    } catch (err) {
      console.error('OTP verify-code error:', stage, err?.code || '', String(err?.message || '').slice(0, 160));
      return sendJson(res, 502, {
        error: 'AUTH_STORAGE_ERROR',
        stage,
        message: 'Login service temporarily unavailable. Please try again shortly.',
      });
    }

    let otpDoc;
    stage = 'otp_read';
    try {
      otpDoc = await firestoreGetDoc({
        projectId: serviceAccount.projectId,
        collection: 'authOtps',
        docId: emailHash,
        accessToken,
        fetchImpl,
      });
    } catch (err) {
      console.error('OTP verify-code error:', stage, err?.code || '', String(err?.message || '').slice(0, 160));
      return sendJson(res, 502, {
        error: 'AUTH_STORAGE_ERROR',
        stage,
        message: 'Login service temporarily unavailable. Please try again shortly.',
      });
    }

    const record = otpDoc.data;
    if (
      !otpDoc.exists ||
      !record ||
      record.consumed === true ||
      !record.codeHash ||
      typeof record.expiresAtMs !== 'number' ||
      now > record.expiresAtMs
    ) {
      return sendJson(res, 400, {
        error: 'INVALID_OR_EXPIRED_CODE',
        message: 'Invalid or expired login code. Please request a new code.',
      });
    }

    const currentAttempts = Number(record.attempts || 0);
    if (currentAttempts >= MAX_VERIFY_ATTEMPTS) {
      return sendJson(res, 429, {
        error: 'TOO_MANY_ATTEMPTS',
        message: 'Too many wrong attempts. Please request a new code.',
      });
    }

    const expectedHash = hashOtpCode(email, code, String(record.salt || ''), otpSecret);
    if (!safeEqualHex(expectedHash, String(record.codeHash))) {
      const nextAttempts = currentAttempts + 1;
      const locked = nextAttempts >= MAX_VERIFY_ATTEMPTS;
      try {
        await firestorePatchDoc({
          projectId: serviceAccount.projectId,
          collection: 'authOtps',
          docId: emailHash,
          data: {
            ...record,
            attempts: nextAttempts,
            consumed: locked ? true : Boolean(record.consumed),
            codeHash: locked ? '' : record.codeHash,
            salt: locked ? '' : record.salt,
          },
          accessToken,
          fetchImpl,
        });
      } catch {
        // Return verification error even if counter persistence fails
      }

      if (locked) {
        return sendJson(res, 429, {
          error: 'TOO_MANY_ATTEMPTS',
          message: 'Too many wrong attempts. Please request a new code.',
        });
      }

      return sendJson(res, 400, {
        error: 'INVALID_CODE',
        message: `Incorrect code. ${MAX_VERIFY_ATTEMPTS - nextAttempts} attempts left.`,
        remainingAttempts: MAX_VERIFY_ATTEMPTS - nextAttempts,
      });
    }

    stage = 'auth_lookup';
    try {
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
          await firestorePatchDoc({
            projectId: serviceAccount.projectId,
            collection: 'authOtps',
            docId: emailHash,
            data: {
              ...record,
              consumed: true,
              codeHash: '',
              salt: '',
            },
            accessToken,
            fetchImpl,
          });
          return sendJson(res, 403, {
            error: 'ADMIN_USE_PORTAL',
            message: 'Staff and admin accounts must sign in via the Admin Portal.',
          });
        }
      }

      stage = 'otp_consume';
      const consumeRes = await firestorePatchDoc({
        projectId: serviceAccount.projectId,
        collection: 'authOtps',
        docId: emailHash,
        data: {
          ...record,
          consumed: true,
          codeHash: '',
          salt: '',
          consumedAtMs: now,
        },
        accessToken,
        fetchImpl,
        expectedUpdateTime: otpDoc.updateTime,
      });

      if (!consumeRes.ok) {
        return sendJson(res, 400, {
          error: 'INVALID_OR_EXPIRED_CODE',
          message: 'Invalid or expired login code. Please request a new code.',
        });
      }

      stage = 'auth_provision';
      let uid;
      if (existingUser && existingUser.localId) {
        uid = existingUser.localId;
        if (existingUser.emailVerified !== true) {
          await markFirebaseUserVerified({
            projectId: serviceAccount.projectId,
            uid,
            accessToken,
            fetchImpl,
          });
        }
      } else {
        const created = await createFirebaseVerifiedUser({
          projectId: serviceAccount.projectId,
          email,
          accessToken,
          fetchImpl,
        });
        uid = created.localId;
      }

      stage = 'token_sign';
      const customToken = createFirebaseCustomToken(uid, serviceAccount, Math.floor(now / 1000));
      return sendJson(res, 200, {
        ok: true,
        customToken,
        email,
      });
    } catch (err) {
      console.error('OTP verify-code error:', stage, err?.code || '', String(err?.message || '').slice(0, 160));
      return sendJson(res, 502, {
        error: 'AUTH_PROVISION_ERROR',
        stage,
        message: 'Could not complete sign in right now. Please try again shortly.',
      });
    }
  };
}

const defaultHandler = createVerifyCodeHandler();
defaultHandler.createVerifyCodeHandler = createVerifyCodeHandler;
module.exports = defaultHandler;
