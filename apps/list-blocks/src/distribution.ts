import type { SubscriberCountRow } from "./store.ts";

/** Lower bounds of the subscriber-count buckets: 0 to 10 one by one, then 11–19 and a 1–2–5 series. */
export const BUCKET_EDGES = [
  0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 20, 50, 100, 200, 500, 1_000, 2_000, 5_000, 10_000, 20_000,
  50_000, 100_000,
];

export interface Bucket {
  /** Inclusive range of subscriber counts; max is null for the open last bucket. */
  min: number;
  max: number | null;
  label: string;
  lists: number;
}

const short = (n: number) => n.toLocaleString("en-US");

function bucketLabel(min: number, max: number | null): string {
  if (max === null) return `${short(min)}+`;
  return min === max ? short(min) : `${short(min)}–${short(max)}`;
}

/**
 * Folds exact subscriber counts into buckets, per purpose plus "all".
 * Buckets above the highest non-empty one are left off.
 */
export function bucketize(rows: readonly SubscriberCountRow[]): Record<string, Bucket[]> {
  const counts = new Map<string, number[]>();
  const add = (purpose: string, i: number, n: number) => {
    let arr = counts.get(purpose);
    if (!arr) counts.set(purpose, (arr = BUCKET_EDGES.map(() => 0)));
    arr[i]! += n;
  };
  for (const row of rows) {
    let i = BUCKET_EDGES.length - 1;
    while (i > 0 && row.subscribers < BUCKET_EDGES[i]!) i--;
    add(row.purpose, i, row.lists);
    add("all", i, row.lists);
  }
  const out: Record<string, Bucket[]> = {};
  for (const [purpose, arr] of counts) {
    let last = arr.length - 1;
    while (last > 0 && arr[last] === 0) last--;
    out[purpose] = arr.slice(0, last + 1).map((lists, i) => {
      const min = BUCKET_EDGES[i]!;
      const next = BUCKET_EDGES[i + 1];
      const max = next === undefined ? null : next - 1;
      return { min, max, label: bucketLabel(min, max), lists };
    });
  }
  return out;
}
