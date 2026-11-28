import { BSKY_MOD_DID } from "./mod-labels.ts";
import { HostLimiters, RateLimiter, type Upstream } from "./sources.ts";

const DAY_MS = 86_400_000;
const num = (name: string, fallback: number) => {
  const raw = process.env[name];
  const value = raw === undefined || raw === "" ? fallback : Number(raw);
  if (!Number.isFinite(value) || value <= 0) throw new Error(`${name} must be a positive number`);
  return value;
};

export function loadConfig() {
  const volumePath = process.env.RAILWAY_VOLUME_MOUNT_PATH;
  return {
    dbPath:
      process.env.AUDIT_DB_PATH ?? (volumePath ? `${volumePath}/audit.db` : "./audit.db"),

    /** How many of an account's most recent follows to check. */
    sampleSize: num("FOLLOWS_SAMPLE_SIZE", 1000),
    /** Need at least this many countable accounts in the sample. */
    minCounted: num("MIN_COUNTED", 50),

    /** How many of a taken-down account's most recent followers get a hit. */
    takedownFanout: num("TAKEDOWN_FANOUT", 1000),
    /** Evaluate a candidate once it follows this many freshly taken-down accounts. */
    minHits: num("MIN_HITS", 3),
    /** Don't re-evaluate the same account more often than this. */
    cooldownMs: num("COOLDOWN_HOURS", 24) * 3_600_000,
    /** Re-check labelled accounts this often so their labels don't lapse. */
    relabelMs: num("RELABEL_DAYS", 14) * DAY_MS,
    labelExpiryMs: num("LABEL_EXPIRY_DAYS", 30) * DAY_MS,
    candidateTtlMs: num("CANDIDATE_TTL_DAYS", 14) * DAY_MS,
    maxPendingTakedowns: num("MAX_PENDING_TAKEDOWNS", 50_000),
    /**
     * Fan out each account's takedown once per this window. The firehose and
     * the mod label stream both report most takedowns, often minutes apart.
     */
    takedownDedupMs: num("TAKEDOWN_DEDUP_DAYS", 30) * DAY_MS,

    /** "Follows X" labels: pace of label writes (backfill and live share it). */
    followerLabelRps: num("FOLLOWER_LABEL_RPS", 5),
    /** Minimum gap between getFollowers pages during a backfill pass. */
    followerPageMs: num("FOLLOWER_PAGE_MS", 2_000),
    /** Re-walk each target's full follower list this often. */
    followerResyncMs: num("FOLLOWER_RESYNC_DAYS", 7) * DAY_MS,
    /** Wait this long after an unmatched unfollow before asking the AppView. */
    followerCheckDelayMs: num("FOLLOWER_CHECK_DELAY_SECONDS", 60) * 1000,

    /**
     * Mirroring "follows X" labels onto lists owned by the labeler account.
     * Off unless LABELER_IDENTIFIER and LABELER_PASSWORD (an app password) are
     * set. PDS writes are capped at 35,000 points/day (a create costs 3), so
     * the default of 450 creates/hour (32,400/day) leaves headroom.
     */
    labelerIdentifier: process.env.LABELER_IDENTIFIER ?? process.env.LABELER_DID,
    labelerPassword: process.env.LABELER_PASSWORD,
    labelerEntryway: process.env.LABELER_PDS,
    listWritesPerHour: num("LIST_WRITES_PER_HOUR", 450),
    listImportMs: num("LIST_IMPORT_DAYS", 7) * DAY_MS,

    activeTtlMs: num("ACTIVE_STATUS_TTL_DAYS", 7) * DAY_MS,
    inactiveTtlMs: num("INACTIVE_STATUS_TTL_DAYS", 30) * DAY_MS,
    concurrency: num("WORKER_CONCURRENCY", 2),

    constellation: upstream("CONSTELLATION_URL", "https://constellation.microcosm.blue", "CONSTELLATION_RPS", 2),
    appview: upstream("APPVIEW_URL", "https://public.api.bsky.app", "APPVIEW_RPS", 5),
    relay: upstream("RELAY_URL", "https://relay1.us-east.bsky.network", "RELAY_RPS", 10),
    plc: upstream("PLC_URL", "https://plc.directory", "PLC_RPS", 5),
    /** Bluesky's moderation service, for its !takedown / !suspend account labels. */
    modService: upstream("MOD_SERVICE_URL", "https://mod.bsky.app", "MOD_SERVICE_RPS", 5),
    modServiceDid: process.env.MOD_SERVICE_DID ?? BSKY_MOD_DID,
    /** Limits each PDS host separately. */
    pdsHosts: new HostLimiters(num("PDS_RPS", 5)),
  };

  function upstream(urlVar: string, url: string, rpsVar: string, rps: number): Upstream {
    return { baseUrl: process.env[urlVar] ?? url, limiter: new RateLimiter(num(rpsVar, rps)) };
  }
}

export type Config = ReturnType<typeof loadConfig>;
