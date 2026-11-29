import test from "node:test";
import assert from "node:assert/strict";
import type { HostEnv, HttpFetchRequest, HttpFetchResponse, KindItem } from "./types.ts";
import { MusicCatalog, testHooks } from "./catalog.ts";
import { KVCache } from "./kv.ts";
import { DeezerClient } from "./deezer.ts";
import { MusicBrainzClient } from "./musicbrainz.ts";
import { UNRELEASED_SEED } from "./unreleased-seed.ts";
import { markArtistsSent, range as idRange } from "./test-artists.ts";

const DAY = 86400_000;
const NOW = Date.UTC(2026, 10, 29, 12, 0, 0);
const sec = (y: number, m: number, d: number) => Math.floor(Date.UTC(y, m - 1, d) / 1000);
const SEEDED = JSON.stringify({ v: 1, exp: Number.MAX_SAFE_INTEGER });

type Http = (req: HttpFetchRequest) => HttpFetchResponse;
const offline: Http = () => ({ status: 404, body: "" });

function harness(http: Http = offline, opts: { seeded?: boolean; playlistStubs?: boolean } = {}) {
  testHooks.playlistStubs = Boolean(opts.playlistStubs);
  const kv = new Map<string, string>();
  if (opts.seeded !== false) kv.set("kv:unreleased_seeded:v1", SEEDED);
  // The artists these tests use were sent by earlier syncs (the output gate keeps an album only with its parent).
  markArtistsSent(kv, [...idRange(1, 1000), 108420982]);
  let now = NOW;
  const failPut = new Set<string>();
  const env: HostEnv = {
    now: () => now,
    log: () => {},
    kv: {
      get: (k) => kv.get(k) ?? null,
      put: (k, v) => {
        if (failPut.has(k)) throw new Error('__ETHER_FAULT__{"code":"quota_exceeded","message":"plugins: storage quota exceeded"}');
        kv.set(k, v);
      },
      delete: (k) => { kv.delete(k); },
      list: (p = "") => [...kv.keys()].filter((k) => k.startsWith(p)),
    },
    settings: { get: () => ({}) },
    sources: { resolve: () => ({}) },
    http: { fetch: (r) => http(r) },
  };
  const cache = new KVCache(env);
  const settings: any = { enrichMusicBrainz: false, qualityPreference: "flac_preferred" };
  const catalog = new MusicCatalog(env, cache, new DeezerClient(env, cache), new MusicBrainzClient(env, cache), settings);
  const seedOf = (chartAlbumIds: number[] = [], newReleaseAlbumIds: number[] = [], deezerId = 900) => ({
    builtAt: 0, bucket: "x",
    artists: [{
      deezerId, name: "Seed Artist", pictureXL: "", pictureBig: "", fans: 1, nbAlbum: 0, genres: ["Pop"], era: "2020s",
      curation: [], chartBonus: 0.1, classic: false, hasConcert: false, chartAlbumIds, newReleaseAlbumIds, latestReleaseSec: 0, latestYear: 0,
    }],
  }) as any;
  catalog.getCuratedSeed = () => seedOf();
  const held = () => cache.get<Record<string, any>>("kv:unreleased_held:v1") || {};
  return { catalog, cache, kv, env, held, failPut, seedOf, setNow: (ms: number) => { now = ms; } };
}

const stored = (id: number, releaseDate: string, curation: string[] = [], artistId = 1, title = `T${id}`) => ({
  id: `al-${id}`, deezerAlbumId: id, artistId: `ar-${artistId}`, deezerArtistId: artistId, artistName: "A", title,
  releaseDate, year: Number(releaseDate.slice(0, 4)) || 0, releaseType: "album", genres: ["Pop"], label: "", fans: 1,
  durationSec: 200, trackCount: 1, discCount: 1, coverXL: "", coverBig: "", curation,
  tracks: [{ id: `tr-${id}1`, deezerTrackId: id * 10 + 1, title: "t", disc: 1, trackNumber: 1, durationSec: 200, explicit: false, artistName: "A" }],
}) as any;
const put = (h: ReturnType<typeof harness>, a: any) => h.cache.set(`album_v2:${a.id}`, a, 7 * DAY);

const albumItem = (id: string, released: number | undefined, parentId = "ar-1"): KindItem => ({ id, level: "album", parentId, title: id, released });
const trackItem = (id: string, parentId: string, released?: number): KindItem => ({ id, level: "track", parentId, title: id, playable: true, released });

