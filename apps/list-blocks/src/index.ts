/**
 * Mirrors every app.bsky.graph.listblock record (someone subscribing to a
 * moderation list as a block list), and every app.bsky.graph.list record,
 * into SQLite and serves /lists: the most subscribed lists, a subscriber
 * count for any list you paste in, and how subscribers spread across lists.
 */
import { AppView } from "./appview.ts";
import { startIngest } from "./ingest.ts";
import { trackProgress, trackTip } from "./progress.ts";
import { createListsServer } from "./server.ts";
import { ListBlockStore, type Stream } from "./store.ts";

const volumePath = process.env.RAILWAY_VOLUME_MOUNT_PATH;
const dbPath =
  process.env.LIST_BLOCKS_DB_PATH ?? (volumePath ? `${volumePath}/list-blocks.db` : "./list-blocks.db");
const port = Number(process.env.PORT ?? 14834);
const service = process.env.JETSTREAM_SERVICE ?? "https://jetstream.us-east.bsky.network";
const apiKey = process.env.JETSTREAM_API_KEY || undefined;
if (!apiKey) {
  console.warn("JETSTREAM_API_KEY is not set: archive replay needs one on Bluesky-hosted instances");
}

const store = new ListBlockStore(dbPath);
console.log(
  `store ready path=${dbPath} blocks=${store.cursor("blocks") ?? "none"} lists=${store.cursor("lists") ?? "none"}`,
);

const abort = new AbortController();
const tip = trackTip({ service, signal: abort.signal });
const STREAMS: Stream[] = ["blocks", "lists"];
// Two replays, each with its own cursor; "lists" was added later and
// starts from the beginning of the archive on its first run.
const streams = Object.fromEntries(
  STREAMS.map((stream) => [
    stream,
    {
      stats: startIngest({ store, service, apiKey, stream, signal: abort.signal }),
      progress: trackProgress({ tip, cursor: () => store.cursor(stream), signal: abort.signal }),
    },
  ]),
) as Record<Stream, { stats: ReturnType<typeof startIngest>; progress: ReturnType<typeof trackProgress> }>;

const server = createListsServer({
  store,
  appview: new AppView(process.env.APPVIEW_URL ?? "https://public.api.bsky.app", 5),
  streams,
  apiKey: process.env.INTERNAL_API_KEY || undefined,
});
// "::" so Railway's private (IPv6) network can reach it.
server.listen(port, process.env.HOST ?? "::", () => console.log(`list-blocks listening on :${port}/lists`));

const heartbeat = setInterval(() => {
  const mem = process.memoryUsage();
  for (const stream of STREAMS) {
    const { stats } = streams[stream];
    const p = streams[stream].progress();
    console.log(
      `[heartbeat:${stream}] rss=${(mem.rss / 1048576).toFixed(0)}MB events=${stats.events} puts=${stats.puts} ` +
        `deletes=${stats.deletes} drops=${stats.accountDrops} seq=${store.cursor(stream) ?? 0} ` +
        `at=${store.lastEventTime(stream) ?? "-"} tip=${p.tipSeq ?? "-"} pct=${p.percent ?? "-"} ` +
        `rate=${p.seqPerSecond ?? "-"}/s eta=${p.etaAt ?? "-"}`,
    );
  }
}, 60_000);
heartbeat.unref();

process.on("unhandledRejection", (reason) => console.error("[fatal] unhandledRejection", reason));

let shuttingDown = false;
const shutdown = (signal: string) => {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[shutdown] ${signal}`);
  abort.abort();
  server.close();
  try {
    store.close();
  } catch (err) {
    console.warn("[shutdown] db close failed", err);
  }
  process.exit(0);
};
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
