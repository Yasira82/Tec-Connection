import { jwtVerify } from 'jose';
import { APP_SOURCE } from '@/lib/app-source';
import { ACCESS_COOKIE } from '@/lib/session-refresh';
import { log } from '@/lib/observability/logger';

/**
 * Who is signed in, for a BFF route or a server page: the id and the Pi username of the
 * access token, after its signature is checked. The `_user` cookie is a copy the screens
 * use to show a name; it never says whose data to read or change (P6).
 *
 * `null` → nobody: answer as for a signed-out visit (401, or the public half of a page).
 * An expired token is nobody too; the middleware renews it before a BFF route runs (C-123 §4).
 */
export interface VerifiedSession {
  /** auth-service's user id (`sub`). */
  id: string;
  /** The Pi username, the owner key of the domain services. `null` when the token has none. */
  username: string | null;
  token: string;
}

/** `req.cookies`, or `await cookies()` in a server page. */
interface CookieJar { get(name: string): { value: string } | undefined }

export async function verifiedSession(jar: CookieJar): Promise<VerifiedSession | null> {
  const token = jar.get(ACCESS_COOKIE)?.value;
  if (!token) return null;

  const secret = process.env.JWT_SECRET;
  if (!secret) {
    log.error('auth.verified_session_not_configured', {});
    return null;
  }

  try {
    const { payload } = await jwtVerify(token, new TextEncoder().encode(secret), { algorithms: ['HS256'] });
    // A token made for one app is not good in another. An app on its own cookies takes no
    // other kind (C-123 §2.1); the shared session's token names no app.
    const own = ACCESS_COOKIE.startsWith('__Host-');
    if ((own || payload.aud !== undefined) && payload.aud !== APP_SOURCE) return null;

    const id = payload.sub?.trim();
    if (!id) return null;
    const name = payload.pi_username;
    return { id, username: typeof name === 'string' && name.trim() ? name.trim() : null, token };
  } catch {
    return null;
  }
}

/**
 * What a gateway call shows to say who is asking.
 *
 *   a session → the person's own token and NOT the internal key. The gateway then marks the
 *               call as that user's, and the service itself checks that the owner it names is
 *               the owner in the token. Use it for everything about the person's own data.
 *   null      → the internal key: this server asking for what is public, naming nobody.
 */
export function gatewayCredentials(session: VerifiedSession | null): Record<string, string> {
  if (session) return { Authorization: `Bearer ${session.token}` };
  const key = process.env.INTERNAL_SECRET;
  return key ? { 'x-internal-key': key } : {};
}
