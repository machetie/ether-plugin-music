import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import type { HostEnv, HttpFetchRequest, HttpFetchResponse, KindItem } from "./types.ts";
import { MusicCatalog, PLAYLIST_GENRES, testHooks } from "./catalog.ts";
import { KVCache, readSettings } from "./kv.ts";
import { DeezerClient } from "./deezer.ts";
import { MusicBrainzClient } from "./musicbrainz.ts";

const METAL = 464;
const ROCK = 152;

// A host with Deezer's genre chart-playlist lists (mutable), the worldwide editorial list and 3 tracks per playlist.
function genreHost(opts: { stubs?: boolean } = {}) {
  const kvMap = new Map<string, string>();
  kvMap.set("kv:unreleased_seeded:v1", JSON.stringify({ v: 1, exp: Number.MAX_SAFE_INTEGER }));
  let now = Date.UTC(2026, 10, 22, 12, 0, 0);
  const lists: Record<number, number[] | "fail"> = {};
  const state = { noGenres: false, artistFail: new Set<number>(), tracksPer: 3, albumCalls: [] as number[], editorial: [] as number[], editorialFail: false, playlistFail: new Set<number>() };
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
          const id = Number(m[1]);
          if (state.playlistFail.has(id)) return { status: 500, body: "" };
          const data = Array.from({ length: state.tracksPer }, (_, i) => {
            const n = id * 10 + i;
            return { id: n, title: `Song ${n}`, duration: 200, artist: { id: n + 7, name: `Artist ${n}` }, album: { id: n + 3, title: `Album ${n}`, cover_xl: "https://cdn.test/a.jpg" } };
          });
          return { status: 200, body: JSON.stringify({ id, title: `List ${id}`, description: "d", nb_tracks: state.tracksPer, fans: 1000 + id, picture_xl: "https://cdn.test/p.jpg", tracks: { data } }) };
        }
        m = /\/album\/(\d+)$/.exec(req.url);
        if (m) {
          now += 300;
          const a = Number(m[1]);
          state.albumCalls.push(a);
          return { status: 200, body: JSON.stringify({
            id: a, title: `Album ${a}`, nb_tracks: 1, duration: 200, fans: 500, release_date: "1999-05-05", record_type: "album",
            artist: { id: a + 4, name: `Artist ${a}` }, genres: { data: state.noGenres ? [] : [{ id: 464, name: "Metal" }] },
            tracks: { data: [{ id: a - 3, title: `Song ${a - 3}`, duration: 200, track_position: 1, disk_number: 1, artist: { id: a + 4, name: `Artist ${a}` } }] },
          }) };
        }
        m = /\/artist\/(\d+)$/.exec(req.url);
        if (m) {
          if (state.artistFail.has(Number(m[1]))) return { status: 404, body: "" };
          return { status: 200, body: JSON.stringify({ id: Number(m[1]), name: `Artist ${m[1]}`, nb_fan: 1234, nb_album: 3, picture_xl: "https://cdn.test/ar.jpg", picture_big: "https://cdn.test/ar-b.jpg" }) };
        }
        m = /\/chart\/(\d+)\/playlists/.exec(req.url);
        if (m) {
          const g = Number(m[1]);
          if (g === 0) {
            if (state.editorialFail) return { status: 500, body: "" };
            return { status: 200, body: JSON.stringify({ data: state.editorial.map((id) => ({ id, title: `List ${id}` })) }) };
          }
          const l = lists[g];
          if (l === "fail") return { status: 500, body: "" };
          if (!l) return { status: 200, body: JSON.stringify({ data: [] }) };
          return { status: 200, body: JSON.stringify({ data: l.map((id) => ({ id, title: `List ${id}` })) }) };
        }
        return { status: 404, body: "" };
      },
    },
    settings: { get: () => ({}) },
    sources: { resolve: () => ({ candidates: [] }) },
  } as unknown as HostEnv;
  const make = () => {
    testHooks.playlistStubs = opts.stubs !== false;
    const cache = new KVCache(env);
    const catalog = new MusicCatalog(env, cache, new DeezerClient(env, cache, true), new MusicBrainzClient(env, cache), { ...readSettings(env, {}), chartCountries: "none" });
    // The curated seed makes its own Deezer calls; these tests are about the playlist rows.
    (catalog as any).getCuratedSeed = () => ({ builtAt: 0, bucket: "x", artists: [] });
    return catalog;
  };
  const bucket = () => `v6-${Math.floor(now / (6 * 3600_000))}`;
  let seq = "";
  // Runs /changes until three calls in a row bring no playlist (a pass is over); returns everything it sent.
  const pass = (cat = make()) => {
    const upserts: KindItem[] = [];
    const deletes: string[] = [];
    let empty = 0;
    for (let i = 0; i < 40 && empty < 3; i++) {
      const res = cat.changes(`${bucket()}${seq}`);
      seq = res.nextCursor.slice(res.nextCursor.indexOf("."));
      const pls = res.upserts.filter((u) => u.level === "playlist");
      upserts.push(...res.upserts);
      deletes.push(...res.deletes);
      empty = pls.length === 0 ? empty + 1 : 0;
    }
    return { upserts, deletes };
  };
  return { env, kvMap, lists, state, make, pass, advance: (ms: number) => { now += ms; } };
}

