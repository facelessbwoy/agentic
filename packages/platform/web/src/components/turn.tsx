import type { TurnItem } from '../types/agent.ts';
import { Thinking } from './thinking.tsx';
import { ToolCard } from './toolCards/index.tsx';
import { Subagent } from './subagent.tsx';
import { Compaction } from './compaction.tsx';
import { Recovery } from './recovery.tsx';
import { Checkpoint } from './checkpoint.tsx';

export interface TurnProps {
  readonly turn: TurnItem;
  readonly isCurrentTurn?: boolean;
  readonly isStreaming?: boolean;
}

export function Turn({ turn, isCurrentTurn, isStreaming }: TurnProps) {
  // Separate subagents that are tied to spawnAgent tool cards from standalone ones
  const toolCallIds = new Set(turn.toolCalls.map((t) => t.id));
  const unlinkedSubagents = turn.subagents.filter((s) => !toolCallIds.has(s.parentToolCallId));

  return (
    <div className="turn-card">
      <div className="turn-header">
        <div className="turn-header-left">
          <span className="turn-pill">Turn {turn.turnNumber}</span>
          <span className="turn-model">{turn.model}</span>
        </div>
        <div className="turn-header-right">
          {isCurrentTurn && isStreaming ? (
            <span className="pill-badge pill-running">executing</span>
          ) : (
            <span className="pill-badge pill-neutral">complete</span>
          )}
        </div>
      </div>

      <div className="turn-body">
        {/* Thinking stream / block */}
        {(turn.thinking || (isCurrentTurn && isStreaming)) && (
          <Thinking
            thinking={turn.thinking}
            isStreaming={isCurrentTurn && isStreaming && !turn.toolCalls.length}
            defaultOpen={turn.thinkingOpen ?? true}
          />
        )}

        {/* Compactions */}
        {turn.compactions.map((compaction) => (
          <Compaction key={compaction.id} compaction={compaction} />
        ))}

        {/* Recoveries */}
        {turn.recoveries.map((recovery) => (
          <Recovery key={recovery.id} recovery={recovery} />
        ))}

        {/* Tool Cards */}
        {turn.toolCalls.map((toolCall) => (
          <ToolCard
            key={toolCall.id}
            toolCall={toolCall}
            subagents={turn.subagents}
          />
        ))}

        {/* Unlinked / Direct subagent tasks */}
        {unlinkedSubagents.map((subagent) => (
          <Subagent key={subagent.subagentId} subagent={subagent} />
        ))}

        {/* Checkpoint saved */}
        {turn.checkpointSaved && <Checkpoint turnNumber={turn.turnNumber} />}
      </div>
    </div>
  );
}
