// Tests the passkey checks in src/webauthn.ts with a fake authenticator. No packages needed.
//   node tests/webauthn.test.ts

import { b64u, verifyAssertion, verifyRegistration } from '../src/webauthn.ts';

const RP = 'app.example.com';
const ORIGIN = `https://${RP}`;
const enc = new TextEncoder();
let failures = 0;

function cbor(v: unknown): Uint8Array {
  const head = (major: number, n: number): number[] => {
    if (n < 24) return [(major << 5) | n];
    if (n < 256) return [(major << 5) | 24, n];
    if (n < 65536) return [(major << 5) | 25, n >> 8, n & 255];
    return [(major << 5) | 26, (n >>> 24) & 255, (n >> 16) & 255, (n >> 8) & 255, n & 255];
  };
  const parts: number[] = [];
  const put = (x: unknown) => {
    if (typeof x === 'number') parts.push(...(x >= 0 ? head(0, x) : head(1, -1 - x)));
    else if (typeof x === 'string') { const b = enc.encode(x); parts.push(...head(3, b.length), ...b); }
    else if (x instanceof Uint8Array) parts.push(...head(2, x.length), ...x);
    else if (x instanceof Map) { parts.push(...head(5, x.size)); for (const [k, val] of x) { put(k); put(val); } }
    else throw new Error('cannot encode');
  };
  put(v);
  return Uint8Array.from(parts);
}

const sha = async (b: Uint8Array) => new Uint8Array(await crypto.subtle.digest('SHA-256', b));
const cat = (...a: Uint8Array[]) => { const o = new Uint8Array(a.reduce((n, x) => n + x.length, 0)); let p = 0; for (const x of a) { o.set(x, p); p += x.length; } return o; };
const fromB64u = (s: string) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4)), (c) => c.charCodeAt(0));

function rawToDer(raw: Uint8Array): Uint8Array {
  const int = (v: Uint8Array) => { let i = 0; while (i < v.length - 1 && v[i] === 0) i++; v = v.slice(i); if (v[0] & 0x80) v = cat(new Uint8Array([0]), v); return cat(new Uint8Array([2, v.length]), v); };
  const body = cat(int(raw.slice(0, 32)), int(raw.slice(32)));
  return cat(new Uint8Array([0x30, body.length]), body);
}

function counter(n: number) { return new Uint8Array([(n >>> 24) & 255, (n >> 16) & 255, (n >> 8) & 255, n & 255]); }

async function fakeDevice(kind: 'ES256' | 'RS256') {
  const keys = kind === 'ES256'
    ? await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify'])
    : await crypto.subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify']);
  const jwk = await crypto.subtle.exportKey('jwk', keys.publicKey);
  const cose = kind === 'ES256'
    ? new Map<number, unknown>([[1, 2], [3, -7], [-1, 1], [-2, fromB64u(jwk.x!)], [-3, fromB64u(jwk.y!)]])
    : new Map<number, unknown>([[1, 3], [3, -257], [-1, fromB64u(jwk.n!)], [-2, fromB64u(jwk.e!)]]);
  const credId = crypto.getRandomValues(new Uint8Array(16));

  const register = async (challenge: string, o: { origin?: string; rp?: string; flags?: number } = {}) => {
    const clientData = enc.encode(JSON.stringify({ type: 'webauthn.create', challenge, origin: o.origin ?? ORIGIN, crossOrigin: false }));
    const authData = cat(await sha(enc.encode(o.rp ?? RP)), new Uint8Array([o.flags ?? 0x45]), counter(0),
      new Uint8Array(16), new Uint8Array([0, credId.length]), credId, cbor(cose));
    const att = cbor(new Map<string, unknown>([['fmt', 'none'], ['attStmt', new Map()], ['authData', authData]]));
    return { clientDataJSON: b64u(clientData), attestationObject: b64u(att) };
  };

  const sign = async (challenge: string, o: { count?: number; flags?: number; origin?: string; type?: string } = {}) => {
    const clientData = enc.encode(JSON.stringify({ type: o.type ?? 'webauthn.get', challenge, origin: o.origin ?? ORIGIN }));
    const authData = cat(await sha(enc.encode(RP)), new Uint8Array([o.flags ?? 0x05]), counter(o.count ?? 0));
    const data = cat(authData, await sha(clientData));
    let sig = new Uint8Array(kind === 'ES256'
      ? await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, keys.privateKey, data)
      : await crypto.subtle.sign('RSASSA-PKCS1-v1_5', keys.privateKey, data));
    if (kind === 'ES256') sig = rawToDer(sig);
    return { clientDataJSON: b64u(clientData), authenticatorData: b64u(authData), signature: b64u(sig) };
  };
  return { credId: b64u(credId), register, sign };
}

async function expect(name: string, ok: boolean, fn: () => Promise<unknown>) {
  try {
    await fn();
    if (ok) console.log(`pass  ${name}`); else { failures++; console.log(`FAIL  ${name}: was accepted`); }
  } catch (e) {
    if (!ok) console.log(`pass  ${name} (refused: ${(e as Error).message})`); else { failures++; console.log(`FAIL  ${name}: ${(e as Error).message}`); }
  }
}

for (const kind of ['ES256', 'RS256'] as const) {
  const dev = await fakeDevice(kind);
  const ch = b64u(crypto.getRandomValues(new Uint8Array(32)));
  const reg = await verifyRegistration({ ...(await dev.register(ch)), challenge: ch, origin: ORIGIN, rpId: RP });
  console.log(`pass  ${kind} new passkey accepted, id matches: ${reg.id === dev.credId}`);
  const stored = { alg: reg.alg, public_key: JSON.stringify(reg.jwk), sign_count: 0 };
  const go = (r: Awaited<ReturnType<typeof dev.sign>>, c = ch, passkey = stored) => verifyAssertion({ passkey, ...r, challenge: c, origin: ORIGIN, rpId: RP });

  await expect(`${kind} good sign-in`, true, async () => go(await dev.sign(ch)));
  await expect(`${kind} counter going up`, true, async () => go(await dev.sign(ch, { count: 5 }), ch, { ...stored, sign_count: 4 }));
  await expect(`${kind} counter going back`, false, async () => go(await dev.sign(ch, { count: 3 }), ch, { ...stored, sign_count: 4 }));
  await expect(`${kind} other challenge`, false, async () => go(await dev.sign('b3RoZXI'), ch));
  await expect(`${kind} other site`, false, async () => go(await dev.sign(ch, { origin: 'https://evil.example' })));
  await expect(`${kind} create used as get`, false, async () => go(await dev.sign(ch, { type: 'webauthn.create' })));
  await expect(`${kind} no fingerprint or lock`, false, async () => go(await dev.sign(ch, { flags: 0x01 })));
  await expect(`${kind} changed signature`, false, async () => { const r = await dev.sign(ch); const s = fromB64u(r.signature); s[s.length - 1] ^= 1; return go({ ...r, signature: b64u(s) }); });
  await expect(`${kind} other device's key`, false, async () => { const other = await fakeDevice(kind); return go(await other.sign(ch)); });
  await expect(`${kind} new passkey for other site`, false, async () => verifyRegistration({ ...(await dev.register(ch, { rp: 'evil.example' })), challenge: ch, origin: ORIGIN, rpId: RP }));
  await expect(`${kind} new passkey without lock`, false, async () => verifyRegistration({ ...(await dev.register(ch, { flags: 0x41 })), challenge: ch, origin: ORIGIN, rpId: RP }));
}

console.log(failures ? `\n${failures} failed` : '\nAll passed');
process.exit(failures ? 1 : 0);