const plOf = (items: KindItem[], id: string) => items.filter((i) => i.id === id && i.level === "playlist") as Array<KindItem & { members: string[]; index?: number }>;

test("genre lists: every genre has an id, labels are unique", () => {
  assert.equal(PLAYLIST_GENRES.length, 14);
  assert.equal(new Set(PLAYLIST_GENRES.map((g) => g.label)).size, 14);
  assert.equal(new Set(PLAYLIST_GENRES.map((g) => g.id)).size, 14);
});

test("a) stubbed genre lists produce playlist upserts with members, the genre tag, the genre and Deezer's order", () => {
  const h = genreHost();
  h.lists[METAL] = [5001, 5002];
  h.lists[ROCK] = [5003];
  const { upserts } = h.pass();
  const a = plOf(upserts, "pl-5001");
  assert.ok(a.length >= 1);
  assert.deepEqual((a[0] as any).fields.curation, ["Genre Playlist"]);
  assert.deepEqual((a[0] as any).fields.genres, ["Metal"]);
  assert.equal(a[0].members.length, 3);
  assert.equal(a[0].index, 1);
  assert.equal(plOf(upserts, "pl-5002")[0].index, 2);
  assert.deepEqual((plOf(upserts, "pl-5003")[0] as any).fields.genres, ["Rock"]);
  // The tracks and their albums came with it.
  assert.ok(upserts.some((u) => u.id === a[0].members[0] && u.level === "track"));
});

test("b) a failed read on a later call deletes nothing and keeps the tags", () => {
  const h = genreHost();
  h.lists[METAL] = [5001, 5002];
  h.pass();
  // Later: the genre list cannot be read and Deezer's stored copy of it is gone: the last good list serves.
  h.advance(13 * 3600_000);
  h.lists[METAL] = "fail";
  for (const k of Array.from(h.kvMap.keys())) if (k.startsWith("dz:chart:")) h.kvMap.delete(k);
  const second = h.pass();
  assert.deepEqual(second.deletes, []);
  const a = plOf(second.upserts, "pl-5001");
  assert.equal(a.length >= 1, true, "still offered");
  assert.deepEqual((a[0] as any).fields.curation, ["Genre Playlist"]);
  assert.deepEqual(JSON.parse(h.kvMap.get("kv:genre_lists:v1")!).v[String("Metal")], [5001, 5002]);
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
  // No list is known for Metal: nothing may be concluded, so pl-5001 is not re-sent without its tag.
  assert.equal(plOf(second.upserts, "pl-5001").filter((p) => !(p as any).fields.curation.includes("Genre Playlist")).length, 0);
});

test("c) a playlist in the worldwide picks and a genre list is emitted once with both tags", () => {
  const h = genreHost();
  h.state.editorial = [777];
  h.lists[METAL] = [777, 5002];
  const { upserts } = h.pass();
  // One pick, so one item per response (a pass that is waiting for more genre lists sends it again), every time with both tags.
  const p = plOf(upserts, "pl-777");
  assert.ok(p.length >= 1);
  assert.deepEqual((p[p.length - 1] as any).fields.curation, ["Editorial Playlist", "Genre Playlist"]);
  assert.deepEqual((p[p.length - 1] as any).fields.genres, ["Metal"]);
  assert.deepEqual((plOf(upserts, "pl-5002")[0] as any).fields.curation, ["Genre Playlist"]);
});

