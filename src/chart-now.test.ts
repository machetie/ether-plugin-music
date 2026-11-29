import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import type { HostEnv, HttpFetchRequest, HttpFetchResponse, KindItem } from "./types.ts";
import { MusicCatalog, testHooks } from "./catalog.ts";
import { markArtistsSent, range as idRange } from "./test-artists.ts";
import { KVCache } from "./kv.ts";
import { DeezerClient } from "./deezer.ts";
import { MusicBrainzClient } from "./musicbrainz.ts";

const DAY = 86400_000;
const HOUR = 3600_000;
const SEEDED = JSON.stringify({ v: 1, exp: Number.MAX_SAFE_INTEGER });

// Chart track n: track id 1000+n on album 2000+n by artist 3000+n. Real Deezer chart tracks carry no release_date.
const chartTrack = (n: number) => ({
  id: 1000 + n, title: `Song ${n}`, duration: 200, rank: 500000,
  artist: { id: 3000 + n, name: `Artist ${n}` },
  album: { id: 2000 + n, title: `Album ${n}`, cover_xl: "https://cdn.test/a.jpg" },
});

function chartHost(known = true) {
  const kv = new Map<string, string>();
  kv.set("kv:unreleased_seeded:v1", SEEDED);
  // Earlier syncs sent these artists (the output gate keeps an album only with its parent).
  if (known) markArtistsSent(kv, [...idRange(1, 4000), 9, 27, 115, 4762, 12246]);
  let now = Date.UTC(2026, 10, 30, 12, 0, 0);
  const state = { chart: [] as number[], fail: false, albumFail: false, albumCalls: [] as number[] };
  const env: HostEnv = {
    now: () => now,
    log: () => {},
    kv: {
      get: (k) => kv.get(k) ?? null,
      put: (k, v) => { kv.set(k, v); },
      delete: (k) => { kv.delete(k); },
      list: (p = "") => [...kv.keys()].filter((k) => k.startsWith(p)),
    },
    settings: { get: () => ({}) },
    sources: { resolve: () => ({}) },
    http: {
      fetch: (req: HttpFetchRequest): HttpFetchResponse => {
        if (/\/chart\/0\/tracks/.test(req.url)) {
          if (state.fail) return { status: 500, body: "" };
          return { status: 200, body: JSON.stringify({ data: state.chart.map(chartTrack) }) };
        }
        const ar = /\/artist\/(\d+)$/.exec(req.url);
        if (ar) return { status: 200, body: JSON.stringify({ id: Number(ar[1]), name: `Artist ${ar[1]}`, nb_fan: 900, nb_album: 2, picture_xl: "https://cdn.test/ar.jpg" }) };
        let m = /\/album\/(\d+)\/tracks/.exec(req.url);
        if (m) return { status: 404, body: "" };
        m = /\/album\/(\d+)$/.exec(req.url);
        if (m) {
          const id = Number(m[1]);
          now += 300;
          if (state.albumFail) return { status: 500, body: "" };
          state.albumCalls.push(id);
          const n = id - 2000;
          return { status: 200, body: JSON.stringify({
            id, title: `Album ${n}`, nb_tracks: 1, duration: 200, fans: 100, release_date: "2020-01-01", record_type: "album",
            artist: { id: 3000 + n, name: `Artist ${n}` }, genres: { data: [] },
            tracks: { data: [{ id: 1000 + n, title: `Song ${n}`, duration: 200, track_position: 1, disk_number: 1, artist: { id: 3000 + n, name: `Artist ${n}` } }] },
          }) };
        }
        return { status: 404, body: "" };
      },
    },
  } as unknown as HostEnv;
  const make = () => {
    testHooks.playlistStubs = false;
    const cache = new KVCache(env);
    const catalog = new MusicCatalog(env, cache, new DeezerClient(env, cache), new MusicBrainzClient(env, cache), { enrichMusicBrainz: false, qualityPreference: "flac_preferred" } as any);
    (catalog as any).getCuratedSeed = () => ({ builtAt: 0, bucket: "x", artists: [] });
    return { catalog, cache };
  };
  const bucket = () => `v6-${Math.floor(now / (6 * HOUR))}`;
  let seq = 0;
  // One /changes call from the previous bucket (a new-bucket refresh), or from the current one when `same`.
  const call = (cat: MusicCatalog, same = false) => cat.changes(same ? `${bucket()}.${++seq}` : `v6-1.${++seq}`);
  const rec = () => JSON.parse(kv.get("kv:chart_now:v1")!).v;
  return { kv, state, make, call, rec, bucket, advance: (ms: number) => { now += ms; } };
}

