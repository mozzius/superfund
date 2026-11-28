/**
 * Labels accounts by the share of the accounts they follow, and of their
 * followers, that have been taken down (or suspended).
 *
 * Discovery runs off takedowns, not posts: when the firehose says an account
 * was taken down or suspended, or Bluesky's mod service labels it `!takedown`
 * / `!suspend` (which also covers appview-only takedowns the firehose never
 * sees), Constellation's backlinks give us who followed it, and each of those
 * followers gets a "hit". Accounts that follow lots of freshly taken-down
 * accounts float to the top of the candidate list and get a full audit of
 * their follows.
 */
import { Jetstream } from "@skyware/jetstream";
import {
  createLabellerClient,
  FOLLOWER_OF_LABELS,
  TAKEDOWN_LABEL_FAMILIES,
  type AuditDirection,
} from "labeller-client";
import { evaluateAccount, TAKEDOWN_STATUSES, type AuditDeps } from "./audit.ts";
import { loadConfig } from "./config.ts";
import { createDataServer } from "./data-server.ts";
import { FollowerLabeller, FollowerLabelStore } from "./follower-labels.ts";
import { FollowerListSyncer, POINTS, type ListItemRecord } from "./follower-list.ts";
import { PdsSession, RateLimitedError } from "./pds-session.ts";
import {
  isAccountTakedownLabel,
  isExpired,
  MOD_TAKEDOWN_LABELS,
  subscribeLabelStream,
} from "./mod-labels.ts";
import {
  fetchFollowerSample,
  fetchFollowersPage,
  fetchFollowsActor,
  fetchFollowsSample,
  fetchModTakedowns,
  fetchRepoStatus,
  fetchVisibleProfiles,
  RateLimiter,
  requestStats,
} from "./sources.ts";
import { AuditStore, type TakedownQueueResult } from "./store.ts";

const labellerUrl = process.env.LABELLER_URL;
const internalApiKey = process.env.INTERNAL_API_KEY;
if (!labellerUrl || !internalApiKey) {
  throw new Error("LABELLER_URL and INTERNAL_API_KEY must be set");
}

const config = loadConfig();
const labeller = createLabellerClient({ url: labellerUrl, apiKey: internalApiKey });
const store = new AuditStore({
  dbPath: config.dbPath,
  activeTtlMs: config.activeTtlMs,
  inactiveTtlMs: config.inactiveTtlMs,
  evaluationTtlMs: config.labelExpiryMs,
  candidateTtlMs: config.candidateTtlMs,
  maxPendingTakedowns: config.maxPendingTakedowns,
  takedownDedupMs: config.takedownDedupMs,
});
console.log(
  `audit store ready path=${config.dbPath} pendingTakedowns=${store.pendingTakedowns}`,
);

const deps: AuditDeps = {
  store,
  sample: (direction, did, limit) =>
    direction === "follows"
      ? fetchFollowsSample(config.plc, config.pdsHosts, did, limit)
      : fetchFollowerSample(config.constellation, did, limit),
  visibleProfiles: (dids) => fetchVisibleProfiles(config.appview, dids),
  modTakedowns: (dids) => fetchModTakedowns(config.modService, config.modServiceDid, dids),
  repoStatus: (did) => fetchRepoStatus(config.relay, did),
  setLabel: async (did, direction, label) => {
    await labeller.setLabelGroup({
      subject: { uri: did },
      group: TAKEDOWN_LABEL_FAMILIES[direction].map((l) => l.val),
      val: label,
      expiresInMs: config.labelExpiryMs,
    });
  },
};

// --- "Follows X" labels (e.g. listifications-user).

const followerLabelStore = new FollowerLabelStore(config.dbPath);
const labelWrites = new RateLimiter(config.followerLabelRps);
const followerLabeller = new FollowerLabeller(
  followerLabelStore,
  FOLLOWER_OF_LABELS,
  {
    followersPage: (subject, cursor) => fetchFollowersPage(config.appview, subject, cursor),
    checkFollows: (subject, dids) => fetchFollowsActor(config.appview, subject, dids),
    setLabel: async (did, val, on) => {
      await labelWrites.take();
      await labeller.createLabels({
        subject: { uri: did },
        ...(on ? { create: [val] } : { negate: [val] }),
      });
    },
  },
  { resyncMs: config.followerResyncMs, checkDelayMs: config.followerCheckDelayMs },
);

// Lists mirroring those labels, written as the labeler account.
const labelerSession =
  config.labelerIdentifier && config.labelerPassword
    ? new PdsSession({
        identifier: config.labelerIdentifier,
        password: config.labelerPassword,
        entryway: config.labelerEntryway,
      })
    : undefined;
