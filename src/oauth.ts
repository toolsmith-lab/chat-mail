// OAuth 2.1 sign-in for MCP apps (Claude, Muse, ChatGPT and others).
//
// 1. The app calls /mcp, gets 401 with the address of the protected resource metadata.
// 2. It reads /.well-known/oauth-protected-resource[/mcp] and /.well-known/oauth-authorization-server.
// 3. It registers itself on /oauth/register. That works only for 30 minutes after the owner opened
//    the window on the settings page.
// 4. The owner's browser opens /oauth/authorize. It needs the passkey session. The owner sees the
//    address the answer goes to, chooses what the app may do, and clicks Allow.
// 5. The app trades the code on /oauth/token for an access token (1 hour) and a refresh token (30 days).
// Every code is bound to PKCE (S256) and to one registered address.

import { type AppEnv, cleanName, hashHex, html, json, nowIso, randomHex, sameSecret } from './util.ts';
import { createConnection, GrantError, readGrant } from './connections.ts';
import { consentPage, leavePage, messagePage } from './page.ts';

const CODE_MS = 5 * 60_000;
const ACCESS_S = 3600;
const REFRESH_MS = 30 * 86400_000;
const SCOPE = 'mail';
const MAX_CLIENTS = 50;
export const WINDOW_MIN = 30;
const REUSE_GRACE_MS = 60_000;
const NEW_CLIENT_MS = 60 * 60_000;   // an app that was never allowed can ask only this long after it registered
const AUTH_METHODS = ['none', 'client_secret_post', 'client_secret_basic'];

export const resourceUrl = (env: AppEnv) => `${env.PUBLIC_URL}/mcp`;

/** An https address, or a program on the owner's own computer. */
function redirectOk(u: unknown): u is string {
  if (typeof u !== 'string' || u.length > 500) return false;
  try {
    const x = new URL(u);
    if (x.username || x.password || x.hash) return false;
    return x.protocol === 'https:' || (x.protocol === 'http:' && isLoopback(x));
  } catch {
    return false;
  }
}

const isLoopback = (x: URL) => x.hostname === 'localhost' || x.hostname === '127.0.0.1' || x.hostname === '[::1]';

/** The registered address, or a loopback one that differs only in port (RFC 8252 7.3). */
function redirectMatches(registered: string[], u: string): boolean {
  if (!redirectOk(u)) return false;
  if (registered.includes(u)) return true;
  const x = new URL(u);
  if (!isLoopback(x)) return false;
  return registered.some((r) => {
    const y = new URL(r);
    return y.protocol === x.protocol && y.hostname === x.hostname && y.pathname === x.pathname && y.search === x.search;
  });
}

function oauthError(error: string, description: string, status = 400): Response {
  return json({ error, error_description: description }, status);
}

/** The app sends the MCP address as `resource` (RFC 8707). Only this server's own address is taken. */
function resourceOk(env: AppEnv, r: string | null): boolean {
  return !r || r === resourceUrl(env) || r.replace(/\/$/, '') === env.PUBLIC_URL;
}

export function protectedResourceMetadata(env: AppEnv): Response {
  return json({
    resource: resourceUrl(env),
    authorization_servers: [env.PUBLIC_URL],
    scopes_supported: [SCOPE, 'offline_access'],
    bearer_methods_supported: ['header'],
    resource_name: 'Chat Mail',
  });
}

export function authServerMetadata(env: AppEnv): Response {
  const base = env.PUBLIC_URL;
  return json({
    issuer: base,
    authorization_endpoint: `${base}/oauth/authorize`,
    token_endpoint: `${base}/oauth/token`,
    registration_endpoint: `${base}/oauth/register`,
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: AUTH_METHODS,
    authorization_response_iss_parameter_supported: true,
    scopes_supported: [SCOPE, 'offline_access'],
  });
}

/** 401 for /mcp: tells the app where to start the sign-in. */
export function mcpUnauthorized(env: AppEnv): Response {
  const res = json({ error: 'invalid_token', error_description: 'Sign in first.' }, 401);
  res.headers.set('www-authenticate', `Bearer resource_metadata="${env.PUBLIC_URL}/.well-known/oauth-protected-resource/mcp", scope="${SCOPE}"`);
  return res;
}

/** The owner's click. If the list of apps is full, it also clears those that asked and were never allowed. */
export async function openWindow(env: AppEnv): Promise<void> {
  await env.DB.prepare('DELETE FROM oauth_clients WHERE last_token_at IS NULL AND (SELECT COUNT(*) FROM oauth_clients) >= ?').bind(MAX_CLIENTS).run();
  await env.DB.prepare('INSERT INTO oauth_window (id, open_until) VALUES (1, ?) ON CONFLICT (id) DO UPDATE SET open_until = excluded.open_until')
    .bind(Date.now() + WINDOW_MIN * 60_000).run();
}

