// Public sign-ups: other people can get EMT / FF recruit alerts by email (double opt-in) or Pushover.
// Subscriber messages go through the same notify Queue as yours, but carry their own recipient and
// never fall back to your channels (see notify.ts).
import type { WorkerEnv } from "../alchemy.run.ts";
import type { Category } from "./filter.ts";
import { CATEGORY_LABEL, enqueue, type NotifyMessage } from "./notify.ts";
import type { Job } from "./types.ts";

export interface SubscriberRow {
  id: number;
  kind: "email" | "pushover";
  address: string;
  categories: string;
  token: string;
  status: "pending" | "active" | "unsubscribed";
  created_at: number;
  confirmed_at: number | null;
  last_link_sent_at: number | null;
}

const CATEGORIES: Category[] = ["emt", "ff"];
const CATEGORY_TEXT = { emt: "911 EMT jobs", ff: "Firefighter recruit openings" } as const;
/** Don't send another confirm/manage email to the same address more often than this. */
const LINK_COOLDOWN_MS = 10 * 60_000;

const esc = (s: unknown) =>
  String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);

const newToken = () => crypto.randomUUID().replaceAll("-", "") + crypto.randomUUID().replaceAll("-", "");

/** Picked categories from form values / a comma list; unknown values are ignored. */
export const parseCategories = (values: (string | null)[]): Category[] =>
  CATEGORIES.filter((c) => values.flatMap((v) => (v ?? "").split(",")).includes(c));

const describe = (cats: string) =>
  parseCategories([cats])
    .map((c) => CATEGORY_TEXT[c])
    .join(" and ") || "nothing";

export const isEmail = (s: string) => /^[^\s@<>"]+@[^\s@<>"]+\.[a-z]{2,}$/i.test(s) && s.length <= 254;

const link = (env: WorkerEnv, path: string, token: string) => `${env.DASHBOARD_URL}${path}?t=${token}`;

// ── pages ─────────────────────────────────────────────────────────────────

/** A small page in the dashboard's style (paper / ink / signal red). */
export const page = (title: string, body: string, status = 200) =>
  new Response(
    `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)} · EMT Job Watch</title>
<link rel="icon" href="/favicon.svg?v=2" type="image/svg+xml">
<link rel="icon" href="/favicon-32.png?v=2" type="image/png" sizes="32x32">
<link rel="apple-touch-icon" href="/apple-touch-icon.png?v=2">
<link href="https://fonts.googleapis.com/css2?family=Fraunces:opsz,wght@9..144,600&family=Inter:wght@400;500;600&family=JetBrains+Mono:wght@500&display=swap" rel="stylesheet">
<style>
:root{--paper:#f6f1e7;--ink:#1b1a17;--muted:#6f6a60;--line:#e2d9c8;--red:#d62d20;color-scheme:light}
@media (prefers-color-scheme:dark){:root{--paper:#14130f;--ink:#ece6d8;--muted:#9d968a;--line:#2e2c25;--red:#ff5a4c;color-scheme:dark}}
body{margin:0;background:var(--paper);color:var(--ink);font:15px/1.55 Inter,system-ui,sans-serif}
.wrap{max-width:560px;margin:0 auto;padding:48px 16px}
.eyebrow{font:500 11px "JetBrains Mono",monospace;letter-spacing:.14em;text-transform:uppercase;color:var(--muted)}
h1{font:600 34px/1.1 Fraunces,Georgia,serif;margin:10px 0 14px;letter-spacing:-.015em}
p{margin:0 0 14px}
a{color:var(--red)}
label{display:flex;gap:10px;align-items:center;padding:10px 0;border-bottom:1px solid var(--line)}
input[type=checkbox]{accent-color:var(--red);width:16px;height:16px}
button{margin-top:18px;font:600 14px Inter,system-ui,sans-serif;background:var(--ink);color:var(--paper);border:0;border-radius:8px;padding:10px 16px;cursor:pointer}
button.quiet{background:transparent;color:var(--red);border:1px solid var(--red)}
.muted{color:var(--muted);font-size:13px}
</style></head><body><div class="wrap"><span class="eyebrow">EMT Job Watch</span>${body}
<p class="muted" style="margin-top:32px"><a href="/">Back to the dashboard</a></p></div></body></html>`,
    { status, headers: { "content-type": "text/html; charset=utf-8" } },
  );

