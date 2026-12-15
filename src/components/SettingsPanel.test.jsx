import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { SettingsPanel } from './SettingsPanel.jsx';

const account = {
  id: 'me',
  name: 'Sam Rivera',
  email: 'sam@rivera.example',
  signature: 'Best,\nSam',
  connected: true,
};

describe('SettingsPanel signature editor', () => {
  it('opens editing for the exact account without changing the selected inbox', async () => {
    const onEditAccount = vi.fn();
    const setActiveAccount = vi.fn();
    render(<SettingsPanel open onClose={vi.fn()} accounts={[account]} activeAccount={null} setActiveAccount={setActiveAccount} privacy={{ privateImages: true }} setPrivacy={vi.fn()} density="Default" setDensity={vi.fn()} onAddAccount={vi.fn()} onEditAccount={onEditAccount} onUnlock={vi.fn()} onSaveSignature={vi.fn()} showUnified />);
    await userEvent.click(screen.getByRole('button', { name: `Edit account ${account.email}` }));
    expect(onEditAccount).toHaveBeenCalledWith(account);
    expect(setActiveAccount).not.toHaveBeenCalled();
  });

  it('does not offer account mutations for preview identities', () => {
    render(<SettingsPanel open onClose={vi.fn()} accounts={[account]} activeAccount={account} setActiveAccount={vi.fn()} privacy={{ privateImages: true }} setPrivacy={vi.fn()} density="Default" setDensity={vi.fn()} onAddAccount={vi.fn()} onEditAccount={vi.fn()} onUnlock={vi.fn()} onSaveSignature={vi.fn()} isDemo />);
    expect(screen.queryByRole('button', { name: `Edit account ${account.email}` })).not.toBeInTheDocument();
  });

  it('opens the HTML and visual editors for the selected account', async () => {
    render(
      <SettingsPanel
        open
        onClose={vi.fn()}
        accounts={[account]}
        activeAccount={account}
        setActiveAccount={vi.fn()}
        privacy={{ privateImages: true }}
        setPrivacy={vi.fn()}
        density="Default"
        setDensity={vi.fn()}
        onAddAccount={vi.fn()}
        onUnlock={vi.fn()}
        onSaveSignature={vi.fn()}
        showUnified={false}
      />,
    );
    expect(screen.getByRole('heading', { name: /signature/i })).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: /visual/i })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('button', { name: /upload html/i })).toBeEnabled();
    await userEvent.click(screen.getByRole('tab', { name: /html/i }));
    expect(screen.getByRole('textbox', { name: 'Signature HTML' })).toHaveValue('Best,\nSam');
  });
});

describe('SettingsPanel Fresh Drafts accounts', () => {
  const shop = { id: 'shop', name: 'Shop', email: 'shop@rivera.example', connected: true };
  const base = { open: true, onClose: vi.fn(), activeAccount: null, setActiveAccount: vi.fn(), privacy: { privateImages: true }, setPrivacy: vi.fn(), density: 'Default', setDensity: vi.fn(), onAddAccount: vi.fn(), onUnlock: vi.fn(), onSaveSignature: vi.fn() };

  it('hides and shows an account in Fresh Drafts', async () => {
    const onSetDraftAccountHidden = vi.fn();
    render(<SettingsPanel {...base} accounts={[account, shop]} hiddenDraftAccounts={['shop']} onSetDraftAccountHidden={onSetDraftAccountHidden} />);
    const list = screen.getByRole('heading', { name: 'Fresh Drafts' }).closest('section');
    const mine = within(list).getByRole('checkbox', { name: /sam@rivera\.example/ });
    const shared = within(list).getByRole('checkbox', { name: /shop@rivera\.example/ });
    expect(mine).toBeChecked();
    expect(shared).not.toBeChecked();
    await userEvent.click(mine);
    expect(onSetDraftAccountHidden).toHaveBeenCalledWith('me', true);
    await userEvent.click(shared);
    expect(onSetDraftAccountHidden).toHaveBeenCalledWith('shop', false);
  });

  it('has nothing to choose with a single account', () => {
    render(<SettingsPanel {...base} accounts={[account]} onSetDraftAccountHidden={vi.fn()} />);
    expect(screen.queryByRole('heading', { name: 'Fresh Drafts' })).not.toBeInTheDocument();
  });

  it('still lets a lone account be shown again when it was hidden earlier', async () => {
    const onSetDraftAccountHidden = vi.fn();
    render(<SettingsPanel {...base} accounts={[account]} hiddenDraftAccounts={['me']} onSetDraftAccountHidden={onSetDraftAccountHidden} />);
    await userEvent.click(screen.getByRole('checkbox', { name: /sam@rivera\.example/ }));
    expect(onSetDraftAccountHidden).toHaveBeenCalledWith('me', false);
  });
});

describe('SettingsPanel image loading', () => {
  it('turns on automatic image loading and says what the server reveals', async () => {
    window.localStorage.clear();
    let privacy = { privateImages: false, autoLoadImages: false };
    const setPrivacy = vi.fn((update) => { privacy = update(privacy); });
    render(<SettingsPanel open onClose={vi.fn()} accounts={[account]} activeAccount={null} setActiveAccount={vi.fn()} privacy={privacy} setPrivacy={setPrivacy} density="Default" setDensity={vi.fn()} onAddAccount={vi.fn()} onUnlock={vi.fn()} onSaveSignature={vi.fn()} serverInfo={{ remoteContentDirect: true }} />);
    expect(screen.getByText(/see the server's IP, never this browser's/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('checkbox', { name: /Load images automatically/ }));
    expect(privacy).toEqual({ privateImages: true, autoLoadImages: true });
    expect(JSON.parse(window.localStorage.getItem('amail-ui-prefs'))).toMatchObject({ privateImages: true, autoLoadImages: true });
    window.localStorage.clear();
  });
});
