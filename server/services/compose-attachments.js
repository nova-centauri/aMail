import crypto from 'node:crypto';
import { load as loadHtml } from 'cheerio';
import { ValidationError } from '../errors.js';

// Gmail refuses a message over 25 MB, counted after base64 (about 4/3 of the
// file plus line breaks). 15 MiB of files is about 21 MB encoded, which leaves
// room for the body and headers.
export const MAX_COMPOSE_ATTACHMENT_BYTES = 15 * 1024 * 1024;
export const MAX_COMPOSE_ATTACHMENT_COUNT = 8;
// Pictures shown inside the message body. They travel as inline parts and are
// counted apart from the files a person attaches, but share the byte budget.
export const MAX_COMPOSE_INLINE_IMAGE_COUNT = 24;
export const MAX_COMPOSE_ATTACHMENT_TOTAL_BYTES = 15 * 1024 * 1024;
export const COMPOSE_ATTACHMENT_LIMIT_LABEL = '15 MB';

const DANGEROUS_TYPES = new Set([
  'text/html',
  'image/svg+xml',
  'application/javascript',
  'text/javascript',
  'application/xhtml+xml',
]);

export function asciiFilename(value) {
  const cleaned = String(value || 'attachment').replace(/[\r\n"]/g, '').replace(/[/\\]/g, '_').slice(0, 180);
  return cleaned || 'attachment';
}

export function safeAttachmentType(type) {
  const normalized = String(type || 'application/octet-stream').split(';', 1)[0].trim().toLowerCase();
  if (DANGEROUS_TYPES.has(normalized)) return 'application/octet-stream';
  return normalized || 'application/octet-stream';
}

function decodeBase64Content(value) {
  const raw = String(value || '').replace(/\s+/g, '');
  if (!raw) return null;
  if (!/^[A-Za-z0-9+/]+=*$/.test(raw) || raw.length % 4 !== 0) return null;
  try {
    const buffer = Buffer.from(raw, 'base64');
    return buffer.length ? buffer : null;
  } catch {
    return null;
  }
}

const CONTENT_ID = /^[A-Za-z0-9!#$%&'*+/=?^_`{|}~.-]+(?:@[A-Za-z0-9.-]+)?$/;

/** A Content-ID without its angle brackets, or null when it is not safe to put in a header or a cid: URL. */
export function safeContentId(value) {
  const id = String(value ?? '').trim().replace(/^<|>$/g, '');
  return id && id.length <= 200 && CONTENT_ID.test(id) ? id : null;
}

export function publicAttachmentMeta(attachment, index = 0) {
  return {
    index: Number.isInteger(attachment?.index) ? attachment.index : index,
    filename: asciiFilename(attachment?.filename || attachment?.name),
    contentType: safeAttachmentType(attachment?.contentType || attachment?.type),
    size: Number(attachment?.size) || 0,
    contentId: safeContentId(attachment?.contentId || attachment?.cid),
  };
}

function assertAttachmentList(raw) {
  if (!Array.isArray(raw)) throw new ValidationError('Attachments must be an array.');
  const inline = raw.filter((item) => safeContentId(item?.contentId || item?.cid)).length;
  if (raw.length - inline > MAX_COMPOSE_ATTACHMENT_COUNT) {
    throw new ValidationError(`Attach at most ${MAX_COMPOSE_ATTACHMENT_COUNT} files.`);
  }
  if (inline > MAX_COMPOSE_INLINE_IMAGE_COUNT) {
    throw new ValidationError(`A message can hold at most ${MAX_COMPOSE_INLINE_IMAGE_COUNT} inline images.`);
  }
}

function contentBuffer(item) {
  return decodeBase64Content(item?.content || item?.data);
}

function attachmentRecord({ index, filename, contentType, size, content, contentId }) {
  const record = { index, filename, contentType, size };
  if (content) record.content = content;
  const cid = safeContentId(contentId);
  if (cid) record.contentId = cid;
  return record;
}

function storedFilename(item) {
  return asciiFilename(item?.filename || item?.name);
}

export function normalizeComposeAttachments(raw) {
  if (raw == null) return [];
  assertAttachmentList(raw);
  let total = 0;
  return raw.map((item, index) => {
    const filename = storedFilename(item);
    const contentType = safeAttachmentType(item?.contentType || item?.type);
    const buffer = contentBuffer(item);
    if (!buffer) throw new ValidationError(`Attachment ${index + 1} is missing file bytes.`);
    if (buffer.length > MAX_COMPOSE_ATTACHMENT_BYTES) {
      throw new ValidationError(`${filename} is larger than ${COMPOSE_ATTACHMENT_LIMIT_LABEL}.`);
    }
    total += buffer.length;
    if (total > MAX_COMPOSE_ATTACHMENT_TOTAL_BYTES) {
      throw new ValidationError(`Attached files together must stay under ${COMPOSE_ATTACHMENT_LIMIT_LABEL}.`);
    }
    return attachmentRecord({
      index,
      filename,
      contentType,
      size: buffer.length,
      content: buffer.toString('base64'),
      contentId: item?.contentId || item?.cid || null,
    });
  });
}

/**
 * Save path for a draft that is already open. New uploads still need bytes.
 * Parts the composer already has — stored compose bytes, or provider metadata
 * that never included bytes — are kept so closing the draft does not fail.
 */
export function mergeDraftAttachments(incoming, existing = []) {
  if (incoming == null) return [];
  assertAttachmentList(incoming);
  const pool = (Array.isArray(existing) ? existing : []).map((item, index) => ({
    item,
    index: Number.isInteger(item?.index) ? item.index : index,
    filename: storedFilename(item),
    used: false,
  }));
  const claimStored = (item, index) => {
    const filename = storedFilename(item);
    const wantedIndex = Number.isInteger(item?.index) ? item.index : index;
    const available = pool.filter((entry) => !entry.used && entry.filename === filename);
    const match = available.find((entry) => entry.index === wantedIndex) || available[0] || null;
    if (match) match.used = true;
    return match?.item || null;
  };
  let uploadedBytes = 0;
  return incoming.map((item, index) => {
    const filename = storedFilename(item);
    const presented = item?.content ?? item?.data;
    const buffer = contentBuffer(item);
    if (presented != null && presented !== '' && !buffer) {
      throw new ValidationError(`Attachment ${index + 1} is missing file bytes.`);
    }
    if (buffer) {
      if (buffer.length > MAX_COMPOSE_ATTACHMENT_BYTES) {
        throw new ValidationError(`${filename} is larger than ${COMPOSE_ATTACHMENT_LIMIT_LABEL}.`);
      }
      uploadedBytes += buffer.length;
      if (uploadedBytes > MAX_COMPOSE_ATTACHMENT_TOTAL_BYTES) {
        throw new ValidationError(`Attached files together must stay under ${COMPOSE_ATTACHMENT_LIMIT_LABEL}.`);
      }
      return attachmentRecord({
        index,
        filename,
        contentType: safeAttachmentType(item?.contentType || item?.type),
        size: buffer.length,
        content: buffer.toString('base64'),
        contentId: item?.contentId || item?.cid || null,
      });
    }
    const stored = claimStored(item, index);
    const storedBuffer = stored ? contentBuffer(stored) : null;
    if (storedBuffer) {
      return attachmentRecord({
        index,
        filename,
        contentType: safeAttachmentType(stored.contentType || item?.contentType || item?.type),
        size: storedBuffer.length,
        content: storedBuffer.toString('base64'),
        contentId: item?.contentId || item?.cid || stored.contentId || stored.cid || null,
      });
    }
    const declared = Number(item?.size ?? stored?.size);
    return attachmentRecord({
      index,
      filename,
      contentType: safeAttachmentType(item?.contentType || item?.type || stored?.contentType),
      size: Number.isFinite(declared) && declared >= 0 ? declared : 0,
      contentId: item?.contentId || item?.cid || stored?.contentId || stored?.cid || null,
    });
  });
}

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

/**
 * Nodemailer attachment list. A file whose Content-ID the body shows becomes
 * an inline part (multipart/related), which is what makes the picture appear
 * in the text for the recipient; every other file is a plain attachment.
 */
export function mailerAttachments(attachments = [], { html = '' } = {}) {
  const shown = referencedContentIds(html);
  return attachments.map((attachment) => {
    const cid = safeContentId(attachment.contentId);
    const inline = Boolean(cid && shown.has(cid.toLowerCase()));
    return {
      filename: attachment.filename,
      contentType: attachment.contentType,
      content: Buffer.from(attachment.content, 'base64'),
      contentDisposition: inline ? 'inline' : 'attachment',
      ...(inline ? { cid } : {}),
    };
  });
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

export function storedAttachmentRecords(attachments = []) {
  return attachments.map((attachment, index) => ({
    index,
    filename: attachment.filename,
    contentType: attachment.contentType,
    size: attachment.size,
    content: attachment.content,
    ...(safeContentId(attachment.contentId) ? { contentId: safeContentId(attachment.contentId) } : {}),
  }));
}

export function attachmentContentBuffer(attachment) {
  if (!attachment?.content) return null;
  try {
    const buffer = Buffer.from(String(attachment.content), 'base64');
    return buffer.length ? buffer : null;
  } catch {
    return null;
  }
}
