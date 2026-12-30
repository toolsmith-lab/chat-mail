// Small helpers shared by the Worker files.

export interface AppEnv {
  DB: D1Database;
  PUBLIC_URL: string;
  MAIL_TZ?: string;
  ADMIN_TOKEN?: string;
  WAKE?: { send(m: { from: string | { name: string; email: string }; to: string; subject: string; text: string }): Promise<unknown> };   // Cloudflare Email Sending
  WAKE_FROM?: string;
  WAKE_NAME?: string;   // the owner's name: the sender's name of the wake-up email, and in its text
  AUTH_LIMIT: { limit(o: { key: string }): Promise<{ success: boolean }> };
  MAIL_LIMIT: { limit(o: { key: string }): Promise<{ success: boolean }> };
}

export const HSTS = 'max-age=31536000';

export function nowIso(): string {
  return new Date().toISOString();
}

export function esc(s: unknown): string {
  return String(s ?? '').replace(/[&<>"']/g, (c) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] as string);
}

export function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'strict-transport-security': HSTS },
  });
}

export function randomHex(bytes = 16): string {
  const b = crypto.getRandomValues(new Uint8Array(bytes));
  return [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
}

export async function hashHex(s: string): Promise<string> {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return [...new Uint8Array(d)].map((x) => x.toString(16).padStart(2, '0')).join('');
}

/** For names from outside: no control characters, and no hidden ones that change the reading direction. */
export function cleanName(s: string, max = 60): string {
  return s.replace(/[\p{Cc}\p{Cf}\s]+/gu, ' ').trim().slice(0, max);
}

export async function hmacHex(key: string, text: string): Promise<string> {
  const enc = new TextEncoder();
  const k = await crypto.subtle.importKey('raw', enc.encode(key), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return [...new Uint8Array(await crypto.subtle.sign('HMAC', k, enc.encode(text)))].map((x) => x.toString(16).padStart(2, '0')).join('');
}

/** One key per caller for the limits. An IPv6 caller owns a whole /64, so that is one caller. */
export function callerKey(req: Request): string {
  const ip = req.headers.get('cf-connecting-ip') ?? 'unknown';
  if (!ip.includes(':')) return ip;
  const [head, tail] = ip.split('::');
  const h = head.split(':').filter(Boolean), t = (tail ?? '').split(':').filter(Boolean);
  const all = tail === undefined ? h : [...h, ...Array(Math.max(0, 8 - h.length - t.length)).fill('0'), ...t];
  return all.slice(0, 4).map((x) => x.replace(/^0+(?=.)/, '')).join(':');
}

/** The same request with its body read, or null if the body is larger than `max`. Does not trust Content-Length. */
export async function limitBody(req: Request, max: number): Promise<Request | null> {
  if (!req.body) return req;
  const parts: Uint8Array[] = [];
  let n = 0;
  const reader = req.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    n += value.byteLength;
    if (n > max) { await reader.cancel(); return null; }
    parts.push(value);
  }
  const all = new Uint8Array(n);
  let at = 0;
  for (const p of parts) { all.set(p, at); at += p.byteLength; }
  return new Request(req.url, { method: req.method, headers: req.headers, body: all });
}

/** Compares two secrets in constant time (both are hashed first, so the lengths match). */
export async function sameSecret(a: string, b: string): Promise<boolean> {
  const enc = new TextEncoder();
  const [ha, hb] = await Promise.all([
    crypto.subtle.digest('SHA-256', enc.encode(a)),
    crypto.subtle.digest('SHA-256', enc.encode(b)),
  ]);
  return crypto.subtle.timingSafeEqual(ha, hb);
}

/** Every POST from a page must come from this site. */
export function sameOrigin(req: Request): boolean {
  const o = req.headers.get('origin');
  return !!o && o === new URL(req.url).origin;
}

/** Headers on every HTML page. Each page makes a fresh nonce; every <script> tag carries it. */
export function pageHeaders(nonce: string): Record<string, string> {
  return {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    'x-frame-options': 'DENY',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'same-origin',
    'strict-transport-security': HSTS,
    'content-security-policy': [
      "default-src 'none'",
      `script-src 'nonce-${nonce}'`,
      "style-src 'unsafe-inline' https://fonts.googleapis.com",
      'font-src https://fonts.gstatic.com',
      "img-src 'self' data:",
      "connect-src 'self'",
      "form-action 'self'",
      "base-uri 'none'",
      "frame-ancestors 'none'",
    ].join('; '),
  };
}

export function html(body: string, nonce: string, status = 200): Response {
  return new Response(body, { status, headers: pageHeaders(nonce) });
}

/** A path on this site only: starts with one slash. */
export function safeNext(v: string | null): string {
  return v && /^\/(?![\/\\])/.test(v) && !/[\x00-\x20\\]/.test(v) ? v : '/';
}
