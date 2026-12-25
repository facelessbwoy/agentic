import { useEffect, useState } from 'react';
import type { TocHeading } from '../lib/docsParser.ts';

export interface RightTocProps {
  readonly headings: readonly TocHeading[];
  readonly activeSlug: string;
}

export function RightToc({ headings, activeSlug }: RightTocProps) {
  const [activeId, setActiveId] = useState<string>(headings[0]?.id ?? '');

  useEffect(() => {
    setActiveId(headings[0]?.id ?? '');
    if (headings.length === 0) return;

    const handleScroll = () => {
      const scrollY = window.scrollY + 110;
      let current = headings[0]!.id;
      for (const h of headings) {
        const el = document.getElementById(h.id);
        if (el && el.offsetTop <= scrollY) {
          current = h.id;
        }
      }
      setActiveId(current);
    };

    handleScroll();
    window.addEventListener('scroll', handleScroll, { passive: true });
    return () => window.removeEventListener('scroll', handleScroll);
  }, [headings, activeSlug]);

  if (headings.length === 0) {
    return <aside className="right-toc" aria-label="On this page" />;
  }

  return (
    <aside className="right-toc" aria-label="On this page">
      <h2 className="toc-heading">On this page</h2>
      <ul className="toc-list">
        {headings.map((h) => (
          <li key={h.id}>
            <a
              href={`#${h.id}`}
              className={`toc-link level-${h.level} ${activeId === h.id ? 'active' : ''}`}
              onClick={() => setActiveId(h.id)}
            >
              {h.text}
            </a>
          </li>
        ))}
      </ul>
    </aside>
  );
}