const followerListSyncer = labelerSession
  ? new FollowerListSyncer(
      followerLabelStore,
      FOLLOWER_OF_LABELS,
      {
        listItemsPage: async (cursor) => {
          const data = await labelerSession.get<{
            records?: { uri: string; value?: { list?: unknown; subject?: unknown } }[];
            cursor?: string;
          }>("com.atproto.repo.listRecords", {
            repo: await labelerSession.did(),
            collection: "app.bsky.graph.listitem",
            limit: "100",
            ...(cursor ? { cursor } : {}),
          });
          const items: ListItemRecord[] = [];
          for (const r of data.records ?? []) {
            const { list, subject } = r.value ?? {};
            if (typeof list !== "string" || typeof subject !== "string") continue;
            items.push({ rkey: r.uri.split("/").pop()!, list, subject });
          }
          return { items, cursor: data.cursor };
        },
        createItem: async (list, subject) => {
          const res = await labelerSession.post<{ uri: string }>("com.atproto.repo.createRecord", {
            repo: await labelerSession.did(),
            collection: "app.bsky.graph.listitem",
            record: {
              $type: "app.bsky.graph.listitem",
              list,
              subject,
              createdAt: new Date().toISOString(),
            },
          });
          return res.uri.split("/").pop()!;
        },
        deleteItem: async (rkey) => {
          await labelerSession.post("com.atproto.repo.deleteRecord", {
            repo: await labelerSession.did(),
            collection: "app.bsky.graph.listitem",
            rkey,
          });
        },
      },
      { importMs: config.listImportMs },
    )
  : undefined;

const makeStats = () => ({
  accountEvents: 0,
  /** Takedowns/suspensions reported by the firehose. */
  takedowns: 0,
  modLabelFrames: 0,
  /** Takedowns/suspensions reported by the mod label stream. */
  labelTakedowns: 0,
  /** Already queued from the other source (or an earlier event) within the dedup window. */
  takedownsDuplicate: 0,
  takedownsDropped: 0,
  /** Distinct takedowns queued for fan-out (after dedup). */
  takedownsQueued: 0,
  fannedOut: 0,
  hits: 0,
  evaluated: 0,
  relabelled: 0,
  skipped: 0,
  labelled: 0,
  cleared: 0,
  errors: 0,
  cacheHits: 0,
  modLabelled: 0,
  relayLookups: 0,
});
let stats = makeStats();
let lastStats: Record<string, unknown> = {};
let stopping = false;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function countQueued(result: TakedownQueueResult) {
  if (result === "queued") stats.takedownsQueued++;
  if (result === "duplicate") stats.takedownsDuplicate++;
  if (result === "dropped") stats.takedownsDropped++;
}

// --- Jetstream: #account events (always sent, whatever the collections) feed
// takedown discovery; follow records keep the "follows X" labels in sync.

const MOD_LABELS_CURSOR_KEY = "mod_labels_cursor";
let latestCursor = store.loadCursor();
let savedCursor = latestCursor;
let modCursor = store.loadCursor(MOD_LABELS_CURSOR_KEY);
let savedModCursor = modCursor;
let lastEventAt = Date.now();

function flushCursors() {
  if (latestCursor !== undefined && latestCursor !== savedCursor) {
    store.saveCursor(latestCursor);
    savedCursor = latestCursor;
  }
  if (modCursor !== undefined && modCursor !== savedModCursor) {
    store.saveCursor(modCursor, MOD_LABELS_CURSOR_KEY);
    savedModCursor = modCursor;
  }
}
const cursorFlush = setInterval(flushCursors, 5_000);
cursorFlush.unref();