test("d) a playlist that drops out of every list loses only its Genre Playlist tag, is never deleted", () => {
  const h = genreHost();
  h.lists[METAL] = [5001, 5002];
  const first = h.pass();
  assert.ok(plOf(first.upserts, "pl-5001").length >= 1);
  h.lists[METAL] = [5002];
  const sends: Array<string[]> = [];
  let deletes: string[] = [];
  for (let i = 0; i < 4; i++) {
    h.advance(13 * 3600_000);
    const r = h.pass();
    deletes = deletes.concat(r.deletes);
    sends.push(plOf(r.upserts, "pl-5001").map((p) => JSON.stringify((p as any).fields.curation)));
  }
  assert.deepEqual(deletes, []);
  // Re-sent without the tag (a bounded number of times), then forgotten.
  assert.ok(sends.flat().length >= 1 && sends.flat().length <= 6);
  assert.equal(sends.flat()[sends.flat().length - 1], "[]");
  assert.equal(JSON.parse(h.kvMap.get("kv:genre_offered:v1")!).v["5001"], undefined);
  // The other playlist keeps its tag.
  assert.deepEqual((plOf(h.pass().upserts, "pl-5002")[0] as any)?.fields?.curation ?? ["Genre Playlist"], ["Genre Playlist"]);
});

test("e) the manifest shelves validate: count, keys, declared indexed fields, allowed sorts, personal shelves", () => {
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
  // Home order: personal rows first, then the charts, one genre playlist row per genre, liked songs last.
  assert.deepEqual(keys.slice(0, 4), ["jump-back-in", "recently-played", "your-artists", "new-releases"]);
  assert.equal(keys[keys.length - 1], "liked-songs");
  for (const k of ["charts", "top-songs", "popular-playlists", "popular-charts", "trending-artists", "metal-playlists", "classic-albums"]) assert.ok(keys.includes(k), k);
  for (const k of ["pop-charts", "rock-charts", "hip-hop-charts", "electronic-charts", "indie-alternative", "rnb-soul", "jazz-charts"]) assert.ok(!keys.includes(k), `${k} removed`);
  assert.equal(shelves.filter((s) => /-playlists$/.test(s.key) && s.key !== "popular-playlists").length, PLAYLIST_GENRES.length);
  const metal = shelves.find((s) => s.key === "metal-playlists");
  assert.equal(metal.level, "playlist");
  assert.deepEqual(metal.filters, { genres: ["Metal"], curation: ["Genre Playlist"] });
  assert.equal(shelves.find((s) => s.key === "popular-playlists").value, "Editorial Playlist");
  assert.equal(shelves.find((s) => s.key === "charts").value, "Chart");
  const mine = shelves.find((s) => s.key === "your-artists");
  assert.deepEqual(mine, { key: "your-artists", label: "Your artists", level: "artist", sort: "lastViewed", direction: "desc", filters: [{ field: "viewer", value: { history: true } }] });
  assert.equal(kind.levels.find((l: any) => l.key === "artist").container, true);
});

test("f) with at most 6 Deezer fetches per call every genre is reached, and a changed list is picked up, one /changes per 6 hours", () => {
  const h = genreHost();
  PLAYLIST_GENRES.forEach((g, i) => { h.lists[g.id] = [7000 + i * 10 + 1, 7000 + i * 10 + 2]; });
  const stored = () => JSON.parse(h.kvMap.get("kv:genre_lists:v1") || '{"v":{}}').v as Record<string, number[]>;
  let n = 0;
  const step = () => { h.advance(7 * 3600_000); h.make().changes(`v6-1.${++n}`); };
  for (let i = 0; i < 3; i++) step();
  assert.equal(Object.keys(stored()).length, 14);
  h.lists[METAL] = [7999, 7000 + 7 * 10 + 1];
  for (let i = 0; i < 3; i++) step();
  assert.deepEqual(stored()["Metal"], [7999, 7071]);
  // And a later change in the last genre of the table too.
  h.lists[144] = [8888];
  for (let i = 0; i < 3; i++) step();
  assert.deepEqual(stored()["Reggae"], [8888]);
});

