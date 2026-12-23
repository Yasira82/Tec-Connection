import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SignJWT, UnsecuredJWT } from 'jose';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { APP_SOURCE } from '@/lib/app-source';
import { ACCESS_COOKIE } from '@/lib/session-refresh';
import { gatewayCredentials, verifiedSession } from '@/lib/auth/verified-session';

const SECRET = 'a-test-secret-of-at-least-32-characters';
const own = ACCESS_COOKIE.startsWith('__Host-');

const sign = (claims: Record<string, unknown>, { secret = SECRET, exp = '1h', aud }: { secret?: string; exp?: string; aud?: string } = {}) => {
  const jwt = new SignJWT(claims).setProtectedHeader({ alg: 'HS256' }).setIssuedAt().setExpirationTime(exp);
  const audience = aud ?? (own ? APP_SOURCE : undefined);
  return (audience ? jwt.setAudience(audience) : jwt).sign(new TextEncoder().encode(secret));
};
const jar = (values: Record<string, string>) => ({
  get: (name: string) => (name in values ? { value: values[name]! } : undefined),
});
const alice = { sub: 'user-alice', pi_username: 'alice' };

beforeEach(() => { vi.stubEnv('JWT_SECRET', SECRET); vi.stubEnv('INTERNAL_SECRET', 'the-key'); });
afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

describe('verifiedSession', () => {
  it('is the person in the signed token', async () => {
    const token = await sign(alice);
    expect(await verifiedSession(jar({ [ACCESS_COOKIE]: token }))).toEqual({ id: 'user-alice', username: 'alice', token });
  });

  it('takes no word from any other cookie', async () => {
    const other = JSON.stringify({ id: 'user-bob', piUsername: 'bob' });
    expect(await verifiedSession(jar({ tec_user: other }))).toBeNull();
    const token = await sign(alice);
    expect(await verifiedSession(jar({ tec_user: other, [ACCESS_COOKIE]: token }))).toMatchObject({ id: 'user-alice', username: 'alice' });
  });

  it('is nobody for a token this platform did not sign, or an ended one', async () => {
    for (const token of [
      'not-a-token',
      new UnsecuredJWT(alice).setExpirationTime('1h').encode(),
      await sign(alice, { secret: 'another-secret-of-at-least-32-characters' }),
      await sign(alice, { exp: '-1m' }),
      await sign({ pi_username: 'alice' }),
      await sign(alice, { aud: 'some-other-app' }),
    ]) expect(await verifiedSession(jar({ [ACCESS_COOKIE]: token })), token).toBeNull();
  });

  it('has no username when the token has none, and does not guess one', async () => {
    expect(await verifiedSession(jar({ [ACCESS_COOKIE]: await sign({ sub: 'u' }) }))).toMatchObject({ id: 'u', username: null });
  });

  it('is nobody, and says so in the log, when the server cannot check a token', async () => {
    vi.stubEnv('JWT_SECRET', '');
    const said = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await verifiedSession(jar({ [ACCESS_COOKIE]: await sign(alice) }))).toBeNull();
    expect(JSON.stringify(said.mock.calls)).toContain('auth.verified_session_not_configured');
  });
});

describe('gatewayCredentials', () => {
  it('a person\'s call carries their token and never the internal key', () => {
    expect(gatewayCredentials({ id: 'u', username: 'alice', token: 'T' })).toEqual({ Authorization: 'Bearer T' });
  });
  it('a call about nobody carries the internal key alone', () => {
    expect(gatewayCredentials(null)).toEqual({ 'x-internal-key': 'the-key' });
    vi.stubEnv('INTERNAL_SECRET', '');
    expect(gatewayCredentials(null)).toEqual({});
  });
});

// Holds the rule for every file, the ones written next year included.
describe('who is signed in comes from the token', () => {
  // These read the cookie to show, renew or report it, or send a copy the gateway replaces.
  const ALLOWED = [
    /^src\/app\/api\/auth\//, /^src\/lib\/auth\//, /^src\/lib-client\//, /^src\/middleware\.ts$/,
    /^src\/lib\/session-refresh\.ts$/, /^src\/app\/api\/bff\/pioneer\/arrived\//, /^src\/app\/api\/bff\/payment\/create\//,
  ];
  const sources = (dir: string): string[] => readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return name === '__tests__' ? [] : sources(path);
    return /\.tsx?$/.test(name) && !/\.test\./.test(name) ? [path.split('\\').join('/')] : [];
  });

  it('no route or page asks the user cookie who is there', () => {
    const reads = /\.get\(\s*(['"]tec_user['"]|COOKIE\.user)\s*\)/;
    expect(sources('src').filter((f) => !ALLOWED.some((a) => a.test(f)) && reads.test(readFileSync(f, 'utf8')))).toEqual([]);
  });
});
