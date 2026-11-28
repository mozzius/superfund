import { test } from "node:test";
import assert from "node:assert/strict";
import type { FollowerOfLabel } from "labeller-client";
import {
  FollowerLabeller,
  FollowerLabelStore,
  type FollowCheck,
  type FollowerLabelDeps,
} from "./follower-labels.ts";

const T = "did:plc:target";
const DAY = 86_400_000;
const targets: FollowerOfLabel[] = [
  { subject: T, handle: "t.example", val: "t-user", name: "T user", description: "Follows T." },
];

function setup(pages: string[][]) {
  let now = 1_000 * DAY;
  const store = new FollowerLabelStore(":memory:", () => now);
  // Accounts currently following T, as far as the fake AppView knows.
  const following = new Map<string, string>(pages.flat().map((d) => [d, `rk-${d}`]));
  const calls = { labels: [] as string[], pageCursors: [] as (string | undefined)[], checked: [] as string[] };
  const deps: FollowerLabelDeps = {
    followersPage: async (_subject, cursor) => {
      calls.pageCursors.push(cursor);
      const i = cursor ? Number(cursor) : 0;
      const dids = (pages[i] ?? []).filter((d) => following.has(d));
      return { dids, cursor: i + 1 < pages.length ? String(i + 1) : undefined };
    },
    checkFollows: async (_subject, dids) => {
      calls.checked.push(...dids);
      return new Map<string, FollowCheck>(
        dids.map((d) => [d, following.has(d) ? { rkey: following.get(d)! } : false]),
      );
    },
    setLabel: async (did, val, on) => {
      calls.labels.push(`${on ? "+" : "-"}${val}:${did}`);
    },
  };
  const labeller = new FollowerLabeller(store, targets, deps, { resyncMs: 7 * DAY, checkDelayMs: 60_000 }, () => now);
  const drain = async () => {
    while (await labeller.backfillStep()) {}
  };
  return { store, labeller, calls, following, drain, advance: (ms: number) => (now += ms) };
}

test("backfill walks every page, labels each follower once, then idles", async () => {
  const { labeller, calls, store, drain } = setup([["did:a", "did:b"], ["did:c"]]);
  await drain();
  assert.deepEqual(calls.pageCursors, [undefined, "1"]);
  assert.deepEqual(calls.labels, ["+t-user:did:a", "+t-user:did:b", "+t-user:did:c"]);
  assert.equal(store.counts(T).labelled, 3);
  assert.equal(await labeller.backfillStep(), false, "nothing to do until the resync is due");
});

test("backfill resumes from its saved cursor", async () => {
  const { labeller, calls, store } = setup([["did:a"], ["did:b"], ["did:c"]]);
  await labeller.backfillStep();
  assert.equal(store.getBackfill(T).cursor, "1");

  // A restart: a fresh labeller over the same store picks up at page 2.
  const cursors: (string | undefined)[] = [];
  const restarted = new FollowerLabeller(
    store,
    targets,
    {
      followersPage: async (_s, cursor) => {
        cursors.push(cursor);
        return { dids: ["did:b"], cursor: undefined };
      },
      checkFollows: async () => new Map(),
      setLabel: async () => {},
    },
    { resyncMs: 7 * DAY, checkDelayMs: 60_000 },
  );
  await restarted.backfillStep();
  assert.deepEqual(cursors, ["1"]);
  assert.deepEqual(calls.pageCursors, [undefined]);
});

test("live follows label immediately; a matching unfollow removes the label", async () => {
  const { labeller, calls } = setup([]);
  await labeller.onFollow("did:x", "rk1", T);
  await labeller.onFollow("did:x", "rk1", T);
  await labeller.onUnfollow("did:x", "rk1");
  assert.deepEqual(calls.labels, ["+t-user:did:x", "-t-user:did:x"]);
});

test("an unfollow we can't match is checked with the AppView after a delay", async () => {
  const { labeller, calls, following, store, drain, advance } = setup([["did:a", "did:b"]]);
  await drain(); // backfilled: no rkeys known
  following.delete("did:a");
  await labeller.onUnfollow("did:a", "rk-unknown");
  await labeller.onUnfollow("did:b", "some-other-follow");
  assert.equal(await labeller.checkStep(), false, "not due yet");
  advance(60_000);
  await labeller.checkStep();
  assert.deepEqual(calls.checked.sort(), ["did:a", "did:b"]);
  assert.deepEqual(calls.labels.slice(-1), ["-t-user:did:a"]);
  assert.equal(store.get(T, "did:b")?.labelled, true);
  assert.equal(store.get(T, "did:b")?.rkey, "rk-did:b", "learned the rkey from the check");
});

test("unfollows by accounts that never followed a target are ignored", async () => {
  const { labeller, calls, store } = setup([]);
  await labeller.onUnfollow("did:stranger", "rk");
  assert.deepEqual(calls.labels, []);
  assert.equal(store.counts(T).pendingChecks, 0);
});

test("a resync pass checks labelled accounts it no longer sees", async () => {
  const { labeller, calls, following, drain, advance } = setup([["did:a", "did:b"], ["did:c"]]);
  await drain();
  following.delete("did:c"); // unfollowed while we weren't watching
  advance(7 * DAY);
  await drain();
  assert.deepEqual(calls.pageCursors, [undefined, "1", undefined, "1"]);
  await labeller.checkStep();
  assert.deepEqual(calls.checked, ["did:c"]);
  assert.deepEqual(calls.labels.slice(-1), ["-t-user:did:c"]);
});

test("re-following after an unfollow labels again", async () => {
  const { labeller, calls } = setup([]);
  await labeller.onFollow("did:x", "rk1", T);
  await labeller.onUnfollow("did:x", "rk1");
  await labeller.onFollow("did:x", "rk2", T);
  assert.deepEqual(calls.labels, ["+t-user:did:x", "-t-user:did:x", "+t-user:did:x"]);
});

test("a failed check is put back for later", async () => {
  const { labeller, store, drain, advance } = setup([["did:a"]]);
  await drain();
  await labeller.onUnfollow("did:a", "rk-unknown");
  advance(60_000);
  const failing = new FollowerLabeller(
    store,
    targets,
    {
      followersPage: async () => ({ dids: [] }),
      checkFollows: async () => {
        throw new Error("appview down");
      },
      setLabel: async () => {},
    },
    { resyncMs: 7 * DAY, checkDelayMs: 60_000 },
  );
  await assert.rejects(failing.checkStep());
  assert.equal(store.counts(T).pendingChecks, 1);
});
