import { useEffect, useRef, useState } from 'react';
import { api } from '../api.js';
import { formatAttachmentSize } from '../mail/dates.js';
import { parseRecipientList } from '../mail/people.js';
import {
  attachmentObjectUrl,
  bytesToBase64,
  COMPOSE_IMAGE_TYPES,
  findInlineAttachment,
  inlineImageFromFile,
  liveAttachments,
  isComposeImageFile,
  markInlineAttachments,
  pendingQuotedImages,
  prepareComposeHtml,
  serializeComposeHtml,
} from '../mail/compose-images.js';
import { editorHtmlToStored, htmlToPlainText, looksLikeHtml, signaturePreviewHtml, storedComposeToEditorHtml } from '../mail/signature.js';
import { readUiPrefs, writeUiPrefs } from '../storage.js';
import { Icon } from './Icon.jsx';
import { IconButton } from './ui.jsx';
import { RecipientField } from './RecipientField.jsx';
import { SignatureEditor } from './SignatureEditor.jsx';

// Matches the server (server/services/compose-attachments.js): 15 MiB keeps a
// message under Gmail's 25 MB limit once the files are base64-encoded.
export const MAX_COMPOSE_ATTACHMENT_BYTES = 15 * 1024 * 1024;
export const MAX_COMPOSE_ATTACHMENT_COUNT = 8;
export const MAX_COMPOSE_ATTACHMENT_TOTAL_BYTES = 15 * 1024 * 1024;
export const MAX_COMPOSE_INLINE_IMAGE_COUNT = 24;
// A photo straight off a phone is thousands of pixels wide. It is sent whole,
// but shown at a width that fits a message, as other mail clients do.
const INLINE_IMAGE_DISPLAY_WIDTH = 640;

async function naturalImageWidth(src) {
  if (typeof Image === 'undefined') return 0;
  const probe = new Image();
  if (typeof probe.decode !== 'function') return 0;
  probe.src = src;
  try {
    await probe.decode();
    return probe.naturalWidth || 0;
  } catch {
    return 0;
  }
}

async function readFileAsAttachment(file) {
  const buffer = await file.arrayBuffer();
  const bytes = new Uint8Array(buffer);
  let binary = '';
  const chunk = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += chunk) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + chunk));
  }
  return {
    filename: file.name || 'attachment',
    contentType: file.type || 'application/octet-stream',
    size: Number(file.size) || bytes.length,
    content: btoa(binary),
  };
}

// The large writer is the default. Whichever size was picked last is kept, so
// someone who prefers the corner window gets it back on the next message.
function initialExpanded(initialReply) {
  if (typeof initialReply?.expanded === 'boolean') return initialReply.expanded;
  return readUiPrefs().composeExpanded !== false;
}

function sourceHtml(initialReply) {
  return initialReply?.htmlBody || initialReply?.body || '';
}

function initialAttachments(initialReply) {
  return markInlineAttachments(sourceHtml(initialReply), initialReply?.attachments || []);
}

/** The body as the editor shows it: sanitized, with every picture given an address the page may load. */
function initialHtmlBody(initialReply, { attachments, loadRemote, urlFor }) {
  const raw = sourceHtml(initialReply);
  if (!raw) return '';
  if (!looksLikeHtml(raw)) return storedComposeToEditorHtml(raw);
  return storedComposeToEditorHtml(prepareComposeHtml(raw, {
    attachments,
    remoteImages: initialReply?.remoteImages || {},
    loadRemote,
    urlFor,
  }));
}

