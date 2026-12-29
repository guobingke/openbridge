import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseCli } from '../bin/cli.js';
import { syncProviderCatalog } from '../src/opencode.js';
import { buildModelCatalog, startProxy } from '../src/proxy.js';

const provider = { id: 'alpha', baseUrl: 'http://127.0.0.1:1/v1', token: 'test-only' };
const discovery = {
  modelsCache: { alpha: { models: {
    disabled: { tool_call: false },
    tagged: { tool_call: true, modalities: { input: ['text', 'image'], output: ['text'] }, limit: { output: 4000 } },
    unknown: { tools: 'yes', vision: null, reasoning: {}, cost: { private: 'ignore' } },
  } } },
  config: { provider: { alpha: { models: {
    off: { capabilities: { tools: false } },
    tagged: { limit: { context: 200000 }, reasoning: true, cost: { input: 0, output: 0, secret: 'ignore' } },
  } } } },
};
const offline = async () => { throw new Error('offline'); };
const live = (...data) => async () => ({ ok: true, json: async () => ({ data }) });
const allowedIds = new Set(['disabled', 'tagged', 'off', 'unknown']);

test('CLI-authoritative sync respects negative tool metadata and omits unknown values', async () => {
  for (const fetchImpl of [offline, live({ id: 'disabled' }, { id: 'off' })]) {
    const { models } = await syncProviderCatalog({ provider, discovery, allowedIds, fetchImpl });
    assert.deepEqual(models.map((m) => m.modelId), ['tagged', 'unknown']);
    const [tagged, unknown] = buildModelCatalog(models).data;
    assert.equal(tagged.context_window, 200000);
    assert.equal(tagged.max_output_tokens, 4000);
    assert.equal(tagged.tools, true);
    assert.equal(tagged.vision, true);
    assert.equal(tagged.reasoning, true);
    assert.deepEqual(tagged.modalities, { input: ['text', 'image'], output: ['text'] });
    assert.deepEqual(tagged.pricing, { input: 0, output: 0 });
    for (const key of ['tools', 'vision', 'reasoning', 'pricing', 'modalities', 'max_output_tokens']) {
      assert.equal(Object.hasOwn(unknown, key), false, key);
    }
  }
});

test('explicit live capabilities win over cached values, including false and zero cost', async () => {
  const fetchImpl = live(
    { id: 'disabled', capabilities: { tools: { supported: true }, reasoning: true }, max_output_tokens: 8192 },
    { id: 'tagged', vision: false, reasoning: false, pricing: { prompt: '0', completion: '0', private: 'ignore' } },
  );
  const { models } = await syncProviderCatalog({ provider, discovery, fetchImpl });
  const [first, second] = buildModelCatalog(models).data;
  assert.equal(first.tools, true);
  assert.equal(first.reasoning, true);
  assert.equal(first.max_output_tokens, 8192);
  assert.equal(second.vision, false);
  assert.equal(second.reasoning, false);
  assert.deepEqual(second.pricing, { prompt: 0, completion: 0 });
});

test('service discovery distinguishes missing tools from a positive override', async () => {
  for (const tools of [undefined, true]) {
    const { models } = await syncProviderCatalog({
      provider: { id: 'alpha', liveModels: [{ modelId: 'disabled', tools }] },
      discovery: { modelsCache: discovery.modelsCache },
      fetchImpl: offline,
    });
    assert.equal(models.length, tools ? 1 : 0);
  }
});

test('service metadata survives enrichment, variants, filters and cursor paging', async (t) => {
  const liveModels = [
    { modelId: 'tagged', context: 1000, tools: true, variants: { high: {} }, reasoning: true, headers: { private: 'private-marker' }, baseUrl: 'http://private-marker' },
    { modelId: 'plain', context: 4000, vision: false },
    { modelId: 'unknown', context: 10000 },
  ];
  const { models } = await syncProviderCatalog({ provider: { ...provider, liveModels }, discovery, fetchImpl: offline });
  const proxy = await startProxy({
    providers: new Map([['alpha', { ...provider, compat: 'openai', viaServe: true }]]),
    defaultRoute: { provider: 'alpha', modelId: 'tagged' },
    models,
  });
  t.after(() => proxy.close());
  const get = (query) => fetch(`http://127.0.0.1:${proxy.port}/v1/models?${query}`);
  const data = async (query) => {
    const response = await get(query);
    assert.equal(response.status, 200);
    return response.json();
  };
  const filters = 'provider=alpha&q=TAG&min_context=200000&supports_tools=true&reasoning=1&vision=true';
  const page = await data(filters);
  assert.equal(page.data.length, 2);
  const single = await fetch(`http://127.0.0.1:${proxy.port}/v1/models/${encodeURIComponent(page.data[0].id)}`);
  assert.deepEqual(await single.json(), page.data[0]);
  assert.doesNotMatch(JSON.stringify(page), /private-marker/);
  assert.doesNotMatch(JSON.stringify(await data('format=openai')), /private-marker/);
  assert.deepEqual((await data('capabilities=vision,tools')).data, page.data);
  const first = await data(filters + '&limit=1');
  assert.equal(first.has_more, true);
  const next = await data(filters + '&after_id=' + encodeURIComponent(first.next_cursor));
  assert.deepEqual(next.data, page.data.slice(1));
  assert.match(next.data[0].id, /#high$/);
  assert.ok(page.data.every((m) => m.vision && m.max_output_tokens === 4000));
  assert.equal((await data('vision=false')).data.length, 1);
  assert.equal((await data('min_context=200001')).data.length, 0);
  assert.deepEqual((await data('capability=vision')).data, page.data);
  assert.equal((await data('supports_tools=0')).data.length, 0);
  assert.equal((await data('format=openai&vision=false')).data[0].id, 'alpha/plain');
  for (const bad of ['vision=', 'supports_tools=x', 'reasoning=2', 'min_context=-1', 'min_context=1.5', 'min_context=1e3', 'min_context=9007199254740992']) {
    assert.equal((await get(bad)).status, 400, bad);
  }
});

test('list flags reject invalid context and cannot leak into launch', () => {
  for (const args of [['--list', '--min-context', '0'], ['--list', '--min-context=-2'], ['--list', '--search='], ['--vision'], ['--tools', 'claude']]) {
    assert.throws(() => parseCli(args), { usageError: true });
  }
  assert.deepEqual(parseCli(['claude', '--tools', 'Read']).claudeArgs, ['--tools', 'Read']);
});
