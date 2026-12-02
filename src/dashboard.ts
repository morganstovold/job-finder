// The dashboard at `/`: EMT positions first, then firefighter recruit openings and board
// health. Server-rendered, no JS beyond a once-a-minute refresh. Styled after morgannstovold.com
// (Fraunces / Inter / JetBrains Mono, warm paper and ink, signal-red accent, EKG line).
import type { WorkerEnv } from "../alchemy.run.ts";
import { HOME, SOURCES } from "./config.ts";

interface JobRow {
  id: string;
  source: string;
  title: string;
  employer: string;
  location: string;
  url: string;
  detail: string | null;
  first_seen: number;
  last_seen: number;
  category: "emt" | "ff";
}

interface StatusRow {
  source: string;
  last_ok: number | null;
  last_count: number | null;
  last_error: string | null;
  last_error_at: number | null;
  failures: number;
  next_attempt: number | null;
}

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
/** Listed boards refresh "last seen" every 10 min; older than this = no longer listed. */
const GONE_AFTER = HOUR;

/** "Mon 12/1 3:40 PM" in Pacific time. */
const fmtPT = (ms: number) =>
  new Date(ms)
    .toLocaleString("en-US", {
      timeZone: "America/Los_Angeles",
      weekday: "short",
      month: "numeric",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
    })
    .replace(/,/g, "");

const esc = (s: unknown) =>
  String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);

/** "just now", "12 min ago", "3 h ago", "2 d ago". */
const ago = (t: number | null | undefined, now: number) => {
  if (!t) return "never";
  const d = now - t;
  if (d < MIN) return "just now";
  if (d < HOUR) return `${Math.floor(d / MIN)} min ago`;
  if (d < DAY) return `${Math.floor(d / HOUR)} h ago`;
  return `${Math.floor(d / DAY)} d ago`;
};

/** "in 2d 4h", "in 3h 12m", "in 8m". */
const until = (t: number, now: number) => {
  const d = Math.max(0, t - now);
  if (d >= DAY) return `in ${Math.floor(d / DAY)}d ${Math.floor((d % DAY) / HOUR)}h`;
  if (d >= HOUR) return `in ${Math.floor(d / HOUR)}h ${Math.floor((d % HOUR) / MIN)}m`;
  return `in ${Math.ceil(d / MIN)}m`;
};

const isFailing = (s: StatusRow) => !!s.failures || (!!s.last_error_at && s.last_error_at > (s.last_ok ?? 0));

const jobCard = (j: JobRow, now: number, size: "lg" | "sm") => {
  const fresh = now - j.first_seen < DAY;
  const gone = now - j.last_seen > GONE_AFTER;
  return `<article class="job ${size}${gone ? " gone" : ""}">
  <div class="job-main">
    <div class="job-top">
      <span class="tag ${j.category}">${j.category === "ff" ? "FF Recruit" : "EMT"}</span>
      ${fresh && !gone ? `<span class="new">New</span>` : ""}
      ${gone ? `<span class="closed">No longer listed</span>` : ""}
    </div>
    <h3><a href="${esc(j.url)}" target="_blank" rel="noopener">${esc(j.title)}</a></h3>
    <p class="who">${esc([j.employer, j.location !== j.employer && j.location].filter(Boolean).join(" · "))}</p>
    <p class="meta">${esc([j.detail, `found ${ago(j.first_seen, now)}`, `via ${j.source}`].filter(Boolean).join("  ·  "))}</p>
  </div>
  ${gone ? "" : `<a class="apply" href="${esc(j.url)}" target="_blank" rel="noopener">Apply<span aria-hidden="true"> ↗</span></a>`}
</article>`;
};

const section = (title: string, kicker: string, jobs: JobRow[], now: number, size: "lg" | "sm", empty: string) =>
  `<section>
  <div class="sec-head"><h2>${title}</h2><span class="kicker">${kicker}</span></div>
  ${jobs.length ? `<div class="list">${jobs.map((j) => jobCard(j, now, size)).join("")}</div>` : `<p class="empty">${empty}</p>`}
</section>`;

