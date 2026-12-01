import test from "node:test";
import { readFileSync as __rfs } from "node:fs";
import assert from "node:assert/strict";
import type { HostEnv, HttpFetchRequest, HttpFetchResponse, KindItem } from "./types.ts";
import { MusicCatalog, PLAYLIST_GENRES } from "./catalog.ts";
import { KVCache, readSettings } from "./kv.ts";
import { DeezerClient } from "./deezer.ts";
import { MusicBrainzClient } from "./musicbrainz.ts";

const METAL = 464;
const ROCK = 152;

// A host with Deezer's genre chart-playlist lists (mutable), the worldwide editorial list and 3 tracks per playlist.
// It counts every Deezer read by kind, so cadence can be checked.
export function genreHost() {
  const kvMap = new Map<string, string>();
  kvMap.set("kv:unreleased_seeded:v1", JSON.stringify({ v: 1, exp: Number.MAX_SAFE_INTEGER }));
  let now = Date.UTC(2026, 10, 22, 12, 0, 0);
  const lists: Record<number, number[] | "fail"> = {};
  const reads = { playlist: 0, genreList: 0, editorial: 0, album: 0, artist: 0, other: 0 };
  const state = { tracksPer: 3, editorial: [] as number[], editorialFail: false };
  const env = {
    now: () => now,
    log: () => {},
    kv: {
      get: (k: string) => kvMap.get(k) ?? null,
      put: (k: string, v: string) => { kvMap.set(k, v); },
      delete: (k: string) => { kvMap.delete(k); },
      list: (prefix = "") => Array.from(kvMap.keys()).filter((k: string) => k.startsWith(prefix)),
    },
    http: {
      fetch: (req: HttpFetchRequest): HttpFetchResponse => {
        let m = /\/playlist\/(\d+)$/.exec(req.url);
        if (m) {
          now += 100;
          reads.playlist++;
          const id = Number(m[1]);
          const data = Array.from({ length: state.tracksPer }, (_, i) => {
            const n = id * 10 + i;
            return { id: n, title: `Song ${n}`, duration: 200, artist: { id: n + 7, name: `Artist ${n}` }, album: { id: n + 3, title: `Album ${n}`, cover_xl: "https://cdn.test/a.jpg" } };
          });
          return { status: 200, body: JSON.stringify({ id, title: `List ${id}`, description: "d", nb_tracks: state.tracksPer, fans: 1000 + id, picture_xl: "https://cdn.test/p.jpg", tracks: { data } }) };
        }
        m = /\/chart\/(\d+)\/playlists/.exec(req.url);
        if (m) {
          const g = Number(m[1]);
          if (g === 0) {
            reads.editorial++;
            if (state.editorialFail) return { status: 500, body: "" };
            return { status: 200, body: JSON.stringify({ data: state.editorial.map((id) => ({ id, title: `List ${id}` })) }) };
          }
          reads.genreList++;
          const l = lists[g];
          if (l === "fail") return { status: 500, body: "" };
          if (!l) return { status: 200, body: JSON.stringify({ data: [] }) };
          return { status: 200, body: JSON.stringify({ data: l.map((id) => ({ id, title: `List ${id}` })) }) };
        }
        if (/\/album\/\d+/.test(req.url)) reads.album++;
        else if (/\/artist\/\d+/.test(req.url)) reads.artist++;
        else reads.other++;
        return { status: 404, body: "" };
      },
    },
    settings: { get: () => ({}) },
    sources: { resolve: () => ({ candidates: [] }) },
  } as unknown as HostEnv;
  const make = () => {
    const cache = new KVCache(env);
    const catalog = new MusicCatalog(env, cache, new DeezerClient(env, cache, true), new MusicBrainzClient(env, cache), { ...readSettings(env, {}), chartCountries: "none" });
    // The curated seed makes its own Deezer calls; these tests are about the playlist rows.
    (catalog as any).getCuratedSeed = () => ({ builtAt: 0, bucket: "x", artists: [] });
    return catalog;
  };
  const bucket = () => `v6-${Math.floor(now / (6 * 3600_000))}`;
  let seq = "";
  // One /changes call as the host makes it (the cursor of the last stored response comes back).
  const call = (cat = make()) => {
    const res = cat.changes(`${bucket()}${seq}`);
    seq = res.nextCursor.slice(res.nextCursor.indexOf("."));
    return res;
  };
  // Runs /changes until three calls in a row bring no playlist (a pass is over); returns everything it sent.
  const pass = (cat = make()) => {
    const upserts: KindItem[] = [];
    const deletes: string[] = [];
    let empty = 0;
    for (let i = 0; i < 40 && empty < 3; i++) {
      const res = call(cat);
      const pls = res.upserts.filter((u) => u.level === "playlist");
      upserts.push(...res.upserts);
      deletes.push(...res.deletes);
      empty = pls.length === 0 ? empty + 1 : 0;
    }
    return { upserts, deletes };
  };
  return { env, kvMap, lists, state, reads, make, call, pass, advance: (ms: number) => { now += ms; } };
}

