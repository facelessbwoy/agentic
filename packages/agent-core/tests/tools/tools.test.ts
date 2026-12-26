import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import test from 'node:test';
import type { ToolCall } from '../../src/types/messages.js';
import type { AgentTool, ReadFileStateMap } from '../../src/types/tools.js';
import {
  InMemoryExecutionEnvironment,
  LocalExecutionEnvironment,
  ToolRegistry,
  createDefaultToolRegistry,
  dispatchToolCalls,
  formatToolError,
  partitionToolCalls,
  validateToolInput,
} from '../../src/tools/index.js';

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

test('validateToolInput catches missing required fields, wrong types, enums, and nested errors', () => {
  const schema = {
    type: 'object' as const,
    properties: {
      mode: { type: 'string' as const, enum: ['fast', 'deep'] as const },
      retries: { type: 'integer' as const, minimum: 0, maximum: 5 },
      tags: { type: 'array' as const, items: { type: 'string' as const } },
      nested: {
        type: 'object' as const,
        properties: { enabled: { type: 'boolean' as const } },
        required: ['enabled'] as const,
      },
    },
    required: ['mode'] as const,
    additionalProperties: false,
  };

  const ok = validateToolInput(
    'sample',
    { mode: 'fast', retries: 2, tags: ['a', 'b'], nested: { enabled: true } },
    schema,
  );
  assert.equal(ok.valid, true);

  const bad = validateToolInput(
    'sample',
    { retries: 1.5, tags: ['ok', 42], nested: {}, extra: true },
    schema,
  );
  assert.equal(bad.valid, false);
  assert.ok(bad.message?.includes('Missing required property "mode"'));
  assert.ok(bad.message?.includes('retries'));
  assert.ok(bad.message?.includes('tags[1]'));
  assert.ok(bad.message?.includes('nested.enabled'));
  assert.ok(bad.message?.includes('Unexpected property "extra"'));
});

test('partitionToolCalls groups consecutive reads and isolates mutating calls as serial barriers', () => {
  const registry = createDefaultToolRegistry();
  assert.equal(registry.size, 8);
  assert.equal(registry.filter({ readOnlyOnly: true }).size, 5);
  assert.equal(registry.listSchemas().every((s) => !('execute' in s)), true);

  const calls: ToolCall[] = [
    { id: 'c1', name: 'read', input: { path: 'a.ts' } },
    { id: 'c2', name: 'glob', input: { pattern: '*.ts' } },
    { id: 'c3', name: 'write', input: { path: 'b.ts', content: 'hi' } },
    { id: 'c4', name: 'grep', input: { pattern: 'foo' } },
    { id: 'c5', name: 'edit', input: { path: 'b.ts', old_string: 'hi', new_string: 'yo' } },
    { id: 'c6', name: 'bash', input: { command: 'echo ok' } },
  ];

  const batches = partitionToolCalls(calls, registry);
  assert.deepEqual(
    batches.map((b) => ({
      safe: b.isConcurrencySafe,
      ids: b.calls.map((c) => c.id),
    })),
    [
      { safe: true, ids: ['c1', 'c2'] },
      { safe: false, ids: ['c3'] },
      { safe: true, ids: ['c4'] },
      { safe: false, ids: ['c5'] },
      { safe: false, ids: ['c6'] },
    ],
  );
});

