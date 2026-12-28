import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { consumeSseStream } from '../src/protocols/sse.js';

test('SSE: a lone CR terminates lines and separates events', async () => {
  const events = [];
  await consumeSseStream('event: delta\rdata: first\r\rdata: second\r\r', ev => events.push(ev));
  assert.deepEqual(events, [
    { event: 'delta', data: 'first' },
    { event: 'message', data: 'second' },
  ]);
});

test('SSE: split CRLF stays one line ending alongside lone CR and LF', async () => {
  const events = [];
  const chunks = ['data: one\r', '\ndata: two\r', '\rdata: three\n\n'];
  await consumeSseStream(Readable.from(chunks), ev => events.push(ev));
  assert.deepEqual(events, [
    { event: 'message', data: 'one\ntwo' },
    { event: 'message', data: 'three' },
  ]);
});
