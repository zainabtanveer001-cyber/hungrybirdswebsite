const {
  isValidMenuDocId,
  isValidVersionToken,
  parseRasterDataUrl,
  isSafeExternalImageUrl,
  computeImageEtag,
  matchesIfNoneMatch,
  isHiddenMenuFields,
  extractRawImageFromFields,
  fetchMenuImageFields,
} = require('./_lib/menu-image');

function sendWithHeaders(res, statusCode, headers, body = '') {
  if (typeof res.setHeader === 'function') {
    for (const [key, val] of Object.entries(headers)) {
      res.setHeader(key, val);
    }
  }

  if (typeof res.status === 'function' && typeof res.send === 'function') {
    res.status(statusCode);
    if (body === '' || body == null) {
      return typeof res.end === 'function' ? res.end() : res.send('');
    }
    return res.send(body);
  }

  res.writeHead(statusCode, headers);
  return res.end(body);
}

function sendJson(res, statusCode, payload, extraHeaders = {}) {
  return sendWithHeaders(
    res,
    statusCode,
    {
      'Content-Type': 'application/json; charset=utf-8',
      'X-Content-Type-Options': 'nosniff',
      ...extraHeaders,
    },
    JSON.stringify(payload)
  );
}

function parseQueryParams(req) {
  const query = {};
  if (req && req.query && typeof req.query === 'object') {
    if (req.query.id !== undefined) query.id = String(req.query.id);
    if (req.query.v !== undefined) query.v = String(req.query.v);
    if (query.id !== undefined) return query;
  }

  try {
    const parsedUrl = new URL(req?.url || '/', 'http://localhost');
    if (parsedUrl.searchParams.has('id')) query.id = parsedUrl.searchParams.get('id');
    if (parsedUrl.searchParams.has('v')) query.v = parsedUrl.searchParams.get('v');
  } catch {
    // Fall through with empty query params
  }
  return query;
}

async function handleMenuImageRequest(req, res, options = {}) {
  const method = String(req?.method || 'GET').toUpperCase();
  if (method !== 'GET' && method !== 'HEAD') {
    return sendJson(
      res,
      405,
      { error: 'Method not allowed.' },
      { Allow: 'GET, HEAD', 'Cache-Control': 'no-store' }
    );
  }

  const { id, v } = parseQueryParams(req);
  if (!isValidMenuDocId(id) || !isValidVersionToken(v)) {
    return sendJson(
      res,
      400,
      { error: 'Invalid menu image request.' },
      { 'Cache-Control': 'no-store' }
    );
  }

  try {
    const result = await fetchMenuImageFields(id, options);
    if (result.status === 404 || isHiddenMenuFields(result.fields)) {
      return sendJson(
        res,
        404,
        { error: 'Menu image not found.' },
        { 'Cache-Control': 'public, max-age=300, s-maxage=300' }
      );
    }

    const rawImg = extractRawImageFromFields(result.fields);
    if (!rawImg) {
      return sendJson(
        res,
        404,
        { error: 'Menu image not found.' },
        { 'Cache-Control': 'public, max-age=300, s-maxage=300' }
      );
    }

    const raster = parseRasterDataUrl(rawImg);
    if (raster) {
      const etag = computeImageEtag(raster.buffer);
      const cacheHeaders = {
        'Content-Type': raster.contentType,
        ETag: etag,
        'Cache-Control': 'public, max-age=3600, s-maxage=86400, stale-while-revalidate=604800',
        'X-Content-Type-Options': 'nosniff',
      };

      const ifNoneMatch = req?.headers?.['if-none-match'];
      if (matchesIfNoneMatch(ifNoneMatch, etag)) {
        return sendWithHeaders(res, 304, cacheHeaders);
      }

      const headersWithLength = {
        ...cacheHeaders,
        'Content-Length': String(raster.buffer.length),
      };
      if (method === 'HEAD') {
        return sendWithHeaders(res, 200, headersWithLength);
      }
      return sendWithHeaders(res, 200, headersWithLength, raster.buffer);
    }

    const externalUrl = isSafeExternalImageUrl(rawImg);
    if (externalUrl) {
      return sendWithHeaders(res, 302, {
        Location: externalUrl,
        'Cache-Control': 'public, max-age=3600, s-maxage=86400',
        'X-Content-Type-Options': 'nosniff',
      });
    }

    return sendJson(
      res,
      404,
      { error: 'Menu image not found.' },
      { 'Cache-Control': 'public, max-age=300, s-maxage=300' }
    );
  } catch (error) {
    console.error('Menu image endpoint error:', error?.message || error);
    return sendJson(
      res,
      502,
      { error: 'Could not load menu image.' },
      { 'Cache-Control': 'no-store' }
    );
  }
}

module.exports = async function handler(req, res) {
  return handleMenuImageRequest(req, res);
};
module.exports.handleMenuImageRequest = handleMenuImageRequest;
