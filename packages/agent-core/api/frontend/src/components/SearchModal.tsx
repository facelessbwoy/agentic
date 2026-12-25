import { Search, X } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { searchDocs, type ParsedDocPage } from '../lib/docsParser.ts';

export interface SearchModalProps {
  readonly open: boolean;
  readonly pages: readonly ParsedDocPage[];
  readonly onClose: () => void;
  readonly onSelectResult: (slug: string, headingId?: string) => void;
}

export function SearchModal({
  open,
  pages,
  onClose,
  onSelectResult,
}: SearchModalProps) {
  const [query, setQuery] = useState('');
  const [selectedIndex, setSelectedIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);

  const results = useMemo(() => searchDocs(pages, query), [pages, query]);

  useEffect(() => {
    if (open) {
      setQuery('');
      setSelectedIndex(0);
      window.setTimeout(() => inputRef.current?.focus(), 10);
    }
  }, [open]);

  useEffect(() => {
    setSelectedIndex(0);
  }, [query]);

  if (!open) return null;

  const choose = (idx: number) => {
    const hit = results[idx];
    if (!hit) return;
    onSelectResult(hit.slug, hit.headingId);
    onClose();
  };

  return (
    <div
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="Search API documentation"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="search-modal">
        <div className="search-input-row">
          <Search size={17} strokeWidth={2} aria-hidden="true" />
          <input
            ref={inputRef}
            type="text"
            className="search-input"
            placeholder="Search endpoints, streams, sessions, memory..."
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') {
                e.preventDefault();
                onClose();
              } else if (e.key === 'ArrowDown') {
                e.preventDefault();
                setSelectedIndex((prev) =>
                  results.length === 0 ? 0 : (prev + 1) % results.length,
                );
              } else if (e.key === 'ArrowUp') {
                e.preventDefault();
                setSelectedIndex((prev) =>
                  results.length === 0 ? 0 : (prev - 1 + results.length) % results.length,
                );
              } else if (e.key === 'Enter') {
                e.preventDefault();
                choose(selectedIndex);
              }
            }}
          />
          <button
            type="button"
            className="theme-toggle-btn"
            style={{ width: 28, height: 28 }}
            onClick={onClose}
            aria-label="Close search"
          >
            <X size={15} />
          </button>
        </div>

        <div className="search-results">
          {results.length === 0 ? (
            <div className="search-empty">No matching documentation pages found.</div>
          ) : (
            results.map((hit, idx) => (
              <button
                key={`${hit.slug}-${hit.headingId ?? idx}`}
                type="button"
                className={`search-result-btn ${idx === selectedIndex ? 'selected' : ''}`}
                onMouseEnter={() => setSelectedIndex(idx)}
                onClick={() => choose(idx)}
              >
                <span className="search-result-meta">
                  {hit.section}
                  {hit.headingText ? ` · ${hit.headingText}` : ''}
                </span>
                <span className="search-result-title">{hit.title}</span>
                <span className="search-result-snippet">{hit.snippet}</span>
              </button>
            ))
          )}
        </div>
      </div>
    </div>
  );
}
