// The small pages around the mail page: sign-in, settings, approve. Every <script> carries the page's nonce.

import type { Connection } from './connections.ts';
import { esc } from './util.ts';

const CSS = `
  :root { color-scheme:light; --bg:light-dark(#f5f6f8,#0b0d11); --card:light-dark(#fff,#161a21); --text:light-dark(#0f1115,#f2f4f7); --muted:light-dark(#5a6170,#9aa1ae); --accent:light-dark(#3d4be0,#7c88ff); --on-accent:light-dark(#fff,#0b0d11); --red:light-dark(#b42318,#ff7a6e); --border:light-dark(#e3e6eb,#262c36); }
  :root[data-theme=dark] { color-scheme:dark; }
  * { box-sizing:border-box; }
  body { margin:0; font:16px/1.45 -apple-system, BlinkMacSystemFont, "SF Pro Text", Inter, "Helvetica Neue", system-ui, sans-serif; background:var(--bg); color:var(--text); }
  main { max-width:420px; margin:8vh auto; padding:0 16px 48px; } main.wide { max-width:680px; margin-top:32px; }
  .card { background:var(--card); border:1px solid var(--border); border-radius:14px; padding:20px; margin:0 0 16px; }
  h1 { font-size:1.4rem; margin:0 0 12px; } h2 { font-size:1.05rem; margin:0 0 8px; }
  p { margin:0 0 12px; } .muted, small { color:var(--muted); } .err { color:var(--red); font-weight:600; }
  label { display:block; margin:12px 0 4px; font-weight:600; }
  label.pick { display:flex; gap:10px; align-items:flex-start; font-weight:400; margin:0; padding:8px 0; min-height:44px; } label.pick input { margin-top:4px; }
  input[type=text], input[type=password] { width:100%; min-height:44px; padding:8px 12px; border:1px solid var(--border); border-radius:8px; background:var(--bg); color:var(--text); font:inherit; }
  button, a.button { display:inline-block; min-height:44px; padding:10px 16px; border:1px solid transparent; border-radius:8px; background:var(--accent); color:var(--on-accent); font:inherit; font-weight:600; cursor:pointer; text-decoration:none; }
  button.quiet { background:transparent; color:var(--text); border-color:var(--border); } button.stop { background:transparent; color:var(--red); border-color:var(--border); }
  :focus-visible { outline:3px solid var(--accent); outline-offset:2px; }
  a { color:var(--accent); } .row { display:flex; gap:10px; flex-wrap:wrap; margin-top:16px; } form { margin:0; }
  code { font:14px/1.4 ui-monospace, SFMono-Regular, Menlo, monospace; overflow-wrap:anywhere; background:var(--bg); padding:2px 5px; border-radius:5px; }
  .conn { border-top:1px solid var(--border); padding:14px 0; } .conn:first-of-type { border-top:0; }
  details summary { cursor:pointer; min-height:44px; display:flex; align-items:center; color:var(--accent); } fieldset { border:0; padding:0; margin:12px 0 0; } legend { font-weight:600; padding:0; }
  .limited { padding-left:28px; } form:has(input[value=full]:checked) .limited { display:none; }
  #auth-msg { min-height:1.4em; margin-top:12px; }
`;

