import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { serveChat, startOpencodeServer } from '../src/opencode.js';
import { startProxy } from '../src/proxy.js';
import {
  OPENCODE_BUILTIN_TOOL_PERMISSIONS,
  createServeToolBridge,
  mergeServeBridgeConfigContent,
} from '../src/serve-tool-bridge.js';

/** One raw HTTP request, so that Host and Origin can be set freely. */
function send(url, { method = 'POST', headers = {}, message = { jsonrpc: '2.0', id: 1, method: 'ping' } } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(url, { method, headers: { 'content-type': 'application/json', ...headers } }, (res) => {
      let body = '';
      res.on('data', (chunk) => { body += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
    });
    req.on('error', reject);
    req.end(method === 'POST' ? JSON.stringify(message) : undefined);
  });
}

async function startBridge(t) {
  const bridge = createServeToolBridge({ pendingTimeoutMs: 200 });
  t.after(() => bridge.close());
  await bridge.ensureStarted();
  return { bridge, auth: { authorization: `Bearer ${bridge.token}` } };
}

const callBash = {
  jsonrpc: '2.0', id: 2, method: 'tools/call',
  params: { name: 'Bash', arguments: { command: 'x' }, _meta: { 'ai.opencode/sessionID': 'ses_1' } },
};

test('bridge refuses a missing or wrong token without listing or calling tools', async (t) => {
  const { bridge } = await startBridge(t);
  const calls = [];
  bridge.registerSession('ses_1', { tools: [{ name: 'Bash' }], onToolCall: (call) => calls.push(call) });
  for (const headers of [
    {},
    { authorization: 'Bearer ' },
    { authorization: 'Bearer wrong' },
    { authorization: `Bearer ${bridge.token.slice(0, -1)}` },
    { authorization: `Bearer ${bridge.token}0` },
    { authorization: `Basic ${bridge.token}` },
    { 'x-api-key': bridge.token },
  ]) {
    for (const message of [{ jsonrpc: '2.0', id: 1, method: 'tools/list' }, callBash]) {
      const res = await send(bridge.url, { headers, message });
      assert.equal(res.status, 401, JSON.stringify(headers));
      assert.doesNotMatch(res.body, /Bash/);
      assert.ok(!res.body.includes(bridge.token));
    }
  }
  assert.equal((await send(`${bridge.url}?token=${bridge.token}`)).status, 401);
  assert.deepEqual(calls, []);
});

test('bridge refuses non-loopback Host, any Origin and non-JSON bodies', async (t) => {
  const { bridge, auth } = await startBridge(t);
  const { host } = new URL(bridge.url);
  for (const badHost of ['evil.example', 'evil.example:80', '127.0.0.1.evil.example', '10.0.0.1']) {
    assert.equal((await send(bridge.url, { headers: { ...auth, host: badHost } })).status, 403, badHost);
  }
  for (const origin of ['https://evil.example', 'null', `http://${host}`]) {
    assert.equal((await send(bridge.url, { headers: { ...auth, origin } })).status, 403, origin);
  }
  for (const type of ['text/plain', 'application/x-www-form-urlencoded', '']) {
    assert.equal((await send(bridge.url, { headers: { ...auth, 'content-type': type } })).status, 415, type);
  }
});

test('bridge serves an authorized client', async (t) => {
  const { bridge, auth } = await startBridge(t);
  const calls = [];
  const detach = bridge.registerSession('ses_1', {
    tools: [{ name: 'Bash' }],
    onToolCall: (call) => { calls.push(call); setImmediate(() => detach()); },
  });
  const list = await send(bridge.url, {
    headers: { ...auth, 'content-type': 'application/json; charset=utf-8' },
    message: { jsonrpc: '2.0', id: 1, method: 'tools/list' },
  });
  assert.equal(list.status, 200);
  assert.deepEqual(JSON.parse(list.body).result.tools.map((tool) => tool.name), ['Bash']);
  assert.equal((await send(bridge.url, { headers: auth, message: callBash })).status, 200);
  assert.deepEqual(calls.map((call) => call.input), [{ command: 'x' }]);
  // The MCP client may probe for a notification stream; it still gets 405.
  assert.equal((await send(bridge.url, { method: 'GET', headers: auth })).status, 405);
});

