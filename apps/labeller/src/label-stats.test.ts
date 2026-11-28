import { test } from "node:test";
import assert from "node:assert/strict";
import { createClient } from "@libsql/client";
import { computeLabelStats, familyOf, firstIdSince } from "./label-stats.ts";

async function db(rows: [string, string, number?][]) {
  const client = createClient({ url: ":memory:" });
  await client.execute(`CREATE TABLE labels (
    id INTEGER PRIMARY KEY AUTOINCREMENT, src TEXT NOT NULL, uri TEXT NOT NULL, cid TEXT,
    val TEXT NOT NULL, neg BOOLEAN DEFAULT FALSE, cts DATETIME NOT NULL, exp DATETIME, sig BLOB)`);
  for (const [val, cts, neg] of rows) {
    await client.execute({
      sql: "INSERT INTO labels (src, uri, val, neg, cts) VALUES ('did:me', 'did:x', ?, ?, ?)",
      args: [val, neg ?? 0, cts],
    });
  }
  return client;
}

test("familyOf groups label values", () => {
  assert.equal(familyOf("fucked-up-replyref"), "replyrefPosts");
  assert.equal(familyOf("follows-takendown-five"), "follows");
  assert.equal(familyOf("followers-takendown-fifty"), "followers");
  assert.equal(familyOf("listifications-user"), "followerOf");
  assert.equal(familyOf("something-else"), undefined);
});

test("firstIdSince finds the boundary, including across id gaps", async () => {
  const client = await db([
    ["a", "2026-11-01T00:00:00.000Z"],
    ["a", "2026-11-02T00:00:00.000Z"],
    ["a", "2026-11-03T00:00:00.000Z"],
    ["a", "2026-11-04T00:00:00.000Z"],
  ]);
  await client.execute("DELETE FROM labels WHERE id = 3"); // compaction gap
  assert.equal(await firstIdSince(client, "2026-11-02T12:00:00.000Z"), 4);
  assert.equal(await firstIdSince(client, "2026-10-01T00:00:00.000Z"), 1);
  assert.equal(await firstIdSince(client, "2026-12-01T00:00:00.000Z"), null);
});

test("computeLabelStats buckets emitted labels per day and family, negations apart", async () => {
  const client = await db([
    ["fucked-up-replyref", "2026-11-18T10:00:00.000Z"], // before the window
    ["fucked-up-replyref", "2026-11-19T10:00:00.000Z"],
    ["listifications-user", "2026-11-20T09:00:00.000Z"],
    ["listifications-user", "2026-11-20T09:01:00.000Z"],
    ["follows-takendown-one", "2026-11-20T11:00:00.000Z"],
    ["follows-takendown-one", "2026-11-20T12:00:00.000Z", 1],
  ]);
  const stats = await computeLabelStats(client, 2, new Date("2026-11-20T15:00:00.000Z"));
  assert.deepEqual(stats.perDay.map((d) => d.day), ["2026-11-19", "2026-11-20"]);
  assert.equal(stats.perDay[0]!.emitted.replyrefPosts, 1);
  assert.equal(stats.perDay[1]!.emitted.followerOf, 2);
  assert.equal(stats.perDay[1]!.emitted.follows, 1);
  assert.equal(stats.perDay[1]!.removed, 1);
  assert.equal(stats.allTime, 6);
});
