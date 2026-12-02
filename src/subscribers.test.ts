import { afterAll, beforeEach, expect, test } from "bun:test";

import { handleNotifyBatch, type NotifyMessage } from "./notify.ts";
import { handleSubscriberRoute, isEmail, parseCategories, subscriberMessages } from "./subscribers.ts";
import { memoryD1 } from "./testing/d1.ts";
import type { Job } from "./types.ts";

let db: ReturnType<typeof memoryD1>;
let queued: NotifyMessage[] = [];
let sentEmails: any[] = [];
let pushes: URLSearchParams[] = [];
let turnstileOk = true;
let pushoverMode: "ok" | "dead-user" | "down" = "ok";
let emailMode: "ok" | "daily-limit" = "ok";

const realFetch = globalThis.fetch;
globalThis.fetch = (async (url: string, init: any) => {
  const u = String(url);
  if (u.includes("turnstile")) return Response.json({ success: turnstileOk });
  if (u.includes("users/validate")) return new Response("{}", { status: pushoverMode === "ok" ? 200 : 400 });
  if (u.includes("pushover")) {
    if (pushoverMode === "dead-user")
      return new Response('{"user":"invalid","errors":["user identifier is not a valid user"]}', { status: 400 });
    if (pushoverMode === "down") return new Response("down", { status: 500 });
    pushes.push(init.body);
    return Response.json({ status: 1 });
  }
  throw new Error(`unexpected fetch ${u}`);
}) as any;
afterAll(() => {
  globalThis.fetch = realFetch;
});

const env = () =>
  ({
    DB: db.DB,
    NOTIFY: { sendBatch: async (m: any[]) => void queued.push(...m.map((x) => x.body)) },
    EMAIL: {
      send: async (m: any) => {
        if (emailMode === "daily-limit") throw new Error("E_DAILY_LIMIT_EXCEEDED");
        sentEmails.push(m);
      },
    },
    NOTIFY_EMAIL: "owner@example.com",
    FROM_EMAIL: "no-reply@mail.example.com",
    PUSHOVER_TOKEN: "apptoken",
    PUSHOVER_USER: "owner-key",
    DASHBOARD_URL: "https://jobs.example",
    NOTIFY_DLQ_NAME: "notify-dlq",
    TURNSTILE_SECRET: "secret",
    PUSHOVER_SUBSCRIBE_URL: "https://pushover.net/subscribe/JobWatch-abc123",
  }) as any;

beforeEach(() => {
  db = memoryD1();
  queued = [];
  sentEmails = [];
  pushes = [];
  turnstileOk = true;
  pushoverMode = "ok";
  emailMode = "ok";
});

const route = (path: string, init?: RequestInit) => {
  const url = new URL(path, "https://jobs.example");
  return handleSubscriberRoute(new Request(url, init), env(), url);
};
const form = (fields: [string, string][]) => {
  const f = new FormData();
  for (const [k, v] of fields) f.append(k, v);
  return { method: "POST", body: f };
};
const row = () => db.sqlite.query(`SELECT kind, address, categories, status FROM subscribers`).get();
const token = () => (db.sqlite.query(`SELECT token FROM subscribers`).get() as any).token as string;

test("input checks", () => {
  expect(parseCategories(["emt", "bogus"])).toEqual(["emt"]);
  expect(parseCategories(["ff,emt"])).toEqual(["emt", "ff"]);
  expect(isEmail("a@b.co")).toBe(true);
  expect(isEmail("not an email")).toBe(false);
});

