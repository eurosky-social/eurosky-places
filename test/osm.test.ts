import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, before, test } from "node:test";
import type { Pool } from "../src/db.ts";
import { importOsm, OSM_FILTER_KEYS, OSM_STYLE } from "../src/load/osm.ts";
import { buildReference, prepareStaging, swapReference } from "../src/load/reference.ts";
import { categoryGroup, NON_VENUES } from "../src/places/categories.ts";
import { buildApp } from "../src/server.ts";
import { freshDatabase, TEST_DATABASE_URL } from "./helpers/db.ts";

const FIXTURE = fileURLToPath(new URL("./fixtures/neukoelln-mini.osm", import.meta.url));
const installed = (binary: string) => spawnSync(binary, ["--version"]).status === 0;
const missing = [process.env.OSM2PGSQL ?? "osm2pgsql", process.env.OSMIUM ?? "osmium"].filter((b) => !installed(b));
const skip = missing.length ? `not installed: ${missing.join(", ")}` : false;
const osm = (type: string, id: number) => `urn:atgeo:openstreetmap.org:${type}:${id}`;

let pool: Pool;

before(async () => {
  pool = await freshDatabase();
});

after(async () => {
  await pool?.end();
});

test("the Postgres category function gives the same groups as categoryGroup", async () => {
  await prepareStaging(pool);
  const descriptions = [
    "amenity=restaurant", "amenity=cafe", "amenity=bar", "amenity=place_of_worship", "amenity=fountain",
    "amenity=bank", "amenity=school", "shop=bakery", "shop=clothes", "tourism=hotel", "tourism=apartment",
    "tourism=museum", "tourism=attraction", "tourism=artwork", "historic=memorial", "leisure=park",
    "leisure=garden", "leisure=fitness_centre", "railway=station", "public_transport=station",
    "aeroway=aerodrome", "natural=peak", "natural=water", "man_made=tower", "place=square",
    "office=company", "craft=carpenter", "healthcare=doctor", "Dining and Drinking > Bar > Pub",
    "coffee_shop food_and_drink > cafe", "parking", "theme_park", "public_plaza", "",
    "shop=garden_centre", "shop=music", "craft=gardener", "office=cooperative", "amenity=music_school",
    "travel_service travel_and_transportation > travel_service > tour_operator",
    "Community and Government > Cemetery", "Travel and Transportation > Transport Hub > Rental Car Location",
  ];
  const { rows } = await pool.query("SELECT d, ref_next.category_group(d) AS g FROM unnest($1::text[]) AS d", [descriptions]);
  assert.deepEqual(
    rows.map((r) => [r.d, r.g]),
    descriptions.map((d) => [d, categoryGroup(d)]),
  );
});

test("osm2pgsql imports named places and streets, and skips the rest", { skip }, async () => {
  await prepareStaging(pool);
  await importOsm({ databaseUrl: TEST_DATABASE_URL, file: FIXTURE });
  const counts = await buildReference(pool);
  await swapReference(pool, { sources: { osm: "fixture" }, bbox: null }, counts);

  const { rows } = await pool.query(
    "SELECT origin, name, category, category_group, wikidata, opening_hours FROM ref.places ORDER BY origin",
  );
  const row = (origin: string, name: string, category: string, group: string, wikidata: string | null = null, hours: string | null = null) =>
    ({ origin, name, category, category_group: group, wikidata, opening_hours: hours });
  assert.deepEqual(rows, [
    // The opening hours as mapped, without the spaces around them.
    row(osm("node", 1), "Zur Linde", "amenity=restaurant", "food_drink", "Q123", "Mo-Sa 11:00-23:00"),
    row(osm("node", 4), "Hermannplatz", "railway=station", "transit"),
    row(osm("node", 5), "Denkmal", "historic=memorial", "sights"),
    row(osm("node", 6), "Bäckerei Hermann", "shop=bakery", "food_drink"),
    row(osm("relation", 300), "Neuer See", "natural=water", "nature"),
    row(osm("way", 100), "Körnerpark", "leisure=park", "nature"),
  ]);

  const names = await pool.query("SELECT origin, kind, name FROM ref.place_names ORDER BY origin, kind");
  assert.deepEqual(names.rows, [
    { origin: osm("node", 1), kind: "en", name: "The Lime Tree" },
    { origin: osm("way", 100), kind: "alt_name", name: "Koernerpark" },
  ]);

  // Outlines become one point inside them.
  const park = await pool.query(
    "SELECT ST_Y(geog::geometry) AS lat, ST_X(geog::geometry) AS lng FROM ref.places WHERE origin = $1",
    [osm("way", 100)],
  );
  assert.ok(Math.abs(park.rows[0].lat - 52.471) < 1e-6 && Math.abs(park.rows[0].lng - 13.441) < 1e-6);

  const streets = await pool.query("SELECT name FROM ref.streets");
  assert.deepEqual(streets.rows, [{ name: "Weserstraße" }]);
});