test('dispatchToolCalls executes read batch concurrently, enforces serial write barriers, and emits role:"tool"', async () => {
  const events: string[] = [];
  let activeReads = 0;
  let maxConcurrentReads = 0;
  let writeActive = false;
  let overlappedWrite = false;

  const slowRead: AgentTool<{ label: string }> = {
    name: 'slow_read',
    description: 'Read probe',
    inputSchema: {
      type: 'object',
      properties: { label: { type: 'string' } },
      required: ['label'],
    },
    isReadOnly: true,
    async execute(input) {
      if (writeActive) overlappedWrite = true;
      activeReads++;
      maxConcurrentReads = Math.max(maxConcurrentReads, activeReads);
      events.push(`start:${input.label}`);
      await delay(30);
      events.push(`end:${input.label}`);
      activeReads--;
      return { content: `read:${input.label}` };
    },
  };

  const barrierWrite: AgentTool<{ label: string }> = {
    name: 'barrier_write',
    description: 'Write barrier probe',
    inputSchema: {
      type: 'object',
      properties: { label: { type: 'string' } },
      required: ['label'],
    },
    isReadOnly: false,
    async execute(input) {
      if (activeReads > 0 || writeActive) overlappedWrite = true;
      writeActive = true;
      events.push(`start:${input.label}`);
      await delay(20);
      events.push(`end:${input.label}`);
      writeActive = false;
      return { content: `wrote:${input.label}` };
    },
  };

  const throwingTool: AgentTool<Record<string, unknown>> = {
    name: 'boom',
    description: 'Throws runtime error',
    inputSchema: { type: 'object', properties: {} },
    isReadOnly: true,
    async execute() {
      throw new Error('kaboom');
    },
  };

  const registry = new ToolRegistry([slowRead, barrierWrite, throwingTool]);
  const env = new InMemoryExecutionEnvironment();

  const records = await dispatchToolCalls(
    [
      { id: 'r1', name: 'slow_read', input: { label: 'r1' } },
      { id: 'r2', name: 'slow_read', input: { label: 'r2' } },
      { id: 'w1', name: 'barrier_write', input: { label: 'w1' } },
      { id: 'r3', name: 'slow_read', input: { label: 'r3' } },
      { id: 'err1', name: 'boom', input: {} },
      { id: 'miss1', name: 'nonexistent', input: {} },
      { id: 'bad1', name: 'slow_read', input: {} },
    ],
    registry,
    { sessionId: 'sess-test', env },
  );

  assert.equal(maxConcurrentReads, 2);
  assert.equal(overlappedWrite, false);

  const wStart = events.indexOf('start:w1');
  const wEnd = events.indexOf('end:w1');
  assert.ok(events.indexOf('end:r1') < wStart);
  assert.ok(events.indexOf('end:r2') < wStart);
  assert.ok(events.indexOf('start:r3') > wEnd);

  assert.equal(records.length, 7);
  for (const rec of records) {
    assert.equal(rec.message.role, 'tool');
    assert.equal(rec.message.content[0]?.type, 'tool_result');
    assert.equal(rec.message.content.some((b) => b.type === 'text' && b.text.includes('<system-reminder>')), false);
  }

  assert.equal(records[4]?.result.isError, true);
  assert.equal(records[4]?.result.content, formatToolError('boom', 'kaboom'));
  assert.equal(records[5]?.result.isError, true);
  assert.ok(records[5]?.result.content.startsWith('[TOOL_ERROR: nonexistent]'));
  assert.equal(records[6]?.result.isError, true);
  assert.ok(records[6]?.result.content.startsWith('[TOOL_ERROR: slow_read]'));
});

test('oversized tool output spills to .agent-tmp/tool-results and can be sliced with read', async () => {
  const bigLines = Array.from({ length: 1_200 }, (_, i) => `LINE_${String(i + 1).padStart(4, '0')}: ${'x'.repeat(28)}`);
  const bigContent = bigLines.join('\n');
  assert.ok(bigContent.length > 30_000);

  const env = new InMemoryExecutionEnvironment({
    files: { 'huge.txt': bigContent },
  });
  const registry = createDefaultToolRegistry();

  const [spillRec] = await dispatchToolCalls(
    [{ id: 'call/weird:id#1', name: 'read', input: { path: 'huge.txt' } }],
    registry,
    { sessionId: 'spill-test', env },
  );

  assert.ok(spillRec);
  assert.equal(spillRec.spilled, true);
  assert.ok(spillRec.spilledPath?.startsWith('.agent-tmp/tool-results/'));
  assert.equal(spillRec.message.role, 'tool');
  assert.ok(spillRec.result.content.includes('[OUTPUT_TRUNCATED]'));
  assert.ok(spillRec.result.content.includes(spillRec.spilledPath!));
  assert.equal(env.hasFile(spillRec.spilledPath!), true);

  const [sliceRec] = await dispatchToolCalls(
    [{ id: 'slice-1', name: 'read', input: { path: spillRec.spilledPath!, offset: 1, limit: 3 } }],
    registry,
    { sessionId: 'spill-test', env },
  );
  assert.ok(sliceRec);
  assert.equal(sliceRec.result.isError, false);
  assert.ok(sliceRec.result.content.includes('LINE_0001'));
  assert.ok(sliceRec.result.content.includes('LINE_0003'));
  assert.equal(sliceRec.result.content.includes('LINE_0004'), false);
});

