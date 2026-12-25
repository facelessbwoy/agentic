import { memo, useState, type ReactNode } from 'react';
import { Check, Copy } from 'lucide-react';

/*
 * Small Markdown renderer. It only builds React elements (no innerHTML), so
 * model output cannot inject markup.
 */

const INLINE = /(`[^`\n]+`)|(\*\*[^*\n]+\*\*)|(\*[^*\s][^*\n]*\*)|(\[[^\]\n]+\]\([^)\s]+\))|(https?:\/\/[^\s<>()]+[^\s<>().,;:!?'"])/g;

function link(href: string, label: ReactNode, key: number) {
  if (!/^(https?:|mailto:)/i.test(href)) return <span key={key}>{label}</span>;
  return (
    <a key={key} href={href} target="_blank" rel="noreferrer noopener">
      {label}
    </a>
  );
}

function inline(text: string): ReactNode[] {
  const out: ReactNode[] = [];
  let last = 0;
  for (const match of text.matchAll(INLINE)) {
    const [token, code, bold, italic, mdLink, url] = match;
    const key = match.index;
    out.push(text.slice(last, key));
    if (code) out.push(<code key={key}>{code.slice(1, -1)}</code>);
    else if (bold) out.push(<strong key={key}>{inline(bold.slice(2, -2))}</strong>);
    else if (italic) out.push(<em key={key}>{inline(italic.slice(1, -1))}</em>);
    else if (mdLink) {
      const split = mdLink.indexOf('](');
      out.push(link(mdLink.slice(split + 2, -1), mdLink.slice(1, split), key));
    } else if (url) out.push(link(url, url, key));
    last = key + token.length;
  }
  out.push(text.slice(last));
  return out;
}

export function CopyButton({ text, label = 'Copy' }: { text: string; label?: string }) {
  const [done, setDone] = useState(false);
  return (
    <button
      type="button"
      className="icon-btn small"
      title={label}
      aria-label={label}
      onClick={() => {
        void navigator.clipboard?.writeText(text).then(() => {
          setDone(true);
          setTimeout(() => setDone(false), 1500);
        });
      }}
    >
      {done ? <Check size={13} /> : <Copy size={13} />}
    </button>
  );
}

const cells = (row: string) =>
  row.trim().replace(/^\||\|$/g, '').split('|').map((c) => c.trim());

const BLOCK_START = /^(\s*(```|#{1,6}\s|>|[-*+]\s|\d+[.)]\s)|\s*\|)/;

function blocks(source: string): ReactNode[] {
  const lines = source.split('\n');
  const out: ReactNode[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i]!;
    const key = i;
    const fence = line.match(/^\s*```([\w+-]*)/);
    const heading = line.match(/^(#{1,6})\s+(.*)/);
    const bullet = line.match(/^\s*([-*+]|\d+[.)])\s+/);

    if (!line.trim()) {
      i++;
    } else if (fence) {
      const body: string[] = [];
      for (i++; i < lines.length && !/^\s*```\s*$/.test(lines[i]!); i++) body.push(lines[i]!);
      i++;
      const code = body.join('\n');
      out.push(
        <div className="code" key={key}>
          <div className="code-head">
            <span>{fence[1] || 'text'}</span>
            <CopyButton text={code} label="Copy code" />
          </div>
          <pre>
            <code>{code}</code>
          </pre>
        </div>,
      );
    } else if (heading) {
      const Tag = `h${Math.min(heading[1]!.length + 1, 6)}` as 'h2';
      out.push(<Tag key={key}>{inline(heading[2]!)}</Tag>);
      i++;
    } else if (line.trim().startsWith('|') && /^\s*\|[\s:|-]+$/.test(lines[i + 1] ?? '')) {
      const head = cells(line);
      const rows: string[][] = [];
      for (i += 2; i < lines.length && lines[i]!.trim().startsWith('|'); i++) {
        rows.push(cells(lines[i]!));
      }
      out.push(
        <div className="table-wrap" key={key}>
          <table>
            <thead>
              <tr>{head.map((c, n) => <th key={n}>{inline(c)}</th>)}</tr>
            </thead>
            <tbody>
              {rows.map((r, n) => (
                <tr key={n}>{r.map((c, m) => <td key={m}>{inline(c)}</td>)}</tr>
              ))}
            </tbody>
          </table>
        </div>,
      );
    } else if (bullet) {
      const ordered = /\d/.test(bullet[1]!);
      const items: { text: string; depth: number }[] = [];
      while (i < lines.length) {
        const m = lines[i]!.match(/^(\s*)([-*+]|\d+[.)])\s+(.*)/);
        if (m) items.push({ text: m[3]!, depth: Math.floor(m[1]!.length / 2) });
        else if (/^\s{2,}\S/.test(lines[i]!)) items.at(-1)!.text += ` ${lines[i]!.trim()}`;
        else break;
        i++;
      }
      const List = ordered ? 'ol' : 'ul';
      out.push(
        <List key={key} start={ordered ? parseInt(bullet[1]!, 10) : undefined}>
          {items.map((item, n) => (
            <li key={n} style={item.depth ? { marginLeft: item.depth * 18 } : undefined}>
              {inline(item.text)}
            </li>
          ))}
        </List>,
      );
    } else if (line.startsWith('>')) {
      const quote: string[] = [];
      for (; i < lines.length && lines[i]!.startsWith('>'); i++) {
        quote.push(lines[i]!.replace(/^>\s?/, ''));
      }
      out.push(<blockquote key={key}>{blocks(quote.join('\n'))}</blockquote>);
    } else {
      const para = [line];
      for (i++; i < lines.length && lines[i]!.trim() && !BLOCK_START.test(lines[i]!); i++) {
        para.push(lines[i]!);
      }
      out.push(<p key={key}>{inline(para.join('\n'))}</p>);
    }
  }
  return out;
}

export const Markdown = memo(function Markdown({ text }: { text: string }) {
  return <div className="md">{blocks(text)}</div>;
});