function connect() {
  const jetstream = new Jetstream({
    wantedCollections: ["app.bsky.graph.follow"],
    endpoint: process.env.JETSTREAM_ENDPOINT,
    cursor: latestCursor,
  });
  let retired = false;
  const reconnect = (reason: string) => {
    if (retired) return;
    retired = true;
    clearInterval(watchdog);
    try {
      jetstream.close();
    } catch (err) {
      console.error("[jetstream] close failed", err);
    }
    console.warn(`[jetstream] reconnecting (${reason})`);
    setTimeout(connect, 3000);
  };
  lastEventAt = Date.now();
  const watchdog = setInterval(() => {
    if (Date.now() - lastEventAt > 120_000) reconnect("no events for 120s");
  }, 15_000);
  watchdog.unref();

  jetstream.on("account", (event) => {
    if (retired) return;
    lastEventAt = Date.now();
    latestCursor = event.time_us;
    stats.accountEvents++;
    const { did, active, status } = event.account;
    try {
      store.applyAccountEvent(did, active, status);
      if (!active && status && TAKEDOWN_STATUSES.has(status)) {
        stats.takedowns++;
        countQueued(store.addPendingTakedown(did));
      }
    } catch (err) {
      console.error("[account] failed to record status", err);
    }
  });

  jetstream.onCreate("app.bsky.graph.follow", (event) => {
    if (retired) return;
    lastEventAt = Date.now();
    latestCursor = event.time_us;
    const subject = (event.commit.record as { subject?: unknown }).subject;
    if (!followerLabeller.isTarget(subject)) return;
    followerLabeller
      .onFollow(event.did, event.commit.rkey, subject)
      .catch((err) => console.error(`[follower-labels] follow failed did=${event.did}`, err));
  });

  jetstream.onDelete("app.bsky.graph.follow", (event) => {
    if (retired) return;
    lastEventAt = Date.now();
    latestCursor = event.time_us;
    followerLabeller
      .onUnfollow(event.did, event.commit.rkey)
      .catch((err) => console.error(`[follower-labels] unfollow failed did=${event.did}`, err));
  });

  jetstream.on("identity", (event) => {
    if (retired) return;
    lastEventAt = Date.now();
    latestCursor = event.time_us;
  });

  jetstream.on("open", () => console.log("[jetstream] connected"));
  jetstream.on("close", () => reconnect("closed"));
  jetstream.on("error", (err) => console.error("[jetstream] error", err));
  jetstream.start();
}

// --- Bluesky's mod label stream: account !takedown / !suspend labels. Most of
// these takedowns also reach the firehose (the store dedups them); the rest are
// appview-only takedowns of accounts on other PDSes.

function startModLabelStream() {
  subscribeLabelStream({
    serviceUrl: config.modService.baseUrl,
    cursor: () => modCursor,
    onLabels: (seq, labels) => {
      modCursor = seq;
      stats.modLabelFrames++;
      const now = Date.now();
      for (const label of labels) {
        if (!isAccountTakedownLabel(label, config.modServiceDid)) continue;
        const did = label.uri;
        if (label.neg) {
          // Reversed (or swapped for the other kind): look it up fresh next time.
          store.forgetStatus(did);
          continue;
        }
        if (isExpired(label, now)) continue;
        store.setStatuses([[did, MOD_TAKEDOWN_LABELS[label.val]!]]);
        stats.labelTakedowns++;
        countQueued(store.addPendingTakedown(did));
      }
    },
    onErrorFrame: (error) => {
      // Our cursor is ahead of the service (its sequence was reset): tail live.
      if (error === "FutureCursor") modCursor = undefined;
    },
  });
}

// --- Fan-out: each takedown gives a hit to its most recent followers.

async function fanOutWorker() {
  while (!stopping) {
    const did = store.takePendingTakedown();
    if (!did) {
      await sleep(5_000);
      continue;
    }
    try {
      const { dids } = await fetchFollowerSample(config.constellation, did, config.takedownFanout);
      store.addHits(dids);
      stats.fannedOut++;
      stats.hits += dids.length;
    } catch (err) {
      stats.errors++;
      console.error(`[fanout] failed did=${did}`, err);
    }
  }
}

// --- Audit: labelled accounts due a refresh first, then the top candidates.
// A candidate gets both checks: its follows (the main signal) and its
// followers. A taken-down account's own follow list can't be read any more,
// so there's no direct way to find who the bots were following; accounts
// near takedowns are where bot networks cluster, so they're the pool for both.

const DIRECTIONS: readonly AuditDirection[] = ["follows", "followers"];

interface Job {
  did: string;
  why: string;
  directions: readonly AuditDirection[];
}

function nextJob(): Job | undefined {
  for (const direction of DIRECTIONS) {
    const did = store.dueForRelabel(direction, config.relabelMs);
    if (did) return { did, why: "relabel", directions: [direction] };
  }
  while (true) {
    const candidate = store.takeCandidate(config.minHits, config.cooldownMs);
    if (!candidate) return undefined;
    // Followers that were themselves taken down / deleted can't be audited.
    const status = store.getStatuses([candidate.did]).get(candidate.did);
    if (status && status !== "active") continue;
    return { did: candidate.did, why: `hits=${candidate.hits}`, directions: DIRECTIONS };
  }
}

