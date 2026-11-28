/**
 * Adds (or updates) the follows-takendown-*, followers-takendown-* and
 * "follows X" (e.g. listifications-user) label definitions on the labeler's
 * app.bsky.labeler.service record, and rewrites the English description of the
 * definitions in DESCRIPTION_OVERRIDES. Other definitions, the other fields of
 * overridden ones, and the rest of the record are left untouched.
 *
 *   LABELER_IDENTIFIER=labeler.example.com LABELER_PASSWORD=xxxx \
 *     pnpm -F labeller label-defs [--dry-run]
 *
 * LABELER_IDENTIFIER defaults to LABELER_DID. An app password works.
 * Does nothing if the record already matches, so it's safe to run on every
 * push (.github/workflows/label-defs.yml does).
 * LABELER_PDS defaults to https://bsky.social.
 */
import { FOLLOWER_OF_LABELS, TAKEDOWN_LABEL_FAMILIES, type AuditDirection } from "labeller-client";

interface LabelValueDefinition {
  identifier: string;
  severity: "inform" | "alert" | "none";
  blurs: "content" | "media" | "none";
  defaultSetting?: "ignore" | "warn" | "hide";
  adultOnly?: boolean;
  locales: { lang: string; name: string; description: string }[];
}

const WORDING: Record<AuditDirection, { name: string; subject: string; basis: string }> = {
  follows: {
    name: "of follows taken down",
    subject: "of the accounts this account follows",
    basis: "Based on up to 1,000 of its most recent follows.",
  },
  followers: {
    name: "of followers taken down",
    subject: "of this account's followers",
    basis: "Based on up to 1,000 of its most recent followers.",
  },
};

const definitions: LabelValueDefinition[] = (
  Object.entries(TAKEDOWN_LABEL_FAMILIES) as [AuditDirection, (typeof TAKEDOWN_LABEL_FAMILIES)[AuditDirection]][]
).flatMap(([direction, family]) =>
  family.map((label, i) => {
    const next = family[i + 1];
    const range = next ? `${label.minPercent}–${next.minPercent}%` : `${label.minPercent}%+`;
    const share = next
      ? `Between ${label.minPercent}% and ${next.minPercent}%`
      : `${label.minPercent}% or more`;
    const w = WORDING[direction];
    return {
      identifier: label.val,
      severity: "inform",
      blurs: "none",
      defaultSetting: "warn",
      adultOnly: false,
      locales: [
        {
          lang: "en",
          name: `${range} ${w.name}`,
          description: `${share} ${w.subject} have been taken down by moderation. ${w.basis}`,
        },
      ],
    } satisfies LabelValueDefinition;
  }),
);

for (const target of FOLLOWER_OF_LABELS) {
  definitions.push({
    identifier: target.val,
    severity: "inform",
    blurs: "none",
    defaultSetting: "warn",
    adultOnly: false,
    locales: [{ lang: "en", name: target.name, description: target.description }],
  });
}

/**
 * Definitions created by hand (skyware-setup) whose English description we
 * manage here. Only the description changes; severity, blurs etc. are kept.
 */
const DESCRIPTION_OVERRIDES: Record<string, string> = {
  "fucked-up-replyref":
    "This post has malformed metadata, indicative of a shoddily implemented client or bot",
  "doesnt-know-how-replyrefs-work":
    "Has posted with malformed metadata within the last 30 days, indicative of a shoddily implemented client or bot",
};

const withDescription = (d: LabelValueDefinition): LabelValueDefinition => {
  const description = DESCRIPTION_OVERRIDES[d.identifier];
  if (description === undefined) return d;
  return {
    ...d,
    locales: d.locales.map((l) => (l.lang === "en" ? { ...l, description } : l)),
  };
};

const dryRun = process.argv.includes("--dry-run");
const identifier = process.env.LABELER_IDENTIFIER ?? process.env.LABELER_DID;
const password = process.env.LABELER_PASSWORD;
const entryway = (process.env.LABELER_PDS ?? "https://bsky.social").replace(/\/$/, "");
if (!identifier || !password) {
  throw new Error("set LABELER_IDENTIFIER (or LABELER_DID) and LABELER_PASSWORD");
}

