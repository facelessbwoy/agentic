import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { IncomingMessage } from 'node:http';
import { createAgentApiService } from '../../src/api/service/index.js';
import { AgentGateway, PairingStore } from '../../src/gateway/index.js';
import { EnvMemoryStore, MemoryManager, runAutoDream } from '../../src/memory/index.js';
import {
  formatRuntimeContextSection,
} from '../../src/prompts/defaults.js';
import {
  AgentEngine,
  InMemoryExecutionEnvironment,
  ProviderRegistry,
  UserLocationStore,
  buildWebSearchPrompt,
  createDefaultToolRegistry,
  createGeoIpLookupClient,
  extractClientIp,
  isPublicIp,
  type CatalogCapableProvider,
  type LLMStreamParams,
  type StreamChunk,
} from '../../src/index.js';

function makeSuccessPayload(providerId: string): unknown {
  switch (providerId) {
    case 'freeipapi':
      return {
        countryName: 'Uganda',
        countryCode: 'UG',
        regionName: 'Central Region',
        cityName: 'Kampala',
        timeZones: ['Africa/Kampala'],
        currencies: ['UGX'],
      };
    case 'geojs':
      return {
        country: 'Kenya',
        country_code: 'KE',
        region: 'Nairobi County',
        city: 'Nairobi',
        timezone: 'Africa/Nairobi',
      };
    case 'ipapi.is':
      return {
        location: {
          country: 'Tanzania',
          country_code: 'TZ',
          state: 'Dar es Salaam',
          city: 'Dar es Salaam',
          timezone: 'Africa/Dar_es_Salaam',
          currency_code: 'TZS',
        },
      };
    case 'ipquery.io':
      return {
        location: {
          country: 'Rwanda',
          country_code: 'RW',
          state: 'Kigali City',
          city: 'Kigali',
          timezone: 'Africa/Kigali',
        },
      };
    case 'ip.sb':
      return {
        country: 'United Kingdom',
        country_code: 'GB',
        region: 'England',
        city: 'London',
        timezone: 'Europe/London',
      };
    default:
      return {};
  }
}

function makeFakeReq(params: {
  remoteAddress?: string;
  headers?: Record<string, string | string[]>;
}): Pick<IncomingMessage, 'headers' | 'socket'> {
  return {
    headers: params.headers ?? {},
    socket: {
      remoteAddress: params.remoteAddress,
    } as IncomingMessage['socket'],
  };
}

function createInspectingProvider(
  capturedRequests: LLMStreamParams[],
): CatalogCapableProvider {
  return {
    id: 'anthropic',
    displayName: 'Inspecting Provider',
    async listModels() {
      return [
        {
          id: 'mock-model',
          provider: 'anthropic',
          displayName: 'Mock Model',
          capabilities: { toolCall: true, vision: false, reasoning: false },
        },
      ];
    },
    async *stream(request: LLMStreamParams): AsyncGenerator<StreamChunk> {
      capturedRequests.push(request);
      yield {
        type: 'text_delta',
        delta: 'Done.',
      };
      yield {
        type: 'message_complete',
        content: [{ type: 'text', text: 'Done.' }],
        usage: { inputTokens: 10, outputTokens: 2 },
        stopReason: 'end_turn',
      };
    },
  };
}

