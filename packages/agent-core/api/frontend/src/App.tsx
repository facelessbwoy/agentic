import { useEffect, useMemo, useState } from 'react';
import { LeftSidebar } from './components/LeftSidebar.tsx';
import { RightToc } from './components/RightToc.tsx';
import { SearchModal } from './components/SearchModal.tsx';
import { TopNav } from './components/TopNav.tsx';
import {
  loadDocumentation,
  loadStaticFallbackDocs,
  type DocsSourceMode,
} from './lib/docsLoader.ts';
import type { ParsedDocPage } from './lib/docsParser.ts';
import { renderMarkdownBlocks } from './lib/markdownRenderer.tsx';

function getInitialSlug(pages: readonly ParsedDocPage[]): string {
  if (typeof window !== 'undefined') {
    const paramSlug = new URLSearchParams(window.location.search).get('page');
    if (paramSlug && pages.some((p) => p.slug === paramSlug)) {
      return paramSlug;
    }
  }
  return pages[0]?.slug ?? '01-quickstart';
}

export function App() {
  const initial = useMemo(() => loadStaticFallbackDocs(), []);
  const [pages, setPages] = useState<readonly ParsedDocPage[]>(initial.pages);
  const [sections, setSections] = useState<readonly string[]>(initial.sections);
  const [sourceMode, setSourceMode] = useState<DocsSourceMode>(initial.source);
  const [activeSlug, setActiveSlug] = useState<string>(() => getInitialSlug(initial.pages));
  const [theme, setTheme] = useState<'light' | 'dark'>(() => {
    if (typeof window !== 'undefined') {
      const saved = window.localStorage.getItem('agent-docs-theme');
      if (saved === 'dark' || saved === 'light') return saved;
    }
    return 'light';
  });
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);

  // Sync light/dark theme attribute cleanly on <html>
  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme);
    window.localStorage.setItem('agent-docs-theme', theme);
  }, [theme]);

  // Attempt live Markdown load from API service (/v1/docs/manifest & /v1/docs/page/:slug)
  useEffect(() => {
    let mounted = true;
    void loadDocumentation().then((loaded) => {
      if (!mounted || loaded.pages.length === 0) return;
      setPages(loaded.pages);
      setSections(loaded.sections);
      setSourceMode(loaded.source);
      setActiveSlug((prev) =>
        loaded.pages.some((p) => p.slug === prev) ? prev : loaded.pages[0]!.slug,
      );
    });
    return () => {
      mounted = false;
    };
  }, []);

  // Global Cmd+K / Ctrl+K shortcut for search modal
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setSearchOpen((prev) => !prev);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  const activeIndex = pages.findIndex((p) => p.slug === activeSlug);
  const activePage = activeIndex >= 0 ? pages[activeIndex]! : pages[0];
  const prevPage = activeIndex > 0 ? pages[activeIndex - 1] : undefined;
  const nextPage =
    activeIndex >= 0 && activeIndex < pages.length - 1 ? pages[activeIndex + 1] : undefined;

  const navigateTo = (slug: string, headingId?: string) => {
    setActiveSlug(slug);
    const url = new URL(window.location.href);
    url.searchParams.set('page', slug);
    url.hash = headingId ? `#${headingId}` : '';
    window.history.replaceState({}, '', url.toString());

    if (headingId) {
      window.setTimeout(() => {
        const target = document.getElementById(headingId);
        target?.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }, 40);
    } else {
      window.scrollTo({ top: 0, behavior: 'auto' });
    }
  };

  const renderedBody = useMemo(() => {
    if (!activePage) return null;
    return renderMarkdownBlocks(activePage.body, { stripTopH1: true });
  }, [activePage]);

  return (
    <div>
      <TopNav
        theme={theme}
        sourceMode={sourceMode}
        mobileNavOpen={mobileNavOpen}
        onToggleMobileNav={() => setMobileNavOpen((prev) => !prev)}
        onToggleTheme={() => setTheme((prev) => (prev === 'light' ? 'dark' : 'light'))}
        onOpenSearch={() => setSearchOpen(true)}
        onNavigateHome={() => navigateTo(pages[0]?.slug ?? '01-quickstart')}
      />

      <div className="docs-shell">
        <LeftSidebar
          sections={sections}
          pages={pages}
          activeSlug={activePage?.slug ?? ''}
          mobileOpen={mobileNavOpen}
          onSelectPage={(slug) => navigateTo(slug)}
          onCloseMobile={() => setMobileNavOpen(false)}
        />

        <main className="docs-main">
          {activePage ? (
            <article className="docs-article">
              <span className="article-eyebrow">{activePage.meta.section}</span>
              <h1 className="md-h1">{activePage.meta.title}</h1>
              {activePage.meta.description && (
                <p className="article-lead">{activePage.meta.description}</p>
              )}

              <div>{renderedBody}</div>

              <footer className="article-pager" aria-label="Page pagination">
                <div>
                  {prevPage && (
                    <button
                      type="button"
                      className="pager-card"
                      style={{ width: '100%' }}
                      onClick={() => navigateTo(prevPage.slug)}
                    >
                      <span className="pager-dir">Previous</span>
                      <span className="pager-title">{prevPage.meta.title}</span>
                    </button>
                  )}
                </div>
                <div>
                  {nextPage && (
                    <button
                      type="button"
                      className="pager-card next"
                      style={{ width: '100%' }}
                      onClick={() => navigateTo(nextPage.slug)}
                    >
                      <span className="pager-dir">Next</span>
                      <span className="pager-title">{nextPage.meta.title}</span>
                    </button>
                  )}
                </div>
              </footer>
            </article>
          ) : (
            <p>Loading documentation...</p>
          )}
        </main>

        <RightToc
          headings={activePage?.headings ?? []}
          activeSlug={activePage?.slug ?? ''}
        />
      </div>

      <SearchModal
        open={searchOpen}
        pages={pages}
        onClose={() => setSearchOpen(false)}
        onSelectResult={(slug, headingId) => navigateTo(slug, headingId)}
      />
    </div>
  );
}
export default App;
