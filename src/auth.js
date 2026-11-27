import { createSign } from 'node:crypto';

const DEFAULT_TOKEN_URI = 'https://oauth2.googleapis.com/token';
const SCOPE = 'https://www.googleapis.com/auth/cloud-platform';
const b64u = (value) => Buffer.from(value).toString('base64url');

/** Builds the signed JWT that Google exchanges for an access token (service account flow). */
export function makeAssertion(key, nowSeconds = Math.floor(Date.now() / 1000)) {
  const header = b64u(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const claims = b64u(JSON.stringify({
    iss: key.client_email,
    scope: SCOPE,
    aud: key.token_uri || DEFAULT_TOKEN_URI,
    iat: nowSeconds,
    exp: nowSeconds + 3600,
  }));
  const signer = createSign('RSA-SHA256');
  signer.update(header + '.' + claims);
  const signature = signer.sign(key.private_key).toString('base64url');
  return header + '.' + claims + '.' + signature;
}

/** Caches the access token and refreshes it a minute before it expires. */
export function createTokenSource(key, fetchImpl = fetch, clock = () => Date.now()) {
  let cached = null;
  let inflight = null;

  async function fetchToken() {
    const response = await fetchImpl(key.token_uri || DEFAULT_TOKEN_URI, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
        assertion: makeAssertion(key, Math.floor(clock() / 1000)),
      }),
    });
    if (!response.ok) throw new Error('token endpoint returned HTTP ' + response.status);
    const json = await response.json();
    if (!json.access_token) throw new Error('token endpoint returned no access token');
    cached = { token: json.access_token, expiresAt: clock() + (json.expires_in || 3600) * 1000 };
    return cached.token;
  }

  return {
    async get() {
      if (cached && cached.expiresAt - clock() > 60000) return cached.token;
      if (!inflight) inflight = fetchToken().finally(() => { inflight = null; });
      return inflight;
    },
    invalidate() { cached = null; },
  };
}
