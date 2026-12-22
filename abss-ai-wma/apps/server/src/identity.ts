// Turns a request into an email, the same way on Workers and Node:
//   ACCESS_TEAM_DOMAIN + ACCESS_AUD set → the Cloudflare Access JWT must verify (production)
//   otherwise AWM_DEV_EMAIL set         → local development: that email, or the x-dev-email header to try other people
//   neither                             → every request is refused (fail closed)

import type { Context } from 'hono';
import { ACCESS_HEADER, AuthError, accessVerifier } from './access.ts';

export interface AuthEnv {
  ACCESS_TEAM_DOMAIN?: string;
  ACCESS_AUD?: string;
  AWM_DEV_EMAIL?: string;
}

/** Who is making this request (a lower-case email), or throws a 401. */
export type Identify = (c: Context) => Promise<string>;

export const LOGOUT_PATH = '/cdn-cgi/access/logout';

const verifiers = new Map<string, ReturnType<typeof accessVerifier>>();

export function identityFromEnv(env: AuthEnv): Identify {
  const team = env.ACCESS_TEAM_DOMAIN?.trim();
  const aud = env.ACCESS_AUD?.trim();
  if (team && aud) {
    const key = `${team}|${aud}`;
    let verify = verifiers.get(key);
    if (!verify) verifiers.set(key, verify = accessVerifier({ teamDomain: team, aud }));
    return async (c) => (await verify(c.req.header(ACCESS_HEADER))).email;
  }
  const dev = env.AWM_DEV_EMAIL?.trim();
  if (dev) return async (c) => (c.req.header('x-dev-email') ?? dev).trim().toLowerCase();
  return async () => {
    throw new AuthError('login is not configured: set ACCESS_TEAM_DOMAIN and ACCESS_AUD');
  };
}
