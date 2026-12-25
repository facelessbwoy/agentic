import { useState, useRef, useEffect } from 'react';
import type { KeyboardEvent, ChangeEvent } from 'react';
import { ArrowUp, Square } from 'lucide-react';
import type { ModelItem, ReasoningEffort } from '../types/agent.ts';
import { ModelPicker } from './modelPicker.tsx';
import { ReasoningPicker } from './reasoningPicker.tsx';

export interface ComposerProps {
  readonly models: readonly ModelItem[];
  readonly selectedModelId: string;
  readonly onSelectModel: (modelId: string) => void;
  readonly reasoningEffort: ReasoningEffort;
  readonly onChangeReasoning: (effort: ReasoningEffort) => void;
  readonly isStreaming: boolean;
  readonly onSubmit: (prompt: string) => void;
  readonly onStop: () => void;
}

export function Composer({
  models,
  selectedModelId,
  onSelectModel,
  reasoningEffort,
  onChangeReasoning,
  isStreaming,
  onSubmit,
  onStop,
}: ComposerProps) {
  const [prompt, setPrompt] = useState('');
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    if (textareaRef.current) {
      textareaRef.current.style.height = 'auto';
      const scrollHeight = textareaRef.current.scrollHeight;
      textareaRef.current.style.height = `${Math.min(scrollHeight, 200)}px`;
    }
  }, [prompt]);

  function handleKeyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      handleSubmit();
    }
  }

  function handleSubmit() {
    const trimmed = prompt.trim();
    if (!trimmed || isStreaming) return;
    onSubmit(trimmed);
    setPrompt('');
    if (textareaRef.current) {
      textareaRef.current.style.height = 'auto';
    }
  }

  return (
    <div className="composer-container">
      <div className="composer-card">
        <textarea
          ref={textareaRef}
          value={prompt}
          onChange={(e: ChangeEvent<HTMLTextAreaElement>) => setPrompt(e.target.value)}
          onKeyDown={handleKeyDown}
          placeholder="Ask the agent to build, inspect, search, or edit..."
          className="composer-textarea"
          rows={1}
          disabled={isStreaming}
        />

        <div className="composer-toolbar">
          <div className="composer-toolbar-left">
            <ModelPicker
              models={models}
              selectedModelId={selectedModelId}
              onSelectModel={onSelectModel}
              disabled={isStreaming}
            />
            <ReasoningPicker
              value={reasoningEffort}
              onChange={onChangeReasoning}
              disabled={isStreaming}
            />
          </div>

          <div className="composer-toolbar-right">
            <span
              style={{
                fontSize: '11px',
                color: 'var(--text-muted)',
                marginRight: 6,
                display: 'none',
              }}
              className="desktop-only-inline"
            >
              ↵ Send
            </span>

            {isStreaming ? (
              <button
                type="button"
                onClick={onStop}
                className="flat-btn flat-btn-secondary"
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 6,
                  padding: '6px 12px',
                  color: 'var(--error)',
                  borderColor: 'var(--border)',
                }}
                title="Stop execution"
              >
                <Square size={13} fill="currentColor" />
                <span>Stop</span>
              </button>
            ) : (
              <button
                type="button"
                onClick={handleSubmit}
                disabled={!prompt.trim()}
                className="flat-btn flat-btn-primary"
                style={{
                  padding: '6px 12px',
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 6,
                  opacity: prompt.trim() ? 1 : 0.5,
                  cursor: prompt.trim() ? 'pointer' : 'default',
                }}
                title="Send instruction"
              >
                <ArrowUp size={14} />
                <span>Run</span>
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
