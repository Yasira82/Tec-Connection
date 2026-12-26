// Canonical Pi payment client for a TEC app (ADR-007 dual-mode, ADR-009 contract).
//
// Usage in a buy handler — ALWAYS keep the ADR-007 hub-navigation guard:
//
//   const isHubNavigation = () =>
//     document.referrer.toLowerCase().includes('hub.tecosystem.app');
//
//   if (isHubNavigation() || !(window as any).Pi || !piReady) {
//     redirectToHubPayment(...);   // Mode 1: Hub modal
//     return;
//   }
//   const internalId = await createPaymentRecord(amount, itemId, memo);   // Mode 2
//   if (!internalId) return;
//   const result = await createU2APayment(amount, memo, { item_id: itemId }, internalId);

const getCsrfToken = (): string =>
  typeof document === 'undefined' ? '' :
  document.cookie.match(/(?:^|;\s*)tec_csrf=([^;]*)/)?.[1] ?? '';

const getToken = (): string | null =>
  typeof document === 'undefined' ? null :
  document.cookie.match(/(?:^|;\s*)tec_access_token=([^;]*)/)?.[1] ?? null;

/**
 * Where a Mode-2 payment had got to when it ended.
 *
 * The button used to say "Confirm in Pi…" for the whole of `Pi.authenticate` AND
 * `Pi.createPayment`, and NEITHER of those tells the server anything until the
 * SDK calls back. So when a payment stalled there was no way — from the browser,
 * from the Vercel log or from the payment-service log — to tell which of the two
 * it was sitting in. This names it.
 */
export type PaymentStage =
  | 'authenticating'  // Pi.authenticate called, no callback yet
  | 'authenticated'   // it returned; about to open the payment
  | 'opening_pi'      // Pi.createPayment called, waiting for the SDK's first callback
  | 'approving'       // onReadyForServerApproval fired — our approve is in flight
  | 'approved'        // approve accepted; waiting for the Pi user to confirm
  | 'completing';     // onReadyForServerCompletion fired

export interface PaymentResult {
  status:     'completed' | 'cancelled' | 'error';
  success:    boolean;
  paymentId?: string;
  txid?:      string;
  message?:   string;
  /** The last stage reached. Diagnostic — carried on EVERY outcome, not just failures. */
  stage?:     PaymentStage;
}

// APP_SOURCE slug — payment-service resolves PI_API_KEY_CONNECTION from this (C-12 §11).
import { APP_SOURCE } from './app-source';
import { hubPaymentOrigin, isHubReferrer } from '@/lib/pi-network';
import { piSession } from '@/lib/pi/pi-session';
import { PiRuntime } from '@/lib/pi/PiRuntime';

// Resolve the Hub URL defensively (template fix, propagated 2026-11-11): a misconfigured
// env — the literal placeholder `C_HUB_URL`, or an empty string — must NEVER become the
// redirect target; it produced `C_HUB_URL/hub` → 404 (the July 2026 System incident).
const HUB_FALLBACK = 'https://hub.tecosystem.app';
const HUB_URL = (() => {
  const raw = process.env.NEXT_PUBLIC_HUB_URL;
  return raw && /^https?:\/\//i.test(raw) ? raw.replace(/\/+$/, '') : HUB_FALLBACK;
})();

/**
 * ADR-007: true when the user arrived FROM the Hub (Pi session is foreign).
 * Two signals (C-12 §3): the sessionStorage flag persisted by the SSO landing
 * page (the C-123 LAW-2 landing erases the hub referrer via location.replace),
 * with document.referrer as fallback for direct hub→app hops.
 *
 * The referrer test covers BOTH Hub hosts (`isHubReferrer`). It used to name
 * only the Mainnet Hub, so a hop from the Testnet Hub read as standalone and
 * this app called Pi.authenticate() inside a session the Hub owns — which never
 * answers, and shows up only as the 90s payment timeout with the Pi wallet
 * never opening. See pi-network.ts for the full note.
 */
export const isHubNavigation = (): boolean => {
  if (typeof window === 'undefined') return false;
  try {
    if (window.sessionStorage.getItem('__tec_hub_entry') === '1') return true;
  } catch { /* storage unavailable — fall back to referrer */ }
  return isHubReferrer(document.referrer);
};