/** POST /oauth/register (RFC 7591), only while the owner's window is open. */
export async function register(req: Request, env: AppEnv): Promise<Response> {
  const db = env.DB;
  const w = await db.prepare('SELECT open_until FROM oauth_window WHERE id = 1').first<{ open_until: number }>();
  if (!w || w.open_until < Date.now()) {
    return oauthError('access_denied', `The owner must first open ${env.PUBLIC_URL}/settings and click "Connect an app", then try again within ${WINDOW_MIN} minutes.`, 403);
  }
  const b = (await req.json().catch(() => null)) as Record<string, unknown> | null;
  if (!b || typeof b !== 'object' || Array.isArray(b)) return oauthError('invalid_client_metadata', 'Send JSON.');
  const uris = b.redirect_uris;
  if (!Array.isArray(uris) || uris.length < 1 || uris.length > 10 || !uris.every(redirectOk)) {
    return oauthError('invalid_redirect_uri', 'Give 1 to 10 redirect addresses: https, or http on localhost.');
  }
  const method = b.token_endpoint_auth_method ?? 'none';
  if (typeof method !== 'string' || !AUTH_METHODS.includes(method)) return oauthError('invalid_client_metadata', `token_endpoint_auth_method must be one of: ${AUTH_METHODS.join(', ')}.`);
  const name = typeof b.client_name === 'string' ? cleanName(b.client_name) : '';
  await db.prepare('DELETE FROM oauth_clients WHERE created_at < ? AND last_token_at IS NULL').bind(new Date(Date.now() - 86400_000).toISOString()).run();
  // Full: drop the oldest clients that hold no token, but none that may still be on its way to the Allow page.
  await db.prepare(`DELETE FROM oauth_clients WHERE client_id IN (SELECT client_id FROM oauth_clients
    WHERE client_id NOT IN (SELECT client_id FROM oauth_tokens) AND created_at <= ? ORDER BY last_token_at IS NOT NULL, last_token_at, created_at
    LIMIT MAX(0, (SELECT COUNT(*) FROM oauth_clients) - ?))`).bind(new Date(Date.now() - NEW_CLIENT_MS).toISOString(), MAX_CLIENTS - 1).run();
  const n = (await db.prepare('SELECT COUNT(*) AS n FROM oauth_clients').first<{ n: number }>())?.n ?? 0;
  if (n >= MAX_CLIENTS) return oauthError('invalid_client_metadata', 'Too many apps asked to connect. The owner must click "Connect an app" in Settings again.');
  const clientId = randomHex(16);
  const secret = method === 'none' ? '' : randomHex(32);
  await db.prepare('INSERT INTO oauth_clients (client_id, client_name, redirect_uris, auth_method, secret_hash, created_at) VALUES (?, ?, ?, ?, ?, ?)')
    .bind(clientId, name, JSON.stringify(uris), method, secret ? await hashHex(secret) : null, nowIso()).run();
  return json({
    client_id: clientId,
    client_id_issued_at: Math.floor(Date.now() / 1000),
    ...(secret ? { client_secret: secret, client_secret_expires_at: 0 } : {}),
    client_name: name,
    redirect_uris: uris,
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
    token_endpoint_auth_method: method,
  }, 201);
}

interface AuthParams { client_id: string; redirect_uri: string; code_challenge: string; state: string }

/** Checks an authorize request (GET query or POST form). An error before the redirect address is
 *  known shows a page; after that, errors go back to the app (RFC 6749 4.1.2.1). */
async function readAuthorize(env: AppEnv, p: URLSearchParams): Promise<{ ok: AuthParams; clientName: string } | { page: string } | { redirect: string }> {
  const clientId = p.get('client_id') ?? '', redirectUri = p.get('redirect_uri') ?? '';
  const client = /^[a-f0-9]{32}$/.test(clientId)
    ? await env.DB.prepare('SELECT client_name, redirect_uris FROM oauth_clients WHERE client_id = ? AND (last_token_at IS NOT NULL OR created_at > ?)')
      .bind(clientId, new Date(Date.now() - NEW_CLIENT_MS).toISOString()).first<{ client_name: string; redirect_uris: string }>()
    : null;
  if (!client) return { page: 'This app is not registered. Start the connection again in the app.' };
  if (!redirectMatches(JSON.parse(client.redirect_uris) as string[], redirectUri)) return { page: 'The return address does not match this app. Start the connection again in the app.' };
  const state = p.get('state') ?? '';
  const back = (error: string, d: string) => ({ redirect: answer(env, redirectUri, { error, error_description: d, state }) });
  if (state.length > 2000) return { page: 'The request is not valid. Start the connection again in the app.' };
  if (p.get('response_type') !== 'code') return back('unsupported_response_type', 'Use response_type=code.');
  const challenge = p.get('code_challenge') ?? '';
  if (p.get('code_challenge_method') !== 'S256' || !/^[A-Za-z0-9_-]{43}$/.test(challenge)) return back('invalid_request', 'PKCE with S256 is required.');
  if (!resourceOk(env, p.get('resource'))) return back('invalid_target', 'Unknown resource.');
  return { ok: { client_id: clientId, redirect_uri: redirectUri, code_challenge: challenge, state }, clientName: client.client_name };
}