const checkboxes = (selected: string) =>
  CATEGORIES.map(
    (c) =>
      `<label><input type="checkbox" name="categories" value="${c}"${selected.split(",").includes(c) ? " checked" : ""}> ${CATEGORY_TEXT[c]}</label>`,
  ).join("");

// ── emails to subscribers ─────────────────────────────────────────────────

const footer = (env: WorkerEnv, s: SubscriberRow) => ({
  text: `\n\n--\nYou get these because you subscribed to EMT Job Watch alerts for ${describe(s.categories)}.\nChange what you get: ${link(env, "/manage", s.token)}\nUnsubscribe: ${link(env, "/unsubscribe", s.token)}`,
  html: `<p style="color:#888;font-size:12px;margin-top:24px;border-top:1px solid #ddd;padding-top:12px">You get these because you subscribed to EMT Job Watch alerts for ${esc(describe(s.categories))}.<br><a href="${esc(link(env, "/manage", s.token))}">Change what you get</a> · <a href="${esc(link(env, "/unsubscribe", s.token))}">Unsubscribe</a></p>`,
});

const linkEmail = (env: WorkerEnv, s: SubscriberRow, now: number): NotifyMessage => {
  const needsConfirm = s.status !== "active";
  const url = link(env, needsConfirm ? "/confirm" : "/manage", s.token);
  const text = needsConfirm
    ? `Someone (hopefully you) asked to get EMT Job Watch alerts for ${describe(s.categories)} at this address.\n\nConfirm your subscription: ${url}\n\nIf this wasn't you, ignore this email and nothing will be sent.`
    : `Here's the link to change or cancel your EMT Job Watch alerts: ${url}`;
  return {
    kind: "email",
    title: needsConfirm ? "Confirm your EMT Job Watch alerts" : "Your EMT Job Watch alerts",
    body: text,
    html: `<div style="font-family:system-ui,sans-serif;max-width:560px"><p>${esc(text.split("\n\n")[0])}</p><p><a href="${esc(url)}" style="display:inline-block;background:#1b1a17;color:#fff;padding:10px 16px;border-radius:8px;text-decoration:none">${needsConfirm ? "Confirm subscription" : "Manage alerts"}</a></p>${needsConfirm ? `<p style="color:#888;font-size:13px">If this wasn't you, ignore this email and nothing will be sent.</p>` : ""}</div>`,
    priority: 1,
    dedupeKey: `sub-link:${s.id}:${now}`,
    // No unsubscribe header on the confirmation itself: they haven't subscribed yet.
    subscriber: { id: s.id, address: s.address },
  };
};

/**
 * Alerts for subscribers whose categories match: one email per subscriber (their jobs only) or one
 * push per job. Subscriber pushes are high (EMT) / normal (FF), never emergency.
 */