/** Mode 1 — hand the payment off to the Hub modal. `/hub?pay=1` is LOCKED (C-76/ADR-007). */
export const redirectToHubPayment = (params: {
  amount: number; itemId: string; memo?: string;
}): void => {
  if (typeof window === 'undefined') return;
  const q = new URLSearchParams({
    pay:        '1',
    source:     APP_SOURCE,
    amount:     String(params.amount),
    product_id: params.itemId,
    item:       params.itemId, // back-compat
    // Back to the host the buyer left, not to a build-time constant — one build
    // serves both the Mainnet and the paired Testnet host, and returning a
    // Testnet visitor to the Mainnet origin strands them on a different session.
    return_url: `${window.location.origin}/app`,
    ...(params.memo ? { memo: params.memo } : {}),
  });
  window.location.href = `${hubPaymentOrigin(HUB_URL)}/hub?${q.toString()}`;
};

/** Step 1 — create the payment record in tec-payment-service; returns internal id. */
export const createPaymentRecord = async (
  amount: number, itemId: string, memo: string,
): Promise<string | null> => {
  try {
    const token = getToken();
    if (!token) return null;
    const res = await fetch('/api/bff/payment/create', {
      method: 'POST', credentials: 'include',
      headers: {
        'Content-Type': 'application/json',
        'x-csrf-token': getCsrfToken(),
        Authorization:  `Bearer ${token}`,
      },
      body: JSON.stringify({ amount, memo, metadata: { source: APP_SOURCE, item_id: itemId } }),
    });
    if (!res.ok) return null;
    const data = await res.json();
    return data?.data?.payment?.id ?? data?.data?.id ?? data?.id ?? null;
  } catch { return null; }
};

/**
 * Did this tab arrive through a signed handoff — the Hub grid, the campaign,
 * the Quest? The SSO landing records it (sso-callback). Such a tab is the app's
 * own Pi session (a new tab, no referrer), but Pi Browser does not answer the
 * handshake nobody tapped for there: every grid-opened app timed out at Pro,
 * and the same app opened from Pi's own list paid at once (owner, 2026-10-02).
 */
export const enteredByHandoff = (): boolean => {
  if (typeof window === 'undefined') return false;
  try { return window.sessionStorage.getItem('__tec_handoff_entry') === '1'; }
  catch { return false; }
};

