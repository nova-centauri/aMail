import crypto from 'node:crypto';
import { load as loadHtml } from 'cheerio';
import { safeContentId } from './compose-attachments.js';

/*
 * Pictures inside a message body: which files the HTML shows, and moving
 * data: images out of the HTML into files. Separate from
 * compose-attachments.js because it parses HTML, which the search worker
 * (which imports that module) must not pay for.
 */

/** Content-IDs that an HTML body shows through `<img src="cid:…">`, lower-cased. */
export function referencedContentIds(html) {
  const found = new Set();
  const source = String(html || '');
  if (!/cid:/i.test(source)) return found;
  loadHtml(source, null, false)('img[src]').each((_, image) => {
    const match = String(image.attribs?.src || '').trim().match(/^cid:(.+)$/i);
    const cid = match ? safeContentId(match[1]) : null;
    if (cid) found.add(cid.toLowerCase());
  });
  return found;
}

const DATA_IMAGE = /^data:(image\/(?:png|jpeg|jpg|gif|webp));base64,([A-Za-z0-9+/=\s]+)$/i;
const IMAGE_EXTENSION = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp' };

/**
 * Move `data:` images out of an HTML body into inline attachments and point
 * the `<img>` at them by Content-ID. Gmail and several other clients do not
 * display `data:` images in received mail, so a pasted screenshot or a logo
 * embedded in a signature would otherwise arrive as a broken picture. The same
 * bytes used twice become one part. Images that already use cid:, http(s) or
 * anything else are left alone. Pure: returns new values.
 */
export function inlineDataImages(html, attachments = []) {
  const source = String(html || '');
  const list = Array.isArray(attachments) ? attachments : [];
  if (!/src\s*=\s*["']?\s*data:image\//i.test(source)) return { html: source, attachments: list, added: 0 };
  const $ = loadHtml(source, null, false);
  const byDigest = new Map();
  const added = [];
  $('img[src]').each((_, image) => {
    const match = String(image.attribs.src || '').trim().match(DATA_IMAGE);
    if (!match) return;
    const contentType = match[1].toLowerCase() === 'image/jpg' ? 'image/jpeg' : match[1].toLowerCase();
    const buffer = Buffer.from(match[2].replace(/\s+/g, ''), 'base64');
    if (!buffer.length) return;
    const digest = crypto.createHash('sha256').update(buffer).digest('hex').slice(0, 32);
    let cid = byDigest.get(digest);
    if (!cid) {
      cid = `${digest}@inline.amail`;
      byDigest.set(digest, cid);
      if (!list.some((item) => safeContentId(item?.contentId || item?.cid) === cid)) {
        added.push({
          filename: `image-${list.length + added.length + 1}.${IMAGE_EXTENSION[contentType]}`,
          contentType,
          size: buffer.length,
          content: buffer.toString('base64'),
          contentId: cid,
        });
      }
    }
    image.attribs.src = `cid:${cid}`;
  });
  if (!byDigest.size) return { html: source, attachments: list, added: 0 };
  return { html: $.root().html() || '', attachments: [...list, ...added], added: added.length };
}