function shell(title: string, body: string, nonce: string, script = '', wide = false): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${esc(title)} | Chat Mail</title>
<link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;600;700&display=swap" rel="stylesheet">
<style>${CSS}</style>
</head>
<body><main${wide ? ' class="wide"' : ''}>${body}</main>${script ? `<script nonce="${nonce}">${script}</script>` : ''}</body>
</html>`;
}

export function messagePage(nonce: string, title: string, text: string): string {
  return shell(title, `<div class="card"><h1>${esc(title)}</h1><p>${esc(text)}</p><a href="/">Open Chat Mail</a></div>`, nonce);
}

/** Takes the browser back to the app after Allow or Deny. */
export function leavePage(nonce: string, to: string): string {
  return shell('Back to the app', `<div class="card"><h1>Back to the app</h1><p>You go back to <strong><bdi dir="ltr">${esc(new URL(to).host)}</bdi></strong> now.</p>
  <a class="button" id="go" href="${esc(to)}">Continue</a></div>`, nonce, "location.replace(document.getElementById('go').href);");
}

export function loginPage(nonce: string, script: string, hasPasskey: boolean): string {
  return shell('Sign in', `<div class="card"><h1>Chat Mail</h1>
  ${hasPasskey ? '<p>Sign in with your fingerprint, face or screen lock.</p><button id="passkey-signin" type="button">Sign in with a passkey</button>'
    : '<p>No passkey yet. Add the first one with the admin key.</p>'}
  <p id="auth-msg" role="status"></p><a href="/setup">Add a passkey on this device</a></div>`, nonce, script);
}

export function setupPage(nonce: string, script: string, signedIn: boolean): string {
  return shell('Add a passkey', `<div class="card"><h1>Add a passkey</h1>
  <p>A passkey uses this device's fingerprint, face or screen lock.</p>
  <form id="passkey-add">
    ${signedIn ? '' : '<label for="key">Admin key</label><input id="key" name="key" type="password" autocomplete="off" required>'}
    <label for="name">Name of this device</label><input id="name" name="name" type="text" maxlength="60" placeholder="My phone">
    <div class="row"><button type="submit">Add passkey</button></div>
  </form><p id="auth-msg" role="status"></p><a href="${signedIn ? '/settings' : '/login'}">Back</a></div>`, nonce, script);
}

/** Tick boxes for the send list. */
function sendToFields(roles: string[], chosen: string[]): string {
  const all = [...new Set([...roles, ...chosen])].sort();
  return `<fieldset><legend>It may write first to</legend>
    <p><small>It can always answer a role that wrote to it.</small></p>
    ${all.map((r) => `<label class="pick"><input type="checkbox" name="send_to" value="${esc(r)}"${chosen.includes(r) ? ' checked' : ''}><span>${esc(r)}</span></label>`).join('')}
    <label for="send_more">Other roles <small>(optional, project/role)</small></label><input id="send_more" name="send_more" type="text" autocomplete="off" autocapitalize="off" spellcheck="false">
  </fieldset>`;
}

/** What an app may do. `p` keeps the owner's choices when a form comes back with an error. */
function accessFields(roles: string[], p: URLSearchParams): string {
  const isFull = p.get('access') === 'full';   // never chosen in advance: the owner clicks it
  return `<fieldset><legend>What may it do?</legend>
    <label class="pick"><input type="radio" name="access" value="limited"${isFull ? '' : ' checked'}><span><strong>One role only.</strong> It reads only mail sent to its role. It cannot rename or delete. Choose this for an outside app, for example Muse.</span></label>
    <label class="pick"><input type="radio" name="access" value="full"${isFull ? ' checked' : ''}><span><strong>Everything.</strong> All roles and all mail. Choose this only for your own Claude or your own computer.</span></label>
  </fieldset>
  <div class="limited">
    <label for="role">Its role <small>(type a name as project/role, for example muse/everything)</small></label><input id="role" name="role" type="text" autocomplete="off" autocapitalize="off" spellcheck="false" value="${esc(p.get('role') ?? '')}">
    <label class="pick"><input type="checkbox" name="replace" value="1"><span>Take the role over if a chat has it now</span></label>
    ${p.has('ask_past') || p.has('past') ? `<fieldset><legend>Is this the same app as before?</legend>
      <label class="pick"><input type="radio" name="past" value="same"${p.get('past') === 'same' ? ' checked' : ''}><span>Yes. Give it the mail that was kept for it.</span></label>
      <label class="pick"><input type="radio" name="past" value="new"${p.get('past') === 'new' ? ' checked' : ''}><span>No. It starts with an empty mailbox.</span></label></fieldset>` : ''}
    ${sendToFields(roles.filter((r) => r !== p.get('role')), p.getAll('send_to'))}
  </div>`;
}

/** The owner, signed in, allows or denies one app. `host` is where the answer goes: the part an app cannot fake. */
export function consentPage(nonce: string, clientName: string, host: string, fields: Record<string, string>, roles: string[], p: URLSearchParams, error: string): string {
  const hidden = Object.entries(fields).map(([k, v]) => `<input type="hidden" name="${esc(k)}" value="${esc(v)}">`).join('');
  return shell('Allow access', `<div class="card"><h1>Let this app use your mail?</h1>
  <p>An app that calls itself <strong><bdi>${esc(clientName || 'unnamed')}</bdi></strong> asks to connect.</p>
  <p>The answer goes to this address:<br><strong><bdi dir="ltr">${esc(host)}</bdi></strong></p>
  <p class="muted">Allow it only if you started this yourself, just now, and you know that address. The name is the app's own claim.</p>
  ${error ? `<p class="err" role="alert">${esc(error)}</p>` : ''}
  <form method="post" action="/oauth/authorize">${hidden}
    <label for="cname">Name in your list</label><input id="cname" name="name" type="text" maxlength="60" value="${esc(p.get('name') ?? clientName)}">
    ${accessFields(roles, p)}
    <div class="row"><button type="submit" name="decision" value="allow">Allow</button><button type="submit" name="decision" value="deny" class="quiet">Deny</button></div>
  </form></div>`, nonce, '', true);
}

export interface SettingsData {
  connections: Connection[]; roles: string[]; mcpUrl: string; passkeys: { id: string; name: string; created_at: string }[];
  trash: { id: number; target: string; message_count: number; deleted_at: string }[];
  windowOpen: boolean; canWake: boolean; error: string; newKey: string; form: URLSearchParams;
}

export function settingsPage(nonce: string, d: SettingsData): string {
  const day = (s: string | number | null) => (s ? new Date(s).toISOString().slice(0, 10) : 'never');
  const conn = (c: Connection) => {
    const list = JSON.parse(c.send_to) as string[];
    return `<div class="conn"><strong>${esc(c.name)}</strong> <small>${c.kind === 'key' ? 'key' : 'signed in'}, added ${day(c.created_at)}, last used ${day(c.last_used_at)}</small>
    <p>${c.access === 'full' ? 'Everything: all roles and all mail.' : `Only <strong>${esc(c.role)}</strong>. Writes first to: ${esc(list.join(', ') || 'nobody')}. Answers any role that wrote to it, until you disconnect it.`}</p>
    ${c.access === 'limited' ? `<details><summary>Change who it may write to first</summary><form method="post" action="/settings/send-to"><input type="hidden" name="id" value="${c.id}">
      ${sendToFields(d.roles.filter((r) => r !== c.role), list)}<div class="row"><button type="submit">Save list</button></div></form></details>` : ''}
    ${c.access === 'limited' && d.canWake ? `<details${c.wake_error ? ' open' : ''}><summary>${c.wake_email ? `Wakes up by email: ${esc(c.wake_email)}` : 'Wake it up by email'}</summary>
      ${c.wake_error ? `<p class="err">The last wake-up email did not go out (${esc(c.wake_error)}).</p>` : ''}
      <form method="post" action="/settings/wake"><input type="hidden" name="id" value="${c.id}">
      <p>For an app with its own email address, such as Muse. The email asks the app, in your name, to check its mail, answer the sender and mark the message as handled. It says which role wrote and when, but not what.</p>
      <label for="wake${c.id}">Its email address <small>(empty: no email)</small></label><input id="wake${c.id}" name="wake_email" type="email" maxlength="254" autocomplete="off" value="${esc(c.wake_email)}">
      <div class="row"><button type="submit">Save and send a test</button></div></form></details>` : ''}
    <form method="post" action="/settings/disconnect"><input type="hidden" name="id" value="${c.id}"><button type="submit" class="stop">Disconnect ${esc(c.name)}</button></form></div>`;
  };
  return shell('Settings', `<p><a href="/">Back to mail</a></p><h1>Settings</h1>
  ${d.error ? `<p class="err" role="alert">${esc(d.error)}</p>` : ''}
  ${d.newKey ? `<div class="card" role="status"><h2>Your new key</h2><p>Copy it now. It is not shown again.</p><p><code id="newkey">${esc(d.newKey)}</code></p><button type="button" id="copykey">Copy key</button></div>` : ''}
  <div class="card"><h2>Connected apps</h2>
    ${d.connections.map(conn).join('') || '<p class="muted">No app is connected.</p>'}</div>
  <div class="card"><h2>Connect an app</h2>
    ${d.windowOpen ? '<p role="status"><strong>Open for 30 minutes.</strong> Now add this address in the app, then sign in and click Allow:</p>'
    : '<p>For an app that can sign in, such as Claude or Muse. New apps can ask only in the 30 minutes after you click.</p>'}
    <p><code>${esc(d.mcpUrl)}</code></p>
    <form method="post" action="/settings/connect"><button type="submit">Connect an app</button></form></div>
  <div class="card"><details${d.error && d.form.has('access') ? ' open' : ''}><summary>Make a key instead</summary>
    <p>For your own script, or for an app that cannot sign in. Anyone who has the key can use it, so never paste it in a chat.</p>
    <form method="post" action="/settings/key"><label for="kname">Name</label><input id="kname" name="name" type="text" maxlength="60" required placeholder="My Mac" value="${esc(d.form.get('name') ?? '')}">
    ${accessFields(d.roles, d.form)}<div class="row"><button type="submit">Make key</button></div></form></details></div>
  <div class="card"><h2>Trash</h2>${d.trash.map((t) => `<div class="conn"><strong>${esc(t.target)}</strong> <small>${t.message_count} message(s), deleted ${esc(t.deleted_at.slice(0, 10))}</small>
    <form method="post" action="/settings/restore"><input type="hidden" name="id" value="${t.id}"><div class="row"><button type="submit" class="quiet">Restore</button></div></form></div>`).join('') || '<p class="muted">The trash is empty.</p>'}</div>
  <div class="card"><h2>Your devices</h2>${d.passkeys.map((k) => `<div class="conn"><strong>${esc(k.name)}</strong> <small>added ${esc(k.created_at.slice(0, 10))}</small>
    ${d.passkeys.length > 1 ? `<form method="post" action="/settings/remove-passkey"><input type="hidden" name="key" value="${esc(k.id)}"><div class="row"><button type="submit" class="stop">Remove ${esc(k.name)}</button></div></form>` : ''}</div>`).join('')}
    <div class="row"><a class="button" href="/setup">Add a passkey</a><form method="post" action="/logout"><button type="submit" class="quiet">Sign out</button></form>
    <form method="post" action="/logout-all"><button type="submit" class="quiet">Sign out everywhere</button></form></div></div>`, nonce,
  "document.getElementById('copykey')?.addEventListener('click', async (e) => { try { await navigator.clipboard.writeText(document.getElementById('newkey').textContent); e.target.textContent = 'Copied'; } catch { e.target.textContent = 'Select the key and copy it'; } });", true);
}
