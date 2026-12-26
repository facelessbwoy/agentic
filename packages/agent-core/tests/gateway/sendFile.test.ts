import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  AgentEngine,
  AgentGateway,
  LocalExecutionEnvironment,
  ModelCatalog,
  PairingStore,
  ProviderRegistry,
  createDefaultToolRegistry,
  createSendFileTool,
  MAX_OUTBOUND_FILES_PER_TURN,
  MAX_OUTBOUND_FILE_BYTES,
  validateSendFilePath,
  type CatalogCapableProvider,
  type OutboundAttachment,
  type OutboundMessage,
  type StreamChunk,
} from '../../src/index.js';

test('send_file refuses symlinks, state dir, .git, nested node_modules, .env*, keys, credentials, >15MB, and >5 files', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'send-file-sec-'));
  const workspace = path.join(root, 'workspace');
  const stateDir = path.join(workspace, '.agent-state');
  const externalStateDir = path.join(root, 'external-state');
  const outside = path.join(root, 'outside-secret.txt');

  try {
    await mkdir(path.join(workspace, 'reports'), { recursive: true });
    await mkdir(path.join(workspace, '.git'), { recursive: true });
    await mkdir(path.join(workspace, 'sub', '.git'), { recursive: true });
    await mkdir(path.join(workspace, 'node_modules', 'pkg'), { recursive: true });
    await mkdir(path.join(workspace, 'apps', 'web', 'node_modules', 'dep'), { recursive: true });
    await mkdir(path.join(stateDir, 'gateway', 'whatsapp-auth', 'default'), { recursive: true });
    await mkdir(externalStateDir, { recursive: true });

    await writeFile(outside, 'secret-outside-workspace');
    await writeFile(path.join(workspace, 'reports', 'ok.csv'), 'a,b\n1,2\n');
    await writeFile(path.join(workspace, '.git', 'config'), '[core]\n');
    await writeFile(path.join(workspace, 'sub', '.git', 'config'), '[core]\n');
    await writeFile(path.join(workspace, 'node_modules', 'pkg', 'index.js'), 'module.exports = {};');
    await writeFile(path.join(workspace, 'apps', 'web', 'node_modules', 'dep', 'a.js'), 'export {};');
    await writeFile(path.join(workspace, '.env'), 'API_KEY=secret');
    await writeFile(path.join(workspace, '.env.local'), 'TOKEN=secret');
    await writeFile(path.join(workspace, 'reports', '.env.production'), 'DB=secret');
    await writeFile(path.join(workspace, 'server.key'), 'PRIVATE KEY');
    await writeFile(path.join(workspace, 'cert.pem'), 'CERT');
    await writeFile(path.join(workspace, 'id_rsa'), 'SSH KEY');
    await writeFile(path.join(workspace, 'id_ed25519'), 'SSH KEY');
    await writeFile(path.join(workspace, 'bundle.p12'), 'P12');
    await writeFile(path.join(workspace, 'creds.json'), '{}');
    await writeFile(path.join(workspace, 'pairing.json'), '{}');
    await writeFile(path.join(workspace, 'connectors.json'), '{}');
    await writeFile(path.join(workspace, 'message-secret-abc.json'), '{}');
    await writeFile(path.join(workspace, 'sender-key-123.json'), '{}');
    await writeFile(path.join(workspace, 'session-12345.0.json'), '{}');
    await writeFile(path.join(workspace, 'service-account-prod.json'), '{}');
    await writeFile(path.join(stateDir, 'gateway', 'whatsapp-auth', 'default', 'creds.json'), '{}');
    await writeFile(path.join(externalStateDir, 'internal.json'), '{}');
    await writeFile(path.join(workspace, 'big.bin'), Buffer.alloc(MAX_OUTBOUND_FILE_BYTES + 10, 1));

    // Symlink escaping workspace
    await symlink(outside, path.join(workspace, 'escape-link.txt'));
    // Symlink staying inside workspace but targeting .env
    await symlink(path.join(workspace, '.env'), path.join(workspace, 'innocent-name.txt'));
    // Symlink targeting nested node_modules
    await symlink(
      path.join(workspace, 'apps', 'web', 'node_modules', 'dep', 'a.js'),
      path.join(workspace, 'sneaky-dep.js'),
    );

    const env = new LocalExecutionEnvironment({ cwd: workspace });
    const stateEnv = new LocalExecutionEnvironment({ cwd: externalStateDir });

    const refusedPaths = [
      '../outside-secret.txt',
      outside,
      'escape-link.txt',
      'innocent-name.txt',
      'sneaky-dep.js',
      '.git/config',
      'sub/.git/config',
      'node_modules/pkg/index.js',
      'apps/web/node_modules/dep/a.js',
      '.env',
      '.env.local',
      'reports/.env.production',
      'server.key',
      'cert.pem',
      'id_rsa',
      'id_ed25519',
      'bundle.p12',
      'creds.json',
      'pairing.json',
      'connectors.json',
      'message-secret-abc.json',
      'sender-key-123.json',
      'session-12345.0.json',
      'service-account-prod.json',
      '.agent-state/gateway/whatsapp-auth/default/creds.json',
      path.join(externalStateDir, 'internal.json'),
      'big.bin',
    ];

    for (const p of refusedPaths) {
      const res = await validateSendFilePath(p, { env, stateEnv });
      assert.equal(res.ok, false, `Expected path to be refused: ${p}`);
    }

    // Valid file passes and respects caption + 5-file cap
    const attachments: OutboundAttachment[] = [];
    const tool = createSendFileTool({ env, stateEnv, attachments });
    const okRes = await tool.execute(
      { path: 'reports/ok.csv', caption: 'Here is the report' },
      { sessionId: 's1', toolUseId: 't1', env, stateEnv },
    );
    assert.equal(okRes.isError, undefined);
    assert.equal(attachments.length, 1);
    assert.equal(attachments[0]!.caption, 'Here is the report');
    assert.equal(attachments[0]!.filename, 'ok.csv');

    // Fill to cap and ensure 6th is rejected
    for (let i = 1; i < MAX_OUTBOUND_FILES_PER_TURN; i++) {
      const r = await tool.execute(
        { path: 'reports/ok.csv' },
        { sessionId: 's1', toolUseId: `t${i + 1}`, env, stateEnv },
      );
      assert.equal(r.isError, undefined);
    }
    const sixth = await tool.execute(
      { path: 'reports/ok.csv' },
      { sessionId: 's1', toolUseId: 't6', env, stateEnv },
    );
    assert.equal(sixth.isError, true);
    assert.match(sixth.content, /maximum of 5 files/i);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('AgentGateway does NOT auto-attach modified workspace files and only sends files passed to send_file', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'gw-no-auto-send-'));
  const workspace = path.join(root, 'workspace');
  const stateDir = path.join(root, 'state');
  try {
    await mkdir(workspace, { recursive: true });
    await mkdir(stateDir, { recursive: true });

    const env = new LocalExecutionEnvironment({ cwd: workspace });
    const stateEnv = new LocalExecutionEnvironment({ cwd: stateDir });

    let turn = 0;
    const provider: CatalogCapableProvider = {
      id: 'openai',
      displayName: 'Mock OpenAI',
      async listModels() {
        return [
          {
            provider: 'openai',
            id: 'test-model',
            displayName: 'Test Model',
            contextWindow: 128_000,
            maxOutputTokens: 4_096,
            capabilities: { toolCall: true, vision: false, reasoning: false },
          },
        ];
      },
      async *stream(): AsyncGenerator<StreamChunk> {
        turn++;
        if (turn === 1) {
          // Mutate workspace without calling send_file -> MUST NOT attach anything!
          await env.writeFile('scratch.txt', 'internal scratch');
          yield { type: 'text_delta', delta: 'Created scratch file.' };
          yield {
            type: 'message_complete',
            stopReason: 'end_turn',
            usage: { inputTokens: 10, outputTokens: 5 },
            content: [{ type: 'text', text: 'Created scratch file.' }],
          };
          return;
        }
        if (turn === 2) {
          await env.writeFile('deliverable.csv', 'x,y\n1,2\n');
          yield {
            type: 'message_complete',
            stopReason: 'tool_use',
            usage: { inputTokens: 10, outputTokens: 5 },
            content: [
              {
                type: 'tool_use',
                id: 'sf_1',
                name: 'send_file',
                input: { path: 'deliverable.csv', caption: 'Final CSV' },
              },
            ],
          };
          return;
        }
        yield { type: 'text_delta', delta: 'Sent deliverable.csv.' };
        yield {
          type: 'message_complete',
          stopReason: 'end_turn',
          usage: { inputTokens: 10, outputTokens: 5 },
          content: [{ type: 'text', text: 'Sent deliverable.csv.' }],
        };
      },
    };

    const catalog = new ModelCatalog();
    const providerRegistry = new ProviderRegistry({ catalog });
    providerRegistry.register(provider);
    const engine = new AgentEngine({
      providerRegistry,
      toolRegistry: createDefaultToolRegistry(),
      env,
      stateEnv,
      defaultModelTarget: 'openai/test-model',
      enableAutoDream: false,
    });
    const pairing = new PairingStore(stateEnv);
    await pairing.setDmPolicy('telegram', 'open');
    const gateway = new AgentGateway({ engine, pairing });

    const replies: OutboundMessage[] = [];
    await gateway.handleInbound({
      channelId: 'telegram',
      chatId: 'chat-1',
      senderId: 'user-1',
      text: 'Make a scratch file',
      reply: async (m) => {
        replies.push(m);
      },
    });
    assert.equal(replies.length, 1);
    assert.equal(replies[0]!.attachments, undefined);

    await gateway.handleInbound({
      channelId: 'telegram',
      chatId: 'chat-1',
      senderId: 'user-1',
      text: 'Now send deliverable.csv',
      reply: async (m) => {
        replies.push(m);
      },
    });
    assert.equal(replies.length, 2);
    assert.equal(replies[1]!.attachments?.length, 1);
    assert.equal(replies[1]!.attachments?.[0]?.filename, 'deliverable.csv');
    assert.equal(replies[1]!.attachments?.[0]?.caption, 'Final CSV');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