/** Step 2 — run the Pi User-to-App payment (Mode 2 / standalone in Pi Browser). */
export const createU2APayment = async (
  amount: number, memo: string, metadata: Record<string, unknown>, internalId: string,
  /** Called as the flow advances, so a stalled payment says WHERE it stalled. */
  onStage?: (stage: PaymentStage) => void,
): Promise<PaymentResult> => {
  return new Promise(async (resolve) => {
    if (!PiRuntime.isAvailable()) { resolve({ status: 'error', success: false, message: 'Pi SDK not ready' }); return; }
    if ((window as any).__TEC_PI_FOREIGN_SESSION) { resolve({ status: 'error', success: false, message: 'foreign_session' }); return; }

    let settled = false;
    let stage: PaymentStage = 'authenticating';
    // Never let a reporting callback break a payment: this runs on the path that
    // moves real Pi, and a throwing observer must not become a failed purchase.
    const at = (s: PaymentStage) => { stage = s; try { onStage?.(s); } catch { /* observer only */ } };
    // The stage rides on EVERY outcome — cancelled and completed too, not only
    // errors. A success that took the unexpected route is worth seeing as well.
    let asking = 0;   // approval requests that may still go through, or have
    let approval: ReturnType<typeof setTimeout> | undefined;
    const done = (result: PaymentResult) => {
      if (settled) return;
      settled = true; clearTimeout(timer); clearTimeout(approval); resolve({ ...result, stage });
    };
    const timer = setTimeout(() => done({ status: 'error', success: false, message: PI_WALLET_DID_NOT_OPEN }), 90_000);
    at('authenticating');

    const token = getToken();
    const headers: Record<string, string> = { 'Content-Type': 'application/json', 'x-csrf-token': getCsrfToken() };
    if (token) headers['Authorization'] = `Bearer ${token}`;

    // The handshake normally already happened at page load (PiWarmup), so this
    // resolves immediately and the tap goes straight to createPayment. It is a
    // gate, not a second call: if a warm-up is still running this JOINS it —
    // two concurrent Pi.authenticate calls are what Pi Browser answers neither
    // of. See lib/pi/pi-session.ts.
    // In a tab opened through a signed handoff (enteredByHandoff) Pi Browser
    // does not answer the load-time warm-up, and a tap that joined it hung to
    // the 90 s timeout — there the tap starts its own handshake.
    if (!(await piSession.ensureAuth({ fresh: enteredByHandoff() }))) {
      done({ status: 'error', success: false, message: 'Pi auth failed — please try again.' });
      return;
    }
    if (settled) return;   // Pi answered after the wait was over: the wallet must not open behind the message
    at('authenticated');

    try {
      at('opening_pi');
      PiRuntime.createPayment(
        { amount, memo, metadata: { ...metadata, internalId } },
        {
          onReadyForServerApproval: async (piPaymentId: string) => {
            // The visitor was already told this payment ended: without an approval it cannot go through.
            if (settled) return;
            // The wallet is open, so «it did not open» is over. How long the visitor takes in it is theirs.
            clearTimeout(timer);
            // Our own approval has a wait of its own. Pi may ask several times; it is one wait for all of them.
            approval ??= setTimeout(
              () => done({ status: 'error', success: false, message: APPROVAL_TOO_SLOW }), APPROVAL_WAIT_MS);
            // One that fails ends the payment only when none has gone through and none is still on its way.
            const failed = (message: string) => {
              if (asking === 0) done({ status: 'error', success: false, message });
            };
            asking += 1;
            at('approving');
            try {
              const res = await fetch('/api/bff/payment/approve', {
                method: 'POST', credentials: 'include', headers,
                // Pi's token from this app's handshake lets the payment service check
                // that the Pioneer paying is the signed-in account (Tec-core-backend #589).
                body: JSON.stringify({
                  payment_id: internalId, pi_payment_id: piPaymentId,
                  ...(piSession.accessToken ? { pi_access_token: piSession.accessToken } : {}),
                }),
              });
              if (res.ok) { clearTimeout(approval); at('approved'); return; }
              const err = await res.json().catch(() => ({}));
              asking -= 1;
              failed((err as Record<string, unknown>)?.error as string ?? 'Approve failed');
            } catch (err) { asking -= 1; failed(String(err)); }
          },
          onReadyForServerCompletion: async (piPaymentId: string, txid: string) => {
            at('completing');
            try {
              const res  = await fetch('/api/bff/payment/complete', {
                method: 'POST', credentials: 'include', headers,
                body: JSON.stringify({ payment_id: internalId, transaction_id: txid, pi_payment_id: piPaymentId }),
              });
              const data = await res.json().catch(() => ({}));
              done(res.ok
                ? { status: 'completed', success: true, paymentId: internalId, txid }
                : { status: 'error', success: false, message: (data as Record<string, unknown>)?.error as string ?? 'Complete failed' });
            } catch (err) { done({ status: 'error', success: false, message: String(err) }); }
          },
          onCancel: () => done({ status: 'cancelled', success: false }),
          // The SDK is not guaranteed to hand back a real Error — reading
          // `.message` off `undefined` here would throw INSIDE the callback,
          // where nothing catches it, and the payment would hang to the timeout
          // with no message at all: the failure mode this change exists to end.
          onError:  (err?: unknown) => done({
            status: 'error', success: false,
            message: err instanceof Error ? err.message : (err ? String(err) : 'Pi reported an error with no detail.'),
          }),
        },
      );
    } catch (err) {
      done({ status: 'error', success: false, message: err instanceof Error ? err.message : 'Pi payment error — please try again.' });
    }
  });
};

/** Longer than the server's own 30 second limit on the gateway (lib/gateway-fetch.ts), so its answer comes first. */
export const APPROVAL_WAIT_MS = 45_000;

/** The approval may still have reached the server, so this never says that nothing was paid or to pay again at once. */
export const APPROVAL_TOO_SLOW =
  'The payment could not be approved in time. Close the Pi payment screen, and check your plan before you try again.';

/**
 * Shown when Pi never opened the wallet. After several Pi apps in one Pi
 * Browser session Pi stops answering until the browser restarts (owner,
 * 10 Nov 2026) — this names the one fix a person can do.
 */
export const PI_WALLET_DID_NOT_OPEN =
  'The Pi wallet did not open. Close Pi Browser completely, open it again, and try once more.';