async function auditWorker(id: number) {
  while (!stopping) {
    const job = nextJob();
    if (!job) {
      await sleep(5_000);
      continue;
    }
    const { did, why } = job;
    for (const direction of job.directions) {
      try {
        const r = await evaluateAccount(did, direction, deps, config);
        stats.evaluated++;
        if (why === "relabel") stats.relabelled++;
        stats.cacheHits += r.cacheHits;
        stats.modLabelled += r.modLabelled;
        stats.relayLookups += r.relayLookups;
        if (r.skipped) stats.skipped++;
        if (r.labelCall === "set") stats.labelled++;
        if (r.labelCall === "clear") stats.cleared++;
        if (!r.skipped) {
          console.log(
            `[audit w${id}] did=${did} ${direction} ${why} sampled=${r.sampled} counted=${r.counted} ` +
              `takendown=${r.takendown} pct=${r.percent?.toFixed(2)} ` +
              `bucket=${r.previousBucket ?? "-"}->${r.bucket} label=${r.label ?? "-"} ` +
              `cacheHits=${r.cacheHits} mod=${r.modLabelled} relay=${r.relayLookups}`,
          );
        }
      } catch (err) {
        stats.errors++;
        // Don't spin on an account we can't read (PDS down, repo gone, ...).
        if (why === "relabel") store.touchEvaluation(did, direction);
        console.error(`[audit w${id}] failed did=${did} ${direction} ${why}`, err);
      }
    }
  }
}

// --- "Follows X" backfill and still-follows checks, both slow.

async function followerBackfillWorker() {
  while (!stopping) {
    let worked = false;
    try {
      worked = await followerLabeller.backfillStep();
    } catch (err) {
      stats.errors++;
      console.error("[follower-labels] backfill page failed", err);
    }
    await sleep(worked ? config.followerPageMs : 60_000);
  }
}

async function followerCheckWorker() {
  while (!stopping) {
    let worked = false;
    try {
      worked = await followerLabeller.checkStep();
    } catch (err) {
      stats.errors++;
      console.error("[follower-labels] check failed", err);
    }
    if (!worked) await sleep(10_000);
  }
}

async function followerListWorker() {
  if (!followerListSyncer || !labelerSession) {
    console.log("[follower-list] LABELER_IDENTIFIER / LABELER_PASSWORD not set; list sync off");
    return;
  }
  // Only lists in the labeler's own repo can be written to.
  try {
    const did = await labelerSession.did();
    for (const t of followerListSyncer.targets) {
      if (!t.listUri.startsWith(`at://${did}/`)) {
        console.error(`[follower-list] ${t.listUri} isn't owned by ${did}; list sync off`);
        return;
      }
    }
    console.log(`[follower-list] logged in as ${did}; syncing ${followerListSyncer.targets.length} list(s)`);
  } catch (err) {
    console.error("[follower-list] login failed; list sync off", err);
    return;
  }

  // One point's worth of time at the configured create rate.
  const pointMs = 3_600_000 / (config.listWritesPerHour * POINTS.create);
  while (!stopping) {
    try {
      const step = await followerListSyncer.step();
      if (step === "idle") await sleep(60_000);
      else if (step === "import") await sleep(1_000);
      else await sleep(pointMs * POINTS[step]);
    } catch (err) {
      if (err instanceof RateLimitedError) {
        const waitMs = Math.max(err.resetAtMs - Date.now(), 60_000);
        console.warn(`[follower-list] PDS rate limit hit; pausing ${Math.round(waitMs / 60_000)}m`);
        await sleep(waitMs);
      } else {
        stats.errors++;
        console.error("[follower-list] step failed", err);
        await sleep(30_000);
      }
    }
  }
}

// --- Housekeeping.

