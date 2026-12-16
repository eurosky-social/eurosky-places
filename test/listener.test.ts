import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";
import { jsonToLex } from "@atproto/lexicon";
import type { Pool } from "../src/db.ts";
import { CheckinSink, LEGACY_PIN_COLLECTION, PIN_COLLECTION, readCursor, subscribeUrl, toCheckin } from "../src/listener.ts";
import { freshDatabase } from "./helpers/db.ts";
import { lexicons } from "./helpers/lexicons.ts";

let pool: Pool;

before(async () => {
  pool = await freshDatabase();
});

beforeEach(async () => {
  await pool.query("TRUNCATE live.checkins, live.place_snapshots, meta.listener_cursors");
});

after(async () => {
  await pool?.end();
});

const DID = "did:plc:abc123";
const PLACE = "urn:atgeo:foursquare.com:place:4ae774f1f964a5207dab21e3";

const LOCATIONS = [{ $type: "community.lexicon.location.geo", latitude: "52.48676", longitude: "13.42456" }];

// A pin as the apps publish it (community.lexicon.location.pin).
// null: a pin whose place has no ID (a street, say).
const pin = (origin: string | null = PLACE) => ({
  $type: PIN_COLLECTION,
  createdAt: "2026-10-20T12:00:00.000Z",
  place: {
    ...(origin ? { origin } : {}),
    level: "community.lexicon.location.place#venue",
    name: "McDonald's",
    category: "community.lexicon.location.place#foodDrink",
    locations: LOCATIONS,
  },
});

// The same pin in the draft it grew out of (social.eurosky.place.pin), as older app
// versions publish it and the docs/place-pin.md examples show it: the level on the record,
// plain words for the values.
const legacyPin = (origin: string | null = PLACE) => ({
  $type: LEGACY_PIN_COLLECTION,
  level: "venue",
  createdAt: "2026-10-20T12:00:00.000Z",
  place: {
    ...(origin ? { origin } : {}),
    name: "McDonald's",
    category: "food_drink",
    locations: LOCATIONS,
  },
});

const commit = (operation: string, rkey: string, record?: unknown, timeUs = 1_760_000_000_000_000, collection = PIN_COLLECTION) => ({
  did: DID,
  time_us: timeUs,
  kind: "commit",
  commit: { rev: "3l3", operation, collection, rkey, ...(record ? { record, cid: "bafy" } : {}) },
});

const uri = (rkey: string, collection = PIN_COLLECTION) => `at://${DID}/${collection}/${rkey}`;

async function cursors() {
  const { rows } = await pool.query("SELECT collection, time_us FROM meta.listener_cursors ORDER BY collection");
  return rows.map((r) => [r.collection as string, Number(r.time_us)]);
}

async function rows() {
  const { rows } = await pool.query("SELECT uri, place_key, created_at FROM live.checkins ORDER BY uri");
  return rows.map((r) => ({ uri: r.uri, place: r.place_key, at: (r.created_at as Date).toISOString() }));
}

function sink() {
  const errors: unknown[] = [];
  return { sink: new CheckinSink(pool, (e) => errors.push(e), { flushMs: 5 }), errors };
}

test("a pin becomes a check-in for its place, with the place as published", () => {
  assert.deepEqual(toCheckin(commit("create", "3k2a", pin())), {
    uri: uri("3k2a"),
    action: "create",
    place: PLACE,
    createdAt: "2026-10-20T12:00:00.000Z",
    name: "McDonald's",
    lat: 52.48676,
    lng: 13.42456,
  });
  assert.deepEqual(toCheckin(commit("delete", "3k2a")), { uri: uri("3k2a"), action: "delete" });
});

test("the test pins are valid records of their lexicons", async () => {
  const lex = await lexicons();
  for (const origin of [PLACE, null]) {
    lex.assertValidRecord(PIN_COLLECTION, jsonToLex(pin(origin)));
    lex.assertValidRecord(LEGACY_PIN_COLLECTION, jsonToLex(legacyPin(origin)));
  }
});