test("A1) a genre playlist member whose album copy expired keeps its full record: genres, curation, date, rating, track order", () => {
  const h = genreHost({ stubs: false });
  h.lists[METAL] = [5001];
  // Playlist 5001 lists tracks 50010..50012 on albums 50013..50015.
  const cache = new KVCache(h.env);
  for (let k = 0; k < 3; k++) {
    const al = 50013 + k;
    cache.set(`album_v2:al-${al}`, {
      id: `al-${al}`, deezerAlbumId: al, artistId: "ar-50017", deezerArtistId: 50017, artistName: "Artist 50010", title: `Album ${al}`,
      releaseDate: "1985-03-01", year: 1985, releaseType: "album", genres: ["Metal"], label: "L", fans: 2_000_000, durationSec: 400, trackCount: 2, discCount: 1,
      coverXL: "", coverBig: "", curation: ["Classic"],
      tracks: [
        { id: `tr-${al + 100}`, deezerTrackId: al + 100, title: "first", disc: 1, trackNumber: 1, durationSec: 200, explicit: false, artistName: "Artist 50010" },
        { id: `tr-${al - 3}`, deezerTrackId: al - 3, title: `Song ${al - 3}`, disc: 1, trackNumber: 2, durationSec: 200, explicit: false, artistName: "Artist 50010" },
      ],
    }, 7 * 86400_000);
  }
  h.advance(8 * 86400_000); // the copies are now expired, but still stored
  const { upserts } = h.pass();
  const album = upserts.filter((u) => u.id === "al-50013");
  assert.ok(album.length >= 1);
  const f = album[0].fields as any;
  assert.deepEqual(f.genres, ["Metal"]);
  assert.deepEqual(f.curation, ["Classic"]);
  assert.equal(f.decade, "1980s");
  assert.ok(album[0].released && album[0].rating && album[0].leafCount === 2);
  const track = upserts.filter((u) => u.id === "tr-50010")[0];
  assert.equal(track.index, 2);
  assert.ok(track.rating);
});

test("R2) no stored copy anywhere (evicted) for albums the host holds: no album or track is ever sent without its full fields, over a whole multi-call fill", () => {
  const h = genreHost({ stubs: false });
  const lists: Record<number, number[]> = { [METAL]: [5001, 5002, 5003], [ROCK]: [5011, 5012] };
  for (const [g, l] of Object.entries(lists)) h.lists[Number(g)] = l;
  let n = 0;
  const sent: KindItem[] = [];
  const playlists = new Map<string, number>();
  for (let i = 0; i < 30; i++) {
    h.advance(7 * 3600_000);
    const page = h.make().changes(`v6-1.${++n}`);
    assert.deepEqual(page.deletes, []);
    sent.push(...page.upserts);
    for (const u of page.upserts) if (u.level === "playlist") {
      // Deezer lists 3 tracks per playlist: it is never sent with fewer, from the very first call.
      assert.equal((u as any).members.length, 3, `${u.id} members on call ${i + 1}`);
      playlists.set(u.id, (u as any).members.length);
    }
  }
  const itemsOf = (level: string) => sent.filter((u) => u.level === level && /^(al|tr)-/.test(u.id));
  assert.ok(itemsOf("album").length > 0 && itemsOf("track").length > 0, "albums and tracks were sent once their full records were loaded");
  for (const a of itemsOf("album")) {
    const f = a.fields as any;
    assert.ok(Array.isArray(f.genres) && f.genres.length > 0, `${a.id} genres`);
    assert.ok(a.released && a.released > 0, `${a.id} released`);
    assert.ok(a.leafCount !== undefined && a.rating !== undefined, `${a.id} counts and rating`);
  }
  for (const t of itemsOf("track")) {
    assert.ok(t.index !== undefined && t.index > 0, `${t.id} index`);
    assert.ok(t.released && t.released > 0, `${t.id} released`);
    assert.ok(((t.fields as any).genres || []).length > 0, `${t.id} genres`);
  }
  // Artists are only ever sent with full fields (a read record, genres from the album): never a bare stub.
  const artists = sent.filter((u) => u.level === "artist");
  for (const a of artists) {
    assert.ok(a.art && a.art.length > 0, `${a.id} art`);
    assert.ok(((a.fields as any).genres || []).includes("Metal"), `${a.id} genres`);
    assert.equal((a.fields as any).popularity, 1234, `${a.id} popularity`);
  }
  // Every row is non-empty at the end, with every member listed and sent.
  for (const id of ["pl-5001", "pl-5002", "pl-5003", "pl-5011", "pl-5012"]) assert.equal(playlists.get(id), 3, id);
  const ids = new Set(sent.map((u) => u.id));
  for (const u of sent.filter((x) => x.level === "playlist")) for (const m of (u as any).members) assert.ok(ids.has(m), `${m} member was sent`);
});

