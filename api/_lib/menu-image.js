const crypto = require('crypto');

const FIREBASE_PROJECT_ID = process.env.FIREBASE_PROJECT_ID || 'hungry-birds-3e16f';
const MAX_IMAGE_BYTES = 2 * 1024 * 1024;
const MENU_IMAGE_FIELDS = [
  'imageUrl',
  'img',
  'image',
  'photoURL',
  'showOnWebsite',
  'active',
  'isActive',
  'available',
  'isAvailable',
  'published',
  'isPublished',
];

function isValidMenuDocId(id) {
  return typeof id === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(id);
}

function isValidVersionToken(v) {
  return v == null || v === '' || (typeof v === 'string' && /^[A-Za-z0-9._:-]{1,40}$/.test(v));
}

function parseRasterDataUrl(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  const match = /^data:(image\/(?:jpeg|jpg|png|webp|gif));base64,([A-Za-z0-9+/=\s]+)$/i.exec(trimmed);
  if (!match) return null;

  const normalizedMime = match[1].toLowerCase() === 'image/jpg' ? 'image/jpeg' : match[1].toLowerCase();
  const cleanB64 = match[2].replace(/\s+/g, '');
  if (!cleanB64) return null;

  const buffer = Buffer.from(cleanB64, 'base64');
  if (!buffer.length || buffer.length > MAX_IMAGE_BYTES) {
    return null;
  }

  return {
    contentType: normalizedMime,
    buffer,
  };
}

function isSafeExternalImageUrl(raw) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed || /[\s\u0000-\u001f]/.test(trimmed)) return '';
  if (!/^https:\/\//i.test(trimmed)) return '';
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'https:' ? parsed.toString() : '';
  } catch {
    return '';
  }
}

function computeImageEtag(buffer) {
  return `"${crypto.createHash('sha256').update(buffer).digest('hex').slice(0, 24)}"`;
}

function matchesIfNoneMatch(headerValue, etag) {
  if (!headerValue || !etag) return false;
  return String(headerValue)
    .split(',')
    .map((part) => part.trim().replace(/^W\//i, ''))
    .some((candidate) => candidate === '*' || candidate === etag);
}

function isHiddenMenuFields(fields) {
  if (!fields || typeof fields !== 'object') return false;
  const flagKeys = [
    'showOnWebsite',
    'active',
    'isActive',
    'available',
    'isAvailable',
    'published',
    'isPublished',
  ];
  return flagKeys.some((key) => fields[key] && fields[key].booleanValue === false);
}

function extractRawImageFromFields(fields) {
  if (!fields || typeof fields !== 'object') return '';
  for (const key of ['imageUrl', 'img', 'image', 'photoURL']) {
    const val = fields[key] && fields[key].stringValue;
    if (typeof val === 'string' && val.trim()) {
      return val.trim();
    }
  }
  return '';
}

async function fetchMenuImageFields(
  docId,
  {
    fetchImpl = globalThis.fetch,
    projectId = FIREBASE_PROJECT_ID,
    timeoutMs = 8000,
  } = {}
) {
  if (typeof fetchImpl !== 'function') {
    const err = new Error('Fetch implementation is unavailable.');
    err.code = 'UPSTREAM_ERROR';
    throw err;
  }

  const params = new URLSearchParams();
  for (const field of MENU_IMAGE_FIELDS) {
    params.append('mask.fieldPaths', field);
  }
  const url = `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/databases/(default)/documents/menu/${encodeURIComponent(docId)}?${params.toString()}`;

  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;

  let response;
  try {
    response = await fetchImpl(url, {
      method: 'GET',
      cache: 'no-store',
      signal: controller ? controller.signal : undefined,
    });
  } catch (networkError) {
    const err = new Error(networkError?.message || 'Upstream fetch failed.');
    err.code = 'UPSTREAM_ERROR';
    throw err;
  } finally {
    if (timer) clearTimeout(timer);
  }

  if (response.status === 404) {
    return { status: 404, fields: null };
  }

  if (!response.ok) {
    const err = new Error(`Firestore REST returned ${response.status}`);
    err.code = 'UPSTREAM_ERROR';
    throw err;
  }

  const payload = await response.json();
  return {
    status: 200,
    fields: (payload && payload.fields) || {},
  };
}

module.exports = {
  FIREBASE_PROJECT_ID,
  MAX_IMAGE_BYTES,
  MENU_IMAGE_FIELDS,
  isValidMenuDocId,
  isValidVersionToken,
  parseRasterDataUrl,
  isSafeExternalImageUrl,
  computeImageEtag,
  matchesIfNoneMatch,
  isHiddenMenuFields,
  extractRawImageFromFields,
  fetchMenuImageFields,
};
