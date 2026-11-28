import { test } from "node:test";
import assert from "node:assert/strict";
import type { FollowerOfLabel } from "labeller-client";
import { FollowerLabelStore } from "./follower-labels.ts";
import { FollowerListSyncer, type ListItemRecord } from "./follower-list.ts";

const T = "did:plc:target";
const LIST = "at://did:plc:labeler/app.bsky.graph.list/l1";
const DAY = 86_400_000;
const targets: FollowerOfLabel[] = [
  { subject: T, handle: "t", val: "t-user", name: "T", description: "Follows T.", listUri: LIST },
];

function setup(existing: ListItemRecord[] = [], { backfilled = true } = {}) {
  let now = 1_000 * DAY;
  const store = new FollowerLabelStore(":memory:", () => now);
  if (backfilled) store.saveBackfill(T, { pass: 1, inProgress: false, completedAtMs: now });
  // The fake repo: rkey -> record.
  const repo = new Map<string, ListItemRecord>(existing.map((r) => [r.rkey, r]));
  let next = 0;
  const syncer = new FollowerListSyncer(
    store,
    targets,
    {
      listItemsPage: async (cursor) => {
        const all = [...repo.values()].sort((a, b) => a.rkey.localeCompare(b.rkey));
        const i = cursor ? Number(cursor) : 0;
        const items = all.slice(i, i + 2);
        return { items, cursor: i + 2 < all.length ? String(i + 2) : undefined };
      },
      createItem: async (list, subject) => {
        const rkey = `new${next++}`;
        repo.set(rkey, { rkey, list, subject });
        return rkey;
      },
      deleteItem: async (rkey) => {
        repo.delete(rkey);
      },
    },
    { importMs: 7 * DAY },
    () => now,
  );
  const label = (did: string, on = true) => {
    store.upsertFollower(T, did, null);
    store.setLabelled(T, did, on);
  };
  const drain = async () => {
    const steps: string[] = [];
    for (let s = await syncer.step(); s !== "idle"; s = await syncer.step()) steps.push(s);
    return steps;
  };
  const listed = () => [...repo.values()].filter((r) => r.list === LIST).map((r) => r.subject).sort();
  return { store, syncer, repo, label, drain, listed, advance: (ms: number) => (now += ms) };
}

test("waits for the label backfill to finish", async () => {
  const { syncer, label } = setup([], { backfilled: false });
  label("did:a");
  assert.equal(await syncer.step(), "idle");
});

test("imports the list, then adds every labelled follower", async () => {
  const { label, drain, listed, store } = setup();
  label("did:a");
  label("did:b");
  label("did:c", false);
  const steps = await drain();
  assert.deepEqual(steps, ["import", "create", "create"]);
  assert.deepEqual(listed(), ["did:a", "did:b"]);
  assert.deepEqual(store.listCounts(T), { listed: 2, toAdd: 0, toRemove: 0 });
});

test("removes the item when the label comes off", async () => {
  const { label, drain, listed } = setup();
  label("did:a");
  label("did:b");
  await drain();
  label("did:a", false);
  assert.deepEqual(await drain(), ["delete"]);
  assert.deepEqual(listed(), ["did:b"]);
});

test("items already on the list are adopted, duplicates and strangers deleted", async () => {
  const { label, drain, listed, repo } = setup([
    { rkey: "r1", list: LIST, subject: "did:a" },
    { rkey: "r2", list: LIST, subject: "did:a" }, // duplicate
    { rkey: "r3", list: LIST, subject: "did:stranger" }, // not a follower
    { rkey: "r4", list: "at://other/list", subject: "did:a" }, // another list: untouched
  ]);
  label("did:a");
  label("did:b");
  const steps = await drain();
  assert.equal(steps.filter((s) => s === "create").length, 1, "only did:b needed adding");
  assert.deepEqual(listed(), ["did:a", "did:b"]);
  assert.ok(repo.has("r1") && !repo.has("r2") && !repo.has("r3") && repo.has("r4"));
});

test("a later import re-adds items deleted by hand", async () => {
  const { label, drain, listed, repo, advance } = setup();
  label("did:a");
  await drain();
  for (const [rkey, r] of repo) if (r.subject === "did:a") repo.delete(rkey);
  assert.deepEqual(await drain(), [], "nothing to do until the next import");
  advance(7 * DAY);
  await drain();
  assert.deepEqual(listed(), ["did:a"]);
});

test("items created mid-import aren't mistaken for vanished ones", async () => {
  const existing = [
    { rkey: "a1", list: LIST, subject: "did:x1" },
    { rkey: "a2", list: LIST, subject: "did:x2" },
    { rkey: "a3", list: LIST, subject: "did:x3" },
  ];
  const { label, syncer, drain, listed, store, advance } = setup(existing);
  for (const d of ["did:x1", "did:x2", "did:x3", "did:new"]) label(d);
  await drain();
  advance(7 * DAY);
  // Start the next import, then let a create happen before it finishes.
  assert.equal(await syncer.step(), "import");
  label("did:late");
  await drain();
  assert.deepEqual(listed(), ["did:late", "did:new", "did:x1", "did:x2", "did:x3"]);
  assert.equal(store.listCounts(T).toAdd, 0);
});

test("migrates a database from before list mirroring", async () => {
  const { DatabaseSync } = await import("node:sqlite");
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "follower-list-"));
  try {
    const path = join(dir, "audit.db");
    const old = new DatabaseSync(path);
    old.exec(`
      CREATE TABLE target_followers (
        subject TEXT NOT NULL, did TEXT NOT NULL, rkey TEXT,
        labelled INTEGER NOT NULL DEFAULT 0, seen_pass INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (subject, did)
      ) WITHOUT ROWID;
      INSERT INTO target_followers (subject, did, labelled, seen_pass) VALUES ('${T}', 'did:old', 1, 1);
    `);
    old.close();
    const store = new FollowerLabelStore(path);
    assert.deepEqual(store.listAdds(T, 10), ["did:old"]);
    store.close();
    new FollowerLabelStore(path).close(); // idempotent on a second open
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
