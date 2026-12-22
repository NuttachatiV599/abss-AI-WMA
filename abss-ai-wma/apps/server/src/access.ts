// Who is asking? Cloudflare Access signs in the person (Google, company email…) and puts a signed JWT in the
// Cf-Access-Jwt-Assertion header of every request it lets through. We check that token ourselves, with
// WebCrypto only (works the same on Workers and Node), so a request that skips Access cannot claim an email.
// https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/validating-json/

export const ACCESS_HEADER = 'cf-access-jwt-assertion';

export interface AccessConfig {
  /** "abss" or "abss.cloudflareaccess.com" (the Zero Trust team domain). */
  teamDomain: string;
  /** Application Audience (AUD) tag of the Access application. */
  aud: string;
}

export interface AccessIdentity { email: string; sub?: string }

export class AuthError extends Error {
  readonly statusCode = 401;
}

interface Jwk extends JsonWebKey { kid?: string }
type Fetch = (url: string) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

const KEYS_TTL_MS = 60 * 60 * 1000;      // Access rotates signing keys every 6 weeks, with overlap
const REFRESH_COOLDOWN_MS = 30 * 1000;   // an unknown kid refetches at most this often

export function issuerOf(teamDomain: string): string {
  const host = teamDomain.trim().replace(/^https?:\/\//, '').replace(/\/.*$/, '');
  return `https://${host.includes('.') ? host : `${host}.cloudflareaccess.com`}`;
}

/** Makes a verifier that keeps the team's public keys in memory between requests. */
export function accessVerifier(config: AccessConfig, deps: { fetch?: Fetch; now?: () => number } = {}) {
  const issuer = issuerOf(config.teamDomain);
  const aud = config.aud.trim();
  const fetchFn: Fetch = deps.fetch ?? ((url) => fetch(url));
  const now = deps.now ?? Date.now;
  let keys = new Map<string, CryptoKey>();
  let fetchedAt = 0;

  async function refresh(): Promise<void> {
    const res = await fetchFn(`${issuer}/cdn-cgi/access/certs`);
    if (!res.ok) throw new Error(`Access certs: HTTP ${res.status}`);
    const body = (await res.json()) as { keys?: Jwk[] };
    const next = new Map<string, CryptoKey>();
    for (const jwk of body.keys ?? []) {
      if (!jwk.kid || jwk.kty !== 'RSA') continue;
      next.set(jwk.kid, await crypto.subtle.importKey('jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']));
    }
    keys = next;
    fetchedAt = now();
  }

  async function keyFor(kid: string): Promise<CryptoKey | undefined> {
    if (now() - fetchedAt > KEYS_TTL_MS || (!keys.has(kid) && now() - fetchedAt > REFRESH_COOLDOWN_MS)) await refresh();
    return keys.get(kid);
  }

  return async function verify(token: string | undefined | null): Promise<AccessIdentity> {
    if (!token) throw new AuthError('ยังไม่ได้เข้าสู่ระบบผ่าน Cloudflare Access');
    const parts = token.split('.');
    if (parts.length !== 3) throw new AuthError('Access token is malformed');
    const [h, p, s] = parts as [string, string, string];
    let header: { alg?: string; kid?: string };
    let claims: { aud?: string | string[]; iss?: string; exp?: number; nbf?: number; email?: string; sub?: string };
    try {
      header = JSON.parse(text(b64url(h)));
      claims = JSON.parse(text(b64url(p)));
    } catch {
      throw new AuthError('Access token is malformed');
    }
    if (header.alg !== 'RS256' || !header.kid) throw new AuthError('Access token: unexpected algorithm');
    const key = await keyFor(header.kid);
    if (!key) throw new AuthError('Access token: unknown signing key');
    const ok = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, b64url(s), new TextEncoder().encode(`${h}.${p}`));
    if (!ok) throw new AuthError('Access token: bad signature');

    const seconds = now() / 1000;
    const leeway = 60;
    if (claims.iss !== issuer) throw new AuthError('Access token: wrong issuer');
    if (!(Array.isArray(claims.aud) ? claims.aud : [claims.aud]).includes(aud)) throw new AuthError('Access token: wrong audience');
    if (typeof claims.exp !== 'number' || claims.exp + leeway < seconds) throw new AuthError('Access token: expired');
    if (typeof claims.nbf === 'number' && claims.nbf - leeway > seconds) throw new AuthError('Access token: not valid yet');
    // service tokens carry no email: the app is for people
    if (!claims.email) throw new AuthError('Access token has no email');
    return { email: claims.email.trim().toLowerCase(), sub: claims.sub };
  };
}

function b64url(s: string): Uint8Array<ArrayBuffer> {
  const bin = atob(s.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (s.length % 4)) % 4));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes);
