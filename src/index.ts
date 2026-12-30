// chat-mail on Cloudflare: one Worker, one D1 database. Three doors to the same commands (src/mail.ts):
// - /mcp       AI apps, with OAuth (src/oauth.ts) or a key
// - /api/cmd   the chatmail.py script, with a key
// - /          the owner's mail page, with a passkey session (src/auth.ts)

import mailboxHtml from '../page/mailbox.html';
import { AUTH_SCRIPT, getSession, handleAuth, logout, logoutEverywhere, passkeyCount, removePasskey } from './auth.ts';
import { checkBearer, createKey, disconnect, GrantError, listConnections, readGrant, readSendTo, setSendTo, setWake } from './connections.ts';
import { type Access, type Args, Mailbox, type OnAppMail } from './mail.ts';
import { handleMcp } from './mcp.ts';
import { authorize, authServerMetadata, mcpUnauthorized, openWindow, protectedResourceMetadata, register, resourceUrl, token } from './oauth.ts';
import { loginPage, messagePage, settingsPage, setupPage } from './page.ts';
import { type AppEnv, callerKey, html, json, limitBody, randomHex, safeNext, sameOrigin } from './util.ts';
import { canWake, ring } from './wake.ts';

const MAX_REQUEST = 500_000;
// Called by apps and scripts, not by a page here. They send no cookie and get in only with a
// Bearer token, a key or a PKCE code, so the same-origin check does not apply.
const MACHINE = new Set(['/mcp', '/api/cmd', '/oauth/register', '/oauth/token']);

/** POST {cmd, args} -> {code, text, data}. */
async function command(req: Request, env: AppEnv, who: Access, onAppMail?: OnAppMail): Promise<Response> {
  const b = (await req.json().catch(() => null)) as { cmd?: unknown; args?: unknown } | null;
  if (!b || typeof b.cmd !== 'string') return json({ error: 'Send {"cmd": "...", "args": {...}}.' }, 400);
  const args = (b.args && typeof b.args === 'object' && !Array.isArray(b.args) ? b.args : {}) as Args;
  return json(await new Mailbox(env.DB, env.MAIL_TZ ?? 'UTC', who, onAppMail).run(b.cmd, args));
}

/** The page file also works as a Claude artifact. Here its scripts get the nonce. */
const mailPage = (nonce: string) => mailboxHtml.replaceAll('<script>', `<script nonce="${nonce}">`);

/** Light, or dark if this browser chose it with the page's Dark button. */
function themed(req: Request, res: Response): Response {
  if (!res.headers.get('content-type')?.startsWith('text/html')) return res;
  const dark = /(?:^|;\s*)cm_theme=dark(?:;|$)/.test(req.headers.get('cookie') ?? '');
  return new HTMLRewriter().on('html', { element(e) { e.setAttribute('data-theme', dark ? 'dark' : 'light'); } }).transform(res);
}

async function settings(req: Request, env: AppEnv, path: string, nonce: string): Promise<Response> {
  const db = env.DB;
  const mail = new Mailbox(db, env.MAIL_TZ ?? 'UTC', { kind: 'owner' });
  const form = new URLSearchParams(req.method === 'POST' ? await req.text() : '');
  const id = Number(form.get('id'));
  let error = '', newKey = '';
  if (req.method === 'POST') {
    try {
      if (path === '/settings/connect') await openWindow(env);
      else if (path === '/settings/key') newKey = await createKey(env, readGrant(form, form.get('name') ?? ''));
      else if (path === '/settings/send-to') await setSendTo(db, id, readSendTo(form));
      else if (path === '/settings/wake') {
        await setWake(db, id, form.get('wake_email') ?? '');
        const why = await ring(env, id);
        if (why) throw new GrantError(`Saved, but the test email did not go out (${why}). In Cloudflare, add the address under Email, Destination addresses, and verify it. Then save here again.`);
      }
      else if (path === '/settings/disconnect') await disconnect(db, id);
      else if (path === '/settings/remove-passkey') { if (!(await removePasskey(db, form.get('key') ?? ''))) throw new GrantError('The last passkey stays. Add another one first.'); }
      else if (path === '/settings/restore') { const r = await mail.run('restore', { id }); if (r.code) throw new GrantError(r.text); }
      else return new Response('Not found', { status: 404 });
    } catch (e) {
      if (!(e instanceof GrantError)) throw e;
      error = e.message;
      if (e.askPast) form.set('ask_past', '1');
    }
    // Back to a plain page, so a reload does not do it again. A new key or an error is shown right here.
    if (!error && !newKey) return new Response(null, { status: 303, headers: { location: '/settings' } });
  } else if (path !== '/settings') return new Response('Not found', { status: 404 });

  const [connections, roles, passkeys, win, trash] = await Promise.all([
    listConnections(db),
    db.prepare("SELECT role FROM roles WHERE status = 'active' ORDER BY role").all<{ role: string }>(),
    db.prepare('SELECT id, name, created_at FROM passkeys ORDER BY created_at').all<{ id: string; name: string; created_at: string }>(),
    db.prepare('SELECT open_until FROM oauth_window WHERE id = 1').first<{ open_until: number }>(),
    mail.run('trash', {}),
  ]);
  return html(settingsPage(nonce, {
    connections, roles: roles.results.map((r) => r.role), mcpUrl: resourceUrl(env), passkeys: passkeys.results,
    canWake: canWake(env), trash: (trash.data as { trash: [] }).trash, windowOpen: (win?.open_until ?? 0) > Date.now(), error, newKey,
    form: error ? form : new URLSearchParams(),
  }), nonce, error ? 400 : 200);
}

