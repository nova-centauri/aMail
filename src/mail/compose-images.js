/*
 * Pictures in the message being written.
 *
 * What is saved and sent ("wire" HTML) names a picture one of two ways:
 *   <img src="cid:ID">        a file of this message, sent as an inline part
 *   <img src="https://…">     a picture hosted elsewhere
 * Neither can be shown as-is: cid: means nothing to a browser, and the page's
 * Content-Security-Policy only lets images load from aMail itself. So the
 * editor shows a local or relayed address and remembers the real one:
 *   <img src="blob:…" data-cid="ID">
 *   <img src="/api/content/remote?token=…" data-remote-src="https://…">
 * prepareComposeHtml goes wire -> editor, serializeComposeHtml goes back.
 */

const ATTACHMENT_PATH = /^\/api\/content\/attachment\?token=[\w.~%-]+$/;
const REMOTE_PATH = /^\/api\/content\/remote\?token=[\w.~%-]+$/;
const IMAGE_TYPE = /^image\/(png|jpeg|gif|webp)$/i;
const NOT_LOADED_ALT = 'Image not loaded';
const MISSING_ALT = 'Inline image';

export const COMPOSE_IMAGE_TYPES = 'image/png,image/jpeg,image/gif,image/webp';

function normalizeCid(value) {
  return String(value || '').trim().replace(/^<|>$/g, '').toLowerCase();
}

function isHttpUrl(value) {
  try {
    const url = new URL(String(value || '').trim());
    return url.protocol === 'http:' || url.protocol === 'https:';
  } catch {
    return false;
  }
}

function isOwnOrigin(value) {
  try {
    return typeof window !== 'undefined' && new URL(String(value || '').trim()).origin === window.location.origin;
  } catch {
    return false;
  }
}

function parse(html) {
  return new DOMParser().parseFromString(String(html || ''), 'text/html');
}

export function isComposeImageFile(file) {
  return Boolean(file && IMAGE_TYPE.test(file.type || ''));
}

export function findInlineAttachment(attachments, cid) {
  const wanted = normalizeCid(cid);
  if (!wanted) return null;
  return (attachments || []).find((item) => normalizeCid(item?.contentId || item?.cid) === wanted) || null;
}

export function bytesToBase64(bytes) {
  let binary = '';
  const chunk = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += chunk) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + chunk));
  }
  return btoa(binary);
}

