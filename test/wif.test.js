import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createExternalAccountTokenSource, createCredentialSource } from '../src/auth.js';
import { loadConfig } from '../src/config.js';
import { jsonResponse } from './helpers.js';

const IMPERSONATION = 'https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/svc@proj.iam.gserviceaccount.com:generateAccessToken';
const cred = (over = {}) => ({
  type: 'external_account',
  audience: '//iam.googleapis.com/projects/1/locations/global/workloadIdentityPools/pool/providers/prov',
  subject_token_type: 'urn:ietf:params:oauth:token-type:jwt',
  token_url: 'https://sts.googleapis.com/v1/token',
  credential_source: { file: '/tmp/subject.txt' },
  service_account_impersonation_url: IMPERSONATION,
  ...over,
});

test('WIF: exchanges the subject token at STS, then impersonates the service account', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    if (url.startsWith('https://sts.')) return jsonResponse(200, { access_token: 'federated', expires_in: 3600 });
    return jsonResponse(200, { accessToken: 'final', expireTime: new Date(3600 * 1000).toISOString() });
  };
  const source = createExternalAccountTokenSource(cred(), fetchImpl, () => 0, () => '  subject-jwt\n');
  assert.equal(await source.get(), 'final');
  assert.equal(calls.length, 2);
  const form = new URLSearchParams(calls[0].init.body);
  assert.equal(form.get('grant_type'), 'urn:ietf:params:oauth:grant-type:token-exchange');
  assert.equal(form.get('subject_token'), 'subject-jwt');
  assert.equal(form.get('subject_token_type'), 'urn:ietf:params:oauth:token-type:jwt');
  assert.equal(form.get('requested_token_type'), 'urn:ietf:params:oauth:token-type:access_token');
  assert.match(form.get('audience'), /workloadIdentityPools/);
  assert.match(form.get('scope'), /cloud-platform/);
  assert.equal(calls[1].url, IMPERSONATION);
  assert.equal(calls[1].init.headers.authorization, 'Bearer federated');
  assert.deepEqual(JSON.parse(calls[1].init.body), { scope: ['https://www.googleapis.com/auth/cloud-platform'] });
});

test('WIF: without an impersonation URL the STS token is used directly', async () => {
  let calls = 0;
  const fetchImpl = async () => { calls += 1; return jsonResponse(200, { access_token: 'federated', expires_in: 3600 }); };
  const source = createExternalAccountTokenSource(
    cred({ service_account_impersonation_url: undefined }), fetchImpl, () => 0, () => 'jwt');
  assert.equal(await source.get(), 'federated');
  assert.equal(calls, 1);
});

test('WIF: caches, refreshes before expiry, and re-reads the token file each time', async () => {
  let now = 0;
  let n = 0;
  let file = 'jwt-1';
  const seen = [];
  const fetchImpl = async (url, init) => {
    if (url.startsWith('https://sts.')) {
      seen.push(new URLSearchParams(init.body).get('subject_token'));
      return jsonResponse(200, { access_token: 'f', expires_in: 3600 });
    }
    n += 1;
    return jsonResponse(200, { accessToken: 'a' + n, expireTime: new Date(now + 3600 * 1000).toISOString() });
  };
  const source = createExternalAccountTokenSource(cred(), fetchImpl, () => now, () => file);
  assert.equal(await source.get(), 'a1');
  assert.equal(await source.get(), 'a1');
  now = 3600 * 1000 - 30000;
  file = 'jwt-2';
  assert.equal(await source.get(), 'a2');
  assert.deepEqual(seen, ['jwt-1', 'jwt-2']);
  source.invalidate();
  assert.equal(await source.get(), 'a3');
});

test('WIF: concurrent callers share one exchange', async () => {
  let fetches = 0;
  const fetchImpl = async (url) => {
    fetches += 1;
    return url.startsWith('https://sts.')
      ? jsonResponse(200, { access_token: 'f', expires_in: 3600 })
      : jsonResponse(200, { accessToken: 'a', expireTime: new Date(3600 * 1000).toISOString() });
  };
  const source = createExternalAccountTokenSource(cred(), fetchImpl, () => 0, () => 'jwt');
  await Promise.all([source.get(), source.get(), source.get()]);
  assert.equal(fetches, 2);
});

