import { describe, expect, it } from 'vitest';
import {
  liveAttachments,
  markInlineAttachments,
  pendingQuotedImages,
  prepareComposeHtml,
  serializeComposeHtml,
} from './compose-images.js';
import { editorHtmlToStored, storedComposeToEditorHtml } from './signature.js';

const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAA=';
const photo = { filename: 'photo.png', contentType: 'image/png', size: 22, content: PNG, contentId: 'photo@inline.amail' };
const serverOnly = { filename: 'scan.png', contentType: 'image/png', size: 900, contentId: 'ii_abc123', displayUrl: '/api/content/attachment?token=tok.en-1' };
const quote = { filename: 'quote.pdf', contentType: 'application/pdf', size: 3, content: 'cGRm' };
const urlFor = (attachment) => (attachment.content ? `blob:test/${attachment.contentId}` : '');

// Attribute order is not part of the contract; compare what each <img> says.
const images = (html) => [...new DOMParser().parseFromString(html, 'text/html').querySelectorAll('img')]
  .map((image) => Object.fromEntries([...image.attributes].map((attribute) => [attribute.name, attribute.value])));

// What the composer does on open and on save.
const open = (html, options) => storedComposeToEditorHtml(prepareComposeHtml(html, { urlFor, ...options }));
const save = (html, attachments) => serializeComposeHtml(editorHtmlToStored(html, { compose: true }), attachments);

describe('pictures in the composer', () => {
  it('shows a message\'s own pictures and puts cid: back when saving', () => {
    const wire = '<p>Two pictures</p><img src="cid:photo@inline.amail" alt="Photo"><img src="cid:ii_abc123">';
    const attachments = markInlineAttachments(wire, [photo, serverOnly, quote]);
    expect(attachments.map((item) => Boolean(item.inline))).toEqual([true, true, false]);

    const editor = open(wire, { attachments });
    expect(images(editor)).toEqual([
      { src: 'blob:test/photo@inline.amail', alt: 'Photo', 'data-cid': 'photo@inline.amail' },
      { src: '/api/content/attachment?token=tok.en-1', 'data-cid': 'ii_abc123' },
    ]);

    const saved = save(editor, attachments);
    expect(images(saved.html)).toEqual(images(wire));
    expect(saved.html).toContain('<p>Two pictures</p>');
    expect(saved.attachments).toEqual([
      photo,
      { filename: 'scan.png', contentType: 'image/png', size: 900, contentId: 'ii_abc123' },
      quote,
    ]);
  });

  it('drops the file of a picture that was deleted from the text, and keeps ordinary attachments', () => {
    const attachments = markInlineAttachments('<img src="cid:photo@inline.amail">', [photo, quote]);
    const saved = save('<p>No picture any more</p>', attachments);
    expect(saved.html).toBe('<p>No picture any more</p>');
    expect(saved.attachments).toEqual([quote]);
  });

  it('keeps a remote picture\'s real address whether or not it is shown', () => {
    const wire = '<p>Catalogue</p><img src="https://cdn.example.test/a.png" alt="Cover">';
    const remoteImages = { 'https://cdn.example.test/a.png': '/api/content/remote?token=relay-1' };

    const hidden = open(wire, { remoteImages, loadRemote: false });
    expect(images(hidden)).toEqual([{ alt: 'Cover', 'data-remote-src': 'https://cdn.example.test/a.png' }]);
    expect(images(save(hidden, []).html)).toEqual(images(wire));

    const shown = open(wire, { remoteImages, loadRemote: true });
    expect(images(shown)).toEqual([{ src: '/api/content/remote?token=relay-1', alt: 'Cover', 'data-remote-src': 'https://cdn.example.test/a.png' }]);
    expect(images(save(shown, []).html)).toEqual(images(wire));

    // No relay address known: the picture cannot be shown but is still sent.
    expect(images(save(open(wire, { loadRemote: true }), []).html)).toEqual(images(wire));
  });

  it('carries quoted mail from the reader: inline pictures to copy in, remote ones kept, trackers dropped', () => {
    const quoted = '<blockquote><img data-cid="logo@sender.example" src="/api/content/attachment?token=abc" alt="Logo">'
      + '<img data-remote-url="https://cdn.example.test/banner.png" data-remote-blocked="image" data-remote-content="/api/content/remote?token=r1" alt="Remote image blocked" loading="lazy" referrerpolicy="no-referrer">'
      + '<img data-remote-url="https://t.example.test/open.gif" data-remote-blocked="tracker" alt="Tracking image blocked"></blockquote>';
    const editor = open(quoted, { loadRemote: true });
    expect(editor).not.toContain('t.example.test');
    expect(editor).toContain('data-remote-src="https://cdn.example.test/banner.png"');
    expect(editor).toContain('src="/api/content/remote?token=r1"');
    expect(pendingQuotedImages(editor, [])).toEqual([{ cid: 'logo@sender.example', src: '/api/content/attachment?token=abc' }]);

    // Before its bytes arrive the quoted picture cannot be sent, so it must not leave a preview address behind.
    const early = save(editor, []);
    expect(early.html).not.toMatch(/api\/content|token=/);
    expect(images(early.html)).toEqual([{ alt: 'Logo' }, { src: 'https://cdn.example.test/banner.png' }]);

    const copied = [{ filename: 'image-1.png', contentType: 'image/png', size: 22, content: PNG, contentId: 'logo@sender.example', inline: true }];
    expect(pendingQuotedImages(editor, copied)).toEqual([]);
    const later = save(editor, copied);
    expect(images(later.html)[0]).toEqual({ src: 'cid:logo@sender.example', alt: 'Logo' });
    expect(later.attachments).toEqual([{ filename: 'image-1.png', contentType: 'image/png', size: 22, content: PNG, contentId: 'logo@sender.example' }]);
  });

  it('never sends an address that only works inside aMail', () => {
    const copiedFromReader = `${window.location.origin}/api/content/remote?token=x`;
    const saved = save(`<img src="blob:https://mail.example.test/1"><img src="/api/content/remote?token=x"><img src="${copiedFromReader}"><img src="https://ok.example.test/a.png"><img src="data:image/png;base64,AAAA">`, []);
    expect(saved.html).toBe('<img><img><img><img src="https://ok.example.test/a.png"><img src="data:image/png;base64,AAAA">');
  });

  it('leaves script and handlers out of the editor', () => {
    const editor = open('<img src="cid:photo@inline.amail" onerror="alert(1)" data-cid="x y"><script>alert(1)</script><img src="javascript:alert(1)">', { attachments: [photo] });
    expect(editor).not.toMatch(/onerror|script|javascript/);
  });

  it('counts only the pictures still in the text toward the limits, without forgetting the others', () => {
    const second = { ...photo, filename: 'second.png', contentId: 'second@inline.amail', inline: true };
    const all = [{ ...photo, inline: true }, second, quote];
    const editor = '<p>One left</p><img src="blob:test/2" data-cid="second@inline.amail">';
    expect(liveAttachments(editor, all)).toEqual([second, quote]);
    expect(all).toHaveLength(3);
    expect(liveAttachments('<p>None</p>', [quote])).toEqual([quote]);
  });
});
