const crypto = require('node:crypto');
const {
  isAllowedOrigin,
  getClientIp,
  parseFirestoreRestValue,
} = require('./gemini-assistant');

const MAX_BODY_BYTES = 8 * 1024;
const OTP_TTL_MS = 10 * 60 * 1000;
const RESEND_COOLDOWN_MS = 60 * 1000;
const MAX_VERIFY_ATTEMPTS = 5;
const EMAIL_RATE_WINDOW_MS = 15 * 60 * 1000;
const EMAIL_RATE_MAX = 3;
const IP_SEND_WINDOW_MS = 60 * 60 * 1000;
const IP_SEND_MAX = 10;
const IP_VERIFY_WINDOW_MS = 15 * 60 * 1000;
const IP_VERIFY_MAX = 30;
const DEFAULT_PROJECT_ID = 'hungry-birds-3e16f';
const ADMIN_EMAILS = ['owner@hungrybirds.com', 'rehan@hungrybirds-pos.local'];
const STAFF_ROLES = new Set(['OWNER', 'MANAGER', 'CASHIER', 'WAITER', 'owner', 'admin']);

const accessTokenCache = new Map();

function sendJson(res, statusCode, payload) {
  if (typeof res.setHeader === 'function') {
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
  }
  if (typeof res.status === 'function' && typeof res.json === 'function') {
    return res.status(statusCode).json(payload);
  }
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(JSON.stringify(payload));
  return undefined;
}