test("email signup: pending until confirmed, one confirmation per 10 minutes, same answer every time", async () => {
  const signup = () =>
    route(
      "/subscribe",
      form([
        ["email", " Pat@Example.com "],
        ["categories", "emt"],
        ["cf-turnstile-response", "x"],
      ]),
    );
  const res = await signup();
  expect(res!.status).toBe(200);
  expect(await res!.text()).toContain("Check your inbox");
  expect(row()).toEqual({ kind: "email", address: "pat@example.com", categories: "emt", status: "pending" });
  expect(queued).toHaveLength(1);
  expect(queued[0]).toMatchObject({ kind: "email", title: "Confirm your EMT Job Watch alerts" });
  expect(queued[0].subscriber).toMatchObject({ address: "pat@example.com" });
  expect(queued[0].subscriber!.unsubscribeUrl).toBeUndefined(); // not subscribed yet
  expect(queued[0].body).toContain(`https://jobs.example/confirm?t=${token()}`);

  await signup(); // again right away: no second email
  expect(queued).toHaveLength(1);

  const confirmed = await route(`/confirm?t=${token()}`);
  expect(await confirmed!.text()).toContain("You're subscribed");
  expect(row()).toMatchObject({ status: "active" });
});

test("failed spam check or bad input stores nothing", async () => {
  turnstileOk = false;
  const blocked = await route(
    "/subscribe",
    form([
      ["email", "a@b.co"],
      ["categories", "emt"],
      ["cf-turnstile-response", "x"],
    ]),
  );
  expect(blocked!.status).toBe(400);
  turnstileOk = true;
  const noTypes = await route(
    "/subscribe",
    form([
      ["email", "a@b.co"],
      ["cf-turnstile-response", "x"],
    ]),
  );
  expect(noTypes!.status).toBe(400);
  expect(row()).toBeNull();
  expect(queued).toEqual([]);
});

test("manage and unsubscribe: GET never unsubscribes (mail scanners open links), POST does", async () => {
  await route(
    "/subscribe",
    form([
      ["email", "a@b.co"],
      ["categories", "emt"],
      ["categories", "ff"],
      ["cf-turnstile-response", "x"],
    ]),
  );
  await route(`/confirm?t=${token()}`);

  await route("/manage?t=" + token(), form([["categories", "ff"]]));
  expect(row()).toMatchObject({ categories: "ff", status: "active" });

  await route(`/unsubscribe?t=${token()}`); // GET: just the confirm page
  expect(row()).toMatchObject({ status: "active" });
  await route(`/unsubscribe?t=${token()}`, { method: "POST", body: "List-Unsubscribe=One-Click" });
  expect(row()).toMatchObject({ status: "unsubscribed" });

  expect((await route("/manage?t=nope"))!.status).toBe(404);
});

test("push signup: redirects to Pushover with return links, stores a validated key, and handles unsubscribe", async () => {
  const go = await route("/push/subscribe?categories=emt&categories=ff");
  const target = new URL(go!.headers.get("location")!);
  expect(target.origin + target.pathname).toBe("https://pushover.net/subscribe/JobWatch-abc123");
  expect(target.searchParams.get("success")).toBe("https://jobs.example/push/callback?result=ok&categories=emt,ff");

  await route("/push/callback?result=ok&categories=emt,ff&pushover_user_key=ukey1");
  expect(row()).toEqual({ kind: "pushover", address: "ukey1", categories: "emt,ff", status: "active" });

  await route("/push/callback?pushover_unsubscribed=1&pushover_unsubscribed_user_key=ukey1&pushover_user_key=");
  expect(row()).toMatchObject({ status: "unsubscribed" });

  // A forged callback with a key Pushover doesn't know is refused.
  db.sqlite.exec(`DELETE FROM subscribers`);
  pushoverMode = "dead-user";
  const forged = await route("/push/callback?result=ok&categories=emt&pushover_user_key=madeup");
  expect(forged!.status).toBe(400);
  expect(row()).toBeNull();
});

const jobs: Job[] = [
  { id: "a", source: "s", title: "EMT", employer: "AMR", location: "Concord", url: "https://apply/a", category: "emt" },
  {
    id: "b",
    source: "s",
    title: "Fire Recruit",
    employer: "ConFire",
    location: "",
    url: "https://apply/b",
    category: "ff",
  },
];
const addSub = (kind: string, address: string, categories: string, status = "active") =>
  db.sqlite
    .query(`INSERT INTO subscribers (kind, address, categories, token, status, created_at) VALUES (?, ?, ?, ?, ?, 1)`)
    .run(kind, address, categories, `tok-${address}`, status);