test('all six core primitives work end-to-end against InMemoryExecutionEnvironment', async () => {
  const env = new InMemoryExecutionEnvironment({
    files: {
      'src/app.ts': 'export const greet = "hello";\nexport const repeat = "hello";\n',
      'src/util.ts': 'export const helper = () => 42;\n',
      'node_modules/pkg/index.js': 'ignored = "hello";\n',
      '.git/HEAD': 'ref: refs/heads/main\n',
    },
    commandHandler(command) {
      if (command === 'fail') {
        return { exitCode: 2, stdout: '', stderr: 'bad command', timedOut: false };
      }
      return { exitCode: 0, stdout: `ran:${command}`, stderr: '', timedOut: false };
    },
  });

  const registry = createDefaultToolRegistry();
  const readFileState: ReadFileStateMap = new Map();
  const records = await dispatchToolCalls(
    [
      { id: 't1', name: 'glob', input: { pattern: '**/*.{ts,js}' } },
      { id: 't2', name: 'grep', input: { pattern: 'hello', glob: 'src/**/*.ts', output_mode: 'content' } },
      { id: 't3', name: 'write', input: { path: 'src/nested/new.ts', content: 'line1\nline2\nline3' } },
      { id: 't4', name: 'read', input: { path: 'src/nested/new.ts', offset: 2, limit: 2 } },
      { id: 't4b', name: 'read', input: { path: 'src/app.ts' } },
      {
        id: 't5',
        name: 'edit',
        input: { path: 'src/app.ts', old_string: '"hello"', new_string: '"world"' },
      },
      {
        id: 't6',
        name: 'edit',
        input: {
          path: 'src/app.ts',
          old_string: '"hello"',
          new_string: '"world"',
          replace_all: true,
        },
      },
      { id: 't7', name: 'bash', input: { command: 'npm test' } },
      { id: 't8', name: 'bash', input: { command: 'fail' } },
    ],
    registry,
    { sessionId: 'primitives-test', env, readFileState },
  );

  // glob ignores node_modules and .git, sorted newest-first by mtimeMs
  assert.equal(records[0]?.result.content, 'src/util.ts\nsrc/app.ts');
  // grep in content mode matches both lines inside src/app.ts only
  assert.equal(
    records[1]?.result.content,
    'src/app.ts:1:export const greet = "hello";\nsrc/app.ts:2:export const repeat = "hello";',
  );
  // write new file succeeds without prior read
  assert.equal(records[2]?.result.isError, false);
  assert.equal(env.hasFile('src/nested/new.ts'), true);
  // read slice uses cat -n tab formatting
  assert.ok(records[3]?.result.content.includes('2\tline2'));
  assert.ok(records[3]?.result.content.includes('3\tline3'));
  assert.equal(records[3]?.result.content.includes('1\tline1'), false);
  // read src/app.ts before editing
  assert.equal(records[4]?.result.isError, false);
  // edit ambiguous without replace_all
  assert.equal(records[5]?.result.isError, true);
  assert.ok(records[5]?.result.content.includes('matched 2 locations'));
  // edit with replace_all succeeds without re-reading
  assert.equal(records[6]?.result.isError, false);
  assert.equal(
    await env.readFile('src/app.ts'),
    'export const greet = "world";\nexport const repeat = "world";\n',
  );
  // bash success vs non-zero exit
  assert.equal(records[7]?.result.isError, false);
  assert.ok(records[7]?.result.content.includes('ran:npm test'));
  assert.equal(records[8]?.result.isError, true);
  assert.ok(records[8]?.result.content.includes('Exit code: 2'));
  assert.ok(records[8]?.result.content.includes('bad command'));
});

