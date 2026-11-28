import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

/** One change folded from the Jetstream stream. */
export type BlockOp =
  | { op: "put"; did: string; rkey: string; list: string }
  | { op: "delete"; did: string; rkey: string }
  /** Account deleted, or a sync divergence marker: all of its records go. */
  | { op: "drop-account"; did: string };

export interface ListMeta {
  uri: string;
  /** "ok", or "missing" when the AppView doesn't know the list (deleted, taken down). */
  status: "ok" | "missing";
  name: string | null;
  purpose: string | null;
  description: string | null;
  avatar: string | null;
  creatorDid: string | null;
  creatorHandle: string | null;
  creatorName: string | null;
  itemCount: number | null;
  fetchedAtMs: number;
}

export interface TopList {
  uri: string;
  subscribers: number;
}

const CURSOR_KEY = "jetstream_seq";
const EVENT_TIME_KEY = "jetstream_event_time";

/**
 * Every app.bsky.graph.listblock record on the network, keyed by (did, rkey),
 * plus a per-list count of distinct subscribing accounts kept in step with it.
 * Someone with two listblock records for the same list counts once.
 */
export class ListBlockStore {
  readonly #db: DatabaseSync;
  readonly #selectBlock;
  readonly #upsertBlock;
  readonly #deleteBlock;
  readonly #pairExists;
  readonly #accountLists;
  readonly #deleteAccount;
  readonly #bump;
  readonly #dropEmpty;
  readonly #count;
  readonly #top;
  readonly #getMeta;
  readonly #upsertMeta;
  readonly #getKv;
  readonly #setKv;

  constructor(path: string) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.#db = new DatabaseSync(path);
    this.#db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA cache_size = -32000;

      CREATE TABLE IF NOT EXISTS listblock (
        did TEXT NOT NULL,
        rkey TEXT NOT NULL,
        list TEXT NOT NULL,
        PRIMARY KEY (did, rkey)
      ) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS listblock_list_did ON listblock (list, did);

      CREATE TABLE IF NOT EXISTS list_counts (
        list TEXT PRIMARY KEY,
        subscribers INTEGER NOT NULL
      ) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS list_counts_subscribers ON list_counts (subscribers DESC);

      CREATE TABLE IF NOT EXISTS list_meta (
        uri TEXT PRIMARY KEY,
        status TEXT NOT NULL,
        name TEXT,
        purpose TEXT,
        description TEXT,
        avatar TEXT,
        creator_did TEXT,
        creator_handle TEXT,
        creator_name TEXT,
        item_count INTEGER,
        fetched_at INTEGER NOT NULL
      ) WITHOUT ROWID;

      CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID;
    `);

    this.#selectBlock = this.#db.prepare("SELECT list FROM listblock WHERE did = ? AND rkey = ?");
    this.#upsertBlock = this.#db.prepare(
      "INSERT INTO listblock (did, rkey, list) VALUES (?, ?, ?) ON CONFLICT (did, rkey) DO UPDATE SET list = excluded.list",
    );
    this.#deleteBlock = this.#db.prepare("DELETE FROM listblock WHERE did = ? AND rkey = ?");
    this.#pairExists = this.#db.prepare("SELECT 1 FROM listblock WHERE list = ? AND did = ? LIMIT 1");
    this.#accountLists = this.#db.prepare("SELECT DISTINCT list FROM listblock WHERE did = ?");
    this.#deleteAccount = this.#db.prepare("DELETE FROM listblock WHERE did = ?");
    this.#bump = this.#db.prepare(
      "INSERT INTO list_counts (list, subscribers) VALUES (?, ?) ON CONFLICT (list) DO UPDATE SET subscribers = subscribers + excluded.subscribers",
    );
    this.#dropEmpty = this.#db.prepare("DELETE FROM list_counts WHERE list = ? AND subscribers <= 0");
    this.#count = this.#db.prepare("SELECT subscribers FROM list_counts WHERE list = ?");
    this.#top = this.#db.prepare(
      "SELECT list AS uri, subscribers FROM list_counts ORDER BY subscribers DESC LIMIT ?",
    );
    this.#getMeta = this.#db.prepare("SELECT * FROM list_meta WHERE uri = ?");
    this.#upsertMeta = this.#db.prepare(`
      INSERT INTO list_meta (uri, status, name, purpose, description, avatar, creator_did, creator_handle, creator_name, item_count, fetched_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (uri) DO UPDATE SET
        status = excluded.status, name = excluded.name, purpose = excluded.purpose,
        description = excluded.description, avatar = excluded.avatar,
        creator_did = excluded.creator_did, creator_handle = excluded.creator_handle,
        creator_name = excluded.creator_name, item_count = excluded.item_count,
        fetched_at = excluded.fetched_at
    `);
    this.#getKv = this.#db.prepare("SELECT value FROM kv WHERE key = ?");
    this.#setKv = this.#db.prepare(
      "INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
    );
  }

  /** Last folded Jetstream v2 seq; replay resumes after it. */
  cursor(): number | undefined {
    const value = Number(this.#kv(CURSOR_KEY));
    return Number.isFinite(value) && value > 0 ? value : undefined;
  }

  /** Wire time of the last folded event: how far the backfill has got. */
  lastEventTime(): string | undefined {
    return this.#kv(EVENT_TIME_KEY);
  }

  /**
   * Folds a batch in order and moves the cursor past it in one transaction,
   * so a crash never leaves the data and the cursor disagreeing.
   */
  apply(ops: readonly BlockOp[], seq: number, eventTime?: string): void {
    this.#db.exec("BEGIN");
    try {
      for (const op of ops) {
        if (op.op === "put") this.#put(op.did, op.rkey, op.list);
        else if (op.op === "delete") this.#delete(op.did, op.rkey);
        else this.#dropAccount(op.did);
      }
      this.#setKv.run(CURSOR_KEY, String(seq));
      if (eventTime) this.#setKv.run(EVENT_TIME_KEY, eventTime);
      this.#db.exec("COMMIT");
    } catch (err) {
      this.#db.exec("ROLLBACK");
      throw err;
    }
  }

  subscribers(list: string): number {
    const row = this.#count.get(list) as { subscribers: number } | undefined;
    return row?.subscribers ?? 0;
  }

  top(limit: number): TopList[] {
    return (this.#top.all(limit) as unknown as TopList[]).map((r) => ({
      uri: r.uri,
      subscribers: r.subscribers,
    }));
  }

  /** Lists with at least one subscriber, and subscriptions across them. */
  totals(): { lists: number; subscriptions: number } {
    const row = this.#db
      .prepare("SELECT COUNT(*) AS lists, COALESCE(SUM(subscribers), 0) AS subscriptions FROM list_counts")
      .get() as { lists: number; subscriptions: number };
    return { lists: row.lists, subscriptions: row.subscriptions };
  }

  meta(uri: string): ListMeta | undefined {
    const r = this.#getMeta.get(uri) as Record<string, unknown> | undefined;
    if (!r) return undefined;
    return {
      uri,
      status: r.status as ListMeta["status"],
      name: (r.name as string | null) ?? null,
      purpose: (r.purpose as string | null) ?? null,
      description: (r.description as string | null) ?? null,
      avatar: (r.avatar as string | null) ?? null,
      creatorDid: (r.creator_did as string | null) ?? null,
      creatorHandle: (r.creator_handle as string | null) ?? null,
      creatorName: (r.creator_name as string | null) ?? null,
      itemCount: (r.item_count as number | null) ?? null,
      fetchedAtMs: Number(r.fetched_at),
    };
  }

  saveMeta(m: ListMeta): void {
    this.#upsertMeta.run(
      m.uri, m.status, m.name, m.purpose, m.description, m.avatar,
      m.creatorDid, m.creatorHandle, m.creatorName, m.itemCount, m.fetchedAtMs,
    );
  }

  close(): void {
    this.#db.close();
  }

  #kv(key: string): string | undefined {
    return (this.#getKv.get(key) as { value: string } | undefined)?.value;
  }

  #hasPair(list: string, did: string): boolean {
    return this.#pairExists.get(list, did) !== undefined;
  }

  #adjust(list: string, delta: number): void {
    this.#bump.run(list, delta);
    if (delta < 0) this.#dropEmpty.run(list);
  }

  #put(did: string, rkey: string, list: string): void {
    const old = (this.#selectBlock.get(did, rkey) as { list: string } | undefined)?.list;
    if (old === list) return;
    if (old !== undefined) this.#delete(did, rkey);
    const isNew = !this.#hasPair(list, did);
    this.#upsertBlock.run(did, rkey, list);
    if (isNew) this.#adjust(list, 1);
  }

  #delete(did: string, rkey: string): void {
    const old = (this.#selectBlock.get(did, rkey) as { list: string } | undefined)?.list;
    if (old === undefined) return;
    this.#deleteBlock.run(did, rkey);
    if (!this.#hasPair(old, did)) this.#adjust(old, -1);
  }

  #dropAccount(did: string): void {
    const lists = this.#accountLists.all(did) as { list: string }[];
    if (lists.length === 0) return;
    this.#deleteAccount.run(did);
    for (const { list } of lists) this.#adjust(list, -1);
  }
}
