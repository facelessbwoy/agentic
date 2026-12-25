/**
 * WhatsApp Formatting Prompt & Deterministic Markdown-to-WhatsApp Sanitizer.
 *
 * WhatsApp only renders 8 native text formatting constructs (*bold*, _italic_,
 * ~strikethrough~, ```monospace```, `inline code`, flat - / * bullet lists,
 * flat 1. numbered lists, and > quotes) plus raw auto-detected URLs and Unicode.
 * Headings (#), **bold**, ~~strike~~, [label](url), tables, --- rules, and
 * $LaTeX$ render as raw characters and must be avoided or converted.
 */

export const WHATSAPP_FORMATTING_PROMPT = [
  'WhatsApp Formatting Rules (STRICTLY follow these — WhatsApp does NOT render standard Markdown):',
  '- Supported styles ONLY (markers must touch the text, no inner spaces):',
  '  - Bold: *text* (NEVER **text**)',
  '  - Italic: _text_ (NEVER _ text _ with spaces)',
  '  - Strikethrough: ~text~ (NEVER ~~text~~)',
  '  - Monospace code block: ```code```',
  '  - Inline code: `code`',
  '  - Flat bullet list: - item (or * item) — NO nested/indented sub-lists',
  '  - Flat numbered list: 1. item, 2. item',
  '  - Blockquote: > quoted line (prefix EVERY quoted line with "> ")',
  '  - Valid nesting: *_bold italic_*, *~bold strike~*, _~italic strike~_, *_~all three~_*',
  '- NEVER use unsupported Markdown or LaTeX:',
  '  - NO # / ## / ### headings -> use *HEADING* or *📌 HEADING* (optionally followed by ─────────────)',
  '  - NO **bold**, ~~strike~~, or __underline__',
  '  - NO [text](url) links -> write "Label: https://example.com" or bare URL (or https://wa.me/<digits> for tappable phone numbers)',
  '  - NO ![alt](url) image syntax -> write image files to the workspace to send them as media',
  '  - NO Markdown tables (| col | val |) -> format structured items as clean flat bullet lines like "- *Velocity:* 4.85 × 10⁷ m/s"',
  '  - NO --- or *** horizontal rules -> omit or use ─────────────',
  '  - NO $...$ or $$...$$ LaTeX (no \\times, \\frac, \\text{}, ^{}, \\phi) -> use plain readable Unicode math: × ÷ ± ≈ ≤ ≥ ≠ √ Δ π φ λ Ω μ ⁰¹²³⁴⁵⁶⁷⁸⁹⁻⁺ ₀₁₂₃₄₅₆₇₈₉ (example: 4.85 × 10⁷ m/s, 6.63 × 10⁻³⁴ J·s, φ = 1.46 eV)',
  '- Use emojis (✅ ❌ ⚠️ 📌 ➡️ •) and line breaks cleanly for scannable mobile messages.',
].join('\n');

const SUPERSCRIPT_MAP: Readonly<Record<string, string>> = {
  '0': '⁰',
  '1': '¹',
  '2': '²',
  '3': '³',
  '4': '⁴',
  '5': '⁵',
  '6': '⁶',
  '7': '⁷',
  '8': '⁸',
  '9': '⁹',
  '+': '⁺',
  '-': '⁻',
  '=': '⁼',
  '(': '⁽',
  ')': '⁾',
  n: 'ⁿ',
  i: 'ⁱ',
};

const SUBSCRIPT_MAP: Readonly<Record<string, string>> = {
  '0': '₀',
  '1': '₁',
  '2': '₂',
  '3': '₃',
  '4': '₄',
  '5': '₅',
  '6': '₆',
  '7': '₇',
  '8': '₈',
  '9': '₉',
  '+': '₊',
  '-': '₋',
  '=': '₌',
  '(': '₍',
  ')': '₎',
};

