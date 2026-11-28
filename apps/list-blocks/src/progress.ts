import { Jetstream } from "@bsky/jetstream";

/** Per-minute samples kept for the rate estimate. */
const WINDOW_MS = 15 * 60_000;
const TIP_REFRESH_MS = 5 * 60_000;

interface Sample {
  at: number;
  seq: number;
}

export interface Progress {
  /** Last folded seq. */
  cursor: number;
  /** Newest seq on the live stream when last checked. */
  tipSeq: number | null;
  tipCheckedAt: string | null;
  /** cursor / tip, 0–100. */
  percent: number | null;
  /** Seqs folded per second over the last ~15 minutes. */
  seqPerSecond: number | null;
  /** When the cursor should reach the (moving) tip at the current rates. */
  etaAt: string | null;
}

/** Rate and finish-time estimate from (time, seq) samples. Pure, for tests. */
export function estimate(cursorSamples: Sample[], tipSamples: Sample[], now: number) {
  const rate = (s: Sample[]) => {
    if (s.length < 2) return null;
    const a = s[0]!;
    const b = s[s.length - 1]!;
    return b.at > a.at ? ((b.seq - a.seq) / (b.at - a.at)) * 1000 : null;
  };
  const cursor = cursorSamples.at(-1)?.seq ?? 0;
  const tip = tipSamples.at(-1);
  const cursorRate = rate(cursorSamples);
  // The tip keeps moving; extrapolate it to now, and subtract its growth.
  const tipRate = rate(tipSamples) ?? 0;
  const tipNow = tip ? tip.seq + (tipRate * (now - tip.at)) / 1000 : null;
  const percent = tipNow ? Math.min(100, (cursor / tipNow) * 100) : null;
  let etaAt: number | null = null;
  if (tipNow !== null && cursorRate !== null && cursorRate > tipRate) {
    etaAt = now + (Math.max(0, tipNow - cursor) / (cursorRate - tipRate)) * 1000;
  }
  return { cursor, tipNow, percent, cursorRate, etaAt };
}

/**
 * Tracks how far the replay is from the live tip. The tip is the seq of the
 * first event on a fresh live connection to a busy collection (likes arrive
 * many times a second), checked every few minutes.
 */
export function trackProgress(opts: {
  service: string;
  cursor: () => number | undefined;
  signal: AbortSignal;
}): () => Progress {
  const jetstream = new Jetstream(opts.service);
  const cursorSamples: Sample[] = [];
  const tipSamples: Sample[] = [];
  const push = (list: Sample[], seq: number) => {
    const now = Date.now();
    list.push({ at: now, seq });
    while (list.length > 2 && now - list[0]!.at > WINDOW_MS) list.shift();
  };

  const sampleCursor = () => {
    const seq = opts.cursor();
    if (seq !== undefined) push(cursorSamples, seq);
  };
  const checkTip = async () => {
    const ac = new AbortController();
    const timeout = setTimeout(() => ac.abort(), 30_000);
    const stop = () => ac.abort();
    opts.signal.addEventListener("abort", stop);
    try {
      for await (const evt of jetstream.live({
        collections: ["app.bsky.feed.like"],
        kinds: ["commit"],
        raw: true,
        signal: ac.signal,
      })) {
        push(tipSamples, evt.seq);
        break;
      }
    } catch (err) {
      if (!ac.signal.aborted) console.warn(`[progress] tip check failed: ${err instanceof Error ? err.message : err}`);
    } finally {
      clearTimeout(timeout);
      opts.signal.removeEventListener("abort", stop);
    }
  };

  sampleCursor();
  void checkTip();
  const cursorTimer = setInterval(sampleCursor, 60_000);
  const tipTimer = setInterval(() => void checkTip(), TIP_REFRESH_MS);
  cursorTimer.unref();
  tipTimer.unref();
  opts.signal.addEventListener("abort", () => {
    clearInterval(cursorTimer);
    clearInterval(tipTimer);
  });

  return () => {
    // Use the live cursor as the newest sample, without storing it.
    const live = opts.cursor();
    const samples = live !== undefined ? [...cursorSamples, { at: Date.now(), seq: live }] : cursorSamples;
    const e = estimate(samples, tipSamples, Date.now());
    const tip = tipSamples.at(-1);
    return {
      cursor: e.cursor,
      tipSeq: e.tipNow === null ? null : Math.round(e.tipNow),
      tipCheckedAt: tip ? new Date(tip.at).toISOString() : null,
      percent: e.percent === null ? null : Math.round(e.percent * 100) / 100,
      seqPerSecond: e.cursorRate === null ? null : Math.round(e.cursorRate),
      etaAt: e.etaAt === null ? null : new Date(e.etaAt).toISOString(),
    };
  };
}