const plOf = (items: KindItem[], id: string) => items.filter((i) => i.id === id && i.level === "playlist") as Array<KindItem & { members: string[]; index?: number }>;

test("genre lists: every genre has an id, labels are unique", () => {
  assert.equal(PLAYLIST_GENRES.length, 17);
  assert.equal(new Set(PLAYLIST_GENRES.map((g) => g.label)).size, 17);
  assert.equal(new Set(PLAYLIST_GENRES.map((g) => g.id)).size, 17);
});

test("a) genre lists produce playlist items with every member id, the genre tag, the genre and Deezer's order; no member item (I3)", () => {
  const h = genreHost();
  h.lists[METAL] = [5001, 5002];
  h.lists[ROCK] = [5003];
  const { upserts } = h.pass();
  const a = plOf(upserts, "pl-5001");
  assert.ok(a.length >= 1);
  assert.deepEqual((a[0] as any).fields.curation, ["Genre Playlist"]);
  assert.deepEqual((a[0] as any).fields.genres, ["Metal"]);
  assert.deepEqual(a[0].members, ["tr-50010", "tr-50011", "tr-50012"]);
  assert.equal(a[0].index, 1);
  assert.equal(plOf(upserts, "pl-5002")[0].index, 2);
  assert.deepEqual((plOf(upserts, "pl-5003")[0] as any).fields.genres, ["Rock"]);
  assert.deepEqual(upserts.filter((u) => u.level !== "playlist"), [], "the members travel as ids only");
});

test("a2) Metal's list is read first and its playlists are handed over first", () => {
  const h = genreHost();
  PLAYLIST_GENRES.forEach((g, i) => { h.lists[g.id] = [7000 + i * 10 + 1]; });
  const first = h.call();
  const pls = first.upserts.filter((u) => u.level === "playlist").map((u) => u.id);
  assert.equal(pls[0], `pl-${7000 + PLAYLIST_GENRES.findIndex((g) => g.label === "Metal") * 10 + 1}`);
});

test("b) a failed read on a later call deletes nothing and keeps the tags", () => {
  const h = genreHost();
  h.lists[METAL] = [5001, 5002];
  h.pass();
  h.advance(13 * 3600_000);
  h.lists[METAL] = "fail";
  for (const k of Array.from(h.kvMap.keys())) if (k.startsWith("dz:chart:")) h.kvMap.delete(k);
  const second = h.pass();
  assert.deepEqual(second.deletes, []);
  const a = plOf(second.upserts, "pl-5001");
  assert.equal(a.length >= 1, true, "still offered");
  assert.deepEqual((a[0] as any).fields.curation, ["Genre Playlist"]);
  assert.deepEqual(JSON.parse(h.kvMap.get("kv:genre_lists:v1")!).v["Metal"], [5001, 5002]);
});

test("b2) a genre never read leaves the tagged playlists alone", () => {
  const h = genreHost();
  h.lists[METAL] = [5001];
  h.pass();
  h.advance(13 * 3600_000);
  h.lists[METAL] = "fail";
  for (const k of Array.from(h.kvMap.keys())) if (k.startsWith("dz:chart:") || k === "kv:genre_lists:v1") h.kvMap.delete(k);
  const second = h.pass();
  assert.deepEqual(second.deletes, []);
  assert.equal(plOf(second.upserts, "pl-5001").filter((p) => !(p as any).fields.curation.includes("Genre Playlist")).length, 0);
});

