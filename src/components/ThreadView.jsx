import { useEffect, useMemo, useRef, useState } from 'react';
import {
  ATTACHMENT_STAGE_CONCURRENCY,
  attachmentDownloadKey,
  beginDownload,
  createDownloadLane,
  fetchAttachmentBlob,
  previewAttachmentDownload,
  runWithConcurrency,
  saveBlob,
  stageableAttachments,
} from '../mail/attachment-download.js';
import { smartCategoryMetadata } from '../mail/classify.js';
import { copyText, messageContextMenu, openThreadContextMenu } from '../mail/context-menu.js';
import { formatAttachmentSize, formatListDate, formatMessageDate } from '../mail/dates.js';
import { sanitizeEmailHtml } from '../mail/html.js';
import { formatRecipients, normalizeMessage, recipientArray } from '../mail/normalize.js';
import { messageTimelineContent } from '../mail/quotes.js';
import { ContextMenu, useContextMenu } from './ContextMenu.jsx';
import { Icon } from './Icon.jsx';
import { Avatar, IconButton } from './ui.jsx';
import { CategoryBadge } from './MailList.jsx';

export function ThreadToolbar({ onBack, onAction, isRead, isAnalyzed = true }) {
  return (
    <div className="thread-toolbar">
      <div className="toolbar-left">
        <IconButton label="Back to inbox" onClick={onBack}><Icon name="back" /></IconButton>
        <span className="toolbar-separator" />
        <IconButton label="Archive" onClick={() => onAction('archive')}><Icon name="archive" /></IconButton>
        <IconButton label="Report spam" onClick={() => onAction('spam')}><Icon name="spam" /></IconButton>
        <IconButton label="Delete" onClick={() => onAction('trash')}><Icon name="trash" /></IconButton>
        <IconButton label={isRead ? 'Mark as unread' : 'Mark as read'} onClick={() => onAction(isRead ? 'unread' : 'read')}><Icon name={isRead ? 'unread' : 'mail'} /></IconButton>
        <IconButton label="Snooze until tomorrow" onClick={() => onAction('snooze')}><Icon name="snooze" /></IconButton>
        <span className="toolbar-separator" />
        <IconButton label={isAnalyzed ? 'Mark as not analyzed' : 'Mark as analyzed by agent'} active={isAnalyzed} onClick={() => onAction(isAnalyzed ? 'unanalyzed' : 'analyzed')} className="analyzed-toggle"><Icon name="sparkles" /></IconButton>
      </div>
    </div>
  );
}

function downloadLabel(progress, sizeLabel) {
  if (!progress) return sizeLabel;
  if (progress.state === 'failed') return 'Failed — try again';
  if (progress.state !== 'downloading') return sizeLabel;
  const total = Number(progress.total) || 0;
  const loaded = Number(progress.loaded) || 0;
  if (total > 0) return `${Math.min(100, Math.round((loaded / total) * 100))}%`;
  return 'Downloading';
}

function AttachmentChip({ attachment, index, progress, onDownload }) {
  const name = attachment.name || 'Attachment';
  const sizeLabel = formatAttachmentSize(attachment.size || attachment.sizeBytes || attachment.bytes);
  const downloading = progress?.state === 'downloading';
  const total = Number(progress?.total) || 0;
  const loaded = Number(progress?.loaded) || 0;
  const percent = total > 0 ? Math.min(1, loaded / total) : 0;
  const canDownload = Boolean(attachment.url || attachment.preview);
  if (!canDownload) {
    return (
      <span className="attachment-chip" title={name}>
        <Icon name="attachment" size={17} />
        <span>{name}</span>
        {sizeLabel && <small>{sizeLabel}</small>}
      </span>
    );
  }
  return (
    <button
      type="button"
      className={`attachment-chip ${downloading ? 'is-downloading is-spinning' : ''} ${progress?.state === 'failed' ? 'is-failed' : ''}`}
      title={name}
      aria-label={downloading ? `Downloading ${name}` : `Download ${name}`}
      aria-busy={downloading}
      disabled={downloading}
      onClick={() => onDownload(attachment, index)}
    >
      <span
        className={`attachment-progress ${downloading && !total ? 'is-indeterminate' : ''}`}
        style={downloading && total ? { transform: `scaleX(${Math.max(percent, 0.08)})` } : undefined}
      />
      <Icon name="attachment" size={17} />
      <span>{name}</span>
      <small>{downloadLabel(progress, sizeLabel)}</small>
    </button>
  );
}

