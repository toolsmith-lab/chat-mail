// Passkey checks (WebAuthn), written out in full so the app needs no extra package.
// Pure functions: no database, no imports. Tested with a fake authenticator in tests/webauthn.test.ts.
//
// What is checked, for a new passkey and for each sign-in:
// - the browser says it is the right ceremony (create or get), for our challenge, on our address;
// - the authenticator signed for our site (hash of the site name), the person was present
//   and was verified (fingerprint, face or screen lock);
// - for a sign-in, the signature matches the public key stored when the passkey was added.
// Attestation (who made the authenticator) is not checked: the app does not care which brand.

export interface StoredPasskey { alg: number; public_key: string; sign_count: number }
export interface NewPasskey { id: string; alg: number; jwk: JsonWebKey; signCount: number }

const enc = new TextEncoder();

export function b64u(bytes: ArrayBuffer | Uint8Array): string {
  const b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let s = '';
  for (let i = 0; i < b.length; i++) s += String.fromCharCode(b[i]);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function unb64u(s: string): Uint8Array {
  if (!/^[A-Za-z0-9_-]*$/.test(s)) throw new Error('Not base64url');
  const b = atob(s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4));
  return Uint8Array.from(b, (c) => c.charCodeAt(0));
}

async function sha256(data: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', data));
}

function same(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a[i] ^ b[i];
  return d === 0;
}

// ---- Minimal CBOR reader: enough for attestation objects and COSE keys. ----

type Cbor = number | bigint | string | boolean | null | undefined | Uint8Array | Cbor[] | Map<Cbor, Cbor>;

export function cborDecode(data: Uint8Array): { value: Cbor; end: number } {
  let p = 0;
  const need = (n: number) => { if (p + n > data.length) throw new Error('CBOR too short'); };
  const arg = (info: number): number => {
    if (info < 24) return info;
    const n = info === 24 ? 1 : info === 25 ? 2 : info === 26 ? 4 : info === 27 ? 8 : 0;
    if (!n) throw new Error('CBOR length not supported');
    need(n);
    let v = 0;
    for (let i = 0; i < n; i++) v = v * 256 + data[p++];
    if (!Number.isSafeInteger(v)) throw new Error('CBOR number too large');
    return v;
  };
  const item = (depth: number): Cbor => {
    if (depth > 16) throw new Error('CBOR too deep');
    need(1);
    const b = data[p++];
    const major = b >> 5;
    const info = b & 31;
    switch (major) {
      case 0: return arg(info);
      case 1: return -1 - arg(info);
      case 2: { const n = arg(info); need(n); const v = data.slice(p, p + n); p += n; return v; }
      case 3: { const n = arg(info); need(n); const v = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(data.subarray(p, p + n)); p += n; return v; }
      case 4: { const n = arg(info); const a: Cbor[] = []; for (let i = 0; i < n; i++) a.push(item(depth + 1)); return a; }
      case 5: { const n = arg(info); const m = new Map<Cbor, Cbor>(); for (let i = 0; i < n; i++) { const k = item(depth + 1); m.set(k, item(depth + 1)); } return m; }
      case 7:
        if (info === 20) return false;
        if (info === 21) return true;
        if (info === 22) return null;
        if (info === 23) return undefined;
        throw new Error('CBOR simple value not supported');
      default: throw new Error('CBOR tag not supported');
    }
  };
  const value = item(0);
  return { value, end: p };
}

// ---- Authenticator data ----

const FLAG_UP = 0x01; // user present
const FLAG_UV = 0x04; // user verified
const FLAG_AT = 0x40; // attested credential data included

interface AuthData {
  rpIdHash: Uint8Array; flags: number; signCount: number;
  credId?: Uint8Array; coseKey?: Map<Cbor, Cbor>;
}

function parseAuthData(a: Uint8Array): AuthData {
  if (a.length < 37) throw new Error('Authenticator data too short');
  const rpIdHash = a.slice(0, 32);
  const flags = a[32];
  const signCount = ((a[33] << 24) >>> 0) + (a[34] << 16) + (a[35] << 8) + a[36];
  const out: AuthData = { rpIdHash, flags, signCount };
  if (flags & FLAG_AT) {
    if (a.length < 55) throw new Error('Authenticator data too short');
    const len = (a[53] << 8) + a[54];
    if (a.length < 55 + len) throw new Error('Credential ID too short');
    out.credId = a.slice(55, 55 + len);
    const { value } = cborDecode(a.subarray(55 + len));
    if (!(value instanceof Map)) throw new Error('Public key is not a map');
    out.coseKey = value;
  }
  return out;
}

function bytes(v: Cbor, what: string): Uint8Array {
  if (!(v instanceof Uint8Array)) throw new Error(`${what} missing`);
  return v;
}

/** COSE public key to a JWK the Web Crypto API can import. ES256 and RS256 only. */
function coseToJwk(m: Map<Cbor, Cbor>): { alg: number; jwk: JsonWebKey } {
  const kty = m.get(1);
  const alg = m.get(3);
  if (kty === 2 && alg === -7) {
    if (m.get(-1) !== 1) throw new Error('Only the P-256 curve is supported');
    const x = bytes(m.get(-2), 'Key x'); const y = bytes(m.get(-3), 'Key y');
    if (x.length !== 32 || y.length !== 32) throw new Error('Key size is wrong');
    return { alg: -7, jwk: { kty: 'EC', crv: 'P-256', x: b64u(x), y: b64u(y), ext: true } };
  }
  if (kty === 3 && alg === -257) {
    const n = bytes(m.get(-1), 'Key n'); const e = bytes(m.get(-2), 'Key e');
    if (n.length < 256) throw new Error('RSA key too short');
    return { alg: -257, jwk: { kty: 'RSA', n: b64u(n), e: b64u(e), alg: 'RS256', ext: true } };
  }
  throw new Error('This kind of passkey is not supported');
}