/** Favicon: the dashboard's red EKG line on an ink rounded square (reads on light and dark tabs). */
export const FAVICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">
<rect width="64" height="64" rx="14" fill="#1b1a17"/>
<path d="M6 36 H20 L25 36 L30 16 L36 50 L41 28 L45 36 H58" fill="none" stroke="#ff5a4c" stroke-width="5" stroke-linecap="round" stroke-linejoin="round"/>
</svg>`;

const ALERT_TYPES = [
  ["emt", "911 EMT jobs"],
  ["ff", "Firefighter recruit openings"],
] as const;

/** "Get alerts": email signup (double opt-in, Turnstile) and, if set up, Pushover push signup. */
const alertsSection = (env: WorkerEnv) => `<section id="alerts">
  <div class="sec-head"><h2>Get alerts</h2><span class="kicker">Free · unsubscribe anytime</span></div>
  <div class="alerts">
    <form class="alert-col" method="post" action="/subscribe">
      <h3>By email</h3>
      <p class="meta">An email for each new posting you pick. You'll confirm your address first.</p>
      <input class="field" type="email" name="email" required placeholder="you@example.com" autocomplete="email">
      ${ALERT_TYPES.map(([v, l]) => `<label class="check"><input type="checkbox" name="categories" value="${v}" checked> ${l}</label>`).join("")}
      <div class="cf-turnstile" data-sitekey="${esc(env.TURNSTILE_SITE_KEY)}" data-size="flexible"></div>
      <button class="btn">Subscribe</button>
    </form>
    ${
      env.PUSHOVER_SUBSCRIBE_URL
        ? `<form class="alert-col" method="get" action="/push/subscribe">
      <h3>By push notification</h3>
      <ol class="steps">
        <li>Install <a href="https://pushover.net/clients" target="_blank" rel="noopener">Pushover</a> on your phone (iOS or Android; 30-day free trial, then a one-time $5) and create an account.</li>
        <li>Pick what you want below and tap <b>Subscribe</b>. Pushover asks you to confirm, then sends you back here.</li>
        <li>Pushes arrive the moment a posting is found. Tap one to open its apply page. To stop, remove EMT Job Watch in the Pushover app.</li>
      </ol>
      ${ALERT_TYPES.map(([v, l]) => `<label class="check"><input type="checkbox" name="categories" value="${v}" checked> ${l}</label>`).join("")}
      <button class="btn">Subscribe with Pushover</button>
    </form>`
        : ""
    }
  </div>
