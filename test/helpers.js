import { generateKeyPairSync } from 'node:crypto';

export function testKey() {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  return {
    publicKey,
    key: {
      type: 'service_account',
      client_email: 'svc@example.iam.gserviceaccount.com',
      private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }),
      token_uri: 'https://oauth.example/token',
      project_id: 'proj',
    },
  };
}

export const cfg = (over = {}) => ({
  project: 'proj', location: 'global', defaultModel: 'gemini-embedding-001',
  maxBatch: 32, maxBodyBytes: 100000, proxyToken: '', ...over,
});

export const fakeTokens = () => ({
  invalidated: 0,
  async get() { return 'tok'; },
  invalidate() { this.invalidated += 1; },
});

export function jsonResponse(status, body, headers = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (name) => headers[name.toLowerCase()] ?? null },
    json: async () => body,
  };
}

export const prediction = (count, dims = 3) => ({
  predictions: Array.from({ length: count }, () => ({
    embeddings: { values: Array.from({ length: dims }, (_, i) => i + 0.5), statistics: { token_count: 2 } },
  })),
});
