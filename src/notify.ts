import type { WorkerEnv } from "../alchemy.run.ts";
import { HOME, PRIORITY } from "./config.ts";
import type { Job } from "./types.ts";

/**
 * Pushover priority. 0 = normal (respects your Pushover quiet hours). 1 = high: always sounds, even
 * during quiet hours. 2 = emergency: repeats every 30s until you acknowledge it in the app (1h max).
 */
export type Priority = 0 | 1 | 2;

/**
 * Every outbound alert is a message on the `notify` Queue instead of a direct send, so a Pushover
 * or email hiccup is retried instead of lost. One push per job (tap opens its apply page), one email
 * per batch.
 */
export interface NotifyMessage {
  kind: "push" | "email";
  /** Push title / email subject. */
  title: string;
  /** Push message / email plain text. */
  body: string;
  /** Email HTML (falls back to `body`). */
  html?: string;
  /** Push link; the dashboard when omitted. */
  url?: string;
  urlTitle?: string;
  priority: Priority;
  /** Queues deliver at least once; a key already in the `sent` table is skipped. */
  dedupeKey: string;
  /**
   * Set for messages to someone who subscribed on the dashboard (not you): who to send to, and the
   * links every subscriber email must carry. These never fall back to your Pushover or inbox.
   */
  subscriber?: { id: number; address: string; unsubscribeUrl?: string };
}

/** A subscriber message gets this many tries, then is dropped (it never uses your alerts' fallbacks). */
const SUBSCRIBER_TRIES = 3;

/** Retry delays for a failed send, by attempt. Alerts are time-critical, so start short. */
const RETRY_DELAYS_S = [10, 30, 60, 120, 300, 600, 900, 1800];

/**
 * A push gets this many tries (now, +10s, +30s). If the last one fails, the same alert goes out by
 * email right away, so a broken Pushover costs under a minute, not an hour of retries.
 */
export const PUSH_TRIES = 3;

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);

const line = (j: Job) => [j.title, j.employer, j.location, j.detail].filter(Boolean).join(" · ");

/** Short stable hash for dedupe keys built from many ids. */
const hash = (s: string) => {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 0x01000193);
  return (h >>> 0).toString(36);
};

/** By job type (PRIORITY in config.ts): 911 EMT jobs are emergencies, FF recruit openings aren't. */
export const priorityOf = (job: Job): Priority => PRIORITY[job.category ?? "emt"];

/** Messages for newly found jobs: one push each (at its job type's priority) plus one summary email. */
export const CATEGORY_LABEL = { emt: "EMT", ff: "FF Recruit" } as const;

const label = (j: Job) => CATEGORY_LABEL[j.category ?? "emt"];

const subjectFor = (jobs: Job[]) => {
  const cats = new Set(jobs.map((j) => j.category ?? "emt"));
  if (jobs.length === 1) {
    const [j] = jobs;
    const noun = j.category === "ff" ? "New firefighter recruit opening" : "New EMT job";
    return `${noun}: ${j.title} - ${j.employer}`;
  }
  const what =
    cats.size > 1
      ? `${jobs.length} new jobs (EMT + FF recruit)`
      : cats.has("ff")
        ? `${jobs.length} new firefighter recruit openings near ${HOME.label}`
        : `${jobs.length} new EMT jobs near ${HOME.label}`;
  return what;
};

/**
 * Messages for newly found jobs: one push each (at its job type's priority) plus one summary email.
 * `claimedAt` goes into the dedupe keys, so a job re-alerted after a 24h absence isn't skipped as a repeat.
 */