test('parity: readFileState enforces read-before-edit/overwrite, stale mtime rejection, and session isolation', async () => {
  const env = new InMemoryExecutionEnvironment({
    files: { 'a.ts': 'const x = 1;\n', 'dir/nested.ts': 'x' },
  });
  const registry = createDefaultToolRegistry();
  const stateA: ReadFileStateMap = new Map();
  const stateB: ReadFileStateMap = new Map();

  // Unread edit & overwrite rejected with exact reference message
  const [unreadEdit, unreadWrite] = await dispatchToolCalls(
    [
      { id: 'e1', name: 'edit', input: { path: 'a.ts', old_string: '1', new_string: '2' } },
      { id: 'w1', name: 'write', input: { path: 'a.ts', content: 'overwrite' } },
    ],
    registry,
    { sessionId: 'sess-a', env, readFileState: stateA },
  );
  assert.equal(unreadEdit?.result.isError, true);
  assert.equal(
    unreadEdit?.result.content,
    '[TOOL_ERROR: edit] File has not been read yet. Read it first before writing to it.',
  );
  assert.equal(unreadWrite?.result.isError, true);
  assert.equal(
    unreadWrite?.result.content,
    '[TOOL_ERROR: write] File has not been read yet. Read it first before writing to it.',
  );

  // Reading in session A unlocks edit in session A, but session B remains isolated
  await dispatchToolCalls(
    [{ id: 'r1', name: 'read', input: { path: './a.ts' } }],
    registry,
    { sessionId: 'sess-a', env, readFileState: stateA },
  );
  const [isolatedEdit] = await dispatchToolCalls(
    [{ id: 'e2', name: 'edit', input: { path: 'a.ts', old_string: '1', new_string: '2' } }],
    registry,
    { sessionId: 'sess-b', env, readFileState: stateB },
  );
  assert.equal(isolatedEdit?.result.isError, true);
  assert.ok(isolatedEdit?.result.content.includes('File has not been read yet.'));

  // Session A read -> edit succeeds (and canonicalized ./a.ts matches a.ts)
  const [okEdit] = await dispatchToolCalls(
    [{ id: 'e3', name: 'edit', input: { path: 'a.ts', old_string: '1', new_string: '2' } }],
    registry,
    { sessionId: 'sess-a', env, readFileState: stateA },
  );
  assert.equal(okEdit?.result.isError, false);

  // External modification invalidates mtimeMs and triggers stale error
  await env.writeFile('a.ts', 'const x = 999;\n');
  const [staleEdit, staleWrite] = await dispatchToolCalls(
    [
      { id: 'e4', name: 'edit', input: { path: 'a.ts', old_string: '999', new_string: '3' } },
      { id: 'w2', name: 'write', input: { path: 'a.ts', content: 'clobber' } },
    ],
    registry,
    { sessionId: 'sess-a', env, readFileState: stateA },
  );
  assert.equal(staleEdit?.result.isError, true);
  assert.ok(
    staleEdit?.result.content.includes(
      'File has been modified since read, either by the user or by a linter. Read it again before attempting to write it.',
    ),
  );
  assert.equal(staleWrite?.result.isError, true);
  assert.ok(
    staleWrite?.result.content.includes(
      'File has been modified since read, either by the user or by a linter. Read it again before attempting to write it.',
    ),
  );

  // Re-reading refreshes mtimeMs -> overwrite write succeeds
  await dispatchToolCalls(
    [{ id: 'r2', name: 'read', input: { path: 'a.ts' } }],
    registry,
    { sessionId: 'sess-a', env, readFileState: stateA },
  );
  const [okWrite] = await dispatchToolCalls(
    [{ id: 'w3', name: 'write', input: { path: 'a.ts', content: 'const x = 42;\n' } }],
    registry,
    { sessionId: 'sess-a', env, readFileState: stateA },
  );
  assert.equal(okWrite?.result.isError, false);

  // Directory targets rejected cleanly
  const [dirRead, dirWrite] = await dispatchToolCalls(
    [
      { id: 'dr', name: 'read', input: { path: 'dir' } },
      { id: 'dw', name: 'write', input: { path: 'dir', content: 'nope' } },
    ],
    registry,
    { sessionId: 'sess-a', env, readFileState: stateA },
  );
  assert.equal(dirRead?.result.isError, true);
  assert.equal(dirWrite?.result.isError, true);
});