test("R3) a playlist lists all 50 members from the first call; with 30 of them stored the host's list read returns 30 and nothing is sent for the rest but their queued albums", () => {
  const h = genreHost({ stubs: false });
  h.state.tracksPer = 50;
  h.lists[METAL] = [5001];
  // Playlist 5001's tracks are 50010..50059 on albums 50013..50062. The host stores 30 of them (from earlier syncs); the plugin's copies are gone.
  const hostStored = new Set<string>(Array.from({ length: 30 }, (_, i) => `tr-${50010 + i}`));
  // (The genre lists are read 6 per call, Metal is the 8th: it appears on the second call.)
  let page = h.make().changes("v6-1.1");
  let n = 1;
  while (!page.upserts.some((u) => u.id === "pl-5001") && n < 5) { h.advance(7 * 3600_000); page = h.make().changes(`v6-1.${++n}`); }
  const pl = page.upserts.find((u) => u.id === "pl-5001") as any;
  assert.equal(pl.members.length, 50, "all 50 member ids");
  assert.deepEqual(pl.members, Array.from({ length: 50 }, (_, i) => `tr-${50010 + i}`), "in Deezer's order");
  assert.equal(pl.childCount, 50);
  // The host joins members with its stored items (pluginitems/members.go): what is not stored is skipped.
  const read = pl.members.filter((m: string) => hostStored.has(m));
  assert.equal(read.length, 30);
  // What was sent for the other members (loaded in this call's own budget) is full: genres, date, index; artists likewise.
  for (const u of page.upserts.filter((x) => x.level === "album")) assert.ok(((u.fields as any).genres || []).length > 0 && u.released && u.leafCount !== undefined, u.id);
  for (const u of page.upserts.filter((x) => x.level === "track")) assert.ok(u.index !== undefined && u.released, u.id);
  for (const u of page.upserts.filter((x) => x.level === "artist")) assert.ok(u.art && u.art.length > 0 && ((u.fields as any).genres || []).length > 0, u.id);
  // Later calls send them in full, and the playlist stays at 50.
  const later: KindItem[] = [];
  for (let i = n + 1; i < n + 11; i++) { h.advance(7 * 3600_000); later.push(...h.make().changes(`v6-1.${i}`).upserts); }
  assert.ok(later.filter((u) => u.level === "track").length > 0);
  for (const p of later.filter((u) => u.id === "pl-5001")) assert.equal((p as any).members.length, 50);
});

// Runs `calls` /changes calls 7 h apart on a cold KV and returns, per response, what it sent.
function fill(h: ReturnType<typeof genreHost>, calls: number) {
  const responses: KindItem[][] = [];
  for (let i = 1; i <= calls; i++) {
    h.advance(7 * 3600_000);
    responses.push(h.make().changes(`v6-1.${i}`).upserts);
  }
  return responses;
}

// An album is an orphan when no response up to and including its own carried its parent artist.
function orphans(responses: KindItem[][]): string[] {
  const artists = new Set<string>();
  const bad: string[] = [];
  for (const r of responses) {
    for (const u of r) if (u.level === "artist") artists.add(u.id);
    for (const u of r) if (u.level === "album" && /^al-/.test(u.id) && u.parentId && !artists.has(u.parentId)) bad.push(`${u.id}->${u.parentId}`);
  }
  return bad;
}

