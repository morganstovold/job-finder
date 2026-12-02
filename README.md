# EMT Job Watch

A Cloudflare Worker that checks job boards every minute and alerts you the moment a new **EMT-B**
job or **firefighter trainee/recruit** opening near Benicia shows up. It sends an email, plus an
optional push notification.

## What it watches

911 employers and fire agencies only. IFT-focused companies (Royal, Falcon, ProTransport-1, Bay Medic,
NorCal, LIFEwest, AlphaOne, West Coast Medical) are deliberately left out.

| Board                                 | Covers                                                                                                                                                                                                                           | How                                                  |
| ------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------- |
| `careers.gmr.net` (iCIMS)             | AMR, CrowdRx, other GMR brands                                                                                                                                                                                                   | JSON API, filtered by coordinates (60 mi)            |
| governmentjobs.com agency pages       | Every minute: Sac City Fire, Sac Metro Fire, San Ramon Valley, Moraga-Orinda, Palo Alto, Folsom, ConFire, Cosumnes                                                                                                               | each agency's own board, newest first: the fast path |
| governmentjobs.com city/county boards | Every 5 min: San Jose, Oakland, Stockton, Mountain View, Sac County (Airport Fire), and near Benicia: Benicia, Vallejo, Fairfield, Vacaville, Berkeley, Hayward, Alameda, Richmond, Santa Rosa, Petaluma, Davis, West Sacramento | same, slower: mostly firefighter recruit openings    |
| governmentjobs.com search             | Any fire district or city within 75 mi (EMT + firefighter trainee/recruit keywords)                                                                                                                                              | site-wide search: the wide net, every 5 min          |
| SmartRecruiters                       | City of SF: SFFD H-3 EMT/Paramedic and H-2 entry-level Firefighter                                                                                                                                                               | public JSON API                                      |
| FCTC "Now Hiring"                     | Departments recruiting off FCTC's Statewide Eligibility List                                                                                                                                                                     | public page, every 5 min, priority 1                 |
| WFCA job postings (`wfca.com/feed`)   | California fire jobs from small districts not on governmentjobs.com                                                                                                                                                              | RSS feed, every 30 min, nearby agencies only         |

Not covered, so sign up for their own job alerts instead:

