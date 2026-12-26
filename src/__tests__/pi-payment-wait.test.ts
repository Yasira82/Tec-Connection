/**
 * The 90 second wait covers one thing: the Pi wallet did not open.
 *
 * It used to keep running with the wallet open. Someone who took longer than that was told the wallet had not opened and
 * to try again, while the payment on their screen could still go through.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createU2APayment, PI_WALLET_DID_NOT_OPEN, APPROVAL_TOO_SLOW, APPROVAL_WAIT_MS } from '../lib/pi-payment';
import { piSession } from '../lib/pi/pi-session';

type Callbacks = {
  onReadyForServerApproval: (id: string) => Promise<void>;
  onReadyForServerCompletion: (id: string, txid: string) => Promise<void>;
  onCancel: () => void;
};
const w = window as unknown as { Pi?: unknown };
let cb: Callbacks;
let server: ReturnType<typeof vi.fn>;
const asked = (path: string) => server.mock.calls.filter(([url]) => url === `/api/bff/payment/${path}`).length;

beforeEach(() => {
  vi.useFakeTimers();
  sessionStorage.clear();
  piSession.reset();
  piSession.markAuthenticated();
  server = vi.fn(async () => Response.json({ success: true }));
  vi.stubGlobal('fetch', server);
  w.Pi = { init: vi.fn(), authenticate: vi.fn(), createPayment: (_d: unknown, c: Callbacks) => { cb = c; } };
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); delete w.Pi; });

const start = async () => {
  const done = vi.fn();
  void createU2APayment(10, 'Pro', {}, 'pay-1').then(done);
  await vi.advanceTimersByTimeAsync(0);
  return done;
};

describe('the 90 second wait', () => {
  it('stops once the wallet is open: a slow payer is never told to try again, and the payment completes', async () => {
    const done = await start();
    await cb.onReadyForServerApproval('pi-1');
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(done).not.toHaveBeenCalled();
    await cb.onReadyForServerCompletion('pi-1', 'tx-1');
    await vi.advanceTimersByTimeAsync(0);
    expect(done).toHaveBeenCalledExactlyOnceWith({ status: 'completed', success: true, paymentId: 'pay-1', txid: 'tx-1', stage: 'completing' });
  });
  it('a wallet that is closed still ends the payment', async () => {
    const done = await start();
    await cb.onReadyForServerApproval('pi-1');
    cb.onCancel();
    await vi.advanceTimersByTimeAsync(0);
    expect(done).toHaveBeenCalledWith({ status: 'cancelled', success: false, stage: 'approved' });
  });
  it('still says so when the wallet never opened', async () => {
    const done = await start();
    await vi.advanceTimersByTimeAsync(90_000);
    expect(done).toHaveBeenCalledWith({ status: 'error', success: false, message: PI_WALLET_DID_NOT_OPEN, stage: 'opening_pi' });
  });
  it('a wallet that opens after that message is not approved, so it cannot take a payment', async () => {
    await start();
    await vi.advanceTimersByTimeAsync(90_000);
    await cb.onReadyForServerApproval('pi-1');
    expect(asked('approve')).toBe(0);
  });
  it('Pi answering the sign-in after that message does not open the wallet behind it', async () => {
    piSession.reset();
    let signIn: (r: unknown) => void = () => undefined;
    const createPayment = vi.fn();
    w.Pi = { init: vi.fn(), authenticate: () => new Promise((resolve) => { signIn = resolve; }), createPayment };
    const done = await start();
    await vi.advanceTimersByTimeAsync(90_000);
    expect(done).toHaveBeenCalledTimes(1);
    signIn({ accessToken: 'pi-token', user: { username: 'alice' } });
    await vi.advanceTimersByTimeAsync(0);
    expect(createPayment).not.toHaveBeenCalled();
  });
  it('Pi asking twice for the same approval still reaches the server while the payment runs', async () => {
    await start();
    await cb.onReadyForServerApproval('pi-1');
    await cb.onReadyForServerApproval('pi-1');
    expect(asked('approve')).toBe(2);
  });
});

describe('the wait for our own approval', () => {
  const never = () => new Promise<Response>(() => undefined);
  const refused = async () => Response.json({ error: 'conflict' }, { status: 409 });

  it('ends when the approval request never comes back, and does not blame the wallet', async () => {
    server.mockImplementation(never);
    const done = await start();
    void cb.onReadyForServerApproval('pi-1');
    await vi.advanceTimersByTimeAsync(APPROVAL_WAIT_MS - 1);
    expect(done).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(done).toHaveBeenCalledExactlyOnceWith({ status: 'error', success: false, message: APPROVAL_TOO_SLOW, stage: 'approving' });
    expect(APPROVAL_TOO_SLOW).not.toBe(PI_WALLET_DID_NOT_OPEN);
  });
  it('is one wait: Pi asking again does not start it over', async () => {
    server.mockImplementation(never);
    const done = await start();
    void cb.onReadyForServerApproval('pi-1');
    await vi.advanceTimersByTimeAsync(APPROVAL_WAIT_MS - 1);
    void cb.onReadyForServerApproval('pi-1');
    await vi.advanceTimersByTimeAsync(1);
    expect(done).toHaveBeenCalledTimes(1);
  });
  it('is over when the second request gets through, even if the first never does', async () => {
    server.mockImplementationOnce(never);
    const done = await start();
    void cb.onReadyForServerApproval('pi-1');
    await cb.onReadyForServerApproval('pi-1');
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(done).not.toHaveBeenCalled();
  });
  it('a refused repeat never ends a payment that is already approved', async () => {
    const done = await start();
    await cb.onReadyForServerApproval('pi-1');
    server.mockImplementationOnce(refused);
    await cb.onReadyForServerApproval('pi-1');
    server.mockImplementationOnce(async () => { throw new Error('offline'); });
    await cb.onReadyForServerApproval('pi-1');
    await vi.advanceTimersByTimeAsync(0);
    expect(done).not.toHaveBeenCalled();
  });
  /** Two approval requests on the way at once; each is answered by hand, in any order. */
  const twoAtOnce = async () => {
    const answers: Array<{ ok: () => void; no: () => void; lost: () => void }> = [];
    server.mockImplementation(() => new Promise<Response>((resolve, reject) => answers.push({
      ok:   () => resolve(Response.json({ success: true })),
      no:   () => resolve(Response.json({ error: 'conflict' }, { status: 409 })),
      lost: () => reject(new Error('offline')),
    })));
    const done = await start();
    void cb.onReadyForServerApproval('pi-1');
    void cb.onReadyForServerApproval('pi-1');
    const [first, second] = answers;
    if (!first || !second) throw new Error('expected two requests');
    return { done, first, second, tick: () => vi.advanceTimersByTimeAsync(0) };
  };
  it.each(['no', 'lost'] as const)('a repeat that fails (%s) while the first is still on its way does not end it', async (how) => {
    const { done, first, second, tick } = await twoAtOnce();
    second[how](); await tick();
    expect(done).not.toHaveBeenCalled();
    first.ok(); await tick();
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(done).not.toHaveBeenCalled();
    server.mockImplementation(async () => Response.json({ success: true }));
    await cb.onReadyForServerCompletion('pi-1', 'tx-1');
    await tick();
    expect(done).toHaveBeenCalledExactlyOnceWith({ status: 'completed', success: true, paymentId: 'pay-1', txid: 'tx-1', stage: 'completing' });
  });
  it('ends at the last one when every request fails, not at the first', async () => {
    const { done, first, second, tick } = await twoAtOnce();
    first.lost(); await tick();
    expect(done).not.toHaveBeenCalled();
    second.no(); await tick();
    expect(done).toHaveBeenCalledExactlyOnceWith({ status: 'error', success: false, message: 'conflict', stage: 'approving' });
  });
  it('one that failed and one that never comes back still end with the wait', async () => {
    const { done, first, tick } = await twoAtOnce();
    first.no(); await tick();
    await vi.advanceTimersByTimeAsync(APPROVAL_WAIT_MS);
    expect(done).toHaveBeenCalledExactlyOnceWith({ status: 'error', success: false, message: APPROVAL_TOO_SLOW, stage: 'approving' });
  });
  it('a refused first approval still ends it', async () => {
    server.mockImplementation(refused);
    const done = await start();
    await cb.onReadyForServerApproval('pi-1');
    await vi.advanceTimersByTimeAsync(0);
    expect(done).toHaveBeenCalledWith({ status: 'error', success: false, message: 'conflict', stage: 'approving' });
  });
  it('a payment that went through after all is still reported to the server', async () => {
    server.mockImplementationOnce(never);
    await start();
    void cb.onReadyForServerApproval('pi-1');
    await vi.advanceTimersByTimeAsync(APPROVAL_WAIT_MS);
    await cb.onReadyForServerCompletion('pi-1', 'tx-1');
    expect(asked('complete')).toBe(1);
  });
});