test('parity: read rejects binary files, reports empty files, truncates lines >2000 chars, and uses cat -n tabs', async () => {
  const longLine = 'A'.repeat(2_250);
  const env = new InMemoryExecutionEnvironment({
    files: {
      'empty.txt': '',
      'bin.dat': 'PNG\x00\x01\x02binary',
      'long.txt': `first\n${longLine}\nthird`,
    },
  });
  const registry = createDefaultToolRegistry();
  const readFileState: ReadFileStateMap = new Map();

  const [emptyRec, binRec, longRec] = await dispatchToolCalls(
    [
      { id: 'r1', name: 'read', input: { path: 'empty.txt' } },
      { id: 'r2', name: 'read', input: { path: 'bin.dat' } },
      { id: 'r3', name: 'read', input: { path: 'long.txt' } },
    ],
    registry,
    { sessionId: 'read-parity', env, readFileState },
  );

  assert.equal(emptyRec?.result.isError, false);
  assert.ok(emptyRec?.result.content.includes('(File is empty: empty.txt)'));
  assert.equal(binRec?.result.isError, true);
  assert.ok(binRec?.result.content.toLowerCase().includes('binary'));
  assert.equal(longRec?.result.isError, false);
  assert.ok(longRec?.result.content.includes('1\tfirst'));
  assert.ok(longRec?.result.content.includes('2\t' + 'A'.repeat(2_000) + '... [truncated, 250 more chars]'));
  assert.ok(longRec?.result.content.includes('3\tthird'));
});

test('parity: edit preserves CRLF, rejects identical strings, creates new file with empty old_string, and chains edits', async () => {
  const env = new InMemoryExecutionEnvironment({
    files: {
      'win.txt': 'alpha\r\nbeta\r\ngamma\r\nbeta\r\n',
    },
  });
  const registry = createDefaultToolRegistry();
  const readFileState: ReadFileStateMap = new Map();

  // Read first, then test identical, multi-match, chained edit, and CRLF preservation
  await dispatchToolCalls(
    [{ id: 'r1', name: 'read', input: { path: 'win.txt' } }],
    registry,
    { sessionId: 'edit-parity', env, readFileState },
  );

  const [sameRec, multiRec, chain1, chain2, createRec] = await dispatchToolCalls(
    [
      { id: 'e0', name: 'edit', input: { path: 'win.txt', old_string: 'alpha', new_string: 'alpha' } },
      { id: 'e1', name: 'edit', input: { path: 'win.txt', old_string: 'beta', new_string: 'BETA' } },
      { id: 'e2', name: 'edit', input: { path: 'win.txt', old_string: 'alpha', new_string: 'ALPHA' } },
      { id: 'e3', name: 'edit', input: { path: 'win.txt', old_string: 'gamma\n', new_string: 'GAMMA\n' } },
      { id: 'e4', name: 'edit', input: { path: 'created.txt', old_string: '', new_string: 'hello new' } },
    ],
    registry,
    { sessionId: 'edit-parity', env, readFileState },
  );

  assert.equal(sameRec?.result.isError, true);
  assert.ok(sameRec?.result.content.includes('No changes to make: old_string and new_string are identical.'));
  assert.equal(multiRec?.result.isError, true);
  assert.ok(multiRec?.result.content.includes('2'));
  assert.ok(multiRec?.result.content.includes('replace_all'));
  assert.equal(chain1?.result.isError, false);
  assert.equal(chain2?.result.isError, false);
  assert.equal(
    await env.readFile('win.txt'),
    'ALPHA\r\nbeta\r\nGAMMA\r\nbeta\r\n',
  );
  assert.equal(createRec?.result.isError, false);
  assert.equal(await env.readFile('created.txt'), 'hello new');
});