const STATS_MS = 60_000;
let lastHeartbeatAt = Date.now();
const heartbeat = setInterval(() => {
  lastHeartbeatAt = Date.now();
  const s = stats;
  stats = makeStats();
  lastStats = { ...s, pendingTakedowns: store.pendingTakedowns, windowSec: STATS_MS / 1000 };
  const reqs = Object.entries(requestStats.requests)
    .map(([k, v]) => `${k}=${v}`)
    .join(" ");
  requestStats.requests = {};
  const mem = process.memoryUsage();
  console.log(
    `[stats 60s] accountEvents=${s.accountEvents} takedowns=${s.takedowns} ` +
      `modLabelFrames=${s.modLabelFrames} labelTakedowns=${s.labelTakedowns} ` +
      `duplicate=${s.takedownsDuplicate} dropped=${s.takedownsDropped} ` +
      `pendingTakedowns=${store.pendingTakedowns} ` +
      `fannedOut=${s.fannedOut} hits=${s.hits} evaluated=${s.evaluated} relabelled=${s.relabelled} ` +
      `skipped=${s.skipped} labelled=${s.labelled} cleared=${s.cleared} errors=${s.errors} ` +
      `cacheHits=${s.cacheHits} modLabelled=${s.modLabelled} relayLookups=${s.relayLookups} ` +
      `reqs[${reqs}] ` +
      `retries=${requestStats.retries} rss=${(mem.rss / 1048576).toFixed(1)}MB ` +
      `uptimeSec=${Math.round(process.uptime())}`,
  );
  const f = followerLabeller.stats;
  followerLabeller.stats = { labelled: 0, unlabelled: 0, pages: 0, checks: 0 };
  const l = followerListSyncer?.stats;
  if (followerListSyncer) followerListSyncer.stats = { created: 0, deleted: 0, importPages: 0 };
  try {
    store.recordMinute({
      takedowns: s.takedownsQueued,
      fannedOut: s.fannedOut,
      evaluated: s.evaluated,
      labelled: s.labelled,
      cleared: s.cleared,
      errors: s.errors,
      followerLabelled: f.labelled,
      followerUnlabelled: f.unlabelled,
      listCreated: l?.created ?? 0,
      listDeleted: l?.deleted ?? 0,
    });
  } catch (err) {
    console.error("[stats] failed to record minute", err);
  }
  for (const target of FOLLOWER_OF_LABELS) {
    const c = followerLabelStore.counts(target.subject);
    const b = followerLabelStore.getBackfill(target.subject);
    if (target.listUri && l) {
      const lc = followerLabelStore.listCounts(target.subject);
      const imp = followerLabelStore.getListImport(target.subject);
      console.log(
        `[follower-list 60s] ${target.val} created=${l.created} deleted=${l.deleted} ` +
          `importPages=${l.importPages} listed=${lc.listed} toAdd=${lc.toAdd} toRemove=${lc.toRemove} ` +
          `import=${imp.inProgress ? "running" : "idle"}`,
      );
    }
    console.log(
      `[follower-labels 60s] ${target.val} labelled+=${f.labelled} unlabelled+=${f.unlabelled} ` +
        `pages=${f.pages} checks=${f.checks} totalLabelled=${c.labelled} ` +
        `pendingChecks=${c.pendingChecks} pass=${b.pass} ${b.inProgress ? "backfilling" : "idle"}`,
    );
  }
}, STATS_MS);
heartbeat.unref();

const stallWatchdog = setInterval(() => {
  if (Date.now() - lastHeartbeatAt > STATS_MS * 3) {
    console.error("[watchdog] heartbeat stalled — exiting");
    process.exit(1);
  }
}, STATS_MS);
stallWatchdog.unref();

const pruneTimer = setInterval(() => {
  try {
    const startedAt = Date.now();
    const deleted = store.prune();
    console.log(`[prune] deleted=${deleted} durMs=${Date.now() - startedAt}`);
  } catch (err) {
    console.error("[prune] failed", err);
  }
}, 60 * 60_000);
pruneTimer.unref();

process.on("uncaughtException", (err) => console.error("[fatal] uncaughtException", err));
process.on("unhandledRejection", (reason) => console.error("[fatal] unhandledRejection", reason));

const shutdown = () => {
  stopping = true;
  dataServer.close();
  flushCursors();
  store.close();
  followerLabelStore.close();
  process.exit(0);
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);

const port = Number(process.env.PORT ?? 14833);
const dataServer = createDataServer(store, internalApiKey, () => lastStats, () =>
  FOLLOWER_OF_LABELS.map((t) => {
    const backfill = followerLabelStore.getBackfill(t.subject);
    const listImport = followerLabelStore.getListImport(t.subject);
    return {
      val: t.val,
      name: t.name,
      handle: t.handle,
      subject: t.subject,
      listUri: t.listUri ?? null,
      ...followerLabelStore.counts(t.subject),
      backfill: {
        pass: backfill.pass,
        inProgress: backfill.inProgress,
        completedAt: backfill.completedAtMs ? new Date(backfill.completedAtMs).toISOString() : null,
      },
      list: t.listUri
        ? {
            enabled: !!followerListSyncer,
            writesPerHour: config.listWritesPerHour,
            importInProgress: listImport.inProgress,
            ...followerLabelStore.listCounts(t.subject),
          }
        : null,
    };
  }),
);
dataServer.listen(port, "::", () => console.log(`data server listening on :${port}`));

connect();
startModLabelStream();
void fanOutWorker();
void followerBackfillWorker();
void followerCheckWorker();
void followerListWorker();
for (let i = 0; i < config.concurrency; i++) void auditWorker(i);