export async function subscriberMessages(env: WorkerEnv, jobs: Job[], claimedAt: number): Promise<NotifyMessage[]> {
  if (!jobs.length) return [];
  const { results } = await env.DB.prepare(`SELECT * FROM subscribers WHERE status = 'active'`).all<SubscriberRow>();
  const messages: NotifyMessage[] = [];
  for (const s of results) {
    const cats = parseCategories([s.categories]);
    const mine = jobs.filter((j) => cats.includes(j.category ?? "emt"));
    if (!mine.length) continue;
    if (s.kind === "pushover") {
      for (const j of mine.slice(0, 10))
        messages.push({
          kind: "push",
          title: `${CATEGORY_LABEL[j.category ?? "emt"]}: ${j.employer} - ${j.title}`,
          body: [j.location, j.detail].filter(Boolean).join(" · "),
          url: j.url,
          urlTitle: "Apply",
          priority: j.category === "ff" ? 0 : 1,
          dedupeKey: `sub:${s.id}:push:${j.id}:${claimedAt}`,
          subscriber: { id: s.id, address: s.address },
        });
      continue;
    }
    const subject =
      mine.length === 1
        ? `${mine[0].category === "ff" ? "New firefighter recruit opening" : "New EMT job"}: ${mine[0].title} - ${mine[0].employer}`
        : `${mine.length} new jobs on EMT Job Watch`;
    const f = footer(env, s);
    messages.push({
      kind: "email",
      title: subject,
      body:
        mine
          .map(
            (j) =>
              `[${CATEGORY_LABEL[j.category ?? "emt"]}] ${j.title} · ${j.employer}${j.location ? ` · ${j.location}` : ""}\n${j.url}`,
          )
          .join("\n\n") + f.text,
      html: `<div style="font-family:system-ui,sans-serif;max-width:600px"><h2 style="margin:0 0 12px">${esc(subject)}</h2>${mine
        .map(
          (j) =>
            `<div style="padding:12px 0;border-top:1px solid #ddd"><span style="font-size:12px;font-weight:600;color:#555">${esc(CATEGORY_LABEL[j.category ?? "emt"])}</span><br><a href="${esc(j.url)}" style="font-size:17px;font-weight:600">${esc(j.title)}</a><br><span>${esc([j.employer, j.location].filter(Boolean).join(" - "))}</span></div>`,
        )
        .join("")}${f.html}</div>`,
      priority: 1,
      dedupeKey: `sub:${s.id}:email:${claimedAt}`,
      subscriber: { id: s.id, address: s.address, unsubscribeUrl: link(env, "/unsubscribe", s.token) },
    });
  }
  return messages;
}

// ── routes ────────────────────────────────────────────────────────────────

async function verifyTurnstile(env: WorkerEnv, token: string | null, ip: string | null) {
  if (!token) return false;
  const body = new URLSearchParams({ secret: env.TURNSTILE_SECRET, response: token, ...(ip ? { remoteip: ip } : {}) });
  const res = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", { method: "POST", body });
  return ((await res.json()) as { success?: boolean }).success === true;
}

const byToken = (env: WorkerEnv, token: string | null) =>
  token
    ? env.DB.prepare(`SELECT * FROM subscribers WHERE token = ?`).bind(token).first<SubscriberRow>()
    : Promise.resolve(null);

const notFound = () =>
  page(
    "Link expired",
    `<h1>That link doesn't work</h1><p>It may be old or mistyped. You can sign up again from the dashboard.</p>`,
    404,
  );