// ---- step 1 ----
test("isUnreleased: future is, today and the past are not, an unknown date is not", () => {
  const h = harness();
  const nowSec = Math.floor(NOW / 1000);
  assert.equal(h.catalog.isUnreleased(nowSec + 1), true);
  assert.equal(h.catalog.isUnreleased(sec(2026, 12, 18)), true);
  assert.equal(h.catalog.isUnreleased(nowSec), false);
  assert.equal(h.catalog.isUnreleased(sec(2026, 11, 29)), false);
  assert.equal(h.catalog.isUnreleased(sec(2020, 1, 1)), false);
  assert.equal(h.catalog.isUnreleased(0), false);
  assert.equal(h.catalog.isUnreleased(undefined), false);
});

// ---- step 2 ----
test("hideUnreleased: future albums and their tracks go, released ones stay, playlist members are trimmed, the held map records the albums", () => {
  const h = harness();
  const future = sec(2026, 12, 18);
  const past = sec(2026, 10, 1);
  const out = h.catalog.hideUnreleased([
    albumItem("al-1", future, "ar-5"),
    trackItem("tr-11", "al-1", future),
    trackItem("tr-12", "al-1"), // no date of its own: dropped with its album
    albumItem("al-2", past),
    trackItem("tr-21", "al-2", past),
    trackItem("tr-31", "al-3", future), // loose track of an album not in the list
    { id: "pl-1", level: "playlist", title: "p", members: ["tr-11", "tr-21", "tr-31", "tr-12"], childCount: 4, leafCount: 4 } as KindItem,
  ]);
  assert.deepEqual(out.map((i) => i.id), ["al-2", "tr-21", "pl-1"]);
  assert.deepEqual(out[2].members, ["tr-21"]);
  assert.equal(out[2].childCount, 1);
  assert.deepEqual(h.held(), { "al-1": { releaseSec: future, parentId: "ar-5", title: "al-1" } });
});

test("hideUnreleased: a held album stays hidden until its day even from an item without a date, and a counted delete survives a re-record", () => {
  const h = harness();
  const future = sec(2026, 12, 18);
  h.cache.set("kv:unreleased_held:v1", { "al-9": { releaseSec: future, parentId: "ar-7", sent: 1 } }, 3650 * DAY);
  const out = h.catalog.hideUnreleased([albumItem("al-9", undefined), trackItem("tr-91", "al-9")]);
  assert.deepEqual(out, []);
  h.catalog.hideUnreleased([albumItem("al-9", future, "ar-7")]);
  assert.equal(h.held()["al-9"].sent, 1);
});

test("browse, getItem and expand: an unreleased album answers like an unknown id, a released one is served", () => {
  const body = (date: string) => JSON.stringify({
    id: 77, title: "Announced", nb_tracks: 1, duration: 200, fans: 10, release_date: date, record_type: "album",
    artist: { id: 1, name: "A" }, genres: { data: [] },
    tracks: { data: [{ id: 701, title: "T", duration: 200, track_position: 1, disk_number: 1, artist: { id: 1, name: "A" }, isrc: "X701" }] },
  });
  const h = harness(() => ({ status: 200, body: body("2026-12-18") }));
  assert.deepEqual(h.catalog.browse({ level: "track", parentId: "al-77" }).items, []);
  assert.equal(h.catalog.getItem("al-77"), null);
  assert.deepEqual(h.catalog.expand({ parentId: "al-77", level: "album" }).items, []);
  assert.ok(h.held()["al-77"], "recorded as held");
  assert.equal(h.held()["al-77"].releaseSec, sec(2026, 12, 18));
  const out = harness(() => ({ status: 200, body: body("2026-10-18") }));
  assert.equal(out.catalog.browse({ level: "track", parentId: "al-77" }).items.length, 1);
  assert.equal(out.catalog.getItem("al-77")?.id, "al-77");
  assert.deepEqual(out.catalog.expand({ parentId: "al-77", level: "album" }).items!.map((i) => i.id), ["al-77", "tr-701"]);
  assert.deepEqual(out.held(), {});
});

test("search: hits of an unreleased album (and its tracks) are left out, the others stay", () => {
  const trk = (id: number, albumId: number, date: string) => ({
    id, title: `S${id}`, duration: 100, rank: 1, artist: { id: 1, name: "A" },
    album: { id: albumId, title: `Album ${albumId}`, release_date: date, cover_xl: "" },
  });
  const h = harness((req) => {
    if (req.url.includes("/search/track")) {
      return { status: 200, body: JSON.stringify({ data: [trk(1, 10, "2026-12-18"), trk(2, 20, "2026-10-01")] }) };
    }
    return { status: 200, body: JSON.stringify({ data: [] }) };
  });
  const page = h.catalog.search("song", 40);
  const ids = page.items.map((i) => i.id);
  assert.ok(ids.includes("tr-2"), `released track kept: ${ids}`);
  assert.ok(!ids.includes("tr-1") && !ids.includes("al-10"), `unreleased dropped: ${ids}`);
  assert.equal(page.total, page.items.length);
  assert.ok(h.held()["al-10"], "held");
});