async function readJsonBody(req, maxBytes = MAX_BODY_BYTES) {
  if (req && req.body !== undefined) {
    if (typeof req.body === 'string') {
      if (Buffer.byteLength(req.body, 'utf8') > maxBytes) {
        const err = new Error('Payload too large.');
        err.code = 'TOO_LARGE';
        throw err;
      }
      return JSON.parse(req.body);
    }
    if (typeof req.body === 'object' && req.body !== null) {
      const serialized = JSON.stringify(req.body);
      if (Buffer.byteLength(serialized, 'utf8') > maxBytes) {
        const err = new Error('Payload too large.');
        err.code = 'TOO_LARGE';
        throw err;
      }
      return req.body;
    }
  }

  return new Promise((resolve, reject) => {
    const chunks = [];
    let totalBytes = 0;
    let settled = false;

    req.on('data', (chunk) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      totalBytes += buf.length;
      if (totalBytes > maxBytes) {
        settled = true;
        const err = new Error('Payload too large.');
        err.code = 'TOO_LARGE';
        reject(err);
        return;
      }
      chunks.push(buf);
    });

    req.on('end', () => {
      if (settled) return;
      settled = true;
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch {
        const err = new Error('Malformed JSON body.');
        err.code = 'INVALID_JSON';
        reject(err);
      }
    });

    req.on('error', (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

function normalizeAndValidateEmail(raw) {
  if (typeof raw !== 'string') return null;
  if (/[\r\n\t\0]/.test(raw)) return null;
  const normalized = raw.trim().toLowerCase();
  if (normalized.length < 3 || normalized.length > 254) return null;
  if (!/^[^\s@<>",;\\]+@[^\s@<>",;\\]+\.[^\s@<>",;\\]{2,}$/.test(normalized)) {
    return null;
  }
  return normalized;
}

function isStaticBlockedEmail(email) {
  const normalized = String(email || '').trim().toLowerCase();
  if (!normalized) return false;
  return ADMIN_EMAILS.includes(normalized) || normalized.endsWith('.local');
}

function generateNumericOtp() {
  return crypto.randomInt(0, 1_000_000).toString().padStart(6, '0');
}

function hmacHex(value, secret) {
  return crypto.createHmac('sha256', String(secret)).update(String(value)).digest('hex');
}

function hashEmailKey(email, secret) {
  return hmacHex(`email:${email}`, secret);
}

function hashIpKey(ip, secret) {
  return hmacHex(`ip:${ip}`, secret);
}

function hashOtpCode(email, code, salt, secret) {
  return hmacHex(`otp:${email}:${salt}:${code}`, secret);
}

function safeEqualHex(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  if (!a || !b || a.length !== b.length || a.length % 2 !== 0) return false;
  if (!/^[0-9a-f]+$/i.test(a) || !/^[0-9a-f]+$/i.test(b)) return false;
  const bufA = Buffer.from(a, 'hex');
  const bufB = Buffer.from(b, 'hex');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function normalizePrivateKey(rawKey) {
  let normalized = String(rawKey || '')
    .trim()
    .replace(/^["']|["']$/g, '')
    .replace(/\\r\\n/g, '\n')
    .replace(/\\n/g, '\n')
    .replace(/\r\n?/g, '\n');

  const pemMatch = normalized.match(
    /(-----BEGIN [A-Z0-9 ]+-----)([\s\S]*?)(-----END [A-Z0-9 ]+-----)/
  );
  if (pemMatch) {
    const cleanBody = pemMatch[2].replace(/\s+/g, '');
    const wrappedBody = (cleanBody.match(/.{1,64}/g) || []).join('\n');
    normalized = `${pemMatch[1]}\n${wrappedBody}\n${pemMatch[3]}\n`;
  }

  return normalized;
}

function parseServiceAccount(env = process.env) {
  let parsed = null;
  const rawJson = typeof env.FIREBASE_SERVICE_ACCOUNT_JSON === 'string'
    ? env.FIREBASE_SERVICE_ACCOUNT_JSON.trim()
    : '';

  if (rawJson) {
    try {
      parsed = JSON.parse(rawJson);
    } catch {
      try {
        const decoded = Buffer.from(rawJson, 'base64').toString('utf8').trim();
        if (decoded.startsWith('{')) {
          parsed = JSON.parse(decoded);
        }
      } catch {
        parsed = null;
      }
    }
  }

  const clientEmail = String(
    parsed?.client_email || env.FIREBASE_CLIENT_EMAIL || ''
  ).trim();
  const privateKey = normalizePrivateKey(
    parsed?.private_key || env.FIREBASE_PRIVATE_KEY || ''
  );
  const projectId = String(
    parsed?.project_id || env.FIREBASE_PROJECT_ID || DEFAULT_PROJECT_ID
  ).trim();

  if (!clientEmail || !privateKey || !projectId || !privateKey.includes('PRIVATE KEY')) {
    return null;
  }

  return { clientEmail, privateKey, projectId };
}

function base64UrlEncode(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(String(input), 'utf8');
  return buf
    .toString('base64')
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');
}

function signJwtRs256(payload, privateKey) {
  const header = base64UrlEncode(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const body = base64UrlEncode(JSON.stringify(payload));
  const signingInput = `${header}.${body}`;
  const signer = crypto.createSign('RSA-SHA256');
  signer.update(signingInput);
  signer.end();
  const signature = signer.sign(privateKey);
  return `${signingInput}.${base64UrlEncode(signature)}`;
}

function createFirebaseCustomToken(uid, serviceAccount, nowSec = Math.floor(Date.now() / 1000)) {
  if (!uid || !serviceAccount?.clientEmail || !serviceAccount?.privateKey) {
    throw new Error('Cannot mint Firebase custom token without UID and service account.');
  }
  const payload = {
    iss: serviceAccount.clientEmail,
    sub: serviceAccount.clientEmail,
    aud: 'https://identitytoolkit.googleapis.com/google.identity.identitytoolkit.v1.IdentityToolkit',
    iat: nowSec,
    exp: nowSec + 3600,
    uid: String(uid),
  };
  return signJwtRs256(payload, serviceAccount.privateKey);
}

async function extractHttpErrorSummary(response) {
  try {
    const rawText = await response.text();
    if (!rawText) return String(response.status);
    try {
      const parsed = JSON.parse(rawText);
      const msg =
        parsed?.error?.status ||
        parsed?.error?.message ||
        parsed?.error_description ||
        parsed?.error;
      if (msg) return `${response.status} (${String(msg).slice(0, 120)})`;
    } catch {
      // Plain text error body
    }
    return `${response.status} (${rawText.slice(0, 120)})`;
  } catch {
    return String(response.status);
  }
}

async function getGoogleAccessToken(
  serviceAccount,
  { fetchImpl = globalThis.fetch, now = Date.now() } = {}
) {
  if (typeof fetchImpl !== 'function') {
    throw new Error('Fetch API unavailable.');
  }
  const cacheKey = `${serviceAccount.clientEmail}::${serviceAccount.projectId}`;
  const cached = accessTokenCache.get(cacheKey);
  if (cached && cached.expiresAtMs > now + 120_000) {
    return cached.accessToken;
  }

  const nowSec = Math.floor(now / 1000);
  const assertion = signJwtRs256(
    {
      iss: serviceAccount.clientEmail,
      scope: 'https://www.googleapis.com/auth/cloud-platform',
      aud: 'https://oauth2.googleapis.com/token',
      iat: nowSec,
      exp: nowSec + 3600,
    },
    serviceAccount.privateKey
  );

  const formBody = new URLSearchParams({
    grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
    assertion,
  }).toString();

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  try {
    const response = await fetchImpl('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: formBody,
      signal: controller.signal,
    });
    if (!response.ok) {
      const summary = await extractHttpErrorSummary(response);
      throw new Error(`OAuth token exchange failed: ${summary}.`);
    }
    const data = await response.json();
    if (!data?.access_token) {
      throw new Error('Missing access_token in OAuth response.');
    }
    const expiresInMs = Math.max(60, Number(data.expires_in) || 3600) * 1000;
    accessTokenCache.set(cacheKey, {
      accessToken: data.access_token,
      expiresAtMs: now + expiresInMs,
    });
    return data.access_token;
  } finally {
    clearTimeout(timer);
  }
}

function toFirestoreValue(value) {
  if (value === null || value === undefined) return { nullValue: null };
  if (typeof value === 'boolean') return { booleanValue: value };
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return { nullValue: null };
    return Number.isInteger(value)
      ? { integerValue: String(value) }
      : { doubleValue: value };
  }
  if (typeof value === 'string') return { stringValue: value };
  if (Array.isArray(value)) {
    return {
      arrayValue: {
        values: value.map((entry) => toFirestoreValue(entry)),
      },
    };
  }
  if (typeof value === 'object') {
    return {
      mapValue: {
        fields: toFirestoreFields(value),
      },
    };
  }
  return { stringValue: String(value) };
}

function toFirestoreFields(obj) {
  const fields = {};
  for (const [k, v] of Object.entries(obj || {})) {
    if (v === undefined) continue;
    fields[k] = toFirestoreValue(v);
  }
  return fields;
}

function fromFirestoreDoc(docJson) {
  const out = {};
  for (const [k, v] of Object.entries(docJson?.fields || {})) {
    out[k] = parseFirestoreRestValue(v);
  }
  return {
    fields: out,
    updateTime: docJson?.updateTime || null,
  };
}

function buildFirestoreDocUrl(projectId, collection, docId, expectedUpdateTime = null) {
  const base =
    `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(projectId)}` +
    `/databases/(default)/documents/${encodeURIComponent(collection)}/${encodeURIComponent(docId)}`;
  if (expectedUpdateTime) {
    return `${base}?currentDocument.updateTime=${encodeURIComponent(expectedUpdateTime)}`;
  }
  return base;
}

async function firestoreGetDoc({ projectId, collection, docId, accessToken, fetchImpl = globalThis.fetch }) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  try {
    const url = buildFirestoreDocUrl(projectId, collection, docId);
    const response = await fetchImpl(url, {
      method: 'GET',
      headers: { Authorization: `Bearer ${accessToken}` },
      signal: controller.signal,
    });
    if (response.status === 404) {
      return { exists: false, data: null, updateTime: null };
    }
    if (!response.ok) {
      const summary = await extractHttpErrorSummary(response);
      throw new Error(`Firestore GET ${collection}/${docId} failed: ${summary}.`);
    }
    const json = await response.json();
    const parsed = fromFirestoreDoc(json);
    return { exists: true, data: parsed.fields, updateTime: parsed.updateTime };
  } finally {
    clearTimeout(timer);
  }
}

async function firestorePatchDoc({
  projectId,
  collection,
  docId,
  data,
  accessToken,
  fetchImpl = globalThis.fetch,
  expectedUpdateTime = null,
}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  try {
    const url = buildFirestoreDocUrl(projectId, collection, docId, expectedUpdateTime);
    const response = await fetchImpl(url, {
      method: 'PATCH',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ fields: toFirestoreFields(data) }),
      signal: controller.signal,
    });
    if (response.status === 409) {
      return { ok: false, conflict: true, status: 409 };
    }
    if (!response.ok) {
      let bodyText = '';
      try {
        bodyText = await response.text();
      } catch {
        bodyText = '';
      }
      if (response.status === 400 && /FAILED_PRECONDITION|updateTime/i.test(bodyText)) {
        return { ok: false, conflict: true, status: 400 };
      }
      return { ok: false, conflict: false, status: response.status, error: bodyText.slice(0, 160) };
    }
    const json = await response.json();
    return { ok: true, conflict: false, updateTime: json?.updateTime || null };
  } finally {
    clearTimeout(timer);
  }
}

async function lookupFirebaseUserByEmail({
  projectId,
  email,
  accessToken,
  fetchImpl = globalThis.fetch,
}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  try {
    const url = `https://identitytoolkit.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/accounts:lookup`;
    const response = await fetchImpl(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ email: [email] }),
      signal: controller.signal,
    });
    if (!response.ok) {
      const summary = await extractHttpErrorSummary(response);
      throw new Error(`Identity Toolkit lookup failed: ${summary}.`);
    }
    const data = await response.json();
    const user = Array.isArray(data?.users) ? data.users[0] : null;
    return user || null;
  } finally {
    clearTimeout(timer);
  }
}

async function createFirebaseVerifiedUser({
  projectId,
  email,
  accessToken,
  fetchImpl = globalThis.fetch,
}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  try {
    const url = `https://identitytoolkit.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/accounts`;
    const response = await fetchImpl(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ email, emailVerified: true }),
      signal: controller.signal,
    });
    if (!response.ok) {
      const summary = await extractHttpErrorSummary(response);
      throw new Error(`Identity Toolkit user create failed: ${summary}.`);
    }
    const data = await response.json();
    if (!data?.localId) {
      throw new Error('Identity Toolkit user create missing localId.');
    }
    return data;
  } finally {
    clearTimeout(timer);
  }
}

