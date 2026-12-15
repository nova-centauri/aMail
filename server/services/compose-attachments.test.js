import assert from 'node:assert/strict';
import test from 'node:test';
import {
  mailerAttachments,
  mergeDraftAttachments,
  normalizeComposeAttachments,
  safeContentId,
  storedAttachmentRecords,
} from './compose-attachments.js';
import { inlineDataImages, referencedContentIds } from './inline-images.js';

test('compose attachments accept base64 bytes and reject oversize payloads', () => {
  const content = Buffer.from('hello notes').toString('base64');
  const [attachment] = normalizeComposeAttachments([
    { filename: 'notes.txt', contentType: 'text/plain', content },
  ]);
  assert.equal(attachment.filename, 'notes.txt');
  assert.equal(attachment.size, 11);
  assert.equal(attachment.contentType, 'text/plain');

  assert.throws(
    () => normalizeComposeAttachments([{ filename: 'empty.txt', content: '' }]),
    /missing file bytes/i,
  );
  assert.throws(
    () => normalizeComposeAttachments(Array.from({ length: 9 }, (_, index) => ({
      filename: `file-${index}.txt`,
      content,
    }))),
    /at most 8/i,
  );
});

test('saving an open draft keeps stored bytes and provider metadata', () => {
  const content = Buffer.from('hello notes').toString('base64');
  const [kept] = mergeDraftAttachments(
    [{ filename: 'notes.txt', contentType: 'text/plain', size: 11 }],
    [{ index: 0, filename: 'notes.txt', contentType: 'text/plain', size: 11, content }],
  );
  assert.equal(kept.content, content);
  assert.equal(kept.size, 11);

  const [providerPart] = mergeDraftAttachments(
    [{ filename: 'quote.pdf', contentType: 'application/pdf', size: 4096, contentId: 'part-1' }],
    [{ index: 0, filename: 'quote.pdf', contentType: 'application/pdf', size: 4096, contentId: 'part-1' }],
  );
  assert.equal(providerPart.filename, 'quote.pdf');
  assert.equal(providerPart.size, 4096);
  assert.equal(providerPart.contentId, 'part-1');
  assert.equal(providerPart.content, undefined);

  const [replaced] = mergeDraftAttachments(
    [{ filename: 'notes.txt', contentType: 'text/plain', content }],
    [{ index: 0, filename: 'other.txt', contentType: 'text/plain', size: 4, content: Buffer.from('nope').toString('base64') }],
  );
  assert.equal(replaced.content, content);
  assert.equal(replaced.filename, 'notes.txt');

  assert.throws(
    () => mergeDraftAttachments([{ filename: 'broken.txt', content: '@@@' }]),
    /missing file bytes/i,
  );
});

test('dangerous compose attachment types are stored as octet-stream', () => {
  const content = Buffer.from('<svg></svg>').toString('base64');
  const [attachment] = normalizeComposeAttachments([
    { filename: 'image.svg', contentType: 'image/svg+xml', content },
  ]);
  assert.equal(attachment.contentType, 'application/octet-stream');
});

const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex').toString('base64');
const GIF = Buffer.from('474946383961010001000000002c', 'hex').toString('base64');

test('data: images in a body become inline parts the body points at by Content-ID', () => {
  const html = `<p>Proof:</p><img src="data:image/png;base64,${PNG}" alt="Proof"><img src="data:image/png;base64,${PNG}"><img src="data:image/gif;base64,${GIF}"><img src="https://cdn.example.test/logo.png"><img src="cid:kept@example.test">`;
  const existing = [{ filename: 'quote.pdf', contentType: 'application/pdf', content: Buffer.from('pdf').toString('base64') }];
  const result = inlineDataImages(html, existing);

  assert.equal(result.added, 2, 'the same picture used twice is one part');
  assert.equal(result.attachments.length, 3);
  assert.equal(result.attachments[0], existing[0], 'files already attached are untouched');
  const [png, gif] = result.attachments.slice(1);
  assert.deepEqual([png.contentType, png.filename, png.content], ['image/png', 'image-2.png', PNG]);
  assert.deepEqual([gif.contentType, gif.filename], ['image/gif', 'image-3.gif']);
  assert.doesNotMatch(result.html, /data:image/);
  assert.equal(result.html.split(`cid:${png.contentId}`).length - 1, 2);
  assert.match(result.html, new RegExp(`src="cid:${gif.contentId}"`));
  assert.match(result.html, /alt="Proof"/);
  assert.match(result.html, /src="https:\/\/cdn\.example\.test\/logo\.png"/);
  assert.match(result.html, /src="cid:kept@example\.test"/);

  // Running it again on its own output changes nothing.
  const again = inlineDataImages(result.html, result.attachments);
  assert.equal(again.added, 0);
  assert.equal(again.html, result.html);
  assert.equal(again.attachments, result.attachments);
});