const fullCopy = (n: number, curation: string[] = []) => ({
  id: `al-${2000 + n}`, deezerAlbumId: 2000 + n, artistId: `ar-${3000 + n}`, deezerArtistId: 3000 + n, artistName: `Artist ${n}`, title: `Album ${n}`,
  releaseDate: "2020-01-01", year: 2020, releaseType: "album", genres: ["Pop"], label: "", fans: 100, durationSec: 200, trackCount: 1, discCount: 1,
  coverXL: "", coverBig: "", curation,
  tracks: [{ id: `tr-${1000 + n}`, deezerTrackId: 1000 + n, title: "t", disc: 1, trackNumber: 1, durationSec: 200, explicit: false, artistName: `Artist ${n}` }],
});
const range = (a: number, b: number) => Array.from({ length: b - a + 1 }, (_, i) => a + i);
const byId = (items: KindItem[], id: string) => items.filter((i) => i.id === id);
const cur = (it: KindItem): string[] => ((it.fields as any)?.curation as string[]) || [];

test("b) membership only: the chart's tracks and albums get Charting and nothing else changes, rating included", () => {
  const h = chartHost();
  h.state.chart = range(1, 20);
  const { catalog, cache } = h.make();
  // Album 1 is stored in full with a rating of its own.
  const copy = fullCopy(1, ["Classic"]);
  cache.set("album_v2:al-2001", copy, 7 * DAY);
  const plain = h.make().catalog.buildAlbumItem({ ...copy, curation: ["Classic"] });
  const page = h.call(catalog);
  const a1 = byId(page.upserts, "al-2001")[0];
  assert.deepEqual(cur(a1).sort(), ["Charting", "Classic"]);
  assert.equal(a1.rating, plain.rating);
  assert.equal((a1.fields as any).chartScore, undefined);
  assert.deepEqual((a1.fields as any).genres, ["Pop"]);
  const t1 = byId(page.upserts, "tr-1001")[0];
  assert.ok(cur(t1).includes("Charting"));
  assert.equal((t1.fields as any).chartScore, undefined);
  // Every chart album that went out is a full record, never a stub.
  for (const a of page.upserts.filter((u) => u.level === "album" && /^al-20\d\d$/.test(u.id))) assert.ok(a.leafCount !== undefined, a.id);
});

test("a) stale Charting albums: one refresh with a stubbed chart removes their tag and score and adds the current ones", () => {
  const h = chartHost();
  h.state.chart = range(1, 20);
  const { catalog, cache } = h.make();
  h.call(catalog);
  // Next bucket: the chart moved on (1-4 are out, 21-24 are in).
  h.advance(6 * HOUR);
  h.state.chart = range(5, 24);
  // A stored full copy for one dropped album; the others are loaded (at most 5 per call).
  cache.set("album_v2:al-2001", {
    id: "al-2001", deezerAlbumId: 2001, artistId: "ar-3001", deezerArtistId: 3001, artistName: "Artist 1", title: "Album 1",
    releaseDate: "2020-01-01", year: 2020, releaseType: "album", genres: ["Pop"], label: "", fans: 100, durationSec: 200, trackCount: 1, discCount: 1,
    coverXL: "", coverBig: "", curation: ["Charting"],
    tracks: [{ id: "tr-1001", deezerTrackId: 1001, title: "t", disc: 1, trackNumber: 1, durationSec: 200, explicit: false, artistName: "Artist 1" }],
  }, 7 * DAY);
  // Albums without a stored copy are loaded and sent by the general retry queue, 12 per call here: a few calls.
  const page = h.call(h.make().catalog);
  const seen = [...page.upserts];
  for (let i = 0; i < 16; i++) { h.advance(6 * HOUR); seen.push(...h.call(h.make().catalog).upserts); }
  // New entries are added.
  for (const n of [21, 22, 23, 24]) {
    assert.ok(cur(byId(seen, `al-${2000 + n}`)[0]).includes("Charting"), `album ${n}`);
    assert.ok(cur(byId(seen, `tr-${1000 + n}`)[0]).includes("Charting"), `track ${n}`);
  }
  // Dropped ones are re-sent without the tag and the score, never deleted.
  for (const n of [1, 2, 3, 4]) {
    const a = byId(seen, `al-${2000 + n}`);
    assert.ok(a.length >= 1, `album ${n} re-sent`);
    for (const it of a) {
      assert.ok(!cur(it).includes("Charting"), `album ${n} tag`);
    }
    const t = byId(seen, `tr-${1000 + n}`);
    assert.ok(t.length >= 1, `track ${n} re-sent`);
    for (const it of t) assert.ok(!cur(it).includes("Charting"));
    assert.equal(h.rec().albums[`al-${2000 + n}`], undefined);
  }
  assert.deepEqual(page.deletes, []);
  // Sent twice, then forgotten: the next bucket's call no longer touches them.
  h.advance(6 * HOUR);
  const later = h.call(h.make().catalog);
  assert.equal(byId(later.upserts, "al-2001").length, 0);
  // The chart albums are all done (the stale-ids clear of earlier builds may still be working through its loads).
  assert.deepEqual(h.rec().clear.filter((c: any) => /^al-20\d\d$/.test(c.id) || /^tr-10\d\d$/.test(c.id)), []);
});

