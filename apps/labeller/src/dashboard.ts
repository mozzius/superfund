import type { LabelerServer } from "@skyware/labeler";
import type { FastifyReply, FastifyRequest } from "fastify";
import { dashboardHtml } from "./dashboard-html.ts";
import { computeLabelStats, type LabelStats, type SqlRunner } from "./label-stats.ts";

interface LabelRow {
  id: number;
  src: string;
  uri: string;
  val: string;
  neg: number | null;
  cts: string;
  exp: string | null;
  cid: string | null;
}

interface PostEntry {
  uri: string;
  cid: string | null;
  labelledAt: string;
}

interface AccountEntry {
  did: string;
  labelledAt: string;
  expiresAt: string | null;
  posts: PostEntry[];
}

const ACCOUNT_LABEL = "doesnt-know-how-replyrefs-work";
const POST_LABEL = "fucked-up-replyref";

export interface DashboardOptions {
  /** follows-audit's internal base URL; the follows tab is empty without it. */
  followsAuditUrl?: string;
  /** list-blocks' internal base URL; /lists is proxied to it. */
  listBlocksUrl?: string;
  internalApiKey: string;
}

const FOLLOWS_CACHE_MS = 30_000;
const LABEL_STATS_DAYS = 30;
/** The labels-per-day scan touches a month of rows; don't run it more often than this. */
const LABEL_STATS_CACHE_MS = 10 * 60_000;

export function registerDashboardRoutes(server: LabelerServer, opts: DashboardOptions) {
  const app = server.app;
  let followsCache: { at: number; body: unknown } | undefined;

  // Proxies follows-audit's evaluations (it keeps them in its own DB/volume).
  app.get("/dashboard/follows", async (_req, reply) => {
    if (!opts.followsAuditUrl) {
      return reply.code(503).send({ error: "FOLLOWS_AUDIT_URL is not set" });
    }
    if (followsCache && Date.now() - followsCache.at < FOLLOWS_CACHE_MS) {
      return followsCache.body;
    }
    try {
      const res = await fetch(`${opts.followsAuditUrl.replace(/\/$/, "")}/data.json`, {
        headers: { authorization: `Bearer ${opts.internalApiKey}` },
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) throw new Error(`follows-audit returned ${res.status}`);
      const body = await res.json();
      followsCache = { at: Date.now(), body };
      return body;
    } catch (err) {
      console.error("[dashboard] follows-audit fetch failed", err);
      return reply.code(502).send({ error: "couldn't reach follows-audit" });
    }
  });

  // The list subscriber dashboard lives in apps/list-blocks (its own DB and
  // volume); /lists and everything under it is passed through.
  const proxyLists = async (req: FastifyRequest, reply: FastifyReply) => {
    if (!opts.listBlocksUrl) {
      return reply.code(503).type("text/plain").send("LIST_BLOCKS_URL is not set");
    }
    try {
      const res = await fetch(`${opts.listBlocksUrl.replace(/\/$/, "")}${req.url}`, {
        headers: { authorization: `Bearer ${opts.internalApiKey}` },
        signal: AbortSignal.timeout(20_000),
      });
      return reply
        .code(res.status)
        .header("cache-control", "no-store")
        .type(res.headers.get("content-type") ?? "application/octet-stream")
        .send(Buffer.from(await res.arrayBuffer()));
    } catch (err) {
      console.error("[dashboard] list-blocks fetch failed", err);
      return reply.code(502).type("text/plain").send("couldn't reach list-blocks");
    }
  };
  app.get("/lists", proxyLists);
  app.get("/lists/*", proxyLists);

  // The dashboard lives at the root; /dashboard is kept as a redirect (the
  // browser carries any #tab fragment across it).
  app.get("/", async (_req, reply) => {
    reply.type("text/html; charset=utf-8").send(dashboardHtml);
  });
  app.get("/dashboard", async (_req, reply) => reply.redirect("/", 301));

  let labelStats: { at: number; body: LabelStats & { did: string } } | undefined;
  let labelStatsRunning: Promise<void> | undefined;
  const refreshLabelStats = () => {
    labelStatsRunning ??= (async () => {
      const startedAt = Date.now();
      try {
        const body = await computeLabelStats(server.db as unknown as SqlRunner, LABEL_STATS_DAYS);
        labelStats = { at: Date.now(), body: { ...body, did: server.did } };
        console.log(`[dashboard] label stats computed in ${Date.now() - startedAt}ms`);
      } catch (err) {
        console.error("[dashboard] label stats failed", err);
      } finally {
        labelStatsRunning = undefined;
      }
    })();
    return labelStatsRunning;
  };

  // Labels emitted per day by family. Serves the cached copy and refreshes it
  // in the background once stale; only the very first request waits.
  app.get("/dashboard/stats", async (_req, reply) => {
    if (!labelStats) await refreshLabelStats();
    else if (Date.now() - labelStats.at > LABEL_STATS_CACHE_MS) void refreshLabelStats();
    if (!labelStats) return reply.code(503).send({ error: "label stats unavailable" });
    return labelStats.body;
  });

  app.get("/dashboard/data", async () => {
    const nowIso = new Date().toISOString();
    const result = await server.db.execute({
      sql: `
        WITH latest AS (
          SELECT MAX(id) AS id
          FROM labels
          WHERE val IN (?, ?)
          GROUP BY src, uri, val
        )
        SELECT l.id, l.src, l.uri, l.val, l.neg, l.cts, l.exp, l.cid
        FROM labels l
        JOIN latest ON latest.id = l.id
        WHERE (l.neg IS NULL OR l.neg = 0)
          AND (l.exp IS NULL OR l.exp > ?)
        ORDER BY l.cts DESC
        LIMIT 500
      `,
      args: [ACCOUNT_LABEL, POST_LABEL, nowIso],
    });

    const rows = result.rows as unknown as LabelRow[];

    const accountByDid = new Map<string, AccountEntry>();
    for (const row of rows) {
      if (row.val !== ACCOUNT_LABEL) continue;
      accountByDid.set(row.uri, {
        did: row.uri,
        labelledAt: row.cts,
        expiresAt: row.exp ?? null,
        posts: [],
      });
    }

    for (const row of rows) {
      if (row.val !== POST_LABEL) continue;
      const match = row.uri.match(/^at:\/\/([^/]+)\//);
      const did = match?.[1];
      if (!did) continue;
      const account = accountByDid.get(did);
      if (!account) continue;
      account.posts.push({
        uri: row.uri,
        cid: row.cid ?? null,
        labelledAt: row.cts,
      });
    }

    const accounts = [...accountByDid.values()].sort((a, b) =>
      a.labelledAt < b.labelledAt ? 1 : -1,
    );
    return { accounts };
  });
}
