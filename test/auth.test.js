import test from 'node:test';
import assert from 'node:assert/strict';
import { createVerify } from 'node:crypto';
import { makeAssertion, createTokenSource } from '../src/auth.js';
import { testKey, jsonResponse } from './helpers.js';

test('makeAssertion produces a verifiable RS256 JWT with the right claims', () => {
  const { key, publicKey } = testKey();
  const [header, claimsPart, signature] = makeAssertion(key, 1000).split('.');
  assert.deepEqual(JSON.parse(Buffer.from(header, 'base64url')), { alg: 'RS256', typ: 'JWT' });
  const claims = JSON.parse(Buffer.from(claimsPart, 'base64url'));
  assert.equal(claims.iss, key.client_email);
  assert.equal(claims.aud, key.token_uri);
  assert.equal(claims.iat, 1000);
  assert.equal(claims.exp, 4600);
  assert.match(claims.scope, /cloud-platform/);
  const verifier = createVerify('RSA-SHA256');
  verifier.update(header + '.' + claimsPart);
  assert.ok(verifier.verify(publicKey, Buffer.from(signature, 'base64url')));
});

test('token source caches, refreshes before expiry, and can be invalidated', async () => {
  const { key } = testKey();
  let now = 0;
  let fetches = 0;
  const fetchImpl = async () => {
    fetches += 1;
    return jsonResponse(200, { access_token: 't' + fetches, expires_in: 3600 });
  };
  const source = createTokenSource(key, fetchImpl, () => now);
  assert.equal(await source.get(), 't1');
  assert.equal(await source.get(), 't1');
  assert.equal(fetches, 1);
  now = 3600 * 1000 - 30000;
  assert.equal(await source.get(), 't2');
  source.invalidate();
  assert.equal(await source.get(), 't3');
});

test('concurrent callers share one token request', async () => {
  const { key } = testKey();
  let fetches = 0;
  const fetchImpl = async () => {
    fetches += 1;
    return jsonResponse(200, { access_token: 'x', expires_in: 3600 });
  };
  const source = createTokenSource(key, fetchImpl, () => 0);
  await Promise.all([source.get(), source.get(), source.get()]);
  assert.equal(fetches, 1);
});

test('token endpoint failures are reported', async () => {
  const { key } = testKey();
  const source = createTokenSource(key, async () => jsonResponse(400, {}), () => 0);
  await assert.rejects(source.get(), /HTTP 400/);
});
