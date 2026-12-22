// For tests: cookies of a session, and a gateway that decides who is asking the way the real one does
// (tec-core-backend: jwt-auth.ts, then the service's owner check).
import { jwtVerify, SignJWT } from 'jose';
import { NextRequest } from 'next/server';
import { APP_SOURCE } from '@/lib/app-source';
import { ACCESS_COOKIE } from '@/lib/session-refresh';

export const SECRET = 'a-test-secret-of-at-least-32-characters';
export const KEY = 'the-internal-key';
const encoded = new TextEncoder().encode(SECRET);

/** An access token for this person, as auth-service signs one. */
export function tokenFor(username: string, exp = '1h'): Promise<string> {
  const jwt = new SignJWT({ sub: `id-${username}`, pi_username: username })
    .setProtectedHeader({ alg: 'HS256' }).setIssuedAt().setExpirationTime(exp);
  return (ACCESS_COOKIE.startsWith('__Host-') ? jwt.setAudience(APP_SOURCE) : jwt).sign(encoded);
}

/** What the name cookie holds. The screens show it; no route may act on it. */
export const nameCookie = (username: string): string => JSON.stringify({ id: `id-${username}`, piUsername: username });

export interface Cookies { token?: string; name?: string }

export function request(method: string, cookies: Cookies, body?: unknown, query = ''): NextRequest {
  const req = new NextRequest(`https://app.example/api${query}`, {
    method,
    headers: { 'content-type': 'application/json' },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  // Not a `cookie` header: the test DOM's Request drops it.
  if (cookies.token) req.cookies.set(ACCESS_COOKIE, cookies.token);
  if (cookies.name) req.cookies.set('tec_user', nameCookie(cookies.name));
  return req;
}

export interface Served { method: string; url: string; body: string; caller: 'service' | 'user'; user: string | null }

/**
 * Stands in for `fetch`. `served` holds the calls a service would have answered. A call that carries
 * the internal key is a service's and is believed; any other must carry a good token, and may name
 * nobody but the person in it.
 */
export function gateway(answer: (url: string) => unknown, people: string[]) {
  const served: Served[] = [];
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  const fetch = async (input: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
    const url = String(input instanceof Request ? input.url : input);
    const headers = new Headers(init.headers);
    const bearer = /^Bearer (\S+)$/.exec(headers.get('authorization') ?? '')?.[1];
    let user: string | null = null;
    if (bearer) {
      try { user = String((await jwtVerify(bearer, encoded, { algorithms: ['HS256'] })).payload.pi_username); } catch { /* nobody */ }
    }
    const service = headers.get('x-internal-key') === KEY;
    if (!service && !user) return json({ error: { code: 'UNAUTHORIZED' } }, 401);
    const said = `${url} ${String(init.body ?? '')}`;
    if (!service && people.some((p) => p !== user && said.includes(p))) return json({ message: 'You can only act on your own data' }, 403);
    served.push({ method: init.method ?? 'GET', url, body: String(init.body ?? ''), caller: service ? 'service' : 'user', user });
    return json(answer(url));
  };
  return { fetch, served, naming: (person: string) => served.filter((c) => `${c.url} ${c.body}`.includes(person)) };
}
