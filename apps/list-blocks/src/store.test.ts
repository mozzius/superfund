import assert from "node:assert/strict";
import { test } from "node:test";
import { foldEvent, parseListRef } from "./fold.ts";
import { ListBlockStore, type BlockOp } from "./store.ts";

const A = "at://did:plc:owner/app.bsky.graph.list/aaa";
const B = "at://did:plc:owner/app.bsky.graph.list/bbb";

const put = (did: string, rkey: string, list: string): BlockOp => ({ op: "put", did, rkey, list });
const del = (did: string, rkey: string): BlockOp => ({ op: "delete", did, rkey });

test("counts distinct subscribers per list", () => {
  const s = new ListBlockStore(":memory:");
  s.apply([put("did:plc:x", "1", A), put("did:plc:y", "1", A), put("did:plc:x", "2", A), put("did:plc:x", "3", B)], 10);
  assert.equal(s.subscribers(A), 2);
  assert.equal(s.subscribers(B), 1);
  assert.deepEqual(s.top(10), [{ uri: A, subscribers: 2 }, { uri: B, subscribers: 1 }]);
  assert.equal(s.cursor(), 10);

  // x still has rkey 2 on A after deleting rkey 1.
  s.apply([del("did:plc:x", "1")], 11);
  assert.equal(s.subscribers(A), 2);
  s.apply([del("did:plc:x", "2")], 12);
  assert.equal(s.subscribers(A), 1);
  assert.deepEqual(s.totals(), { lists: 2, subscriptions: 2 });
});

test("updates move a subscription, repeats are no-ops", () => {
  const s = new ListBlockStore(":memory:");
  s.apply([put("did:plc:x", "1", A), put("did:plc:x", "1", A)], 1);
  assert.equal(s.subscribers(A), 1);
  s.apply([put("did:plc:x", "1", B)], 2);
  assert.equal(s.subscribers(A), 0);
  assert.equal(s.subscribers(B), 1);
  assert.deepEqual(s.top(10), [{ uri: B, subscribers: 1 }]);
  s.apply([del("did:plc:x", "missing")], 3);
  assert.equal(s.subscribers(B), 1);
});

test("dropping an account removes all its subscriptions", () => {
  const s = new ListBlockStore(":memory:");
  s.apply([put("did:plc:x", "1", A), put("did:plc:x", "2", A), put("did:plc:x", "3", B), put("did:plc:y", "1", A)], 1);
  s.apply([{ op: "drop-account", did: "did:plc:x" }], 2);
  assert.equal(s.subscribers(A), 1);
  assert.equal(s.subscribers(B), 0);
  assert.deepEqual(s.totals(), { lists: 1, subscriptions: 1 });
});

test("a failed batch leaves data and cursor untouched", () => {
  const s = new ListBlockStore(":memory:");
  s.apply([put("did:plc:x", "1", A)], 5);
  const bad = { op: "put", did: "did:plc:y", rkey: "1", list: null } as unknown as BlockOp;
  assert.throws(() => s.apply([put("did:plc:z", "1", A), bad], 6));
  assert.equal(s.subscribers(A), 1);
  assert.equal(s.cursor(), 5);
});

test("foldEvent follows Jetstream's fold rules", () => {
  const commit = (operation: string, record?: unknown) => ({
    kind: "commit",
    did: "did:plc:x",
    commit: { operation, collection: "app.bsky.graph.listblock", rkey: "r", record },
  });
  assert.deepEqual(foldEvent(commit("create", { subject: A })), put("did:plc:x", "r", A));
  assert.deepEqual(foldEvent(commit("update", { subject: B })), put("did:plc:x", "r", B));
  assert.deepEqual(foldEvent(commit("delete")), del("did:plc:x", "r"));
  assert.deepEqual(foldEvent(commit("create", { subject: "nonsense" })), del("did:plc:x", "r"));
  assert.deepEqual(foldEvent({ kind: "account", did: "did:plc:x", account: { active: false, status: "deleted" } }), {
    op: "drop-account",
    did: "did:plc:x",
  });
  assert.equal(foldEvent({ kind: "account", did: "did:plc:x", account: { active: false, status: "takendown" } }), undefined);
  assert.deepEqual(foldEvent({ kind: "sync", did: "did:plc:x" }), { op: "drop-account", did: "did:plc:x" });
  assert.equal(foldEvent({ kind: "identity", did: "did:plc:x" }), undefined);
});

test("parseListRef accepts URIs and web links", () => {
  assert.deepEqual(parseListRef(` ${A} `), { kind: "uri", uri: A });
  assert.deepEqual(parseListRef("https://bsky.app/profile/did:plc:owner/lists/aaa"), { kind: "uri", uri: A });
  assert.deepEqual(parseListRef("https://bsky.app/profile/Alice.bsky.social/lists/aaa/"), {
    kind: "handle",
    handle: "alice.bsky.social",
    rkey: "aaa",
  });
  assert.deepEqual(parseListRef("at://alice.test/app.bsky.graph.list/aaa"), {
    kind: "handle",
    handle: "alice.test",
    rkey: "aaa",
  });
  assert.equal(parseListRef("https://bsky.app/profile/alice.test/post/aaa"), undefined);
  assert.equal(parseListRef("hello"), undefined);
});