function answer(env: AppEnv, redirectUri: string, params: Record<string, string>): string {
  const u = new URL(redirectUri);
  for (const [k, v] of Object.entries(params)) if (v) u.searchParams.set(k, v);
  u.searchParams.set('iss', env.PUBLIC_URL);
  return u.href;
}

const goTo = (location: string) => new Response(null, { status: 303, headers: { location, 'cache-control': 'no-store' } });

/** GET and POST /oauth/authorize. The caller has already checked the passkey session (and same origin for POST). */
export async function authorize(req: Request, env: AppEnv, nonce: string): Promise<Response> {
  const isPost = req.method === 'POST';
  const p = isPost ? new URLSearchParams(await req.text()) : new URL(req.url).searchParams;
  const r = await readAuthorize(env, p);
  if ('page' in r) return html(messagePage(nonce, 'Not connected', r.page), nonce, 400);
  // After a form, a redirect would be checked against form-action at every hop, and apps hop to addresses
  // that nobody can know here. So the form gets a page of ours, and that page goes to the app.
  const leave = (to: string) => (isPost ? html(leavePage(nonce, to), nonce) : goTo(to));
  if ('redirect' in r) return leave(r.redirect);
  const a = r.ok;
  // The app wrote the address of this page, so nothing in it may fill in the form. Only the owner's own
  // choices come back, when the form had an error.
  const show = async (error: string) => {
    const back = new URL(a.redirect_uri);
    const fields: Record<string, string> = { response_type: 'code', ...a, code_challenge_method: 'S256' };
    const roles = (await env.DB.prepare("SELECT role FROM roles WHERE status = 'active' ORDER BY role").all<{ role: string }>()).results.map((x) => x.role);
    return html(consentPage(nonce, r.clientName, back.host, fields, roles, isPost ? p : new URLSearchParams(), error), nonce, error ? 400 : 200);
  };
  if (!isPost) return show('');
  if (p.get('decision') !== 'allow') return leave(answer(env, a.redirect_uri, { error: 'access_denied', state: a.state }));

  let connection: number;
  try {
    connection = await createConnection(env, readGrant(p, p.get('name') || r.clientName), 'oauth', null);
  } catch (e) {
    if (e instanceof GrantError) {
      if (e.askPast) p.set('ask_past', '1');
      return show(e.message);
    }
    throw e;
  }
  const code = randomHex(32);
  await env.DB.batch([
    // The owner's app has its client now: close the window, and forget others that registered in it.
    env.DB.prepare('DELETE FROM oauth_window'),
    env.DB.prepare('DELETE FROM oauth_clients WHERE client_id <> ? AND last_token_at IS NULL').bind(a.client_id),
    env.DB.prepare('DELETE FROM oauth_codes WHERE expires_at < ?').bind(Date.now()),
    env.DB.prepare('INSERT INTO oauth_codes (code_hash, client_id, connection_id, redirect_uri, code_challenge, expires_at) VALUES (?, ?, ?, ?, ?, ?)')
      .bind(await hashHex(code), a.client_id, connection, a.redirect_uri, a.code_challenge, Date.now() + CODE_MS),
  ]);
  return leave(answer(env, a.redirect_uri, { code, state: a.state }));
}