test("c) a playlist in the worldwide picks and a genre list is emitted once per response with both tags", () => {
  const h = genreHost();
  h.state.editorial = [777];
  h.lists[METAL] = [777, 5002];
  const res = h.call();
  assert.equal(plOf(res.upserts, "pl-777").length, 1);
  const p = plOf(res.upserts, "pl-777")[0] as any;
  assert.deepEqual(p.fields.curation, ["Editorial Playlist", "Genre Playlist"]);
  assert.deepEqual(p.fields.genres, ["Metal"]);
  assert.deepEqual((plOf(res.upserts, "pl-5002")[0] as any).fields.curation, ["Genre Playlist"]);
});

test("d) a playlist that drops out of every list loses only its Genre Playlist tag, is never deleted", () => {
  const h = genreHost();
  h.lists[METAL] = [5001, 5002];
  const first = h.pass();
  assert.ok(plOf(first.upserts, "pl-5001").length >= 1);
  h.lists[METAL] = [5002];
  const sends: string[] = [];
  let deletes: string[] = [];
  for (let i = 0; i < 4; i++) {
    h.advance(13 * 3600_000);
    const r = h.pass();
    deletes = deletes.concat(r.deletes);
    for (const p of plOf(r.upserts, "pl-5001")) {
      sends.push(JSON.stringify((p as any).fields.curation));
      assert.equal(p.members.length, 3, "still lists every member");
    }
  }
  assert.deepEqual(deletes, []);
  assert.ok(sends.length >= 1 && sends.length <= 6);
  assert.equal(sends[sends.length - 1], "[]");
  assert.equal(JSON.parse(h.kvMap.get("kv:genre_offered:v1")!).v["5001"], undefined);
});

test("f) at most 6 genre fetches per call, every genre reached, a changed list picked up", () => {
  const h = genreHost();
  PLAYLIST_GENRES.forEach((g, i) => { h.lists[g.id] = [7000 + i * 10 + 1, 7000 + i * 10 + 2]; });
  const stored = () => JSON.parse(h.kvMap.get("kv:genre_lists:v1") || '{"v":{}}').v as Record<string, number[]>;
  const before = h.reads.genreList;
  h.call();
  assert.ok(h.reads.genreList - before <= 6);
  // Calls at the shortest refresh (15 minutes), so the rate gate has room again.
  for (let i = 0; i < 3; i++) { h.advance(15 * 60_000); h.call(); }
  assert.equal(Object.keys(stored()).length, 17);
  h.lists[METAL] = [7999, 7071];
  for (let i = 0; i < 3; i++) { h.advance(7 * 3600_000); h.call(); }
  assert.deepEqual(stored()["Metal"], [7999, 7071]);
});

test("15m refresh: in a 6 h bucket each list and playlist is read once, each playlist sent once, nothing re-sent after the pass", () => {
  const h = genreHost();
  h.state.editorial = [777];
  PLAYLIST_GENRES.forEach((g, i) => { h.lists[g.id] = [7000 + i * 10 + 1, 7000 + i * 10 + 2]; });
  // Start at the beginning of a bucket: 24 calls 15 minutes apart stay inside it.
  const toBucketStart = () => h.advance(6 * 3600_000 - ((h.env.now() as number) % (6 * 3600_000)));
  const runBucket = () => {
    toBucketStart();
    const r0 = { ...h.reads };
    const sent: number[] = [];
    for (let i = 0; i < 24; i++) {
      const res = h.call();
      sent.push(res.upserts.filter((u) => u.level === "playlist").length);
      assert.deepEqual(res.upserts.filter((u) => u.level !== "playlist"), []);
      h.advance(15 * 60_000 - 1_000);
    }
    return { sent, playlist: h.reads.playlist - r0.playlist, genreList: h.reads.genreList - r0.genreList, editorial: h.reads.editorial - r0.editorial };
  };
  // The first bucket after install reads the 17 lists over the first calls (6 per call); once known, the pass closes.
  const first = runBucket();
  assert.equal(first.genreList, 17);
  assert.equal(first.playlist, 1 + 34, "a playlist is read once (its stored copy serves a pass restarted for new genres)");
  assert.ok(first.sent.slice(4).every((n) => n === 0), `${first.sent}`);
  // A steady-state bucket: one pass, each playlist sent exactly once, then nothing.
  const steady = runBucket();
  assert.equal(steady.sent.reduce((a, b) => a + b, 0), 1 + 34, `${steady.sent}`);
  assert.ok(steady.sent.slice(2).every((n) => n === 0), `${steady.sent}`);
  assert.ok(steady.genreList <= 17 && steady.playlist === 35 && steady.editorial <= 1, JSON.stringify(steady));
});