// ---- step 3 ----
test("changes: the production seed is merged once and its albums are deleted exactly twice", () => {
  const h = harness(offline, { seeded: false });
  const ids = UNRELEASED_SEED.filter((s) => s.releaseSec > Math.floor(NOW / 1000)).map((s) => s.id);
  assert.equal(ids.length, UNRELEASED_SEED.length);
  const probe = h.catalog.changes("");
  assert.deepEqual(probe.deletes, []);
  assert.deepEqual(h.held(), {});
  const sent: string[] = [];
  for (let i = 0; i < 5; i++) sent.push(...(h.catalog.changes(`v6-1.${i}`).deletes || []).filter((d) => d.startsWith("al-")));
  for (const id of ids) assert.equal(sent.filter((d) => d === id).length, 2, id);
  assert.equal(h.cache.get<number>("kv:unreleased_seeded:v1"), 1);
  // 26 albums fit one call: the per-call cap is far above.
  assert.ok(h.held()["al-1156373801"], "kept for release day");
});

test("changes: seed entries whose date has passed are not seeded", () => {
  const h = harness(offline, { seeded: false });
  h.setNow(Date.UTC(2027, 5, 1));
  h.catalog.changes("v6-1.0");
  assert.deepEqual(h.held(), {});
});

test("changes: stored future albums are found by the sweep and deleted exactly twice; released ones are untouched", () => {
  const h = harness();
  put(h, stored(301, "2026-12-18", ["New Release"], 55));  // future, no parent known
  put(h, stored(302, "2026-12-20", [], 56));
  put(h, stored(303, "2027-02-01", [], 57));
  put(h, stored(304, "2026-10-01", ["Charting"]));
  put(h, stored(305, "2025-05-01", []));
  h.cache.set("exp:alb_parent:v1", { "302": 77 }, DAY);
  const deletes: string[] = [];
  const upserts: string[] = [];
  for (let i = 0; i < 5; i++) {
    const page = h.catalog.changes(`v6-1.${i}`);
    deletes.push(...(page.deletes || []));
    upserts.push(...page.upserts!.map((u) => u.id));
    for (const d of page.deletes || []) assert.ok(!page.upserts!.some((u) => u.id === d), "never upsert and delete the same id");
  }
  for (const id of ["al-301", "al-302", "al-303"]) assert.equal(deletes.filter((d) => d === id).length, 2, id);
  assert.ok(!deletes.includes("al-304") && !deletes.includes("al-305"));
  assert.ok(!upserts.includes("al-301") && !upserts.includes("al-302") && !upserts.includes("al-303"));
  assert.equal(h.held()["al-301"].parentId, "ar-55");   // the album's own artist
  assert.equal(h.held()["al-302"].parentId, "ar-77");   // the override
  assert.deepEqual(h.cache.get<any>("album_v2:al-301").curation, ["New Release"], "stored copy untouched");
});

test("changes: at most 50 deletes per call, the rest on later calls", () => {
  const h = harness();
  const held: Record<string, any> = {};
  for (let i = 0; i < 120; i++) held[`al-${5000 + i}`] = { releaseSec: sec(2026, 12, 18) + i, parentId: "ar-1" };
  h.cache.set("kv:unreleased_held:v1", held, 3650 * DAY);
  const counts: number[] = [];
  const all: string[] = [];
  for (let i = 0; i < 8; i++) {
    const d = (h.catalog.changes(`v6-1.${i}`).deletes || []).filter((x) => x.startsWith("al-"));
    counts.push(d.length);
    all.push(...d);
  }
  assert.ok(counts.every((c) => c <= 50), counts.join(","));
  assert.equal(new Set(all).size, 120);
  assert.equal(all.length, 240);
});

test("changes: the same bucket sends deletes too", () => {
  const h = harness();
  h.cache.set("kv:unreleased_held:v1", { "al-9": { releaseSec: sec(2026, 12, 18), parentId: "ar-1" } }, 3650 * DAY);
  const bucket = `v6-${Math.floor(NOW / (6 * 3600_000))}`;
  assert.deepEqual(h.catalog.changes(`${bucket}.0`).deletes, ["al-9"]);
});

// ---- step 4 ----
const heldAt = (h: ReturnType<typeof harness>, id: string, releaseSec: number, parentId = "ar-9") =>
  h.cache.set("kv:unreleased_held:v1", { ...h.held(), [id]: { releaseSec, parentId, sent: 2 } }, 3650 * DAY);

