import { beforeEach, describe, expect, test, vi } from 'vitest';
import { cleanup, render, screen, within } from '@testing-library/react';
import PublicDocumentPage from './PublicPages';
import { PublicDocumentModal } from '../components/PublicDocument';
import { PRIVACY_DOCUMENT, PUBLIC_DOCUMENTS, TERMS_DOCUMENT, TOKENOMICS_DOCUMENT } from '../content/publicContent';

vi.mock('../styles/public-pages.css', () => ({}));

beforeEach(() => {
  cleanup();
  window.location.hash = '#/landing';
});

describe('public document pages', () => {
  test('every public document renders its own versioned article', () => {
    for (const document of PUBLIC_DOCUMENTS) {
      const view = render(<PublicDocumentPage id={document.id} />);
      expect(screen.getByRole('heading', { level: 1, name: document.title })).toBeTruthy();
      expect(screen.getAllByText(new RegExp(`Version ${document.version}`)).length).toBeGreaterThan(0);
      expect(screen.getByRole('navigation', { name: `${document.title} sections` })).toBeTruthy();
      view.unmount();
    }
  });

  test('terms disclose the real marketplace asset and dispute window', () => {
    render(<PublicDocumentPage id="terms" />);
    const article = screen.getByRole('article');
    expect(article.textContent).toContain('MALL, the native stake denomination with six decimals');
    expect(article.textContent).toContain('does not use MLCNS or MLPTS');
    expect(article.textContent).toContain('seven-day delay');
    expect(article.textContent).toContain('not a consensus-enforced filing deadline');
    expect(article.textContent).toContain('cannot reset it');
  });

  test('tokenomics separates assets, source defaults and production payment status', () => {
    render(<PublicDocumentPage id="tokenomics" />);
    const article = screen.getByRole('article');
    expect(article.textContent).toContain('Protocol defaults are not live market data');
    expect(article.textContent).toContain('MALL is the native stake asset');
    expect(article.textContent).toContain('not an on-chain automated market maker');
    expect(article.textContent).toContain('Purchase crediting is blocked in production mode as written');
    expect(article.textContent).toMatch(/marketplace purchases do not currently generate automatic shopping rewards/i);
    expect(TOKENOMICS_DOCUMENT.sections.length).toBeGreaterThan(5);
  });

  test('security status does not present internal tests as an independent audit', () => {
    render(<PublicDocumentPage id="security-audit" />);
    expect(screen.getByText('No independent third-party audit report is currently published')).toBeTruthy();
    expect(screen.getByText(/No paid public bug-bounty program is currently advertised/)).toBeTruthy();
    expect(screen.getByText(/dedicated private security mailbox and repository security policy are not currently published/i)).toBeTruthy();
    expect(screen.queryByRole('link', { name: 'security@mallchain.dev' })).toBeNull();
    expect(screen.getByRole('link', { name: 'Help Center' }).getAttribute('href')).toBe('#/help');
  });

  test('documentation describes local WASM inspection and does not advertise a public repository', () => {
    render(<PublicDocumentPage id="docs" />);
    const article = screen.getByRole('article');
    expect(article.textContent).toContain('local-only WASM inspection lab');
    expect(article.textContent).toContain('Browser deployment and execution are unavailable');
    expect(article.textContent).toContain('No canonical public source repository is currently advertised');
    expect(article.textContent).not.toContain('upload workbench');
  });

  test('privacy rights are explicit without claiming ODPC certification', () => {
    render(<PublicDocumentPage id="privacy" />);
    expect(screen.getByText(/Office of the Data Protection Commissioner/)).toBeTruthy();
    expect(screen.getByText(/does not claim that Mallchain has been certified/)).toBeTruthy();
  });

  test('document navigation uses hash routes, never bare section fragments', () => {
    render(<PublicDocumentPage id="docs" />);
    const toc = screen.getByRole('navigation', { name: 'Documentation sections' });
    const links = within(toc).getAllByRole('link');
    expect(links.length).toBeGreaterThan(0);
    for (const link of links) expect(link.getAttribute('href')).toMatch(/^#\/docs\?section=/);
  });
});

describe('shared acceptance document dialog', () => {
  test('renders the same Terms source and offers a real public page', () => {
    render(<PublicDocumentModal document={TERMS_DOCUMENT} onClose={() => undefined} />);
    const dialog = screen.getByRole('dialog', { name: TERMS_DOCUMENT.title });
    expect(dialog.textContent).toContain('Your wallet and recovery phrase');
    expect(within(dialog).getByRole('link', { name: 'Open full page in a new tab' }).getAttribute('href'))
      .toBe('#/terms');
  });

  test('renders the same Privacy source', () => {
    render(<PublicDocumentModal document={PRIVACY_DOCUMENT} onClose={() => undefined} />);
    expect(screen.getByRole('dialog', { name: PRIVACY_DOCUMENT.title }).textContent)
      .toContain('Wallet secrets and account linking');
  });
});
