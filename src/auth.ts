// Who gets into the pages:
// - A browser signs in with a passkey (fingerprint, face or screen lock) and gets a session cookie.
//   The cookie holds a random value; the database keeps only its SHA-256. Sessions last 30 days.
// - The admin key (ADMIN_TOKEN secret) adds the first passkey, or one on a new device, on /setup.
//   It does not open the pages by itself.
// One owner only: no guests.

import { type AppEnv, hashHex, hmacHex, json, nowIso, randomHex, sameSecret } from './util.ts';
import { b64u, parseClientData, unb64u, verifyAssertion, verifyRegistration } from './webauthn.ts';

const COOKIE = 'cm_sid';
const SESSION_DAYS = 30;
const CHALLENGE_MS = 5 * 60_000;
const RP_NAME = 'Chat Mail';
// One fixed user handle: the app has one admin. Passkeys are found by the device, not by name.
const USER_ID = b64u(new TextEncoder().encode('chat-mail-owner'));

function cookieValue(req: Request): string | null {
  const m = (req.headers.get('cookie') ?? '').match(new RegExp(`(?:^|;\\s*)${COOKIE}=([a-f0-9]{64})`));
  return m ? m[1] : null;
}

/** The signed-in session (its passkey ID), or null. */
export async function getSession(req: Request, env: AppEnv): Promise<{ passkeyId: string | null } | null> {
  const v = cookieValue(req);
  if (!v) return null;
  const row = await env.DB.prepare('SELECT passkey_id FROM sessions WHERE id_hash = ? AND expires_at > ?')
    .bind(await hashHex(v), Date.now()).first<{ passkey_id: string | null }>();
  return row ? { passkeyId: row.passkey_id } : null;
}

async function newSession(env: AppEnv, passkeyId: string): Promise<string> {
  const v = randomHex(32);
  await env.DB.batch([
    env.DB.prepare('DELETE FROM sessions WHERE expires_at < ?').bind(Date.now()),
    env.DB.prepare('INSERT INTO sessions (id_hash, passkey_id, created_at, expires_at) VALUES (?, ?, ?, ?)')
      .bind(await hashHex(v), passkeyId, nowIso(), Date.now() + SESSION_DAYS * 86400_000),
  ]);
  return `${COOKIE}=${v}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${SESSION_DAYS * 86400}`;
}

const CLEAR = `${COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`;

/** Signs out this browser. */
export async function logout(req: Request, env: AppEnv): Promise<Response> {
  const v = cookieValue(req);
  if (v) await env.DB.prepare('DELETE FROM sessions WHERE id_hash = ?').bind(await hashHex(v)).run();
  return new Response(null, { status: 303, headers: { location: '/login', 'set-cookie': CLEAR } });
}

/** Signs out every browser, this one too. Connected apps stay: the settings page disconnects those. */
export async function logoutEverywhere(env: AppEnv): Promise<Response> {
  await env.DB.prepare('DELETE FROM sessions').run();
  return new Response(null, { status: 303, headers: { location: '/login', 'set-cookie': CLEAR } });
}

/** Removes one passkey (a lost device) and signs that device out. The last one stays. */
export async function removePasskey(db: D1Database, id: string): Promise<boolean> {
  const r = await db.prepare('DELETE FROM passkeys WHERE id = ? AND (SELECT COUNT(*) FROM passkeys) > 1 RETURNING id').bind(id).first();
  if (r) await db.prepare('DELETE FROM sessions WHERE passkey_id = ?').bind(id).run();
  return !!r;
}

export async function passkeyCount(db: D1Database): Promise<number> {
  return (await db.prepare('SELECT COUNT(*) AS n FROM passkeys').first<{ n: number }>())?.n ?? 0;
}

async function newChallenge(db: D1Database, purpose: 'register'): Promise<string> {
  const c = b64u(crypto.getRandomValues(new Uint8Array(32)));
  await db.batch([
    db.prepare('DELETE FROM auth_challenges WHERE expires_at < ?').bind(Date.now()),
    db.prepare('INSERT INTO auth_challenges (challenge, purpose, expires_at) VALUES (?, ?, ?)').bind(c, purpose, Date.now() + CHALLENGE_MS),
  ]);
  return c;
}

async function loginSecret(db: D1Database): Promise<string> {
  return (await db.prepare('SELECT login_secret FROM state WHERE id = 1').first<{ login_secret: string }>())!.login_secret;
}