test("estimate gives percent and an ETA against a moving tip", async () => {
  const { estimate } = await import("./progress.ts");
  const t0 = 1_000_000;
  // Cursor gains 1,000 seq/s; tip grows 100 seq/s.
  const cursor = [{ at: t0, seq: 0 }, { at: t0 + 60_000, seq: 60_000 }];
  const tip = [{ at: t0, seq: 1_000_000 }, { at: t0 + 60_000, seq: 1_006_000 }];
  const e = estimate(cursor, tip, t0 + 60_000);
  assert.equal(e.cursorRate, 1000);
  assert.ok(Math.abs(e.percent! - (60_000 / 1_006_000) * 100) < 1e-9);
  // (1,006,000 - 60,000) / (1000 - 100) seconds.
  assert.equal(e.etaAt, t0 + 60_000 + (946_000 / 900) * 1000);
  // No rate yet: no ETA.
  assert.equal(estimate([cursor[0]!], tip, t0).etaAt, null);
});

test("list records feed the subscriber distribution", () => {
  const s = new ListBlockStore(":memory:");
  const lp = (rkey: string, purpose: string): BlockOp => ({ op: "list-put", did: "did:plc:owner", rkey, purpose, name: rkey });
  s.apply([lp("aaa", "modlist"), lp("bbb", "modlist"), lp("ccc", "curatelist"), lp("ddd", "modlist")], 5, undefined, "lists");
  s.apply([put("did:plc:x", "1", A), put("did:plc:y", "1", A), put("did:plc:z", "1", B)], 9);
  assert.equal(s.cursor("lists"), 5);
  assert.equal(s.cursor("blocks"), 9);
  assert.equal(s.listCount(), 4);
  const rows = s.subscriberCounts().sort((a, b) => a.purpose.localeCompare(b.purpose) || a.subscribers - b.subscribers);
  assert.deepEqual(rows, [
    { purpose: "curatelist", subscribers: 0, lists: 1 },
    { purpose: "modlist", subscribers: 0, lists: 1 },
    { purpose: "modlist", subscribers: 1, lists: 1 },
    { purpose: "modlist", subscribers: 2, lists: 1 },
  ]);
  s.apply([{ op: "list-delete", did: "did:plc:owner", rkey: "ddd" }], 6, undefined, "lists");
  assert.equal(s.listCount(), 3);
});

test("an account drop only clears its own stream's records", () => {
  const s = new ListBlockStore(":memory:");
  s.apply([{ op: "list-put", did: "did:plc:x", rkey: "l", purpose: "modlist", name: null }], 1, undefined, "lists");
  s.apply([put("did:plc:x", "1", A)], 1);
  s.apply([{ op: "drop-account", did: "did:plc:x" }], 2, undefined, "lists");
  assert.equal(s.listCount(), 0);
  assert.equal(s.subscribers(A), 1);
  s.apply([{ op: "drop-account", did: "did:plc:x" }], 3);
  assert.equal(s.subscribers(A), 0);
});

test("foldEvent turns list records into list ops", () => {
  const evt = (operation: string, record?: unknown) => ({
    kind: "commit",
    did: "did:plc:x",
    commit: { operation, collection: "app.bsky.graph.list", rkey: "l", record },
  });
  assert.deepEqual(foldEvent(evt("create", { purpose: "app.bsky.graph.defs#modlist", name: "Spam" })), {
    op: "list-put", did: "did:plc:x", rkey: "l", purpose: "modlist", name: "Spam",
  });
  assert.deepEqual(foldEvent(evt("update", {})), { op: "list-put", did: "did:plc:x", rkey: "l", purpose: null, name: null });
  assert.deepEqual(foldEvent(evt("delete")), { op: "list-delete", did: "did:plc:x", rkey: "l" });
});

test("bucketize groups exact counts into growing buckets", async () => {
  const { bucketize } = await import("./distribution.ts");
  const b = bucketize([
    { purpose: "modlist", subscribers: 0, lists: 50 },
    { purpose: "modlist", subscribers: 1, lists: 7 },
    { purpose: "modlist", subscribers: 3, lists: 2 },
    { purpose: "modlist", subscribers: 4, lists: 1 },
    { purpose: "modlist", subscribers: 150, lists: 1 },
    { purpose: "curatelist", subscribers: 0, lists: 9 },
    { purpose: "curatelist", subscribers: 250_000, lists: 1 },
  ]);
  assert.deepEqual(
    b.modlist!.map((x) => [x.label, x.lists]),
    [
      ["0", 50], ["1", 7], ["2", 0], ["3", 2], ["4", 1], ["5", 0], ["6", 0], ["7", 0], ["8", 0], ["9", 0],
      ["10", 0], ["11–19", 0], ["20–49", 0], ["50–99", 0], ["100–199", 1],
    ],
  );
  assert.equal(b.curatelist!.at(-1)!.label, "100,000+");
  assert.equal(b.curatelist!.at(-1)!.lists, 1);
  assert.equal(b.all![0]!.lists, 59);
});