test("a pin in the draft lexicon counts the same, under its own URI", () => {
  assert.deepEqual(toCheckin(commit("create", "3k2a", legacyPin(), 1, LEGACY_PIN_COLLECTION)), {
    uri: uri("3k2a", LEGACY_PIN_COLLECTION),
    action: "create",
    place: PLACE,
    createdAt: "2026-10-20T12:00:00.000Z",
    name: "McDonald's",
    lat: 52.48676,
    lng: 13.42456,
  });
  assert.deepEqual(toCheckin(commit("delete", "3k2a", undefined, 1, LEGACY_PIN_COLLECTION)), {
    uri: uri("3k2a", LEGACY_PIN_COLLECTION),
    action: "delete",
  });
  assert.deepEqual(toCheckin(commit("update", "3k2a", legacyPin(null), 1, LEGACY_PIN_COLLECTION)), {
    uri: uri("3k2a", LEGACY_PIN_COLLECTION),
    action: "delete",
  });
});

test("what is not a countable pin is left alone", () => {
  // Another collection, account and identity events, a pin without a place ID (street
  // level), unusable dates and IDs.
  assert.equal(toCheckin({ ...commit("create", "x", pin()), commit: { ...commit("create", "x", pin()).commit, collection: "app.bsky.feed.post" } }), null);
  assert.equal(toCheckin({ did: DID, time_us: 1, kind: "identity" }), null);
  assert.equal(toCheckin(commit("create", "3k2b", pin(null))), null);
  assert.equal(toCheckin(commit("create", "3k2c", { ...pin(), createdAt: "yesterday" })), null);
  assert.equal(toCheckin(commit("create", "3k2d", pin("https://example.org/place/1"))), null);
  assert.equal(toCheckin(commit("create", "has spaces", pin())), null);
  assert.equal(toCheckin({ ...commit("create", "3k2e", pin()), did: "not-a-did" }), null);
});

test("an edit that leaves no place to count takes the check-in back", () => {
  assert.deepEqual(toCheckin(commit("update", "3k2a", pin(null))), { uri: uri("3k2a"), action: "delete" });
  assert.equal(toCheckin(commit("update", "3k2a", pin()))?.action, "create");
});

test("the sink records check-ins and deletions and remembers where it got to", async () => {
  const { sink: s, errors } = sink();
  s.push(JSON.stringify(commit("create", "a", pin(), 100)));
  s.push(JSON.stringify(commit("create", "b", pin("urn:atgeo:openstreetmap.org:node:5171026793"), 200)));
  s.push("not json");
  s.push(JSON.stringify({ did: DID, time_us: 250, kind: "account" }));
  await s.flush();
  assert.deepEqual((await rows()).map((r) => r.uri), [uri("a"), uri("b")]);
  assert.equal(await readCursor(pool), 250);

  s.push(JSON.stringify(commit("delete", "a", undefined, 300)));
  await s.flush();
  assert.deepEqual((await rows()).map((r) => r.uri), [uri("b")]);
  assert.equal(await readCursor(pool), 300);
  assert.deepEqual(s.totals, { created: 2, deleted: 1 });
  assert.deepEqual(errors, []);
});

test("pins in both lexicons are counted apart: deleting one leaves the other", async () => {
  const { sink: s, errors } = sink();
  s.push(JSON.stringify(commit("create", "a", pin(), 100)));
  s.push(JSON.stringify(commit("create", "a", legacyPin(), 200, LEGACY_PIN_COLLECTION)));
  await s.flush();
  assert.deepEqual((await rows()).map((r) => r.uri), [uri("a"), uri("a", LEGACY_PIN_COLLECTION)]);

  s.push(JSON.stringify(commit("delete", "a", undefined, 300, LEGACY_PIN_COLLECTION)));
  await s.flush();
  assert.deepEqual((await rows()).map((r) => r.uri), [uri("a")]);
  assert.deepEqual(errors, []);
});

test("the position in the stream is kept for both collections", async () => {
  const { sink: s } = sink();
  s.push(JSON.stringify(commit("create", "a", pin(), 100)));
  await s.flush();
  assert.deepEqual(await cursors(), [
    [PIN_COLLECTION, 100],
    [LEGACY_PIN_COLLECTION, 100],
  ]);
});

