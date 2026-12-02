import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createHandler } from '../src/server.js';
import { cfg, fakeTokens, jsonResponse, prediction } from './helpers.js';

async function withServer(configOverrides, deps, run) {
  const server = http.createServer(createHandler(cfg(configOverrides), fakeTokens(), deps));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    await run('http://127.0.0.1:' + server.address().port);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

const post = (base, body, headers = {}) => fetch(base + '/v1/embeddings', {
  method: 'POST',
  headers: { 'content-type': 'application/json', ...headers },
  body: typeof body === 'string' ? body : JSON.stringify(body),
});

test('health needs no token', async () => {
  await withServer({ proxyToken: 'secret' }, {}, async (base) => {
    const response = await fetch(base + '/health');
    assert.equal(response.status, 200);
  });
});

test('embeddings happy path', async () => {
  const deps = { fetch: async (url, init) => jsonResponse(200, prediction(JSON.parse(init.body).instances.length)) };
  await withServer({}, deps, async (base) => {
    const response = await post(base, { input: ['a', 'b'], input_type: 'document' });
    assert.equal(response.status, 200);
    const json = await response.json();
    assert.equal(json.object, 'list');
    assert.equal(json.data.length, 2);
    assert.equal(json.usage.total_tokens, 4);
  });
});

test('the bearer token is required when configured', async () => {
  const deps = { fetch: async () => jsonResponse(200, prediction(1)) };
  await withServer({ proxyToken: 'secret' }, deps, async (base) => {
    assert.equal((await post(base, { input: 'a' })).status, 401);
    assert.equal((await post(base, { input: 'a' }, { authorization: 'Bearer wrong' })).status, 401);
    assert.equal((await post(base, { input: 'a' }, { authorization: 'Bearer secret' })).status, 200);
  });
});

test('bad JSON gives 400 and upstream failures give 502', async () => {
  const deps = { fetch: async () => jsonResponse(403, { error: { message: 'Permission denied' } }) };
  await withServer({}, deps, async (base) => {
    assert.equal((await post(base, 'nope')).status, 400);
    const response = await post(base, { input: 'a' });
    assert.equal(response.status, 502);
    assert.equal((await response.json()).error.code, 'upstream_403');
  });
});

test('unknown paths give 404', async () => {
  await withServer({}, {}, async (base) => {
    assert.equal((await fetch(base + '/nope')).status, 404);
  });
});

test('a request log line has counts and timing but never the text', async () => {
  const lines = [];
  const original = console.log;
  console.log = (line) => lines.push(String(line));
  try {
    const deps = { fetch: async (url, init) => jsonResponse(200, prediction(JSON.parse(init.body).instances.length)) };
    await withServer({ logRequests: true }, deps, async (base) => {
      await post(base, { input: ['super secret sentence', 'another one'], input_type: 'document' });
    });
  } finally {
    console.log = original;
  }
  assert.equal(lines.length, 1);
  const entry = JSON.parse(lines[0]);
  assert.equal(entry.path, '/v1/embeddings');
  assert.equal(entry.status, 200);
  assert.equal(entry.inputs, 2);
  assert.equal(entry.tokens, 4);
  assert.equal(entry.inputType, 'document');
  assert.ok(!lines[0].includes('secret'));
});