/** Anyone can ask for a sign-in challenge, so it is signed and not stored: asking costs one row read. */
async function loginChallenge(db: D1Database): Promise<string> {
  const v = `${randomHex(16)}.${Date.now() + CHALLENGE_MS}`;
  return b64u(new TextEncoder().encode(`${v}.${await hmacHex(await loginSecret(db), v)}`));
}

/** When this challenge ends, or 0 if it is not ours or too old. */
async function loginChallengeEnd(db: D1Database, challenge: string): Promise<number> {
  const m = new TextDecoder().decode(unb64u(challenge)).match(/^([a-f0-9]{32}\.(\d{13}))\.([a-f0-9]{64})$/);
  if (!m || !(await sameSecret(m[3], await hmacHex(await loginSecret(db), m[1])))) return 0;
  return Number(m[2]) > Date.now() ? Number(m[2]) : 0;
}

/** Marks a sign-in challenge as used, after a good signature. False if it was used before. */
async function burnLogin(db: D1Database, challenge: string, end: number): Promise<boolean> {
  await db.prepare('DELETE FROM auth_challenges WHERE expires_at < ?').bind(Date.now()).run();
  return !!(await db.prepare("INSERT INTO auth_challenges (challenge, purpose, expires_at) VALUES (?, 'login', ?) ON CONFLICT (challenge) DO NOTHING RETURNING challenge")
    .bind(challenge, end).first());
}

/** Takes the challenge out of the database, once and only while fresh. */
async function useChallenge(db: D1Database, challenge: string, purpose: string): Promise<boolean> {
  const r = await db.prepare('DELETE FROM auth_challenges WHERE challenge = ? AND purpose = ? AND expires_at > ? RETURNING challenge')
    .bind(challenge, purpose, Date.now()).first<{ challenge: string }>();
  return !!r;
}

/**
 * /auth/* calls from the sign-in and add-passkey pages. The caller has already checked
 * that the request is a same-origin POST on the public address.
 */