const LATEX_SYMBOLS: ReadonlyArray<readonly [RegExp, string]> = [
  [/\\times\b/g, '×'],
  [/\\cdot\b/g, '·'],
  [/\\div\b/g, '÷'],
  [/\\pm\b/g, '±'],
  [/\\mp\b/g, '∓'],
  [/\\approx\b/g, '≈'],
  [/\\equiv\b/g, '≡'],
  [/\\propto\b/g, '∝'],
  [/\\leq?\b/g, '≤'],
  [/\\geq?\b/g, '≥'],
  [/\\neq?\b/g, '≠'],
  [/\\infty\b/g, '∞'],
  [/\\rightarrow\b|\\to\b/g, '→'],
  [/\\leftarrow\b/g, '←'],
  [/\\Rightarrow\b/g, '⇒'],
  [/\\leftrightarrow\b/g, '↔'],
  [/\\degree\b|\\circ\b/g, '°'],
  [/\\alpha\b/g, 'α'],
  [/\\beta\b/g, 'β'],
  [/\\gamma\b/g, 'γ'],
  [/\\Gamma\b/g, 'Γ'],
  [/\\delta\b/g, 'δ'],
  [/\\Delta\b/g, 'Δ'],
  [/\\varepsilon\b|\\epsilon\b/g, 'ε'],
  [/\\theta\b/g, 'θ'],
  [/\\Theta\b/g, 'Θ'],
  [/\\lambda\b/g, 'λ'],
  [/\\Lambda\b/g, 'Λ'],
  [/\\mu\b/g, 'μ'],
  [/\\nu\b/g, 'ν'],
  [/\\pi\b/g, 'π'],
  [/\\Pi\b/g, 'Π'],
  [/\\rho\b/g, 'ρ'],
  [/\\sigma\b/g, 'σ'],
  [/\\Sigma\b/g, 'Σ'],
  [/\\tau\b/g, 'τ'],
  [/\\varphi\b|\\phi\b/g, 'φ'],
  [/\\Phi\b/g, 'Φ'],
  [/\\omega\b/g, 'ω'],
  [/\\Omega\b/g, 'Ω'],
  [/\\ohm\b/g, 'Ω'],
  [/\\partial\b/g, '∂'],
  [/\\nabla\b/g, '∇'],
  [/\\sum\b/g, '∑'],
  [/\\prod\b/g, '∏'],
  [/\\int\b/g, '∫'],
  [/\\sin\b/g, 'sin'],
  [/\\cos\b/g, 'cos'],
  [/\\tan\b/g, 'tan'],
  [/\\log\b/g, 'log'],
  [/\\ln\b/g, 'ln'],
  [/\\left\b/g, ''],
  [/\\right\b/g, ''],
  [/\\,/g, ' '],
  [/\\;/g, ' '],
  [/\\!/g, ''],
  [/\\quad\b/g, '  '],
  [/\\qquad\b/g, '    '],
];

function toScriptChars(raw: string, map: Readonly<Record<string, string>>): string | null {
  let out = '';
  for (const ch of raw.trim()) {
    const mapped = map[ch];
    if (!mapped) return null;
    out += mapped;
  }
  return out;
}

