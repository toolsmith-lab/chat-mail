// Apps and scripts that may use the mailbox. Two kinds of access:
// - full: the owner's own chats and scripts. They name their role and holder themselves, as before.
// - limited: one role, and it sends only to the roles on its list. For an outside app.

import { type Access, Mailbox, ROLE_RE } from './mail.ts';
import { type AppEnv, cleanName, hashHex, nowIso, randomHex } from './util.ts';

export interface Connection {
  id: number; name: string; kind: 'oauth' | 'key'; access: 'full' | 'limited';
  role: string | null; app_id: number | null; send_to: string; created_at: string; last_used_at: number | null; revoked_at: string | null;
  wake_email: string; wake_error: string;
}
export interface Grant { name: string; access: 'full' | 'limited'; role: string; sendTo: string[]; replace: boolean;
  /** An outside app had this role before: is this the same one? '' is not answered yet. */
  past: 'same' | 'new' | '';
}

const USED_EVERY_MS = 3600_000;

export class GrantError extends Error {
  askPast: boolean;
  constructor(msg: string, askPast = false) { super(msg); this.askPast = askPast; }
}

/** Reads the access part of a form (accessFields in page.ts). */
export function readGrant(p: URLSearchParams, name: string): Grant {
  const access = p.get('access');
  if (access !== 'full' && access !== 'limited') throw new GrantError('Choose what this app may do.');
  const g: Grant = { name: cleanName(name) || 'App', access, role: '', sendTo: [], replace: p.get('replace') === '1', past: '' };
  const past = p.get('past');
  if (past === 'same' || past === 'new') g.past = past;
  if (access === 'limited') {
    g.role = (p.get('role') ?? '').trim().toLowerCase();
    if (!ROLE_RE.test(g.role)) throw new GrantError('Type its role as project/role, for example muse/everything.');
    g.sendTo = readSendTo(p);
  }
  return g;
}

export function readSendTo(p: URLSearchParams): string[] {
  const typed = (p.get('send_more') ?? '').toLowerCase().split(/[\s,]+/).filter(Boolean);
  const list = [...new Set([...p.getAll('send_to'), ...typed])];
  const bad = list.find((r) => !ROLE_RE.test(r));
  if (bad) throw new GrantError(`'${bad}' is not a role name. Use project/role.`);
  if (list.length > 100) throw new GrantError('At most 100 roles.');
  return list.sort();
}

/** Makes the connection. A limited one takes its role now, so its mail has a place to wait. */
export async function createConnection(env: AppEnv, g: Grant, kind: 'oauth' | 'key', keyHash: string | null): Promise<number> {
  const db = env.DB;
  let replace = g.replace, past: { app_id: number; name: string } | null = null, old: { id: number; free: number } | null = null;
  if (g.access === 'limited') {
    const r = await db.prepare("SELECT holder FROM roles WHERE role = ? AND status = 'active'").bind(g.role).first<{ holder: string }>();
    if (r?.holder.startsWith('connection:')) {
      old = await db.prepare(`SELECT id, revoked_at IS NOT NULL OR (kind = 'oauth' AND last_used_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM oauth_tokens t WHERE t.connection_id = c.id)) AS free FROM connections c WHERE id = ?`).bind(Number(r.holder.slice(11))).first();
    }
    if (old?.free) replace = true;   // disconnected, or its sign-in never got to the end
    if (r && !replace) throw new GrantError(`${g.role} is in use. Tick "Take the role over" to give it to this app.`);
    // Is there mail of an earlier app? Its name is its own claim, so only the owner can say who gets the mail.
    past = await db.prepare(`SELECT app_id, name FROM connections c WHERE role = ? AND access = 'limited'
      AND EXISTS (SELECT 1 FROM messages m WHERE m.to_app = c.app_id OR m.from_app = c.app_id) ORDER BY id DESC LIMIT 1`).bind(g.role).first();
    if (past && !g.past) throw new GrantError(`The app "${past.name}" had ${g.role} before. Say below if this is the same app.`, true);
  }
  const c = await db.prepare('INSERT INTO connections (name, kind, key_hash, access, role, send_to, created_at) VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING id')
    .bind(g.name, kind, keyHash, g.access, g.access === 'limited' ? g.role : null, JSON.stringify(g.sendTo), nowIso()).first<{ id: number }>();
  if (g.access === 'limited') {
    await db.prepare('UPDATE connections SET app_id = ? WHERE id = ?').bind(past && g.past === 'same' ? past.app_id : c!.id, c!.id).run();
    if (past && g.past === 'same') {   // the same app keeps its doorbell
      await db.prepare(`UPDATE connections SET wake_email = COALESCE((SELECT wake_email FROM connections WHERE app_id = ?1 AND id <> ?2 ORDER BY id DESC LIMIT 1), '') WHERE id = ?2`)
        .bind(past.app_id, c!.id).run();
    }
    if (old) await disconnect(db, old.id);
    await new Mailbox(db, env.MAIL_TZ ?? 'UTC', { kind: 'owner' })
      .doClaim(g.role, `connection:${c!.id}`, `Outside app: ${g.name}. Mail to this role leaves your private mailbox.`, kind, replace);
  }
  return c!.id;
}