test("R4) cold KV, 110 distinct member albums with distinct artists: every album is sent with its artist in the same or an earlier response, none is left queued", () => {
  const h = genreHost({ stubs: false });
  h.state.tracksPer = 50;
  h.lists[METAL] = [5001, 5002];
  h.state.editorial = [777];
  const responses = fill(h, 40);
  const albums = responses.flat().filter((u) => u.level === "album" && /^al-/.test(u.id));
  assert.equal(new Set(albums.map((a) => a.id)).size, 110, "every member album arrived");
  assert.deepEqual(orphans(responses), []);
  const artists = responses.flat().filter((u) => u.level === "artist");
  assert.ok(artists.length >= 110);
  for (const a of artists) assert.ok(a.art && a.art.length > 0 && ((a.fields as any).genres || []).length > 0, `${a.id} is a full row`);
  const q = JSON.parse(h.kvMap.get("kv:album_queue:v1") || '{"v":{"q":[]}}').v.q;
  assert.equal(q.length, 0, "nothing stays queued");
  // No stub anywhere: every album, track and artist row carries its full fields.
  for (const u of responses.flat().filter((x) => x.level === "album")) assert.ok(u.leafCount !== undefined && u.released && ((u.fields as any).genres || []).length > 0, u.id);
  for (const u of responses.flat().filter((x) => x.level === "track")) assert.ok(u.index !== undefined && u.released, u.id);
  // The artists sent are recorded in one compact key.
  assert.ok(h.kvMap.get("kv:artists_sent:v1")!.length > 0);
  // Playlists were 50 members from the first emission.
  for (const u of responses.flat().filter((x) => x.level === "playlist")) assert.equal((u as any).members.length, 50);
});

test("R4b) albums with no genres still bring their artist; an artist that cannot be read keeps its albums queued, never sent bare", () => {
  const h = genreHost({ stubs: false });
  h.state.tracksPer = 20;
  h.state.noGenres = true;
  h.lists[METAL] = [5001];
  // Playlist 5001: tracks 50010..50029 on albums 50013..50032, by artists 50017..50036 (album + 4). Three artists are unreadable.
  const dead = new Set([50017, 50020, 50030]);
  h.state.artistFail = dead;
  const responses = fill(h, 30);
  const albums = new Set(responses.flat().filter((u) => u.level === "album" && /^al-/.test(u.id)).map((u) => u.id));
  assert.equal(albums.size, 17, "the 17 albums whose artist can be read arrive");
  for (const a of dead) assert.ok(!albums.has(`al-${a - 4}`), `al-${a - 4} is held back`);
  assert.deepEqual(orphans(responses), []);
  const q = JSON.parse(h.kvMap.get("kv:album_queue:v1")!).v.q as Array<{ id: number }>;
  assert.deepEqual(q.map((e) => e.id).sort(), [...dead].map((a) => a - 4).sort());
  // A cached Deezer artist record is a reason to send the artist, not to skip it: it was read for every artist sent.
  for (const u of responses.flat().filter((x) => x.level === "artist")) assert.ok(((u.fields as any).genres || []).length > 0);
});

// ---- the output gate ----
const stubArtist = (id: string): KindItem => ({ id, level: "artist", title: "Bare", fields: { genres: ["Pop"] } } as KindItem);
const fullArtist = (id: string): KindItem => ({ id, level: "artist", title: "Full", art: [{ url: "https://cdn.test/a.jpg" }], fields: { genres: ["Metal"], popularity: 10 } } as unknown as KindItem);
const albumOf = (id: string, parentId: string): KindItem => ({ id, level: "album", parentId, title: id, leafCount: 1, fields: { genres: ["Metal"] } } as KindItem);
const trackOf = (id: string, parentId: string): KindItem => ({ id, level: "track", parentId, title: id, playable: true, index: 1 } as KindItem);