async function xrpc<T>(
  base: string,
  nsid: string,
  init: { method?: "GET" | "POST"; token?: string; params?: Record<string, string>; body?: unknown },
): Promise<T> {
  const url = new URL(`/xrpc/${nsid}`, base);
  for (const [k, v] of Object.entries(init.params ?? {})) url.searchParams.set(k, v);
  const res = await fetch(url, {
    method: init.method ?? "GET",
    headers: {
      ...(init.body ? { "content-type": "application/json" } : {}),
      ...(init.token ? { authorization: `Bearer ${init.token}` } : {}),
    },
    body: init.body ? JSON.stringify(init.body) : undefined,
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${nsid} failed: ${res.status} ${text}`);
  return JSON.parse(text) as T;
}

const session = await xrpc<{
  did: string;
  accessJwt: string;
  didDoc?: { service?: { id: string; serviceEndpoint: string }[] };
}>(entryway, "com.atproto.server.createSession", {
  method: "POST",
  body: { identifier, password },
});
const pds =
  session.didDoc?.service?.find((s) => s.id === "#atproto_pds")?.serviceEndpoint ?? entryway;

const existing = await xrpc<{ cid: string; value: Record<string, any> }>(
  pds,
  "com.atproto.repo.getRecord",
  { params: { repo: session.did, collection: "app.bsky.labeler.service", rkey: "self" } },
).catch((err) => {
  throw new Error(
    `couldn't read the labeler service record — has \`pnpm -F labeller skyware-setup\` been run? (${err.message})`,
  );
});

const record = existing.value;
const oldDefs: LabelValueDefinition[] = record.policies?.labelValueDefinitions ?? [];
const oldValues: string[] = record.policies?.labelValues ?? [];
const newIds = new Set(definitions.map((d) => d.identifier));
const keep = (id: string) => !newIds.has(id);

const mergedDefs = [...oldDefs.filter((d) => keep(d.identifier)).map(withDescription), ...definitions];
const mergedValues = [
  ...new Set([...oldValues.filter(keep), ...definitions.map((d) => d.identifier)]),
];

/** JSON with sorted keys, so records read back from the PDS compare equal. */
const canonical = (v: unknown): string =>
  JSON.stringify(v, (_k, val) =>
    val && typeof val === "object" && !Array.isArray(val)
      ? Object.fromEntries(Object.entries(val).sort(([a], [b]) => a.localeCompare(b)))
      : val,
  );

console.log(`labeler ${session.did} on ${pds}`);
for (const d of definitions) {
  const old = oldDefs.find((o) => o.identifier === d.identifier);
  const verb = !old ? "add   " : canonical(old) === canonical(d) ? "same  " : "update";
  console.log(`  ${verb} ${d.identifier}  "${d.locales[0]!.name}"`);
}
for (const id of Object.keys(DESCRIPTION_OVERRIDES)) {
  const old = oldDefs.find((o) => o.identifier === id);
  if (!old) console.log(`  missing ${id}  (no definition on the record to rewrite)`);
  else if (canonical(old) !== canonical(withDescription(old))) console.log(`  update ${id}  description`);
}
const kept = oldDefs.filter((d) => keep(d.identifier)).map((d) => d.identifier);
console.log(`  keep   ${kept.join(", ") || "(none)"}`);

const unchanged =
  canonical(mergedDefs) === canonical(oldDefs) && canonical(mergedValues) === canonical(oldValues);
if (unchanged) {
  console.log("\nno changes — the declared definitions are already up to date.");
  process.exit(0);
}

if (dryRun) {
  console.log("\n--dry-run: not writing. Record would become:");
  console.log(JSON.stringify({ ...record, policies: { ...record.policies, labelValues: mergedValues, labelValueDefinitions: mergedDefs } }, null, 2));
  process.exit(0);
}

await xrpc(pds, "com.atproto.repo.putRecord", {
  method: "POST",
  token: session.accessJwt,
  body: {
    repo: session.did,
    collection: "app.bsky.labeler.service",
    rkey: "self",
    swapRecord: existing.cid,
    validate: true,
    record: {
      ...record,
      policies: {
        ...record.policies,
        labelValues: mergedValues,
        labelValueDefinitions: mergedDefs,
      },
    },
  },
});
console.log("done — clients pick up new definitions within a few minutes.");
