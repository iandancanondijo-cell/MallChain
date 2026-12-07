import { useEffect } from 'react';
import { useStoreVersion } from '../components/ui';
import { store } from '../store/store';
import { ThemeToggle } from '../components/ThemeToggle';
import { PublicDocumentBody } from '../components/PublicDocument';
import { getPublicDocument, PUBLIC_DOCUMENTS, type PublicDocument } from '../content/publicContent';

function formatDate(value: string): string {
  return new Date(`${value}T00:00:00Z`).toLocaleDateString('en-GB', {
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    timeZone: 'UTC',
  });
}

export default function PublicDocumentPage({ id }: { id: PublicDocument['id'] }) {
  useStoreVersion();
  const document = getPublicDocument(id);
  const authed = store.state.user.authed;

  useEffect(() => {
    const query = window.location.hash.split('?')[1] || '';
    const sectionId = new URLSearchParams(query).get('section');
    if (!sectionId) return;
    const section = window.document.getElementById(`${document.id}-${sectionId}`);
    if (!section) return;
    section.scrollIntoView({
      behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth',
      block: 'start',
    });
  }, [document]);

  return (
    <div className="public-folio">
      <a
        className="public-folio-skip"
        href="#document-content"
        onClick={(event) => {
          event.preventDefault();
          window.document.getElementById('document-content')?.focus();
        }}
      >
        Skip to document
      </a>
      <header className="public-folio-header">
        <div className="public-folio-header-inner">
          <div className="folio-brand-row">
            <a className="public-folio-brand" href="#/landing" aria-label="Mallchain home">
              <img src="/mallchain.svg" alt="" width="30" height="30" />
              <span>Mallchain</span>
            </a>
            <ThemeToggle />
          </div>
          <nav className="public-folio-top-nav" aria-label="Public product pages">
            <a href="#/marketplace">Marketplace</a>
            <a href="#/explorer">Explorer</a>
            <a href="#/run-node">Run a node</a>
          </nav>
          <a className="btn btn-ghost public-folio-account" href={authed ? '#/' : '#/auth?mode=login'}>
            {authed ? 'Open dashboard' : 'Sign in'}
          </a>
        </div>
      </header>

      <div className="public-folio-layout">
        <aside className="public-folio-rail">
          <nav aria-label="Public documents">
            <p className="public-folio-rail-label">Mallchain documents</p>
            {PUBLIC_DOCUMENTS.map((entry) => (
              <a
                key={entry.id}
                href={`#/${entry.id}`}
                aria-current={entry.id === document.id ? 'page' : undefined}
              >
                {entry.navTitle}
              </a>
            ))}
            <a href="#/dmca">DMCA</a>
          </nav>
          <p className="public-folio-rail-note">
            These documents describe the current product. Feature status and live network data can change.
          </p>
        </aside>

        <main id="document-content" className="public-folio-main" tabIndex={-1}>
          <article className="public-folio-article">
            <header className="public-folio-title">
              <p className="public-folio-kicker">Version {document.version} · {formatDate(document.updatedAt)}</p>
              <h1>{document.title}</h1>
              <p>{document.summary}</p>
            </header>

            <nav className="public-folio-toc" aria-label={`${document.title} sections`}>
              <p>On this page</p>
              <ol>
                {document.sections.map((section) => (
                  <li key={section.id}>
                    <a href={`#/${document.id}?section=${section.id}`}>{section.title}</a>
                  </li>
                ))}
              </ol>
            </nav>

            <PublicDocumentBody document={document} />

            <footer className="public-folio-article-footer">
              <p>End of {document.title} · Version {document.version}</p>
              <a href="#/landing">Return to Mallchain</a>
            </footer>
          </article>
        </main>
      </div>

      <footer className="public-folio-footer">
        <div>
          <span>Mallchain</span>
          <p>Read the chain for yourself. Keep your recovery phrase to yourself.</p>
        </div>
        <nav aria-label="Legal and trust documents">
          {PUBLIC_DOCUMENTS.map((entry) => <a key={entry.id} href={`#/${entry.id}`}>{entry.navTitle}</a>)}
          <a href="#/dmca">DMCA</a>
        </nav>
      </footer>
    </div>
  );
}