async function s256(verifier: string): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)));
  return btoa(String.fromCharCode(...d)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function issueTokens(env: AppEnv, clientId: string, connection: number): Promise<Response> {
  const access = randomHex(32), refresh = randomHex(32), now = nowIso(), t = Date.now();
  // A connection that was disconnected a moment ago gets nothing.
  const add = "INSERT INTO oauth_tokens (token_hash, kind, client_id, connection_id, created_at, expires_at) SELECT ?, ?, ?, id, ?, ? FROM connections WHERE id = ? AND revoked_at IS NULL";
  await env.DB.batch([
    env.DB.prepare('DELETE FROM oauth_tokens WHERE expires_at < ?').bind(t),
    env.DB.prepare('UPDATE oauth_clients SET last_token_at = ? WHERE client_id = ?').bind(now, clientId),
    env.DB.prepare(add).bind(await hashHex(access), 'access', clientId, now, t + ACCESS_S * 1000, connection),
    env.DB.prepare(add).bind(await hashHex(refresh), 'refresh', clientId, now, t + REFRESH_MS, connection),
  ]);
  return json({ access_token: access, token_type: 'Bearer', expires_in: ACCESS_S, refresh_token: refresh, scope: SCOPE });
}

/** The calling app: its ID, and its secret if it registered with one. */
async function checkClient(req: Request, env: AppEnv, p: URLSearchParams): Promise<string | null> {
  let id = p.get('client_id') ?? '', secret = p.get('client_secret') ?? '';
  const basic = (req.headers.get('authorization') ?? '').match(/^Basic ([A-Za-z0-9+/=]+)$/i);
  if (basic) {
    try {
      const [u, ...rest] = atob(basic[1]).split(':');
      id = decodeURIComponent(u);
      secret = decodeURIComponent(rest.join(':'));
    } catch {
      return null;
    }
  }
  if (!/^[a-f0-9]{32}$/.test(id)) return null;
  const c = await env.DB.prepare('SELECT secret_hash FROM oauth_clients WHERE client_id = ?').bind(id).first<{ secret_hash: string | null }>();
  if (!c) return null;
  return !c.secret_hash || (await sameSecret(await hashHex(secret), c.secret_hash)) ? id : null;
}

/** POST /oauth/token: code for tokens, or a refresh token for new tokens (the old one stops). */
export async function token(req: Request, env: AppEnv): Promise<Response> {
  const p = new URLSearchParams(await req.text());
  const clientId = await checkClient(req, env, p);
  if (!clientId) return oauthError('invalid_client', 'Unknown client.', 401);
  if (!resourceOk(env, p.get('resource'))) return oauthError('invalid_target', 'Unknown resource.');
  const grant = p.get('grant_type');

  if (grant === 'authorization_code') {
    const code = p.get('code') ?? '', verifier = p.get('code_verifier') ?? '';
    const bad = () => oauthError('invalid_grant', 'The code is not valid.');
    if (!/^[a-f0-9]{64}$/.test(code) || !/^[A-Za-z0-9._~-]{43,128}$/.test(verifier)) return bad();
    // Taken out once: a second try with the same code finds nothing.
    const row = await env.DB.prepare('DELETE FROM oauth_codes WHERE code_hash = ? RETURNING client_id, connection_id, redirect_uri, code_challenge, expires_at')
      .bind(await hashHex(code)).first<{ client_id: string; connection_id: number; redirect_uri: string; code_challenge: string; expires_at: number }>();
    if (!row || row.expires_at < Date.now() || row.client_id !== clientId || row.redirect_uri !== (p.get('redirect_uri') ?? '')
      || (await s256(verifier)) !== row.code_challenge) return bad();
    return issueTokens(env, clientId, row.connection_id);
  }

  if (grant === 'refresh_token') {
    const rt = p.get('refresh_token') ?? '';
    const bad = () => oauthError('invalid_grant', 'The refresh token is not valid.');
    if (!/^[a-f0-9]{64}$/.test(rt)) return bad();
    const h = await hashHex(rt);
    const row = await env.DB.prepare(`UPDATE oauth_tokens SET used_at = ? WHERE token_hash = ? AND kind = 'refresh' AND client_id = ?
      AND used_at IS NULL AND expires_at > ? RETURNING connection_id`).bind(Date.now(), h, clientId, Date.now()).first<{ connection_id: number }>();
    if (row) return issueTokens(env, clientId, row.connection_id);
    // A refresh token used a second time was copied: stop every token of that connection (OAuth 2.1, 4.3.1).
    // Within 60 seconds it is most likely the app's own retry: refuse, but do not stop the connection.
    const reused = await env.DB.prepare('SELECT connection_id FROM oauth_tokens WHERE token_hash = ? AND client_id = ? AND used_at < ?')
      .bind(h, clientId, Date.now() - REUSE_GRACE_MS).first<{ connection_id: number }>();
    if (reused) await env.DB.prepare('DELETE FROM oauth_tokens WHERE connection_id = ?').bind(reused.connection_id).run();
    return bad();
  }

  return oauthError('unsupported_grant_type', 'Use authorization_code or refresh_token.');
}