export function base64ToBytes(value) {
  const binary = atob(String(value || '').replace(/\s+/g, ''));
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

export function newContentId() {
  const random = new Uint8Array(12);
  (globalThis.crypto || window.crypto).getRandomValues(random);
  return `${[...random].map((byte) => byte.toString(16).padStart(2, '0')).join('')}@inline.amail`;
}

/** An address the browser can show for a file whose bytes are in hand. */
export function attachmentObjectUrl(attachment) {
  const type = IMAGE_TYPE.test(attachment?.contentType || '') ? attachment.contentType : 'image/png';
  if (!attachment?.content) return '';
  try {
    if (typeof URL.createObjectURL === 'function') {
      return URL.createObjectURL(new Blob([base64ToBytes(attachment.content)], { type }));
    }
  } catch {
    // Fall through to a data: URL.
  }
  return `data:${type};base64,${attachment.content}`;
}

/** Turn a pasted, dropped or chosen picture into a file of the message. */
export async function inlineImageFromFile(file) {
  const bytes = new Uint8Array(await file.arrayBuffer());
  const extension = (file.type.split('/')[1] || 'png').replace('jpeg', 'jpg');
  return {
    filename: file.name && file.name !== 'image.png' ? file.name : `pasted-image.${extension}`,
    contentType: file.type,
    size: bytes.length,
    content: bytesToBase64(bytes),
    contentId: newContentId(),
    inline: true,
  };
}

/** Which files the body shows; those are drawn in the text, not listed as attachments. */
export function markInlineAttachments(html, attachments = []) {
  const source = String(html || '');
  if (!attachments.length || !/cid:|data-cid/i.test(source)) return attachments;
  const shown = new Set();
  parse(source).querySelectorAll('img').forEach((image) => {
    const match = (image.getAttribute('src') || '').match(/^cid:(.+)$/i);
    const cid = normalizeCid(match?.[1] || image.getAttribute('data-cid'));
    if (cid) shown.add(cid);
  });
  return attachments.map((item) => {
    const cid = normalizeCid(item?.contentId || item?.cid);
    return cid && shown.has(cid) && !item.inline ? { ...item, inline: true } : item;
  });
}

/**
 * Wire (or reader) HTML -> editor HTML.
 * `urlFor(attachment)` returns a showable address for a file of the message.
 * `remoteImages` maps a remote picture's address to its relay path.
 * Remote pictures are shown only when `loadRemote` is set; either way their
 * real address is kept so the message is sent with them intact.
 */
export function prepareComposeHtml(html, { attachments = [], remoteImages = {}, loadRemote = false, urlFor = () => '' } = {}) {
  const source = String(html || '');
  if (!/<img\b/i.test(source)) return source;
  const documentNode = parse(source);
  documentNode.body.querySelectorAll('img').forEach((image) => {
    const src = (image.getAttribute('src') || '').trim();
    const cid = (src.match(/^cid:(.+)$/i)?.[1] || image.getAttribute('data-cid') || '').trim().replace(/^<|>$/g, '');
    if (cid) {
      const attachment = findInlineAttachment(attachments, cid);
      const shown = (attachment && (urlFor(attachment) || attachment.displayUrl)) || (ATTACHMENT_PATH.test(src) ? src : '');
      image.setAttribute('data-cid', cid);
      if (shown) image.setAttribute('src', shown);
      else {
        image.removeAttribute('src');
        if (!image.getAttribute('alt')) image.setAttribute('alt', MISSING_ALT);
      }
      return;
    }
    const remote = image.getAttribute('data-remote-url') || image.getAttribute('data-remote-src') || (isHttpUrl(src) ? src : '');
    if (!remote || !isHttpUrl(remote)) return;
    // Quoted mail from the reader marks known trackers; do not pass them on.
    if (image.getAttribute('data-remote-blocked') === 'tracker') {
      image.remove();
      return;
    }
    const relay = image.getAttribute('data-remote-content') || remoteImages[remote] || (REMOTE_PATH.test(src) ? src : '');
    image.setAttribute('data-remote-src', remote);
    ['data-remote-url', 'data-remote-content', 'data-remote-blocked', 'loading', 'referrerpolicy'].forEach((name) => image.removeAttribute(name));
    if (['Remote image blocked', 'Tracking image blocked'].includes(image.getAttribute('alt'))) image.removeAttribute('alt');
    if (loadRemote && REMOTE_PATH.test(relay)) {
      image.setAttribute('src', relay);
    } else {
      image.removeAttribute('src');
      if (!image.getAttribute('alt')) image.setAttribute('alt', NOT_LOADED_ALT);
    }
  });
  return documentNode.body.innerHTML;
}

/**
 * Editor HTML -> wire HTML, plus the files to send with it. A picture that was
 * deleted from the text takes its file with it. No address that only works
 * inside aMail (blob:, a preview or relay path) is ever left in the result.
 */
export function serializeComposeHtml(html, attachments = []) {
  const list = Array.isArray(attachments) ? attachments : [];
  const source = String(html || '');
  const used = new Set();
  let wire = source;
  if (/<img\b/i.test(source)) {
    const documentNode = parse(source);
    documentNode.body.querySelectorAll('img').forEach((image) => {
      const cid = (image.getAttribute('data-cid') || '').trim();
      const remote = image.getAttribute('data-remote-src') || '';
      const src = (image.getAttribute('src') || '').trim();
      image.removeAttribute('data-cid');
      image.removeAttribute('data-remote-src');
      if (cid) {
        if (findInlineAttachment(list, cid)) {
          image.setAttribute('src', `cid:${cid}`);
          used.add(normalizeCid(cid));
        } else {
          image.removeAttribute('src');
        }
        if (image.getAttribute('alt') === MISSING_ALT) image.removeAttribute('alt');
        return;
      }
      if (remote && isHttpUrl(remote)) {
        image.setAttribute('src', remote);
        if (image.getAttribute('alt') === NOT_LOADED_ALT) image.removeAttribute('alt');
        return;
      }
      // Copying part of a message out of the reader brings its preview and
      // relay addresses along as absolute URLs on this origin.
      if (isOwnOrigin(src) || (!isHttpUrl(src) && !/^data:image\//i.test(src))) image.removeAttribute('src');
    });
    wire = documentNode.body.innerHTML;
  }
  const kept = list.filter((item) => !item.inline || used.has(normalizeCid(item.contentId || item.cid)));
  return {
    html: wire,
    attachments: kept.map(({ inline: _inline, displayUrl: _displayUrl, url: _url, ...rest }) => rest),
  };
}

/**
 * The files the message would be sent with right now: attached files, plus
 * the pictures still in the text. Used for size and count limits, so a
 * picture that was deleted no longer counts. The stored list is left alone:
 * undo can bring the picture back and it needs its file.
 */
export function liveAttachments(html, attachments = []) {
  const list = Array.isArray(attachments) ? attachments : [];
  if (!list.some((item) => item.inline)) return list;
  const shown = new Set();
  parse(html).querySelectorAll('img[data-cid]').forEach((image) => shown.add(normalizeCid(image.getAttribute('data-cid'))));
  return list.filter((item) => !item.inline || shown.has(normalizeCid(item.contentId || item.cid)));
}

/** Quoted mail shows its inline pictures by preview path; these are the ones still to be copied in. */
export function pendingQuotedImages(html, attachments = []) {
  const source = String(html || '');
  if (!/data-cid/i.test(source)) return [];
  const pending = new Map();
  parse(source).querySelectorAll('img[data-cid]').forEach((image) => {
    const cid = image.getAttribute('data-cid') || '';
    const src = image.getAttribute('src') || '';
    if (!cid || findInlineAttachment(attachments, cid) || !ATTACHMENT_PATH.test(src)) return;
    pending.set(normalizeCid(cid), { cid, src });
  });
  return [...pending.values()];
}