test('parity: glob sorts by mtime descending and truncates at 100 files with notice', async () => {
  const files: Record<string, string> = {};
  for (let i = 1; i <= 105; i++) {
    files[`src/file_${String(i).padStart(3, '0')}.ts`] = `export const n = ${i};`;
  }
  const env = new InMemoryExecutionEnvironment({ files });
  // Touch file_001 last so it becomes newest
  await env.writeFile('src/file_001.ts', 'export const n = 1; // updated');

  const registry = createDefaultToolRegistry();
  const [globRec] = await dispatchToolCalls(
    [{ id: 'g1', name: 'glob', input: { pattern: '**/*.ts' } }],
    registry,
    { sessionId: 'glob-parity', env },
  );

  assert.equal(globRec?.result.isError, false);
  const lines = globRec!.result.content.split('\n');
  assert.equal(lines[0], 'src/file_001.ts');
  assert.equal(lines[1], 'src/file_105.ts');
  assert.ok(globRec!.result.content.includes('showing 100 of 105 matching files'));
});

test('parity: grep supports files_with_matches default, content with context, count, -i, type filter, and pagination', async () => {
  const env = new InMemoryExecutionEnvironment({
    files: {
      'src/old.ts': 'line1\nTarget hit\nline3\nline4\n',
      'src/new.ts': 'alpha\nbeta target\ngamma\ndelta\nepsilon\ntarget again\n',
      'src/note.md': 'TARGET in markdown\n',
    },
  });
  const registry = createDefaultToolRegistry();

  const [defaultRec, countRec, contextRec, pagedRec, typeRec] = await dispatchToolCalls(
    [
      { id: 'gr1', name: 'grep', input: { pattern: 'target', '-i': true } },
      { id: 'gr2', name: 'grep', input: { pattern: 'target', '-i': true, output_mode: 'count' } },
      {
        id: 'gr3',
        name: 'grep',
        input: {
          pattern: 'target',
          '-i': true,
          path: 'src',
          glob: 'src/new.ts',
          output_mode: 'content',
          '-B': 1,
          '-A': 1,
        },
      },
      {
        id: 'gr4',
        name: 'grep',
        input: {
          pattern: 'target',
          '-i': true,
          output_mode: 'files_with_matches',
          head_limit: 1,
          offset: 1,
        },
      },
      {
        id: 'gr5',
        name: 'grep',
        input: { pattern: 'target', '-i': true, type: 'md' },
      },
    ],
    registry,
    { sessionId: 'grep-parity', env },
  );

  // Default mode is files_with_matches sorted newest-first
  assert.equal(defaultRec?.result.content, 'src/note.md\nsrc/new.ts\nsrc/old.ts');
  // count mode
  assert.equal(countRec?.result.content, 'src/note.md:1\nsrc/new.ts:2\nsrc/old.ts:1');
  // content mode with -B 1 -A 1 and hunk separator --
  assert.ok(contextRec?.result.content.includes('src/new.ts-1-alpha'));
  assert.ok(contextRec?.result.content.includes('src/new.ts:2:beta target'));
  assert.ok(contextRec?.result.content.includes('src/new.ts-3-gamma'));
  assert.ok(contextRec?.result.content.includes('--'));
  assert.ok(contextRec?.result.content.includes('src/new.ts:6:target again'));
  // pagination offset=1, head_limit=1
  assert.ok(pagedRec?.result.content.startsWith('src/new.ts'));
  assert.ok(pagedRec?.result.content.includes('Truncated: showing 1 of 3'));
  // type filter
  assert.equal(typeRec?.result.content, 'src/note.md');
});

