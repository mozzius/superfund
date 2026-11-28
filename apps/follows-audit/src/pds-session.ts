/**
 * Authenticated XRPC calls to the labeler account's own PDS (app password),
 * for writing list items. Refreshes the session when the access token
 * expires and surfaces 429s with their reset time so callers can back off.
 */

export class RateLimitedError extends Error {
  readonly resetAtMs: number;
  constructor(resetAtMs: number, body: string) {
    super(`rate limited until ${new Date(resetAtMs).toISOString()}: ${body.slice(0, 200)}`);
    this.resetAtMs = resetAtMs;
  }
}

export class XrpcError extends Error {
  readonly status: number;
  readonly error: string | undefined;
  constructor(status: number, error: string | undefined, message: string) {
    super(message);
    this.status = status;
    this.error = error;
  }
}

interface Session {
  did: string;
  accessJwt: string;
  refreshJwt: string;
  pds: string;
}

export interface PdsSessionOptions {
  identifier: string;
  password: string;
  /** Where to log in; the PDS itself is read from the DID document. */
  entryway?: string;
}

export class PdsSession {
  readonly #opts: PdsSessionOptions;
  #session: Session | undefined;

  constructor(opts: PdsSessionOptions) {
    this.#opts = opts;
  }

  async did(): Promise<string> {
    return (await this.#ensure()).did;
  }

  async get<T>(nsid: string, params: Record<string, string>): Promise<T> {
    return this.#call<T>("GET", nsid, params, undefined);
  }

  async post<T>(nsid: string, body: unknown): Promise<T> {
    return this.#call<T>("POST", nsid, {}, body);
  }

  async #call<T>(
    method: "GET" | "POST",
    nsid: string,
    params: Record<string, string>,
    body: unknown,
    retried = false,
  ): Promise<T> {
    const session = await this.#ensure();
    const url = new URL(`/xrpc/${nsid}`, session.pds);
    for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
    const res = await fetch(url, {
      method,
      headers: {
        authorization: `Bearer ${session.accessJwt}`,
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(30_000),
    });
    const text = await res.text();
    if (res.ok) return (text ? JSON.parse(text) : {}) as T;

    if (res.status === 429) {
      const resetS = Number(res.headers.get("ratelimit-reset"));
      const resetAtMs = Number.isFinite(resetS) && resetS > 0 ? resetS * 1000 : Date.now() + 60_000;
      throw new RateLimitedError(resetAtMs, text);
    }
    let error: string | undefined;
    try {
      error = (JSON.parse(text) as { error?: string }).error;
    } catch {}
    if (!retried && (res.status === 401 || error === "ExpiredToken" || error === "InvalidToken")) {
      await this.#refresh();
      return this.#call<T>(method, nsid, params, body, true);
    }
    throw new XrpcError(res.status, error, `${nsid} failed: ${res.status} ${text.slice(0, 300)}`);
  }

  async #ensure(): Promise<Session> {
    this.#session ??= await this.#login();
    return this.#session;
  }

  async #login(): Promise<Session> {
    const entryway = (this.#opts.entryway ?? "https://bsky.social").replace(/\/$/, "");
    const res = await fetch(`${entryway}/xrpc/com.atproto.server.createSession`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ identifier: this.#opts.identifier, password: this.#opts.password }),
      signal: AbortSignal.timeout(30_000),
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`createSession failed: ${res.status} ${text.slice(0, 300)}`);
    const data = JSON.parse(text) as {
      did: string;
      accessJwt: string;
      refreshJwt: string;
      didDoc?: { service?: { id: string; serviceEndpoint: string }[] };
    };
    const pds =
      data.didDoc?.service?.find((s) => s.id === "#atproto_pds")?.serviceEndpoint ?? entryway;
    return { did: data.did, accessJwt: data.accessJwt, refreshJwt: data.refreshJwt, pds };
  }

  async #refresh(): Promise<void> {
    const current = this.#session;
    if (!current) return;
    const res = await fetch(new URL("/xrpc/com.atproto.server.refreshSession", current.pds), {
      method: "POST",
      headers: { authorization: `Bearer ${current.refreshJwt}` },
      signal: AbortSignal.timeout(30_000),
    });
    if (res.ok) {
      const data = (await res.json()) as { accessJwt: string; refreshJwt: string };
      this.#session = { ...current, accessJwt: data.accessJwt, refreshJwt: data.refreshJwt };
    } else {
      // Refresh token expired or revoked: log in again from scratch.
      this.#session = await this.#login();
    }
  }
}
