import { memo, useState } from 'react';
import {
  Bot, Check, ChevronRight, CircleSlash, Clock, Download, FilePen, FilePlus2, FileText, FolderSearch,
  Globe, Loader2, Plug, Search, Sparkles, Terminal, TextSearch, TriangleAlert, Wrench,
  type LucideIcon,
} from 'lucide-react';
import type { ToolBlock } from '../lib/types.ts';
import { CopyButton, Markdown } from './Markdown.tsx';

const str = (v: unknown) => (typeof v === 'string' ? v : '');

interface Meta {
  icon: LucideIcon;
  label: string;
  summary: string;
}

function describe(tool: ToolBlock): Meta {
  const { name, input = {} } = tool;
  const i = input;
  switch (name) {
    case 'getTime': return {
      icon: Clock,
      label: str(i.description) || tool.progressLabel || 'Checking the time',
      summary: str(i.location),
    };
    case 'bash': return { icon: Terminal, label: 'Run', summary: str(i.command) };
    case 'read': return {
      icon: FileText,
      label: 'Read',
      summary: str(i.entry) ? `${str(i.path)} :: ${str(i.entry)}` : str(i.path),
    };
    case 'write': return { icon: FilePlus2, label: 'Write', summary: str(i.path) };
    case 'edit': return { icon: FilePen, label: 'Edit', summary: str(i.path) };
    case 'glob': return { icon: FolderSearch, label: 'Find files', summary: str(i.pattern) };
    case 'grep': return { icon: TextSearch, label: 'Search code', summary: str(i.pattern) };
    case 'web_search': return { icon: Search, label: 'Search web', summary: str(i.query) };
    case 'web_fetch': return { icon: Globe, label: 'Fetch', summary: str(i.url) };
    case 'spawn_agent': return { icon: Bot, label: 'Delegate', summary: str(i.description) };
    case 'skill': return { icon: Sparkles, label: 'Skill', summary: str(i.name) };
    case 'find_skills': return {
      icon: Search,
      label: 'Find skills',
      summary: `${str(i.query) || 'featured'} (${str(i.source) || 'all'})`,
    };
    case 'install_skill': return {
      icon: Download,
      label: 'Install skill',
      summary: `${str(i.skillId)} (${str(i.source)})`,
    };
    default: {
      const mcp = name.startsWith('mcp');
      return { icon: mcp ? Plug : Wrench, label: tool.progressLabel || name, summary: JSON.stringify(i).slice(0, 120) };
    }
  }
}

function Section({ title, text }: { title: string; text: string }) {
  return (
    <div className="tool-section">
      <div className="tool-section-head">
        <span>{title}</span>
        <CopyButton text={text} />
      </div>
      <pre>{text}</pre>
    </div>
  );
}

function Body({ tool }: { tool: ToolBlock }) {
  const i = tool.input ?? {};
  let request;
  if (tool.name === 'bash') request = <Section title="Command" text={str(i.command)} />;
  else if (tool.name === 'write') request = <Section title={str(i.path)} text={str(i.content)} />;
  else if (tool.name === 'edit') {
    request = (
      <div className="diff">
        <pre className="del">{str(i.old_string)}</pre>
        <pre className="add">{str(i.new_string)}</pre>
      </div>
    );
  } else {
    request = <Section title="Input" text={tool.input ? JSON.stringify(i, null, 2) : tool.args} />;
  }

  return (
    <div className="tool-body">
      {request}
      {tool.output && <Section title={tool.status === 'error' ? 'Error' : 'Output'} text={tool.output} />}
      {tool.truncated && <p className="hint">Output shortened for display.</p>}
      {tool.spilledPath && <p className="hint">Full output saved on the server: {tool.spilledPath}</p>}
    </div>
  );
}

const STATUS = {
  running: <Loader2 size={14} className="spin" aria-label="Running" />,
  done: <Check size={14} className="ok" aria-label="Done" />,
  error: <TriangleAlert size={14} className="bad" aria-label="Failed" />,
  stopped: <CircleSlash size={14} className="muted" aria-label="Stopped" />,
};

export const ToolCall = memo(function ToolCall({ tool }: { tool: ToolBlock }) {
  const [open, setOpen] = useState(false);
  const { icon: Icon, label, summary } = describe(tool);

  return (
    <div className={`tool ${tool.status}`}>
      <button type="button" className="tool-head" aria-expanded={open} onClick={() => setOpen(!open)}>
        <ChevronRight size={14} className={open ? 'chevron open' : 'chevron'} />
        <Icon size={14} />
        <span className="tool-label">{label}</span>
        <span className="tool-summary">{summary}</span>
        {tool.media?.renderedPages ? (
          <span className="pill-tag">
            {tool.media.renderedPages}p img{tool.media.pageCount ? ` / ${tool.media.pageCount}p` : ''}
          </span>
        ) : tool.media?.pageCount ? (
          <span className="pill-tag">
            {tool.media.pageCount}p{tool.media.pathway === 'native_document' ? ' PDF' : ' text'}
          </span>
        ) : tool.media?.imageCount ? (
          <span className="pill-tag">{tool.media.imageCount} img</span>
        ) : null}
        {tool.durationMs !== undefined && (
          <span className="tool-time">
            {tool.durationMs < 1000 ? `${tool.durationMs}ms` : `${(tool.durationMs / 1000).toFixed(1)}s`}
          </span>
        )}
        {STATUS[tool.status]}
      </button>

      {tool.subagents.map((a) => (
        <details className="subagent" key={a.id}>
          <summary>
            <Bot size={13} />
            <strong>{a.type}</strong>
            <span className="tool-summary">{a.description}</span>
            <span className="tool-time">
              {a.status === 'running' ? `working, ${a.steps} steps` : `${a.status} in ${a.turns ?? 0} turns`}
            </span>
          </summary>
          <p className="hint">{a.model}</p>
          {a.preview && <Markdown text={a.preview} />}
        </details>
      ))}

      {open && <Body tool={tool} />}
    </div>
  );
});
