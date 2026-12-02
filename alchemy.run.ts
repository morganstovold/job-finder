import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Alchemy from "alchemy";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";

// Cloudflare's published Turnstile test keys: always pass, any hostname. Used outside prod.
const TEST_TURNSTILE = {
  sitekey: "1x00000000000000000000AA",
  secret: Redacted.make("1x0000000000000000000000000000000AA"),
};

const ZONE = "morgannstovold.com";
const DOMAIN = `jobs.${ZONE}`;
/**
 * Alert emails are sent from the Cloudflare Email Sending subdomain mail.morgannstovold.com (set up in
 * the dashboard, not managed here). Its DKIM/SPF/bounce records live on that subdomain only, so
 * morgannstovold.com itself needs no mail setup.
 */
const MAIL_DOMAIN = `mail.${ZONE}`;

/**
 * Every outbound alert goes through `notify` (retried with backoff); messages that exhaust their
 * retries land on `notify-dlq`, whose consumer makes one last attempt over the other channel.
 * Named per stage so the consumer can tell the two apart (`batch.queue`).
 */
const NotifyQueues = Effect.gen(function* () {
  const stage = yield* Alchemy.Stage;
  const queue = yield* Cloudflare.Queues.Queue("Notify", { name: `job-finder-notify-${stage}` });
  const dlq = yield* Cloudflare.Queues.Queue("NotifyDlq", { name: `job-finder-notify-dlq-${stage}` });
  return { queue, dlq };
});

export const Worker = Cloudflare.Worker(
  "JobWatch",
  Effect.gen(function* () {
    // Only prod claims the custom domain, so `bun run dev` / other stages don't fight over it.
    const isProd = (yield* Alchemy.Stage) === "prod";
    const { queue, dlq } = yield* NotifyQueues;
    // Bot check on the public email signup form.
    const turnstile = isProd
      ? yield* Cloudflare.Turnstile.Widget("SubscribeForm", { domains: [DOMAIN], mode: "managed" })
      : TEST_TURNSTILE;
    return {
      main: "./src/worker.ts",
      domain: isProd ? DOMAIN : undefined,
      // Every minute: postings can close within 15 minutes. Each board's own pace is in src/config.ts.
      crons: ["* * * * *"],
      env: {
        DB: Cloudflare.D1.Database("JobsDb", { migrations: "./migrations" }),
        NOTIFY: queue,
        NOTIFY_DLQ_NAME: dlq.queueName,
        // Cloudflare send_email binding (sends from MAIL_DOMAIN); the recipient must be a verified
        // destination address on the account.
        EMAIL: Cloudflare.Email.SendEmail("Email"),
        NOTIFY_EMAIL: Config.String("NOTIFY_EMAIL"),
        // Sender for alert emails; must be on the sending subdomain (MAIL_DOMAIN).
        FROM_EMAIL: Config.String("FROM_EMAIL").pipe(Config.withDefault(`no-reply@${MAIL_DOMAIN}`)),
        // Optional Pushover push alerts: app API token + your user key. Leave empty to disable.
        PUSHOVER_TOKEN: Config.Redacted("PUSHOVER_TOKEN").pipe(Config.withDefault(Redacted.make(""))),
        PUSHOVER_USER: Config.Redacted("PUSHOVER_USER").pipe(Config.withDefault(Redacted.make(""))),
        TURNSTILE_SITE_KEY: turnstile.sitekey,
        TURNSTILE_SECRET: turnstile.secret,
        // Optional: Pushover subscription URL (pushover.net → your app → Subscriptions) that lets other
        // people sign up for push alerts. Empty hides the push signup.
        PUSHOVER_SUBSCRIBE_URL: Config.String("PUSHOVER_SUBSCRIBE_URL").pipe(Config.withDefault("")),
        // Optional: enables /run?key=… and /test?key=…
        ADMIN_KEY: Config.String("ADMIN_KEY").pipe(Config.withDefault("")),
        // The worker's public URL - cron runs have no request to learn it from. Linked from push alerts.
        DASHBOARD_URL: isProd ? `https://${DOMAIN}` : "http://localhost:1337",
      },
    };
  }),
);

export type WorkerEnv = Cloudflare.InferEnv<typeof Worker>;

export default Alchemy.Stack(
  "job-finder",
  { providers: Cloudflare.providers(), state: Cloudflare.state() },
  Effect.gen(function* () {
    const worker = yield* Worker;
    const { queue, dlq } = yield* NotifyQueues;
    yield* Cloudflare.Queues.Consumer("NotifyConsumer", {
      queueId: queue.queueId,
      scriptName: worker.workerName,
      deadLetterQueue: dlq.queueName,
      // ~8 retries with the consumer's own short backoff (10s, 30s, 1m, 2m, 5m…); deliver fast.
      settings: { batchSize: 10, maxWaitTimeMs: 1000, maxRetries: 8, retryDelay: 10 },
    });
    // Without a consumer, dead-lettered messages would expire unseen.
    yield* Cloudflare.Queues.Consumer("NotifyDlqConsumer", {
      queueId: dlq.queueId,
      scriptName: worker.workerName,
      settings: { batchSize: 10, maxWaitTimeMs: 1000, maxRetries: 2 },
    });
    return { url: worker.url };
  }),
);