test("release day: a held album with a stored copy comes back with its tracks under the held parent, once", () => {
  const h = harness();
  put(h, stored(401, "2026-12-04", ["Charting"], 1));
  heldAt(h, "al-401", sec(2026, 12, 4));
  assert.deepEqual(h.catalog.changes("v6-1.0").upserts!.filter((u) => /401/.test(u.id)), [], "not before its day");
  h.setNow(Date.UTC(2026, 11, 4, 12, 0, 0));
  const page = h.catalog.changes("v6-1.1");
  const got = page.upserts!.filter((u) => u.id === "al-401" || u.parentId === "al-401");
  assert.deepEqual(got.map((u) => u.id), ["al-401", "tr-4011"]);
  assert.equal(got[0].parentId, "ar-9");
  assert.ok(((got[0].fields as any).curation as string[]).includes("New Release"));
  assert.deepEqual(page.deletes!.filter((d) => d === "al-401"), []);
  assert.equal(h.held()["al-401"].relSent, 1, "kept for a second send");
  // Sent on two consecutive calls, then forgotten.
  const second = h.catalog.changes("v6-1.2");
  assert.deepEqual(second.upserts!.filter((u) => u.id === "al-401" || u.parentId === "al-401").map((u) => u.id), ["al-401", "tr-4011"]);
  assert.equal(h.held()["al-401"], undefined);
  const third = h.catalog.changes("v6-1.3");
  assert.deepEqual(third.upserts!.filter((u) => u.id === "al-401"), []);
});

test("release day: with no stored copy the album is fetched through the Deezer client", () => {
  const calls: string[] = [];
  const h = harness((req) => {
    calls.push(req.url);
    return {
      status: 200,
      body: JSON.stringify({
        id: 77, title: "Announced", nb_tracks: 1, duration: 200, fans: 10, release_date: "2026-12-04", record_type: "album",
        artist: { id: 1, name: "A" }, genres: { data: [] },
        tracks: { data: [{ id: 701, title: "T", duration: 200, track_position: 1, disk_number: 1, artist: { id: 1, name: "A" }, isrc: "X701" }] },
      }),
    };
  });
  heldAt(h, "al-77", sec(2026, 12, 4));
  h.setNow(Date.UTC(2026, 11, 4, 12, 0, 0));
  const page = h.catalog.changes("v6-1.0");
  assert.ok(calls.some((u) => u.endsWith("/album/77")), calls.join(" "));
  assert.deepEqual(page.upserts!.filter((u) => u.id === "al-77" || u.parentId === "al-77").map((u) => u.id), ["al-77", "tr-701"]);
  assert.equal(page.upserts!.find((u) => u.id === "al-77")!.parentId, "ar-9");
  assert.equal(h.held()["al-77"].relSent, 1);
});

test("release day: a failed fetch keeps the entry, and it is dropped after 14 days of failing", () => {
  const h = harness(offline);
  heldAt(h, "al-88", sec(2026, 12, 4));
  h.setNow(Date.UTC(2026, 11, 4, 12, 0, 0));
  const page = h.catalog.changes("v6-1.0");
  assert.deepEqual(page.upserts!.filter((u) => u.id === "al-88"), []);
  assert.ok(h.held()["al-88"], "kept");
  h.setNow(Date.UTC(2026, 11, 10, 12, 0, 0));
  h.catalog.changes("v6-1.1");
  assert.ok(h.held()["al-88"], "kept after 6 days");
  h.setNow(Date.UTC(2026, 11, 20, 12, 0, 0));
  h.catalog.changes("v6-1.2");
  assert.equal(h.held()["al-88"], undefined, "dropped after 14 days");
});

test("release day: at most 5 fetches per call, the rest on the next", () => {
  let fetched = 0;
  const h = harness((req) => {
    const m = /\/album\/(\d+)$/.exec(req.url);
    if (!m) return offline(req);
    fetched++;
    const id = Number(m[1]);
    return { status: 200, body: JSON.stringify({
      id, title: `A${id}`, nb_tracks: 1, duration: 200, fans: 10, release_date: "2026-12-04", record_type: "album",
      artist: { id: 1, name: "A" }, genres: { data: [] },
      tracks: { data: [{ id: id * 10, title: "T", duration: 200, track_position: 1, disk_number: 1, artist: { id: 1, name: "A" } }] },
    }) };
  });
  for (let i = 0; i < 8; i++) heldAt(h, `al-${600 + i}`, sec(2026, 12, 4));
  h.setNow(Date.UTC(2026, 11, 4, 12, 0, 0));
  const first = h.catalog.changes("v6-1.0").upserts!.filter((u) => u.level === "album" && /^al-60\d$/.test(u.id));
  assert.equal(first.length, 5);
  const second = h.catalog.changes("v6-1.1").upserts!.filter((u) => u.level === "album" && /^al-60\d$/.test(u.id));
  assert.equal(second.length, 8, "the 5 sent again plus the 3 new ones");
  assert.equal(fetched, 8);
  h.catalog.changes("v6-1.2");
  assert.deepEqual(h.held(), {});
});

