// test/body-limits.test.js — issue #13 regressions.
// Request bodies are bounded before buffering, and oversized/invalid inline
// images are rejected with a complete JSON error instead of a socket reset.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import http from 'node:http';

import { readBody, startProxy } from '../src/proxy.js';

const MODEL = 'test-model';
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const openaiJson = () =>
  JSON.stringify({
    id: 'chatcmpl-test',
    model: MODEL,
    choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 1, completion_tokens: 1 },
  });

const messageBody = (overrides = {}) => ({
  model: `claude-code/p1/${MODEL}`,
  max_tokens: 16,
  messages: [{ role: 'user', content: 'hi' }],
  ...overrides,
});

async function startTestProxy(t, overrides = {}) {
  const upstream = { calls: 0 };
  const proxy = await startProxy({
    providers: new Map([['p1', { baseUrl: 'http://upstream.test', token: 'tok', compat: 'openai' }]]),
    defaultRoute: { provider: 'p1', modelId: MODEL },
    models: [{ id: `p1/${MODEL}`, provider: 'p1', modelId: MODEL }],
    fetchImpl: async () => {
      upstream.calls += 1;
      return new Response(openaiJson(), { status: 200, headers: { 'content-type': 'application/json' } });
    },
    ...overrides,
  });
  t.after(() => proxy.close());
  return { proxy, upstream };
}

/**
 * POST to the proxy. `body` is sent in one write (with Content-Length when
 * `contentLength` is set); `chunks` streams without Content-Length instead.
 */
function request(port, { path = '/v1/messages', body = null, chunks = null, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const data = body == null ? null : typeof body === 'string' ? body : JSON.stringify(body);
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        method: 'POST',
        path,
        headers: { 'content-type': 'application/json', ...headers },
      },
      (res) => {
        const parts = [];
        res.on('data', (c) => parts.push(c));
        res.on('end', () => {
          const text = Buffer.concat(parts).toString('utf8');
          resolve({
            status: res.statusCode,
            headers: res.headers,
            text,
            json: () => JSON.parse(text),
          });
        });
      },
    );
    req.on('error', reject);
    if (chunks) {
      for (const chunk of chunks) req.write(chunk);
      req.end();
    } else {
      req.end(data ?? undefined);
    }
  });
}

const jsonError = (res) => {
  const parsed = res.json();
  assert.equal(parsed.type, 'error');
  assert.ok(parsed.error && typeof parsed.error.message === 'string' && parsed.error.message);
  return parsed.error;
};

for (const path of ['/v1/messages', '/v1/messages/count_tokens']) {
  test(`${path}: a stalled upload gets a complete 408 before the socket closes`, async (t) => {
    const { proxy, upstream } = await startTestProxy(t, { recordStats: false, stateEnv: { OPENBRIDGE_BODY_IDLE_TIMEOUT_MS: '50' } });
    const res = await new Promise((resolve, reject) => {
      const req = http.request({
        host: '127.0.0.1', port: proxy.port, path, method: 'POST',
        headers: { 'content-type': 'application/json' },
      }, resolve);
      req.on('error', reject);
      req.setTimeout(2000, () => req.destroy(new Error('no upload deadline')));
      req.write('{"messages":'); // no end: wait for the proxy to close first
    });
    let text = '';
    for await (const chunk of res) text += chunk;
    assert.equal(res.statusCode, 408);
    assert.equal(res.headers.connection, 'close');
    assert.equal(JSON.parse(text).error.type, 'invalid_request_error');
    assert.equal(upstream.calls, 0);
    assert.equal((await request(proxy.port, { path, body: messageBody() })).status, 200);
  });
}

test('oversized Content-Length is rejected with a delivered 413 and no upstream call', async (t) => {
  const { proxy, upstream } = await startTestProxy(t, { maxBodyBytes: 64 });
  const body = JSON.stringify(messageBody({ messages: [{ role: 'user', content: 'x'.repeat(256) }] }));
  const res = await request(proxy.port, {
    body,
    headers: { 'content-length': Buffer.byteLength(body) },
  });
  assert.equal(res.status, 413);
  assert.equal(res.headers.connection, 'close');
  const error = jsonError(res);
  assert.match(error.message, /64-byte limit/);
  await delay(50);
  assert.equal(upstream.calls, 0);
});

test('streamed body over the limit is rejected with a delivered 413 and no upstream call', async (t) => {
  const { proxy, upstream } = await startTestProxy(t, { maxBodyBytes: 64 });
  const chunk = 'y'.repeat(40);
  const res = await request(proxy.port, { chunks: [chunk, chunk, chunk, chunk] });
  assert.equal(res.status, 413);
  assert.equal(res.headers.connection, 'close');
  jsonError(res);
  await delay(50);
  assert.equal(upstream.calls, 0);
});

