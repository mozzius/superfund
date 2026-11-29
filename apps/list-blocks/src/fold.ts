import type { BlockOp } from "./store.ts";

export const LISTBLOCK = "app.bsky.graph.listblock";
export const LIST = "app.bsky.graph.list";
const LIST_URI = /^at:\/\/(did:[a-z]+:[a-zA-Z0-9._:%-]+)\/app\.bsky\.graph\.list\/([A-Za-z0-9._~:-]{1,512})$/;

/** The subset of a Jetstream v2 event this app looks at. */
export interface StreamEvent {
  kind: string;
  did: string;
  commit?: { operation: string; collection: string; rkey: string; record?: unknown };
  account?: { active: boolean; status?: string };
}

/**
 * Turns one event into a store op, following Jetstream's fold rules: a create
 * adds a record, an update replaces it, a delete removes it, and an account
 * deletion or a sync divergence marker removes all of that account's records.
 * Other account statuses (deactivated, takendown, ...) leave records alone.
 */
export function foldEvent(evt: StreamEvent): BlockOp | undefined {
  if (evt.kind === "commit" && evt.commit?.collection === LISTBLOCK) {
    const { operation, rkey } = evt.commit;
    if (operation === "delete") return { op: "delete", did: evt.did, rkey };
    const subject = (evt.commit.record as { subject?: unknown } | undefined)?.subject;
    // A put we can't use still replaces whatever the rkey held before.
    if (typeof subject !== "string" || !LIST_URI.test(subject)) {
      return { op: "delete", did: evt.did, rkey };
    }
    return { op: "put", did: evt.did, rkey, list: subject };
  }
  if (evt.kind === "commit" && evt.commit?.collection === LIST) {
    const { operation, rkey } = evt.commit;
    if (operation === "delete") return { op: "list-delete", did: evt.did, rkey };
    const record = (evt.commit.record ?? {}) as { purpose?: unknown; name?: unknown };
    const purpose =
      typeof record.purpose === "string" ? (record.purpose.split("#").pop() || record.purpose).slice(0, 100) : null;
    const name = typeof record.name === "string" ? record.name.slice(0, 200) : null;
    return { op: "list-put", did: evt.did, rkey, purpose, name };
  }
  if (evt.kind === "account" && evt.account && !evt.account.active && evt.account.status === "deleted") {
    return { op: "drop-account", did: evt.did };
  }
  if (evt.kind === "sync") return { op: "drop-account", did: evt.did };
  return undefined;
}

export type ParsedListRef =
  | { kind: "uri"; uri: string }
  /** The list's owner is a handle that still needs resolving to a DID. */
  | { kind: "handle"; handle: string; rkey: string };

/**
 * Accepts an at:// list URI (with a DID or a handle) or a web link of the
 * form https://<client>/profile/<did-or-handle>/lists/<rkey>.
 */
export function parseListRef(input: string): ParsedListRef | undefined {
  const s = input.trim();
  let actor: string | undefined;
  let rkey: string | undefined;
  const at = s.match(/^at:\/\/([^/]+)\/app\.bsky\.graph\.list\/([^/?#]+)$/);
  if (at) {
    actor = at[1];
    rkey = at[2];
  } else {
    let url: URL;
    try {
      url = new URL(s);
    } catch {
      return undefined;
    }
    if (url.protocol !== "https:" && url.protocol !== "http:") return undefined;
    const web = url.pathname.match(/^\/profile\/([^/]+)\/lists\/([^/]+)\/?$/);
    if (!web) return undefined;
    actor = decodeURIComponent(web[1]!);
    rkey = decodeURIComponent(web[2]!);
  }
  if (!actor || !rkey || !/^[A-Za-z0-9._~:-]{1,512}$/.test(rkey)) return undefined;
  if (actor.startsWith("did:")) {
    const uri = `at://${actor}/app.bsky.graph.list/${rkey}`;
    return LIST_URI.test(uri) ? { kind: "uri", uri } : undefined;
  }
  const handle = actor.replace(/^@/, "").toLowerCase();
  if (!/^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]*$/.test(handle)) return undefined;
  return { kind: "handle", handle, rkey };
}
