import test from 'node:test';
import assert from 'node:assert/strict';
import { parseEmbeddingsRequest, toBase64, buildResponse, RequestError } from '../src/openai.js';

test('a valid request is parsed', () => {
  const parsed = parseEmbeddingsRequest(JSON.stringify({ model: 'm', input: 'hello', dimensions: 256, input_type: 'query' }));
  assert.deepEqual(parsed, { model: 'm', input: ['hello'], dimensions: 256, encodingFormat: 'float', inputType: 'query' });
});

test('invalid requests are rejected with a 400', () => {
  const bad = [
    'not json',
    JSON.stringify({}),
    JSON.stringify({ input: [] }),
    JSON.stringify({ input: [''] }),
    JSON.stringify({ input: [1, 2] }),
    JSON.stringify({ input: 'a', dimensions: 0 }),
    JSON.stringify({ input: 'a', dimensions: 4000 }),
    JSON.stringify({ input: 'a', encoding_format: 'hex' }),
    JSON.stringify({ input: 'a', input_type: 'other' }),
  ];
  for (const raw of bad) {
    assert.throws(() => parseEmbeddingsRequest(raw), (error) => error instanceof RequestError && error.status === 400, raw);
  }
});

test('base64 output round-trips as float32', () => {
  const bytes = Buffer.from(toBase64([1.5, -2.25]), 'base64');
  const decoded = new Float32Array(bytes.buffer, bytes.byteOffset, bytes.length / 4);
  assert.deepEqual(Array.from(decoded), [1.5, -2.25]);
});

test('the response follows the OpenAI shape', () => {
  const response = buildResponse('m', [[1, 2], [3, 4]], 7, 'float');
  assert.equal(response.object, 'list');
  assert.equal(response.data[1].index, 1);
  assert.deepEqual(response.data[1].embedding, [3, 4]);
  assert.deepEqual(response.usage, { prompt_tokens: 7, total_tokens: 7 });
});
