import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { PdsSession, RateLimitedError, XrpcError } from "./pds-session.ts";

async function fakePds(handler: (path: string, auth: string | undefined) => { status: number; body: unknown; headers?: Record<string, string> }) {
  const server = createServer((req, res) => {
    const { status, body, headers } = handler(new URL(req.url!, "http://x").pathname, req.headers.authorization);
    res.writeHead(status, { "content-type": "application/json", ...headers }).end(JSON.stringify(body));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { url, close: () => server.close() };
}

test("logs in, uses the PDS from the DID doc, and refreshes an expired token", async () => {
  let token = "a1";
  const seen: string[] = [];
  const pds = await fakePds((path, auth) => {
    seen.push(`${path} ${auth ?? "-"}`);
    if (path.endsWith("createSession")) {
      return { status: 200, body: { did: "did:plc:me", accessJwt: "a1", refreshJwt: "r1", didDoc: { service: [{ id: "#atproto_pds", serviceEndpoint: pds.url }] } } };
    }
    if (path.endsWith("refreshSession")) {
      token = "a2";
      return { status: 200, body: { accessJwt: "a2", refreshJwt: "r2" } };
    }
    if (auth !== `Bearer ${token}` || seen.filter((s) => s.includes("createRecord")).length === 1) {
      return { status: 400, body: { error: "ExpiredToken", message: "expired" } };
    }
    return { status: 200, body: { uri: "at://did:plc:me/app.bsky.graph.listitem/abc" } };
  });
  try {
    const session = new PdsSession({ identifier: "me", password: "pw", entryway: pds.url });
    const res = await session.post<{ uri: string }>("com.atproto.repo.createRecord", {});
    assert.equal(res.uri.split("/").pop(), "abc");
    assert.deepEqual(seen.map((s) => s.split("/xrpc/")[1]), [
      "com.atproto.server.createSession -",
      "com.atproto.repo.createRecord Bearer a1",
      "com.atproto.server.refreshSession Bearer r1",
      "com.atproto.repo.createRecord Bearer a2",
    ]);
  } finally {
    pds.close();
  }
});

test("surfaces 429s with their reset time, and other errors as XrpcError", async () => {
  const resetS = Math.floor(Date.now() / 1000) + 600;
  const pds = await fakePds((path) => {
    if (path.endsWith("createSession")) return { status: 200, body: { did: "did:plc:me", accessJwt: "a", refreshJwt: "r" } };
    if (path.endsWith("createRecord")) return { status: 429, body: { error: "RateLimitExceeded" }, headers: { "ratelimit-reset": String(resetS) } };
    return { status: 400, body: { error: "InvalidRequest", message: "nope" } };
  });
  try {
    const session = new PdsSession({ identifier: "me", password: "pw", entryway: pds.url });
    await assert.rejects(session.post("com.atproto.repo.createRecord", {}), (err: unknown) => {
      assert.ok(err instanceof RateLimitedError);
      assert.equal(err.resetAtMs, resetS * 1000);
      return true;
    });
    await assert.rejects(session.post("com.atproto.repo.deleteRecord", {}), XrpcError);
  } finally {
    pds.close();
  }
});