export function jobMessages(jobs: Job[], opts: { priority?: (j: Job) => Priority; claimedAt?: number } = {}) {
  if (!jobs.length) return [];
  const priority = opts.priority ?? priorityOf;
  const subject = subjectFor(jobs);
  const keySuffix = opts.claimedAt ? `:${opts.claimedAt}` : "";
  const html = `<div style="font-family:system-ui,sans-serif;max-width:600px">
  <h2 style="margin:0 0 12px">${esc(subject)}</h2>
  ${jobs
    .map(
      (j) => `<div style="padding:12px 0;border-top:1px solid #ddd">
    <span style="font-size:12px;font-weight:600;color:#555">${esc(label(j))}</span><br>
    <a href="${esc(j.url)}" style="font-size:17px;font-weight:600">${esc(j.title)}</a><br>
    <span>${esc([j.employer, j.location].filter(Boolean).join(" - "))}</span><br>
    <span style="color:#666;font-size:13px">${esc([j.detail, j.postedAt && `posted ${j.postedAt.slice(0, 10)}`, `via ${j.source}`].filter(Boolean).join(" · "))}</span>
  </div>`,
    )
    .join("")}
</div>`;
  const ids = jobs.map((j) => j.id).join("|");
  return [
    ...jobs.slice(0, 10).map((j): NotifyMessage => ({
      kind: "push",
      title: `${label(j)}: ${j.employer} - ${j.title}`,
      body: [j.location, j.detail].filter(Boolean).join(" · "),
      url: j.url,
      urlTitle: "Apply",
      priority: priority(j),
      dedupeKey: `push:${j.id}${keySuffix}`,
    })),
    {
      kind: "email",
      title: subject,
      body: jobs.map((j) => `[${label(j)}] ${line(j)}\n${j.url}`).join("\n\n"),
      html,
      priority: Math.max(...jobs.map(priority)) as Priority,
      dedupeKey: `email:${hash(ids)}:${jobs.length}${keySuffix}`,
    } satisfies NotifyMessage,
  ];
}

export async function enqueue(env: WorkerEnv, messages: NotifyMessage[]) {
  // sendBatch takes at most 100 messages (and 256 KB) per call.
  for (let i = 0; i < messages.length; i += 50)
    await env.NOTIFY.sendBatch(messages.slice(i, i + 50).map((body) => ({ body })));
}

export async function sendEmail(
  env: WorkerEnv,
  subject: string,
  text: string,
  html?: string,
  opts: { to?: string; headers?: Record<string, string> } = {},
) {
  const to = opts.to ?? env.NOTIFY_EMAIL;
  if (!to) return;
  await env.EMAIL.send({
    from: { email: env.FROM_EMAIL, name: "EMT Job Watch" },
    to,
    subject,
    text,
    html: html ?? `<pre style="font-family:system-ui,sans-serif;white-space:pre-wrap">${esc(text)}</pre>`,
    ...(opts.headers ? { headers: opts.headers } : {}),
  });
}