/** POST /subscribe: email + categories + Turnstile. Same response whether or not the address exists. */
async function subscribe(request: Request, env: WorkerEnv) {
  const form = await request.formData();
  const email = String(form.get("email") ?? "")
    .trim()
    .toLowerCase();
  const categories = parseCategories(form.getAll("categories").map(String)).join(",");
  const ok = await verifyTurnstile(
    env,
    form.get("cf-turnstile-response") as string | null,
    request.headers.get("CF-Connecting-IP"),
  );
  if (!ok)
    return page(
      "Try again",
      `<h1>Please try again</h1><p>The spam check didn't pass. Go back and submit the form once more.</p>`,
      400,
    );
  if (!isEmail(email) || !categories)
    return page(
      "Check the form",
      `<h1>Check the form</h1><p>Enter a valid email and pick at least one type of alert.</p>`,
      400,
    );

  const now = Date.now();
  let s = await env.DB.prepare(`SELECT * FROM subscribers WHERE kind = 'email' AND address = ?`)
    .bind(email)
    .first<SubscriberRow>();
  if (!s) {
    s = await env.DB.prepare(
      `INSERT INTO subscribers (kind, address, categories, token, status, created_at) VALUES ('email', ?, ?, ?, 'pending', ?) RETURNING *`,
    )
      .bind(email, categories, newToken(), now)
      .first<SubscriberRow>();
  } else if (s.status !== "active") {
    // Pending or previously unsubscribed: back to pending with the new choices, confirm again.
    s = await env.DB.prepare(`UPDATE subscribers SET categories = ?, status = 'pending' WHERE id = ? RETURNING *`)
      .bind(categories, s.id)
      .first<SubscriberRow>();
  }
  // Active subscribers get a "manage" link instead (changing choices needs their link, not this form).
  if (s && now - (s.last_link_sent_at ?? 0) > LINK_COOLDOWN_MS) {
    await enqueue(env, [linkEmail(env, s, now)]);
    await env.DB.prepare(`UPDATE subscribers SET last_link_sent_at = ? WHERE id = ?`).bind(now, s.id).run();
  }
  return page(
    "Check your inbox",
    `<h1>Check your inbox</h1><p>If <b>${esc(email)}</b> can get mail, a link is on its way. Click it to confirm, and alerts start with the next new posting.</p><p class="muted">Nothing arrives? Check spam, or wait 10 minutes and try again.</p>`,
  );
}

async function confirm(env: WorkerEnv, token: string | null) {
  const s = await byToken(env, token);
  if (!s || s.kind !== "email") return notFound();
  if (s.status !== "active")
    await env.DB.prepare(`UPDATE subscribers SET status = 'active', confirmed_at = ? WHERE id = ?`)
      .bind(Date.now(), s.id)
      .run();
  return page(
    "Subscribed",
    `<h1>You're subscribed</h1><p>You'll get an email for new ${esc(describe(s.categories))} near Benicia, CA.</p><p class="muted"><a href="/manage?t=${esc(s.token)}">Change what you get</a></p>`,
  );
}

async function manage(request: Request, env: WorkerEnv, token: string | null) {
  const s = await byToken(env, token);
  if (!s || s.kind !== "email") return notFound();
  if (request.method === "POST") {
    const categories = parseCategories((await request.formData()).getAll("categories").map(String)).join(",");
    if (!categories) {
      await env.DB.prepare(`UPDATE subscribers SET status = 'unsubscribed' WHERE id = ?`).bind(s.id).run();
      return page(
        "Unsubscribed",
        `<h1>You're unsubscribed</h1><p>No more alerts will be sent to ${esc(s.address)}.</p>`,
      );
    }
    await env.DB.prepare(`UPDATE subscribers SET categories = ?, status = 'active' WHERE id = ?`)
      .bind(categories, s.id)
      .run();
    return page("Saved", `<h1>Saved</h1><p>You'll get ${esc(describe(categories))}.</p>`);
  }
  return page(
    "Manage alerts",
    `<h1>Your alerts</h1><p class="muted">${esc(s.address)}${s.status === "unsubscribed" ? " · currently unsubscribed" : ""}</p>
<form method="post">${checkboxes(s.status === "unsubscribed" ? "" : s.categories)}<button>Save</button></form>
<form method="post" action="/unsubscribe?t=${esc(s.token)}"><button class="quiet">Unsubscribe from everything</button></form>`,
  );
}

/**
 * GET shows a button (mail scanners open links on their own, so GET must not unsubscribe anyone);
 * POST unsubscribes, including mail clients' one-click List-Unsubscribe-Post.
 */