test("release day: a date that moved keeps the album hidden until the new date", () => {
  const h = harness();
  put(h, stored(701, "2026-12-30", [], 1));
  heldAt(h, "al-701", sec(2026, 12, 4));
  h.setNow(Date.UTC(2026, 11, 4, 12, 0, 0));
  const page = h.catalog.changes("v6-1.0");
  assert.deepEqual(page.upserts!.filter((u) => u.id === "al-701"), []);
  assert.equal(h.held()["al-701"].releaseSec, sec(2026, 12, 30));
});

test("release day: with the call's time spent no album is fetched, and the entry is kept without a failure mark", () => {
  const calls: string[] = [];
  const h = harness((req) => { calls.push(req.url); return { status: 404, body: "" }; });
  heldAt(h, "al-99", sec(2026, 12, 4));
  h.setNow(Date.UTC(2026, 11, 4, 12, 0, 0));
  const base = h.catalog.getCuratedSeed;
  h.catalog.getCuratedSeed = (...a: any[]) => { h.setNow(Date.UTC(2026, 11, 4, 12, 0, 27)); return (base as any)(...a); };
  const page = h.catalog.changes("v6-1.0");
  assert.deepEqual(page.upserts!.filter((u) => u.id === "al-99"), []);
  assert.ok(!calls.some((u) => /\/album\/99/.test(u)), calls.join(" "));
  assert.ok(h.held()["al-99"]);
  assert.equal(h.held()["al-99"].failSince, undefined);
});

test("seed: the track-less twin al-1156373801 is deleted but only al-1150794351 comes back on release day", () => {
  const calls: string[] = [];
  const h = harness((req) => {
    calls.push(req.url);
    const m = /\/album\/(\d+)$/.exec(req.url);
    if (!m) return offline(req);
    const id = Number(m[1]);
    return { status: 200, body: JSON.stringify({
      id, title: "Family Affair Vol.6", nb_tracks: 1, duration: 200, fans: 10, release_date: "2026-12-18", record_type: "album",
      artist: { id: 108420982, name: "Various Artists" }, genres: { data: [] },
      tracks: { data: [{ id: id * 10, title: "T", duration: 200, track_position: 1, disk_number: 1, artist: { id: 1, name: "A" } }] },
    }) };
  }, { seeded: false });
  put(h, stored(1150794351, "2026-12-18", [], 108420982, "Family Affair Vol.6"));
  const sent: string[] = [];
  for (let i = 0; i < 3; i++) sent.push(...(h.catalog.changes(`v6-1.${i}`).deletes || []));
  assert.equal(sent.filter((d) => d === "al-1156373801").length, 2, "twin deleted");
  assert.equal(h.held()["al-1156373801"].readd, false);
  assert.equal(h.held()["al-1150794351"].readd, undefined);
  h.setNow(Date.UTC(2026, 11, 18, 12, 0, 0));
  const back = new Set<string>();
  for (let i = 3; i < 25; i++) for (const u of h.catalog.changes(`v6-1.${i}`).upserts!) if (u.level === "album" && /^al-115/.test(u.id)) back.add(u.id);
  assert.deepEqual([...back], ["al-1150794351"]);
  assert.equal(h.held()["al-1156373801"], undefined);
});

test("twin rule: a held album with the same parent, title key and date as a stored hydrated one is delete-only", () => {
  const h = harness();
  put(h, stored(11, "2026-12-18", [], 1, "Twin Album (Deluxe Edition)"));
  h.cache.set("kv:unreleased_held:v1", {
    "al-11": { releaseSec: sec(2026, 12, 18), parentId: "ar-1", title: "Twin Album (Deluxe Edition)" },
    "al-12": { releaseSec: sec(2026, 12, 18), parentId: "ar-1", title: "Twin Album", stub: true },
    "al-13": { releaseSec: sec(2026, 12, 18), parentId: "ar-2", title: "Twin Album" },
  }, 3650 * DAY);
  h.catalog.changes("v6-1.0");
  assert.equal(h.held()["al-12"].readd, false);
  assert.equal(h.held()["al-11"].readd, undefined);
  assert.equal(h.held()["al-13"].readd, undefined);
});