test('parity: bash formats (No output), labels stderr, enforces 120s/600s timeouts, and mid-truncates at 30k chars', async () => {
  const seenTimeouts: number[] = [];
  const hugeOutput = Array.from({ length: 1_200 }, (_, i) => `ROW_${String(i).padStart(4, '0')}: ${'z'.repeat(28)}`).join('\n');

  const env = new InMemoryExecutionEnvironment({
    commandHandler(command, options) {
      if (options.timeoutMs !== undefined) seenTimeouts.push(options.timeoutMs);
      if (command === 'silent') return { exitCode: 0, stdout: '', stderr: '', timedOut: false };
      if (command === 'err') return { exitCode: 1, stdout: 'out', stderr: 'boom', timedOut: false };
      if (command === 'huge') return { exitCode: 0, stdout: hugeOutput, stderr: '', timedOut: false };
      return { exitCode: 0, stdout: 'ok', stderr: '', timedOut: false };
    },
  });
  const registry = createDefaultToolRegistry();

  const [silentRec, errRec, hugeRec] = await dispatchToolCalls(
    [
      { id: 'b1', name: 'bash', input: { command: 'silent' } },
      { id: 'b2', name: 'bash', input: { command: 'err', timeout_ms: 600_000 } },
      { id: 'b3', name: 'bash', input: { command: 'huge' } },
    ],
    registry,
    { sessionId: 'bash-parity', env },
  );

  assert.equal(silentRec?.result.isError, false);
  assert.equal(silentRec?.result.content, '(No output)');
  assert.equal(errRec?.result.isError, true);
  assert.ok(errRec?.result.content.includes('Exit code: 1'));
  assert.ok(errRec?.result.content.includes('stderr:\nboom'));
  assert.equal(hugeRec?.result.isError, false);
  assert.ok(hugeRec?.result.content.includes('chars / '));
  assert.ok(hugeRec?.result.content.includes('lines omitted from middle of output'));
  assert.ok(hugeRec?.result.content.includes('ROW_0000'));
  assert.ok(hugeRec?.result.content.includes('ROW_1199'));
  assert.ok(hugeRec!.result.content.length <= 30_200);
  assert.equal(seenTimeouts[0], 120_000);
  assert.equal(seenTimeouts[1], 600_000);
});

test('LocalExecutionEnvironment executes safely inside cwd and blocks path traversal', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-core-phase2-'));
  try {
    const env = new LocalExecutionEnvironment({ cwd: tmpDir });
    await env.writeFile('nested/hello.txt', 'alpha\nbeta\ngamma');
    const content = await env.readFile('nested/hello.txt');
    assert.equal(content, 'alpha\nbeta\ngamma');

    const stat = await env.statFile('nested/hello.txt');
    assert.equal(stat.exists, true);
    assert.equal(stat.isDirectory, false);
    assert.ok(stat.mtimeMs > 0);
    const missing = await env.statFile('does-not-exist.txt');
    assert.equal(missing.exists, false);

    const entries = await env.listFiles('.', true);
    assert.deepEqual(
      entries.map((e) => e.path),
      ['nested', 'nested/hello.txt'],
    );

    const cmd = await env.execCommand('echo harness-ok');
    assert.equal(cmd.exitCode, 0);
    assert.equal(cmd.stdout.trim(), 'harness-ok');

    await assert.rejects(() => env.readFile('../outside.txt'), /escapes working directory/);
    await assert.rejects(() => env.writeFile('/tmp/should-not-write.txt', 'nope'), /escapes working directory/);

    const missingStateDir = path.join(tmpDir, '.agent-state-new');
    const stateEnv = new LocalExecutionEnvironment({ cwd: missingStateDir });
    await stateEnv.writeFile('.agent/checkpoints/sess.json', '{"ok":true}');
    assert.equal(await stateEnv.readFile('.agent/checkpoints/sess.json'), '{"ok":true}');
    await assert.rejects(() => stateEnv.readFile('../secret.txt'), /escapes working directory/);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
