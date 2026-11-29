import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

/**
 * Two independent replays write here, each with its own cursor: "blocks"
 * (app.bsky.graph.listblock) and "lists" (app.bsky.graph.list). They sit at
 * different points in the archive, so an account drop only clears the
 * records of the stream it came from.
 */
export type Stream = "blocks" | "lists";

/** One change folded from a Jetstream stream. */
export type BlockOp =
  | { op: "put"; did: string; rkey: string; list: string }
  | { op: "delete"; did: string; rkey: string }
  | { op: "list-put"; did: string; rkey: string; purpose: string | null; name: string | null }
  | { op: "list-delete"; did: string; rkey: string }
  /** Account deleted, or a sync divergence marker: all of its records in this stream go. */
  | { op: "drop-account"; did: string };

/** How many lists have exactly `subscribers` subscribers, per list purpose. */
export interface SubscriberCountRow {
  purpose: string;
  subscribers: number;
  lists: number;
}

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

// The blocks stream keeps the keys it had before the lists stream existed.
const CURSOR_KEYS: Record<Stream, string> = { blocks: "jetstream_seq", lists: "lists_seq" };
const EVENT_TIME_KEYS: Record<Stream, string> = {
  blocks: "jetstream_event_time",
  lists: "lists_event_time",
};
const listUri = (did: string, rkey: string) => `at://${did}/app.bsky.graph.list/${rkey}`;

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
  readonly #upsertList;
  readonly #deleteList;
  readonly #deleteAccountLists;
  readonly #listCount;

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

      -- Every list record: purpose is the part after '#' (modlist, curatelist, ...).
      CREATE TABLE IF NOT EXISTS lists (
        uri TEXT PRIMARY KEY,
        did TEXT NOT NULL,
        purpose TEXT,
        name TEXT
      ) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS lists_did ON lists (did);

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
    this.#upsertList = this.#db.prepare(
      "INSERT INTO lists (uri, did, purpose, name) VALUES (?, ?, ?, ?) ON CONFLICT (uri) DO UPDATE SET purpose = excluded.purpose, name = excluded.name",
    );
    this.#deleteList = this.#db.prepare("DELETE FROM lists WHERE uri = ?");
    this.#deleteAccountLists = this.#db.prepare("DELETE FROM lists WHERE did = ?");
    this.#listCount = this.#db.prepare("SELECT COUNT(*) AS n FROM lists");
    this.#getKv = this.#db.prepare("SELECT value FROM kv WHERE key = ?");
    this.#setKv = this.#db.prepare(
      "INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
    );
  }

  /** Last folded Jetstream v2 seq for a stream; its replay resumes after it. */
  cursor(stream: Stream = "blocks"): number | undefined {
    const value = Number(this.#kv(CURSOR_KEYS[stream]));
    return Number.isFinite(value) && value > 0 ? value : undefined;
  }

  /** Wire time of a stream's last folded event: how far its backfill has got. */
  lastEventTime(stream: Stream = "blocks"): string | undefined {
    return this.#kv(EVENT_TIME_KEYS[stream]);
  }

  /**
   * Folds a batch in order and moves the cursor past it in one transaction,
   * so a crash never leaves the data and the cursor disagreeing.
   */
  apply(ops: readonly BlockOp[], seq: number, eventTime?: string, stream: Stream = "blocks"): void {
    this.#db.exec("BEGIN");
    try {
      for (const op of ops) {
        switch (op.op) {
          case "put":
            this.#put(op.did, op.rkey, op.list);
            break;
          case "delete":
            this.#delete(op.did, op.rkey);
            break;
          case "list-put":
            this.#upsertList.run(listUri(op.did, op.rkey), op.did, op.purpose, op.name);
            break;
          case "list-delete":
            this.#deleteList.run(listUri(op.did, op.rkey));
            break;
          case "drop-account":
            if (stream === "blocks") this.#dropAccount(op.did);
            else this.#deleteAccountLists.run(op.did);
            break;
        }
      }
      this.#setKv.run(CURSOR_KEYS[stream], String(seq));
      if (eventTime) this.#setKv.run(EVENT_TIME_KEYS[stream], eventTime);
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

  /** Lists we hold a record for. */
  listCount(): number {
    return (this.#listCount.get() as { n: number }).n;
  }

  /**
   * For every list record: how many lists have each exact subscriber count,
   * per purpose. Lists nobody subscribes to come out as 0. A full scan of
   * the lists table, so callers should cache it.
   */
  subscriberCounts(): SubscriberCountRow[] {
    const rows = this.#db
      .prepare(`
        SELECT COALESCE(l.purpose, 'unknown') AS purpose,
               COALESCE(c.subscribers, 0) AS subscribers,
               COUNT(*) AS lists
        FROM lists l
        LEFT JOIN list_counts c ON c.list = l.uri
        GROUP BY 1, 2
      `)
      .all() as unknown as SubscriberCountRow[];
    return rows.map((r) => ({ purpose: r.purpose, subscribers: r.subscribers, lists: r.lists }));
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
