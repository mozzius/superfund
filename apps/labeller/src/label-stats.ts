import { FOLLOWER_OF_LABELS } from "labeller-client";

/** What `execute` needs; matches the labeler's libsql client. */
export interface SqlRunner {
  execute(q: { sql: string; args: (string | number)[] }): Promise<{ rows: Record<string, unknown>[] }>;
}

export interface LabelFamily {
  key: string;
  name: string;
}

/** Label families, in chart (and colour) order. */
export const LABEL_FAMILIES: LabelFamily[] = [
  { key: "replyrefPosts", name: "Replyref posts" },
  { key: "replyrefAccounts", name: "Replyref accounts" },
  { key: "follows", name: "Follows taken down" },
  { key: "followers", name: "Followers taken down" },
  { key: "followerOf", name: FOLLOWER_OF_LABELS.map((t) => t.name).join(" / ") || "Follows account" },
];

const FOLLOWER_OF_VALS = new Set(FOLLOWER_OF_LABELS.map((t) => t.val));

export function familyOf(val: string): string | undefined {
  if (val === "fucked-up-replyref") return "replyrefPosts";
  if (val === "doesnt-know-how-replyrefs-work") return "replyrefAccounts";
  if (val.startsWith("follows-takendown-")) return "follows";
  if (val.startsWith("followers-takendown-")) return "followers";
  if (FOLLOWER_OF_VALS.has(val)) return "followerOf";
  return undefined;
}

export interface LabelStats {
  generatedAt: string;
  days: number;
  families: LabelFamily[];
  /** One entry per UTC day, oldest first, including days with nothing. */
  perDay: { day: string; emitted: Record<string, number>; removed: number }[];
  /** Highest label id: every label event this labeler has ever emitted. */
  allTime: number;
}

/**
 * The smallest label id whose cts is at or after `sinceIso`. Ids follow
 * insertion order (and so cts), so a binary search over the primary key
 * finds the boundary in ~log2(n) point lookups instead of scanning a table
 * that runs to several GB.
 */
export async function firstIdSince(db: SqlRunner, sinceIso: string): Promise<number | null> {
  const bounds = await db.execute({
    sql: "SELECT MIN(id) AS lo, MAX(id) AS hi FROM labels",
    args: [],
  });
  let lo = Number(bounds.rows[0]?.lo);
  let hi = Number(bounds.rows[0]?.hi);
  if (!Number.isFinite(lo) || !Number.isFinite(hi)) return null;
  hi += 1;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    const res = await db.execute({
      sql: "SELECT id, cts FROM labels WHERE id >= ? ORDER BY id LIMIT 1",
      args: [mid],
    });
    const row = res.rows[0];
    if (!row) {
      hi = mid;
    } else if (String(row.cts) < sinceIso) {
      lo = Number(row.id) + 1;
    } else {
      hi = mid;
    }
  }
  const first = await db.execute({
    sql: "SELECT id FROM labels WHERE id >= ? ORDER BY id LIMIT 1",
    args: [lo],
  });
  return first.rows[0] ? Number(first.rows[0].id) : null;
}

export async function computeLabelStats(
  db: SqlRunner,
  days: number,
  now = new Date(),
): Promise<LabelStats> {
  const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const startMs = today - (days - 1) * 86_400_000;
  const sinceIso = new Date(startMs).toISOString();

  const perDay = new Map<string, { emitted: Record<string, number>; removed: number }>();
  for (let t = startMs; t <= today; t += 86_400_000) {
    const emitted = Object.fromEntries(LABEL_FAMILIES.map((f) => [f.key, 0]));
    perDay.set(new Date(t).toISOString().slice(0, 10), { emitted, removed: 0 });
  }

  const fromId = await firstIdSince(db, sinceIso);
  if (fromId !== null) {
    const res = await db.execute({
      sql: `SELECT val, neg, substr(cts, 1, 10) AS day, COUNT(*) AS n
            FROM labels WHERE id >= ? GROUP BY val, neg, day`,
      args: [fromId],
    });
    for (const row of res.rows) {
      const bucket = perDay.get(String(row.day));
      if (!bucket) continue;
      const n = Number(row.n);
      if (Number(row.neg)) {
        bucket.removed += n;
        continue;
      }
      const family = familyOf(String(row.val));
      if (family) bucket.emitted[family] = (bucket.emitted[family] ?? 0) + n;
    }
  }

  const max = await db.execute({ sql: "SELECT MAX(id) AS id FROM labels", args: [] });
  return {
    generatedAt: now.toISOString(),
    days,
    families: LABEL_FAMILIES,
    perDay: [...perDay].map(([day, v]) => ({ day, ...v })),
    allTime: Number(max.rows[0]?.id ?? 0),
  };
}