test("c) a failed chart read changes nothing", () => {
  const h = chartHost();
  h.state.chart = range(1, 20);
  const { catalog } = h.make();
  h.call(catalog);
  const before = JSON.stringify({ ...h.rec(), failed: undefined });
  h.advance(6 * HOUR);
  h.state.fail = true;
  h.state.chart = range(30, 50);
  // Deezer's own stored copy of the chart is gone too (otherwise the last copy would serve, and the set would stay as it was).
  for (const k of [...h.kv.keys()]) if (k.startsWith("dz:chart:")) h.kv.delete(k);
  const page = h.call(h.make().catalog);
  // Nothing new is tagged: the albums the retry queue still sends carry the old record's tags only.
  assert.equal(page.upserts.filter((u) => cur(u).includes("Charting") && Number(u.id.slice(3)) >= 2030).length, 0);
  assert.deepEqual(page.deletes, []);
  assert.equal(JSON.stringify({ ...h.rec(), failed: undefined }), before);
  // A short answer is no chart either.
  h.state.fail = false;
  h.state.chart = range(1, 3);
  h.advance(6 * HOUR);
  h.call(h.make().catalog);
  assert.equal(JSON.stringify({ ...h.rec(), failed: undefined }), before);
});

test("d) an album that drops off the chart keeps its New Release tag", () => {
  const h = chartHost();
  h.state.chart = range(1, 20);
  const { catalog, cache } = h.make();
  // Album 1 came out last month: it is New Release and charting.
  const copy = {
    id: "al-2001", deezerAlbumId: 2001, artistId: "ar-3001", deezerArtistId: 3001, artistName: "Artist 1", title: "Album 1",
    releaseDate: "2026-10-30", year: 2026, releaseType: "album", genres: ["Pop"], label: "", fans: 100, durationSec: 200, trackCount: 1, discCount: 1,
    coverXL: "", coverBig: "", curation: ["Charting", "New Release"],
    tracks: [{ id: "tr-1001", deezerTrackId: 1001, title: "t", disc: 1, trackNumber: 1, durationSec: 200, explicit: false, artistName: "Artist 1" }],
  };
  cache.set("album_v2:al-2001", copy, 7 * DAY);
  const first = h.call(catalog);
  assert.deepEqual(cur(byId(first.upserts, "al-2001")[0]).sort(), ["Charting", "New Release"]);
  h.advance(6 * HOUR);
  h.state.chart = range(5, 24);
  const { catalog: next, cache: cache2 } = h.make();
  cache2.set("album_v2:al-2001", copy, 7 * DAY);
  const page = h.call(next);
  const a = byId(page.upserts, "al-2001");
  assert.ok(a.length >= 1);
  assert.deepEqual(cur(a[0]), ["New Release"]);
  assert.equal(a[0].parentId, "ar-3001");
});

