// Manual live test: starts the proxy on a private port with a random token and calls it.
// Needs GOOGLE_APPLICATION_CREDENTIALS, GOOGLE_CLOUD_PROJECT and GOOGLE_CLOUD_LOCATION in the environment.
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';

const port = 4017;
const token = randomBytes(16).toString('hex');
const child = spawn(process.execPath, ['src/server.js'], {
  env: { ...process.env, PORT: String(port), PROXY_API_KEY: token },
  stdio: ['ignore', 'inherit', 'inherit'],
});
const base = 'http://127.0.0.1:' + port;
const headers = { 'content-type': 'application/json', authorization: 'Bearer ' + token };

async function waitUp() {
  for (let i = 0; i < 50; i += 1) {
    try {
      const response = await fetch(base + '/health');
      if (response.ok) return;
    } catch { /* not up yet */ }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error('server did not start');
}

async function embed(body) {
  const started = Date.now();
  const response = await fetch(base + '/v1/embeddings', { method: 'POST', headers, body: JSON.stringify(body) });
  return { status: response.status, ms: Date.now() - started, json: await response.json() };
}

function show(label, result) {
  const { status, ms, json } = result;
  const detail = json.data
    ? 'n=' + json.data.length + ' dims=' + (typeof json.data[0].embedding === 'string' ? 'base64:' + json.data[0].embedding.length + ' chars' : json.data[0].embedding.length) + ' tokens=' + json.usage.total_tokens
    : JSON.stringify(json.error).slice(0, 140);
  console.log(label.padEnd(36), status, String(ms) + 'ms', detail);
}

try {
  await waitUp();
  show('single, default model', await embed({ input: 'hello world' }));
  show('query type, 768 dimensions', await embed({ input: 'what is the leave policy', input_type: 'query', dimensions: 768 }));
  show('40 texts (two upstream batches)', await embed({ input: Array.from({ length: 40 }, (_, i) => 'document number ' + i), input_type: 'document' }));
  show('text-embedding-005, 3 texts', await embed({ model: 'text-embedding-005', input: ['a', 'b', 'c'] }));
  show('base64 output', await embed({ input: 'hi', encoding_format: 'base64' }));
  show('chat model is refused', await embed({ model: 'gemini-4-argon', input: 'x' }));
  const noToken = await fetch(base + '/v1/embeddings', { method: 'POST', body: '{}' });
  console.log('no token'.padEnd(36), noToken.status);
} finally {
  child.kill('SIGTERM');
}