test('a body exactly at the byte boundary is accepted', async (t) => {
  const base = JSON.stringify(messageBody());
  const body = base + ' '.repeat(128); // trailing JSON whitespace is valid
  const limit = Buffer.byteLength(body);
  const { proxy, upstream } = await startTestProxy(t, { maxBodyBytes: limit });
  const res = await request(proxy.port, {
    body,
    headers: { 'content-length': Buffer.byteLength(body) },
  });
  assert.equal(res.status, 200);
  assert.equal(upstream.calls, 1);
});

test('oversized single inline base64 image is rejected with 413', async (t) => {
  const { proxy, upstream } = await startTestProxy(t, { maxImageBytes: 64 });
  const data = Buffer.alloc(256).toString('base64');
  const res = await request(proxy.port, {
    body: messageBody({
      messages: [
        { role: 'user', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data } }] },
      ],
    }),
  });
  assert.equal(res.status, 413);
  const error = jsonError(res);
  assert.match(error.message, /image exceeds/);
  assert.equal(upstream.calls, 0);
});

test('too many inline images are rejected', async (t) => {
  const { proxy, upstream } = await startTestProxy(t, { maxImagesPerRequest: 2 });
  const image = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'aGVsbG8=' } };
  const res = await request(proxy.port, {
    body: messageBody({ messages: [{ role: 'user', content: [image, image, image] }] }),
  });
  assert.ok(res.status === 400 || res.status === 413, `unexpected status ${res.status}`);
  const error = jsonError(res);
  assert.match(error.message, /too many images/);
  assert.equal(upstream.calls, 0);
});

test('invalid inline image media_type is rejected with 400', async (t) => {
  const { proxy, upstream } = await startTestProxy(t);
  const res = await request(proxy.port, {
    body: messageBody({
      messages: [
        {
          role: 'user',
          content: [{ type: 'image', source: { type: 'base64', media_type: 'image/svg+xml', data: 'aGVsbG8=' } }],
        },
      ],
    }),
  });
  assert.equal(res.status, 400);
  const error = jsonError(res);
  assert.match(error.message, /unsupported image media_type/);
  assert.equal(upstream.calls, 0);
});

test('OPENBRIDGE_MAX_BODY_BYTES configures the limit', async (t) => {
  t.after(() => {
    delete process.env.OPENBRIDGE_MAX_BODY_BYTES;
  });
  process.env.OPENBRIDGE_MAX_BODY_BYTES = '64';
  const { proxy, upstream } = await startTestProxy(t);
  const body = JSON.stringify(messageBody({ messages: [{ role: 'user', content: 'z'.repeat(256) }] }));
  const res = await request(proxy.port, {
    body,
    headers: { 'content-length': Buffer.byteLength(body) },
  });
  assert.equal(res.status, 413);
  jsonError(res);
  assert.equal(upstream.calls, 0);
});

test('count_tokens applies inline image guardrails too', async (t) => {
  const { proxy, upstream } = await startTestProxy(t, { maxImageBytes: 64, maxImagesPerRequest: 2 });
  const oversized = Buffer.alloc(256).toString('base64');
  const valid = Buffer.alloc(16).toString('base64');

  const big = await request(proxy.port, {
    path: '/v1/messages/count_tokens',
    body: messageBody({
      messages: [{ role: 'user', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: oversized } }] }],
    }),
  });
  assert.equal(big.status, 413);
  assert.match(jsonError(big).message, /image exceeds/);

  const svg = await request(proxy.port, {
    path: '/v1/messages/count_tokens',
    body: messageBody({
      messages: [{ role: 'user', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/svg+xml', data: valid } }] }],
    }),
  });
  assert.equal(svg.status, 400);
  assert.match(jsonError(svg).message, /unsupported image media_type/);

  const image = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: valid } };
  const tooMany = await request(proxy.port, {
    path: '/v1/messages/count_tokens',
    body: messageBody({ messages: [{ role: 'user', content: [image, image, image] }] }),
  });
  assert.equal(tooMany.status, 400);
  assert.match(jsonError(tooMany).message, /too many images/);

  const accepted = await request(proxy.port, {
    path: '/v1/messages/count_tokens',
    body: messageBody({ messages: [{ role: 'user', content: [image] }] }),
  });
  assert.equal(accepted.status, 200);
  assert.ok(accepted.json().input_tokens > 0);
  assert.equal(upstream.calls, 0);
});