test("e) the stale seed tags: a stored copy with Charting that is not on the chart is re-sent without it by the sweep; a re-walk does not bring it back", () => {
  const h = chartHost();
  h.state.chart = range(1, 20);
  const { catalog, cache } = h.make();
  cache.set("album_v2:al-555", {
    id: "al-555", deezerAlbumId: 555, artistId: "ar-9", deezerArtistId: 9, artistName: "Old", title: "Back In Black",
    releaseDate: "1980-07-25", year: 1980, releaseType: "album", genres: ["Rock"], label: "", fans: 9_000_000, durationSec: 200, trackCount: 1, discCount: 1,
    coverXL: "", coverBig: "", curation: ["Charting", "Classic"],
    tracks: [{ id: "tr-5551", deezerTrackId: 5551, title: "t", disc: 1, trackNumber: 1, durationSec: 200, explicit: false, artistName: "Old" }],
  }, 7 * DAY);
  cache.set("exp:alb_parent:v1", { "555": 9 }, 7 * DAY);
  const page = h.call(catalog);
  const a = byId(page.upserts, "al-555");
  assert.equal(a.length, 1);
  assert.deepEqual(cur(a[0]), ["Classic"]);
  assert.equal(a[0].parentId, "ar-9");
  assert.equal((a[0].fields as any).chartScore, undefined);
  // The stored copy no longer carries the tag, so no later pass finds it.
  assert.deepEqual(cache.get<any>("album_v2:al-555").curation, ["Classic"]);
  // Any other emit path (browse, expand, search, a re-walk) rebuilds the album without it, whatever the copy says.
  const fresh = h.make().catalog;
  const item = fresh.buildAlbumItem({ ...cache.get<any>("album_v2:al-555"), curation: ["Charting", "Classic"] });
  assert.deepEqual(cur(item), ["Classic"]);
  // The seed no longer names albums "Charting": a seed artist's chart albums get no tag.
  const chosen = (fresh as any).selectArtistAlbums(900, { deezerId: 900, name: "S", chartAlbumIds: [2001], newReleaseAlbumIds: [], genres: [], curation: [], classic: false, fans: 1, nbAlbum: 1, era: "2020s", chartBonus: 0.1, pictureXL: "", pictureBig: "", latestReleaseSec: 0, latestYear: 0 }, 3) as Array<{ albumId: number; extraCuration: string[] }>;
  for (const c of chosen) assert.ok(!c.extraCuration.includes("Charting"));
});

test("g) a full reshuffle converges: every entering album and track tagged, every leaving one cleared, within 18 calls (the retry queue loads about 12 albums per call), and no stub is ever sent", () => {
  const h = chartHost();
  h.kv.set("kv:charting_cleaned:v1", JSON.stringify({ v: true, exp: Number.MAX_SAFE_INTEGER })); // the one-time clear has its own test
  h.state.chart = range(1, 100);
  let cat = h.make().catalog;
  const tagged = new Map<string, boolean>(); // the host's view of each id's Charting tag
  const sendAll = (items: KindItem[]) => {
    for (const u of items) {
      if (u.level === "album" || u.level === "track") tagged.set(u.id, cur(u).includes("Charting"));
      if (u.level === "album" && /^al-2\d\d\d$/.test(u.id)) assert.ok(u.leafCount !== undefined, `${u.id} is a full record`);
    }
  };
  let calls = 0;
  const run = (n: number) => {
    for (let i = 0; i < n; i++) {
      h.advance(6 * HOUR);
      cat = h.make().catalog;
      calls++;
      const page = h.call(cat);
      assert.deepEqual(page.deletes, []);
      sendAll(page.upserts);
    }
  };
  run(18);
  for (let n = 1; n <= 100; n++) {
    assert.equal(tagged.get(`al-${2000 + n}`), true, `album ${n}`);
    assert.equal(tagged.get(`tr-${1000 + n}`), true, `track ${n}`);
  }
  // The whole chart changes: 101-200 in, 1-100 out. N = 18 calls with no stored copy at all (the retry queue loads about 12 albums and sends each twice).
  for (const k of [...h.kv.keys()]) if (k.startsWith("album_v2:")) h.kv.delete(k);
  h.state.chart = range(101, 200);
  run(18);
  for (let n = 101; n <= 200; n++) assert.equal(tagged.get(`al-${2000 + n}`), true, `entering album ${n}`);
  for (let n = 101; n <= 200; n++) assert.equal(tagged.get(`tr-${1000 + n}`), true, `entering track ${n}`);
  for (let n = 1; n <= 100; n++) {
    assert.equal(tagged.get(`al-${2000 + n}`), false, `leaving album ${n}`);
    assert.equal(tagged.get(`tr-${1000 + n}`), false, `leaving track ${n}`);
  }
});

