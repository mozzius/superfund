/**
 * "Follows account X" labels: every account following a target (e.g.
 * listifications.app) carries that target's label for as long as it follows.
 *
 * - Live: Jetstream follow creates aimed at a target add the label; follow
 *   deletes by a labelled account remove it. A delete only carries the
 *   record key, so when we don't know which follow it was, we ask the AppView
 *   whether the account still follows the target before removing anything.
 * - Backfill: a slow walk of the target's getFollowers, labelling as it goes.
 *   It repeats every `resyncMs`; labelled accounts that didn't turn up in a
 *   full pass get the same still-follows check (so missed unfollows heal).
 */
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { FollowerOfLabel } from "labeller-client";

export interface BackfillState {
  /** Increments each full walk of the follower list. */
  pass: number;
  /** getFollowers cursor within the current pass; undefined once the pass is done. */
  cursor?: string;
  inProgress: boolean;
  completedAtMs?: number;
}

export interface FollowerRow {
  subject: string;
  did: string;
  rkey: string | null;
  labelled: boolean;
}

export class FollowerLabelStore {
  readonly #db: DatabaseSync;
  readonly #now: () => number;
  readonly #upsertFollower;
  readonly #touchSeen;
  readonly #setLabelled;
  readonly #selectFollower;
  readonly #selectByDid;
  readonly #selectMeta;
  readonly #upsertMeta;
  readonly #scheduleCheck;
  readonly #selectDueChecks;
  readonly #deleteCheck;
  readonly #selectUnseen;
  readonly #countLabelled;
  readonly #countPendingChecks;

  constructor(dbPath: string, now: () => number = Date.now) {
    if (dbPath !== ":memory:") mkdirSync(dirname(dbPath), { recursive: true });
    this.#db = new DatabaseSync(dbPath, { timeout: 5_000 });
    this.#now = now;
    this.#db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;

      CREATE TABLE IF NOT EXISTS target_followers (
        subject TEXT NOT NULL,
        did TEXT NOT NULL,
        rkey TEXT,
        labelled INTEGER NOT NULL DEFAULT 0,
        seen_pass INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (subject, did)
      ) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS target_followers_by_did ON target_followers (did);

      -- Accounts to ask "do you still follow the target?" once due.
      CREATE TABLE IF NOT EXISTS target_follow_checks (
        subject TEXT NOT NULL,
        did TEXT NOT NULL,
        due_at_ms INTEGER NOT NULL,
        PRIMARY KEY (subject, did)
      ) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS target_follow_checks_by_due ON target_follow_checks (due_at_ms);

      CREATE TABLE IF NOT EXISTS target_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      ) WITHOUT ROWID;
    `);

    // List mirroring (added later; migrate older databases in place).
    const cols = new Set(
      (this.#db.prepare("PRAGMA table_info(target_followers)").all() as { name: string }[]).map(
        (c) => c.name,
      ),
    );
    if (!cols.has("list_rkey")) this.#db.exec("ALTER TABLE target_followers ADD COLUMN list_rkey TEXT");
    if (!cols.has("list_seen_pass")) {
      this.#db.exec(
        "ALTER TABLE target_followers ADD COLUMN list_seen_pass INTEGER NOT NULL DEFAULT 0",
      );
    }
    this.#db.exec(`
      CREATE INDEX IF NOT EXISTS target_followers_list_add
        ON target_followers (subject) WHERE labelled = 1 AND list_rkey IS NULL;
      CREATE INDEX IF NOT EXISTS target_followers_list_remove
        ON target_followers (subject) WHERE labelled = 0 AND list_rkey IS NOT NULL;