- **King-American** (SF 911): its Paycom job board only serves listings to a browser session. Use
  the **Create Job Alerts** button on
  [its board](https://phx.us-west.paycomonline.net/v4/ats/web.php/portal/AD91210A1A43DAB866B5F4021AC8657E/career-page).
- **Falck Northern California** (Alameda 911) and **CalOpps** (small agencies like Benicia,
  Pacifica, San Bruno): both block requests from Cloudflare (403), and neither has another feed.

Each title is sorted into one of two categories, or skipped (`classifyTitle` in `src/filter.ts`,
rules in [`src/config.ts`](src/config.ts), checked with `bun test`):

- **EMT** (EMT-B jobs): excludes paramedic-only jobs, AEMT, instructor and faculty roles, interns,
  event standby, and IFT/interfacility postings (unless the title also says 911). Firefighter titles
  only count here if they say single-role or non-safety.
- **FF Recruit** (entry-level firefighter where the department runs its own academy): Firefighter
  Trainee / Recruit, Fire Recruit, Recruit Firefighter, Probationary Firefighter, Firefighter (Entry
  Level), SFFD H-2. Skips lateral, engineer, captain, inspector, reserve, volunteer, seasonal, and
  paramedic-only titles ("Fire Recruit (EMT/Paramedic)" counts; "Firefighter Recruit - Paramedic"
  doesn't). Plain "Firefighter" or "Firefighter/EMT" stays skipped: those usually require a
  completed academy.

Alerts are labeled by category (push titles start with `EMT:` or `FF Recruit:`), and the dashboard
tags each job.

Postings can close fast (Sac City Fire's single-role EMT closed 14 minutes after opening at 250
applicants; AMR in about 45), so AMR/GMR, the fire agency pages and SF are checked every minute.
The site-wide GovernmentJobs search is only the backup net, FCTC lists recruitments that stay open
for days, and the city/county boards mostly carry firefighter recruit openings, so those get every 5
minutes (the WFCA feed every 30) (`everyMinutes` in `src/config.ts`). A board that fails backs off from its
own pace (1, 2, 4… min; 5, 10, 20… for 5-minute boards, max 60) and returns to normal after one
success. D1 is only written when something changes, about 1,600 rows a day against the free tier's
100k.

Each job alerts **once**, the first time it's seen (tracked in D1). A job that disappears for 24h+
and comes back (a reposted recruitment) alerts again. The first run after deploying
emails everything currently open. If a board fails for 6+ hours (usually because the site changed),
you get one "scraper broken" alert. AMR and Sac City Fire always have listings, so if one
suddenly returns none, that counts as a failure too (a broken parser looks like an empty board). It
still gets checked every minute, since the board might really be empty.

### Alert priority and delivery

Push priority depends on the job type (`PRIORITY` in `src/config.ts`), not the board:

- **911 EMT positions: 2 (emergency).** Repeats every 30s until you acknowledge it, from any board.
- **Firefighter trainee/recruit openings: 0 (normal).** A regular notification that respects your
  Pushover quiet hours: nice to know, not urgent.

Alerts never go out directly. Each one (a push per job, so tapping opens its apply page, plus one
summary email) is a message on the `notify` Cloudflare Queue:

- **Push:** tried 3 times (now, +10s, +30s). If the third try fails, the same alert is **emailed
  right away**, so a broken Pushover costs you under a minute, not an hour of retries.
- **Email:** retried after 10s, 30s, 1m, 2m, 5m… (8 tries).
- A message that still fails lands on `notify-dlq`, which makes one last attempt as a push (the
  channel not being retried by then), then gives up and logs.

Queues deliver at least once, so each alert's dedupe key is recorded in D1 (`sent`) and repeats are
skipped.

### Alerts for other people

The dashboard's **Get alerts** section lets anyone subscribe:

- **Email:** address plus checkboxes (911 EMT jobs, firefighter recruit openings), behind a
  Cloudflare Turnstile spam check. It's double opt-in: they get a "Confirm your EMT Job Watch alerts"
  email, and nothing else is sent until they click it. Every alert email carries "change what you
  get" and "unsubscribe" links plus a one-click `List-Unsubscribe` header. The unsubscribe link
  shows a confirm button (mail scanners open links on their own, so a bare link must not
  unsubscribe anyone). Confirm/manage emails go out at most once per 10 minutes per address.
- **Push:** through [Pushover subscriptions](https://pushover.net/api/subscriptions). They install
  Pushover, pick types and tap Subscribe; Pushover sends them back with their own key, which is
  checked with Pushover before it's stored. They stop from the Pushover app.

Subscribers get their own copy of each alert (one email per subscriber with only their types, or
one push per job at high priority for EMT and normal for FF recruit, never emergency). Their
messages ride the same queue as yours but never fall back to your Pushover or inbox: a few tries,
then dropped. Cloudflare's daily sending cap for new accounts applies to subscriber emails only
(mail to your verified address doesn't count), and a send that hits it is dropped, not retried.
Subscribers are stored in D1 (`subscribers`).

## Setup

1. **Email.** In the Cloudflare dashboard (Email → Email Routing → **Destination addresses**), add the
   inbox you want alerts in and click the verification link Cloudflare emails you. Alerts are sent
   from `no-reply@mail.morgannstovold.com`: deploying registers `mail.morgannstovold.com` with
   Cloudflare Email Sending, which adds DKIM/SPF/bounce records to that subdomain only, so
   morgannstovold.com itself needs no mail setup.
   **Don't enable Email Routing on stovold.dev:** its mail (morgan@stovold.dev) is Google Workspace,
   and enabling routing there would replace its MX records.
2. **Push (optional, the "SMS").** Install [Pushover](https://pushover.net) (iOS/Android, $5 one-time
   after a 30-day trial) and log in. Copy your **user key** from the Pushover dashboard, then create an
   application ("Create an Application/API Token") and copy its **API token**. Each alert links to the
   job's apply page, with a Dashboard link in the message. Alert priority is set per job type (see above).
3. **Push signups for others (optional).** On pushover.net, open your application and choose
   **Create a Subscription**. Copy the subscription URL it gives you into `PUSHOVER_SUBSCRIBE_URL`.
   Without it the dashboard only offers email signups.
4. Copy `.env.example` to `.env` and fill in `NOTIFY_EMAIL`, `PUSHOVER_USER`, `PUSHOVER_TOKEN`, and
   `ADMIN_KEY` (and `PUSHOVER_SUBSCRIBE_URL` from step 3).
5. Deploy:

   ```bash
   bun run deploy
   ```

6. Test: visit `https://jobs.morgannstovold.com/test?key=<ADMIN_KEY>` to send a test alert through
   the queue (add `&priority=2` to try an emergency push), or `/run?key=<ADMIN_KEY>` to run a check
   now. `/` is the dashboard of recent matches and board health.

## Commands

```bash
bun run scan        # hit every board from your laptop and print matches (no deploy needed)
bun run scan --all  # …including non-matches, to see what the filter is dropping
bun run check       # typecheck + oxlint + oxfmt --check + tests
bun run check:fix   # same, but auto-fix lint and formatting
bun run dev         # local worker on :1337 (emails land in .alchemy/local/email)
```

## Adding a company

Add an entry to `SOURCES` in `src/config.ts`:

- Another fire agency on governmentjobs.com: add its slug (the part after `/careers/` in its job
  links) to `FIRE_AGENCIES`. The site-wide search covers it too, just more slowly.
- A board on a new system needs a fetcher in `src/sources.ts`, which returns `Job[]`.

## Why not SMS?

Twilio costs about $1.15/mo for a number plus ~$0.01 per text, and US carriers now require A2P
10DLC or toll-free verification (forms and a few days' wait) before texts deliver reliably. A
Pushover push arrives just as fast for a one-time $5. (ntfy was tried first, but ntfy.sh times out
on requests from Cloudflare Workers.) If you still want real SMS later, it's one more
function in `src/notify.ts`.