async function unsubscribe(request: Request, env: WorkerEnv, token: string | null) {
  const s = await byToken(env, token);
  if (!s) return notFound();
  if (request.method === "POST") {
    await env.DB.prepare(`UPDATE subscribers SET status = 'unsubscribed' WHERE id = ?`).bind(s.id).run();
    return page("Unsubscribed", `<h1>You're unsubscribed</h1><p>No more alerts will be sent to ${esc(s.address)}.</p>`);
  }
  return page(
    "Unsubscribe",
    `<h1>Unsubscribe?</h1><p>Stop all EMT Job Watch alerts to ${esc(s.address)}.</p><form method="post"><button>Unsubscribe</button></form>`,
  );
}

/** GET /push/subscribe?categories=emt,ff → Pushover's subscription page, which sends them back to /push/callback. */
function pushSubscribe(env: WorkerEnv, url: URL) {
  const categories = parseCategories(url.searchParams.getAll("categories")).join(",");
  if (!env.PUSHOVER_SUBSCRIBE_URL || !categories) return Response.redirect(`${env.DASHBOARD_URL}/#alerts`, 302);
  const back = (result: string) => `${env.DASHBOARD_URL}/push/callback?result=${result}&categories=${categories}`;
  const target = new URL(env.PUSHOVER_SUBSCRIBE_URL);
  target.searchParams.set("success", back("ok"));
  target.searchParams.set("failure", back("declined"));
  return Response.redirect(target.toString(), 302);
}

/** Pushover hands back the subscriber's app-specific key (or tells us they unsubscribed). */
async function pushCallback(env: WorkerEnv, url: URL) {
  const p = url.searchParams;
  if (p.get("pushover_unsubscribed") === "1") {
    const old = p.get("pushover_unsubscribed_user_key");
    if (old)
      await env.DB.prepare(`UPDATE subscribers SET status = 'unsubscribed' WHERE kind = 'pushover' AND address = ?`)
        .bind(old)
        .run();
    return page("Unsubscribed", `<h1>Push alerts stopped</h1><p>You won't get EMT Job Watch pushes anymore.</p>`);
  }
  const key = p.get("pushover_user_key");
  const categories = parseCategories(p.getAll("categories")).join(",") || "emt";
  if (p.get("result") !== "ok" || !key)
    return page("Not subscribed", `<h1>No problem</h1><p>You didn't subscribe to push alerts.</p>`);

  // Anyone can call this URL, so check the key with Pushover before storing it.
  const res = await fetch("https://api.pushover.net/1/users/validate.json", {
    method: "POST",
    body: new URLSearchParams({ token: env.PUSHOVER_TOKEN, user: key }),
  });
  if (!res.ok)
    return page(
      "Not subscribed",
      `<h1>That didn't work</h1><p>Pushover didn't recognize the subscription. Try again from the dashboard.</p>`,
      400,
    );

  await env.DB.prepare(
    `INSERT INTO subscribers (kind, address, categories, token, status, created_at, confirmed_at)
     VALUES ('pushover', ?1, ?2, ?3, 'active', ?4, ?4)
     ON CONFLICT (kind, address) DO UPDATE SET categories = ?2, status = 'active', confirmed_at = ?4`,
  )
    .bind(key, categories, newToken(), Date.now())
    .run();
  return page(
    "Subscribed",
    `<h1>You're subscribed</h1><p>Pushover will alert you to new ${esc(describe(categories))}. To stop, remove EMT Job Watch in the Pushover app.</p>`,
  );
}

/** Handles the public subscription routes; null for anything else. */
export async function handleSubscriberRoute(request: Request, env: WorkerEnv, url: URL): Promise<Response | null> {
  const t = url.searchParams.get("t");
  switch (url.pathname) {
    case "/subscribe":
      return request.method === "POST"
        ? subscribe(request, env)
        : Response.redirect(`${env.DASHBOARD_URL}/#alerts`, 302);
    case "/confirm":
      return confirm(env, t);
    case "/manage":
      return manage(request, env, t);
    case "/unsubscribe":
      return unsubscribe(request, env, t);
    case "/push/subscribe":
      return pushSubscribe(env, url);
    case "/push/callback":
      return pushCallback(env, url);
  }
  return null;
}