async function route(first: Request, env: AppEnv, ctx: ExecutionContext): Promise<Response> {
  const req = await limitBody(first, MAX_REQUEST);
  if (!req) return json({ error: 'Too large.' }, 413);
  const url = new URL(req.url);
  const path = url.pathname;
  const post = req.method === 'POST', get = req.method === 'GET';
  const nonce = randomHex(12);

  // A passkey belongs to one site name, so the app works only on its own address.
  if (url.origin !== env.PUBLIC_URL) {
    return get ? Response.redirect(`${env.PUBLIC_URL}${path}${url.search}`, 302) : new Response('Not found', { status: 404 });
  }
  if (path === '/favicon.ico' || path.startsWith('/apple-touch-icon')) {
    return new Response(null, { status: 404, headers: { 'cache-control': 'public, max-age=86400' } });
  }
  const ip = callerKey(req);

  if (MACHINE.has(path)) {
    if (path === '/mcp' || path === '/api/cmd') {
      if (!(await env.MAIL_LIMIT.limit({ key: ip })).success) return json({ error: 'Too many calls. Wait one minute.' }, 429);
      const who = await checkBearer(req, env);
      const onAppMail: OnAppMail = (id, from, time) => ctx.waitUntil(ring(env, id, { from, time }));
      if (path === '/mcp') return who ? handleMcp(req, env.DB, env.MAIL_TZ ?? 'UTC', who, onAppMail) : mcpUnauthorized(env);
      if (!who) return json({ error: 'The key does not work.' }, 401);
      return post ? command(req, env, who, onAppMail) : new Response('Method not allowed', { status: 405, headers: { allow: 'POST' } });
    }
    if (!post) return new Response('Method not allowed', { status: 405, headers: { allow: 'POST' } });
    if (!(await env.AUTH_LIMIT.limit({ key: ip })).success) return json({ error: 'slow_down', error_description: 'Too many tries. Wait one minute.' }, 429);
    return path === '/oauth/register' ? register(req, env) : token(req, env);
  }
  if (get && (path === '/.well-known/oauth-protected-resource' || path === '/.well-known/oauth-protected-resource/mcp')) return protectedResourceMetadata(env);
  if (get && path === '/.well-known/oauth-authorization-server') return authServerMetadata(env);

  // From here on: pages. Every change must come from this site.
  if (!get && !post) return new Response('Method not allowed', { status: 405 });
  if (post && !sameOrigin(req)) return new Response('Forbidden', { status: 403 });

  if (path.startsWith('/auth/')) {
    if (!post) return new Response('Not found', { status: 404 });
    if (!(await env.AUTH_LIMIT.limit({ key: ip })).success) return json({ error: 'Too many tries. Wait one minute.' }, 429);
    return handleAuth(req, env, path);
  }
  const session = await getSession(req, env);
  if (get && path === '/login') return html(loginPage(nonce, AUTH_SCRIPT, (await passkeyCount(env.DB)) > 0), nonce);
  if (get && path === '/setup') return html(setupPage(nonce, AUTH_SCRIPT, !!session), nonce);
  if (post && path === '/logout') return logout(req, env);

  if (!session) {
    if (post) return json({ error: 'Sign in first.' }, 401);
    const next = path === '/' ? '' : `?next=${encodeURIComponent(safeNext(path + url.search))}`;
    return new Response(null, { status: 303, headers: { location: `/login${next}` } });
  }
  if (post && path === '/logout-all') return logoutEverywhere(env);
  if (path === '/oauth/authorize') return authorize(req, env, nonce);
  if (path === '/settings' || path.startsWith('/settings/')) return settings(req, env, path, nonce);
  if (post && path === '/data/cmd') return command(req, env, { kind: 'owner' });
  if (get && path === '/') return html(mailPage(nonce), nonce);
  return html(messagePage(nonce, 'Not found', 'There is no page at this address.'), nonce, 404);
}

export default {
  async fetch(req: Request, env: AppEnv, ctx: ExecutionContext): Promise<Response> {
    try {
      return themed(req, await route(req, { ...env, PUBLIC_URL: new URL(env.PUBLIC_URL).origin }, ctx));
    } catch (e) {
      console.error('request failed', e instanceof Error ? e.stack : e);
      return json({ error: 'The mailbox had a problem. Try again.' }, 500);
    }
  },
} satisfies ExportedHandler<AppEnv>;