async function markFirebaseUserVerified({
  projectId,
  uid,
  accessToken,
  fetchImpl = globalThis.fetch,
}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  try {
    const url = `https://identitytoolkit.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/accounts:update`;
    const response = await fetchImpl(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ localId: String(uid), emailVerified: true }),
      signal: controller.signal,
    });
    if (!response.ok) {
      const summary = await extractHttpErrorSummary(response);
      throw new Error(`Identity Toolkit user update failed: ${summary}.`);
    }
    return response.json();
  } finally {
    clearTimeout(timer);
  }
}

async function isFirebaseUserStaffOrAdmin({
  projectId,
  userRecord,
  accessToken,
  fetchImpl = globalThis.fetch,
}) {
  if (!userRecord) return false;
  if (isStaticBlockedEmail(userRecord.email)) return true;

  if (typeof userRecord.customAttributes === 'string' && userRecord.customAttributes.trim()) {
    try {
      const claims = JSON.parse(userRecord.customAttributes);
      if (claims?.admin === true) return true;
    } catch {
      // Ignore malformed customAttributes string
    }
  }

  if (userRecord.localId) {
    const profileDoc = await firestoreGetDoc({
      projectId,
      collection: 'users',
      docId: userRecord.localId,
      accessToken,
      fetchImpl,
    });
    if (profileDoc.exists && profileDoc.data) {
      const role = profileDoc.data.role;
      const isStaffFlag = profileDoc.data.isStaff === true;
      const active = profileDoc.data.active !== false;
      if (active && (isStaffFlag || (typeof role === 'string' && STAFF_ROLES.has(role)))) {
        return true;
      }
    }
  }

  return false;
}

