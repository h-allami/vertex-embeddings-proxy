import { readFileSync } from 'node:fs';

/** Reads settings from the environment. Never logs or returns the private key outside this object. */
export function loadConfig(env = process.env) {
  const keyPath = env.GOOGLE_APPLICATION_CREDENTIALS;
  if (!keyPath) throw new Error('GOOGLE_APPLICATION_CREDENTIALS must point to a service account key file');
  let key;
  try {
    key = JSON.parse(readFileSync(keyPath, 'utf8'));
  } catch (e) {
    throw new Error('cannot read the service account key file: ' + e.code);
  }
  if (key.type !== 'service_account' || !key.private_key || !key.client_email) {
    throw new Error('the key file is not a service account key');
  }
  const project = env.GOOGLE_CLOUD_PROJECT || key.project_id;
  if (!project) throw new Error('GOOGLE_CLOUD_PROJECT is required');
  return {
    key,
    project,
    location: env.GOOGLE_CLOUD_LOCATION || 'global',
    host: env.HOST || '127.0.0.1',
    port: Number(env.PORT || 4010),
    defaultModel: env.VERTEX_EMBED_MODEL || 'gemini-embedding-001',
    maxBatch: Number(env.VERTEX_EMBED_MAX_BATCH || 32),
    maxBodyBytes: Number(env.MAX_BODY_BYTES || 2000000),
    proxyToken: env.PROXY_API_KEY || '',
    allowNonLoopback: env.ALLOW_NON_LOOPBACK === '1',
    // One log line per request (counts and timing only, never the text). LOG_REQUESTS=0 turns it off.
    logRequests: env.LOG_REQUESTS !== '0',
  };
}
