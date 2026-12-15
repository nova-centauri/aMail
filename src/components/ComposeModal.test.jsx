import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { api } from '../api.js';
import { ComposeModal } from './ComposeModal.jsx';

vi.mock('../api.js', () => ({ api: vi.fn() }));

const account = { id: 'acc-1', name: 'Owner', email: 'owner@example.test' };
const contacts = [
  { name: 'Maya Chen', email: 'maya@studio.com' },
  { name: 'Avery Thompson', email: 'avery@ops.example' },
];

describe('ComposeModal', () => {
  it('attaches a file and writes formatted HTML in the message body', async () => {
    const user = userEvent.setup();
    const onSent = vi.fn();
    render(
      <ComposeModal
        account={account}
        accounts={[account]}
        contacts={contacts}
        isDemo
        onClose={vi.fn()}
        onSent={onSent}
        onDraftSaved={vi.fn()}
        onDraftRemoved={vi.fn()}
      />,
    );

    const file = new File(['hello'], 'notes.txt', { type: 'text/plain' });
    await user.upload(screen.getByLabelText('Choose files to attach'), file);
    expect(await screen.findByText('notes.txt')).toBeInTheDocument();

    await user.click(screen.getByRole('tab', { name: /html/i }));
    const source = screen.getByRole('textbox', { name: 'Message HTML' });
    await user.click(source);
    await user.clear(source);
    await user.paste('<p>See <strong>docs</strong> and <a href="https://mail.example.test">mail.example.test</a></p>');
    expect(source.value).toMatch(/docs/);

    await user.type(screen.getByLabelText('Recipients'), 'friend@example.test{enter}');
    await user.click(screen.getByRole('button', { name: 'Send' }));
    expect(onSent).toHaveBeenCalled();
    const payload = onSent.mock.calls[0][0];
    expect(payload.to[0].email).toBe('friend@example.test');
    expect(payload.htmlBody).toMatch(/<strong>docs<\/strong>/);
    expect(payload.htmlBody).toContain('https://mail.example.test');
    expect(payload.textBody).toMatch(/docs/);
  });

  it('turns known people into recipient chips', async () => {
    const user = userEvent.setup();
    render(
      <ComposeModal
        account={account}
        accounts={[account]}
        contacts={contacts}
        isDemo
        onClose={vi.fn()}
        onSent={vi.fn()}
        onDraftSaved={vi.fn()}
        onDraftRemoved={vi.fn()}
      />,
    );

    await user.type(screen.getByLabelText('Recipients'), 'may');
    expect(await screen.findByRole('option', { name: /Maya Chen/i })).toBeInTheDocument();
    await user.click(screen.getByRole('option', { name: /Maya Chen/i }));
    expect(screen.getByTitle('maya@studio.com')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Remove Maya Chen <maya@studio.com>' })).toBeInTheDocument();
  });

  it('opens a saved draft in the full writer pane', () => {
    render(
      <ComposeModal
        account={account}
        accounts={[account]}
        contacts={contacts}
        isDemo
        initialReply={{
          mode: 'draft',
          draftId: 'd1',
          to: 'maya@studio.com',
          subject: 'Design follow-up',
          htmlBody: '<p>Thanks for the notes.</p>',
          expanded: true,
        }}
        onClose={vi.fn()}
        onSent={vi.fn()}
        onDraftSaved={vi.fn()}
        onDraftRemoved={vi.fn()}
      />,
    );
    expect(screen.getByRole('dialog', { name: 'New message' })).toHaveClass('is-expanded');
    expect(screen.getByDisplayValue('Design follow-up')).toBeInTheDocument();
  });

  it('keeps the composer open and the typed text when the mailbox around it reloads', async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    const props = {
      account,
      accounts: [account],
      contacts,
      isDemo: true,
      onClose,
      onSent: vi.fn(),
      onDraftSaved: vi.fn(),
      onDraftRemoved: vi.fn(),
    };
    const { rerender } = render(<ComposeModal {...props} />);
    const body = screen.getByRole('textbox', { name: 'Message body' });
    await user.click(body);
    await user.type(body, 'Still writing');
    rerender(<ComposeModal {...props} contacts={[...contacts, { name: 'New', email: 'new@example.test' }]} accounts={[{ ...account }]} />);
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByRole('dialog', { name: 'New message' })).toBeInTheDocument();
    expect(body).toHaveTextContent('Still writing');
    expect(api).not.toHaveBeenCalled();
  });

  it('does not close while a recipient suggestion is dismissed, and Enter in the subject does not send', async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    const onSent = vi.fn();
    render(
      <ComposeModal
        account={account}
        accounts={[account]}
        contacts={contacts}
        isDemo
        onClose={onClose}
        onSent={onSent}
        onDraftSaved={vi.fn()}
        onDraftRemoved={vi.fn()}
      />,
    );
    await user.type(screen.getByLabelText('Recipients'), 'may');
    expect(await screen.findByRole('option', { name: /Maya Chen/i })).toBeInTheDocument();
    await user.keyboard('{Escape}');
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByRole('dialog', { name: 'New message' })).toBeInTheDocument();
    await user.type(screen.getByLabelText('Subject'), 'Notes{Enter}');
    expect(onSent).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByDisplayValue('Notes')).toBeInTheDocument();
  });

  it('fills an empty draft from a later payload and does not wipe text already typed', async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    const base = {
      account,
      accounts: [account],
      contacts,
      isDemo: true,
      onClose,
      onSent: vi.fn(),
      onDraftSaved: vi.fn(),
      onDraftRemoved: vi.fn(),
    };
    const { rerender } = render(<ComposeModal {...base} initialReply={{ mode: 'draft', draftId: 'd1', subject: 'Hello', htmlBody: '' }} />);
    rerender(<ComposeModal {...base} initialReply={{ mode: 'draft', draftId: 'd1', subject: 'Hello', htmlBody: '<p>Filled from the cache.</p>' }} />);
    expect(await screen.findByText('Filled from the cache.')).toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();

    const body = screen.getByRole('textbox', { name: 'Message body' });
    await user.click(body);
    await user.type(body, ' mine');
    rerender(<ComposeModal {...base} initialReply={{ mode: 'draft', draftId: 'd2', subject: 'Replaced', htmlBody: '<p>Server copy</p>' }} />);
    expect(onClose).not.toHaveBeenCalled();
    expect(body).toHaveTextContent('mine');
    expect(screen.queryByText('Server copy')).not.toBeInTheDocument();
  });

  it('saves and closes a draft whose attachment has no file bytes', async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    const onDraftSaved = vi.fn();
    const onDraftRemoved = vi.fn();
    api.mockResolvedValue({
      draft: {
        id: 'draft-quote',
        subject: 'Quote follow-up',
        attachments: [{ filename: 'quote.pdf', contentType: 'application/pdf', size: 4096 }],
      },
    });
    render(
      <ComposeModal
        account={account}
        accounts={[account]}
        contacts={contacts}
        initialReply={{
          mode: 'draft',
          draftId: 'draft-quote',
          accountId: account.id,
          to: 'finance@lab.example',
          subject: 'Quote follow-up',
          htmlBody: '<p>See the quote.</p>',
          attachments: [{ filename: 'quote.pdf', contentType: 'application/pdf', size: 4096 }],
        }}
        onClose={onClose}
        onSent={vi.fn()}
        onDraftSaved={onDraftSaved}
        onDraftRemoved={onDraftRemoved}
      />,
    );

    await user.click(screen.getByRole('button', { name: 'Save and close' }));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(api).toHaveBeenCalledWith('/drafts/draft-quote', expect.objectContaining({ method: 'PATCH' }));
    const payload = JSON.parse(api.mock.calls.at(-1)[1].body);
    expect(payload.attachments[0].filename).toBe('quote.pdf');
    expect(payload.attachments[0].content).toBeUndefined();
    expect(onDraftSaved).toHaveBeenCalled();
    expect(onClose).toHaveBeenCalled();
    expect(onDraftRemoved).not.toHaveBeenCalled();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('saves without closing or sending and updates the same draft on the next save', async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    const onSent = vi.fn();
    const onDraftSaved = vi.fn();
    api.mockImplementation(async (_path, options) => ({ draft: { id: 'saved-1', ...JSON.parse(options.body) } }));
    render(<ComposeModal account={account} accounts={[account]} contacts={contacts} onClose={onClose} onSent={onSent} onDraftSaved={onDraftSaved} onDraftRemoved={vi.fn()} />);

    const body = screen.getByRole('textbox', { name: 'Message body' });
    await user.type(body, 'Work in progress');
    // Saving must include a typed address even before Enter turns it into a chip.
    await user.type(screen.getByLabelText('Recipients'), 'reviewer@example.test');
    await user.click(screen.getByRole('button', { name: 'Save draft' }));
    await waitFor(() => expect(onDraftSaved).toHaveBeenCalledTimes(1));
    expect(api).toHaveBeenLastCalledWith('/drafts', expect.objectContaining({ method: 'POST' }));
    const payload = JSON.parse(api.mock.calls.at(-1)[1].body);
    expect(payload.textBody).toContain('Work in progress');
    expect(payload.to).toEqual([{ name: '', email: 'reviewer@example.test' }]);
    expect(onClose).not.toHaveBeenCalled();
    expect(onSent).not.toHaveBeenCalled();
    expect(body).toHaveTextContent('Work in progress');

    await user.type(screen.getByLabelText('Subject'), 'Updated subject');
    await user.click(screen.getByRole('button', { name: 'Save draft' }));
    await waitFor(() => expect(onDraftSaved).toHaveBeenCalledTimes(2));
    expect(api).toHaveBeenLastCalledWith('/drafts/saved-1', expect.objectContaining({ method: 'PATCH' }));
    expect(JSON.parse(api.mock.calls.at(-1)[1].body).subject).toBe('Updated subject');
    expect(onClose).not.toHaveBeenCalled();
    expect(onSent).not.toHaveBeenCalled();
  });

  it('keeps the writer contents and allows retry when saving fails', async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    const onDraftSaved = vi.fn();
    api.mockRejectedValueOnce(new Error('Connection unavailable'));
    render(<ComposeModal account={account} accounts={[account]} onClose={onClose} onSent={vi.fn()} onDraftSaved={onDraftSaved} onDraftRemoved={vi.fn()} />);
    await user.type(screen.getByLabelText('Subject'), 'Do not lose this');
    await user.click(screen.getByRole('button', { name: 'Save draft' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Draft could not be saved. Connection unavailable');
    expect(screen.getByLabelText('Subject')).toHaveValue('Do not lose this');
    expect(onClose).not.toHaveBeenCalled();
    expect(onDraftSaved).not.toHaveBeenCalled();
    api.mockResolvedValueOnce({ draft: { id: 'retry-1', subject: 'Do not lose this' } });
    await user.click(screen.getByRole('button', { name: 'Save draft' }));
    await waitFor(() => expect(onDraftSaved).toHaveBeenCalledTimes(1));
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('can save an empty draft and prevents switching accounts while the first save is pending', async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    const onDraftSaved = vi.fn();
    let finishSave;
    api.mockImplementationOnce(() => new Promise((resolve) => { finishSave = resolve; }));
    const otherAccount = { id: 'acc-2', name: 'Other', email: 'other@example.test' };
    render(<ComposeModal account={account} accounts={[account, otherAccount]} onClose={onClose} onSent={vi.fn()} onDraftSaved={onDraftSaved} onDraftRemoved={vi.fn()} />);
    await user.click(screen.getByRole('button', { name: 'Save draft' }));
    expect(screen.getByRole('button', { name: 'Saving…' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled();
    expect(screen.getByLabelText('Send from account')).toBeDisabled();
    expect(JSON.parse(api.mock.calls.at(-1)[1].body)).toMatchObject({ accountId: account.id, to: [], subject: '', textBody: '' });
    await act(async () => finishSave({ draft: { id: 'blank-1', accountId: account.id } }));
    expect(onDraftSaved).toHaveBeenCalledTimes(1);
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByLabelText('Send from account')).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Save draft' })).toBeEnabled();
  });

  describe('window size and focus', () => {
    const props = { account, accounts: [account], contacts, isDemo: true, onSent: vi.fn(), onDraftSaved: vi.fn(), onDraftRemoved: vi.fn() };
    afterEach(() => window.localStorage.clear());

    it('opens large, and reopens small once the small window was chosen', async () => {
      const user = userEvent.setup();
      const first = render(<ComposeModal {...props} onClose={vi.fn()} />);
      expect(screen.getByRole('dialog', { name: 'New message' })).toHaveClass('is-expanded');
      await user.click(screen.getByRole('button', { name: 'Small window' }));
      expect(screen.getByRole('dialog', { name: 'New message' })).not.toHaveClass('is-expanded');
      first.unmount();
      render(<ComposeModal {...props} onClose={vi.fn()} />);
      expect(screen.getByRole('dialog', { name: 'New message' })).not.toHaveClass('is-expanded');
      expect(screen.getByRole('button', { name: 'Large window' })).toBeInTheDocument();
    });

    it('keeps its size through minimize and restore', async () => {
      const user = userEvent.setup();
      render(<ComposeModal {...props} onClose={vi.fn()} />);
      await user.click(screen.getByRole('button', { name: 'Minimize' }));
      expect(screen.getByRole('dialog', { name: 'New message' })).toHaveClass('is-minimized');
      expect(screen.getByRole('dialog', { name: 'New message' })).not.toHaveClass('is-expanded');
      await user.click(screen.getByRole('button', { name: 'Restore' }));
      expect(screen.getByRole('dialog', { name: 'New message' })).toHaveClass('is-expanded');
    });

    it('saves and closes on Escape from the large window', async () => {
      const user = userEvent.setup();
      const onClose = vi.fn();
      render(<ComposeModal {...props} onClose={onClose} />);
      await user.keyboard('{Escape}');
      expect(onClose).toHaveBeenCalledTimes(1);
    });

    it('does not list contacts until something is typed, so the fields below stay clickable', async () => {
      const user = userEvent.setup();
      render(<ComposeModal {...props} onClose={vi.fn()} />);
      const recipients = screen.getByLabelText('Recipients');
      expect(recipients).toHaveFocus();
      expect(screen.queryByRole('listbox')).not.toBeInTheDocument();
      await user.type(recipients, 'may');
      await user.click(await screen.findByRole('option', { name: /Maya Chen/i }));
      expect(recipients).toHaveFocus();
      expect(screen.queryByRole('listbox')).not.toBeInTheDocument();
      await user.click(screen.getByLabelText('Subject'));
      expect(screen.getByLabelText('Subject')).toHaveFocus();
      await user.click(recipients);
      await user.keyboard('{ArrowDown}');
      expect(await screen.findByRole('option', { name: /Avery Thompson/i })).toBeInTheDocument();
    });

    it('puts the caret in the message when the recipients are already filled in', () => {
      render(<ComposeModal {...props} onClose={vi.fn()} initialReply={{ mode: 'reply', to: 'maya@studio.com', subject: 'Re: Proofs', htmlBody: '<div><br></div><blockquote>Earlier</blockquote>' }} />);
      expect(screen.getByRole('textbox', { name: 'Message body' })).toHaveFocus();
      expect(screen.queryByRole('listbox')).not.toBeInTheDocument();
    });
  });

  describe('pictures in the message', () => {
    const props = { account, accounts: [account], contacts, isDemo: true, onClose: vi.fn(), onDraftSaved: vi.fn(), onDraftRemoved: vi.fn() };
    const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAA=';
    const pngFile = (name = 'image.png') => new File([Uint8Array.from(atob(PNG), (char) => char.charCodeAt(0))], name, { type: 'image/png' });
    const pasteFiles = (target, files, html = '') => {
      const event = new Event('paste', { bubbles: true, cancelable: true });
      event.clipboardData = { files, getData: (type) => (type === 'text/html' ? html : '') };
      target.dispatchEvent(event);
      return event;
    };

    it('puts a pasted screenshot in the text and sends it as an inline file', async () => {
      const user = userEvent.setup();
      const onSent = vi.fn();
      render(<ComposeModal {...props} onSent={onSent} initialReply={{ to: 'maya@studio.com', subject: 'Proof' }} />);
      const body = screen.getByRole('textbox', { name: 'Message body' });
      await user.click(body);
      await user.type(body, 'Here it is');
      let event;
      await act(async () => { event = pasteFiles(body, [pngFile()]); });
      expect(event.defaultPrevented).toBe(true);
      const image = await waitFor(() => {
        const found = body.querySelector('img[data-cid]');
        expect(found).not.toBeNull();
        return found;
      });
      expect(image.getAttribute('src')).toMatch(/^(blob:|data:image\/png)/);
      expect(screen.queryByLabelText('Attachments')).not.toBeInTheDocument();

      await user.click(screen.getByRole('button', { name: 'Send' }));
      await waitFor(() => expect(onSent).toHaveBeenCalledTimes(1));
      const [payload] = onSent.mock.calls[0];
      expect(payload.attachments).toHaveLength(1);
      const [file] = payload.attachments;
      expect(file).toMatchObject({ filename: 'pasted-image.png', contentType: 'image/png', content: PNG });
      expect(file.contentId).toMatch(/@inline\.amail$/);
      expect(file.inline).toBeUndefined();
      expect(payload.htmlBody).toContain(`src="cid:${file.contentId}"`);
      expect(payload.htmlBody).not.toMatch(/blob:|data:image|data-cid/);
      expect(payload.htmlBody).toContain('Here it is');
    });

    it('prefers the table when a spreadsheet copies cells with a picture of them', async () => {
      render(<ComposeModal {...props} onSent={vi.fn()} initialReply={{ to: 'maya@studio.com' }} />);
      const body = screen.getByRole('textbox', { name: 'Message body' });
      await act(async () => { pasteFiles(body, [pngFile()], '<table><tr><td>Qty</td><td>4</td></tr></table>'); });
      expect(body.querySelector('img')).toBeNull();
    });

    it('refuses a picture type mail clients do not show', async () => {
      render(<ComposeModal {...props} onSent={vi.fn()} initialReply={{ to: 'maya@studio.com' }} />);
      const body = screen.getByRole('textbox', { name: 'Message body' });
      await act(async () => { pasteFiles(body, [new File(['<svg/>'], 'logo.svg', { type: 'image/svg+xml' })]); });
      expect(await screen.findByRole('alert')).toHaveTextContent(/PNG, JPEG, GIF or WebP/);
      expect(body.querySelector('img')).toBeNull();
    });

    it('reopens a draft with its pictures, keeps them out of the attachment list, and saves them back by cid', async () => {
      const user = userEvent.setup();
      const onDraftSaved = vi.fn();
      render(
        <ComposeModal
          {...props}
          onSent={vi.fn()}
          onDraftSaved={onDraftSaved}
          loadRemoteImages
          initialReply={{
            mode: 'draft',
            draftId: 'd1',
            to: 'maya@studio.com',
            subject: 'Catalogue',
            htmlBody: '<p>Cover and logo</p><img src="cid:cover@inline.amail" alt="Cover"><img src="https://cdn.example.test/logo.png" alt="Logo">',
            attachments: [
              { index: 0, filename: 'cover.png', contentType: 'image/png', size: 22, content: PNG, contentId: 'cover@inline.amail' },
              { index: 1, filename: 'prices.pdf', contentType: 'application/pdf', size: 3, content: 'cGRm' },
            ],
            remoteImages: { 'https://cdn.example.test/logo.png': '/api/content/remote?token=relay-1' },
          }}
        />,
      );
      const body = screen.getByRole('textbox', { name: 'Message body' });
      const [cover, logo] = body.querySelectorAll('img');
      expect(cover.getAttribute('data-cid')).toBe('cover@inline.amail');
      expect(cover.getAttribute('src')).toMatch(/^(blob:|data:image\/png)/);
      expect(logo.getAttribute('src')).toBe('/api/content/remote?token=relay-1');
      const files = screen.getByLabelText('Attachments');
      expect(files).toHaveTextContent('prices.pdf');
      expect(files).not.toHaveTextContent('cover.png');

      await user.click(screen.getByRole('button', { name: 'Save draft' }));
      await waitFor(() => expect(onDraftSaved).toHaveBeenCalledTimes(1));
      const [draft] = onDraftSaved.mock.calls[0];
      expect(draft.htmlBody).toContain('src="cid:cover@inline.amail"');
      expect(draft.htmlBody).toContain('src="https://cdn.example.test/logo.png"');
      expect(draft.htmlBody).not.toMatch(/token=|blob:|data-/);
      expect(draft.attachments.map((item) => item.filename)).toEqual(['cover.png', 'prices.pdf']);
    });

    it('leaves remote pictures unloaded unless images load automatically, and still sends them', async () => {
      const user = userEvent.setup();
      const onSent = vi.fn();
      render(<ComposeModal {...props} onSent={onSent} initialReply={{ to: 'maya@studio.com', htmlBody: '<p>Hi</p><img src="https://cdn.example.test/logo.png">', remoteImages: { 'https://cdn.example.test/logo.png': '/api/content/remote?token=relay-1' } }} />);
      const image = screen.getByRole('textbox', { name: 'Message body' }).querySelector('img');
      expect(image.hasAttribute('src')).toBe(false);
      expect(image).toHaveAttribute('alt', 'Image not loaded');
      await user.click(screen.getByRole('button', { name: 'Send' }));
      await waitFor(() => expect(onSent).toHaveBeenCalledTimes(1));
      expect(onSent.mock.calls[0][0].htmlBody).toBe('<p>Hi</p><img src="https://cdn.example.test/logo.png">');
    });

    describe('quoted mail', () => {
      const quoted = '<div><br></div><blockquote><img data-cid="logo@sender.example" src="/api/content/attachment?token=old" alt="Logo"></blockquote>';
      const reply = { mode: 'reply', to: 'maya@studio.com', subject: 'Re: Proofs', htmlBody: quoted, quotedMessageId: 'm-7' };
      const pngResponse = () => ({
        ok: true,
        headers: { get: () => 'image/png' },
        arrayBuffer: async () => Uint8Array.from(atob(PNG), (char) => char.charCodeAt(0)).buffer,
      });
      afterEach(() => { vi.unstubAllGlobals(); api.mockReset(); });

      it('asks for a new preview address when the old one has expired, then sends the picture inline', async () => {
        const user = userEvent.setup();
        const fetchMock = vi.fn(async (url) => (String(url).includes('token=old') ? { ok: false, status: 410 } : pngResponse()));
        vi.stubGlobal('fetch', fetchMock);
        api.mockImplementation(async (route) => {
          if (route === '/messages/m-7/remote-content') return { htmlBody: '<img data-cid="logo@sender.example" src="/api/content/attachment?token=new">' };
          return { message: { id: 'sent-1' } };
        });
        const onSent = vi.fn();
        render(<ComposeModal {...props} isDemo={false} onSent={onSent} initialReply={reply} />);
        await user.click(screen.getByRole('button', { name: 'Send' }));
        await waitFor(() => expect(onSent).toHaveBeenCalledTimes(1));
        expect(fetchMock.mock.calls.map(([url]) => url)).toEqual(['/api/content/attachment?token=old', '/api/content/attachment?token=new']);
        const [payload] = onSent.mock.calls[0];
        expect(payload.attachments).toEqual([{ filename: 'image-2.png', contentType: 'image/png', size: expect.any(Number), content: PNG, contentId: 'logo@sender.example' }]);
        expect(payload.htmlBody).toContain('src="cid:logo@sender.example"');
        expect(payload.htmlBody).not.toMatch(/token=/);
        expect(screen.queryByText(/could not be copied/)).not.toBeInTheDocument();
      });

      it('says so when a quoted picture cannot be copied', async () => {
        vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, status: 410 })));
        api.mockRejectedValue(new Error('offline'));
        render(<ComposeModal {...props} isDemo={false} onSent={vi.fn()} initialReply={reply} />);
        expect(await screen.findByText(/A picture from the quoted message could not be copied and will not be sent/)).toBeInTheDocument();
      });
    });
  });
});