test("search, related and identify drops are deleted if need be but never brought back; a library path sighting makes them re-addable", () => {
  const future = sec(2026, 12, 18);
  const h = harness();
  h.catalog.hideUnreleased([albumItem("al-21", future)], false);
  assert.equal(h.held()["al-21"].readd, false);
  const page = h.catalog.changes("v6-1.0");
  assert.ok(page.deletes!.includes("al-21"), "still deleted");
  h.catalog.hideUnreleased([albumItem("al-22", future)]);
  assert.equal(h.held()["al-22"].readd, undefined);
  // Later seen through a library path: re-addable.
  h.catalog.hideUnreleased([albumItem("al-21", future)]);
  assert.equal(h.held()["al-21"].readd, undefined);
  // Release day: the search-only album is not added.
  h.catalog.hideUnreleased([albumItem("al-23", future)], false);
  put(h, stored(23, "2026-12-18", [], 1));
  h.setNow(Date.UTC(2026, 11, 18, 12, 0, 0));
  const ids = new Set<string>();
  for (let i = 1; i < 4; i++) for (const u of h.catalog.changes(`v6-1.${i}`).upserts!) ids.add(u.id);
  assert.ok(!ids.has("al-23"), "search-only album never added");
  assert.equal(h.held()["al-23"], undefined, "forgotten");
});

// ---- round 2 (review findings) ----
test("round 2 F1: a seed stub already held (seen before the first sync) still becomes delete-only", () => {
  const h = harness(offline, { seeded: false });
  h.catalog.hideUnreleased([{ ...albumItem("al-1156373801", 1797552000, "ar-108420982"), title: "Family Affair Vol.6" }], false);
  h.catalog.changes("v6-1.0");
  assert.equal(h.held()["al-1156373801"].readd, false);
  assert.equal(h.held()["al-1156373801"].fixed, true);
  h.catalog.hideUnreleased([{ ...albumItem("al-1156373801", 1797552000, "ar-108420982"), title: "Family Affair Vol.6" }], true);
  assert.equal(h.held()["al-1156373801"].readd, false, "a library sighting no longer upgrades it");
  const h2 = harness(offline, { seeded: false });
  h2.catalog.hideUnreleased([{ ...albumItem("al-1156373801", 1797552000, "ar-108420982"), title: "Family Affair Vol.6" }], true);
  h2.catalog.changes("v6-1.0");
  assert.equal(h2.held()["al-1156373801"].readd, false);
});

test("round 2 F2: a held entry with a stale future date is dropped, not deleted, when the stored copy says released", () => {
  const h = harness();
  put(h, stored(5, "2026-11-01", [], 1));
  h.cache.set("kv:unreleased_held:v1", { "al-5": { releaseSec: sec(2027, 3, 1), parentId: "ar-1", sent: 0 } }, 3650 * DAY);
  const page = h.catalog.changes("v6-1.0");
  assert.ok(!(page.deletes || []).includes("al-5"), "not deleted");
  assert.equal(h.held()["al-5"], undefined, "entry dropped");
  assert.equal(h.catalog.getItem("al-5")?.id, "al-5");
});

test("round 2 F2: a current item dated released lifts a stale held entry", () => {
  const h = harness();
  h.cache.set("kv:unreleased_held:v1", { "al-6": { releaseSec: sec(2027, 3, 1), parentId: "ar-1" } }, 3650 * DAY);
  const out = h.catalog.hideUnreleased([albumItem("al-6", sec(2026, 11, 1)), trackItem("tr-61", "al-6", sec(2026, 11, 1))]);
  assert.deepEqual(out.map((i) => i.id), ["al-6", "tr-61"]);
  assert.equal(h.held()["al-6"], undefined);
});

test("round 2 R1: a lifted entry whose delete was already sent is re-dated and brought back, not dropped", () => {
  const h = harness();
  put(h, stored(7, "2026-11-01", [], 1));
  h.cache.set("kv:unreleased_held:v1", { "al-7": { releaseSec: sec(2027, 3, 1), parentId: "ar-9", sent: 1 } }, 3650 * DAY);
  const first = h.catalog.changes("v6-1.0");
  assert.ok(!(first.deletes || []).includes("al-7"), "no further delete");
  const back = [first, h.catalog.changes("v6-1.1")].flatMap((p) => p.upserts!).filter((u) => u.id === "al-7");
  assert.ok(back.length >= 1, "brought back");
  assert.equal(back[0].parentId, "ar-9");
  const h2 = harness();
  h2.cache.set("kv:unreleased_held:v1", { "al-8": { releaseSec: sec(2027, 3, 1), parentId: "ar-9", sent: 1 } }, 3650 * DAY);
  h2.catalog.hideUnreleased([albumItem("al-8", sec(2026, 11, 1))]);
  assert.equal(h2.held()["al-8"].releaseSec, sec(2026, 11, 1));
});

