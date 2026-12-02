import { readFileSync } from 'node:fs';

// A WIF credential file holds no secret, but we send tokens to the addresses inside it, so check
// that they are https addresses on googleapis.com, and that the token comes from a file.
function checkExternalAccount(cred) {
  if (!cred.audience || !cred.subject_token_type) throw new Error('external_account file needs audience and subject_token_type');
  if (!cred.credential_source || typeof cred.credential_source.file !== 'string') {
    throw new Error('external_account: only file-based credential_source is supported');
  }
  for (const field of ['token_url', 'service_account_impersonation_url']) {
    if (cred[field] === undefined) continue;
    let url;
    try { url = new URL(cred[field]); } catch { throw new Error('external_account: ' + field + ' is not a valid URL'); }
    if (url.protocol !== 'https:' || !(url.hostname === 'googleapis.com' || url.hostname.endsWith('.googleapis.com'))) {
      throw new Error('external_account: ' + field + ' must be an https address on googleapis.com');
    }
  }
}

/** Reads settings from the environment. Never logs or returns the private key outside this object. */
export function loadConfig(env = process.env) {
  const keyPath = env.GOOGLE_APPLICATION_CREDENTIALS;
  if (!keyPath) throw new Error('GOOGLE_APPLICATION_CREDENTIALS must point to a service account key file or a WIF (external_account) credential file');
  let key;
  try {
    key = JSON.parse(readFileSync(keyPath, 'utf8'));
  } catch (e) {
    throw new Error('cannot read the service account key file: ' + e.code);
  }
  if (key.type === 'external_account') {
    checkExternalAccount(key);
  } else if (key.type !== 'service_account' || !key.private_key || !key.client_email) {
    throw new Error('the credential file is not a service account key or an external_account (WIF) file');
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