// The load leaves out parking, cash machines, homes, … from Foursquare and Overture
// (NON_VENUES); the OpenStreetMap style must not import their OpenStreetMap versions
// either, so the three sources agree.
test("OpenStreetMap's versions of the non-venues are not imported", { skip }, async () => {
  const tags = NON_VENUES.flatMap((n) => n.osm);
  assert.ok(tags.length > 20, "NON_VENUES names OpenStreetMap tags");
  const node = (id: number, tag: string, name: string) => {
    const [k, v] = tag.split("=");
    return `  <node id="${id}" version="1" lat="52.4869" lon="13.4246">
    <tag k="${k}" v="${v}"/>
    <tag k="name" v="${name}"/>
  </node>`;
  };
  const dir = await mkdtemp(join(tmpdir(), "eurosky-places-osm-"));
  try {
    const file = join(dir, "non-venues.osm");
    await writeFile(
      file,
      `<?xml version="1.0" encoding="UTF-8"?>
<osm version="0.6" generator="test">
${node(1, "amenity=cafe", "Café")}
${tags.map((tag, i) => node(i + 2, tag, tag)).join("\n")}
</osm>
`,
    );
    await prepareStaging(pool);
    await importOsm({ databaseUrl: TEST_DATABASE_URL, file });
    const { rows } = await pool.query("SELECT osm_id::int, category FROM ref_next.stage_osm_places ORDER BY osm_id");
    assert.deepEqual(rows, [{ osm_id: 1, category: "amenity=cafe" }]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("the osmium filter keeps exactly what the style keeps", { skip }, async () => {
  const snapshot = async () => ({
    places: (
      await pool.query(
        `SELECT osm_type, osm_id, name, category, wikidata, opening_hours, names, ST_AsText(geom) AS geom
         FROM ref_next.stage_osm_places ORDER BY osm_type, osm_id`,
      )
    ).rows,
    streets: (await pool.query("SELECT osm_id, name, ST_AsText(geom) AS geom FROM ref_next.stage_osm_streets ORDER BY osm_id")).rows,
  });
  await prepareStaging(pool);
  await importOsm({ databaseUrl: TEST_DATABASE_URL, file: FIXTURE, filter: false });
  const unfiltered = await snapshot();
  await prepareStaging(pool);
  await importOsm({ databaseUrl: TEST_DATABASE_URL, file: FIXTURE });
  assert.deepEqual(await snapshot(), unfiltered);
  assert.ok(unfiltered.places.some((p) => p.osm_type === "R"), "including a multipolygon built from its member ways");
});

// The filter is lossless only because of two things the style does: it considers no
// key outside OSM_FILTER_KEYS, and it keeps nothing without a name.
test("the osmium filter covers every key the style reads, and the style needs names", () => {
  const style = readFileSync(OSM_STYLE, "utf8");
  const keys = [...style.matchAll(/\{ key = '([a-z_]+)'/g)].map((m) => m[1]!);
  assert.ok(keys.length > 10, "found the style's KEYS");
  assert.deepEqual([...keys, "highway"].sort(), [...OSM_FILTER_KEYS].sort());
  assert.match(style, /if not tags\.name or geom == nil/, "places need a name");
  assert.match(style, /if tags\.name and STREET_TYPES\[tags\.highway\]/, "streets need a name");
});

test("without address data the street comes from OpenStreetMap", { skip }, async () => {
  const app = buildApp({ pool });
  // ~10 m off the middle of the Weserstraße segment; no address data in this load.
  const res = await app.inject({ method: "POST", url: "/v1/suggestions", payload: { lat: 52.48859, lng: 13.43208 } });
  const { street } = res.json();
  assert.equal(street.name, "Weserstraße");
  assert.ok(Math.abs(street.lat - 52.4885) < 1e-4 && Math.abs(street.lng - 13.432) < 1e-4, "middle of the segment");
  await app.close();
});