test("round 2 F3: the seeded flag is set only when the held map was stored", () => {
  const h = harness(offline, { seeded: false });
  h.failPut.add("kv:unreleased_held:v1");
  h.catalog.changes("v6-1.0");
  assert.equal(h.kv.get("kv:unreleased_seeded:v1"), undefined, "no flag");
  h.failPut.clear();
  const h2 = harness(offline, { seeded: false });
  h2.catalog.changes("v6-1.0");
  assert.ok(h2.kv.get("kv:unreleased_seeded:v1"));
});

test("round 2 F4: dateless stubs are dated from a stored copy, the cached Deezer detail or the held map", () => {
  const h = harness();
  put(h, stored(31, "2026-12-18", [], 1));
  h.cache.set("dz:album:32", { id: 32, title: "D", release_date: "2026-12-20" }, DAY);
  put(h, stored(33, "2026-10-01", [], 1));
  h.cache.set("kv:unreleased_held:v1", { "al-34": { releaseSec: sec(2026, 12, 25), parentId: "ar-1" } }, 3650 * DAY);
  const stub = (id: number): KindItem[] => [
    { id: `al-${id}`, level: "album", parentId: "ar-1", title: `S${id}` },
    { id: `tr-${id}0`, level: "track", parentId: `al-${id}`, title: "t", playable: true },
  ];
  const out = h.catalog.hideUnreleased([...stub(31), ...stub(32), ...stub(33), ...stub(34), ...stub(35)]);
  assert.deepEqual(out.map((i) => i.id), ["al-33", "tr-330", "al-35", "tr-350"]);
  assert.equal(h.held()["al-31"].releaseSec, sec(2026, 12, 18));
  assert.equal(h.held()["al-32"].releaseSec, sec(2026, 12, 20));
  // A track alone, whose album copy is dated in the future, is hidden and its album held.
  const lone = h.catalog.hideUnreleased([{ id: "tr-310", level: "track", parentId: "al-31", title: "t" }]);
  assert.deepEqual(lone, []);
});

test("round 2 F5: a chart refresh keeps hidden tracks out of the playlist members and out of the staged record", () => {
  const trk = (id: number, album: number) => ({ id, title: `t${id}`, duration: 100, artist: { id: 1, name: "A" }, album: { id: album, title: `Al${album}` } });
  const h = harness((req) => {
    if (/\/playlist\/5$/.test(req.url)) {
      return { status: 200, body: JSON.stringify({ id: 5, title: "Chart", nb_tracks: 2, fans: 1, tracks: { data: [trk(901, 41), trk(902, 42)] } }) };
    }
    return offline(req);
  }, { playlistStubs: true });
  put(h, stored(41, "2026-12-18", [], 1));
  h.catalog.getCuratedSeed = () => h.seedOf();
  const items = (h.catalog as any).playlistItems({ id: 5, chart: { name: "Testland" } }, true) as KindItem[];
  const pl = items.find((i) => i.id === "pl-5")!;
  assert.ok(pl, "playlist emitted");
  assert.ok(!(pl.members || []).includes("tr-9010"), `members: ${pl.members}`);
  assert.ok(!items.some((i) => i.id === "al-41"));
  const staged = h.cache.get<{ members: string[] }>("dz:chartstage:5");
  assert.ok(staged && !staged.members.includes("tr-9010"), `staged: ${staged?.members}`);
});

test("round 2 F6: held-map writes are merged with what other requests recorded meanwhile", () => {
  const h = harness();
  h.cache.set("kv:unreleased_held:v1", { "al-9": { releaseSec: sec(2026, 12, 18), parentId: "ar-1" } }, 3650 * DAY);
  h.held(); // this request has read the map
  const other = new KVCache(h.env);
  const base = h.catalog.getCuratedSeed;
  h.catalog.getCuratedSeed = (...a: any[]) => {
    other.set("kv:unreleased_held:v1", { "al-9": { releaseSec: sec(2026, 12, 18), parentId: "ar-1" }, "al-999": { releaseSec: sec(2026, 12, 19), parentId: "ar-2" } }, 3650 * DAY);
    return (base as any)(...a);
  };
  h.catalog.changes("v6-1.0");
  assert.ok(h.held()["al-999"], "the other request's entry survives");
  assert.equal(h.held()["al-9"].sent, 1);
});