test("e) the manifest shelves validate: count, keys, declared indexed fields, allowed sorts, Home order", () => {
  const fs = { readFileSync: __rfs };
  const manifest = JSON.parse(fs.readFileSync(new URL("../manifest.json", import.meta.url), "utf8"));
  const kind = manifest.ether.contributes.mediaKinds[0];
  const shelves: any[] = kind.library.shelves;
  assert.ok(shelves.length <= 40, `${shelves.length} shelves`);
  const keys = shelves.map((s) => s.key);
  assert.equal(new Set(keys).size, keys.length);
  const levels = new Set(kind.levels.map((l: any) => l.key));
  const indexed = new Set(kind.fields.filter((f: any) => f.indexed).map((f: any) => f.key));
  const sorts = new Set(["title", "added", "released", "year", "rating", "index", "lastViewed"]);
  for (const s of shelves) {
    assert.match(s.key, /^[a-z][a-z0-9-]{0,39}$/);
    assert.ok(s.label.length <= 60);
    if (s.level) assert.ok(levels.has(s.level), `${s.key} level`);
    if (s.sort) assert.ok(sorts.has(s.sort) && kind.browse.sorts.includes(s.sort), `${s.key} sort ${s.sort}`);
    if (s.facet) assert.ok(indexed.has(s.facet), `${s.key} facet`);
    if (s.filters && !Array.isArray(s.filters)) for (const f of Object.keys(s.filters)) assert.ok(indexed.has(f), `${s.key} filter ${f}`);
  }
  assert.deepEqual(keys.slice(0, 9), ["jump-back-in", "recently-played", "your-artists", "new-releases", "charts", "top-songs", "popular-playlists", "popular-charts", "trending-artists"]);
  assert.deepEqual(keys.slice(-2), ["classic-albums", "liked-songs"]);
  for (const k of ["pop-charts", "rock-charts", "metal-charts", "hip-hop-charts", "electronic-charts", "indie-alternative", "rnb-soul", "jazz-charts"]) assert.ok(!keys.includes(k), `${k} removed`);
  const genreRows = shelves.filter((s) => /-playlists$/.test(s.key) && s.key !== "popular-playlists");
  assert.deepEqual(genreRows.map((s) => s.filters.genres[0]), PLAYLIST_GENRES.map((g) => g.label), "one row per genre, in Home order, with the label the code tags");
  for (const s of genreRows) {
    assert.equal(s.level, "playlist");
    assert.deepEqual(s.filters.curation, ["Genre Playlist"]);
    assert.equal(s.sort, "index");
  }
  assert.equal(shelves.find((s) => s.key === "metal-playlists").label, "Metal playlists");
  const popular = shelves.find((s) => s.key === "popular-charts");
  assert.deepEqual([popular.label, popular.level, popular.facet, popular.value], ["Popular albums right now", "album", "curation", "Charting"]);
  const top = shelves.find((s) => s.key === "top-songs");
  assert.deepEqual([top.level, top.facet, top.value], ["track", "curation", "Charting"]);
  assert.equal(shelves.find((s) => s.key === "popular-playlists").value, "Editorial Playlist");
  assert.deepEqual([shelves.find((s) => s.key === "charts").value, shelves.find((s) => s.key === "charts").sort], ["Chart", "index"]);
});