test('only real base64 pictures are moved out of the body', () => {
  const html = '<img src="data:image/svg+xml;base64,PHN2Zz48L3N2Zz4="><img src="data:text/html;base64,PGI+"><p>data:image/png;base64,AAAA in text</p>';
  const result = inlineDataImages(html, []);
  assert.equal(result.added, 0);
  assert.equal(result.html, html);
  assert.deepEqual(inlineDataImages('', null), { html: '', attachments: [], added: 0 });
});

test('a file the body shows is sent inline with its Content-ID; the rest stay attachments', () => {
  const content = Buffer.from('x').toString('base64');
  const attachments = [
    { filename: 'shot.png', contentType: 'image/png', content, contentId: 'Shot@inline.amail' },
    { filename: 'unused.png', contentType: 'image/png', content, contentId: 'unused@inline.amail' },
    { filename: 'quote.pdf', contentType: 'application/pdf', content },
  ];
  const html = '<p>See <img src="cid:shot@inline.amail"></p>';
  assert.deepEqual([...referencedContentIds(html)], ['shot@inline.amail']);
  const mailer = mailerAttachments(attachments, { shownContentIds: referencedContentIds(html) });
  assert.deepEqual(mailer.map((item) => [item.filename, item.contentDisposition, item.cid]), [
    ['shot.png', 'inline', 'Shot@inline.amail'],
    ['unused.png', 'attachment', undefined],
    ['quote.pdf', 'attachment', undefined],
  ]);
  assert.deepEqual(mailerAttachments(attachments).map((item) => item.contentDisposition), ['attachment', 'attachment', 'attachment']);
  assert.deepEqual(storedAttachmentRecords(attachments).map((item) => item.contentId), ['Shot@inline.amail', 'unused@inline.amail', undefined]);
});

test('Content-IDs are kept only when they are safe in a header and a cid: URL', () => {
  assert.equal(safeContentId('<image001.png@01DB1234.5678>'), 'image001.png@01DB1234.5678');
  assert.equal(safeContentId('ii_m3abc'), 'ii_m3abc');
  for (const bad of ['', null, 'two words', 'a"b', 'line\r\nbreak', 'x'.repeat(201), 'a@b@c']) {
    assert.equal(safeContentId(bad), null);
  }
  const [record] = normalizeComposeAttachments([{ filename: 'a.png', content: PNG, contentId: 'bad id' }]);
  assert.equal(record.contentId, undefined);
});

test('inline images are counted apart from attached files', () => {
  const file = (index) => ({ filename: `file-${index}.txt`, content: Buffer.from('f').toString('base64') });
  const image = (index) => ({ filename: `image-${index}.png`, content: PNG, contentId: `img${index}@inline.amail` });
  const mixed = [...Array.from({ length: 8 }, (_, index) => file(index)), ...Array.from({ length: 12 }, (_, index) => image(index))];
  assert.equal(normalizeComposeAttachments(mixed).length, 20);
  assert.throws(() => normalizeComposeAttachments([...mixed, file(9)]), /at most 8 files/i);
  assert.throws(() => normalizeComposeAttachments(Array.from({ length: 25 }, (_, index) => image(index))), /at most 24 inline images/i);
});