// Universal ingress routes (/v1/responses, /v1/chat/completions, Gemini) must
// honor the same body size and idle-timeout limits as /v1/messages (#238).
const UNIVERSAL_ROUTES = [
  {
    name: '/v1/responses',
    path: '/v1/responses',
    body: (text = 'hi') => ({ model: `p1/${MODEL}`, input: text }),
    assertError: (parsed) => {
      assert.equal(parsed.error.type, 'invalid_request_error');
      assert.equal(typeof parsed.error.message, 'string');
      assert.ok(parsed.error.message.length > 0);
      return parsed.error;
    },
  },
  {
    name: '/v1/chat/completions',
    path: '/v1/chat/completions',
    body: (text = 'hi') => ({ model: `p1/${MODEL}`, messages: [{ role: 'user', content: text }] }),
    assertError: (parsed) => {
      assert.equal(parsed.error.type, 'invalid_request_error');
      assert.equal(typeof parsed.error.message, 'string');
      assert.ok(parsed.error.message.length > 0);
      return parsed.error;
    },
  },
  {
    name: 'Gemini generateContent',
    path: `/v1beta/models/${encodeURIComponent(`p1/${MODEL}`)}:generateContent`,
    body: (text = 'hi') => ({ contents: [{ role: 'user', parts: [{ text }] }] }),
    assertError: (parsed, status) => {
      assert.equal(parsed.error.code, status);
      assert.equal(typeof parsed.error.message, 'string');
      assert.ok(parsed.error.message.length > 0);
      return parsed.error;
    },
  },
];

for (const route of UNIVERSAL_ROUTES) {
  test(`${route.name}: a split request body arriving within the idle timeout succeeds`, async (t) => {
    const { proxy, upstream } = await startTestProxy(t, { recordStats: false });
    const payload = JSON.stringify(route.body('Say hi.'));
    const res = await new Promise((resolve, reject) => {
      const req = http.request(
        {
          host: '127.0.0.1',
          port: proxy.port,
          path: route.path,
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'content-length': Buffer.byteLength(payload),
          },
        },
        (r) => {
          const parts = [];
          r.on('data', (c) => parts.push(c));
          r.on('end', () => resolve({ status: r.statusCode, text: Buffer.concat(parts).toString('utf8') }));
        },
      );
      req.on('error', reject);
      req.write(payload.slice(0, 16));
      const timer = setTimeout(() => {
        if (!req.destroyed) req.end(payload.slice(16));
      }, 50);
      req.once('close', () => clearTimeout(timer));
    });
    assert.equal(res.status, 200, res.text);
    assert.equal(upstream.calls, 1);
  });

  test(`${route.name}: a stalled upload gets a complete 408 before the socket closes`, async (t) => {
    const { proxy, upstream } = await startTestProxy(t, {
      recordStats: false,
      stateEnv: { OPENBRIDGE_BODY_IDLE_TIMEOUT_MS: '50' },
    });
    const res = await new Promise((resolve, reject) => {
      const req = http.request(
        {
          host: '127.0.0.1',
          port: proxy.port,
          path: route.path,
          method: 'POST',
          headers: { 'content-type': 'application/json' },
        },
        resolve,
      );
      req.on('error', reject);
      req.setTimeout(2000, () => req.destroy(new Error('no upload deadline')));
      req.write('{"model":'); // no end: wait for the proxy to close first
    });
    let text = '';
    for await (const chunk of res) text += chunk;
    assert.equal(res.statusCode, 408);
    assert.equal(res.headers.connection, 'close');
    const error = route.assertError(JSON.parse(text), 408);
    assert.match(error.message, /timed out/);
    assert.equal(upstream.calls, 0);
    assert.equal((await request(proxy.port, { path: route.path, body: route.body() })).status, 200);
  });

  test(`${route.name}: oversized Content-Length and streamed bodies are rejected with 413`, async (t) => {
    const { proxy, upstream } = await startTestProxy(t, {
      recordStats: false,
      stateEnv: { OPENBRIDGE_MAX_BODY_BYTES: '64' },
    });
    const oversized = JSON.stringify(route.body('x'.repeat(256)));
    const declaredRes = await request(proxy.port, {
      path: route.path,
      body: oversized,
      headers: { 'content-length': Buffer.byteLength(oversized) },
    });
    assert.equal(declaredRes.status, 413);
    assert.equal(declaredRes.headers.connection, 'close');
    assert.match(route.assertError(declaredRes.json(), 413).message, /64-byte limit/);

    const chunk = 'y'.repeat(40);
    const streamedRes = await request(proxy.port, {
      path: route.path,
      chunks: [chunk, chunk, chunk, chunk],
    });
    assert.equal(streamedRes.status, 413);
    assert.equal(streamedRes.headers.connection, 'close');
    assert.match(route.assertError(streamedRes.json(), 413).message, /64-byte limit/);

    await delay(50);
    assert.equal(upstream.calls, 0);
  });
}