/** Makes a key for a script, or for an app that cannot do OAuth. The key is returned once and not kept. */
export async function createKey(env: AppEnv, g: Grant): Promise<string> {
  const key = `cm_${randomHex(32)}`;
  await createConnection(env, g, 'key', await hashHex(key));
  return key;
}

export async function listConnections(db: D1Database): Promise<Connection[]> {
  return (await db.prepare('SELECT * FROM connections WHERE revoked_at IS NULL ORDER BY id').all<Connection>()).results;
}

export async function setSendTo(db: D1Database, id: number, sendTo: string[]): Promise<void> {
  await db.prepare("UPDATE connections SET send_to = ? WHERE id = ? AND access = 'limited' AND revoked_at IS NULL").bind(JSON.stringify(sendTo), id).run();
}

/** The address that wakes the app, or '' for none. */
export async function setWake(db: D1Database, id: number, address: string): Promise<void> {
  const email = address.trim();
  if (email && (email.length > 254 || !/^[^\s@<>"(),;:\\[\]]+@[a-z0-9-]+(\.[a-z0-9-]+)+$/i.test(email))) throw new GrantError('That is not an email address.');
  await db.prepare("UPDATE connections SET wake_email = ?, wake_error = '' WHERE id = ? AND access = 'limited' AND revoked_at IS NULL").bind(email, id).run();
}

/** Stops the app at once. Its role and mail stay, so mail waits until the owner connects it again. */
export async function disconnect(db: D1Database, id: number): Promise<void> {
  await db.batch([
    db.prepare('UPDATE connections SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL').bind(nowIso(), id),
    db.prepare('DELETE FROM oauth_tokens WHERE connection_id = ?').bind(id),
    db.prepare('DELETE FROM oauth_codes WHERE connection_id = ?').bind(id),
    db.prepare('UPDATE state SET version = version + 1 WHERE id = 1'),
  ]);
}

/** Who calls: the connection behind a Bearer key or access token, or null. */
export async function checkBearer(req: Request, env: AppEnv): Promise<Access | null> {
  const m = (req.headers.get('authorization') ?? '').match(/^Bearer (cm_[a-f0-9]{64}|[a-f0-9]{64})$/i);
  if (!m) return null;
  const h = await hashHex(m[1]);
  const c = m[1].startsWith('cm_')
    ? await env.DB.prepare('SELECT * FROM connections WHERE key_hash = ? AND revoked_at IS NULL').bind(h).first<Connection>()
    : await env.DB.prepare(`SELECT c.* FROM oauth_tokens t JOIN connections c ON c.id = t.connection_id
        WHERE t.token_hash = ? AND t.kind = 'access' AND t.expires_at > ? AND c.revoked_at IS NULL`).bind(h, Date.now()).first<Connection>();
  if (!c) return null;
  if (Date.now() - (c.last_used_at ?? 0) > USED_EVERY_MS) {
    await env.DB.prepare('UPDATE connections SET last_used_at = ? WHERE id = ?').bind(Date.now(), c.id).run();
  }
  return c.access === 'full' ? { kind: 'full', connectionId: c.id, name: c.name }
    : { kind: 'limited', connectionId: c.id, name: c.name, role: c.role!, appId: c.app_id!, sendTo: JSON.parse(c.send_to) as string[] };
}