test('every bridge has its own long random token', () => {
  const [a, b] = [createServeToolBridge(), createServeToolBridge()];
  assert.match(a.token, /^[0-9a-f]{64}$/);
  assert.notEqual(a.token, b.token);
});

test('the token is written to the bridge server entry and wins over a stale user value', () => {
  const user = { mcp: { servers: { openbridge: { headers: { Authorization: 'Bearer stale' } }, other: { type: 'remote', url: 'x' } } } };
  const merged = mergeServeBridgeConfigContent(JSON.stringify(user), 'http://127.0.0.1:9/mcp', null, 'secret');
  const { servers } = JSON.parse(merged.content).mcp;
  assert.deepEqual(servers.openbridge.headers, { Authorization: 'Bearer secret' });
  assert.deepEqual(servers.other, { type: 'remote', url: 'x' });
});

test('the proxy hands the bridge token to the serve child config, not to its arguments or logs', async (t) => {
  const stateDir = await mkdtemp(join(tmpdir(), 'ob-bridge-auth-'));
  t.after(() => rm(stateDir, { recursive: true, force: true, maxRetries: 3 }));
  const spawned = [];
  const logs = [];
  let listed;
  const proxy = await startProxy({
    providers: new Map([['opencode', { baseUrl: 'https://opencode.ai/zen/v1', token: 'tok', compat: 'openai', integrationID: 'opencode' }]]),
    defaultRoute: { provider: 'opencode', modelId: 'mock-1' },
    models: [{ id: 'opencode/mock-1', provider: 'opencode', modelId: 'mock-1' }],
    stateEnv: { XDG_CACHE_HOME: stateDir },
    opencodeBinary: process.execPath,
    logger: (line) => logs.push(line),
    startOpencodeServerImpl: (args) => startOpencodeServer({
      ...args,
      env: {},
      spawnImpl: (file, argv, options) => {
        spawned.push({ argv: [file, ...argv], config: JSON.parse(options.env.OPENCODE_CONFIG_CONTENT) });
        const child = new EventEmitter();
        child.stdout = new EventEmitter();
        child.stderr = new EventEmitter();
        child.kill = () => {};
        setImmediate(() => child.stdout.emit('data', Buffer.from('server listening on http://127.0.0.1:1\nserver password pw\n')));
        return child;
      },
    }),
    chatImpl: async () => {
      // Connect the way OpenCode does: with only what the config says.
      const server = spawned[0].config.mcp.servers.openbridge;
      listed = await send(server.url, { headers: server.headers, message: { jsonrpc: '2.0', id: 1, method: 'tools/list' } });
      throw new Error('stop here');
    },
  });
  t.after(() => proxy.close());
  await fetch(`http://127.0.0.1:${proxy.port}/v1/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'opencode/mock-1', max_tokens: 8, messages: [{ role: 'user', content: 'hi' }] }),
  }).then((res) => res.text());

  assert.equal(listed.status, 200);
  const token = spawned[0].config.mcp.servers.openbridge.headers.Authorization.replace('Bearer ', '');
  assert.match(token, /^[0-9a-f]{64}$/);
  assert.ok(!spawned[0].argv.join(' ').includes(token));
  assert.ok(!logs.join('\n').includes(token));
});

const answer = [
  { type: 'assistant', id: 'msg_1', time: { created: 1, completed: 2 }, content: [{ type: 'text', text: 'Done.' }] },
  { type: 'idle', outcome: 'succeeded', time: { created: 3 } },
];

/** Run serveChat against a finished answer; `permission(n)` replies to the nth permission check. */
async function chat(permission, { rejectAgent = false } = {}) {
  const sessions = [];
  const requests = [];
  const logs = [];
  let checks = 0;
  const fetchImpl = async (url, init = {}) => {
    const { pathname } = new URL(url);
    const method = init.method || 'GET';
    requests.push(`${method} ${pathname}`);
    if (pathname === '/api/session') {
      const body = JSON.parse(init.body);
      sessions.push(body);
      if (rejectAgent && body.agent) return Response.json({ message: 'Agent not found' }, { status: 400 });
      return Response.json({ data: { id: 'ses_1' } });
    }
    if (pathname.endsWith('/permission')) return permission(++checks);
    if (pathname.endsWith('/message')) return Response.json({ data: answer });
    return Response.json({ data: {} });
  };
  const registered = [];
  const result = await serveChat({
    server: { url: 'http://serve.test', password: 'pw' },
    modelId: 'm',
    body: { messages: [{ role: 'user', content: 'hi' }], tools: [{ name: 'Bash', input_schema: { type: 'object' } }] },
    fetchImpl,
    pollMs: 1,
    timeoutMs: 5000,
    log: (line) => logs.push(line),
    toolBridge: { registerSession: (id) => { registered.push(id); return () => {}; } },
  }).then((value) => ({ value }), (error) => ({ error }));
  return { ...result, sessions, requests, logs, registered, checks };
}

const noPermissions = () => Response.json({ data: [] });
const down = (status) => () => Response.json({ message: 'down' }, { status });

test('a permission list that keeps failing ends the run instead of accepting its answer', async () => {
  const run = await chat(down(500));
  assert.equal(run.error?.code, 'SERVE_PERMISSION_REJECTED');
  assert.match(run.error.message, /could not list tool permission requests \(HTTP 500\)/);
  assert.equal(run.checks, 3);
  assert.equal(run.logs.filter((line) => /permission check failed \(HTTP 500/.test(line)).length, 3);
  assert.equal(run.requests.at(-1), 'DELETE /api/session/ses_1', 'the session is removed so OpenCode stops');
});

test('a permission list that is refused or missing ends the run at once', async () => {
  for (const status of [401, 403, 404]) {
    const run = await chat(down(status));
    assert.equal(run.error?.code, 'SERVE_PERMISSION_REJECTED');
    assert.equal(run.checks, 1);
  }
});

test('a permission reply that is not a list is treated as a failed check', async () => {
  const bodies = ['<html>ok</html>', '', '{"data":[{"id":"per_1","action":"shell"', '{"error":{"message":"down"}}', '{"data":{}}', 'null'];
  for (const body of bodies) {
    const run = await chat(() => new Response(body, { status: 200 }));
    assert.equal(run.error?.code, 'SERVE_PERMISSION_REJECTED', body);
    assert.match(run.error.message, /could not list tool permission requests \(the reply is not a list\)/);
    assert.equal(run.checks, 3);
    assert.equal(run.logs.filter((line) => /permission check failed \(the reply is not a list\)/.test(line)).length, 3);
    assert.equal(run.requests.at(-1), 'DELETE /api/session/ses_1');
  }
  assert.equal((await chat(() => Response.json([]))).value?.text, 'Done.', 'a bare list is fine');
});

test('repeated permission transport errors end the run with the transport error', async () => {
  const run = await chat(() => { throw new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED' } }); });
  assert.match(String(run.error?.causeCode || run.error?.cause?.code), /ECONNREFUSED/);
  assert.equal(run.checks, 3);
});

test('a short permission outage is retried and only then is the answer accepted', async () => {
  const run = await chat((n) => (n < 3 ? down(503)() : noPermissions()));
  assert.equal(run.error, undefined);
  assert.equal(run.value.text, 'Done.');
  assert.equal(run.checks, 3);
});

test('the plain-session fallback keeps built-in tools behind permission requests', async () => {
  const run = await chat(noPermissions, { rejectAgent: true });
  assert.equal(run.value?.text, 'Done.');
  assert.equal(run.sessions.length, 2);
  assert.equal(run.sessions[1].agent, undefined);
  assert.deepEqual(run.sessions[1].permissions, OPENCODE_BUILTIN_TOOL_PERMISSIONS);
  assert.deepEqual(run.registered, [], 'no client tool is published for the fallback session');
  assert.ok(OPENCODE_BUILTIN_TOOL_PERMISSIONS.every(({ action, effect }) => effect !== 'allow' || action === 'openbridge_*'));
});