function MessageBody({ message, onLoadRemote, allowPrivateImages, autoLoadImages = false, downloadProgress, onDownloadAttachment }) {
  const timeline = useMemo(() => messageTimelineContent(message), [message.body, message.bodyHtml]);
  const [showQuoted, setShowQuoted] = useState(false);
  useEffect(() => setShowQuoted(false), [message.id]);
  // One attempt per message. While it runs the notice stays out of the way;
  // if it fails the notice comes back with its button, and nothing retries.
  const [autoLoad, setAutoLoad] = useState({ id: '', failed: false });
  useEffect(() => {
    if (!autoLoadImages || !message.remoteContentBlocked || message.remoteContentLoaded) return;
    if (autoLoad.id === message.id) return;
    const id = message.id;
    setAutoLoad({ id, failed: false });
    Promise.resolve(onLoadRemote?.(message, { silent: true }))
      .then((loaded) => { if (loaded === false) setAutoLoad({ id, failed: true }); })
      .catch(() => setAutoLoad({ id, failed: true }));
  }, [autoLoadImages, message.id, message.remoteContentBlocked, message.remoteContentLoaded]); // eslint-disable-line react-hooks/exhaustive-deps
  const awaitingAutoLoad = autoLoadImages && !(autoLoad.id === message.id && autoLoad.failed);
  const displayHtml = showQuoted ? message.bodyHtml : timeline.bodyHtml;
  const displayBody = showQuoted ? message.body : timeline.body;
  const paragraphs = String(displayBody || '').split(/\n\s*\n/).filter(Boolean);
  const safeHtml = useMemo(
    () => sanitizeEmailHtml(displayHtml, Boolean(message.remoteContentLoaded && allowPrivateImages)),
    [displayHtml, message.remoteContentLoaded, allowPrivateImages],
  );
  // Asking for images only issues relay addresses; each picture is fetched
  // afterwards and can still fail (relay down, host refusing). Image errors do
  // not bubble, so they are caught on the way down.
  const bodyRef = useRef(null);
  const [failedImages, setFailedImages] = useState(0);
  useEffect(() => {
    setFailedImages(0);
    const node = bodyRef.current;
    if (!node) return undefined;
    const onError = (event) => {
      const src = event.target?.getAttribute?.('src') || '';
      if (event.target?.tagName === 'IMG' && src.startsWith('/api/content/remote')) setFailedImages((count) => count + 1);
    };
    node.addEventListener('error', onError, true);
    return () => node.removeEventListener('error', onError, true);
  }, [safeHtml]);
  return (
    <div className="message-body">
      {failedImages > 0 && message.remoteContentLoaded && allowPrivateImages && (
        <div className="privacy-notice" role="status">
          <span className="notice-icon"><Icon name="eyeOff" size={18} /></span>
          <div><strong>{failedImages === 1 ? 'An image could not be loaded' : `${failedImages} images could not be loaded`}</strong><span>The aMail server could not fetch it. The rest of the message is unaffected.</span></div>
          <button type="button" onClick={() => onLoadRemote(message)}>Try again</button>
        </div>
      )}
      {message.remoteContentBlocked && (!message.remoteContentLoaded || !allowPrivateImages) && !awaitingAutoLoad && (
        <div className="privacy-notice">
          <span className="notice-icon"><Icon name="eyeOff" size={18} /></span>
          <div><strong>Remote content blocked for your privacy</strong><span>Known tracking pixels stay blocked; other images load through the aMail server, never straight from this browser.</span></div>
          {allowPrivateImages ? (
            <button type="button" onClick={() => onLoadRemote(message)}>Load images</button>
          ) : (
            <span className="private-load-off">Private image loading is off</span>
          )}
        </div>
      )}
      {safeHtml ? (
        <div ref={bodyRef} className="html-email-body" dangerouslySetInnerHTML={{ __html: safeHtml }} />
      ) : paragraphs.length ? paragraphs.map((paragraph, index) => <p key={index}>{paragraph}</p>) : <p className="muted-copy">This message has no plain-text preview.</p>}
      {timeline.stripped && (
        <button type="button" className="quoted-toggle" aria-expanded={showQuoted} onClick={() => setShowQuoted((value) => !value)}>
          {showQuoted ? 'Hide quoted text' : 'Show quoted text'}
        </button>
      )}
      {message.attachments?.length > 0 && (
        <div className="attachments">
          {message.attachments.map((attachment, index) => {
            const key = attachmentDownloadKey(message.id, attachment, index);
            return (
              <AttachmentChip
                key={attachment.id || key}
                attachment={attachment}
                index={index}
                progress={downloadProgress[key]}
                onDownload={(attachment, index) => onDownloadAttachment(message, attachment, index)}
              />
            );
          })}
        </div>
      )}
    </div>
  );
}