export async function handleAuth(req: Request, env: AppEnv, path: string): Promise<Response> {
  const db = env.DB;
  const url = new URL(req.url);
  const rpId = url.hostname;
  const origin = url.origin;
  const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
  if (!body || typeof body !== 'object') return json({ error: 'Bad request.' }, 400);
  const s = (k: string) => (typeof body[k] === 'string' ? (body[k] as string) : '');

  if (path === '/auth/login/options') {
    return json({ challenge: await loginChallenge(db), rpId, timeout: 120000 });
  }

  if (path === '/auth/login/verify') {
    const fail = json({ error: 'That passkey did not work. Try again, or add a passkey with the admin key.' }, 401);
    try {
      const pk = await db.prepare('SELECT id, alg, public_key, sign_count FROM passkeys WHERE id = ?')
        .bind(s('id')).first<{ id: string; alg: number; public_key: string; sign_count: number }>();
      const challenge = parseClientData(s('clientDataJSON')).challenge;
      const end = pk ? await loginChallengeEnd(db, challenge) : 0;
      if (!pk || !end) return fail;
      const count = await verifyAssertion({
        passkey: pk, clientDataJSON: s('clientDataJSON'), authenticatorData: s('authenticatorData'),
        signature: s('signature'), challenge, origin, rpId,
      });
      if (!(await burnLogin(db, challenge, end))) return fail;
      await db.prepare('UPDATE passkeys SET sign_count = ?, last_used_at = ? WHERE id = ?').bind(count, nowIso(), pk.id).run();
      return new Response(JSON.stringify({ to: '/' }), { headers: { 'content-type': 'application/json', 'set-cookie': await newSession(env, pk.id) } });
    } catch {
      return fail;
    }
  }

  if (path === '/auth/register/options') {
    // Only the owner's own session, or the admin key.
    const signedIn = !!(await getSession(req, env));
    if (!signedIn && !(env.ADMIN_TOKEN && s('key') && (await sameSecret(s('key').trim(), env.ADMIN_TOKEN)))) {
      return json({ error: 'That admin key did not match.' }, 401);
    }
    const exclude = (await db.prepare('SELECT id FROM passkeys').all<{ id: string }>()).results.map((r) => r.id);
    return json({
      challenge: await newChallenge(db, 'register'),
      rp: { id: rpId, name: RP_NAME },
      user: { id: USER_ID, name: 'owner', displayName: 'Chat Mail owner' },
      exclude, timeout: 120000,
    });
  }

  if (path === '/auth/register/verify') {
    try {
      // The register challenge is only given out after the admin key or a signed-in session,
      // so holding a valid one proves the same.
      const challenge = parseClientData(s('clientDataJSON')).challenge;
      if (!(await useChallenge(db, challenge, 'register'))) return json({ error: 'This took too long. Try again.' }, 401);
      const pk = await verifyRegistration({ clientDataJSON: s('clientDataJSON'), attestationObject: s('attestationObject'), challenge, origin, rpId });
      const name = s('name').trim().slice(0, 60) || 'Passkey';
      const transports = Array.isArray(body.transports) ? JSON.stringify((body.transports as unknown[]).filter((t) => typeof t === 'string').slice(0, 8)) : null;
      await db.prepare('INSERT INTO passkeys (id, name, alg, public_key, sign_count, transports, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .bind(pk.id, name, pk.alg, JSON.stringify(pk.jwk), pk.signCount, transports, nowIso()).run();
      const headers: Record<string, string> = { 'content-type': 'application/json' };
      if (!(await getSession(req, env))) headers['set-cookie'] = await newSession(env, pk.id);
      return new Response(JSON.stringify({ to: '/' }), { headers });
    } catch (e) {
      return json({ error: `The passkey was not added: ${e instanceof Error ? e.message : 'unknown problem'}.` }, 400);
    }
  }

  return json({ error: 'Not found' }, 404);
}

/** Browser side of passkeys, for the sign-in and add-passkey pages. */
export const AUTH_SCRIPT = `
(() => {
  const b64u = (buf) => { let s = ''; for (const b of new Uint8Array(buf)) s += String.fromCharCode(b); return btoa(s).replace(/\\+/g, '-').replace(/\\//g, '_').replace(/=+$/, ''); };
  const unb64u = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4)), (c) => c.charCodeAt(0));
  const msg = document.getElementById('auth-msg');
  const say = (t) => { if (msg) msg.textContent = t; };
  const post = async (url, body) => {
    const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || 'Something went wrong. Try again.');
    return j;
  };
  // Only a page on this site: the browser resolves the value first, so tricks like /<tab>/evil.example fail.
  const next = () => { try { const u = new URL(new URLSearchParams(location.search).get('next') || '/', location.origin); return u.origin === location.origin ? u.href : '/'; } catch { return '/'; } };
  if (!window.PublicKeyCredential) say('This browser cannot use passkeys. Use Chrome or Safari on your phone or Mac.');

  const signIn = document.getElementById('passkey-signin');
  if (signIn) signIn.addEventListener('click', async () => {
    try {
      say('Waiting for your passkey.');
      const o = await post('/auth/login/options', {});
      const cred = await navigator.credentials.get({ publicKey: { challenge: unb64u(o.challenge), rpId: o.rpId, timeout: o.timeout, userVerification: 'required', allowCredentials: [] } });
      const r = cred.response;
      await post('/auth/login/verify', { id: cred.id, clientDataJSON: b64u(r.clientDataJSON), authenticatorData: b64u(r.authenticatorData), signature: b64u(r.signature) });
      location.href = next();
    } catch (e) { say(e.name === 'NotAllowedError' ? 'Sign-in was cancelled or took too long.' : e.message); }
  });

  const add = document.getElementById('passkey-add');
  if (add) add.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const f = new FormData(add);
    const name = String(f.get('name') || '');
    try {
      say('Waiting for your device.');
      const o = await post('/auth/register/options', { key: String(f.get('key') || ''), name });
      const cred = await navigator.credentials.create({ publicKey: {
        challenge: unb64u(o.challenge), rp: o.rp,
        user: { id: unb64u(o.user.id), name: o.user.name, displayName: o.user.displayName },
        pubKeyCredParams: [{ type: 'public-key', alg: -7 }, { type: 'public-key', alg: -257 }],
        authenticatorSelection: { residentKey: 'required', requireResidentKey: true, userVerification: 'required' },
        excludeCredentials: o.exclude.map((id) => ({ type: 'public-key', id: unb64u(id) })),
        attestation: 'none', timeout: o.timeout,
      } });
      const r = cred.response;
      const res = await post('/auth/register/verify', { name, clientDataJSON: b64u(r.clientDataJSON), attestationObject: b64u(r.attestationObject), transports: r.getTransports ? r.getTransports() : [] });
      location.href = res.to;
    } catch (e) {
      say(e.name === 'InvalidStateError' ? 'This device already has a passkey for this app.' : e.name === 'NotAllowedError' ? 'Adding the passkey was cancelled or took too long.' : e.message);
    }
  });
})();
`;