function getSmtpConfig(env = process.env) {
  const host = String(env.SMTP_HOST || '').trim();
  const user = String(env.SMTP_USER || '').trim();
  const pass = String(env.SMTP_PASS || '').trim();
  if (!host || !user || !pass) return null;

  const parsedPort = Number(env.SMTP_PORT);
  const port = Number.isInteger(parsedPort) && parsedPort > 0 ? parsedPort : 465;
  const rawSecure = typeof env.SMTP_SECURE === 'string' ? env.SMTP_SECURE.trim().toLowerCase() : '';
  const secure = rawSecure ? rawSecure === 'true' : port === 465;
  const from = String(env.SMTP_FROM || `Hungry Birds <${user}>`).trim();

  return { host, port, secure, user, pass, from };
}

function buildOtpEmailContent(code, { expiresMinutes = 10 } = {}) {
  const safeCode = String(code || '').trim();
  const subject = `${safeCode} is your Hungry Birds login code`;
  const text = [
    `Your Hungry Birds login code is: ${safeCode}`,
    '',
    `This code expires in ${expiresMinutes} minutes and can only be used once.`,
    'If you did not request this code, you can safely ignore this email.',
  ].join('\n');

  const html = `
    <div style="background-color:#FAF7F2;padding:32px 16px;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;color:#231711;">
      <div style="max-width:460px;margin:0 auto;background:#FFFFFF;border-radius:20px;border:1px solid #EDE2D4;overflow:hidden;box-shadow:0 8px 24px rgba(35,23,17,0.06);">
        <div style="background:#C62822;padding:20px 24px;color:#FFFFFF;">
          <div style="font-size:11px;font-weight:700;letter-spacing:0.18em;text-transform:uppercase;opacity:0.9;">Hungry Birds</div>
          <div style="font-size:20px;font-weight:800;margin-top:4px;">Your Login Code</div>
        </div>
        <div style="padding:28px 24px;">
          <p style="margin:0 0 18px;font-size:15px;line-height:1.5;color:#4B3B33;">
            Enter the 6-digit code below to sign in to your Hungry Birds account:
          </p>
          <div style="background:#FAF7F2;border:1px solid #EDE2D4;border-radius:16px;padding:18px;text-align:center;margin:0 0 20px;">
            <span style="font-family:'SFMono-Regular',Consolas,'Liberation Mono',Menlo,monospace;font-size:32px;font-weight:800;letter-spacing:0.32em;color:#231711;">${safeCode}</span>
          </div>
          <p style="margin:0 0 8px;font-size:13px;line-height:1.5;color:#6E5A4F;">
            This code expires in <strong>${expiresMinutes} minutes</strong> and can only be used once.
          </p>
          <p style="margin:0;font-size:12px;line-height:1.5;color:#8D7B70;">
            If you didn't request this login code, you can safely ignore this email.
          </p>
        </div>
      </div>
    </div>
  `.trim();

  return { subject, text, html };
}

