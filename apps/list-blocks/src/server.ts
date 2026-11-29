import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AppView } from "./appview.ts";
import { bucketize } from "./distribution.ts";
import { parseListRef } from "./fold.ts";
import type { IngestStats } from "./ingest.ts";
import type { Progress } from "./progress.ts";
import type { ListBlockStore, ListMeta, Stream } from "./store.ts";

const html = readFileSync(new URL("./lists.html", import.meta.url), "utf8");

const META_TTL_MS = 24 * 3_600_000;
const MISSING_TTL_MS = 6 * 3_600_000;
const TOP_MAX = 500;
const TOP_CACHE_MS = 30_000;
const TOTALS_CACHE_MS = 60_000;
/** The distribution is a full scan of every list; don't run it often. */
const DISTRIBUTION_CACHE_MS = 10 * 60_000;

/**
 * The /lists dashboard and its JSON. List names come from the AppView and
 * are cached in SQLite; missing ones are fetched in the background, so a
 * fresh top list shows bare URIs first and fills in on later loads.
 */
export function createListsServer(opts: {
  store: ListBlockStore;
  appview: AppView;
  streams: Record<Stream, { stats: IngestStats; progress: () => Progress }>;
  apiKey?: string;
}): Server {
  const { store, appview, streams } = opts;

  const queued = new Set<string>();
  let draining = false;
  const fresh = (m: ListMeta | undefined) =>
    m !== undefined &&
    Date.now() - m.fetchedAtMs < (m.status === "ok" ? META_TTL_MS : MISSING_TTL_MS);

  const fetchMeta = async (uri: string): Promise<ListMeta | undefined> => {
    try {
      const meta = await appview.getList(uri);
      store.saveMeta(meta);
      return meta;
    } catch (err) {
      console.warn(`[meta] ${uri}: ${err instanceof Error ? err.message : err}`);
      return store.meta(uri);
    }
  };
  const queueMeta = (uris: string[]) => {
    for (const uri of uris) if (!fresh(store.meta(uri))) queued.add(uri);
    if (draining || queued.size === 0) return;
    draining = true;
    void (async () => {
      for (const uri of queued) {
        queued.delete(uri);
        await fetchMeta(uri);
      }
      draining = false;
    })();
  };

  let totals:
    | { at: number; body: { lists: number; subscriptions: number; listRecords: number } }
    | undefined;
  const streamStatus = (stream: Stream) => {
    const eventTime = store.lastEventTime(stream);
    return {
      cursor: store.cursor(stream) ?? null,
      eventTime: eventTime ?? null,
      /** Seconds behind real time; the backfill is done once this is small. */
      lagSeconds: eventTime ? Math.max(0, Math.round((Date.now() - Date.parse(eventTime)) / 1000)) : null,
      progress: streams[stream].progress(),
      ingest: streams[stream].stats,
    };
  };
  /** The subscription stream's fields stay at the top level; the list records stream is under `listsStream`. */
  const status = () => {
    if (!totals || Date.now() - totals.at > TOTALS_CACHE_MS) {
      totals = { at: Date.now(), body: { ...store.totals(), listRecords: store.listCount() } };
    }
    return { ...totals.body, ...streamStatus("blocks"), listsStream: streamStatus("lists") };
  };

  let distribution: { at: number; body: string } | undefined;
  const getDistribution = () => {
    if (!distribution || Date.now() - distribution.at > DISTRIBUTION_CACHE_MS) {
      const startedAt = Date.now();
      const buckets = bucketize(store.subscriberCounts());
      console.log(`[distribution] computed in ${Date.now() - startedAt}ms`);
      distribution = {
        at: Date.now(),
        body: JSON.stringify({ generatedAt: new Date().toISOString(), buckets }),
      };
    }
    return distribution.body;
  };

  let topCache: { at: number; limit: number; body: string } | undefined;
  const top = (limit: number) => {
    if (topCache && topCache.limit === limit && Date.now() - topCache.at < TOP_CACHE_MS) {
      return topCache.body;
    }
    const rows = store.top(limit);
    queueMeta(rows.map((r) => r.uri));
    const body = JSON.stringify({
      generatedAt: new Date().toISOString(),
      status: status(),
      lists: rows.map((r) => ({ ...r, meta: metaView(store.meta(r.uri)) })),
    });
    topCache = { at: Date.now(), limit, body };
    return body;
  };

  const lookup = async (input: string) => {
    const ref = parseListRef(input);
    if (!ref) return { code: 400, body: { error: "Paste a list link (bsky.app/profile/…/lists/…) or an at:// list URI." } };
    let uri: string;
    if (ref.kind === "uri") {
      uri = ref.uri;
    } else {
      const did = await appview.resolveHandle(ref.handle);
      if (!did) return { code: 404, body: { error: `Couldn't resolve @${ref.handle}.` } };
      uri = `at://${did}/app.bsky.graph.list/${ref.rkey}`;
    }
    const cached = store.meta(uri);
    const meta = fresh(cached) ? cached : await fetchMeta(uri);
    return {
      code: 200,
      body: { uri, subscribers: store.subscribers(uri), meta: metaView(meta), status: status() },
    };
  };

  return createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const path = url.pathname;
    const send = (code: number, type: string, body: string) =>
      res.writeHead(code, { "content-type": type, "cache-control": "no-store" }).end(body);
    const json = (code: number, body: unknown) =>
      send(code, "application/json", typeof body === "string" ? body : JSON.stringify(body));

    if (path === "/health") return send(200, "text/plain", "ok");
    if (path !== "/lists" && !path.startsWith("/lists/")) return send(404, "text/plain", "not found");
    if (opts.apiKey && req.headers.authorization !== `Bearer ${opts.apiKey}`) {
      return send(401, "text/plain", "unauthorized");
    }

    void (async () => {
      try {
        if (path === "/lists" || path === "/lists/") {
          send(200, "text/html; charset=utf-8", html);
        } else if (path === "/lists/top.json") {
          const n = Number(url.searchParams.get("limit") ?? 100);
          const limit = Number.isInteger(n) && n > 0 ? Math.min(n, TOP_MAX) : 100;
          json(200, top(limit));
        } else if (path === "/lists/lookup.json") {
          const { code, body } = await lookup(url.searchParams.get("list") ?? "");
          json(code, body);
        } else if (path === "/lists/distribution.json") {
          json(200, getDistribution());
        } else if (path === "/lists/status.json") {
          json(200, status());
        } else {
          send(404, "text/plain", "not found");
        }
      } catch (err) {
        console.error("[server] request failed", err);
        if (!res.headersSent) json(500, { error: "internal error" });
      }
    })();
  });
}

function metaView(m: ListMeta | undefined) {
  if (!m) return null;
  return {
    status: m.status,
    name: m.name,
    purpose: m.purpose,
    description: m.description,
    avatar: m.avatar,
    creator: { did: m.creatorDid, handle: m.creatorHandle, displayName: m.creatorName },
    itemCount: m.itemCount,
  };
}
