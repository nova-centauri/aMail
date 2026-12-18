import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { promisify } from 'node:util';

const brotli = promisify(zlib.brotliCompress);
const gzip = promisify(zlib.gzip);

// The build's text assets. Everything else under /assets (fonts, images) is
// already compressed and falls through to express.static.
const TEXT_TYPES = new Map([
  ['.js', 'text/javascript; charset=utf-8'],
  ['.mjs', 'text/javascript; charset=utf-8'],
  ['.css', 'text/css; charset=utf-8'],
  ['.svg', 'image/svg+xml'],
  ['.json', 'application/json; charset=utf-8'],
  ['.map', 'application/json; charset=utf-8'],
]);

// Vite names every file in /assets after its content, so a name never changes
// what it holds and browsers can keep it without asking again.
export const IMMUTABLE_CACHE_CONTROL = 'public, max-age=31536000, immutable';
const MAX_CACHED_VARIANTS = 64;

export function preferredEncoding(header) {
  const accepted = new Map();
  for (const part of String(header || '').toLowerCase().split(',')) {
    const [name, ...params] = part.trim().split(';');
    if (!name) continue;
    const q = params.map((param) => param.trim()).find((param) => param.startsWith('q='));
    const weight = q ? Number.parseFloat(q.slice(2)) : 1;
    accepted.set(name.trim(), Number.isFinite(weight) ? weight : 1);
  }
  if ((accepted.get('br') || 0) > 0) return 'br';
  if ((accepted.get('gzip') || 0) > 0) return 'gzip';
  return null;
}

async function compress(body, encoding) {
  if (encoding === 'br') {
    return brotli(body, {
      params: {
        [zlib.constants.BROTLI_PARAM_MODE]: zlib.constants.BROTLI_MODE_TEXT,
        [zlib.constants.BROTLI_PARAM_QUALITY]: zlib.constants.BROTLI_MAX_QUALITY,
        [zlib.constants.BROTLI_PARAM_SIZE_HINT]: body.length,
      },
    });
  }
  return gzip(body, { level: zlib.constants.Z_BEST_COMPRESSION });
}

/**
 * Serves the build's JS and CSS compressed and cached for good. Only static,
 * public files go through here: API responses are never compressed, so no
 * response mixes mail content with a secret under compression.
 *
 * Each file is compressed once per encoding and kept in memory; the build has
 * a handful of such files.
 */
export function hashedAssets(assetsDir, { immutable = true } = {}) {
  const root = path.resolve(assetsDir);
  const variants = new Map();

  const variantFor = (name, stat, encoding) => {
    const key = `${name}\n${stat.size}\n${stat.mtimeMs}\n${encoding || 'identity'}`;
    let pending = variants.get(key);
    if (!pending) {
      pending = fs.promises.readFile(path.join(root, name))
        .then((body) => (encoding ? compress(body, encoding) : body));
      // A failed read or compression must not be remembered.
      pending.catch(() => variants.delete(key));
      variants.set(key, pending);
      if (variants.size > MAX_CACHED_VARIANTS) variants.delete(variants.keys().next().value);
    }
    return pending;
  };

  return async function serveHashedAsset(request, response, next) {
    if (request.method !== 'GET' && request.method !== 'HEAD') return next();
    let name;
    try {
      name = decodeURIComponent(request.path.replace(/^\/+/, ''));
    } catch {
      return next();
    }
    // The build writes /assets flat. Anything with a separator is not ours.
    if (!name || name !== path.basename(name) || name.startsWith('.')) return next();
    const type = TEXT_TYPES.get(path.extname(name).toLowerCase());
    if (!type) return next();
    let stat;
    try {
      stat = await fs.promises.stat(path.join(root, name));
    } catch {
      return next();
    }
    if (!stat.isFile()) return next();

    const encoding = preferredEncoding(request.headers['accept-encoding']);
    const etag = `W/"${stat.size.toString(16)}-${Math.floor(stat.mtimeMs).toString(16)}${encoding ? `-${encoding}` : ''}"`;
    response.set({
      'Content-Type': type,
      'Cache-Control': immutable ? IMMUTABLE_CACHE_CONTROL : 'public, max-age=0',
      Vary: 'Accept-Encoding',
      ETag: etag,
    });
    if (String(request.headers['if-none-match'] || '').split(',').some((value) => value.trim() === etag)) {
      response.status(304).end();
      return undefined;
    }
    try {
      const body = await variantFor(name, stat, encoding);
      if (encoding) response.set('Content-Encoding', encoding);
      response.set('Content-Length', String(body.length));
      if (request.method === 'HEAD') response.end();
      else response.end(body);
    } catch (error) {
      next(error);
    }
    return undefined;
  };
}
