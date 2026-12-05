import type { PublicDocument, PublicDocumentBlock } from '../content/publicContent';
import { Modal } from './ui';
import '../styles/public-pages.css';

function DocumentBlock({ block }: { block: PublicDocumentBlock }) {
  switch (block.type) {
    case 'paragraph':
      return <p>{block.text}</p>;
    case 'list': {
      const Tag = block.ordered ? 'ol' : 'ul';
      return <Tag>{block.items.map((item) => <li key={item}>{item}</li>)}</Tag>;
    }
    case 'callout':
      return (
        <aside className={`public-document-callout public-document-callout--${block.tone}`}>
          <strong>{block.title}</strong>
          <p>{block.text}</p>
        </aside>
      );
    case 'links':
      return (
        <ul className="public-document-links">
          {block.items.map((item) => (
            <li key={item.href + item.label}>
              <a href={item.href}>{item.label}</a>
              {item.detail && <span>{item.detail}</span>}
            </li>
          ))}
        </ul>
      );
    case 'table':
      return (
        <div className="public-document-table-wrap" tabIndex={0} role="region" aria-label="Scrollable data table">
          <table>
            <thead>
              <tr>{block.columns.map((column) => <th key={column} scope="col">{column}</th>)}</tr>
            </thead>
            <tbody>
              {block.rows.map((row, rowIndex) => (
                <tr key={rowIndex}>
                  {row.map((cell, cellIndex) => cellIndex === 0
                    ? <th key={cellIndex} scope="row">{cell}</th>
                    : <td key={cellIndex}>{cell}</td>)}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      );
  }
}

/** The exact same article body used by public pages and acceptance dialogs. */
export function PublicDocumentBody({ document }: { document: PublicDocument }) {
  return (
    <div className="public-document-body">
      {document.sections.map((section) => (
        <section key={section.id} id={`${document.id}-${section.id}`} className="public-document-section">
          <h2>{section.title}</h2>
          {section.blocks.map((block, index) => <DocumentBlock key={index} block={block} />)}
        </section>
      ))}
    </div>
  );
}

export function PublicDocumentModal({
  document,
  onClose,
}: {
  document: PublicDocument;
  onClose: () => void;
}) {
  return (
    <Modal title={document.title} onClose={onClose} wide>
      <div className="public-document-modal">
        <p className="public-document-version">
          Version {document.version} · Updated {new Date(`${document.updatedAt}T00:00:00Z`).toLocaleDateString('en-GB', {
            day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC',
          })}
        </p>
        <PublicDocumentBody document={document} />
        <div className="public-document-modal-actions">
          <a className="btn btn-ghost" href={`#/${document.id}`} target="_blank" rel="noreferrer">
            Open full page in a new tab
          </a>
          <button type="button" className="btn btn-primary" onClick={onClose}>Close document</button>
        </div>
      </div>
    </Modal>
  );
}