async function sendOtpEmail({ smtpConfig, to, code }) {
  const nodemailer = require('nodemailer');
  const transporter = nodemailer.createTransport({
    host: smtpConfig.host,
    port: smtpConfig.port,
    secure: smtpConfig.secure,
    auth: {
      user: smtpConfig.user,
      pass: smtpConfig.pass,
    },
    connectionTimeout: 10000,
    greetingTimeout: 10000,
    socketTimeout: 12000,
  });

  const content = buildOtpEmailContent(code, { expiresMinutes: Math.round(OTP_TTL_MS / 60_000) });
  return transporter.sendMail({
    from: smtpConfig.from,
    to,
    subject: content.subject,
    text: content.text,
    html: content.html,
  });
}

function clearAccessTokenCache() {
  accessTokenCache.clear();
}

module.exports = {
  MAX_BODY_BYTES,
  OTP_TTL_MS,
  RESEND_COOLDOWN_MS,
  MAX_VERIFY_ATTEMPTS,
  EMAIL_RATE_WINDOW_MS,
  EMAIL_RATE_MAX,
  IP_SEND_WINDOW_MS,
  IP_SEND_MAX,
  IP_VERIFY_WINDOW_MS,
  IP_VERIFY_MAX,
  ADMIN_EMAILS,
  STAFF_ROLES,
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
  safeEqualHex,
  parseServiceAccount,
  createFirebaseCustomToken,
  getGoogleAccessToken,
  toFirestoreValue,
  toFirestoreFields,
  fromFirestoreDoc,
  firestoreGetDoc,
  firestorePatchDoc,
  lookupFirebaseUserByEmail,
  createFirebaseVerifiedUser,
  markFirebaseUserVerified,
  isFirebaseUserStaffOrAdmin,
  getSmtpConfig,
  buildOtpEmailContent,
  sendOtpEmail,
  clearAccessTokenCache,
};
