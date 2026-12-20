// Partner webhooks (v1.80.0, docs/features/partners/partner-api.md): the change
// feed pushed to a partner's own server, so it needn't poll.
//
// - One webhook per partner. Its secret is shown once, stored encrypted
//   (lib/aiKeys.ts, bound to the partner) and used to sign each delivery:
//   ASOP-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<body>")>.
// - A delivery is the next changes after the webhook's deliveredSeq, in order,
//   at most PARTNER_WEBHOOK_BATCH. 2xx moves deliveredSeq on; anything else is
//   retried on PARTNER_WEBHOOK_RETRY_MS, then the webhook is switched off (the
//   partner can still pull /changes; the host's admins switch it back on).
// - Deliveries only reach public addresses: https, the host name looked up
//   once and every address checked (isBlockedAddress), the request pinned to
//   the checked address, no redirects, 5 s timeout, the answer's body ignored.

import crypto from 'node:crypto';
import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import { PARTNER_WEBHOOK_BATCH, PARTNER_WEBHOOK_RETRY_MS, isBlockedAddress, type PartnerChangeDto } from '@dem/shared';
import { prisma } from './prisma.js';
import { decryptAiKey, encryptAiKey } from './aiKeys.js';
import { partnerChangesAfter } from './partnerChanges.js';

const TIMEOUT_MS = 5_000;
const binding = (partnerId: string) => `partner-webhook:${partnerId}`;

/** Loopback http addresses for the API tests' fake partner server. Never in production. */
const allowLocal = () => process.env.NODE_ENV === 'test' && process.env.PARTNER_WEBHOOK_ALLOW_LOCAL === 'on';

export function newWebhookSecret(): string {
  return `whsec_${crypto.randomBytes(32).toString('base64url')}`;
}

export const encryptWebhookSecret = (secret: string, partnerId: string) => encryptAiKey(secret, binding(partnerId));

/** The signature header for one delivery body. Partners recompute it with their copy of the secret. */
export function signDelivery(secret: string, body: string, t: number): string {
  const v1 = crypto.createHmac('sha256', secret).update(`${t}.${body}`, 'utf8').digest('hex');
  return `t=${t},v1=${v1}`;
}

/** Looks the host up and refuses any private or reserved address (all of them, so a mixed answer can't slip one through). */
async function publicAddress(hostname: string): Promise<{ address: string; family: number }> {
  const host = hostname.replace(/^\[|\]$/g, '');
  const found = await dns.promises.lookup(host, { all: true, verbatim: true });
  if (!found.length) throw new Error('the address has no IP');
  if (!allowLocal() && found.some((a) => isBlockedAddress(a.address))) throw new Error('the address is not public');
  return found[0]!;
}

/** Sends one delivery. Resolves with the status code, or rejects with why it didn't get one. */
export async function postDelivery(url: string, body: string, headers: Record<string, string>): Promise<number> {
  const u = new URL(url);
  const local = allowLocal() && u.protocol === 'http:';
  if (u.protocol !== 'https:' && !local) throw new Error('only https addresses');
  const target = await publicAddress(u.hostname);
  const mod = local ? http : https;
  return new Promise<number>((resolve, reject) => {
    const req = mod.request(
      {
        protocol: u.protocol,
        hostname: u.hostname,
        port: u.port || undefined,
        path: `${u.pathname}${u.search}`,
        method: 'POST',
        // Pinned to the address checked above (no second lookup to rebind).
        lookup: (_h: string, _o: unknown, cb: (err: Error | null, address: string, family: number) => void) =>
          cb(null, target.address, target.family),
        headers: { ...headers, 'Content-Length': Buffer.byteLength(body).toString() },
        timeout: TIMEOUT_MS,
      },
      (res) => {
        res.resume(); // the body is ignored
        resolve(res.statusCode ?? 0);
      },
    );
    req.on('timeout', () => req.destroy(new Error(`no answer in ${TIMEOUT_MS / 1000} s`)));
    req.on('error', reject);
    req.end(body);
  });
}

type Hook = Awaited<ReturnType<typeof prisma.partnerWebhook.findMany>>[number];

/** One delivery attempt for one webhook: the changes it hasn't had yet. True when something was sent. */
export async function deliverWebhook(hook: Hook, now = Date.now()): Promise<boolean> {
  const page = await partnerChangesAfter(hook.partnerId, hook.deliveredSeq, PARTNER_WEBHOOK_BATCH);
  // A cursor that fell behind the kept feed: start from what's kept (the partner resyncs from /events if it cares).
  const changes: PartnerChangeDto[] =
    page === 'expired'
      ? ((await partnerChangesAfter(hook.partnerId, 0, PARTNER_WEBHOOK_BATCH)) as { changes: PartnerChangeDto[] })
          .changes
      : page.changes;
  if (!changes.length) return false;

  const last = changes[changes.length - 1]!.seq;
  const secret = decryptAiKey(hook.secretCipher, binding(hook.partnerId));
  if (!secret) {
    await prisma.partnerWebhook.update({
      where: { id: hook.id },
      data: {
        active: false,
        disabledAt: new Date(now),
        lastError: "The webhook's secret can't be read: make a new one",
      },
    });
    return false;
  }
  const deliveryId = `${hook.id}:${last}`;
  const body = JSON.stringify({ deliveryId, changes });
  const t = Math.floor(now / 1000);
  let error: string | null = null;
  try {
    const status = await postDelivery(hook.url, body, {
      'Content-Type': 'application/json',
      'User-Agent': 'ASOP-Partner-Webhooks/1',
      'ASOP-Delivery-Id': deliveryId,
      'ASOP-Signature': signDelivery(secret, body, t),
    });
    if (status < 200 || status >= 300) error = `answered ${status}`;
  } catch (err) {
    error = (err as Error).message.slice(0, 200);
  }

  if (!error) {
    await prisma.partnerWebhook.update({
      where: { id: hook.id },
      data: {
        deliveredSeq: last,
        failures: 0,
        nextAttemptAt: new Date(now),
        lastSuccessAt: new Date(now),
        lastError: null,
      },
    });
    return true;
  }
  const failures = hook.failures + 1;
  const wait = PARTNER_WEBHOOK_RETRY_MS[failures - 1];
  await prisma.partnerWebhook.update({
    where: { id: hook.id },
    data:
      wait === undefined
        ? { failures, active: false, disabledAt: new Date(now), lastError: error }
        : { failures, nextAttemptAt: new Date(now + wait), lastError: error },
  });
  if (wait === undefined) console.warn(`[partner] webhook ${hook.id} switched off after ${failures} failed deliveries`);
  return true;
}

let running = false;

/** Delivers to every webhook that is due, one at a time. */
export async function deliverDueWebhooks(now = Date.now()): Promise<void> {
  if (running) return;
  running = true;
  try {
    const due = await prisma.partnerWebhook.findMany({
      where: { active: true, nextAttemptAt: { lte: new Date(now) }, partner: { status: 'ACTIVE' } },
      take: 100,
    });
    for (const hook of due) {
      try {
        await deliverWebhook(hook, now);
      } catch (err) {
        console.warn(`[partner] webhook ${hook.id} delivery failed:`, err);
      }
    }
  } finally {
    running = false;
  }
}

let timer: ReturnType<typeof setInterval> | null = null;

/** Checks for due deliveries every few seconds. */
export function startPartnerWebhooks(everyMs = 5_000): void {
  if (timer) return;
  timer = setInterval(() => void deliverDueWebhooks(), everyMs);
  timer.unref();
}

export function stopPartnerWebhooks(): void {
  if (timer) clearInterval(timer);
  timer = null;
}