describe('Phase 0.5: User Location, Local Dates, and Privacy Boundaries', () => {
  it('tests the 5-provider GeoIP fallback chain, 429 cooldown backoff, caching, and total failure', async () => {
    const providerOrder = ['freeipapi', 'geojs', 'ipapi.is', 'ipquery.io', 'ip.sb'] as const;

    // Verify failing providers 0..k-1 falls through cleanly to provider k
    for (let succeedIdx = 0; succeedIdx < providerOrder.length; succeedIdx += 1) {
      const targetProvider = providerOrder[succeedIdx]!;
      const called: string[] = [];
      let currentMs = 1_000_000;

      const client = createGeoIpLookupClient({
        now: () => currentMs,
        perProviderTimeoutMs: 50,
        totalBudgetMs: 1_000,
        fetchImpl: (async (url) => {
          const u = String(url);
          const matched = providerOrder.find((id) => u.includes(id));
          called.push(matched ?? u);
          const idx = matched ? providerOrder.indexOf(matched) : -1;

          if (idx < succeedIdx) {
            if (idx === 0) {
              return new Response('rate limited', {
                status: 429,
                headers: { 'retry-after': '120' },
              });
            }
            if (idx === 1) {
              return new Response('server error', { status: 500 });
            }
            if (idx === 2) {
              throw new Error('ECONNRESET');
            }
            return new Response('{bad json', {
              status: 200,
              headers: { 'content-type': 'application/json' },
            });
          }

          return new Response(JSON.stringify(makeSuccessPayload(targetProvider)), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }) as typeof fetch,
      });

      const res1 = await client.lookup('41.202.219.1');
      assert.ok(res1, `Expected provider ${targetProvider} to succeed`);
      assert.equal(res1.source, targetProvider);
      assert.ok(res1.currency.length === 3);

      // Cached hit on same public IP makes no extra fetch calls
      const callsBeforeCache = called.length;
      const resCached = await client.lookup('41.202.219.1');
      assert.deepEqual(resCached, res1);
      assert.equal(called.length, callsBeforeCache);

      // If freeipapi returned 429, a lookup for a DIFFERENT IP must skip freeipapi during cooldown
      if (succeedIdx > 0) {
        const resNextIp = await client.lookup('197.239.4.10');
        assert.equal(resNextIp?.source, targetProvider);
        const newCalls = called.slice(callsBeforeCache);
        assert.equal(newCalls.includes('freeipapi'), false);
      }
    }

    // Timeout on first provider falls back to second provider cleanly
    let timeoutHandled = false;
    const timeoutClient = createGeoIpLookupClient({
      perProviderTimeoutMs: 25,
      totalBudgetMs: 1_000,
      fetchImpl: (async (url, init) => {
        const u = String(url);
        if (u.includes('freeipapi')) {
          return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => {
              timeoutHandled = true;
              reject(new Error('aborted'));
            });
          });
        }
        if (u.includes('geojs')) {
          return new Response(JSON.stringify(makeSuccessPayload('geojs')), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        return new Response('no', { status: 500 });
      }) as typeof fetch,
    });
    const afterTimeout = await timeoutClient.lookup('8.8.8.8');
    assert.equal(timeoutHandled, true);
    assert.equal(afterTimeout?.source, 'geojs');
    assert.equal(afterTimeout?.city, 'Nairobi');

    // All 5 providers fail -> returns undefined cleanly and omits location from runtime prompt
    const deadClient = createGeoIpLookupClient({
      fetchImpl: (async () => new Response('down', { status: 503 })) as typeof fetch,
    });
    assert.equal(await deadClient.lookup('8.8.4.4'), undefined);

    const noLocSection = formatRuntimeContextSection({
      cwd: '/work',
      nowMs: Date.parse('2026-12-26T10:00:00Z'),
    });
    assert.equal(noLocSection.content.includes('personalize user interactions'), false);
    assert.equal(noLocSection.content.includes("Today's date is 2026-12-26."), true);
    assert.equal(/\b\d{2}:\d{2}:\d{2}\b/.test(noLocSection.content), false);
  });

  it('never leaks or queries GeoIP for private/loopback/link-local IPs or untrusted X-Forwarded-For headers', async () => {
    const privateIps = [
      '',
      '127.0.0.1',
      '10.0.0.1',
      '172.16.0.1',
      '192.168.1.1',
      '169.254.169.254',
      '100.64.0.1',
      '::1',
      'fc00::1',
      'fd12:3456::1',
      'fe80::1',
    ];

    let fetchCalls = 0;
    const strictClient = createGeoIpLookupClient({
      fetchImpl: (async () => {
        fetchCalls += 1;
        return new Response(JSON.stringify(makeSuccessPayload('freeipapi')), { status: 200 });
      }) as typeof fetch,
    });

    for (const ip of privateIps) {
      assert.equal(isPublicIp(ip), false, `Expected ${ip} not to be public`);
      assert.equal(await strictClient.lookup(ip), undefined);
    }
    assert.equal(fetchCalls, 0);

    // Untrusted peer spoofing X-Forwarded-For must be ignored
    const spoofedReq = makeFakeReq({
      remoteAddress: '127.0.0.1',
      headers: { 'x-forwarded-for': '8.8.8.8' },
    });
    assert.equal(extractClientIp(spoofedReq), undefined);

    // Trusted loopback proxy extracts the public client IP
    assert.equal(
      extractClientIp(spoofedReq, { trustedProxies: ['loopback'] }),
      '8.8.8.8',
    );
  });

  it('enforces priority user_stated > manual_setting > ip_lookup and ipLookupOptOut semantics', async () => {
    let geoLookups = 0;
    const geoClient = createGeoIpLookupClient({
      fetchImpl: (async () => {
        geoLookups += 1;
        return new Response(JSON.stringify(makeSuccessPayload('freeipapi')), { status: 200 });
      }) as typeof fetch,
    });

    const stateEnv = new InMemoryExecutionEnvironment({ cwd: '/state' });
    const store = new UserLocationStore(stateEnv, geoClient);

    // 1. IP lookup populates initial location when public IP is given
    const fromIp = await store.resolveForUser({
      userKey: 'user:alpha',
      clientIp: '197.239.4.10',
    });
    assert.equal(geoLookups, 1);
    assert.equal(fromIp.city, 'Kampala');
    assert.equal(fromIp.source, 'ip_lookup');

    // 2. Manual setting overrides IP lookup cleanly
    await store.saveLocation('user:alpha', {
      city: 'Nairobi',
      region: 'Nairobi County',
      country: 'Kenya',
      countryCode: 'KE',
      timezone: 'Africa/Nairobi',
      currency: 'KES',
      source: 'manual_setting',
    });
    const afterManual = await store.resolveForUser({
      userKey: 'user:alpha',
      clientIp: '197.239.4.10',
    });
    assert.equal(geoLookups, 1); // no redundant IP call when higher-priority source exists
    assert.equal(afterManual.city, 'Nairobi');
    assert.equal(afterManual.source, 'manual_setting');

    // 3. user_stated overrides manual_setting, and subsequent ip_lookup/manual_setting (without forceOverwrite) do not downgrade
    await store.saveLocation('user:alpha', {
      city: 'London',
      region: 'England',
      country: 'United Kingdom',
      countryCode: 'GB',
      timezone: 'Europe/London',
      currency: 'GBP',
      source: 'user_stated',
    });
    await store.saveLocation('user:alpha', {
      city: 'Paris',
      region: 'Ile-de-France',
      country: 'France',
      countryCode: 'FR',
      timezone: 'Europe/Paris',
      currency: 'EUR',
      source: 'manual_setting',
    });
    const afterStated = await store.resolveForUser({ userKey: 'user:alpha' });
    assert.equal(afterStated.city, 'London');
    assert.equal(afterStated.source, 'user_stated');

    // 4. Opt-out on IP-sourced user drops IP location and prevents further IP calls
    await store.resolveForUser({ userKey: 'user:beta', clientIp: '41.202.219.1' });
    assert.equal(geoLookups, 2);
    await store.setOptOut('user:beta', true);
    const optedOut = await store.resolveForUser({
      userKey: 'user:beta',
      clientIp: '41.202.219.2',
    });
    assert.equal(geoLookups, 2);
    assert.equal(optedOut.ipLookupOptOut, true);
    assert.equal(optedOut.hasExactLocation, false);
    assert.equal(optedOut.source, 'none');
  });

  it('isolates per-user locations end-to-end across HTTP /v1/chat/completions and AgentEngine', async () => {
    const capturedRequests: LLMStreamParams[] = [];
    const registry = new ProviderRegistry();
    registry.register(createInspectingProvider(capturedRequests));

    const env = new InMemoryExecutionEnvironment({ cwd: '/workspace' });
    const stateEnv = new InMemoryExecutionEnvironment({ cwd: '/state' });
    const engine = new AgentEngine({
      providerRegistry: registry,
      toolRegistry: createDefaultToolRegistry(),
      env,
      stateEnv,
      enableAutoDream: false,
      deps: { now: () => Date.parse('2026-12-26T22:30:00Z') },
    });

    await engine.locationStore.saveLocation('user:alice', {
      city: 'Nairobi',
      region: 'Nairobi County',
      country: 'Kenya',
      countryCode: 'KE',
      timezone: 'Africa/Nairobi',
      currency: 'KES',
      source: 'manual_setting',
    });
    await engine.locationStore.saveLocation('user:bob', {
      city: 'Tokyo',
      region: 'Tokyo',
      country: 'Japan',
      countryCode: 'JP',
      timezone: 'Asia/Tokyo',
      currency: 'JPY',
      source: 'manual_setting',
    });

    const service = createAgentApiService({ engine });
    const srv = await service.start(0, '127.0.0.1');
    try {
      const resA = await fetch(`${srv.url}/v1/chat/completions`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-user-id': 'alice',
        },
        body: JSON.stringify({
          model: 'anthropic/mock-model',
          messages: [{ role: 'user', content: 'Best coffee shop nearby?' }],
        }),
      });
      assert.equal(resA.status, 200);

      const resB = await fetch(`${srv.url}/v1/chat/completions`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-user-id': 'bob',
        },
        body: JSON.stringify({
          model: 'anthropic/mock-model',
          messages: [{ role: 'user', content: 'Best coffee shop nearby?' }],
        }),
      });
      assert.equal(resB.status, 200);

      assert.equal(capturedRequests.length, 2);
      const reqA = capturedRequests[0]!;
      const reqB = capturedRequests[1]!;

      // System prompts reflect each user's isolated location and local rollover date (27/12/26 in EAT vs 27/12/26 in JST)
      assert.ok(reqA.systemPrompt?.includes('Nairobi, Nairobi County, Kenya'));
      assert.equal(reqA.systemPrompt?.includes('Tokyo'), false);
      assert.ok(reqB.systemPrompt?.includes('Tokyo, Tokyo, Japan'));
      assert.equal(reqB.systemPrompt?.includes('Nairobi'), false);

      // Ephemeral web_search descriptions carry isolated locale & currency without mutating shared engine registry
      const wsA = reqA.tools?.find((t) => t.name === 'web_search');
      const wsB = reqB.tools?.find((t) => t.name === 'web_search');
      assert.ok(wsA?.description.includes('User locale: Nairobi, Nairobi County, Kenya (local currency: KES).'));
      assert.equal(wsA?.description.includes('Tokyo'), false);
      assert.ok(wsB?.description.includes('User locale: Tokyo, Tokyo, Japan (local currency: JPY).'));
      assert.equal(wsB?.description.includes('Nairobi'), false);

      // Shared engine registry remains untouched
      assert.equal(
        engine.toolRegistry.get('web_search')?.description.toString().includes('Nairobi'),
        false,
      );
      assert.equal(
        engine.toolRegistry.get('web_search')?.description.toString().includes('Tokyo'),
        false,
      );
    } finally {
      await service.stop();
    }
  });

  it('never leaks DM/owner location into group chats and never infers location from WhatsApp phone numbers', async () => {
    const capturedRequests: LLMStreamParams[] = [];
    const registry = new ProviderRegistry();
    registry.register(createInspectingProvider(capturedRequests));

    const env = new InMemoryExecutionEnvironment({ cwd: '/workspace' });
    const stateEnv = new InMemoryExecutionEnvironment({ cwd: '/state' });
    const engine = new AgentEngine({
      providerRegistry: registry,
      toolRegistry: createDefaultToolRegistry(),
      env,
      stateEnv,
      enableAutoDream: false,
      defaultModelTarget: 'anthropic/mock-model',
    });

    // Save owner DM location (non-default city/country/tz so group isolation is unambiguously tested)
    await engine.locationStore.saveLocation('whatsapp:256772000111@s.whatsapp.net', {
      city: 'Paris',
      region: 'Ile-de-France',
      country: 'France',
      countryCode: 'FR',
      timezone: 'Europe/Paris',
      currency: 'EUR',
      source: 'manual_setting',
    });

    const pairing = new PairingStore(stateEnv);
    await pairing.setDmPolicy('whatsapp', 'open');
    await pairing.setGroupPolicy('whatsapp', 'open');
    await pairing.setGroupActivation('whatsapp', 'always');
    const replies: string[] = [];
    const gateway = new AgentGateway({
      engine,
      pairing,
      defaultModelTarget: 'anthropic/mock-model',
    });
    gateway.registerAdapter({
      id: 'whatsapp',
      name: 'WhatsApp',
      async start() {},
      async stop() {},
      async send(msg) {
        replies.push(msg.text);
      },
      getStatus() {
        return {
          channelId: 'whatsapp',
          name: 'WhatsApp',
          status: 'connected',
          dmPolicy: 'open',
          configured: true,
        };
      },
    });

    // Group message from a +254 Kenyan number and group JID must contain ZERO location info
    await gateway.handleInbound({
      channelId: 'whatsapp',
      chatId: '120363000000000001@g.us',
      senderId: '254700000001@s.whatsapp.net',
      senderName: 'Sam',
      isGroup: true,
      groupName: 'Project Team',
      wasMentioned: true,
      text: 'Hello team!',
    });

    // Unconfigured Nigerian DM number (+234) must NEVER infer Nigeria from phone digits
    await gateway.handleInbound({
      channelId: 'whatsapp',
      chatId: '2348000000002@s.whatsapp.net',
      senderId: '2348000000002@s.whatsapp.net',
      senderName: 'Ada',
      isGroup: false,
      text: 'Hi Skye',
    });

    assert.equal(replies.length, 2);
    assert.equal(capturedRequests.length, 2);

    const groupReq = capturedRequests[0]!;
    assert.equal(groupReq.systemPrompt?.includes('Paris'), false);
    assert.equal(groupReq.systemPrompt?.includes('France'), false);
    assert.equal(groupReq.systemPrompt?.includes('Kenya'), false);
    assert.equal(groupReq.systemPrompt?.includes('personalize user interactions'), false);
    assert.equal(
      groupReq.tools?.find((t) => t.name === 'web_search')?.description.includes('User locale:'),
      false,
    );

    const dmReq = capturedRequests[1]!;
    assert.equal(dmReq.systemPrompt?.includes('Nigeria'), false);
    assert.equal(dmReq.systemPrompt?.includes('Paris'), false);
    assert.equal(dmReq.systemPrompt?.includes('personalize user interactions'), false);
    assert.equal(
      dmReq.tools?.find((t) => t.name === 'web_search')?.description.includes('User locale:'),
      false,
    );

    await gateway.stopAll();
  });

  it('handles midnight rollover accurately in local prompt, web_search prompt, and autoDream', async () => {
    // 22:30 UTC on Dec 26 is 01:30 Dec 27 in Africa/Kampala (UTC+3), and still 17:30 Dec 26 in America/New_York
    const rolloverMs = Date.parse('2026-12-26T22:30:00Z');

    const eatSection = formatRuntimeContextSection({
      cwd: '/work',
      nowMs: rolloverMs,
      timezone: 'Africa/Kampala',
      userLocation: {
        city: 'Kampala',
        region: 'Central Region',
        country: 'Uganda',
        timezone: 'Africa/Kampala',
        currency: 'UGX',
      },
    });
    assert.ok(eatSection.content.includes('The current local date is: 27/12/26.'));
    assert.ok(eatSection.content.includes("Today's date is 2026-12-27."));
    assert.ok(
      eatSection.content.includes(
        "This is the local date in the user's locale, which is: Kampala, Central Region, Uganda. You must use this information to personalize user interactions.",
      ),
    );

    const nySection = formatRuntimeContextSection({
      cwd: '/work',
      nowMs: rolloverMs,
      timezone: 'America/New_York',
    });
    assert.ok(nySection.content.includes('The current local date is: 26/12/26.'));
    assert.ok(nySection.content.includes("Today's date is 2026-12-26."));

    const utcSection = formatRuntimeContextSection({
      cwd: '/work',
      nowMs: rolloverMs,
      timezone: null,
    });
    assert.ok(utcSection.content.includes('The current date is: 26/12/26 (UTC).'));

    const searchWithLoc = buildWebSearchPrompt(() => rolloverMs, {
      timezone: 'Africa/Kampala',
      userLocation: {
        city: 'Kampala',
        region: 'Central Region',
        country: 'Uganda',
        currency: 'UGX',
        timezone: 'Africa/Kampala',
      },
    });
    assert.ok(searchWithLoc.includes("CRITICAL: Today's date is 2026-12-27."));
    assert.ok(searchWithLoc.includes('User locale: Kampala, Central Region, Uganda (local currency: UGX).'));
    assert.ok(searchWithLoc.includes('Do not default to dollars unless no locale is provided.'));
    assert.ok(searchWithLoc.includes("Don't pretend a converted price is a local listing"));
    assert.ok(searchWithLoc.includes("Don't add location to searches where it is irrelevant."));

    const searchNoLoc = buildWebSearchPrompt(() => rolloverMs, { timezone: 'Africa/Kampala' });
    assert.equal(searchNoLoc.includes('User locale:'), false);
    assert.equal(searchNoLoc.includes('Prefer the provided user location'), false);

    // autoDream uses user's local date (2026-12-27 in Kampala, not 2026-12-26 UTC)
    let dreamPromptSeen = '';
    const dreamStore = new EnvMemoryStore(new InMemoryExecutionEnvironment({ cwd: '/dream' }));
    const dreamProvider: CatalogCapableProvider = {
      id: 'anthropic',
      displayName: 'Dream Mock',
      async listModels() {
        return [];
      },
      async *stream(req): AsyncGenerator<StreamChunk> {
        const firstUser = req.messages[0]?.content[0];
        if (firstUser?.type === 'text') dreamPromptSeen = firstUser.text;
        const json = JSON.stringify({
          index: '# Memory Index',
          topics: {},
          deleteTopics: [],
          summary: 'ok',
        });
        yield { type: 'text_delta', delta: json };
        yield {
          type: 'message_complete',
          content: [{ type: 'text', text: json }],
          usage: { inputTokens: 1, outputTokens: 1 },
          stopReason: 'end_turn',
        };
      },
    };
    const dreamRes = await runAutoDream({
      store: dreamStore,
      provider: dreamProvider,
      modelConfig: { provider: 'anthropic', model: 'mock' },
      sessionNotes: ['User stayed up past midnight in Kampala.'],
      timezone: 'Africa/Kampala',
      now: rolloverMs,
      force: true,
    });
    assert.equal(dreamRes.status, 'consolidated');
    assert.ok(dreamPromptSeen.includes('Current date: 2026-12-27'));
  });

  it('serves GET, PUT, and DELETE /v1/location with strict validation and per-user isolation', async () => {
    const capturedRequests: LLMStreamParams[] = [];
    const registry = new ProviderRegistry();
    registry.register(createInspectingProvider(capturedRequests));

    const env = new InMemoryExecutionEnvironment({ cwd: '/workspace' });
    const stateEnv = new InMemoryExecutionEnvironment({ cwd: '/state' });
    const engine = new AgentEngine({
      providerRegistry: registry,
      toolRegistry: createDefaultToolRegistry(),
      env,
      stateEnv,
      enableAutoDream: false,
    });

    const service = createAgentApiService({ engine });
    const srv = await service.start(0, '127.0.0.1');
    try {
      // Invalid timezone -> 400
      const badTzRes = await fetch(`${srv.url}/v1/location`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ timezone: 'Mars/Olympus_Mons' }),
      });
      assert.equal(badTzRes.status, 400);

      // Valid manual save for user 1
      const saveRes = await fetch(`${srv.url}/v1/location`, {
        method: 'PUT',
        headers: {
          'content-type': 'application/json',
          'x-user-id': 'user-1',
        },
        body: JSON.stringify({
          city: 'Kampala',
          region: 'Central Region',
          country: 'Uganda',
          countryCode: 'ug',
          timezone: 'Africa/Kampala',
          ipLookupOptOut: true,
        }),
      });
      assert.equal(saveRes.status, 200);
      const savedJson = (await saveRes.json()) as {
        location: Record<string, unknown>;
        effectiveTimezone: string;
        ipLookupOptOut: boolean;
        privacyNotice: string;
      };
      assert.equal(savedJson.location.city, 'Kampala');
      assert.equal(savedJson.location.countryCode, 'UG');
      assert.equal(savedJson.location.currency, 'UGX');
      assert.equal(savedJson.location.source, 'manual_setting');
      assert.equal(savedJson.location.hasExactLocation, true);
      assert.equal(savedJson.effectiveTimezone, 'Africa/Kampala');
      assert.equal(savedJson.ipLookupOptOut, true);
      assert.ok(savedJson.privacyNotice.includes('public IP'));

      // User 2 does NOT see user 1's saved location
      const getUser2 = await fetch(`${srv.url}/v1/location`, {
        headers: { 'x-user-id': 'user-2' },
      });
      assert.equal(getUser2.status, 200);
      const user2Json = (await getUser2.json()) as {
        location: { city: string; source: string; hasExactLocation: boolean };
        ipLookupOptOut: boolean;
      };
      assert.equal(user2Json.location.city, '');
      assert.equal(user2Json.location.source, 'none');
      assert.equal(user2Json.location.hasExactLocation, false);
      assert.equal(user2Json.ipLookupOptOut, false);

      // DELETE clears location while preserving opt-out
      const delRes = await fetch(`${srv.url}/v1/location`, {
        method: 'DELETE',
        headers: { 'x-user-id': 'user-1' },
      });
      assert.equal(delRes.status, 200);
      const delJson = (await delRes.json()) as {
        location: { city: string; source: string; hasExactLocation: boolean };
        ipLookupOptOut: boolean;
      };
      assert.equal(delJson.location.city, '');
      assert.equal(delJson.location.source, 'none');
      assert.equal(delJson.location.hasExactLocation, false);
      assert.equal(delJson.ipLookupOptOut, true);
    } finally {
      await service.stop();
    }
  });
});
