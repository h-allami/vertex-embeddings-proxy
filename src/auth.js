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
//
// A second way to log in is also supported: "workload identity federation" (WIF), where the
// credential file has type "external_account". There is no private key at all. See
// createExternalAccountTokenSource below for how that works.
import { createSign } from 'node:crypto';
import { readFileSync } from 'node:fs';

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

// ---------------------------------------------------------------------------------------
// Workload identity federation (credential file with type "external_account").
//
// How it works:
//   1. Some other identity provider (for example Microsoft Entra ID) has already issued a token that
//      says who we are. Something else keeps that token in a file; we only read the file.
//   2. We send that token to Google's Security Token Service (STS). Google checks it against
//      the workload identity pool that the owner set up and replies with a short-lived
//      "federated" token.
//   3. If the credential file names a service account (service_account_impersonation_url),
//      we use the federated token to ask Google for an access token that acts as that service
//      account. Otherwise the federated token is the access token.
//   4. The access token is attached to every Vertex request, like in the key-file flow.
// Nothing long-lived is stored by us. The subject token file is read again on every refresh,
// so whatever refreshes that file keeps us working. If the file's token has expired, STS
// refuses it and the error says so.
// ---------------------------------------------------------------------------------------
const DEFAULT_STS_URL = 'https://sts.googleapis.com/v1/token';

// Reads the identity token from the file named in credential_source. Only file sources are
// supported (not URL or executable sources). format.type "json" picks one field out of a JSON file.
function readSubjectToken(source, readFile) {
  let raw;
  try {
    raw = readFile(source.file);
  } catch (e) {
    throw new Error('cannot read the subject token file: ' + (e.code || 'error'));
  }
  let token = String(raw).trim();
  if (source.format && source.format.type === 'json') {
    try {
      token = String(JSON.parse(token)[source.format.subject_token_field_name] || '').trim();
    } catch {
      throw new Error('subject token file is not valid JSON');
    }
  }
  if (!token) throw new Error('subject token file is empty');
  return token;
}

// Builds an error message from a failed Google response. Only the short error code is kept
// (for example "invalid_grant"); never the request or any token.
async function failure(what, response) {
  let code = '';
  try {
    const body = await response.json();
    const raw = typeof body.error === 'string' ? body.error : body.error && body.error.status;
    if (typeof raw === 'string' && /^[A-Za-z_]{1,40}$/.test(raw)) code = ' (' + raw + ')';
  } catch { /* the body was not JSON: report the status only */ }
  return what + ' returned HTTP ' + response.status + code;
}

/** Token source for credential files of type "external_account". Same shape as createTokenSource. */
export function createExternalAccountTokenSource(cred, fetchImpl = fetch, clock = () => Date.now(), readFile = (p) => readFileSync(p, 'utf8')) {
  let cached = null;
  let inflight = null;

  async function fetchToken() {
    const subject = readSubjectToken(cred.credential_source, readFile);
    const sts = await fetchImpl(cred.token_url || DEFAULT_STS_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'urn:ietf:params:oauth:grant-type:token-exchange',
        audience: cred.audience,
        scope: SCOPE,
        requested_token_type: 'urn:ietf:params:oauth:token-type:access_token',
        subject_token: subject,
        subject_token_type: cred.subject_token_type,
      }),
    });
    if (!sts.ok) throw new Error(await failure('STS token exchange', sts));
    const federated = await sts.json();
    if (!federated.access_token) throw new Error('STS returned no access token');

    if (!cred.service_account_impersonation_url) {
      cached = { token: federated.access_token, expiresAt: clock() + (federated.expires_in || 3600) * 1000 };
      return cached.token;
    }
    const impersonated = await fetchImpl(cred.service_account_impersonation_url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + federated.access_token },
      body: JSON.stringify({ scope: [SCOPE] }),
    });
    if (!impersonated.ok) throw new Error(await failure('service account impersonation', impersonated));
    const json = await impersonated.json();
    if (!json.accessToken) throw new Error('impersonation returned no access token');
    const expiresAt = Date.parse(json.expireTime);
    cached = { token: json.accessToken, expiresAt: Number.isFinite(expiresAt) ? expiresAt : clock() + 3600 * 1000 };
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

/** Picks the right token source for the credential file: key file (service_account) or WIF (external_account). */
export function createCredentialSource(cred, ...rest) {
  return cred.type === 'external_account'
    ? createExternalAccountTokenSource(cred, ...rest)
    : createTokenSource(cred, ...rest);
}
