import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import zlib from 'node:zlib';
import { once } from 'node:events';
import express from 'express';
import { hashedAssets, IMMUTABLE_CACHE_CONTROL, preferredEncoding } from './static-assets.js';

const SCRIPT = `export const answer = 42;\n${'console.log("aMail");\n'.repeat(400)}`;

async function serve(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'amail-assets-'));
  fs.mkdirSync(path.join(dir, 'assets'));
  fs.writeFileSync(path.join(dir, 'assets', 'index-abc123.js'), SCRIPT);
  fs.writeFileSync(path.join(dir, 'assets', 'logo-abc123.png'), Buffer.from([1, 2, 3]));
  fs.writeFileSync(path.join(dir, 'secret.js'), 'nope');
  const app = express();
  app.use('/assets', hashedAssets(path.join(dir, 'assets')));
  app.use((_request, response) => response.status(404).end('fell through'));
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const { port } = server.address();
  // Raw http: fetch() would decode the body and hide Content-Encoding details.
  return (requestPath, headers = {}, method = 'GET') => new Promise((resolve, reject) => {
    const request = http.request({ host: '127.0.0.1', port, path: requestPath, method, headers }, (response) => {
      const chunks = [];
      response.on('data', (chunk) => chunks.push(chunk));
      response.on('end', () => resolve({ status: response.statusCode, headers: response.headers, body: Buffer.concat(chunks) }));
    });
    request.on('error', reject);
    request.end();
  });
}

test('preferredEncoding picks brotli, then gzip, and honours q=0', () => {
  assert.equal(preferredEncoding('gzip, deflate, br, zstd'), 'br');
  assert.equal(preferredEncoding('gzip, deflate'), 'gzip');
  assert.equal(preferredEncoding('br;q=0, gzip;q=0.5'), 'gzip');
  assert.equal(preferredEncoding('identity'), null);
  assert.equal(preferredEncoding(undefined), null);
});

test('build scripts are served compressed and cached for good', async (t) => {
  const get = await serve(t);
  const br = await get('/assets/index-abc123.js', { 'accept-encoding': 'gzip, br' });
  assert.equal(br.status, 200);
  assert.equal(br.headers['content-encoding'], 'br');
  assert.equal(br.headers['cache-control'], IMMUTABLE_CACHE_CONTROL);
  assert.equal(br.headers.vary, 'Accept-Encoding');
  assert.match(br.headers['content-type'], /^text\/javascript/);
  assert.equal(zlib.brotliDecompressSync(br.body).toString(), SCRIPT);
  assert.ok(br.body.length < SCRIPT.length / 4);

  const gz = await get('/assets/index-abc123.js', { 'accept-encoding': 'gzip' });
  assert.equal(gz.headers['content-encoding'], 'gzip');
  assert.equal(zlib.gunzipSync(gz.body).toString(), SCRIPT);

  const plain = await get('/assets/index-abc123.js');
  assert.equal(plain.headers['content-encoding'], undefined);
  assert.equal(plain.body.toString(), SCRIPT);

  // Each encoding has its own validator, so a cache never mixes them up.
  assert.notEqual(br.headers.etag, gz.headers.etag);
  const cached = await get('/assets/index-abc123.js', { 'accept-encoding': 'gzip, br', 'if-none-match': br.headers.etag });
  assert.equal(cached.status, 304);
  assert.equal(cached.body.length, 0);

  const head = await get('/assets/index-abc123.js', { 'accept-encoding': 'br' }, 'HEAD');
  assert.equal(head.status, 200);
  assert.equal(head.headers['content-length'], String(br.body.length));
});

test('anything that is not a flat text asset falls through', async (t) => {
  const get = await serve(t);
  for (const requestPath of [
    '/assets/logo-abc123.png',
    '/assets/missing.js',
    '/assets/..%2Fsecret.js',
    '/assets/%2e%2e/secret.js',
    '/assets/nested/index-abc123.js',
    '/assets/%E0%A4%A.js',
  ]) {
    const response = await get(requestPath, { 'accept-encoding': 'br' });
    assert.equal(response.status, 404, requestPath);
    assert.equal(response.headers['content-encoding'], undefined, requestPath);
  }
  const post = await get('/assets/index-abc123.js', {}, 'POST');
  assert.equal(post.status, 404);
});