</section>`;

export async function dashboard(env: WorkerEnv) {
  const now = Date.now();
  const since = now - 30 * DAY;
  const [{ results: jobs }, { results: status }] = await Promise.all([
    env.DB.prepare(`SELECT * FROM jobs WHERE last_seen > ? ORDER BY first_seen DESC LIMIT 200`)
      .bind(since)
      .all<JobRow>(),
    env.DB.prepare(`SELECT * FROM source_status`).all<StatusRow>(),
  ]);

  const open = jobs.filter((j) => now - j.last_seen <= GONE_AFTER);
  const gone = jobs.filter((j) => now - j.last_seen > GONE_AFTER);
  const emt = open.filter((j) => j.category !== "ff");
  const ff = open.filter((j) => j.category === "ff");
  const newToday = open.filter((j) => now - j.first_seen < DAY).length;

  // Boards in config order, so the grid matches src/config.ts.
  const byName = new Map(status.map((s) => [s.source, s]));
  const boards = SOURCES.map((s) => ({ name: s.name, s: byName.get(s.name) }));
  const failing = boards.filter((b) => b.s && isFailing(b.s));
  const lastCheck = Math.max(0, ...status.map((s) => Math.max(s.last_ok ?? 0, s.last_error_at ?? 0)));

  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>EMT Job Watch</title>
<link rel="icon" href="/favicon.svg?v=2" type="image/svg+xml">
<link rel="icon" href="/favicon-32.png?v=2" type="image/png" sizes="32x32">
<link rel="apple-touch-icon" href="/apple-touch-icon.png?v=2">
<script src="https://challenges.cloudflare.com/turnstile/v0/api.js" async defer></script>
<meta name="theme-color" content="#f6f1e7" media="(prefers-color-scheme: light)">
<meta name="theme-color" content="#14130f" media="(prefers-color-scheme: dark)">
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Fraunces:opsz,wght@9..144,500;9..144,650&family=Inter:wght@400;500;600&family=JetBrains+Mono:wght@500&display=swap" rel="stylesheet">
<style>
:root{--paper:#f6f1e7;--card:#fffdf8;--ink:#1b1a17;--muted:#6f6a60;--line:#e2d9c8;--red:#d62d20;--red-soft:#d62d2014;--ok:#2f7d4f;--ff:#b5651d;--ff-soft:#b5651d18;color-scheme:light}
@media (prefers-color-scheme:dark){:root{--paper:#14130f;--card:#1c1b16;--ink:#ece6d8;--muted:#9d968a;--line:#2e2c25;--red:#ff5a4c;--red-soft:#ff5a4c1c;--ok:#5cc98a;--ff:#e39a52;--ff-soft:#e39a5222;color-scheme:dark}}
*{box-sizing:border-box}
body{margin:0;background:var(--paper);color:var(--ink);font:15px/1.5 Inter,system-ui,sans-serif;-webkit-font-smoothing:antialiased}
a{color:inherit}
.wrap{max-width:880px;margin:0 auto;padding:28px 16px 64px}
.mono,.kicker,.tag,.new,.closed,.meta,.stat .label,.pill,.sub{font-family:"JetBrains Mono",ui-monospace,monospace}
header{position:relative;padding-bottom:18px;margin-bottom:22px;border-bottom:1px solid var(--line)}
.eyebrow{font:500 11px/1 "JetBrains Mono",monospace;letter-spacing:.14em;text-transform:uppercase;color:var(--muted)}
h1{font:650 clamp(34px,7vw,52px)/1.02 Fraunces,Georgia,serif;letter-spacing:-.02em;margin:10px 0 6px}
h1 em{font-style:normal;color:var(--red)}
.lede{color:var(--muted);margin:0 0 14px;max-width:56ch}
.ekg{display:block;width:100%;height:36px;margin:4px 0 12px}
.ekg path{fill:none;stroke:var(--red);stroke-width:2;stroke-linecap:round;stroke-linejoin:round;stroke-dasharray:1;stroke-dashoffset:1;animation:trace 2.4s ease-out forwards}
@keyframes trace{to{stroke-dashoffset:0}}
@media (prefers-reduced-motion:reduce){.ekg path{animation:none;stroke-dashoffset:0}}
.pill{display:inline-flex;align-items:center;gap:8px;font-size:12px;padding:6px 12px;border:1px solid var(--line);border-radius:999px;background:var(--card)}
.dot{width:8px;height:8px;border-radius:50%;background:var(--ok);box-shadow:0 0 0 0 var(--ok);animation:pulse 2s infinite}
.pill.bad .dot{background:var(--red);box-shadow:0 0 0 0 var(--red)}
@keyframes pulse{70%{box-shadow:0 0 0 7px transparent}100%{box-shadow:0 0 0 0 transparent}}
@media (prefers-reduced-motion:reduce){.dot{animation:none}}
/* Stats: a ruled row of figures, no boxes. */
.stats{display:grid;grid-template-columns:repeat(4,1fr);margin:0 0 36px;border-top:1px solid var(--line);border-bottom:1px solid var(--line)}
.stat{padding:14px 16px 12px;border-left:1px solid var(--line)}
.stat:first-child{border-left:0;padding-left:0}
.stat .num{font:600 34px/1 Fraunces,Georgia,serif;letter-spacing:-.02em}
.stat.primary .num{color:var(--red)}
.stat .label{display:block;margin-top:8px;font-size:10px;letter-spacing:.1em;text-transform:uppercase;color:var(--muted)}
/* Sections: a heavy rule under the heading, hairlines between rows. */
section{margin:0 0 40px}
.sec-head{display:flex;align-items:baseline;justify-content:space-between;gap:12px;border-bottom:2px solid var(--ink);padding-bottom:8px}
h2{font:600 26px/1.1 Fraunces,Georgia,serif;margin:0;letter-spacing:-.015em}
.kicker{font-size:10px;letter-spacing:.12em;text-transform:uppercase;color:var(--muted)}
.list{display:block}
.job{display:flex;gap:20px;align-items:baseline;padding:16px 0;border-bottom:1px solid var(--line)}
.job.lg{padding:20px 0}
.job.gone{opacity:.5}
.job-main{flex:1;min-width:0}
.job-top{display:flex;gap:12px;align-items:center;margin-bottom:5px}
.tag,.new,.closed{font-size:10px;letter-spacing:.12em;text-transform:uppercase}
.tag.emt{color:var(--red)}
.tag.ff{color:var(--ff)}
.new{color:var(--red);display:inline-flex;align-items:center;gap:5px}
.new::before{content:"";width:6px;height:6px;border-radius:50%;background:var(--red)}
.closed{color:var(--muted)}
h3{font:600 16px/1.35 Inter,system-ui,sans-serif;margin:0 0 3px}
.job.lg h3{font:600 20px/1.25 Fraunces,Georgia,serif;letter-spacing:-.005em}
h3 a{text-decoration:none}
h3 a:hover{text-decoration:underline;text-decoration-thickness:1px;text-decoration-color:var(--red);text-underline-offset:4px}
.who{margin:0;color:var(--ink);overflow-wrap:anywhere}
.meta{margin:5px 0 0;font-size:11px;color:var(--muted);white-space:pre-wrap;overflow-wrap:anywhere}
.apply{flex:none;font:500 11px "JetBrains Mono",monospace;letter-spacing:.12em;text-transform:uppercase;text-decoration:none;color:var(--ink);border-bottom:1px solid var(--ink);padding-bottom:2px}
.job.lg .apply{color:var(--red);border-color:var(--red)}
.apply:hover{color:var(--red);border-color:var(--red)}
.sub{display:block;font-size:10.5px;color:var(--muted);margin-top:4px}
.empty{padding:18px 0;margin:0;color:var(--muted);border-bottom:1px solid var(--line);font-style:italic;font-family:Fraunces,Georgia,serif;font-size:16px}
details{margin:-24px 0 40px}
summary{cursor:pointer;padding:12px 0;font:500 11px "JetBrains Mono",monospace;color:var(--muted);letter-spacing:.1em;text-transform:uppercase}
details .list{border-top:1px solid var(--line)}
/* Boards: a plain two-column index, a dot per board. */
.boards{display:grid;grid-template-columns:repeat(2,1fr);column-gap:32px}
.board{display:flex;justify-content:space-between;gap:12px;align-items:baseline;padding:9px 0;border-bottom:1px solid var(--line);font-size:13.5px}
.board .name{display:flex;align-items:center;gap:8px;font-weight:500}
.board .dot{animation:none;width:6px;height:6px;flex:none}
.board.bad .dot{background:var(--red)}
.board.unknown .dot{background:var(--muted)}
.board .meta{margin:0;text-align:right}
.board .err{color:var(--red)}
/* Get alerts */
.alerts{display:grid;grid-template-columns:repeat(auto-fit,minmax(260px,1fr));gap:32px;padding-top:18px}
.alert-col h3{margin-bottom:6px}
.field{width:100%;box-sizing:border-box;margin:12px 0 6px;padding:10px 12px;font:15px Inter,system-ui,sans-serif;color:var(--ink);background:transparent;border:1px solid var(--line);border-radius:8px}
.field:focus{outline:2px solid var(--red);outline-offset:1px}
.check{display:flex;gap:10px;align-items:center;padding:8px 0;border-bottom:1px solid var(--line);font-size:14px}
.check input{accent-color:var(--red);width:16px;height:16px}
.cf-turnstile{margin-top:14px}
.btn{margin-top:14px;font:500 11px "JetBrains Mono",monospace;letter-spacing:.12em;text-transform:uppercase;color:var(--paper);background:var(--ink);border:0;border-radius:8px;padding:11px 16px;cursor:pointer}
.btn:hover{background:var(--red)}
.steps{margin:8px 0 8px;padding-left:18px;font-size:14px;color:var(--ink)}
.steps li{margin:0 0 8px}
.steps a{color:var(--red)}
footer{margin-top:40px;font-size:11px;color:var(--muted);font-family:"JetBrains Mono",monospace;letter-spacing:.04em}
@media (max-width:640px){
  .stats{grid-template-columns:repeat(2,1fr)}
  .stat:nth-child(3){border-left:0;padding-left:0}
  .stat:nth-child(n+3){border-top:1px solid var(--line)}
  .sec-head .kicker{display:none}
  .job{flex-direction:column;align-items:stretch;gap:10px}
  .apply{align-self:flex-start}
  .boards{grid-template-columns:1fr}
}
</style>
</head>
<body>
<div class="wrap">
<header>
  <span class="eyebrow">Job Watch · ${esc(HOME.label)} · ${HOME.radiusMiles} mi</span>
  <h1>EMT <em>Job</em> Watch</h1>
  <p class="lede">911 EMT-B positions first, then firefighter trainee and recruit openings. Checked every minute; you get a push the moment one posts.</p>
  <svg class="ekg" viewBox="0 0 880 36" preserveAspectRatio="none" aria-hidden="true"><path pathLength="1" d="M0 22 H300 L318 22 L330 6 L344 34 L356 14 L366 22 H560 L572 22 L582 10 L594 30 L604 22 H880"/></svg>
  <span class="pill${failing.length ? " bad" : ""}"><span class="dot"></span>${
    failing.length ? `${failing.length} of ${boards.length} boards failing` : `${boards.length} boards healthy`
  } · checked ${esc(ago(lastCheck || null, now))}</span>
</header>

<div class="stats">
  <div class="stat primary"><div class="num">${emt.length}</div><span class="label">Open EMT jobs</span></div>
  <div class="stat"><div class="num">${ff.length}</div><span class="label">FF recruit openings</span></div>
  <div class="stat"><div class="num">${newToday}</div><span class="label">New in 24h</span></div>
  <div class="stat"><div class="num">${boards.length - failing.length}/${boards.length}</div><span class="label">Boards up</span></div>
</div>


${section("EMT positions", "Priority", emt, now, "lg", "No open EMT positions right now. You'll get a push the moment one posts.")}

${section("Firefighter recruit", "Department runs the academy", ff, now, "sm", "No trainee or recruit openings right now.")}

${alertsSection(env)}

${
  gone.length
    ? `<details><summary>No longer listed (${gone.length}, last 30 days)</summary><div class="list">${gone
        .toSorted((a, b) => (a.category === b.category ? 0 : a.category === "ff" ? 1 : -1))
        .map((j) => jobCard(j, now, "sm"))
        .join("")}</div></details>`
    : ""
}

<section>
  <div class="sec-head"><h2>Boards</h2><span class="kicker">${boards.length} sources</span></div>
  <div class="boards">${boards
    .map(({ name, s }) => {
      const bad = s && isFailing(s);
      const state = !s ? "unknown" : bad ? "bad" : "ok";
      const meta = !s
        ? "not checked yet"
        : bad
          ? `<span class="err">${esc((s.last_error ?? "failing").slice(0, 80))}</span>${s.next_attempt && s.next_attempt > now ? ` · retry ${until(s.next_attempt, now)}` : ""}`
          : `${s.last_count ?? 0} listings · ok ${ago(s.last_ok, now)}`;
      return `<div class="board ${state}"><div class="name"><span class="dot"></span>${esc(name)}</div><div class="meta">${meta}</div></div>`;
    })
    .join("")}</div>
</section>

<footer>Updated ${esc(fmtPT(now))} PT · refreshes every minute</footer>
</div>
<script>
// Refresh every minute, but not while someone is filling in the alerts form.
setInterval(() => {
  const busy = document.activeElement?.closest("form") || [...document.querySelectorAll(".field")].some((f) => f.value);
  if (!busy) location.reload();
}, 60_000);
</script>
</body>
</html>`;
  return new Response(html, { headers: { "content-type": "text/html; charset=utf-8" } });
}
