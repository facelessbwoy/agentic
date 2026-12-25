import { useState, useEffect, useRef } from 'react';
import type { SessionItem, ModelItem, ReasoningEffort, MessageItem, TurnItem } from '../types/agent.ts';
import {
  getSavedSessions,
  saveSessions,
  getActiveSessionId,
  setActiveSessionId,
  getLastModel,
  setLastModel,
  getLastReasoningEffort,
  setLastReasoningEffort,
} from '../lib/storage.ts';
import { fetchModels, fetchSkills, fetchPlugins } from '../lib/api.ts';
import { runChatStream } from '../lib/stream.ts';
import { Header } from '../components/header.tsx';
import { Sidebar } from '../components/sidebar.tsx';
import { Timeline } from '../components/timeline.tsx';
import { Composer } from '../components/composer.tsx';
import { Inspector } from '../components/inspector.tsx';
import { ExtensionsModal } from '../components/extensionsModal.tsx';

export interface AgentPageProps {
  readonly currentRoute: string;
  readonly onNavigate: (route: string) => void;
  readonly theme: 'light' | 'dark';
  readonly onToggleTheme: () => void;
}

function createInitialSession(model: string, reasoning: ReasoningEffort): SessionItem {
  const id = `sess_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  return {
    id,
    title: 'New Workspace Session',
    lastActive: Date.now(),
    turnCount: 0,
    totalTokens: 0,
    promptTokens: 0,
    completionTokens: 0,
    model,
    reasoningEffort: reasoning,
    messages: [],
  };
}

export function AgentPage({
  currentRoute,
  onNavigate,
  theme,
  onToggleTheme,
}: AgentPageProps) {
  const [models, setModels] = useState<ModelItem[]>([]);
  const [sessions, setSessions] = useState<SessionItem[]>(() => {
    const saved = getSavedSessions();
    if (saved.length > 0) return saved;
    return [createInitialSession(getLastModel(), getLastReasoningEffort())];
  });

  const [currentSessionId, setCurrentSessionIdState] = useState<string>(() => {
    const active = getActiveSessionId();
    if (active && sessions.some((s) => s.id === active)) return active;
    return sessions[0]?.id || '';
  });

  const [isStreaming, setIsStreaming] = useState(false);
  const [isMobileSidebarOpen, setIsMobileSidebarOpen] = useState(false);
  const [isInspectorOpen, setIsInspectorOpen] = useState(true);
  const [isExtensionsOpen, setIsExtensionsOpen] = useState(false);
  const [skillsCount, setSkillsCount] = useState(0);
  const [pluginsCount, setPluginsCount] = useState(0);

  const abortControllerRef = useRef<AbortController | null>(null);

  // Load models & extension stats on mount
  useEffect(() => {
    async function loadInitial() {
      try {
        const [modelList, skillList, pluginList] = await Promise.all([
          fetchModels(),
          fetchSkills().catch(() => []),
          fetchPlugins().catch(() => []),
        ]);
        setModels(modelList);
        setSkillsCount(skillList.length);
        setPluginsCount(pluginList.length);

        if (modelList.length > 0) {
          // If current session model is not in model list, set to first
          setSessions((prev) =>
            prev.map((s) => {
              if (!modelList.some((m) => m.id === s.model)) {
                return { ...s, model: modelList[0].id };
              }
              return s;
            })
          );
        }
      } catch (err) {
        console.error('Failed to load initial models or extensions:', err);
      }
    }
    loadInitial();
  }, []);

  // Sync sessions to localStorage
  useEffect(() => {
    saveSessions(sessions);
  }, [sessions]);

  // Sync activeSessionId to localStorage
  useEffect(() => {
    if (currentSessionId) {
      setActiveSessionId(currentSessionId);
    }
  }, [currentSessionId]);

  const currentSession =
    sessions.find((s) => s.id === currentSessionId) ||
    sessions[0] ||
    createInitialSession(getLastModel(), getLastReasoningEffort());

  function handleSelectSession(sessionId: string) {
    if (isStreaming) return;
    setCurrentSessionIdState(sessionId);
  }

  function handleNewSession() {
    if (isStreaming) return;
    const newSession = createInitialSession(currentSession.model, currentSession.reasoningEffort);
    setSessions((prev) => [newSession, ...prev]);
    setCurrentSessionIdState(newSession.id);
  }

  function handleDeleteSession(sessionId: string) {
    if (isStreaming && currentSessionId === sessionId) return;
    const remaining = sessions.filter((s) => s.id !== sessionId);
    if (remaining.length === 0) {
      const fallback = createInitialSession(currentSession.model, currentSession.reasoningEffort);
      setSessions([fallback]);
      setCurrentSessionIdState(fallback.id);
    } else {
      setSessions(remaining);
      if (currentSessionId === sessionId) {
        setCurrentSessionIdState(remaining[0].id);
      }
    }
  }

  function handleSelectModel(modelId: string) {
    setLastModel(modelId);
    setSessions((prev) =>
      prev.map((s) => (s.id === currentSessionId ? { ...s, model: modelId } : s))
    );
  }

  function handleChangeReasoning(effort: ReasoningEffort) {
    setLastReasoningEffort(effort);
    setSessions((prev) =>
      prev.map((s) => (s.id === currentSessionId ? { ...s, reasoningEffort: effort } : s))
    );
  }

  function handleStop() {
    if (abortControllerRef.current) {
      abortControllerRef.current.abort();
      abortControllerRef.current = null;
    }
    setIsStreaming(false);
  }

  async function handleSubmitPrompt(promptText: string) {
    if (isStreaming || !promptText.trim()) return;

    const userMessage: MessageItem = {
      id: `usr_${Date.now()}`,
      role: 'user',
      content: promptText.trim(),
      timestamp: Date.now(),
    };

    const initialTurn: TurnItem = {
      turnNumber: 1,
      model: currentSession.model,
      thinking: '',
      toolCalls: [],
      subagents: [],
      compactions: [],
      recoveries: [],
    };

    const assistantMessageId = `ast_${Date.now()}`;
    const assistantMessage: MessageItem = {
      id: assistantMessageId,
      role: 'assistant',
      content: '',
      turns: [initialTurn],
      timestamp: Date.now(),
      status: 'streaming',
    };

    // Auto-update session title if it's the first message
    const isFirstMessage = currentSession.messages.length === 0;
    const titleSnippet = isFirstMessage
      ? promptText.trim().slice(0, 36) + (promptText.trim().length > 36 ? '...' : '')
      : currentSession.title;

    // Append user & assistant messages to current session
    setSessions((prev) =>
      prev.map((s) => {
        if (s.id !== currentSessionId) return s;
        return {
          ...s,
          title: titleSnippet,
          lastActive: Date.now(),
          messages: [...s.messages, userMessage, assistantMessage],
        };
      })
    );

    setIsStreaming(true);
    const controller = new AbortController();
    abortControllerRef.current = controller;

    // Build API messages payload
    const apiMessages = [
      ...currentSession.messages.map((m) => ({ role: m.role, content: m.content })),
      { role: 'user', content: promptText.trim() },
    ];

    try {
      await runChatStream({
        sessionId: currentSession.id,
        model: currentSession.model,
        messages: apiMessages,
        reasoningEffort: currentSession.reasoningEffort,
        signal: controller.signal,

        onTextDelta: (deltaText) => {
          setSessions((prev) =>
            prev.map((s) => {
              if (s.id !== currentSessionId) return s;
              const msgs = [...s.messages];
              const target = msgs.find((m) => m.id === assistantMessageId);
              if (target) {
                target.content += deltaText;
              }
              return { ...s, messages: msgs };
            })
          );
        },

        onThinkingDelta: (deltaThinking) => {
          setSessions((prev) =>
            prev.map((s) => {
              if (s.id !== currentSessionId) return s;
              const msgs = [...s.messages];
              const target = msgs.find((m) => m.id === assistantMessageId);
              if (target && target.turns && target.turns.length > 0) {
                const currentTurn = target.turns[target.turns.length - 1];
                currentTurn.thinking += deltaThinking;
              }
              return { ...s, messages: msgs };
            })
          );
        },

        onToolCallStart: (id, name) => {
          setSessions((prev) =>
            prev.map((s) => {
              if (s.id !== currentSessionId) return s;
              const msgs = [...s.messages];
              const target = msgs.find((m) => m.id === assistantMessageId);
              if (target && target.turns && target.turns.length > 0) {
                const currentTurn = target.turns[target.turns.length - 1];
                if (!currentTurn.toolCalls.some((tc) => tc.id === id)) {
                  currentTurn.toolCalls.push({
                    id,
                    name,
                    input: {},
                    rawArguments: '',
                    status: 'running',
                  });
                }
              }
              return { ...s, messages: msgs };
            })
          );
        },

        onToolCallDelta: (id, argsFragment) => {
          setSessions((prev) =>
            prev.map((s) => {
              if (s.id !== currentSessionId) return s;
              const msgs = [...s.messages];
              const target = msgs.find((m) => m.id === assistantMessageId);
              if (target && target.turns && target.turns.length > 0) {
                const currentTurn = target.turns[target.turns.length - 1];
                const toolCall = currentTurn.toolCalls.find((tc) => tc.id === id);
                if (toolCall) {
                  toolCall.rawArguments += argsFragment;
                  try {
                    toolCall.input = JSON.parse(toolCall.rawArguments);
                  } catch {
                    // Accumulating fragment
                  }
                }
              }
              return { ...s, messages: msgs };
            })
          );
        },

        onToolResult: (data) => {
          setSessions((prev) =>
            prev.map((s) => {
              if (s.id !== currentSessionId) return s;
              const msgs = [...s.messages];
              const target = msgs.find((m) => m.id === assistantMessageId);
              if (target && target.turns) {
                for (const turn of target.turns) {
                  const toolCall = turn.toolCalls.find((tc) => tc.id === data.toolCallId);
                  if (toolCall) {
                    toolCall.status = data.spilled ? 'spilled' : 'done';
                    toolCall.durationMs = data.durationMs;
                    toolCall.spilled = data.spilled;
                    toolCall.spilledPath = data.spilledPath;
                    break;
                  }
                }
              }
              return { ...s, messages: msgs };
            })
          );
        },

        onSubagentStart: (subagentData) => {
          setSessions((prev) =>
            prev.map((s) => {
              if (s.id !== currentSessionId) return s;
              const msgs = [...s.messages];
              const target = msgs.find((m) => m.id === assistantMessageId);
              if (target && target.turns && target.turns.length > 0) {
                const currentTurn = target.turns[target.turns.length - 1];
                if (!currentTurn.subagents.some((sa) => sa.subagentId === subagentData.subagentId)) {
                  currentTurn.subagents.push({
                    subagentId: subagentData.subagentId,
                    parentToolCallId: subagentData.parentToolCallId,
                    agentType: subagentData.agentType,
                    description: subagentData.description,
                    modelTarget: subagentData.modelTarget,
                    status: 'running',
                    innerEvents: [],
                  });
                }
              }
              return { ...s, messages: msgs };
            })
          );
        },

        onSubagentEvent: (evt) => {
          setSessions((prev) =>
            prev.map((s) => {
              if (s.id !== currentSessionId) return s;
              const msgs = [...s.messages];
              const target = msgs.find((m) => m.id === assistantMessageId);
              if (target && target.turns) {
                for (const turn of target.turns) {
                  const subagent = turn.subagents.find((sa) => sa.subagentId === evt.subagentId);
                  if (subagent) {
                    subagent.innerEvents.push({
                      id: `evt_${Date.now()}_${Math.random()}`,
                      type: evt.innerType,
                      timestamp: Date.now(),
                    });
                    break;
                  }
                }
              }
              return { ...s, messages: msgs };
            })
          );
        },

        onSubagentComplete: (data) => {
          setSessions((prev) =>
            prev.map((s) => {
              if (s.id !== currentSessionId) return s;
              const msgs = [...s.messages];
              const target = msgs.find((m) => m.id === assistantMessageId);
              if (target && target.turns) {
                for (const turn of target.turns) {
                  const subagent = turn.subagents.find((sa) => sa.subagentId === data.subagentId);
                  if (subagent) {
                    subagent.status = data.status === 'completed' ? 'completed' : 'error';
                    subagent.turnsUsed = data.turnsUsed;
                    subagent.outputPreview = data.outputPreview;
                    break;
                  }
                }
              }
              return { ...s, messages: msgs };
            })
          );
        },

        onCompaction: (compactionData) => {
          setSessions((prev) =>
            prev.map((s) => {
              if (s.id !== currentSessionId) return s;
              const msgs = [...s.messages];
              const target = msgs.find((m) => m.id === assistantMessageId);
              if (target && target.turns && target.turns.length > 0) {
                const currentTurn = target.turns[target.turns.length - 1];
                currentTurn.compactions.push({
                  id: `comp_${Date.now()}`,
                  tier: compactionData.tier,
                  tokensSaved: compactionData.tokensSaved,
                  status: compactionData.status,
                  summaryText: compactionData.summaryText,
                });
              }
              return { ...s, messages: msgs };
            })
          );
        },

        onCheckpointSaved: (data) => {
          setSessions((prev) =>
            prev.map((s) => {
              if (s.id !== currentSessionId) return s;
              const msgs = [...s.messages];
              const target = msgs.find((m) => m.id === assistantMessageId);
              if (target && target.turns && target.turns.length > 0) {
                const currentTurn = target.turns[target.turns.length - 1];
                currentTurn.checkpointSaved = true;

                // Advance turn if turn count is greater than current turn number
                if (data.turnCount > currentTurn.turnNumber) {
                  target.turns.push({
                    turnNumber: data.turnCount,
                    model: s.model,
                    thinking: '',
                    toolCalls: [],
                    subagents: [],
                    compactions: [],
                    recoveries: [],
                  });
                }
              }
              return { ...s, turnCount: data.turnCount, messages: msgs };
            })
          );
        },

        onUsage: (usage) => {
          setSessions((prev) =>
            prev.map((s) => {
              if (s.id !== currentSessionId) return s;
              return {
                ...s,
                promptTokens: usage.prompt_tokens,
                completionTokens: usage.completion_tokens,
                totalTokens: usage.total_tokens,
              };
            })
          );
        },

        onDone: () => {
          setIsStreaming(false);
          abortControllerRef.current = null;
          setSessions((prev) =>
            prev.map((s) => {
              if (s.id !== currentSessionId) return s;
              const msgs = [...s.messages];
              const target = msgs.find((m) => m.id === assistantMessageId);
              if (target) {
                target.status = 'complete';
              }
              return { ...s, lastActive: Date.now(), messages: msgs };
            })
          );
        },

        onError: (err) => {
          setIsStreaming(false);
          abortControllerRef.current = null;
          setSessions((prev) =>
            prev.map((s) => {
              if (s.id !== currentSessionId) return s;
              const msgs = [...s.messages];
              const target = msgs.find((m) => m.id === assistantMessageId);
              if (target) {
                target.status = 'error';
                target.errorMessage = err.message;
              }
              return { ...s, messages: msgs };
            })
          );
        },
      });
    } catch (err) {
      setIsStreaming(false);
      abortControllerRef.current = null;
    }
  }

  async function handleRefreshExtensions() {
    try {
      const [skillList, pluginList] = await Promise.all([
        fetchSkills().catch(() => []),
        fetchPlugins().catch(() => []),
      ]);
      setSkillsCount(skillList.length);
      setPluginsCount(pluginList.length);
    } catch {
      // Ignored
    }
  }

  return (
    <div className="agent-app-container">
      {/* Top Header */}
      <Header
        currentRoute={currentRoute}
        onNavigate={onNavigate}
        onToggleMobileSidebar={() => setIsMobileSidebarOpen(!isMobileSidebarOpen)}
        isInspectorOpen={isInspectorOpen}
        onToggleInspector={() => setIsInspectorOpen(!isInspectorOpen)}
        theme={theme}
        onToggleTheme={onToggleTheme}
      />

      {/* Main 3-Column Workspace */}
      <div className="agent-workspace-body">
        {/* Left Sidebar */}
        <Sidebar
          sessions={sessions}
          currentSessionId={currentSessionId}
          onSelectSession={handleSelectSession}
          onNewSession={handleNewSession}
          onDeleteSession={handleDeleteSession}
          onOpenExtensions={() => setIsExtensionsOpen(true)}
          isOpenMobile={isMobileSidebarOpen}
          onCloseMobile={() => setIsMobileSidebarOpen(false)}
        />

        {/* Center Main Execution Feed */}
        <main className="agent-main-content">
          <Timeline
            messages={currentSession.messages}
            isStreaming={isStreaming}
            onSelectStarter={handleSubmitPrompt}
          />

          <Composer
            models={models}
            selectedModelId={currentSession.model}
            onSelectModel={handleSelectModel}
            reasoningEffort={currentSession.reasoningEffort}
            onChangeReasoning={handleChangeReasoning}
            isStreaming={isStreaming}
            onSubmit={handleSubmitPrompt}
            onStop={handleStop}
          />
        </main>

        {/* Right Telemetry Inspector */}
        <Inspector
          session={currentSession}
          models={models}
          isOpen={isInspectorOpen}
          onClose={() => setIsInspectorOpen(false)}
          skillsCount={skillsCount}
          pluginsCount={pluginsCount}
        />
      </div>

      {/* Extensions Modal */}
      <ExtensionsModal
        isOpen={isExtensionsOpen}
        onClose={() => setIsExtensionsOpen(false)}
        onExtensionsUpdated={handleRefreshExtensions}
      />
    </div>
  );
}
