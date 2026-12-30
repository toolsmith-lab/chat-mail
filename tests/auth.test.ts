// Sign-in with a fake device, and the small checks at the door.
import assert from 'node:assert/strict';
import { timingSafeEqual } from 'node:crypto';
import { test } from 'node:test';
import { handleAuth, removePasskey } from '../src/auth.ts';
import { type AppEnv, callerKey, cleanName, limitBody } from '../src/util.ts';
import { b64u } from '../src/webauthn.ts';
import { testDb } from './d1.ts';

// Workers has this, Node does not.
(crypto.subtle as any).timingSafeEqual ??= (a: ArrayBuffer, b: ArrayBuffer) => timingSafeEqual(new Uint8Array(a), new Uint8Array(b));

const ORIGIN = 'https://mail.example.com';
const enc = new TextEncoder();
const sha = async (b: Uint8Array) => new Uint8Array(await crypto.subtle.digest('SHA-256', b as BufferSource));

function der(raw: Uint8Array): Uint8Array {
  const int = (x: Uint8Array) => { let i = 0; while (i < 31 && x[i] === 0) i++; const v = [...x.slice(i)]; if (v[0] & 128) v.unshift(0); return [2, v.length, ...v]; };
  const b = [...int(raw.slice(0, 32)), ...int(raw.slice(32))];
  return new Uint8Array([48, b.length, ...b]);
}

async function setup() {
  const db = testDb(), env = { DB: db, ADMIN_TOKEN: 'test-admin-key' } as AppEnv;
  const keys = (await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify'])) as CryptoKeyPair;
  const { kty, crv, x, y } = (await crypto.subtle.exportKey('jwk', keys.publicKey)) as JsonWebKey;
  await db.prepare("INSERT INTO passkeys (id, name, alg, public_key, created_at) VALUES ('pk1', 'Phone', -7, ?, 'x'), ('pk2', 'Mac', -7, ?, 'x')").bind(...Array(2).fill(JSON.stringify({ kty, crv, x, y }))).run();
  const call = (path: string, body: object) => handleAuth(new Request(ORIGIN + path, { method: 'POST', body: JSON.stringify(body) }), env, path);
  let count = 0;
  const signIn = async (challenge: string) => {
    const client = enc.encode(JSON.stringify({ type: 'webauthn.get', challenge, origin: ORIGIN }));
    const data = new Uint8Array([...await sha(enc.encode('mail.example.com')), 5, 0, 0, 0, ++count]);
    const sig = new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, keys.privateKey, new Uint8Array([...data, ...await sha(client)])));
    return call('/auth/login/verify', { id: 'pk1', clientDataJSON: b64u(client), authenticatorData: b64u(data), signature: b64u(der(sig)) });
  };
  const ask = async () => ((await (await call('/auth/login/options', {})).json()) as { challenge: string }).challenge;
  const rows = async (t: string) => (await db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).first<{ n: number }>())!.n;
  return { db, env, call, signIn, ask, rows };
}

test('passkey sign-in: works once per challenge, and asking stores nothing', async () => {
  const s = await setup();
  for (let i = 0; i < 5; i++) await s.ask();
  assert.equal(await s.rows('auth_challenges'), 0);
  const c = await s.ask();
  const ok = await s.signIn(c);
  assert.equal(ok.status, 200);
  assert.match(ok.headers.get('set-cookie')!, /^cm_sid=[a-f0-9]{64}; Path=\/; HttpOnly; Secure; SameSite=Lax/);
  assert.equal((await s.signIn(c)).status, 401);
  assert.equal((await s.signIn(b64u(crypto.getRandomValues(new Uint8Array(32))))).status, 401);
  const parts = new TextDecoder().decode(Uint8Array.from(atob((await s.ask()).replace(/-/g, '+').replace(/_/g, '/')), (x) => x.charCodeAt(0))).split('.');
  parts[1] = String(Number(parts[1]) + 9e8);   // a later end, with the old signature
  assert.equal((await s.signIn(b64u(enc.encode(parts.join('.'))))).status, 401);
  assert.equal(await s.rows('sessions'), 1);
  s.env.ADMIN_TOKEN = undefined;   // the admin key has no part in signing in
  assert.equal((await s.signIn(await s.ask())).status, 200);
});

test('adding a passkey needs the admin key or a session', async () => {
  const s = await setup();
  assert.equal((await s.call('/auth/register/options', { key: 'wrong' })).status, 401);
  assert.equal((await s.call('/auth/register/options', {})).status, 401);
  assert.equal((await s.call('/auth/register/options', { key: 'test-admin-key' })).status, 200);
});

test('removing a passkey signs that device out; the last one stays', async () => {
  const s = await setup();
  await s.signIn(await s.ask());
  assert.equal(await removePasskey(s.db, 'pk1'), true);
  assert.equal(await s.rows('sessions'), 0);
  assert.equal(await removePasskey(s.db, 'pk2'), false);
  assert.equal(await s.rows('passkeys'), 1);
});

test('caller key, names, body size', async () => {
  const key = (ip: string) => callerKey(new Request(ORIGIN, { headers: { 'cf-connecting-ip': ip } }));
  assert.equal(key('203.0.113.7'), '203.0.113.7');
  assert.equal(key('2001:db8:1:2:3:4:5:6'), key('2001:db8:1:2::9'));
  assert.notEqual(key('2001:db8:1:2::9'), key('2001:db8:1:3::9'));
  assert.equal(key('2001:db8::1'), '2001:db8:0:0');
  assert.equal(cleanName(' My\u202e App\n\u200b2 '), 'My App 2');
  const post = (n: number) => new Request(ORIGIN, { method: 'POST', body: 'x'.repeat(n) });
  assert.equal(await limitBody(post(11), 10), null);
  assert.equal(await (await limitBody(post(10), 10))!.text(), 'x'.repeat(10));
});