test("round 2 F7: two editions that both have tracks are never twins", () => {
  const h = harness();
  put(h, stored(51, "2026-12-18", [], 1, "Album"));
  put(h, stored(52, "2026-12-18", [], 1, "Album (Deluxe Edition)"));
  h.cache.set("kv:unreleased_held:v1", {
    "al-51": { releaseSec: sec(2026, 12, 18), parentId: "ar-1", title: "Album" },
    "al-52": { releaseSec: sec(2026, 12, 18), parentId: "ar-1", title: "Album (Deluxe Edition)" },
    "al-53": { releaseSec: sec(2026, 12, 18), parentId: "ar-1", title: "Album" },
  }, 3650 * DAY);
  h.catalog.changes("v6-1.0");
  assert.equal(h.held()["al-51"].readd, undefined);
  assert.equal(h.held()["al-52"].readd, undefined);
  assert.equal(h.held()["al-53"].readd, undefined, "no stored copy and not a known stub: not a twin");
});

// ---- step 5 ----
test("sweep: a released album with no override and no seed owner is emitted under its own artist when that artist is a seed artist", () => {
  const h = harness();
  put(h, stored(801, "2026-11-20", ["Charting"], 900));
  const page = h.catalog.changes("v6-1.0");
  const it = page.upserts!.find((u) => u.id === "al-801")!;
  assert.ok(it, "emitted");
  assert.equal(it.parentId, "ar-900");
  assert.ok(((it.fields as any).curation as string[]).includes("New Release"));
});

test("sweep: with an unknown artist nothing is emitted and the stored copy is unchanged", () => {
  const h = harness();
  put(h, stored(802, "2026-11-20", ["Charting"], 4242));
  const page = h.catalog.changes("v6-1.0");
  assert.deepEqual(page.upserts!.filter((u) => u.id === "al-802"), []);
  assert.deepEqual(h.cache.get<any>("album_v2:al-802").curation, ["Charting"]);
});

// ---- step 6 ----
function artistHttp(albums: any[], artistName?: string): Http {
  return (req) => {
    if (/\/artist\/900\/albums/.test(req.url)) return { status: 200, body: JSON.stringify({ data: albums, total: albums.length }) };
    if (/\/artist\/900$/.test(req.url) && artistName) return { status: 200, body: JSON.stringify({ id: 900, name: artistName }) };
    return { status: 404, body: "" };
  };
}

test("artist expansion: a summary album next to a stored hydrated album of the same title and date is not emitted", () => {
  const run = (page: any[]) => {
    const h = harness(artistHttp(page));
    put(h, stored(1150794351, "2026-11-20", [], 900, "Family Affair Vol.6"));
    h.cache.set("curated:seed:v2", h.seedOf([], [1150794351]), DAY);
    return h.catalog.expand({ parentId: "ar-900", level: "artist" }).items!.map((i) => i.id);
  };
  const twin = run([
    { id: 1156373801, title: "Family Affair Vol.6", release_date: "2026-11-20", record_type: "album" },
    { id: 1156373803, title: "Another One", release_date: "2026-11-20", record_type: "album" },
  ]);
  assert.ok(!twin.includes("al-1156373801"), `twin skipped: ${twin}`);
  assert.ok(twin.includes("al-1156373803"));
  // Same title, another date: a different release, still emitted.
  const other = run([{ id: 1156373802, title: "Family Affair Vol.6", release_date: "2026-10-01", record_type: "album" }]);
  assert.ok(other.includes("al-1156373802"), `different date kept: ${other}`);
});

test("artist expansion: no album carries a placeholder name when the artist lookup missed", () => {
  const albums = [{ id: 11, title: "Solo", release_date: "2026-11-20", record_type: "album" }];
  const h = harness(artistHttp(albums));
  h.cache.set("curated:seed:v2", { builtAt: 0, bucket: "x", artists: [] }, DAY);
  const res = h.catalog.expand({ parentId: "ar-900", level: "artist" });
  assert.deepEqual(res.items, [], "nothing emitted without a real name");
  assert.ok(!JSON.stringify(res).includes("Artist 900"));
  // A stored album of that artist names it.
  const h2 = harness(artistHttp(albums));
  h2.cache.set("curated:seed:v2", { builtAt: 0, bucket: "x", artists: [] }, DAY);
  put(h2, { ...stored(12, "2026-10-01", [], 900), artistName: "Real Name" });
  h2.cache.set("exp:alb_parent:v1", { "12": 900 }, DAY);
  const res2 = h2.catalog.expand({ parentId: "ar-900", level: "artist" });
  const solo = res2.items!.find((i) => i.id === "al-11")!;
  assert.equal((solo.fields as any).artistName, "Real Name");
  assert.ok(!JSON.stringify(res2).includes("Artist 900"));
});