/** ECDSA signatures arrive DER encoded; Web Crypto wants r and s side by side, 32 bytes each. */
function derToRaw(der: Uint8Array): Uint8Array {
  let p = 0;
  const take = () => { if (p >= der.length) throw new Error('Signature too short'); return der[p++]; };
  if (take() !== 0x30) throw new Error('Signature is not DER');
  let len = take();
  if (len & 0x80) { const n = len & 0x7f; len = 0; for (let i = 0; i < n; i++) len = len * 256 + take(); }
  const int = () => {
    if (take() !== 0x02) throw new Error('Signature is not DER');
    const n = take();
    if (p + n > der.length) throw new Error('Signature too short');
    let v = der.slice(p, p + n); p += n;
    while (v.length > 32 && v[0] === 0) v = v.slice(1);
    if (v.length > 32) throw new Error('Signature value too long');
    const out = new Uint8Array(32); out.set(v, 32 - v.length);
    return out;
  };
  const r = int(); const s = int();
  const raw = new Uint8Array(64); raw.set(r, 0); raw.set(s, 32);
  return raw;
}

// ---- Client data ----

export interface ClientData { type: string; challenge: string; origin: string; crossOrigin?: boolean }

export function parseClientData(clientDataJSON: string): ClientData {
  const c = JSON.parse(new TextDecoder().decode(unb64u(clientDataJSON)));
  if (typeof c?.type !== 'string' || typeof c?.challenge !== 'string' || typeof c?.origin !== 'string') throw new Error('Client data is not valid');
  return c;
}

function checkClient(c: ClientData, type: string, challenge: string, origin: string): void {
  if (c.type !== type) throw new Error('Wrong kind of request');
  if (c.challenge !== challenge) throw new Error('Challenge does not match');
  if (c.origin !== origin) throw new Error('Wrong address');
  if (c.crossOrigin) throw new Error('Request came from another site');
}

async function checkAuthData(a: AuthData, rpId: string): Promise<void> {
  if (!same(a.rpIdHash, await sha256(enc.encode(rpId)))) throw new Error('Passkey is for another site');
  if (!(a.flags & FLAG_UP)) throw new Error('No one was present');
  if (!(a.flags & FLAG_UV)) throw new Error('The device did not check your fingerprint, face or screen lock');
}

// ---- The two ceremonies ----

export async function verifyRegistration(o: {
  clientDataJSON: string; attestationObject: string; challenge: string; origin: string; rpId: string;
}): Promise<NewPasskey> {
  checkClient(parseClientData(o.clientDataJSON), 'webauthn.create', o.challenge, o.origin);
  const { value } = cborDecode(unb64u(o.attestationObject));
  if (!(value instanceof Map)) throw new Error('Attestation is not a map');
  const auth = parseAuthData(bytes(value.get('authData'), 'Authenticator data'));
  await checkAuthData(auth, o.rpId);
  if (!auth.credId || !auth.coseKey) throw new Error('No new passkey in the reply');
  const { alg, jwk } = coseToJwk(auth.coseKey);
  // Make sure the key imports now, not at the first sign-in.
  await importKey(alg, jwk);
  return { id: b64u(auth.credId), alg, jwk, signCount: auth.signCount };
}

function importKey(alg: number, jwk: JsonWebKey): Promise<CryptoKey> {
  return alg === -7
    ? crypto.subtle.importKey('jwk', jwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify'])
    : crypto.subtle.importKey('jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
}

/** Returns the new signature counter. Throws when anything does not match. */
export async function verifyAssertion(o: {
  passkey: StoredPasskey; clientDataJSON: string; authenticatorData: string; signature: string;
  challenge: string; origin: string; rpId: string;
}): Promise<number> {
  checkClient(parseClientData(o.clientDataJSON), 'webauthn.get', o.challenge, o.origin);
  const authBytes = unb64u(o.authenticatorData);
  const auth = parseAuthData(authBytes);
  await checkAuthData(auth, o.rpId);
  const clientHash = await sha256(unb64u(o.clientDataJSON));
  const signed = new Uint8Array(authBytes.length + 32);
  signed.set(authBytes, 0); signed.set(clientHash, authBytes.length);
  const key = await importKey(o.passkey.alg, JSON.parse(o.passkey.public_key));
  const sig = unb64u(o.signature);
  const ok = o.passkey.alg === -7
    ? await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key, derToRaw(sig), signed)
    : await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, sig, signed);
  if (!ok) throw new Error('Signature does not match');
  // Synced passkeys (Google Password Manager) always send 0. A device that counts must go up,
  // or the passkey may have been copied.
  if ((auth.signCount || o.passkey.sign_count) && auth.signCount <= o.passkey.sign_count) throw new Error('Passkey counter went back');
  return auth.signCount;
}