// Issue #246: readBody must normalize limit and idle-timeout values itself so
// direct callers passing non-object opts or invalid field values fail closed
// to the 32 MiB / 30 s defaults instead of disabling limits or timing out in 1 ms.
const DEFAULT_MAX_BODY_BYTES = 32 * 1024 * 1024;
const DEFAULT_BODY_IDLE_TIMEOUT_MS = 30000;

function makeFakeReq(headers = {}) {
  const req = new EventEmitter();
  req.headers = headers;
  req.pause = () => {};
  return req;
}

function captureSetTimeoutDelays(t) {
  const delays = [];
  const origSetTimeout = globalThis.setTimeout;
  globalThis.setTimeout = (fn, ms, ...args) => {
    delays.push(ms);
    return origSetTimeout(fn, ms, ...args);
  };
  t.after(() => {
    globalThis.setTimeout = origSetTimeout;
  });
  return delays;
}

test('readBody normalizes non-object opts (including legacy readBody(req, 123)) to safe defaults', async (t) => {
  const delays = captureSetTimeoutDelays(t);
  const nonObjectOpts = [123, '64', null, undefined, false, () => {}];
  for (const opts of nonObjectOpts) {
    const label = typeof opts === 'function' ? 'function' : String(opts);
    const oversized = makeFakeReq({ 'content-length': String(DEFAULT_MAX_BODY_BYTES + 1) });
    await assert.rejects(
      () => readBody(oversized, opts),
      (err) => err.statusCode === 413 && err.message.includes(`${DEFAULT_MAX_BODY_BYTES}-byte limit`),
      `expected 32 MiB rejection for opts=${label}`,
    );

    delays.length = 0;
    const req = makeFakeReq();
    const bodyPromise = readBody(req, opts);
    req.emit('data', Buffer.from('ok'));
    req.emit('end');
    assert.equal(await bodyPromise, 'ok', `expected body read for opts=${label}`);
    assert.deepEqual(delays, [DEFAULT_BODY_IDLE_TIMEOUT_MS], `expected 30 s timer for opts=${label}`);
  }
});

test('readBody fails closed to defaults for invalid maxBodyBytes field values', async () => {
  const invalidValues = [NaN, Infinity, -Infinity, null, 0, -1, 1.5, 'not-a-number', ''];
  for (const maxBodyBytes of invalidValues) {
    const req = makeFakeReq({ 'content-length': String(DEFAULT_MAX_BODY_BYTES + 1) });
    const promise = readBody(req, { maxBodyBytes });
    // If an invalid limit disables the Content-Length check, end the stream
    // so the test fails promptly on the assertion instead of hanging.
    queueMicrotask(() => req.emit('end'));
    await assert.rejects(
      () => promise,
      (err) => err.statusCode === 413 && err.message.includes(`${DEFAULT_MAX_BODY_BYTES}-byte limit`),
      `expected 32 MiB rejection for maxBodyBytes=${String(maxBodyBytes)}`,
    );
  }
});

test('readBody fails closed to default idle timeout for invalid bodyIdleTimeoutMs field values', async (t) => {
  const delays = captureSetTimeoutDelays(t);
  const invalidValues = [NaN, Infinity, -Infinity, null, 0, -1, 1.5, 'not-a-number', '', 2147483648];
  for (const bodyIdleTimeoutMs of invalidValues) {
    delays.length = 0;
    const req = makeFakeReq();
    const promise = readBody(req, { bodyIdleTimeoutMs });
    req.emit('data', Buffer.from('ok'));
    req.emit('end');
    assert.equal(await promise, 'ok');
    assert.deepEqual(
      delays,
      [DEFAULT_BODY_IDLE_TIMEOUT_MS],
      `expected 30 s timer for bodyIdleTimeoutMs=${String(bodyIdleTimeoutMs)}`,
    );
  }
});

test('readBody honors valid explicit limit and idle timeout values', async (t) => {
  const oversized = makeFakeReq({ 'content-length': '65' });
  await assert.rejects(
    () => readBody(oversized, { maxBodyBytes: 64 }),
    (err) => err.statusCode === 413 && err.message.includes('64-byte limit'),
  );

  const delays = captureSetTimeoutDelays(t);
  const req = makeFakeReq();
  const promise = readBody(req, { maxBodyBytes: '64', bodyIdleTimeoutMs: 250 });
  req.emit('data', Buffer.from('ok'));
  req.emit('end');
  assert.equal(await promise, 'ok');
  assert.deepEqual(delays, [250]);
});