test("g2) with every album load failing nothing is sent for entries without a stored copy, and nothing is stubbed", () => {
  const h = chartHost();
  h.state.chart = range(1, 20);
  h.state.albumFail = true;
  const page = h.call(h.make().catalog);
  assert.equal(page.upserts.filter((u) => u.level === "album" || u.level === "track").length, 0);
  // Chart-now itself loads nothing: the entries wait in the general retry queue.
  const q = JSON.parse(h.kv.get("kv:album_queue:v1")!).v.q as Array<{ id: number }>;
  assert.ok(q.some((e) => e.id === 2001));
});

test("R2-1) the stale Charting albums of earlier builds are cleared once: from the stored copy, else after a load, under their parent, never as stubs", () => {
  const h = chartHost();
  h.state.chart = range(1, 20);
  const { catalog, cache } = h.make();
  cache.set("album_v2:al-9410086", { ...fullCopy(1, ["Charting", "Classic"]), id: "al-9410086", deezerAlbumId: 9410086, title: "Highway to Hell", artistId: "ar-115", deezerArtistId: 115 }, 7 * DAY);
  const first = h.call(catalog);
  const seen = [...first.upserts];
  for (let i = 0; i < 16; i++) { h.advance(6 * HOUR); seen.push(...h.call(h.make().catalog).upserts); }
  const hw = byId(seen, "al-9410086");
  assert.ok(hw.length >= 1);
  for (const it of hw) { assert.deepEqual(cur(it), ["Classic"]); assert.equal(it.parentId, "ar-115"); assert.ok(it.leafCount !== undefined); }
  // No copy at all (evicted) and the album loads: still sent in full, without the tag, under its own artist.
  const autumn = byId(seen, "al-1074853542");
  assert.ok(autumn.length >= 1, "loaded, then sent");
  for (const it of autumn) { assert.ok(!cur(it).includes("Charting")); assert.ok(it.leafCount !== undefined); }
  assert.equal(h.kv.has("kv:charting_cleaned:v1"), true);
  // Once: a later bucket queues nothing more.
  for (let i = 0; i < 6; i++) { h.advance(6 * HOUR); h.call(h.make().catalog); }
  h.advance(6 * HOUR);
  const later = h.call(h.make().catalog);
  assert.equal(byId(later.upserts, "al-9410086").length, 0);
});

test("R5-2) a cold chart (no album copy, no artist known): every album chart-now brings arrives with its artist, none is ever sent without", () => {
  const h = chartHost(false);
  h.state.chart = range(1, 40);
  const artistsSeen = new Set<string>();
  const albums = new Set<string>();
  const orphans: string[] = [];
  const stubs: string[] = [];
  for (let i = 0; i < 24; i++) {
    h.advance(6 * HOUR);
    const page = h.call(h.make().catalog);
    for (const u of page.upserts) if (u.level === "artist") {
      artistsSeen.add(u.id);
      if (!(u.art && u.art.length > 0)) stubs.push(u.id);
    }
    for (const u of page.upserts) if (u.level === "album" && /^al-20\d\d$/.test(u.id)) {
      albums.add(u.id);
      if (!artistsSeen.has(u.parentId || "")) orphans.push(u.id);
      if (u.leafCount === undefined) stubs.push(u.id);
    }
  }
  assert.deepEqual(orphans, []);
  assert.deepEqual(stubs, []);
  assert.equal(albums.size, 40, "every chart album arrived, with its artist");
  const q = JSON.parse(h.kv.get("kv:album_queue:v1") || '{"v":{"q":[]}}').v.q;
  assert.equal(q.length, 0);
});

test("the manifest points Popular albums right now and Top songs at Charting; no plugin field is sorted on", () => {
  const manifest = JSON.parse(fs.readFileSync(new URL("../manifest.json", import.meta.url), "utf8"));
  const kind = manifest.ether.contributes.mediaKinds[0];
  const shelf = (k: string) => kind.library.shelves.find((s: any) => s.key === k);
  assert.equal(shelf("popular-charts").label, "Popular albums right now");
  assert.equal(shelf("popular-charts").level, "album");
  assert.equal(shelf("popular-charts").value, "Charting");
  assert.equal(shelf("popular-charts").sort, "rating");
  assert.equal(shelf("top-songs").level, "track");
  assert.equal(shelf("top-songs").facet, "curation");
  assert.equal(shelf("top-songs").value, "Charting");
  assert.equal(shelf("top-songs").sort, "rating");
  assert.ok(!kind.fields.some((x: any) => x.key === "chartScore"));
  // Tracks carry `curation` (a declared, indexed field shared by every level).
  assert.ok(kind.fields.find((x: any) => x.key === "curation")?.indexed);
});
