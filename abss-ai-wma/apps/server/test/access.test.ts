import { test } from 'node:test';
import assert from 'node:assert/strict';
import { accessVerifier, issuerOf } from '../src/access.ts';

const TEAM = 'abss';
const ISS = 'https://abss.cloudflareaccess.com';
const AUD = 'aud-tag-123';

const enc = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');

async function keypair(kid: string) {
  const pair = await crypto.subtle.generateKey(
    { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify']);
  const jwk = { ...(await crypto.subtle.exportKey('jwk', pair.publicKey)), kid, alg: 'RS256' };
  return { pair, jwk, kid };
}

async function sign(key: { pair: CryptoKeyPair; kid: string }, claims: Record<string, unknown>, header: Record<string, unknown> = {}) {
  const input = `${enc({ alg: 'RS256', kid: key.kid, typ: 'JWT', ...header })}.${enc(claims)}`;
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key.pair.privateKey, new TextEncoder().encode(input));
  return `${input}.${Buffer.from(sig).toString('base64url')}`;
}

const NOW = 1_800_000_000_000;
const good = { iss: ISS, aud: [AUD], email: 'Somchai@ABSS.co.th', sub: 'u1', iat: NOW / 1000 - 10, nbf: NOW / 1000 - 10, exp: NOW / 1000 + 3600 };

function setup(keys: { jwk: JsonWebKey }[]) {
  const calls: string[] = [];
  const verify = accessVerifier({ teamDomain: TEAM, aud: AUD }, {
    now: () => NOW,
    fetch: async (url) => { calls.push(url); return { ok: true, status: 200, json: async () => ({ keys: keys.map((k) => k.jwk) }) }; },
  });
  return { verify, calls };
}

test('issuer from team name or full domain', () => {
  assert.equal(issuerOf('abss'), ISS);
  assert.equal(issuerOf('abss.cloudflareaccess.com'), ISS);
  assert.equal(issuerOf('https://abss.cloudflareaccess.com/'), ISS);
});

test('a valid Access token gives the lower-case email, and keys are fetched once', async () => {
  const k = await keypair('k1');
  const { verify, calls } = setup([k]);
  assert.deepEqual(await verify(await sign(k, good)), { email: 'somchai@abss.co.th', sub: 'u1' });
  await verify(await sign(k, { ...good, aud: AUD })); // aud as a plain string is fine too
  assert.deepEqual(calls, [`${ISS}/cdn-cgi/access/certs`]);
});

test('refuses missing, forged, foreign and stale tokens', async () => {
  const k = await keypair('k1');
  const attacker = await keypair('k1'); // same kid, different key
  const { verify } = setup([k]);
  const refuse = async (token: string | undefined, why: RegExp) =>
    assert.rejects(verify(token), (e: any) => e.statusCode === 401 && why.test(e.message));

  await refuse(undefined, /Access/);
  await refuse('not.a.jwt.at.all', /malformed/);
  await refuse(await sign(attacker, good), /signature/);
  await refuse(await sign(k, { ...good, aud: ['another-app'] }), /audience/);
  await refuse(await sign(k, { ...good, iss: 'https://evil.cloudflareaccess.com' }), /issuer/);
  await refuse(await sign(k, { ...good, exp: NOW / 1000 - 3600 }), /expired/);
  await refuse(await sign(k, { ...good, nbf: NOW / 1000 + 3600 }), /not valid yet/);
  await refuse(await sign(k, { ...good, email: undefined }), /no email/);
  await refuse(await sign(k, good, { alg: 'none' }), /algorithm/);
  await refuse(await sign(k, good, { kid: 'unknown' }), /unknown signing key/);
  // tampered payload with the original signature
  const [h, , s] = (await sign(k, good)).split('.');
  await refuse(`${h}.${enc({ ...good, email: 'boss@abss.co.th' })}.${s}`, /signature/);
});
