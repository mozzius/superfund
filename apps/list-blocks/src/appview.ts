import type { ListMeta } from "./store.ts";

const USER_AGENT = "superfund-list-blocks/1.0";

/** Spaces requests at a fixed rate. */
export class RateLimiter {
  readonly #intervalMs: number;
  #nextAt = 0;

  constructor(requestsPerSecond: number) {
    this.#intervalMs = 1000 / requestsPerSecond;
  }

  async take(): Promise<void> {
    const now = Date.now();
    const slot = Math.max(now, this.#nextAt);
    this.#nextAt = slot + this.#intervalMs;
    if (slot > now) await new Promise((r) => setTimeout(r, slot - now));
  }
}

export class AppView {
  readonly #baseUrl: string;
  readonly #limiter: RateLimiter;

  constructor(baseUrl: string, rps: number) {
    this.#baseUrl = baseUrl.replace(/\/$/, "");
    this.#limiter = new RateLimiter(rps);
  }

  /** The list's details, or status "missing" if the AppView doesn't have it. */
  async getList(uri: string): Promise<ListMeta> {
    const res = await this.#get("app.bsky.graph.getList", { list: uri, limit: "1" });
    const fetchedAtMs = Date.now();
    if (res.status === 400 || res.status === 404) {
      return {
        uri, status: "missing", name: null, purpose: null, description: null, avatar: null,
        creatorDid: uri.split("/")[2] ?? null, creatorHandle: null, creatorName: null,
        itemCount: null, fetchedAtMs,
      };
    }
    if (!res.ok) throw new Error(`getList ${res.status}`);
    const { list } = (await res.json()) as {
      list?: {
        name?: string;
        purpose?: string;
        description?: string;
        avatar?: string;
        listItemCount?: number;
        creator?: { did?: string; handle?: string; displayName?: string };
      };
    };
    return {
      uri,
      status: "ok",
      name: list?.name ?? null,
      purpose: list?.purpose ?? null,
      description: list?.description ?? null,
      avatar: list?.avatar ?? null,
      creatorDid: list?.creator?.did ?? null,
      creatorHandle: list?.creator?.handle ?? null,
      creatorName: list?.creator?.displayName || null,
      itemCount: typeof list?.listItemCount === "number" ? list.listItemCount : null,
      fetchedAtMs,
    };
  }

  /** A handle's DID, or undefined if it doesn't resolve. */
  async resolveHandle(handle: string): Promise<string | undefined> {
    const res = await this.#get("com.atproto.identity.resolveHandle", { handle });
    if (res.status === 400 || res.status === 404) return undefined;
    if (!res.ok) throw new Error(`resolveHandle ${res.status}`);
    const { did } = (await res.json()) as { did?: string };
    return typeof did === "string" && did.startsWith("did:") ? did : undefined;
  }

  async #get(nsid: string, params: Record<string, string>): Promise<Response> {
    await this.#limiter.take();
    return fetch(`${this.#baseUrl}/xrpc/${nsid}?${new URLSearchParams(params)}`, {
      headers: { "user-agent": USER_AGENT, accept: "application/json" },
      signal: AbortSignal.timeout(10_000),
    });
  }
}
