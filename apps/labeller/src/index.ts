import { LabelerServer } from "@skyware/labeler";
import { createInternalServer } from "./internal.ts";
import { registerDashboardRoutes } from "./dashboard.ts";
import { ensureIndexes } from "./db.ts";
import { compactLabelsDb } from "./compact.ts";

const did = process.env.LABELER_DID;
const signingKey = process.env.SIGNING_KEY;
const internalApiKey = process.env.INTERNAL_API_KEY;
if (!did || !signingKey) {
  throw new Error("LABELER_DID and SIGNING_KEY must be set");
}
if (!internalApiKey) {
  throw new Error("INTERNAL_API_KEY must be set");
}
if (!/^did:[a-z]+:[a-zA-Z0-9._:%-]+$/.test(did)) {
  throw new Error(`LABELER_DID does not look like a valid DID: ${did}`);
}

const volumePath = process.env.RAILWAY_VOLUME_MOUNT_PATH;
const dbPath = volumePath ? `${volumePath}/labels.db` : "./labels.db";
const publicPort = Number(process.env.PORT ?? 14831);
const internalPort = Number(process.env.INTERNAL_PORT ?? 14832);

/**
 * Has the following labels configured:
 *
 * ID: `fucked-up-replyref`
 * Name: Fucked up replyRef
 * Description: This post has malformed metadata, indicative of a shoddily implemented client or bot
 * Type: Posts
 * Severity: Informational
 *
 * ID: `doesnt-know-how-replyrefs-work`
 * Name: Has posts with fucked up replyRefs
 * Description: Has posted with malformed metadata within the last 30 days, indicative of a shoddily implemented client or bot
 * Type: Posts
 * Severity: Informational
 *
 * Account labels set by apps/follows-audit: the share of an account's follows,
 * and of its followers, that have been taken down. At most one label per
 * family is active per account. Declared with `pnpm -F labeller label-defs`;
 * see scripts/add-label-defs.ts.
 *
 * ID: `follows-takendown-one` / `-five` / `-ten` / `-twenty` / `-thirty` / `-forty` / `-fifty`
 * Name: 1–5% … 50%+ of follows taken down
 * Type: Accounts
 * Severity: Informational
 *
 * ID: `followers-takendown-twenty` / `-thirty` / `-forty` / `-fifty`
 * Name: 20–30% … 50%+ of followers taken down
 * Type: Accounts
 * Severity: Informational
 *
 * ID: `listifications-user`
 * Name: Listifications user
 * Description: Follows @listifications.app.
 * Type: Accounts
 * Severity: Informational
 * Set by apps/follows-audit for every follower of listifications.app (removed
 * on unfollow); see packages/labeller-client/src/labels.ts FOLLOWER_OF_LABELS.
 */

// One-off: set COMPACT_LABELS_DB=1 for a single deploy, then unset it.
if (process.env.COMPACT_LABELS_DB === "1") {
  compactLabelsDb(dbPath);
}

const labeler = new LabelerServer({ did, signingKey, dbPath });

// Skyware's constructor schedules fastifyWebsocket + its own routes in a
// `void register(...).then(...)` microtask, outside fastify's boot tracking.
// Adding our routes to labeler.app synchronously after construction slots them
// ahead of skyware's .then() in the boot queue in a way that deadlocks ready()
// — listen() then never binds, with no error surfaced. Yielding a macrotask
// first lets skyware's microtask flush so our routes land in a settled queue.
await new Promise<void>((resolve) => setImmediate(resolve));

await ensureIndexes(labeler);

registerDashboardRoutes(labeler, {
  followsAuditUrl: process.env.FOLLOWS_AUDIT_URL,
  listBlocksUrl: process.env.LIST_BLOCKS_URL,
  internalApiKey,
});

labeler.start({ port: publicPort, host: "::" }, (error, address) => {
  if (error) {
    console.error("labeller public server failed to start", error);
    process.exit(1);
  }
  console.log(`labeller public listening on ${address}`);
});

const internal = createInternalServer(labeler, internalApiKey);
internal.listen({ port: internalPort, host: "::" }, (error, address) => {
  if (error) {
    console.error("labeller internal server failed to start", error);
    process.exit(1);
  }
  console.log(`labeller internal listening on ${address}`);
});

const fmtMB = (bytes: number) => `${(bytes / 1024 / 1024).toFixed(1)}MB`;
const HEARTBEAT_INTERVAL_MS = 30_000;
let lastHeartbeatAt = Date.now();

const heartbeat = setInterval(async () => {
  lastHeartbeatAt = Date.now();
  const mem = process.memoryUsage();
  const connections = (labeler as unknown as {
    connections: Map<string, Set<unknown>>;
  }).connections;
  const subs = connections.get("com.atproto.label.subscribeLabels")?.size ?? 0;
  let maxLabelId = 0;
  try {
    // No COUNT(*) here — it's a full scan, and this runs every 30s.
    const row = await labeler.db.execute({
      sql: "SELECT MAX(id) AS maxId FROM labels",
      args: [],
    });
    maxLabelId = Number(row.rows[0]?.maxId ?? 0);
  } catch (err) {
    console.error("[heartbeat] db query failed", err);
  }
  console.log(
    `[heartbeat] rss=${fmtMB(mem.rss)} heapUsed=${fmtMB(mem.heapUsed)}/` +
      `${fmtMB(mem.heapTotal)} ext=${fmtMB(mem.external)} subs=${subs} ` +
      `maxId=${maxLabelId} ` +
      `uptimeSec=${Math.round(process.uptime())}`,
  );
}, HEARTBEAT_INTERVAL_MS);
heartbeat.unref();

// Watchdog: if the heartbeat hasn't run in ~3 intervals the event loop is
// likely stalled. Exit so Railway restarts us. Uses an unrefed interval at a
// different cadence so a single missed tick doesn't fire it.
const WATCHDOG_STALL_MS = HEARTBEAT_INTERVAL_MS * 3;
const watchdog = setInterval(() => {
  const sinceMs = Date.now() - lastHeartbeatAt;
  if (sinceMs > WATCHDOG_STALL_MS) {
    console.error(
      `[watchdog] heartbeat stalled for ${Math.round(sinceMs / 1000)}s — exiting`,
    );
    process.exit(1);
  }
}, HEARTBEAT_INTERVAL_MS);
watchdog.unref();

process.on("uncaughtException", (err) => {
  console.error("[fatal] uncaughtException", err);
});
process.on("unhandledRejection", (reason) => {
  console.error("[fatal] unhandledRejection", reason);
});

let shuttingDown = false;
const shutdown = async (signal: string) => {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[shutdown] ${signal} — closing listeners`);
  clearInterval(heartbeat);

  const closeTimeout = 10_000;
  const withTimeout = <T>(label: string, p: Promise<T>) =>
    Promise.race([
      p.then(() => console.log(`[shutdown] ${label} closed`)),
      new Promise<void>((resolve) =>
        setTimeout(() => {
          console.warn(`[shutdown] ${label} close timed out after ${closeTimeout}ms`);
          resolve();
        }, closeTimeout),
      ),
    ]);

  await Promise.all([
    withTimeout("public", labeler.app.close()),
    withTimeout("internal", internal.close()),
  ]);
  try {
    labeler.db.close();
    console.log("[shutdown] db closed");
  } catch (err) {
    console.warn("[shutdown] db close failed", err);
  }
  console.log("[shutdown] bye");
  process.exit(0);
};
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));