export function convertLatexExpressionToUnicode(expr: string): string {
  let s = expr.trim();

  // Unwrap \text{...}, \mathrm{...}, \mathbf{...}, \mathit{...}, \operatorname{...}, \unit{...}
  for (let pass = 0; pass < 3; pass++) {
    s = s.replace(/\\(?:text|mathrm|mathbf|mathit|operatorname|mathsf|unit)\{([^{}]*)\}/g, '$1');
    s = s.replace(/\\sqrt\{([^{}]*)\}/g, '√($1)');
    s = s.replace(/\\frac\{([^{}]*)\}\{([^{}]*)\}/g, '($1)/($2)');
  }

  for (const [pattern, replacement] of LATEX_SYMBOLS) {
    s = s.replace(pattern, replacement);
  }

  // Braced superscripts/subscripts like 10^{-34} or x_{max}
  s = s.replace(/\^\{([^{}]+)\}/g, (_m, inner: string) => {
    const sup = toScriptChars(inner, SUPERSCRIPT_MAP);
    return sup ?? `^(${inner})`;
  });
  s = s.replace(/_\{([^{}]+)\}/g, (_m, inner: string) => {
    const sub = toScriptChars(inner, SUBSCRIPT_MAP);
    return sub ?? `_${inner}`;
  });

  // Single-char superscripts/subscripts like 10^7 or v_1
  s = s.replace(/\^([0-9+\-ni])/g, (_m, ch: string) => SUPERSCRIPT_MAP[ch] ?? `^${ch}`);
  s = s.replace(/_([0-9+\-])/g, (_m, ch: string) => SUBSCRIPT_MAP[ch] ?? `_${ch}`);

  // Clean up redundant outer parentheses around single-token fractions like (a)/(b) -> a/b
  s = s.replace(/\(([A-Za-z0-9.]+)\)\/\(([A-Za-z0-9.]+)\)/g, '$1/$2');
  // Strip remaining simple braces
  s = s.replace(/[{}]/g, '');
  // Collapse excess spaces
  s = s.replace(/[ \t]{2,}/g, ' ').trim();
  return s;
}

function splitTableRow(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, '').replace(/\|$/, '');
  return trimmed.split('|').map((cell) => cell.trim());
}

function isMarkdownTableSeparator(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.includes('|') || !trimmed.includes('-')) return false;
  const cells = splitTableRow(trimmed);
  return cells.length > 0 && cells.every((cell) => /^:?-{2,}:?$/.test(cell));
}

function convertMarkdownTables(text: string): string {
  const lines = text.split('\n');
  const out: string[] = [];
  let i = 0;

  while (i < lines.length) {
    const headerLine = lines[i]!;
    const sepLine = lines[i + 1];
    if (
      headerLine.includes('|') &&
      sepLine !== undefined &&
      isMarkdownTableSeparator(sepLine)
    ) {
      const headers = splitTableRow(headerLine);
      i += 2;
      while (i < lines.length && lines[i]!.trim().startsWith('|') && lines[i]!.includes('|')) {
        const rowCells = splitTableRow(lines[i]!);
        if (rowCells.some((c) => c.length > 0)) {
          if (headers.length === 2 && rowCells.length >= 2) {
            const label = rowCells[0]!.replace(/^\*+|\*+$/g, '').trim();
            const value = rowCells[1]!;
            out.push(label ? `- *${label}:* ${value}` : `- ${value}`);
          } else {
            const parts: string[] = [];
            for (let c = 0; c < rowCells.length; c++) {
              const val = rowCells[c]!;
              if (!val) continue;
              const hdr = headers[c]?.replace(/^\*+|\*+$/g, '').trim();
              parts.push(hdr ? `*${hdr}:* ${val}` : val);
            }
            if (parts.length > 0) {
              out.push(`- ${parts.join(' · ')}`);
            }
          }
        }
        i++;
      }
      continue;
    }

    out.push(headerLine);
    i++;
  }

  return out.join('\n');
}

function looksLikeLatexContent(inner: string): boolean {
  if (!inner || inner.includes('\n')) return false;
  // Avoid mangling currency pairs like "$50 and $60"
  if (/^\d+(?:[.,]\d+)?(?:\s|$)/.test(inner)) return false;
  return (
    inner.includes('\\') ||
    inner.includes('^') ||
    inner.includes('{') ||
    /[=+\-*/<>]/.test(inner) ||
    /^[A-Za-z](?:_[A-Za-z0-9]+)?$/.test(inner.trim())
  );
}

/**
 * Deterministically converts Markdown / LaTeX / table constructs into clean
 * WhatsApp-native syntax while leaving fenced code blocks and inline code intact.
 */
