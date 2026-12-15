import { draftRecipientLabel, draftSavedLabel, draftSnippetLabel, draftSubjectLabel } from '../mail/fresh-drafts.js';
import { Icon } from './Icon.jsx';
import { IconButton } from './ui.jsx';

export function FreshDraftsCard({ drafts, accounts = [], onOpen, onDismiss, onDelete, onViewAll, onContextMenu }) {
  if (!drafts?.length) return null;
  // Which mailbox a draft sends from only matters when there is more than one.
  const accountsById = new Map(accounts.map((account) => [String(account.id), account]));
  const showAccount = accounts.length > 1;
  return (
    <section className="fresh-drafts-card" aria-label="Fresh drafts">
      <div className="fresh-drafts-intro">
        <span className="fresh-drafts-mark"><Icon name="draft" size={16} /></span>
        <span>
          <strong>Fresh Drafts <em>{drafts.length}</em></strong>
          <small>Review, edit, then send</small>
        </span>
        {onViewAll ? (
          <button type="button" className="fresh-drafts-all" onClick={onViewAll}>
            View all
          </button>
        ) : null}
      </div>
      <div className="fresh-drafts-scroll" role="list">
        {drafts.map((draft) => {
          const recipient = draftRecipientLabel(draft);
          const subject = draftSubjectLabel(draft);
          const snippet = draftSnippetLabel(draft);
          const saved = draftSavedLabel(draft);
          const account = showAccount ? accountsById.get(String(draft.accountId || '')) : null;
          const attachmentCount = Array.isArray(draft.attachments) ? draft.attachments.length : 0;
          return (
            <article key={draft.id} className="fresh-draft-card" role="listitem" onContextMenu={onContextMenu ? (event) => onContextMenu(event, draft) : undefined}>
              <button
                type="button"
                className="fresh-draft-open"
                onClick={() => onOpen(draft)}
                aria-label={`Open draft to ${recipient}: ${subject}, saved ${saved}`}
              >
                <span className="fresh-draft-to">{recipient}</span>
                <span className="fresh-draft-subject">{subject}</span>
                <span className="fresh-draft-snippet">{snippet || 'No message text yet'}</span>
                <span className="fresh-draft-foot">
                  {account ? (
                    <span className="fresh-draft-account" title={`From ${account.email}`}>
                      <i aria-hidden="true" style={account.color ? { background: account.color } : undefined} />
                      {account.email}
                    </span>
                  ) : <span className="fresh-draft-account" />}
                  {attachmentCount > 0 && (
                    <span className="fresh-draft-files" title={`${attachmentCount} attached`}>
                      <Icon name="attachment" size={12} />{attachmentCount}
                    </span>
                  )}
                  <time dateTime={draft.updatedAt || draft.createdAt}>{saved}</time>
                </span>
              </button>
              <span className="fresh-draft-actions">
                <IconButton className="fresh-draft-action" label={`Dismiss draft to ${recipient}`} onClick={() => onDismiss(draft)}>
                  <Icon name="close" size={14} />
                </IconButton>
                <IconButton className="fresh-draft-action" label={`Delete draft to ${recipient}`} onClick={() => onDelete(draft)}>
                  <Icon name="trash" size={14} />
                </IconButton>
              </span>
            </article>
          );
        })}
      </div>
    </section>
  );
}