/** Push via Pushover (https://pushover.net). The link is `url` (e.g. the apply page), else the dashboard. */
export async function sendPush(
  env: WorkerEnv,
  m: Pick<NotifyMessage, "title" | "body" | "url" | "urlTitle" | "priority">,
  user = env.PUSHOVER_USER,
) {
  if (!env.PUSHOVER_TOKEN || !user) return;
  const link = m.url || env.DASHBOARD_URL;
  const body = new URLSearchParams({
    token: env.PUSHOVER_TOKEN,
    user,
    title: m.title.slice(0, 250),
    message: `${esc(m.body || " ")}\n\n<a href="${esc(env.DASHBOARD_URL)}">Dashboard</a>`.slice(0, 1024),
    html: "1",
    priority: String(m.priority),
    ...(m.priority === 2 ? { retry: "30", expire: "3600" } : {}),
    ...(link ? { url: link.slice(0, 512), url_title: m.url ? (m.urlTitle ?? "Open") : "Dashboard" } : {}),
  });
  const res = await fetch("https://api.pushover.net/1/messages.json", {
    method: "POST",
    body,
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error(`pushover ${res.status}: ${await res.text()}`);
}

const deliver = (env: WorkerEnv, m: NotifyMessage) => {
  const sub = m.subscriber;
  if (m.kind === "push") return sendPush(env, m, sub ? sub.address : env.PUSHOVER_USER);
  return sendEmail(env, m.title, m.body, m.html, {
    to: sub?.address,
    // One-click unsubscribe (Gmail/Yahoo show an Unsubscribe button for this).
    headers: sub?.unsubscribeUrl
      ? { "List-Unsubscribe": `<${sub.unsubscribeUrl}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" }
      : undefined,
  });
};

/** Pushover says this subscriber's key is gone (they removed the app or unsubscribed): stop sending. */
const isDeadPushoverUser = (err: string) => /pushover 400:.*user (identifier|key)/i.test(err);
/** Cloudflare's daily sending cap for non-verified recipients: retrying won't help today. */
const isDailyLimit = (err: string) => /E_DAILY_LIMIT_EXCEEDED|daily limit/i.test(err);

/** The DLQ's last attempt goes over the other channel, so a dead Pushover still reaches the inbox. */
const otherChannel = (env: WorkerEnv, m: NotifyMessage): NotifyMessage =>
  m.kind === "push"
    ? {
        ...m,
        kind: "email",
        body: `${m.body}\n\n${m.url ?? env.DASHBOARD_URL}\n\n(Sent by email because the push notification failed.)`,
        html: undefined,
      }
    : { ...m, kind: "push", body: m.body.slice(0, 600), url: env.DASHBOARD_URL, urlTitle: "Dashboard" };

const wasSent = async (env: WorkerEnv, key: string) =>
  !!(await env.DB.prepare(`SELECT 1 FROM sent WHERE key = ?`).bind(key).first());

const markSent = (env: WorkerEnv, key: string) =>
  env.DB.prepare(`INSERT OR IGNORE INTO sent (key, sent_at) VALUES (?, ?)`).bind(key, Date.now()).run();

/** Subscriber messages: a few tries, then drop. Never falls back to your channels. */
async function handleSubscriberMessage(env: WorkerEnv, msg: Message<NotifyMessage>, isDlq: boolean) {
  const m = msg.body;
  const sub = m.subscriber!;
  try {
    if (!(await wasSent(env, m.dedupeKey))) {
      await deliver(env, m);
      await markSent(env, m.dedupeKey);
    }
    msg.ack();
  } catch (e) {
    const err = (e as Error)?.message ?? String(e);
    if (m.kind === "push" && isDeadPushoverUser(err)) {
      await env.DB.prepare(`UPDATE subscribers SET status = 'unsubscribed' WHERE id = ?`).bind(sub.id).run();
      console.log(`subscriber ${sub.id}: Pushover key no longer valid, unsubscribed`);
      msg.ack();
    } else if (isDlq || isDailyLimit(err) || msg.attempts >= SUBSCRIBER_TRIES) {
      console.error(`subscriber ${sub.id} ${m.kind} dropped after ${msg.attempts} tries: ${err}`);
      msg.ack();
    } else {
      msg.retry({ delaySeconds: RETRY_DELAYS_S[msg.attempts - 1] });
    }
  }
}

/**
 * Queue consumer for both `notify` and its dead-letter queue.
 *
 * Main queue: send, record the dedupe key, ack; on failure retry with a short backoff. A push that
 * fails PUSH_TRIES times switches to email immediately (and stays on email for later retries).
 * After `max_retries` a message lands on the DLQ, whose consumer makes one last attempt as a push
 * (the channel not being retried by then), then gives up and logs.
 */
export async function handleNotifyBatch(batch: MessageBatch<NotifyMessage>, env: WorkerEnv) {
  const isDlq = batch.queue === env.NOTIFY_DLQ_NAME;
  for (const msg of batch.messages) {
    if (msg.body.subscriber) {
      await handleSubscriberMessage(env, msg, isDlq);
      continue;
    }
    const original = msg.body;
    const asEmail = { m: otherChannel(env, original), key: `fallback:${original.dedupeKey}` };
    // Which channel this attempt uses.
    const plan = isDlq
      ? original.kind === "email"
        ? { m: otherChannel(env, original), key: `fallback:${original.dedupeKey}` }
        : { m: original, key: `last:${original.dedupeKey}` }
      : original.kind === "push" && msg.attempts > PUSH_TRIES
        ? asEmail
        : { m: original, key: original.dedupeKey };

    const send = async ({ m, key }: { m: NotifyMessage; key: string }) => {
      if (!(await wasSent(env, key))) {
        await deliver(env, m);
        await markSent(env, key);
      }
    };

    try {
      await send(plan);
      msg.ack();
    } catch (e) {
      // Log the message as a string: Workers logs drop an Error object's message and keep only its stack.
      const err = (e as Error)?.message ?? String(e);
      if (isDlq) {
        console.error(`notify last attempt (${plan.m.kind}) failed, giving up: ${err} [${plan.key}]`);
        msg.ack();
        continue;
      }
      if (plan.m.kind === "push" && msg.attempts >= PUSH_TRIES) {
        console.error(`notify push failed ${msg.attempts}x, sending by email instead: ${err}`);
        try {
          await send(asEmail);
          msg.ack();
          continue;
        } catch (e2) {
          console.error(`notify email fallback failed: ${(e2 as Error)?.message ?? String(e2)}`);
        }
      }
      const delaySeconds = RETRY_DELAYS_S[Math.min(msg.attempts, RETRY_DELAYS_S.length) - 1];
      console.error(`notify ${plan.m.kind} failed (attempt ${msg.attempts}, retry in ${delaySeconds}s): ${err}`);
      msg.retry({ delaySeconds });
    }
  }
}