test("alerts go to active subscribers for the types they picked", async () => {
  addSub("email", "emt-only@x.co", "emt");
  addSub("email", "pending@x.co", "emt,ff", "pending");
  addSub("pushover", "pkey", "emt,ff");
  const msgs = await subscriberMessages(env(), jobs, 1000);

  const email = msgs.find((m) => m.kind === "email")!;
  expect(email.subscriber).toMatchObject({
    address: "emt-only@x.co",
    unsubscribeUrl: "https://jobs.example/unsubscribe?t=tok-emt-only@x.co",
  });
  expect(email.title).toBe("New EMT job: EMT - AMR");
  expect(email.body).not.toContain("Fire Recruit");
  expect(email.body).toContain("Unsubscribe: https://jobs.example/unsubscribe?t=tok-emt-only@x.co");

  // Push: one per job, never emergency (EMT high, FF normal).
  expect(msgs.filter((m) => m.kind === "push").map((m) => [m.title, m.priority, m.subscriber!.address])).toEqual([
    ["EMT: AMR - EMT", 1, "pkey"],
    ["FF Recruit: ConFire - Fire Recruit", 0, "pkey"],
  ]);
  expect(msgs.some((m) => m.subscriber?.address === "pending@x.co")).toBe(false);
});

/** A fake MessageBatch that records what the consumer did. */
const batch = (bodies: NotifyMessage[], attempts = 1, queue = "notify") => {
  const log: string[] = [];
  return {
    log,
    batch: {
      queue,
      messages: bodies.map((body) => ({ body, attempts, ack: () => log.push("ack"), retry: () => log.push("retry") })),
    } as any,
  };
};

test("subscriber sends: own recipient + unsubscribe headers, a few retries, then dropped; never your channels", async () => {
  addSub("email", "sub@x.co", "emt");
  addSub("pushover", "pkey", "emt");
  const msgs = await subscriberMessages(env(), [jobs[0]], 1000);

  const ok = batch(msgs);
  await handleNotifyBatch(ok.batch, env());
  expect(ok.log).toEqual(["ack", "ack"]);
  expect(sentEmails[0].to).toBe("sub@x.co");
  expect(sentEmails[0].headers["List-Unsubscribe"]).toBe("<https://jobs.example/unsubscribe?t=tok-sub@x.co>");
  expect(sentEmails[0].headers["List-Unsubscribe-Post"]).toBe("List-Unsubscribe=One-Click");
  expect(pushes[0].get("user")).toBe("pkey");

  // Pushover down: retry, then drop after 3 tries, with no email fallback to you.
  pushoverMode = "down";
  const pushMsg = { ...msgs.find((m) => m.kind === "push")!, dedupeKey: "p2" };
  const first = batch([pushMsg], 1);
  await handleNotifyBatch(first.batch, env());
  expect(first.log).toEqual(["retry"]);
  const last = batch([pushMsg], 3);
  await handleNotifyBatch(last.batch, env());
  expect(last.log).toEqual(["ack"]);
  expect(sentEmails).toHaveLength(1); // only the subscriber's own email from before

  // Cloudflare's daily cap: dropped right away.
  emailMode = "daily-limit";
  const capped = batch([{ ...msgs.find((m) => m.kind === "email")!, dedupeKey: "e2" }], 1);
  await handleNotifyBatch(capped.batch, env());
  expect(capped.log).toEqual(["ack"]);

  // Pushover says the key is gone: unsubscribed.
  pushoverMode = "dead-user";
  const dead = batch([{ ...pushMsg, dedupeKey: "p3" }], 1);
  await handleNotifyBatch(dead.batch, env());
  expect(dead.log).toEqual(["ack"]);
  expect(db.sqlite.query(`SELECT status FROM subscribers WHERE kind = 'pushover'`).get()).toEqual({
    status: "unsubscribed",
  });
});