test('WIF: an STS refusal reports the status and error code, never a token', async () => {
  const fetchImpl = async () => jsonResponse(400, { error: 'invalid_grant', error_description: 'secret-subject-jwt expired' });
  const source = createExternalAccountTokenSource(cred(), fetchImpl, () => 0, () => 'secret-subject-jwt');
  await assert.rejects(source.get(), (e) => {
    assert.match(e.message, /STS token exchange returned HTTP 400 \(invalid_grant\)/);
    assert.ok(!e.message.includes('secret-subject-jwt'));
    return true;
  });
});

test('WIF: impersonation failures are reported', async () => {
  const fetchImpl = async (url) => (url.startsWith('https://sts.')
    ? jsonResponse(200, { access_token: 'f', expires_in: 3600 })
    : jsonResponse(403, { error: { status: 'PERMISSION_DENIED' } }));
  const source = createExternalAccountTokenSource(cred(), fetchImpl, () => 0, () => 'jwt');
  await assert.rejects(source.get(), /service account impersonation returned HTTP 403 \(PERMISSION_DENIED\)/);
});

test('WIF: a missing, empty or malformed subject token file is reported', async () => {
  const never = async () => { throw new Error('must not call Google'); };
  const missing = () => { const e = new Error('x'); e.code = 'ENOENT'; throw e; };
  await assert.rejects(createExternalAccountTokenSource(cred(), never, () => 0, missing).get(), /cannot read the subject token file: ENOENT/);
  await assert.rejects(createExternalAccountTokenSource(cred(), never, () => 0, () => '  \n').get(), /subject token file is empty/);
  const jsonCred = cred({ credential_source: { file: '/x', format: { type: 'json', subject_token_field_name: 'id_token' } } });
  await assert.rejects(createExternalAccountTokenSource(jsonCred, never, () => 0, () => 'not json').get(), /not valid JSON/);
});

test('WIF: a JSON token file can supply the subject token from a named field', async () => {
  let sent;
  const fetchImpl = async (url, init) => { sent = new URLSearchParams(init.body).get('subject_token'); return jsonResponse(200, { access_token: 'f', expires_in: 3600 }); };
  const jsonCred = cred({ service_account_impersonation_url: undefined, credential_source: { file: '/x', format: { type: 'json', subject_token_field_name: 'id_token' } } });
  await createExternalAccountTokenSource(jsonCred, fetchImpl, () => 0, () => JSON.stringify({ id_token: 'from-json' })).get();
  assert.equal(sent, 'from-json');
});

test('createCredentialSource picks the source by credential type', async () => {
  let url;
  const fetchImpl = async (u) => { url = u; return jsonResponse(200, { access_token: 'x', expires_in: 3600 }); };
  await createCredentialSource(cred({ service_account_impersonation_url: undefined }), fetchImpl, () => 0, () => 'jwt').get();
  assert.equal(url, 'https://sts.googleapis.com/v1/token');
});

function configWith(credential) {
  const dir = mkdtempSync(join(tmpdir(), 'wif-'));
  const path = join(dir, 'cred.json');
  writeFileSync(path, JSON.stringify(credential));
  return () => loadConfig({ GOOGLE_APPLICATION_CREDENTIALS: path, GOOGLE_CLOUD_PROJECT: 'proj' });
}

test('config accepts a valid external_account file', () => {
  assert.equal(configWith(cred())().key.type, 'external_account');
});

test('config rejects external_account files that could send tokens elsewhere or use unsupported sources', () => {
  assert.throws(configWith(cred({ token_url: 'https://evil.example/token' })), /googleapis\.com/);
  assert.throws(configWith(cred({ token_url: 'http://sts.googleapis.com/v1/token' })), /https/);
  assert.throws(configWith(cred({ service_account_impersonation_url: 'https://googleapis.com.evil.example/x' })), /googleapis\.com/);
  assert.throws(configWith(cred({ credential_source: { url: 'http://169.254.169.254/token' } })), /file-based/);
  assert.throws(configWith(cred({ audience: undefined })), /audience/);
});

test('config still rejects other credential types', () => {
  assert.throws(configWith({ type: 'authorized_user' }), /not a service account key or an external_account/);
});