export function formatMarkdownForWhatsapp(input: string): string {
  if (!input) return input;

  const placeholders: string[] = [];
  const stash = (raw: string): string => {
    const idx = placeholders.length;
    placeholders.push(raw);
    return `\u0000WA_CODE_${idx}\u0000`;
  };

  // 1. Protect fenced code blocks and inline code spans
  let text = input.replace(/```[\s\S]*?```/g, (m) => stash(m));
  text = text.replace(/`[^`\n]+`/g, (m) => stash(m));

  // 2. Convert Markdown images & links before touching URLs
  text = text.replace(/!\[([^\]]*)\]\(([^)\s]+)\)/g, (_m, alt: string, url: string) => {
    const cleanAlt = alt.trim();
    return cleanAlt ? `${cleanAlt}: ${url}` : url;
  });
  text = text.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_m, label: string, url: string) => {
    const cleanLabel = label.trim();
    if (!cleanLabel || cleanLabel === url) return url;
    return `${cleanLabel}: ${url}`;
  });

  // 3. Protect bare URLs so underscore/italic cleanup never touches query/path params
  text = text.replace(/https?:\/\/[^\s<>)"]+/g, (m) => stash(m));

  // 4. Convert LaTeX block & inline expressions into clean Unicode math
  text = text.replace(/\$\$([\s\S]+?)\$\$/g, (_m, inner: string) =>
    convertLatexExpressionToUnicode(inner),
  );
  text = text.replace(/\\\((.+?)\\\)/g, (_m, inner: string) =>
    convertLatexExpressionToUnicode(inner),
  );
  text = text.replace(/\\\[([\s\S]+?)\\\]/g, (_m, inner: string) =>
    convertLatexExpressionToUnicode(inner),
  );
  text = text.replace(/(?<!\\)\$([^$\n]+?)\$/g, (full, inner: string) =>
    looksLikeLatexContent(inner) ? convertLatexExpressionToUnicode(inner) : full,
  );

  // 5. Convert Markdown tables into flat bullet lists
  text = convertMarkdownTables(text);

  // 6. Convert horizontal rules (---, ***, ___) to clean Unicode divider
  text = text.replace(/^[ \t]*(?:-{3,}|\*{3,}|_{3,})[ \t]*$/gm, '─────────────');

  // 7. Convert # / ## / ### headings to bold WhatsApp lines
  text = text.replace(/^[ \t]*#{1,6}[ \t]+(.+?)[ \t]*#*$/gm, (_m, heading: string) => {
    const cleaned = heading.replace(/\*\*/g, '').replace(/__/g, '').trim();
    return cleaned ? `*${cleaned}*` : '';
  });

  // 8. Convert Markdown ***bold italic***, **bold**, __bold/underline__, and ~~strikethrough~~
  text = text.replace(/\*\*\*([^*\n]+?)\*\*\*/g, '*_$1_*');
  text = text.replace(/\*\*([^*\n]+?)\*\*/g, '*$1*');
  text = text.replace(/__([^_\n]+?)__/g, '*$1*');
  text = text.replace(/~~([^~\n]+?)~~/g, '~$1~');

  // 9. Flatten indented/nested bullet and numbered lists (WhatsApp only supports flat lists)
  text = text.replace(/^[ \t]{2,}([-*])[ \t]+/gm, '$1 ');
  text = text.replace(/^[ \t]{2,}(\d+\.)[ \t]+/gm, '$1 ');

  // 10. Collapse excessive blank lines (3+ -> 2)
  text = text.replace(/\n{3,}/g, '\n\n');

  // 11. Restore stashed code blocks and URLs
  text = text.replace(/\u0000WA_CODE_(\d+)\u0000/g, (_m, idxStr: string) => {
    return placeholders[Number(idxStr)] ?? '';
  });

  return text.trim();
}
