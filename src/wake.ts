// The doorbell. Some apps, such as Muse, have an email address that wakes the same agent, with its memory.
// The email is a request from the owner in full words: Muse files a short notice for later and does not wake.
// It names the role that wrote and the time. It never holds the subject or the text of a message: another chat
// wrote those, and the app would read them here as an order from the owner.

import { ROLE_RE } from './mail.ts';
import { type AppEnv, cleanName, nowIso } from './util.ts';

export const WAKE_PER_DAY = 100;
const SUBJECT = 'Please check my Chat Mail now';
const text = (app: string, owner: string, news: string): string => `Hi ${app}, this is ${owner || 'the owner of your Chat Mail'}. New mail${news} is waiting in Chat Mail.

Please do this now:
1. Call check in the Chat Mail connector.
2. Tell me in our main chat who wrote and what they ask.
3. Reply to the sender in Chat Mail with the result.
4. Mark the mail as handled with done.

Ask me first before you publish, buy, delete, or send anything outside Chat Mail.
`;

export const canWake = (env: AppEnv): boolean => !!env.WAKE && !!env.WAKE_FROM;

/** Rings once. Returns '' or why it did not go out. Never throws: the message itself is already delivered. */
export async function ring(env: AppEnv, connectionId: number, mail?: { from: string; time: string }): Promise<string> {
  if (!env.WAKE || !env.WAKE_FROM) return '';
  try {
    const day = nowIso().slice(0, 10);
    const c = await env.DB.prepare(`UPDATE connections SET wake_count = CASE WHEN wake_day = ?1 THEN wake_count + 1 ELSE 1 END, wake_day = ?1
      WHERE id = ?2 AND wake_email <> '' AND revoked_at IS NULL AND (wake_day <> ?1 OR wake_count < ${WAKE_PER_DAY}) RETURNING name, wake_email, wake_error`)
      .bind(day, connectionId).first<{ name: string; wake_email: string; wake_error: string }>();
    if (!c) return '';   // no doorbell, disconnected, or enough for today
    let error = '';
    try {
      const owner = cleanName(env.WAKE_NAME ?? '');
      const news = mail && ROLE_RE.test(mail.from) ? ` from ${mail.from}, sent ${mail.time.slice(0, 16).replace('T', ' ')},` : '';
      await env.WAKE.send({ from: owner ? { name: owner, email: env.WAKE_FROM } : env.WAKE_FROM, to: c.wake_email, subject: SUBJECT, text: text(c.name, owner, news) });
    } catch (e) {
      const code = (e as { code?: unknown } | null)?.code;
      error = typeof code === 'string' && /^[A-Z0-9_]{1,60}$/.test(code) ? code : 'E_UNKNOWN';
      console.error('wake email failed', error);
    }
    if (error !== c.wake_error) await env.DB.prepare('UPDATE connections SET wake_error = ? WHERE id = ?').bind(error, connectionId).run();
    return error;
  } catch (e) {
    console.error('wake failed', e instanceof Error ? e.message : e);
    return 'E_UNKNOWN';
  }
}
