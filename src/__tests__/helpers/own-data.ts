// The one rule every route about a person's own data keeps, run against this app's routes.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NextRequest } from 'next/server';
import { gateway, KEY, request, SECRET, tokenFor } from './signed-in';

type Handler = (req: NextRequest, ctx: { params: Promise<never> }) => Promise<Response>;
export interface OwnRoute {
  name: string;
  load: () => Promise<Handler>;
  method?: string;
  body?: unknown;
  params?: Record<string, string>;
  query?: string;
  /** A signed-out visit gets the public half (200), not a 401. */
  publicHalf?: boolean;
}

export function ownDataRoutes(routes: OwnRoute[], answer: (url: string) => unknown = () => ({ data: {} })) {
  const PEOPLE = ['alice', 'mallory'];
  const run = async (route: OwnRoute, cookies: { token?: string; name?: string }) => {
    const gw = gateway(answer, PEOPLE);
    vi.stubGlobal('fetch', gw.fetch);
    const method = route.method ?? 'GET';
    const handler = await route.load();
    const res = await handler(request(method, cookies, route.body, route.query), { params: Promise.resolve(route.params ?? {}) as Promise<never> });
    return { res, gw };
  };

  beforeEach(() => {
    vi.resetModules();
    vi.stubEnv('API_GATEWAY_URL', 'https://gateway.example');
    vi.stubEnv('INTERNAL_SECRET', KEY);
    vi.stubEnv('JWT_SECRET', SECRET);
    for (const level of ['error', 'warn', 'info'] as const) vi.spyOn(console, level).mockImplementation(() => {});
  });
  afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

  describe.each(routes)('$name', (route) => {
    it('serves the signed-in person their own data', async () => {
      const { res, gw } = await run(route, { token: await tokenFor('alice'), name: 'alice' });
      expect(res.status).toBeLessThan(300);
      expect(gw.naming('alice').length).toBeGreaterThan(0);
      // Each of those calls shows her token, so the service can check the owner itself.
      expect(gw.naming('alice').filter((c) => c.user !== 'alice')).toEqual([]);
    });

    it('needs the session, not the name cookie', async () => {
      for (const token of [undefined, 'x.y.z', await tokenFor('alice', '-1m')]) {
        const { res, gw } = await run(route, { token, name: 'alice' });
        expect(gw.naming('alice'), String(token)).toEqual([]);
        expect(res.status).toBe(route.publicHalf ? 200 : 401);
      }
    });

    it('goes by the session when the name cookie says someone else', async () => {
      const { gw } = await run(route, { token: await tokenFor('mallory'), name: 'alice' });
      expect(gw.naming('alice')).toEqual([]);
      expect(gw.naming('mallory').length).toBeGreaterThan(0);
    });
  });
}
