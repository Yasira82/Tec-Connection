import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { gateway, KEY, request, SECRET, tokenFor, type Cookies } from './helpers/signed-in';

// The moderation routes spend the internal key for the reviewer they let in, so who the
// reviewer is comes from the signed session and nothing else.

const gw = () => { const g = gateway(() => ({ data: { reports: [] } }), []); vi.stubGlobal('fetch', g.fetch); return g; };
const queue = async (cookies: Cookies) =>
  (await import('@/app/api/bff/connection/moderation/queue/route')).GET(request('GET', cookies));
const resolve = async (cookies: Cookies) =>
  (await import('@/app/api/bff/connection/moderation/[id]/resolve/route')).POST(
    request('POST', cookies, { status: 'REVIEWED', resolution: 'ok' }), { params: Promise.resolve({ id: 'r1' }) });

beforeEach(() => {
  vi.resetModules();
  vi.stubEnv('API_GATEWAY_URL', 'https://gateway.example');
  vi.stubEnv('INTERNAL_SECRET', KEY);
  vi.stubEnv('JWT_SECRET', SECRET);
  vi.stubEnv('CONNECTION_MODERATORS', '@Alice');
  for (const level of ['error', 'warn', 'info'] as const) vi.spyOn(console, level).mockImplementation(() => {});
});
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe.each([['queue', queue], ['resolve', resolve]] as const)('moderation %s', (_name, call) => {
  it('opens for a moderator who is signed in', async () => {
    const g = gw();
    expect((await call({ token: await tokenFor('alice'), name: 'alice' })).status).toBe(200);
    expect(g.served).toHaveLength(1);
  });

  it('stays shut without a good session, whatever name the browser shows', async () => {
    const g = gw();
    for (const token of [undefined, 'x.y.z', await tokenFor('alice', '-1m')]) {
      expect((await call({ token, name: 'alice' })).status).toBe(401);
    }
    expect(g.served).toEqual([]);
  });

  it('is not there for anyone else who is signed in', async () => {
    const g = gw();
    expect((await call({ token: await tokenFor('mallory'), name: 'alice' })).status).toBe(404);
    expect(g.served).toEqual([]);
  });
});

it('a decision is recorded under the reviewer of the session', async () => {
  const g = gw();
  await resolve({ token: await tokenFor('alice'), name: 'mallory' });
  expect(g.served[0]!.body).toContain('by @alice');
});
