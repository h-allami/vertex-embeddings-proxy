// auth.js: proves to Google that we are the service account.
//
// How it works (the "service account JWT flow"):
//   1. We build a small signed document (a JWT) that says "I am this service account and
//      I want cloud-platform access for the next hour". We sign it with the private key
//      from the key file; only the key's owner can produce a valid signature.
//   2. We send that document to Google's token address.
//   3. Google checks the signature and replies with an access token that lasts about an
//      hour. We attach that token to every Vertex request.
// The private key itself never leaves this machine.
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
  // cached   = the current token and when it stops being valid.
  // inflight = a token request that is running right now, if any (see get() below).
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
      // Reuse the saved token unless it expires within a minute (60000 ms): refreshing a
      // little early avoids sending a token that dies mid-request.
      if (cached && cached.expiresAt - clock() > 60000) return cached.token;
      // If several requests need a token at the same moment, only the first one actually
      // contacts Google. The others get the same pending request (a "promise") and share
      // its result. Without this, ten parallel requests would make ten login calls.
      if (!inflight) inflight = fetchToken().finally(() => { inflight = null; });
      return inflight;
    },
    invalidate() { cached = null; },
  };
}
