import test from 'node:test';
import assert from 'node:assert/strict';
import { buildBody, embedTexts, endpointUrl, resolveModel, UpstreamError } from '../src/vertex.js';
import { cfg, fakeTokens, jsonResponse, prediction } from './helpers.js';

const noSleep = async () => {};

test('buildBody maps input type and dimensions', () => {
  assert.deepEqual(buildBody(['a'], { inputType: 'query', dimensions: 256 }),
    { instances: [{ content: 'a', task_type: 'RETRIEVAL_QUERY' }], parameters: { outputDimensionality: 256 } });
  assert.deepEqual(buildBody(['a', 'b'], {}), { instances: [{ content: 'a' }, { content: 'b' }] });
  assert.equal(buildBody(['a'], { inputType: 'passage' }).instances[0].task_type, 'RETRIEVAL_DOCUMENT');
});

test('endpoint url uses the global host or a regional host', () => {
  assert.equal(endpointUrl(cfg(), 'gemini-embedding-001'),
    'https://aiplatform.googleapis.com/v1/projects/proj/locations/global/publishers/google/models/gemini-embedding-001:predict');
  assert.equal(endpointUrl(cfg({ location: 'me-central1' }), 'text-embedding-005'),
    'https://me-central1-aiplatform.googleapis.com/v1/projects/proj/locations/me-central1/publishers/google/models/text-embedding-005:predict');
});

test('resolveModel only allows embedding models', () => {
  assert.equal(resolveModel(cfg(), 'models/gemini-embedding-001'), 'gemini-embedding-001');
  assert.equal(resolveModel(cfg(), undefined), 'gemini-embedding-001');
  assert.throws(() => resolveModel(cfg(), 'gemini-4-argon'), UpstreamError);
  assert.throws(() => resolveModel(cfg(), 'x/../embedding'), UpstreamError);
});

test('texts are sent in batches of maxBatch', async () => {
  const sizes = [];
  const fetchImpl = async (url, init) => {
    const count = JSON.parse(init.body).instances.length;
    sizes.push(count);
    return jsonResponse(200, prediction(count));
  };
  const texts = Array.from({ length: 70 }, (_, i) => 't' + i);
  const out = await embedTexts(cfg({ maxBatch: 32 }), fakeTokens(), texts, {}, { fetch: fetchImpl, sleep: noSleep });
  assert.deepEqual(sizes, [32, 32, 6]);
  assert.equal(out.vectors.length, 70);
  assert.equal(out.tokenCount, 140);
});

test('429 is retried with a pause', async () => {
  const sleeps = [];
  let calls = 0;
  const fetchImpl = async () => {
    calls += 1;
    return calls === 1 ? jsonResponse(429, { error: { message: 'slow down' } }) : jsonResponse(200, prediction(1));
  };
  const out = await embedTexts(cfg(), fakeTokens(), ['a'], {}, { fetch: fetchImpl, sleep: async (ms) => { sleeps.push(ms); } });
  assert.equal(out.vectors.length, 1);
  assert.equal(calls, 2);
  assert.equal(sleeps.length, 1);
});

test('the batch shrinks when Vertex states its per-request limit', async () => {
  const sizes = [];
  const fetchImpl = async (url, init) => {
    const count = JSON.parse(init.body).instances.length;
    sizes.push(count);
    if (count > 10) {
      return jsonResponse(400, { error: { message: '10 instance(s) is allowed per prediction. Actual: ' + count } });
    }
    return jsonResponse(200, prediction(count));
  };
  const texts = Array.from({ length: 40 }, (_, i) => 't' + i);
  const out = await embedTexts(cfg({ maxBatch: 40 }), fakeTokens(), texts, {}, { fetch: fetchImpl, sleep: noSleep });
  assert.deepEqual(sizes, [40, 10, 10, 10, 10]);
  assert.equal(out.vectors.length, 40);
});

test('a 401 refreshes the token once', async () => {
  const tokens = fakeTokens();
  let calls = 0;
  const fetchImpl = async () => {
    calls += 1;
    return calls === 1 ? jsonResponse(401, { error: { message: 'expired' } }) : jsonResponse(200, prediction(1));
  };
  await embedTexts(cfg(), tokens, ['a'], {}, { fetch: fetchImpl, sleep: noSleep });
  assert.equal(tokens.invalidated, 1);
});

test('non-retryable errors surface as UpstreamError', async () => {
  const fetchImpl = async () => jsonResponse(403, { error: { message: 'Permission denied' } });
  await assert.rejects(embedTexts(cfg(), fakeTokens(), ['a'], {}, { fetch: fetchImpl, sleep: noSleep }),
    (error) => error instanceof UpstreamError && error.status === 403);
});

test('a wrong number of predictions is rejected', async () => {
  const fetchImpl = async () => jsonResponse(200, prediction(1));
  await assert.rejects(embedTexts(cfg(), fakeTokens(), ['a', 'b'], {}, { fetch: fetchImpl, sleep: noSleep }),
    (error) => error instanceof UpstreamError && error.status === 502);
});