export function ComposeModal({ account, accounts, contacts = [], isDemo, onClose, onSent, onDraftSaved, onDraftRemoved, initialReply, closing = false, loadRemoteImages = false }) {
  const [to, setTo] = useState(() => parseRecipientList(initialReply?.to || ''));
  const [cc, setCc] = useState(() => parseRecipientList(initialReply?.cc || ''));
  const [bcc, setBcc] = useState(() => parseRecipientList(initialReply?.bcc || ''));
  const [subject, setSubject] = useState(initialReply?.subject || '');
  // Browser addresses for pictures whose bytes are in hand, by Content-ID.
  const imageUrlsRef = useRef(new Map());
  const urlFor = (attachment) => {
    const key = String(attachment?.contentId || '').toLowerCase();
    if (!key || !attachment.content) return '';
    if (!imageUrlsRef.current.has(key)) imageUrlsRef.current.set(key, attachmentObjectUrl(attachment));
    return imageUrlsRef.current.get(key);
  };
  const [attachments, setAttachments] = useState(() => initialAttachments(initialReply));
  const [htmlBody, setHtmlBody] = useState(() => initialHtmlBody(initialReply, { attachments: initialAttachments(initialReply), loadRemote: loadRemoteImages, urlFor }));
  const [extraFields, setExtraFields] = useState(Boolean(initialReply?.cc || initialReply?.bcc));
  const [isMinimized, setIsMinimized] = useState(false);
  const [isExpanded, setIsExpanded] = useState(() => initialExpanded(initialReply));
  // Where the caret starts: the first empty thing the writer has to fill.
  const [focusRecipients] = useState(() => !parseRecipientList(initialReply?.to || '').length);
  const [isSending, setIsSending] = useState(false);
  const [isSavingDraft, setIsSavingDraft] = useState(false);
  const [draftId, setDraftId] = useState(initialReply?.draftId || '');
  const [error, setError] = useState('');
  const [senderId, setSenderId] = useState(initialReply?.accountId || account?.id || accounts[0]?.id || '');
  const toRef = useRef(to);
  const ccRef = useRef(cc);
  const bccRef = useRef(bcc);
  const subjectRef = useRef(subject);
  const htmlBodyRef = useRef(htmlBody);
  const attachmentsRef = useRef(attachments);
  const draftIdRef = useRef(draftId);
  const fileRef = useRef(null);
  const pristineRef = useRef(true);
  const saveDraftRef = useRef(null);
  const closingRef = useRef(closing);
  toRef.current = to;
  ccRef.current = cc;
  bccRef.current = bcc;
  subjectRef.current = subject;
  attachmentsRef.current = attachments;
  draftIdRef.current = draftId;
  closingRef.current = closing;
  useEffect(() => {
    setSenderId((current) => {
      if (accounts.some((item) => item.id === current)) return current;
      if (current && accounts.length === 0) return current;
      return initialReply?.accountId || account?.id || accounts[0]?.id || '';
    });
  }, [account?.id, accounts, initialReply?.accountId]);
  useEffect(() => {
    if (!initialReply || !pristineRef.current) return;
    const nextAttachments = initialAttachments(initialReply);
    const nextHtml = initialHtmlBody(initialReply, { attachments: nextAttachments, loadRemote: loadRemoteImages, urlFor });
    setTo(parseRecipientList(initialReply.to || ''));
    setCc(parseRecipientList(initialReply.cc || ''));
    setBcc(parseRecipientList(initialReply.bcc || ''));
    setSubject(initialReply.subject || '');
    setHtmlBody(nextHtml);
    htmlBodyRef.current = nextHtml;
    attachmentsRef.current = nextAttachments;
    setAttachments(nextAttachments);
    setExtraFields(Boolean(initialReply.cc || initialReply.bcc));
    setDraftId(initialReply.draftId || '');
  }, [initialReply]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => () => {
    for (const url of imageUrlsRef.current.values()) {
      if (url.startsWith('blob:')) URL.revokeObjectURL?.(url);
    }
  }, []);
  const replaceAttachments = (next) => {
    attachmentsRef.current = next;
    setAttachments(next);
  };
  // A reply or forward quotes mail whose inline pictures belong to that mail.
  // They are shown from its preview address; to be sent they must be files of
  // this message, so their bytes are copied in. Saving and sending wait for it.
  const pendingImagesRef = useRef(Promise.resolve());
  const [uncopiedImages, setUncopiedImages] = useState(0);
  useEffect(() => {
    const wanted = pendingQuotedImages(htmlBodyRef.current, attachmentsRef.current);
    if (!wanted.length || isDemo) {
      setUncopiedImages(0);
      return;
    }
    const copy = async ({ cid, src }, position) => {
      try {
        const response = await fetch(src, { credentials: 'same-origin' });
        if (!response.ok) return false;
        const contentType = String(response.headers.get('content-type') || '').split(';', 1)[0].trim().toLowerCase();
        if (!isComposeImageFile({ type: contentType })) return false;
        const bytes = new Uint8Array(await response.arrayBuffer());
        if (!bytes.length || bytes.length > MAX_COMPOSE_ATTACHMENT_BYTES) return false;
        if (findInlineAttachment(attachmentsRef.current, cid)) return true;
        replaceAttachments([...attachmentsRef.current, {
          filename: `image-${position + 1}.${contentType.split('/')[1].replace('jpeg', 'jpg')}`,
          contentType,
          size: bytes.length,
          content: bytesToBase64(bytes),
          contentId: cid,
          inline: true,
        }]);
        return true;
      } catch {
        return false;
      }
    };
    pendingImagesRef.current = (async () => {
      const results = await Promise.all(wanted.map(copy));
      let failed = wanted.filter((_, index) => !results[index]);
      // Preview addresses last a few minutes. A message that sat open longer
      // than that needs new ones before its pictures can be copied.
      if (failed.length && initialReply?.quotedMessageId) {
        try {
          const data = await api(`/messages/${encodeURIComponent(initialReply.quotedMessageId)}/remote-content`, { method: 'POST' });
          const fresh = new Map(pendingQuotedImages(data?.htmlBody || data?.message?.htmlBody || '', [])
            .map((item) => [item.cid.toLowerCase(), item.src]));
          const retried = await Promise.all(failed.map((item, index) => {
            const src = fresh.get(item.cid.toLowerCase());
            return src ? copy({ cid: item.cid, src }, wanted.length + index) : false;
          }));
          failed = failed.filter((_, index) => !retried[index]);
        } catch {
          // Reported below.
        }
      }
      // Said plainly, because the message would otherwise go out without them.
      setUncopiedImages(failed.length);
    })();
  }, [initialReply]); // eslint-disable-line react-hooks/exhaustive-deps
  const onBodyChange = (next) => {
    if (next === htmlBodyRef.current) return;
    htmlBodyRef.current = next;
    pristineRef.current = false;
  };
  const editRecipients = (setter) => (next) => {
    pristineRef.current = false;
    setter(next);
  };
  const senderAccount = accounts.find((item) => item.id === senderId) || account || accounts[0] || null;
  const recipientPayload = (list) => list.map((person) => ({
    name: person.name || '',
    email: person.email,
  }));
  const hasUnsavedContent = () => Boolean(
    toRef.current.length
    || ccRef.current.length
    || bccRef.current.length
    || subjectRef.current.trim()
    || htmlToPlainText(htmlBodyRef.current)
    || /<img\b/i.test(htmlBodyRef.current)
    || attachmentsRef.current.length
    || draftIdRef.current,
  );
  // The body and files as they are saved and sent: pictures named by cid: or
  // their real address, and only the files the message still uses.
  const composeBodies = async () => {
    await pendingImagesRef.current;
    const liveHtml = htmlBodyRef.current;
    const wire = serializeComposeHtml(editorHtmlToStored(liveHtml, { compose: true }), attachmentsRef.current);
    return {
      htmlBody: wire.html,
      textBody: htmlToPlainText(wire.html || liveHtml),
      attachments: wire.attachments,
    };
  };
  const draftPayload = async () => ({
    accountId: senderAccount?.id,
    threadId: initialReply?.threadId || null,
    to: recipientPayload(to),
    cc: recipientPayload(cc),
    bcc: recipientPayload(bcc),
    subject,
    ...(await composeBodies()),
  });
  const saveDraft = async ({ closeAfter = true } = {}) => {
    if (isSending || isSavingDraft) return false;
    if (!hasUnsavedContent() && closeAfter) {
      onClose();
      return true;
    }
    if (!senderAccount?.id) {
      setError('Connect an account before saving this draft.');
      return false;
    }
    setError('');
    setIsSavingDraft(true);
    pristineRef.current = false;
    try {
      const payload = await draftPayload();
      if (isDemo) {
        const localId = draftId || `preview-${Date.now()}`;
        const draft = { id: localId, ...payload, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
        setDraftId(localId);
        onDraftSaved(draft, senderAccount, true);
      } else {
        const result = await api(draftId ? `/drafts/${encodeURIComponent(draftId)}` : '/drafts', { method: draftId ? 'PATCH' : 'POST', body: JSON.stringify(payload) });
        const draft = result?.draft || result;
        setDraftId(draft?.id || draftId);
        onDraftSaved(draft, senderAccount, false);
      }
      if (closeAfter) onClose();
      return true;
    } catch (requestError) {
      setError(requestError.status === 401 || requestError.status === 403 ? 'Unlock aMail before saving this draft.' : `Draft could not be saved. ${requestError.message || 'Check the server connection and try again.'}`);
      return false;
    } finally {
      setIsSavingDraft(false);
    }
  };
  saveDraftRef.current = saveDraft;
  const discardDraft = async () => {
    if (isSending || isSavingDraft) return;
    if (!draftId) { onClose(); return; }
    setIsSavingDraft(true);
    setError('');
    try {
      if (!isDemo) await api(`/drafts/${encodeURIComponent(draftId)}`, { method: 'DELETE' });
      onDraftRemoved(draftId);
      onClose();
    } catch (requestError) {
      setError(`The saved draft could not be discarded. ${requestError.message || 'Try again when the server is available.'}`);
    } finally {
      setIsSavingDraft(false);
    }
  };
  useEffect(() => {
    const handleEscape = (event) => {
      if (event.key !== 'Escape' || closingRef.current) return;
      event.preventDefault();
      event.stopPropagation();
      void saveDraftRef.current?.({ closeAfter: true });
    };
    window.addEventListener('keydown', handleEscape);
    return () => window.removeEventListener('keydown', handleEscape);
  }, []);
  const addFiles = async (fileList) => {
    const files = [...(fileList || [])];
    if (!files.length) return;
    const current = attachmentsRef.current;
    if (current.filter((item) => !item.inline).length + files.length > MAX_COMPOSE_ATTACHMENT_COUNT) {
      setError(`Attach at most ${MAX_COMPOSE_ATTACHMENT_COUNT} files.`);
      return;
    }
    try {
      const next = [...current];
      for (const file of files) {
        if (file.size > MAX_COMPOSE_ATTACHMENT_BYTES) {
          setError(`${file.name || 'A file'} is larger than 15 MB.`);
          return;
        }
        next.push(await readFileAsAttachment(file));
      }
      const total = liveAttachments(htmlBodyRef.current, next).reduce((sum, item) => sum + (Number(item.size) || 0), 0);
      if (total > MAX_COMPOSE_ATTACHMENT_TOTAL_BYTES) {
        setError('Attached files together must stay under 15 MB.');
        return;
      }
      pristineRef.current = false;
      replaceAttachments(next);
      setError('');
    } catch (readError) {
      setError(readError.message || 'The file could not be attached.');
    }
  };
  // A picture pasted, dropped or chosen for the body. It becomes a file of the
  // message, shown where the caret is and sent as an inline part.
  const insertInlineImage = async (file) => {
    if (!isComposeImageFile(file)) {
      setError('Only PNG, JPEG, GIF or WebP pictures can go in the message. Attach other files instead.');
      return null;
    }
    // Limits count what would be sent now, not pictures already deleted from the text.
    const current = liveAttachments(htmlBodyRef.current, attachmentsRef.current);
    if (file.size > MAX_COMPOSE_ATTACHMENT_BYTES) {
      setError(`${file.name || 'That picture'} is larger than 15 MB.`);
      return null;
    }
    if (current.reduce((sum, item) => sum + (Number(item.size) || 0), 0) + file.size > MAX_COMPOSE_ATTACHMENT_TOTAL_BYTES) {
      setError('Pictures and attached files together must stay under 15 MB.');
      return null;
    }
    if (current.filter((item) => item.inline).length >= MAX_COMPOSE_INLINE_IMAGE_COUNT) {
      setError(`A message can hold at most ${MAX_COMPOSE_INLINE_IMAGE_COUNT} pictures.`);
      return null;
    }
    try {
      const attachment = await inlineImageFromFile(file);
      pristineRef.current = false;
      replaceAttachments([...attachmentsRef.current, attachment]);
      setError('');
      const src = urlFor(attachment);
      const natural = await naturalImageWidth(src);
      return { src, cid: attachment.contentId, alt: '', width: natural > INLINE_IMAGE_DISPLAY_WIDTH ? INLINE_IMAGE_DISPLAY_WIDTH : 0 };
    } catch (readError) {
      setError(readError.message || 'The picture could not be added.');
      return null;
    }
  };
  const toggleExpanded = () => {
    const next = isMinimized ? true : !isExpanded;
    setIsExpanded(next);
    setIsMinimized(false);
    writeUiPrefs({ composeExpanded: next });
  };
  const removeAttachment = (attachment) => {
    pristineRef.current = false;
    replaceAttachments(attachmentsRef.current.filter((item) => item !== attachment));
  };
  const onFormKeyDown = (event) => {
    if (event.key !== 'Enter' || event.defaultPrevented) return;
    const target = event.target;
    if (!(target instanceof HTMLInputElement)) return;
    if (target.type === 'submit' || target.type === 'button') return;
    event.preventDefault();
  };
  const send = async (event) => {
    event.preventDefault();
    if (!to.length && !cc.length && !bcc.length) { setError('Add at least one recipient.'); return; }
    if ([...to, ...cc, ...bcc].some((person) => person.valid === false)) {
      setError('Fix or remove the invalid recipient address.');
      return;
    }
    if (!senderAccount?.id && !isDemo) { setError('Connect an account before sending.'); return; }
    setError('');
    setIsSending(true);
    const { htmlBody: nextHtml, textBody, attachments: nextAttachments } = await composeBodies();
    const payload = {
      to: recipientPayload(to),
      cc: recipientPayload(cc),
      bcc: recipientPayload(bcc),
      subject,
      textBody,
      htmlBody: nextHtml,
      accountId: senderAccount?.id,
      attachments: nextAttachments,
      ...(draftId ? { draftId } : {}),
      ...(initialReply?.threadId ? { threadId: initialReply.threadId } : {}),
      ...(initialReply?.replyToMessageId ? { replyToMessageId: initialReply.replyToMessageId } : {}),
    };
    try {
      if (isDemo) {
        if (draftId) onDraftRemoved(draftId);
        onSent(payload, true, senderAccount, null);
        onClose();
        return;
      }
      const result = await api('/messages', { method: 'POST', body: JSON.stringify(payload) });
      if (draftId) onDraftRemoved(draftId);
      onSent(payload, false, senderAccount, result);
      onClose();
    } catch (requestError) {
      const rejectedDelivery = requestError.details?.delivery;
      const rejectedCount = Number(rejectedDelivery?.recipientCount) || 0;
      setError(requestError.status === 401 || requestError.status === 403
        ? 'Unlock aMail before sending. Your message is still open.'
        : rejectedDelivery?.status === 'rejected'
          ? `The provider rejected ${rejectedCount ? `all ${rejectedCount} recipients` : 'all recipients'}. Check the addresses and try again; your message is still open.`
          : 'Could not send this message. Check the connection and try again, or save it as a draft.');
    } finally {
      setIsSending(false);
    }
  };
  return (
    <>
    {isExpanded && !isMinimized && <div className={`compose-scrim ${closing ? 'is-closing' : ''}`} aria-hidden="true" />}
    <div className={`compose-window ${closing ? 'is-closing' : ''} ${isMinimized ? 'is-minimized' : ''} ${isExpanded && !isMinimized ? 'is-expanded' : ''}`} role="dialog" aria-modal="true" aria-label="New message">
      <div className="compose-titlebar">
        <span>{draftId ? 'Draft' : initialReply?.mode === 'reply' || initialReply?.mode === 'reply-all' ? 'Reply' : initialReply?.mode === 'forward' ? 'Forward' : 'New Message'}</span>
        <div>
          <IconButton label={isMinimized ? 'Restore' : 'Minimize'} onClick={() => setIsMinimized((value) => !value)}><Icon name="minimize" size={17} /></IconButton>
          <IconButton label={isExpanded && !isMinimized ? 'Small window' : 'Large window'} onClick={toggleExpanded}><Icon name="expand" size={16} /></IconButton>
          <IconButton label={isSavingDraft ? 'Saving draft' : 'Save and close'} onClick={() => void saveDraft({ closeAfter: true })} disabled={isSending || isSavingDraft}><Icon name="close" size={17} /></IconButton>
        </div>
      </div>
      {!isMinimized && (
        <form className="compose-form email-light" onSubmit={send} onKeyDown={onFormKeyDown}>
          <div className="recipient-line">
            <RecipientField
              label="Recipients"
              values={to}
              onChange={editRecipients(setTo)}
              contacts={contacts}
              placeholder="Recipients"
              autoFocus={focusRecipients}
              extra={<button type="button" onClick={() => setExtraFields((value) => !value)}>{extraFields ? 'Hide' : 'Cc Bcc'}</button>}
            />
          </div>
          {accounts.length > 1 && (
            <div className="recipient-line from-line">
              <span>From</span>
              <select value={senderId} onChange={(event) => setSenderId(event.target.value)} aria-label="Send from account" disabled={Boolean(draftId) || isSending || isSavingDraft} title={draftId ? 'A saved draft stays with its original account' : undefined}>
                {accounts.map((item) => <option key={item.id} value={item.id}>{item.name} &lt;{item.email}&gt;</option>)}
              </select>
            </div>
          )}
          {extraFields && (
            <>
              <div className="recipient-line">
                <RecipientField label="Cc" values={cc} onChange={editRecipients(setCc)} contacts={contacts} placeholder="Cc" />
              </div>
              <div className="recipient-line">
                <RecipientField label="Bcc" values={bcc} onChange={editRecipients(setBcc)} contacts={contacts} placeholder="Bcc" />
              </div>
            </>
          )}
          <div className="recipient-line subject-line"><input value={subject} onChange={(event) => { pristineRef.current = false; setSubject(event.target.value); }} placeholder="Subject" aria-label="Subject" /></div>
          <SignatureEditor
            variant="compose"
            compact
            value={htmlBody}
            onChange={onBodyChange}
            placeholder="Write your message"
            ariaLabel="Message body"
            autoFocus={!focusRecipients}
            onInsertImage={insertInlineImage}
            imageAccept={COMPOSE_IMAGE_TYPES}
          />
          {senderAccount?.signature && (
            <div
              className="signature-preview"
              dangerouslySetInnerHTML={{ __html: signaturePreviewHtml(senderAccount.signature) }}
            />
          )}
          {attachments.some((attachment) => !attachment.inline) && (
            <div className="compose-attachments" aria-label="Attachments">
              {attachments.filter((attachment) => !attachment.inline).map((attachment, index) => (
                <span className="attachment-chip" key={`${attachment.filename}-${index}`}>
                  <Icon name="attachment" size={17} />
                  <span>{attachment.filename || attachment.name || 'Attachment'}</span>
                  <small>{formatAttachmentSize(attachment.size)}</small>
                  <IconButton label={`Remove ${attachment.filename || 'attachment'}`} onClick={() => removeAttachment(attachment)}><Icon name="close" size={14} /></IconButton>
                </span>
              ))}
            </div>
          )}
          {uncopiedImages > 0 && (
            <p className="compose-error" role="status">
              {uncopiedImages === 1 ? 'A picture' : `${uncopiedImages} pictures`} from the quoted message could not be copied and will not be sent. Close this and open the reply again to retry.
            </p>
          )}
          {error && <p className="compose-error" role="alert">{error}</p>}
          <div className="compose-footer">
            <button type="submit" className="send-button" disabled={isSending || isSavingDraft}>{isSending ? 'Sending…' : 'Send'}</button>
            <button type="button" className="save-draft-button" onClick={() => void saveDraft({ closeAfter: false })} disabled={isSending || isSavingDraft}>{isSavingDraft ? 'Saving…' : 'Save draft'}</button>
            <input
              ref={fileRef}
              type="file"
              multiple
              hidden
              aria-label="Choose files to attach"
              onChange={(event) => {
                void addFiles(event.target.files);
                event.target.value = '';
              }}
            />
            <IconButton label="Attach files" onClick={() => fileRef.current?.click()}><Icon name="attachment" /></IconButton>
            <span className="compose-spacer" />
            <IconButton label="Discard draft" onClick={discardDraft} disabled={isSending || isSavingDraft}><Icon name="trash" /></IconButton>
          </div>
        </form>
      )}
    </div>
    </>
  );
}
