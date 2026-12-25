import type { ReactNode } from 'react';
import { Callout, type CalloutVariant } from '../components/Callout.tsx';
import { CodeBlock, type CodeTab } from '../components/CodeBlock.tsx';
import { sanitizeLinkHref, slugifyHeading } from './docsParser.ts';

function renderHttpEndpoint(methodRaw: string, path: string, note?: string, key?: string): ReactNode {
  const method = methodRaw.toUpperCase();
  const variant =
    method === 'POST' ? 'post' : method === 'DELETE' ? 'delete' : 'get';

  return (
    <span key={key} className="endpoint-inline">
      <span className={`http-method-badge http-method-${variant}`}>{method}</span>
      <code className="endpoint-path">{path}</code>
      {note ? <span className="endpoint-note">{note}</span> : null}
    </span>
  );
}

function parseEndpointDirective(line: string): { method: string; path: string; note?: string } | null {
  const match = /^@http\s+(GET|POST|PUT|PATCH|DELETE)\s+(\S+)(?:\s+—\s+(.+)|\s+-\s+(.+))?$/i.exec(
    line.trim(),
  );
  if (!match) return null;
  return {
    method: match[1]!.toUpperCase(),
    path: match[2]!,
    note: match[3] ?? match[4],
  };
}

export function renderInlineMarkdown(text: string): ReactNode[] {
  const out: ReactNode[] = [];
  const tokenRe =
    /(`[^`]+`|\[[^\]]+\]\([^)]+\)|\*\*[^*]+\*\*|~~[^~]+~~|\*[^*]+\*)/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  let idx = 0;

  while ((match = tokenRe.exec(text)) !== null) {
    if (match.index > lastIndex) {
      out.push(text.slice(lastIndex, match.index));
    }

    const token = match[0]!;
    if (token.startsWith('`') && token.endsWith('`')) {
      out.push(
        <code key={`ic-${idx++}`} className="md-inline-code">
          {token.slice(1, -1)}
        </code>,
      );
    } else if (token.startsWith('**') && token.endsWith('**')) {
      out.push(<strong key={`b-${idx++}`}>{renderInlineMarkdown(token.slice(2, -2))}</strong>);
    } else if (token.startsWith('~~') && token.endsWith('~~')) {
      out.push(<del key={`s-${idx++}`}>{renderInlineMarkdown(token.slice(2, -2))}</del>);
    } else if (token.startsWith('*') && token.endsWith('*')) {
      out.push(<em key={`em-${idx++}`}>{renderInlineMarkdown(token.slice(1, -1))}</em>);
    } else if (token.startsWith('[')) {
      const linkMatch = /^\[([^\]]+)\]\(([^)]+)\)$/.exec(token);
      if (linkMatch) {
        const label = linkMatch[1]!;
        const safeHref = sanitizeLinkHref(linkMatch[2]!);
        if (safeHref) {
          const isExternal = safeHref.startsWith('http://') || safeHref.startsWith('https://');
          out.push(
            <a
              key={`lnk-${idx++}`}
              href={safeHref}
              target={isExternal ? '_blank' : undefined}
              rel={isExternal ? 'noopener noreferrer' : undefined}
            >
              {renderInlineMarkdown(label)}
            </a>,
          );
        } else {
          out.push(label);
        }
      } else {
        out.push(token);
      }
    }

    lastIndex = match.index + token.length;
  }

  if (lastIndex < text.length) {
    out.push(text.slice(lastIndex));
  }
  return out;
}

function parseFenceMeta(info: string): { readonly language: string; readonly label: string } {
  const trimmed = info.trim();
  const labelMatch = /^([a-zA-Z0-9_-]+)\s*\[([^\]]+)\]$/.exec(trimmed);
  if (labelMatch) {
    return {
      language: labelMatch[1]!.toLowerCase(),
      label: labelMatch[2]!.trim(),
    };
  }
  const lang = trimmed.split(/\s+/)[0]?.toLowerCase() || 'text';
  return { language: lang, label: lang };
}

function splitTableRow(rowLine: string): string[] {
  const trimmed = rowLine.trim().replace(/^\|/, '').replace(/\|$/, '');
  return trimmed.split('|').map((c) => c.trim());
}

function isTableSeparator(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.includes('|') || !trimmed.includes('-')) return false;
  return splitTableRow(trimmed).every((cell) => /^:?-{3,}:?$/.test(cell));
}

export function renderMarkdownBlocks(
  bodyMarkdown: string,
  options: { readonly stripTopH1?: boolean } = {},
): ReactNode[] {
  const lines = bodyMarkdown.replace(/\r\n/g, '\n').split('\n');
  const nodes: ReactNode[] = [];
  const headingCounts = new Map<string, number>();

  let i = 0;
  let skippedTopH1 = false;
  let keySeq = 0;

  while (i < lines.length) {
    const rawLine = lines[i]!;
    const trimmed = rawLine.trim();

    if (!trimmed) {
      i++;
      continue;
    }

    // 1. Custom container directives: :::code-group, :::note, :::tip, :::warning
    if (trimmed.startsWith(':::')) {
      const header = trimmed.slice(3).trim();
      const spaceIdx = header.indexOf(' ');
      const kind = (spaceIdx === -1 ? header : header.slice(0, spaceIdx)).toLowerCase();
      const customTitle = spaceIdx === -1 ? undefined : header.slice(spaceIdx + 1).trim();

      const innerLines: string[] = [];
      i++;
      while (i < lines.length && lines[i]!.trim() !== ':::') {
        innerLines.push(lines[i]!);
        i++;
      }
      if (i < lines.length && lines[i]!.trim() === ':::') {
        i++;
      }

      if (kind === 'code-group') {
        const tabs: CodeTab[] = [];
        let j = 0;
        while (j < innerLines.length) {
          const tLine = innerLines[j]!.trim();
          if (tLine.startsWith('```')) {
            const meta = parseFenceMeta(tLine.slice(3));
            const codeLines: string[] = [];
            j++;
            while (j < innerLines.length && !innerLines[j]!.trim().startsWith('```')) {
              codeLines.push(innerLines[j]!);
              j++;
            }
            if (j < innerLines.length) j++;
            tabs.push({
              language: meta.language,
              label: meta.label,
              code: codeLines.join('\n'),
            });
          } else {
            j++;
          }
        }
        if (tabs.length > 0) {
          nodes.push(<CodeBlock key={`cg-${keySeq++}`} tabs={tabs} />);
        }
        continue;
      }

      if (kind === 'note' || kind === 'tip' || kind === 'warning') {
        const variant: CalloutVariant = kind;
        nodes.push(
          <Callout key={`co-${keySeq++}`} variant={variant} title={customTitle}>
            {renderMarkdownBlocks(innerLines.join('\n'))}
          </Callout>,
        );
        continue;
      }
    }

    // 2. Standalone fenced code blocks
    if (trimmed.startsWith('```')) {
      const meta = parseFenceMeta(trimmed.slice(3));
      const codeLines: string[] = [];
      i++;
      while (i < lines.length && !lines[i]!.trim().startsWith('```')) {
        codeLines.push(lines[i]!);
        i++;
      }
      if (i < lines.length) i++;
      nodes.push(
        <CodeBlock
          key={`cb-${keySeq++}`}
          tabs={[{ language: meta.language, label: meta.label, code: codeLines.join('\n') }]}
        />,
      );
      continue;
    }

    // 3. Standalone @http endpoint declaration
    const endpoint = parseEndpointDirective(trimmed);
    if (endpoint) {
      nodes.push(
        <div key={`ep-${keySeq++}`} className="endpoint-row">
          {renderHttpEndpoint(endpoint.method, endpoint.path, endpoint.note)}
        </div>,
      );
      i++;
      continue;
    }

    // 4. Headings (# .. ####)
    const headingMatch = /^(#{1,4})\s+(.+)$/.exec(trimmed);
    if (headingMatch) {
      const level = headingMatch[1]!.length;
      const rawText = headingMatch[2]!.replace(/\s+#*$/, '').trim();
      const plain = rawText.replace(/`([^`]+)`/g, '$1');
      const baseId = slugifyHeading(plain);
      const count = (headingCounts.get(baseId) ?? 0) + 1;
      headingCounts.set(baseId, count);
      const id = count === 1 ? baseId : `${baseId}-${count}`;
      i++;

      if (level === 1 && options.stripTopH1 && !skippedTopH1) {
        skippedTopH1 = true;
        continue;
      }

      const content = renderInlineMarkdown(rawText);
      const Tag = (`h${level}` as 'h1' | 'h2' | 'h3' | 'h4');
      nodes.push(
        <Tag key={`h-${keySeq++}`} id={id} className={`md-h${level} heading-anchor-wrap`}>
          <span>{content}</span>
          {level >= 2 && (
            <a href={`#${id}`} className="heading-anchor-link" aria-label={`Anchor to ${plain}`}>
              #
            </a>
          )}
        </Tag>,
      );
      continue;
    }

    // 5. Horizontal Rule
    if (/^([-*_])\1{2,}$/.test(trimmed)) {
      nodes.push(<hr key={`hr-${keySeq++}`} className="md-hr" />);
      i++;
      continue;
    }

    // 6. GFM Table
    if (
      trimmed.includes('|') &&
      i + 1 < lines.length &&
      isTableSeparator(lines[i + 1]!)
    ) {
      const headers = splitTableRow(trimmed);
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && lines[i]!.trim().includes('|')) {
        rows.push(splitTableRow(lines[i]!));
        i++;
      }
      nodes.push(
        <div key={`tbl-${keySeq++}`} className="table-scroll">
          <table className="doc-table">
            <thead>
              <tr>
                {headers.map((h, hIdx) => (
                  <th key={hIdx}>{renderInlineMarkdown(h)}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((row, rIdx) => (
                <tr key={rIdx}>
                  {headers.map((_, cIdx) => (
                    <td key={cIdx}>{renderInlineMarkdown(row[cIdx] ?? '')}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>,
      );
      continue;
    }

    // 7. Blockquote
    if (trimmed.startsWith('>')) {
      const qLines: string[] = [];
      while (i < lines.length && lines[i]!.trim().startsWith('>')) {
        qLines.push(lines[i]!.trim().replace(/^>\s?/, ''));
        i++;
      }
      nodes.push(
        <blockquote key={`bq-${keySeq++}`} className="md-blockquote">
          {renderMarkdownBlocks(qLines.join('\n'))}
        </blockquote>,
      );
      continue;
    }

    // 8. Unordered & ordered lists
    if (/^[-*]\s+/.test(trimmed) || /^\d+\.\s+/.test(trimmed)) {
      const isOrdered = /^\d+\.\s+/.test(trimmed);
      const items: string[] = [];
      while (i < lines.length) {
        const cur = lines[i]!.trim();
        if (isOrdered && /^\d+\.\s+/.test(cur)) {
          items.push(cur.replace(/^\d+\.\s+/, ''));
          i++;
        } else if (!isOrdered && /^[-*]\s+/.test(cur)) {
          items.push(cur.replace(/^[-*]\s+/, ''));
          i++;
        } else {
          break;
        }
      }
      const ListTag = isOrdered ? 'ol' : 'ul';
      nodes.push(
        <ListTag key={`list-${keySeq++}`} className={isOrdered ? 'md-ol' : 'md-ul'}>
          {items.map((item, idx) => {
            const epItem = parseEndpointDirective(item);
            if (epItem) {
              return (
                <li key={idx} className="md-li">
                  {renderHttpEndpoint(
                    epItem.method,
                    epItem.path,
                    epItem.note ? `— ${epItem.note}` : undefined,
                  )}
                </li>
              );
            }
            return (
              <li key={idx} className="md-li">
                {renderInlineMarkdown(item)}
              </li>
            );
          })}
        </ListTag>,
      );
      continue;
    }

    // 9. Paragraph
    const pLines: string[] = [];
    while (i < lines.length) {
      const cur = lines[i]!.trim();
      if (
        !cur ||
        cur.startsWith('#') ||
        cur.startsWith('```') ||
        cur.startsWith(':::') ||
        cur.startsWith('@http ') ||
        cur.startsWith('>') ||
        /^[-*]\s+/.test(cur) ||
        /^\d+\.\s+/.test(cur)
      ) {
        break;
      }
      pLines.push(cur);
      i++;
    }
    if (pLines.length > 0) {
      nodes.push(
        <p key={`p-${keySeq++}`} className="md-p">
          {renderInlineMarkdown(pLines.join(' '))}
        </p>,
      );
    }
  }

  return nodes;
}
