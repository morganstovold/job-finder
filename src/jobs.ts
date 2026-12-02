import type { WorkerEnv } from "../alchemy.run.ts";
import { categorize } from "./filter.ts";
import { enqueue, jobMessages } from "./notify.ts";
import { subscriberMessages } from "./subscribers.ts";
import type { Job } from "./types.ts";

/** "Still listed" timestamps only need refreshing this often (saves D1 writes at one run a minute). */
export const TOUCH_EVERY_MS = 10 * 60_000;

/** A job that disappears for this long and comes back is alerted again. */
const REALERT_AFTER_MS = 24 * 60 * 60 * 1000;

/**
 * Filter fetched jobs to EMT / FF recruit matches, claim the new ones, and enqueue their alerts.
 * `extra` statements (board status) ride in the same D1 batch.
 */
export async function claimAndNotify(env: WorkerEnv, jobs: Job[], now: number, extra: D1PreparedStatement[] = []) {
  // The same posting can show up on two boards (e.g. an agency page and the GovernmentJobs search) - those have
  // different ids, which is fine: you'd rather hear twice than miss one.
  const matched = jobs.map(categorize).filter((j) => j !== null);
  const unique = [...new Map(matched.map((j) => [j.id, j])).values()];

  // Claim new jobs atomically: INSERT … RETURNING only returns a row to the run that actually inserted
  // (or revived) it, so two overlapping runs (a slow board at one run a minute) can't both alert one job.
  // Re-alert rule: a job unseen for 24h+ that shows up again (a reposted recruitment, same id) counts
  // as new - first_seen resets and it alerts again.
  const claim = env.DB.prepare(
    `INSERT INTO jobs (id, source, title, employer, location, url, posted_at, detail, first_seen, last_seen, category)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?9, ?10)
     ON CONFLICT (id) DO UPDATE SET first_seen = ?9, last_seen = ?9, title = ?3, url = ?6, category = ?10
       WHERE jobs.last_seen < ?9 - ${REALERT_AFTER_MS}
     RETURNING id`,
  );
  const touch = env.DB.prepare(`UPDATE jobs SET last_seen = ?2, title = ?3, url = ?4 WHERE id = ?1 AND last_seen < ?5`);
  const statements = [
    ...unique.map((j) =>
      claim.bind(
        j.id,
        j.source,
        j.title,
        j.employer,
        j.location,
        j.url,
        j.postedAt ?? null,
        j.detail ?? null,
        now,
        j.category,
      ),
    ),
    ...unique.map((j) => touch.bind(j.id, now, j.title, j.url, now - TOUCH_EVERY_MS)),
    ...extra,
  ];
  const batch = statements.length ? await env.DB.batch(statements) : [];
  const fresh = unique.filter((_, i) => (batch[i]?.results?.length ?? 0) > 0);
  if (!fresh.length) return { unique, fresh };

  // If the alerts can't be queued, un-claim these jobs so the next run claims (and alerts) them again,
  // instead of them being marked seen with no alert ever sent.
  try {
    await enqueue(env, jobMessages(fresh, { claimedAt: now }));
  } catch (e) {
    await env.DB.prepare(`DELETE FROM jobs WHERE id IN (SELECT value FROM json_each(?))`)
      .bind(JSON.stringify(fresh.map((j) => j.id)))
      .run();
    throw e;
  }
  // Then everyone who subscribed on the dashboard. Separate from your alerts: a failure here is logged
  // and never un-claims the jobs (you've already been alerted).
  try {
    await enqueue(env, await subscriberMessages(env, fresh, now));
  } catch (e) {
    console.error(`subscriber alerts not queued: ${(e as Error)?.message ?? e}`);
  }
  return { unique, fresh };
}