test("gate) an orphan album and its track, a stub artist and a track without its album are dropped; full artists, their albums, tracks and playlists stay", () => {
  const h = genreHost({ stubs: false });
  const cat = h.make() as any;
  const page: KindItem[] = [
    fullArtist("ar-10"), albumOf("al-1", "ar-10"), trackOf("tr-1", "al-1"),          // complete
    albumOf("al-2", "ar-20"), trackOf("tr-2", "al-2"),                               // orphan album (its artist is nowhere)
    stubArtist("ar-30"), albumOf("al-3", "ar-30"), trackOf("tr-3", "al-3"),           // a stub artist is dropped, so its album is an orphan
    trackOf("tr-4", "al-9"),                                                         // a track without its album
    { id: "pl-1", level: "playlist", title: "P", members: ["tr-1", "tr-2", "tr-9"] } as KindItem,
  ];
  const kept = cat.gateOutput(page) as KindItem[];
  assert.deepEqual(kept.map((i) => i.id), ["ar-10", "al-1", "tr-1", "pl-1"]);
  assert.deepEqual((kept[3] as any).members, ["tr-1", "tr-2", "tr-9"], "a playlist keeps its full member list");
  // The dropped albums wait in the retry queue; the artist was recorded once (pending), not yet as sent.
  const q = JSON.parse(h.kvMap.get("kv:album_queue:v1")!).v.q.map((e: any) => e.id).sort();
  assert.deepEqual(q, [2, 3, 9]);
  assert.ok(!h.kvMap.has("kv:artists_sent:v1"));
  assert.ok(h.kvMap.has("kv:artists_pending:v1"));
  // On a second page the artist counts as sent, and then an album of it may travel alone.
  cat.gateOutput([fullArtist("ar-10")]);
  const again = cat.gateOutput([albumOf("al-5", "ar-10"), trackOf("tr-5", "al-5")]) as KindItem[];
  assert.deepEqual(again.map((i) => i.id), ["al-5", "tr-5"]);
  // A browse page names its requested parent as held.
  const browse = cat.gateOutput([albumOf("al-6", "ar-77"), trackOf("tr-6", "al-6")], new Set(["ar-77"])) as KindItem[];
  assert.equal(browse.length, 2);
});

test("R5-1) stored albums whose artist cannot be read are never sent without it, on a playlist pass or a /browse walk", () => {
  const h = genreHost({ stubs: false });
  h.state.tracksPer = 10;
  h.state.editorial = [777];
  // Playlist 777: tracks 7770..7779 on albums 7773..7782 by artists 7777..7786; three artists cannot be read.
  const dead = new Set([7777, 7778, 7779]);
  h.state.artistFail = dead;
  const cache = new KVCache(h.env);
  for (let k = 0; k < 10; k++) {
    const al = 7773 + k;
    cache.set(`album_v2:al-${al}`, {
      id: `al-${al}`, deezerAlbumId: al, artistId: `ar-${al + 4}`, deezerArtistId: al + 4, artistName: `Artist ${al}`, title: `Album ${al}`,
      releaseDate: "1999-05-05", year: 1999, releaseType: "album", genres: ["Metal"], label: "", fans: 5, durationSec: 200, trackCount: 1, discCount: 1,
      coverXL: "", coverBig: "", curation: [],
      tracks: [{ id: `tr-${al - 3}`, deezerTrackId: al - 3, title: "t", disc: 1, trackNumber: 1, durationSec: 200, explicit: false, artistName: `Artist ${al}` }],
    }, 365 * 86400_000);
  }
  const responses = fill(h, 12);
  assert.deepEqual(orphans(responses), []);
  const sentAlbums = new Set(responses.flat().filter((u) => u.level === "album").map((u) => u.id));
  for (const a of dead) assert.ok(!sentAlbums.has(`al-${a - 4}`), `al-${a - 4} is held back`);
  assert.equal(sentAlbums.size, 7);
  // A browse walk of the playlist level (non-incremental) obeys the same gate.
  const walk: KindItem[][] = [];
  let cursor: string | undefined = "";
  for (let i = 0; i < 5 && cursor !== undefined; i++) {
    const page = h.make().browse({ level: "playlist", cursor: cursor || undefined, limit: 200 } as any);
    walk.push(page.items);
    cursor = page.nextCursor;
  }
  assert.deepEqual(orphans([...responses, ...walk]), []);
  for (const a of dead) assert.ok(!walk.flat().some((u) => u.id === `al-${a - 4}`));
});
