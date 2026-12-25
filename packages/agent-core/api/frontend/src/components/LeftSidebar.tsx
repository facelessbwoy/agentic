import { ChevronDown, ChevronRight } from 'lucide-react';
import { useState } from 'react';
import type { ParsedDocPage } from '../lib/docsParser.ts';

export interface LeftSidebarProps {
  readonly sections: readonly string[];
  readonly pages: readonly ParsedDocPage[];
  readonly activeSlug: string;
  readonly mobileOpen: boolean;
  readonly onSelectPage: (slug: string) => void;
  readonly onCloseMobile: () => void;
}

export function LeftSidebar({
  sections,
  pages,
  activeSlug,
  mobileOpen,
  onSelectPage,
  onCloseMobile,
}: LeftSidebarProps) {
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});

  const toggleSection = (section: string) => {
    setCollapsed((prev) => ({ ...prev, [section]: !prev[section] }));
  };

  return (
    <>
      {mobileOpen && (
        <div
          className="mobile-drawer-scrim"
          onClick={onCloseMobile}
          aria-hidden="true"
        />
      )}

      <nav
        className={`left-sidebar ${mobileOpen ? 'open' : ''}`}
        aria-label="API documentation navigation"
      >
        {sections.map((section) => {
          const isCollapsed = Boolean(collapsed[section]);
          const sectionPages = pages.filter((p) => p.meta.section === section);
          return (
            <div key={section} className="sidebar-section">
              <button
                type="button"
                className="sidebar-section-btn"
                aria-expanded={!isCollapsed}
                onClick={() => toggleSection(section)}
              >
                <span>{section}</span>
                {isCollapsed ? <ChevronRight size={14} /> : <ChevronDown size={14} />}
              </button>

              {!isCollapsed && (
                <ul className="sidebar-list">
                  {sectionPages.map((page) => {
                    const active = page.slug === activeSlug;
                    return (
                      <li key={page.slug}>
                        <button
                          type="button"
                          className={`sidebar-item-btn ${active ? 'active' : ''}`}
                          aria-current={active ? 'page' : undefined}
                          onClick={() => {
                            onSelectPage(page.slug);
                            onCloseMobile();
                          }}
                        >
                          {page.meta.title}
                        </button>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          );
        })}
      </nav>
    </>
  );
}
