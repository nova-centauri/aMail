import { fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { ThreadView } from './ThreadView.jsx';

const thread = {
  id: 'design-sync',
  threadId: 'design-sync',
  subject: 'Design sync — final notes',
  folder: 'inbox',
  analyzed: true,
  messages: [
    {
      id: 'm1',
      from: { name: 'Maya Chen', email: 'maya@studio.com' },
      to: ['Sam Rivera'],
      timestamp: '2026-09-01T15:00:00.000Z',
      body: 'The desktop flow is ready.',
    },
    {
      id: 'm2',
      from: { name: 'Sam Rivera', email: 'sam@rivera.example' },
      to: ['Maya Chen'],
      timestamp: '2026-09-01T16:00:00.000Z',
      body: 'Looks excellent.\n\nOn Tue, Sep 1, 2026 at 9:00 AM Maya Chen wrote:\n> The desktop flow is ready.',
      attachments: [{ name: 'figma-invoice-july.pdf', size: '124 KB', preview: true }],
    },
  ],
};

describe('ThreadView', () => {
  it('shows each message as its own card without the quoted tail', () => {
    render(<ThreadView thread={thread} activeFolder="inbox" onBack={vi.fn()} onAction={vi.fn()} onLoadRemote={vi.fn()} onReply={vi.fn()} onReplyAll={vi.fn()} onForward={vi.fn()} onToggleStar={vi.fn()} allowPrivateImages={false} />);
    expect(screen.getByRole('heading', { name: 'Design sync — final notes' })).toBeInTheDocument();
    expect(screen.getAllByRole('article')).toHaveLength(2);
    expect(screen.getByText('Looks excellent.')).toBeInTheDocument();
    expect(screen.queryByText(/The desktop flow is ready\./)).toBeInTheDocument();
    expect(screen.queryByText(/Maya Chen wrote/)).not.toBeInTheDocument();
  });

  it('puts the newest message at the top', () => {
    render(<ThreadView thread={thread} activeFolder="inbox" onBack={vi.fn()} onAction={vi.fn()} onLoadRemote={vi.fn()} onReply={vi.fn()} onReplyAll={vi.fn()} onForward={vi.fn()} onToggleStar={vi.fn()} allowPrivateImages={false} />);
    const cards = screen.getAllByRole('article');
    expect(cards[0]).toHaveTextContent('Sam Rivera');
    expect(cards[0]).toHaveTextContent('Looks excellent.');
    expect(cards[1]).toHaveTextContent('Maya Chen');
  });

  it('keeps one download in flight for an attachment', async () => {
    const user = userEvent.setup();
    render(<ThreadView thread={thread} activeFolder="inbox" onBack={vi.fn()} onAction={vi.fn()} onLoadRemote={vi.fn()} onReply={vi.fn()} onReplyAll={vi.fn()} onForward={vi.fn()} onToggleStar={vi.fn()} onNotice={vi.fn()} allowPrivateImages={false} />);
    const button = screen.getByRole('button', { name: 'Download figma-invoice-july.pdf' });
    await user.click(button);
    expect(screen.getByRole('button', { name: 'Downloading figma-invoice-july.pdf' })).toBeDisabled();
    await user.click(screen.getByRole('button', { name: 'Downloading figma-invoice-july.pdf' }));
    expect(screen.getAllByRole('button', { name: 'Downloading figma-invoice-july.pdf' })).toHaveLength(1);
  });

  describe('remote images', () => {
    const blocked = {
      id: 'newsletter',
      threadId: 'newsletter',
      subject: 'Spring catalogue',
      folder: 'inbox',
      messages: [{
        id: 'n1',
        from: { name: 'Print Supply', email: 'news@printsupply.example' },
        to: ['Sam Rivera'],
        timestamp: '2026-09-02T15:00:00.000Z',
        body: 'New stock.',
        remoteContentBlocked: true,
      }],
    };
    const view = (props) => <ThreadView thread={blocked} activeFolder="inbox" onBack={vi.fn()} onAction={vi.fn()} onReply={vi.fn()} onReplyAll={vi.fn()} onForward={vi.fn()} onToggleStar={vi.fn()} allowPrivateImages {...props} />;

    it('waits for a click by default', async () => {
      const onLoadRemote = vi.fn();
      render(view({ onLoadRemote }));
      expect(onLoadRemote).not.toHaveBeenCalled();
      await userEvent.click(screen.getByRole('button', { name: 'Load images' }));
      expect(onLoadRemote).toHaveBeenCalledWith(blocked.messages[0]);
    });

    it('loads once, quietly, when automatic loading is on', async () => {
      const onLoadRemote = vi.fn().mockResolvedValue(true);
      const { rerender } = render(view({ onLoadRemote, autoLoadImages: true }));
      expect(onLoadRemote).toHaveBeenCalledTimes(1);
      expect(onLoadRemote).toHaveBeenCalledWith(blocked.messages[0], { silent: true });
      expect(screen.queryByRole('button', { name: 'Load images' })).not.toBeInTheDocument();
      rerender(view({ onLoadRemote, autoLoadImages: true }));
      expect(onLoadRemote).toHaveBeenCalledTimes(1);
    });

    it('says so when a relayed image fails after loading was allowed, and offers another try', async () => {
      const onLoadRemote = vi.fn();
      const loaded = { ...blocked, messages: [{ ...blocked.messages[0], remoteContentLoaded: true, bodyHtml: '<p>New stock.</p><img data-remote-content="/api/content/remote?token=t1" data-remote-url="https://cdn.example.test/a.png" data-remote-blocked="image">' }] };
      const { container } = render(<ThreadView thread={loaded} activeFolder="inbox" onBack={vi.fn()} onAction={vi.fn()} onReply={vi.fn()} onReplyAll={vi.fn()} onForward={vi.fn()} onToggleStar={vi.fn()} allowPrivateImages onLoadRemote={onLoadRemote} />);
      const image = container.querySelector('.html-email-body img');
      expect(image).toHaveAttribute('src', '/api/content/remote?token=t1');
      expect(screen.queryByText('An image could not be loaded')).not.toBeInTheDocument();
      fireEvent.error(image);
      expect(await screen.findByText('An image could not be loaded')).toBeInTheDocument();
      await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
      expect(onLoadRemote).toHaveBeenCalledWith(loaded.messages[0]);
    });

    it('brings the button back when the automatic load fails, without retrying', async () => {
      const onLoadRemote = vi.fn().mockResolvedValue(false);
      render(view({ onLoadRemote, autoLoadImages: true }));
      expect(await screen.findByRole('button', { name: 'Load images' })).toBeInTheDocument();
      expect(onLoadRemote).toHaveBeenCalledTimes(1);
    });
  });
});