function MessageCard({ message, expanded, onToggle, onLoadRemote, onReply, onReplyAll, onForward, onContextMenu, allowPrivateImages, autoLoadImages, downloadProgress, onDownloadAttachment, cardRef }) {
  const from = message.from || {};
  const recipientList = formatRecipients(message.to);
  const canReplyAll = [...recipientArray(message.to), ...recipientArray(message.cc)].length > 1;
  const handleContextMenu = (event) => {
    // The rendered email keeps the browser menu: copying text, opening links,
    // and saving images from mail is what people right-click there for.
    if (event.target.closest('.message-body')) return;
    onContextMenu?.(event, message, { expanded, canReplyAll });
  };
  return (
    <article ref={cardRef} className={`message-card email-light ${expanded ? 'is-expanded' : ''}`} onContextMenu={onContextMenu ? handleContextMenu : undefined}>
      <button type="button" className="message-summary" onClick={onToggle} aria-expanded={expanded}>
        <Avatar person={from} size="md" />
        <span className="message-sender"><strong>{from.name || from.email || 'Unknown sender'}</strong><small>{expanded ? (from.email || '') : message.body?.replace(/\s+/g, ' ').slice(0, 88)}</small></span>
        <time>{expanded ? formatMessageDate(message.timestamp) : formatListDate(message.timestamp)}</time>
        <Icon name="chevronDown" size={18} className={expanded ? 'is-rotated' : ''} />
      </button>
      {expanded && (
        <div className="message-content">
          <div className="message-utilities">
            <span>to {recipientList || 'me'}</span>
            <div>
              <IconButton label="Reply" onClick={() => onReply(message)}><Icon name="reply" size={18} /></IconButton>
              <IconButton label="Forward" onClick={() => onForward(message)}><Icon name="forward" size={18} /></IconButton>
            </div>
          </div>
          <MessageBody message={message} onLoadRemote={onLoadRemote} allowPrivateImages={allowPrivateImages} autoLoadImages={autoLoadImages} downloadProgress={downloadProgress} onDownloadAttachment={onDownloadAttachment} />
          <div className="message-reply-actions">
            <button type="button" className="secondary-button" onClick={() => onReply(message)}><Icon name="reply" size={18} /> Reply</button>
            {canReplyAll && <button type="button" className="secondary-button" onClick={() => onReplyAll(message)}><Icon name="reply" size={18} /> Reply all</button>}
            <button type="button" className="secondary-button" onClick={() => onForward(message)}><Icon name="forward" size={18} /> Forward</button>
          </div>
        </div>
      )}
    </article>
  );
}