      -- Duplicate list items for an account we already have one for.
      CREATE TABLE IF NOT EXISTS target_list_extras (
        subject TEXT NOT NULL,
        rkey TEXT NOT NULL,
        PRIMARY KEY (subject, rkey)
      ) WITHOUT ROWID;
    `);

    // rkey: keep the known one unless a new one is given.
    this.#upsertFollower = this.#db.prepare(`
      INSERT INTO target_followers (subject, did, rkey, seen_pass) VALUES (?, ?, ?, ?)
      ON CONFLICT (subject, did) DO UPDATE SET
        rkey = COALESCE(excluded.rkey, rkey),
        seen_pass = MAX(seen_pass, excluded.seen_pass)
    `);
    this.#touchSeen = this.#db.prepare(
      "UPDATE target_followers SET seen_pass = MAX(seen_pass, ?) WHERE subject = ? AND did = ?",
    );
    this.#setLabelled = this.#db.prepare(
      "UPDATE target_followers SET labelled = ? WHERE subject = ? AND did = ?",
    );
    this.#selectFollower = this.#db.prepare(
      "SELECT * FROM target_followers WHERE subject = ? AND did = ?",
    );
    this.#selectByDid = this.#db.prepare("SELECT * FROM target_followers WHERE did = ?");
    this.#selectMeta = this.#db.prepare("SELECT value FROM target_meta WHERE key = ?");
    this.#upsertMeta = this.#db.prepare(`
      INSERT INTO target_meta (key, value) VALUES (?, ?)
      ON CONFLICT (key) DO UPDATE SET value = excluded.value
    `);
    // Keep the earliest due time if one is already scheduled.
    this.#scheduleCheck = this.#db.prepare(`
      INSERT INTO target_follow_checks (subject, did, due_at_ms) VALUES (?, ?, ?)
      ON CONFLICT (subject, did) DO UPDATE SET due_at_ms = MIN(due_at_ms, excluded.due_at_ms)
    `);
    this.#selectDueChecks = this.#db.prepare(`
      SELECT subject, did FROM target_follow_checks
      WHERE subject = ? AND due_at_ms <= ?
      ORDER BY due_at_ms LIMIT ?
    `);
    this.#deleteCheck = this.#db.prepare(
      "DELETE FROM target_follow_checks WHERE subject = ? AND did = ?",
    );
    this.#selectUnseen = this.#db.prepare(`
      SELECT did FROM target_followers
      WHERE subject = ? AND labelled = 1 AND seen_pass < ?
    `);
    this.#countLabelled = this.#db.prepare(
      "SELECT COUNT(*) AS n FROM target_followers WHERE subject = ? AND labelled = 1",
    );
    this.#countPendingChecks = this.#db.prepare(
      "SELECT COUNT(*) AS n FROM target_follow_checks WHERE subject = ?",
    );
  }

  upsertFollower(subject: string, did: string, rkey: string | null, seenPass = 0): void {
    this.#upsertFollower.run(subject, did, rkey, seenPass);
  }

  markSeen(subject: string, did: string, pass: number): void {
    this.#touchSeen.run(pass, subject, did);
  }

  setLabelled(subject: string, did: string, labelled: boolean): void {
    this.#setLabelled.run(labelled ? 1 : 0, subject, did);
  }

  get(subject: string, did: string): FollowerRow | undefined {
    const row = this.#selectFollower.get(subject, did) as Record<string, unknown> | undefined;
    return row ? toRow(row) : undefined;
  }

  /** Every target this account is known to follow. */
  byFollower(did: string): FollowerRow[] {
    return (this.#selectByDid.all(did) as Record<string, unknown>[]).map(toRow);
  }

  getBackfill(subject: string): BackfillState {
    const row = this.#selectMeta.get(`backfill:${subject}`) as { value: string } | undefined;
    return row ? (JSON.parse(row.value) as BackfillState) : { pass: 0, inProgress: false };
  }

  saveBackfill(subject: string, state: BackfillState): void {
    this.#upsertMeta.run(`backfill:${subject}`, JSON.stringify(state));
  }

  scheduleCheck(subject: string, did: string, delayMs: number): void {
    this.#scheduleCheck.run(subject, did, this.#now() + delayMs);
  }

  takeDueChecks(subject: string, limit: number): string[] {
    const rows = this.#selectDueChecks.all(subject, this.#now(), limit) as { did: string }[];
    this.#transaction(() => {
      for (const r of rows) this.#deleteCheck.run(subject, r.did);
    });
    return rows.map((r) => r.did);
  }

  /** Labelled followers that a completed pass didn't see. */
  unseenLabelled(subject: string, pass: number): string[] {
    return (this.#selectUnseen.all(subject, pass) as { did: string }[]).map((r) => r.did);
  }

  scheduleChecks(subject: string, dids: string[], delayMs: number): void {
    this.#transaction(() => {
      for (const did of dids) this.#scheduleCheck.run(subject, did, this.#now() + delayMs);
    });
  }

  counts(subject: string): { labelled: number; pendingChecks: number } {
    return {
      labelled: Number((this.#countLabelled.get(subject) as { n: number }).n),
      pendingChecks: Number((this.#countPendingChecks.get(subject) as { n: number }).n),
    };
  }

  // --- List mirroring.

  /** Labelled followers that don't have a list item yet. */
  listAdds(subject: string, limit: number): string[] {
    return (
      this.#db
        .prepare(
          "SELECT did FROM target_followers WHERE subject = ? AND labelled = 1 AND list_rkey IS NULL LIMIT ?",
        )
        .all(subject, limit) as { did: string }[]
    ).map((r) => r.did);
  }

  /** List items to delete: no-longer-labelled accounts, then duplicates. */
  listRemovals(subject: string, limit: number): { did: string | null; rkey: string }[] {
    const stale = this.#db
      .prepare(
        "SELECT did, list_rkey AS rkey FROM target_followers WHERE subject = ? AND labelled = 0 AND list_rkey IS NOT NULL LIMIT ?",
      )
      .all(subject, limit) as { did: string; rkey: string }[];
    if (stale.length >= limit) return stale;
    const extras = this.#db
      .prepare("SELECT rkey FROM target_list_extras WHERE subject = ? LIMIT ?")
      .all(subject, limit - stale.length) as { rkey: string }[];
    return [...stale, ...extras.map((e) => ({ did: null, rkey: e.rkey }))];
  }

  /** We created (rkey) or deleted (null) an account's list item. */
  setListItem(subject: string, did: string, rkey: string | null, seenPass: number): void {
    this.#db
      .prepare(
        "UPDATE target_followers SET list_rkey = ?, list_seen_pass = MAX(list_seen_pass, ?) WHERE subject = ? AND did = ?",
      )
      .run(rkey, seenPass, subject, did);
  }

  removeListExtra(subject: string, rkey: string): void {
    this.#db.prepare("DELETE FROM target_list_extras WHERE subject = ? AND rkey = ?").run(subject, rkey);
  }

  /** An item found on the list during an import walk. */
  recordListItem(subject: string, did: string, rkey: string, pass: number): void {
    const row = this.#db
      .prepare("SELECT list_rkey FROM target_followers WHERE subject = ? AND did = ?")
      .get(subject, did) as { list_rkey: string | null } | undefined;
    if (!row) {
      // On the list but not a follower we know of: track it so it gets removed.
      this.#db
        .prepare(
          "INSERT INTO target_followers (subject, did, labelled, list_rkey, list_seen_pass) VALUES (?, ?, 0, ?, ?)",
        )
        .run(subject, did, rkey, pass);
    } else if (row.list_rkey === null || row.list_rkey === rkey) {
      this.setListItem(subject, did, rkey, pass);
    } else {
      // Already has a different item: keep ours, delete this one.
      this.#db
        .prepare("UPDATE target_followers SET list_seen_pass = MAX(list_seen_pass, ?) WHERE subject = ? AND did = ?")
        .run(pass, subject, did);
      this.#db
        .prepare("INSERT OR IGNORE INTO target_list_extras (subject, rkey) VALUES (?, ?)")
        .run(subject, rkey);
    }
  }

  /** After a full import walk: items we thought existed but weren't listed are gone. */
  finishListImport(subject: string, pass: number): number {
    return Number(
      this.#db
        .prepare(
          "UPDATE target_followers SET list_rkey = NULL WHERE subject = ? AND list_rkey IS NOT NULL AND list_seen_pass < ?",
        )
        .run(subject, pass).changes,
    );
  }

  getListImport(subject: string): BackfillState {
    const row = this.#selectMeta.get(`listimport:${subject}`) as { value: string } | undefined;
    return row ? (JSON.parse(row.value) as BackfillState) : { pass: 0, inProgress: false };
  }

  saveListImport(subject: string, state: BackfillState): void {
    this.#upsertMeta.run(`listimport:${subject}`, JSON.stringify(state));
  }

  listCounts(subject: string): { listed: number; toAdd: number; toRemove: number } {
    const n = (sql: string) => Number((this.#db.prepare(sql).get(subject) as { n: number }).n);
    return {
      listed: n("SELECT COUNT(*) AS n FROM target_followers WHERE subject = ? AND list_rkey IS NOT NULL"),
      toAdd: n("SELECT COUNT(*) AS n FROM target_followers WHERE subject = ? AND labelled = 1 AND list_rkey IS NULL"),
      toRemove:
        n("SELECT COUNT(*) AS n FROM target_followers WHERE subject = ? AND labelled = 0 AND list_rkey IS NOT NULL") +
        n("SELECT COUNT(*) AS n FROM target_list_extras WHERE subject = ?"),
    };
  }

  close(): void {
    this.#db.close();
  }

  #transaction(fn: () => void): void {
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      fn();
      this.#db.exec("COMMIT");
    } catch (err) {
      this.#db.exec("ROLLBACK");
      throw err;
    }
  }
}

function toRow(row: Record<string, unknown>): FollowerRow {
  return {
    subject: String(row.subject),
    did: String(row.did),
    rkey: row.rkey == null ? null : String(row.rkey),
    labelled: Number(row.labelled) === 1,
  };
}

/** Result of "does `did` follow the target?": the follow's rkey, false, or null if unknown. */
export type FollowCheck = { rkey: string } | false | null;

export interface FollowerLabelDeps {
  /** One page of the target's followers (newest first). */
  followersPage(subject: string, cursor?: string): Promise<{ dids: string[]; cursor?: string }>;
  /** Whether each DID follows `subject` (max 30 per call). */
  checkFollows(subject: string, dids: string[]): Promise<Map<string, FollowCheck>>;
  /** Add (`on`) or remove the label on an account. Rate limited by the caller. */
  setLabel(did: string, val: string, on: boolean): Promise<void>;
}

export interface FollowerLabelOptions {
  /** Walk the full follower list again this often. */
  resyncMs: number;
  /** Wait this long after a follow delete before asking the AppView (indexing lag). */
  checkDelayMs: number;
}

export interface FollowerLabelStats {
  labelled: number;
  unlabelled: number;
  pages: number;
  checks: number;
}

export class FollowerLabeller {
  readonly #store: FollowerLabelStore;
  readonly #targets: Map<string, FollowerOfLabel>;
  readonly #deps: FollowerLabelDeps;
  readonly #opts: FollowerLabelOptions;
  readonly #now: () => number;
  stats: FollowerLabelStats = { labelled: 0, unlabelled: 0, pages: 0, checks: 0 };

  constructor(
    store: FollowerLabelStore,
    targets: readonly FollowerOfLabel[],
    deps: FollowerLabelDeps,
    opts: FollowerLabelOptions,
    now: () => number = Date.now,
  ) {
    this.#store = store;
    this.#targets = new Map(targets.map((t) => [t.subject, t]));
    this.#deps = deps;
    this.#opts = opts;
    this.#now = now;
  }

  isTarget(subject: unknown): subject is string {
    return typeof subject === "string" && this.#targets.has(subject);
  }

  /** A follow record was created (call only when `subject` is a target). */
  async onFollow(did: string, rkey: string, subject: string): Promise<void> {
    this.#store.upsertFollower(subject, did, rkey);
    await this.#label(subject, did);
  }

  /** A follow record was deleted somewhere; act if it was one of ours. */
  async onUnfollow(did: string, rkey: string): Promise<void> {
    for (const row of this.#store.byFollower(did)) {
      if (!row.labelled) continue;
      if (row.rkey === rkey) {
        await this.#unlabel(row.subject, did);
      } else {
        // Some other follow of theirs, or one of ours we never learned the
        // rkey for. Ask the AppView once it has caught up.
        this.#store.scheduleCheck(row.subject, did, this.#opts.checkDelayMs);
      }
    }
  }

  /** Backfill one page for the first target that needs it. Returns false if idle. */
  async backfillStep(): Promise<boolean> {
    for (const subject of this.#targets.keys()) {
      let state = this.#store.getBackfill(subject);
      if (!state.inProgress) {
        const due =
          state.completedAtMs === undefined ||
          state.completedAtMs + this.#opts.resyncMs <= this.#now();
        if (!due) continue;
        state = { pass: state.pass + 1, inProgress: true };
        this.#store.saveBackfill(subject, state);
        console.log(`[follower-labels] ${subject} pass ${state.pass} starting`);
      }

      const page = await this.#deps.followersPage(subject, state.cursor);
      this.stats.pages++;
      for (const did of page.dids) {
        this.#store.upsertFollower(subject, did, null, state.pass);
        await this.#label(subject, did);
      }

      if (page.cursor && page.dids.length) {
        this.#store.saveBackfill(subject, { ...state, cursor: page.cursor });
      } else {
        const unseen = this.#store.unseenLabelled(subject, state.pass);
        this.#store.scheduleChecks(subject, unseen, 0);
        this.#store.saveBackfill(subject, {
          pass: state.pass,
          inProgress: false,
          completedAtMs: this.#now(),
        });
        console.log(
          `[follower-labels] ${subject} pass ${state.pass} done; ${unseen.length} labelled accounts not seen, checking them`,
        );
      }
      return true;
    }
    return false;
  }

  /** Resolve due still-follows checks for each target. Returns false if idle. */
  async checkStep(batch = 25): Promise<boolean> {
    let worked = false;
    for (const subject of this.#targets.keys()) {
      const dids = this.#store.takeDueChecks(subject, batch);
      if (!dids.length) continue;
      worked = true;
      let results: Map<string, FollowCheck>;
      try {
        results = await this.#deps.checkFollows(subject, dids);
      } catch (err) {
        // Put them back for later rather than guessing.
        this.#store.scheduleChecks(subject, dids, this.#opts.checkDelayMs);
        throw err;
      }
      this.stats.checks += dids.length;
      for (const did of dids) {
        const result = results.get(did) ?? null;
        if (result === null) continue; // unknown: leave as is
        if (result === false) {
          await this.#unlabel(subject, did);
        } else {
          this.#store.upsertFollower(subject, did, result.rkey);
          await this.#label(subject, did);
        }
      }
    }
    return worked;
  }

  async #label(subject: string, did: string): Promise<void> {
    if (this.#store.get(subject, did)?.labelled) return;
    await this.#deps.setLabel(did, this.#targets.get(subject)!.val, true);
    this.#store.setLabelled(subject, did, true);
    this.stats.labelled++;
  }

  async #unlabel(subject: string, did: string): Promise<void> {
    if (!this.#store.get(subject, did)?.labelled) return;
    await this.#deps.setLabel(did, this.#targets.get(subject)!.val, false);
    this.#store.setLabelled(subject, did, false);
    this.stats.unlabelled++;
  }
}
