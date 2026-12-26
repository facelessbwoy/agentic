import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { applyFrame } from './reducer.ts';
import type { Session } from './types.ts';

describe('web reducer tool progress & getTime labels', () => {
  it('updates ToolBlock progressLabel when agent.tool_progress arrives and clears on result', () => {
    const initial: Session = {
      id: 'sess-1',
      title: 'Time check',
      updatedAt: 1,
      turns: 0,
      usage: { prompt: 0, completion: 0, total: 0 },
      messages: [
        {
          id: 'assistant-1',
          role: 'assistant',
          model: 'anthropic/claude',
          status: 'streaming',
          startedAt: 1,
          blocks: [],
        },
      ],
    };

    const withStart = applyFrame(initial, 'assistant-1', {
      data: JSON.stringify({
        choices: [
          {
            index: 0,
            delta: {
              role: 'assistant',
              tool_calls: [{ index: 0, id: 'call_time_1', type: 'function', function: { name: 'getTime', arguments: '' } }],
            },
          },
        ],
      }),
    });

    const withProgress = applyFrame(withStart, 'assistant-1', {
      event: 'agent.tool_progress',
      data: JSON.stringify({
        turnCount: 1,
        toolCallId: 'call_time_1',
        message: 'Checking the time in Tokyo',
      }),
    });

    const blockAfterProgress = withProgress.messages[0]!.role === 'assistant'
      ? withProgress.messages[0]!.blocks[0]
      : undefined;
    assert.equal(blockAfterProgress?.kind, 'tool');
    if (blockAfterProgress?.kind === 'tool') {
      assert.equal(blockAfterProgress.name, 'getTime');
      assert.equal(blockAfterProgress.progressLabel, 'Checking the time in Tokyo');
    }

    const withResult = applyFrame(withProgress, 'assistant-1', {
      event: 'agent.tool_result',
      data: JSON.stringify({
        turnCount: 1,
        toolCallId: 'call_time_1',
        toolName: 'getTime',
        input: { location: 'Tokyo, Japan', description: 'Checking the time in Tokyo' },
        output: 'Place: Tokyo, Japan\nTimezone: Asia/Tokyo (UTC+09:00)',
        isError: false,
        durationMs: 12,
      }),
    });

    const doneBlock = withResult.messages[0]!.role === 'assistant'
      ? withResult.messages[0]!.blocks[0]
      : undefined;
    assert.equal(doneBlock?.kind, 'tool');
    if (doneBlock?.kind === 'tool') {
      assert.equal(doneBlock.status, 'done');
      assert.equal(doneBlock.input?.description, 'Checking the time in Tokyo');
      assert.equal(doneBlock.input?.location, 'Tokyo, Japan');
    }
  });
});