function conversationMessages(thread) {
  const messages = thread.messages?.length ? thread.messages : [normalizeMessage(thread)];
  return [...messages].sort((left, right) => String(left.timestamp || '').localeCompare(String(right.timestamp || '')));
}

export function ThreadView({ thread, activeFolder, onBack, onAction, onLoadRemote, onReply, onReplyAll, onForward, onToggleStar, onNotice, allowPrivateImages, autoLoadImages = false }) {
  const sourceMessages = useMemo(() => conversationMessages(thread), [thread]);
  const messageKey = sourceMessages.map((message) => message.id).join('|');
  const classification = smartCategoryMetadata(thread);
  const [expandedIds, setExpandedIds] = useState(() => new Set(sourceMessages.map((message) => message.id)));
  useEffect(() => setExpandedIds(new Set(sourceMessages.map((message) => message.id))), [thread.id, messageKey]);
  const toggleExpanded = (id) => setExpandedIds((current) => {
    const next = new Set(current);
    if (next.has(id)) next.delete(id); else next.add(id);
    return next;
  });
  const { menu, openMenu, closeMenu } = useContextMenu();
  const copyWithNotice = onNotice
    ? (text, confirmation) => { void copyText(text).then((copied) => onNotice(copied ? confirmation : 'Could not copy to the clipboard.')); }
    : undefined;
  const openHeadingMenu = (event) => openMenu(event, openThreadContextMenu(thread, {
    handlers: {
      applyAction: onAction,
      toggleStar: onToggleStar,
      copyText: copyWithNotice,
      back: onBack,
    },
  }));
  const laneRef = useRef(createDownloadLane());
  const busyRef = useRef(new Set());
  const stagedRef = useRef(new Map());
  const abortRef = useRef(null);
  const scrollerRef = useRef(null);
  const latestRef = useRef(null);
  const [downloadProgress, setDownloadProgress] = useState({});
  const attachmentKey = sourceMessages.map((message) => (message.attachments || []).map((attachment, index) => attachmentDownloadKey(message.id, attachment, index)).join(',')).join('|');
  const bodiesPending = sourceMessages.some((message) => message.sourceImported === false);

  useEffect(() => {
    const scroller = scrollerRef.current;
    const latest = latestRef.current;
    if (!scroller || !latest) return;
    const fits = latest.offsetTop + latest.offsetHeight <= scroller.clientHeight + 8;
    scroller.scrollTop = fits ? 0 : Math.max(0, latest.offsetTop - 8);
  }, [thread.id, messageKey]);

  useEffect(() => {
    if (bodiesPending) return undefined;
    const controller = new AbortController();
    abortRef.current = controller;
    stagedRef.current = new Map();
    const items = stageableAttachments(sourceMessages);
    let cancelled = false;
    // Stage only this open conversation, after the body is already cached.
    // Missing RFC822 is filled first; attachment bytes must not take that connection.
    void runWithConcurrency(items, ATTACHMENT_STAGE_CONCURRENCY, async (item) => {
      if (cancelled || controller.signal.aborted) return;
      try {
        const blob = await laneRef.current.start(item.key, () => fetchAttachmentBlob(item.attachment.url, { signal: controller.signal }));
        if (!cancelled && !controller.signal.aborted && blob) stagedRef.current.set(item.key, blob);
      } catch {
        // Staging is best-effort. A click still downloads that one attachment.
      }
    }).catch(() => undefined);
    return () => {
      cancelled = true;
      controller.abort();
      stagedRef.current = new Map();
      laneRef.current.clear();
      busyRef.current.clear();
    };
  }, [thread.id, attachmentKey, bodiesPending]);

  const reportProgress = (key, progress) => {
    setDownloadProgress((current) => ({ ...current, [key]: progress }));
  };

  const downloadAttachment = async (message, attachment, index) => {
    const key = attachmentDownloadKey(message.id, attachment, index);
    if (!beginDownload(busyRef.current, key)) return;
    reportProgress(key, { state: 'downloading', loaded: 0, total: 0 });
    const onProgress = ({ loaded, total }) => reportProgress(key, { state: 'downloading', loaded, total });
    try {
      let blob = stagedRef.current.get(key) || null;
      if (!blob && attachment.url) {
        blob = await laneRef.current.start(key, () => fetchAttachmentBlob(attachment.url, {
          signal: abortRef.current?.signal,
          onProgress,
        }));
        if (blob) stagedRef.current.set(key, blob);
      } else if (!blob && attachment.preview) {
        await previewAttachmentDownload({ signal: abortRef.current?.signal, onProgress });
      } else if (!blob) {
        throw new Error('This attachment has no download.');
      }
      if (blob) {
        saveBlob(blob, attachment.name || attachment.filename || 'attachment');
        stagedRef.current.delete(key);
      } else {
        onNotice?.('This preview mailbox has no file to save.');
      }
      setDownloadProgress((current) => {
        const next = { ...current };
        delete next[key];
        return next;
      });
    } catch (error) {
      if (error?.name === 'AbortError') {
        setDownloadProgress((current) => {
          const next = { ...current };
          delete next[key];
          return next;
        });
        return;
      }
      reportProgress(key, { state: 'failed' });
      onNotice?.('Could not download this attachment.');
    } finally {
      busyRef.current.delete(key);
    }
  };

  const openMessageMenu = (event, message, { expanded, canReplyAll }) => openMenu(event, messageContextMenu(message, {
    expanded,
    canReplyAll,
    handlers: {
      reply: (target) => onReply(thread, target),
      replyAll: (target) => onReplyAll(thread, target),
      forward: (target) => onForward(thread, target),
      toggleExpanded: (target) => toggleExpanded(target.id),
      copyText: copyWithNotice,
    },
  }));
  return (
    <section className="thread-panel" aria-label="Open conversation">
      <ThreadToolbar onBack={onBack} onAction={(action) => onAction(action, [thread.id])} isRead={!thread.unread} isAnalyzed={thread.analyzed !== false} />
      <div className="thread-scroll" ref={scrollerRef}>
        <div className="thread-heading" onContextMenu={openHeadingMenu}>
          <div className="thread-heading-main">
            <div className="thread-title-line">
              <h1>{thread.subject || '(no subject)'}</h1>
              <div className="heading-labels">
                <CategoryBadge thread={thread} showPrimary />
                {(thread.labels || []).map((label) => <span key={label} className="message-label">{label}</span>)}
                {activeFolder !== 'inbox' && <span className="message-label neutral-label">{activeFolder}</span>}
                {thread.analyzed === false
                  ? <span className="message-label analyzed-label is-pending" title="No agent has analyzed this conversation yet"><Icon name="sparkles" size={12} /> Not yet analyzed</span>
                  : thread.analyzedBy && <span className="message-label analyzed-label" title={thread.analyzedAt ? `Analyzed ${formatMessageDate(thread.analyzedAt)}` : undefined}><Icon name="sparkles" size={12} /> Analyzed by {thread.analyzedBy}</span>}
              </div>
            </div>
            <p className="category-reason"><Icon name="sparkles" size={13} />{classification.categoryReason}</p>
          </div>
        </div>
        <div className="conversation-stack" key={messageKey}>
          {sourceMessages.map((message, index) => (
            <MessageCard
              key={message.id}
              cardRef={index === sourceMessages.length - 1 ? latestRef : undefined}
              message={message}
              expanded={expandedIds.has(message.id)}
              onToggle={() => toggleExpanded(message.id)}
              onLoadRemote={onLoadRemote}
              onReply={(target) => onReply(thread, target)}
              onReplyAll={(target) => onReplyAll(thread, target)}
              onForward={(target) => onForward(thread, target)}
              onContextMenu={openMessageMenu}
              allowPrivateImages={allowPrivateImages}
              autoLoadImages={autoLoadImages}
              downloadProgress={downloadProgress}
              onDownloadAttachment={downloadAttachment}
            />
          ))}
        </div>
      </div>
      <ContextMenu menu={menu} onClose={closeMenu} />
    </section>
  );
}
