import { Check, Copy } from 'lucide-react';
import { useState } from 'react';
import { tokenizeCodeLine } from '../lib/docsParser.ts';

export interface CodeTab {
  readonly label: string;
  readonly language: string;
  readonly code: string;
}

export interface CodeBlockProps {
  readonly tabs: readonly CodeTab[];
}

async function copyText(value: string): Promise<boolean> {
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(value);
      return true;
    } catch {
      // Fallback below
    }
  }
  try {
    const textarea = document.createElement('textarea');
    textarea.value = value;
    textarea.setAttribute('readonly', '');
    textarea.style.position = 'fixed';
    textarea.style.opacity = '0';
    document.body.appendChild(textarea);
    textarea.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(textarea);
    return ok;
  } catch {
    return false;
  }
}

export function CodeBlock({ tabs }: CodeBlockProps) {
  const [activeIndex, setActiveIndex] = useState(0);
  const [copied, setCopied] = useState(false);

  const safeIdx = activeIndex < tabs.length ? activeIndex : 0;
  const activeTab = tabs[safeIdx] ?? { label: 'text', language: 'text', code: '' };
  const isGroup = tabs.length > 1;
  const lines = activeTab.code.split('\n');

  const handleCopy = async () => {
    const ok = await copyText(activeTab.code);
    if (ok) {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    }
  };

  return (
    <div className="code-card">
      <div className="code-card-header">
        {isGroup ? (
          <div className="code-tabs" role="tablist" aria-label="Code examples">
            {tabs.map((tab, idx) => (
              <button
                key={`${tab.label}-${idx}`}
                type="button"
                role="tab"
                aria-selected={idx === safeIdx}
                className={`code-tab-btn ${idx === safeIdx ? 'active' : ''}`}
                onClick={() => {
                  setActiveIndex(idx);
                  setCopied(false);
                }}
              >
                {tab.label}
              </button>
            ))}
          </div>
        ) : (
          <span className="code-lang-label">
            {activeTab.label || activeTab.language || 'code'}
          </span>
        )}

        <button
          type="button"
          className={`copy-code-btn ${copied ? 'copied' : ''}`}
          onClick={() => void handleCopy()}
          aria-label="Copy code snippet"
        >
          {copied ? (
            <>
              <Check size={13} strokeWidth={2.4} aria-hidden="true" />
              <span>Copied</span>
            </>
          ) : (
            <>
              <Copy size={13} strokeWidth={2} aria-hidden="true" />
              <span>Copy</span>
            </>
          )}
        </button>
      </div>

      <pre className="code-pre">
        <code>
          {lines.map((line, lineIdx) => {
            const tokens = tokenizeCodeLine(line, activeTab.language);
            return (
              <div key={lineIdx}>
                {tokens.length === 0 ? (
                  '\n'
                ) : (
                  tokens.map((tok, tokIdx) =>
                    tok.kind === 'plain' ? (
                      <span key={tokIdx}>{tok.value}</span>
                    ) : (
                      <span key={tokIdx} className={`tok-${tok.kind}`}>
                        {tok.value}
                      </span>
                    ),
                  )
                )}
              </div>
            );
          })}
        </code>
      </pre>
    </div>
  );
}