test("a listener that followed only the draft lexicon carries on from where it stopped", async () => {
  // As the listener left it before it followed community.lexicon.location.pin.
  await pool.query("INSERT INTO meta.listener_cursors (collection, time_us) VALUES ($1, 700)", [LEGACY_PIN_COLLECTION]);
  assert.equal(await readCursor(pool), 700);

  const { sink: s } = sink();
  s.push(JSON.stringify(commit("create", "a", pin(), 800)));
  await s.flush();
  assert.deepEqual(await cursors(), [
    [PIN_COLLECTION, 800],
    [LEGACY_PIN_COLLECTION, 800],
  ]);
  assert.equal(await readCursor(pool), 800);
});

test("a connection starts from the earliest position stored for the collections it follows", async () => {
  await pool.query("INSERT INTO meta.listener_cursors (collection, time_us) VALUES ($1, 900), ($2, 700)", [
    PIN_COLLECTION,
    LEGACY_PIN_COLLECTION,
  ]);
  assert.equal(await readCursor(pool), 700);
  assert.equal(await readCursor(pool, [PIN_COLLECTION]), 900);
  assert.equal(await readCursor(pool, ["app.bsky.feed.post"]), undefined);
});

test("within one batch the last word on a record wins", async () => {
  const { sink: s } = sink();
  s.push(JSON.stringify(commit("create", "a", pin(), 100)));
  s.push(JSON.stringify(commit("delete", "a", undefined, 101)));
  s.push(JSON.stringify(commit("create", "b", pin(), 102)));
  s.push(JSON.stringify(commit("update", "b", pin("urn:atgeo:overturemaps.org:place:adc6176b-5d09-4dac-89a7-3649b18e525e"), 103)));
  await s.flush();
  assert.deepEqual(await rows(), [
    { uri: uri("b"), place: "urn:atgeo:overturemaps.org:place:adc6176b-5d09-4dac-89a7-3649b18e525e", at: "2026-10-20T12:00:00.000Z" },
  ]);
});

test("replaying the stream after a restart records nothing twice, and the cursor never goes back", async () => {
  const first = sink().sink;
  first.push(JSON.stringify(commit("create", "a", pin(), 500)));
  await first.flush();
  const replay = sink().sink;
  replay.push(JSON.stringify(commit("create", "a", pin(), 400)));
  replay.push(JSON.stringify(commit("create", "a", pin(), 500)));
  await replay.flush();
  assert.equal((await rows()).length, 1);
  assert.equal(await readCursor(pool), 500);
});

test("messages are written after a short wait, or at once when many are waiting", async () => {
  const timed = new CheckinSink(pool, () => {}, { flushMs: 20 });
  timed.push(JSON.stringify(commit("create", "a", pin(), 1)));
  assert.equal((await rows()).length, 0);
  // Written without anyone calling flush(): wait for it rather than for a fixed time,
  // which a busy machine overshoots.
  const deadline = Date.now() + 3_000;
  while ((await rows()).length === 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
  assert.equal((await rows()).length, 1);

  const full = new CheckinSink(pool, () => {}, { flushMs: 60_000, maxBatch: 2 });
  full.push(JSON.stringify(commit("create", "b", pin(), 2)));
  full.push(JSON.stringify(commit("create", "c", pin(), 3)));
  await full.flush();
  assert.equal((await rows()).length, 3);
});

test("a failed write is reported once and stops the sink, so the connection starts over", async () => {
  const errors: unknown[] = [];
  const broken = { query: async () => Promise.reject(new Error("db gone")), connect: async () => Promise.reject(new Error("db gone")) };
  const s = new CheckinSink(broken as unknown as Pool, (e) => errors.push(e), { flushMs: 5 });
  s.push(JSON.stringify(commit("create", "a", pin(), 1)));
  await s.flush();
  s.push(JSON.stringify(commit("create", "b", pin(), 2)));
  await s.flush();
  assert.equal(errors.length, 1);
});

test("it subscribes to pins in both lexicons only, from where it left off", () => {
  const base = "wss://jetstream1.eurosky.network/subscribe";
  const wanted = `wantedCollections=${PIN_COLLECTION}&wantedCollections=${LEGACY_PIN_COLLECTION}`;
  assert.equal(subscribeUrl(base, undefined), `${base}?${wanted}`);
  assert.equal(subscribeUrl(base, 1_760_000_000_000_000), `${base}?${wanted}&cursor=1760000000000000`);
});
