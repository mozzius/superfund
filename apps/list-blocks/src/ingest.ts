import { Jetstream, type CollectionFilter } from "@bsky/jetstream";
import { foldEvent, LIST, LISTBLOCK, type StreamEvent } from "./fold.ts";
import type { BlockOp, ListBlockStore, Stream } from "./store.ts";

export interface IngestStats {
  events: number;
  puts: number;
  deletes: number;
  accountDrops: number;
  restarts: number;
  startedAt: string;
  lastError?: string;
}

const FLUSH_EVENTS = 2_000;
const FLUSH_MS = 1_000;

const COLLECTIONS: Record<Stream, CollectionFilter> = { blocks: LISTBLOCK, lists: LIST };

/**
 * Backfills every record of one stream's collection (listblock or list)
 * with Jetstream v2's replay(): it plans a snapshot of the sealed archive from our cursor (or the start of the
 * archive), downloads the matching blocks, then hands off to the live tail at
 * the archive tip. Events are folded into SQLite in batches, each batch
 * committed together with its cursor, so a restart resumes where it left off.
 */
export function startIngest(opts: {
  store: ListBlockStore;
  service: string;
  apiKey?: string;
  stream: Stream;
  signal: AbortSignal;
}): IngestStats {
  const { store, signal, stream } = opts;
  const tag = `[ingest:${stream}]`;
  const stats: IngestStats = {
    events: 0, puts: 0, deletes: 0, accountDrops: 0, restarts: 0,
    startedAt: new Date().toISOString(),
  };
  const jetstream = new Jetstream({ service: opts.service, apiKey: opts.apiKey });

  let ops: BlockOp[] = [];
  let pendingSeq: number | undefined;
  let pendingTime: string | undefined;
  let lastFlush = Date.now();
  let committedSeq = store.cursor(stream) ?? 0;

  const flush = () => {
    lastFlush = Date.now();
    if (pendingSeq === undefined) return;
    store.apply(ops, pendingSeq, pendingTime, stream);
    committedSeq = pendingSeq;
    ops = [];
    pendingSeq = undefined;
  };
  // Quiet stretches of the live tail would otherwise hold a partial batch.
  const timer = setInterval(() => {
    try {
      flush();
    } catch (err) {
      console.error(`${tag} flush failed`, err);
    }
  }, FLUSH_MS);
  timer.unref();
  signal.addEventListener("abort", () => {
    clearInterval(timer);
    try {
      flush();
    } catch (err) {
      console.error(`${tag} final flush failed`, err);
    }
  });

  void (async () => {
    while (!signal.aborted) {
      // Whatever didn't commit is replayed from the stored cursor.
      ops = [];
      pendingSeq = undefined;
      committedSeq = store.cursor(stream) ?? 0;
      const afterSeq = committedSeq;
      console.log(`${tag} replay from seq ${afterSeq}${afterSeq === 0 ? " (start of archive)" : ""}`);
      try {
        for await (const evt of jetstream.replay({
          collections: [COLLECTIONS[stream]],
          kinds: ["commit", "account", "sync"],
          afterSeq,
          signal,
          onError: (err) => console.warn(`${tag} recoverable: ${err.message}`),
          onInfo: (info) => console.log(`${tag} info ${info.name}: ${info.message ?? ""}`),
        })) {
          // Replay is at-least-once; anything at or below a committed seq is a repeat.
          if (evt.seq <= (pendingSeq ?? committedSeq)) continue;
          stats.events++;
          const op = foldEvent(evt as unknown as StreamEvent);
          if (op) {
            ops.push(op);
            if (op.op === "put") stats.puts++;
            else if (op.op === "delete") stats.deletes++;
            else stats.accountDrops++;
          }
          pendingSeq = evt.seq;
          pendingTime = evt.time;
          if (ops.length >= FLUSH_EVENTS || Date.now() - lastFlush >= FLUSH_MS) flush();
        }
        flush();
        if (!signal.aborted) console.warn(`${tag} replay ended; restarting`);
      } catch (err) {
        if (signal.aborted) break;
        stats.lastError = err instanceof Error ? err.message : String(err);
        console.error(`${tag} replay failed`, err);
        try {
          flush();
        } catch (flushErr) {
          console.error(`${tag} flush after failure failed`, flushErr);
        }
      }
      if (signal.aborted) break;
      stats.restarts++;
      await new Promise((r) => setTimeout(r, 10_000));
    }
  })();

  return stats;
}
