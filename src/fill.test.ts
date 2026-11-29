import test from "node:test";
import assert from "node:assert/strict";
import type { KindItem } from "./types.ts";
import { fillWorld, fillHost, forbiddenOverwrites, upsertsOf, byLevel, seedArtist } from "./test-fill-host.ts";

const METAL = 464;

// One editorial playlist (900) listing one track of each of 4 albums:
// al-101 (artist 11) new, al-102 (artist 12, held) new, al-103 held as a summary under ar-13, al-104 held in full.
function basic() {
  const w = fillWorld();
  w.addAlbum(101, 11, [1011, 1012]);
  w.addAlbum(102, 12, [1021, 1022, 1023]);
  w.addAlbum(103, 13, [1031, 1032]);
  w.addAlbum(104, 14, [1041]);
  w.playlists.set(900, [1011, 1021, 1031, 1041]);
  w.editorial = [900];
  const h = fillHost(w);
  h.store.put({ id: "ar-12", level: "artist", fields: { genres: ["Metal", "Rock"] } });
  h.store.put({ id: "ar-13", level: "artist" });
  h.store.put({ id: "ar-77", level: "artist" });
  h.store.put({ id: "ar-14", level: "artist" });
  // A summary from an artist expansion of ar-77 (a compilation listed there): no tracks, hydrated false.
  h.store.put({ id: "al-103", level: "album", parentId: "ar-77", hints: { hydrated: false } });
  h.store.put({ id: "al-104", level: "album", parentId: "ar-14", leafCount: 1, fields: { genres: ["Metal"], curation: ["Classic"] } });
  h.store.put({ id: "tr-9999", level: "track", parentId: "al-104" });
  return { w, h };
}

test("I1/I2 fill: new albums go out with all tracks and their artist only when the host lacks it; held summaries get the album rows under their host parent; full albums are left alone", () => {
  const { h } = basic();
  const pages = h.run(4);
  const ups = upsertsOf(pages);
  const ids = (lvl: string) => byLevel(ups, lvl).map((i) => i.id);
  // al-101: new, with both tracks, and its new artist ar-11 from a Deezer read (portrait, fans).
  assert.ok(ids("album").includes("al-101"));
  assert.ok(ids("track").includes("tr-1011") && ids("track").includes("tr-1012"));
  const ar11 = ups.find((i) => i.id === "ar-11")!;
  assert.ok(ar11 && (ar11.art || []).length > 0 && Number((ar11.fields as any).popularity) > 0);
  // al-102: new album, artist held: no artist row.
  assert.ok(ids("album").includes("al-102"));
  assert.ok(!ids("artist").includes("ar-12"));
  assert.equal(byLevel(ups, "track").filter((t) => t.parentId === "al-102").length, 3);
  // al-103: held summary -> album + tracks under ar-77 (the host's parent), never under ar-13.
  const a103 = ups.filter((i) => i.id === "al-103");
  assert.equal(a103.length, 1);
  assert.equal(a103[0].parentId, "ar-77");
  assert.equal(a103[0].leafCount, 2);
  // al-104: held in full -> nothing; the queue itself ends the entry (the output check never has to step in).
  assert.ok(!ids("album").includes("al-104"));
  assert.ok(JSON.parse(h.kvMap.get("kv:fill:v1")!).v.skip["1041"]);
  assert.equal(h.logs.filter((l) => l.includes("output check held back")).length, 0);
  assert.deepEqual(forbiddenOverwrites(h.store), []);
  // Every member is now shown by the host, and the playlist always listed all four.
  assert.deepEqual(h.store.shown("pl-900"), ["tr-1011", "tr-1021", "tr-1031"]);
  for (const p of pages) for (const pl of byLevel(p.res.upserts, "playlist")) assert.equal((pl as any).members.length, 4);
  // Once filled, nothing is sent again.
  const later = upsertsOf(h.run(3)).filter((i) => i.level !== "playlist");
  assert.deepEqual(later, []);
});

test("I1 probe (round 1 A1, round 5 fullArtistItem): no artist or album row ever replaces one the host holds in full", () => {
  const { h } = basic();
  // The plugin holds stored copies of everything (as after expands), which earlier rounds trusted.
  const cat = h.make();
  for (const id of [101, 102, 103, 104]) cat.loadCanonicalAlbum(id);
  h.run(6);
  assert.deepEqual(forbiddenOverwrites(h.store), []);
  assert.equal(h.store.overwrites.filter((o) => o.level === "artist").length, 0);
  assert.equal(h.store.overwrites.filter((o) => o.id === "al-104").length, 0);
});

test("I2 probe (round 4 orphans, R5-1): an album whose new artist cannot be read stays queued, unsent; it goes out with its artist once the read works; dropped after 14 days", () => {
  const { w, h } = basic();
  w.fail.artist.add(11);
  h.run(3);
  assert.equal(h.store.rows.has("al-101"), false, "never sent without its artist");
  assert.equal(h.store.rows.has("ar-11"), false);
  for (const r of h.responses) for (const it of r.upserts) if (it.level === "album") assert.ok(h.store.rows.has(it.parentId!) || r.upserts.some((u) => u.id === it.parentId), `${it.id} parent ${it.parentId}`);
  w.fail.artist.delete(11);
  h.run(1);
  assert.ok(h.store.rows.has("al-101") && h.store.rows.has("ar-11"));
  // Another album whose artist never answers: dropped after 14 days, never sent.
  w.addAlbum(105, 15, [1051]);
  w.playlists.set(900, [1011, 1021, 1031, 1041, 1051]);
  w.fail.artist.add(15);
  h.advance(6 * 3600_000); // the playlist change is seen in the next 6 h bucket
  h.run(2);
  const q = () => JSON.parse(h.kvMap.get("kv:fill:v1")!).v.al;
  assert.ok(q()["105"], "queued");
  h.advance(15 * 86400_000);
  h.run(1);
  assert.equal(q()["105"], undefined, "dropped unsent");
  assert.equal(h.store.rows.has("al-105"), false);
});

test("fail closed: without kinds.items, or when it errors, no fill row goes out; the playlists still do", () => {
  const w = fillWorld();
  w.addAlbum(101, 11, [1011]);
  w.playlists.set(900, [1011]);
  w.editorial = [900];
  const none = fillHost(w, { noKinds: true });
  const ups = upsertsOf(none.run(3));
  assert.deepEqual(ups.filter((i) => i.level !== "playlist"), []);
  assert.ok(byLevel(ups, "playlist").length >= 1);
  assert.ok(byLevel(ups, "playlist").every((p) => (p as any).members.length === 1));
  const broken = fillHost(w);
  broken.store.failWith = new Error("unavailable: kind music is not declared");
  const bad = upsertsOf(broken.run(3));
  assert.deepEqual(bad.filter((i) => i.level !== "playlist"), []);
  assert.ok(byLevel(bad, "playlist").length >= 1);
  assert.equal(broken.logs.filter((l) => l.includes("host read-back failed")).length, 3, "one line per call");
});

test("lost-response safety: a lost page is re-sent on the next call; a stored one is never re-sent (no overwrite of what it created)", () => {
  const { h } = basic();
  // The first call hands the playlist over and fills; it is lost.
  const first = h.call({ lost: true });
  const firstAlbums = byLevel(first.res.upserts, "album").map((a) => a.id);
  h.advance(15 * 60_000);
  const second = h.call();
  for (const id of firstAlbums) assert.ok(second.res.upserts.some((u) => u.id === id), `${id} re-sent after the loss`);
  h.advance(15 * 60_000);
  h.run(3);
  assert.deepEqual(forbiddenOverwrites(h.store), []);
  assert.equal(h.store.overwrites.filter((o) => o.id === "al-101" || o.id === "ar-11").length, 0);
});

test("a member whose loaded album does not contain it, a missing album and an unreleased album end their entries", () => {
  const w = fillWorld();
  w.addAlbum(201, 21, [2011]);
  w.addAlbum(202, 22, [2021], "2099-01-01");
  w.addAlbum(204, 24, [2041]);
  // 2031: its album 203 does not exist on Deezer (404). 2042: listed on album 204, which does not contain it.
  w.trackAlbum.set(2031, 203);
  w.trackAlbum.set(2042, 204);
  w.playlists.set(900, [2011, 2021, 2031, 2042]);
  w.editorial = [900];
  const h = fillHost(w);
  h.run(5);
  const q = JSON.parse(h.kvMap.get("kv:fill:v1")!).v;
  assert.deepEqual(Object.keys(q.al), [], JSON.stringify(q.al));
  assert.equal(h.store.rows.has("al-202"), false, "unreleased never sent");
  assert.ok(h.store.rows.has("al-201"));
  assert.equal(h.store.rows.has("al-204"), false, "an album without the member is not created");
  assert.ok(q.skip["2031"] && q.skip["2042"], "unfillable members are not asked again for 14 days");
});

test("I4: with every Deezer and host answer taking 2 s, a /changes call ends within 22 s and starts no read after 18 s", () => {
  const w = fillWorld();
  // Enough work for every step: 30 playlists to hand over, 60 albums to fill, new artists for all of them.
  for (let i = 0; i < 60; i++) w.addAlbum(300 + i, 30 + i, [3000 + i * 10, 3000 + i * 10 + 1]);
  const lists: number[] = [];
  for (let p = 0; p < 30; p++) {
    w.playlists.set(900 + p, Array.from({ length: 2 }, (_, i) => 3000 + ((p * 2 + i) % 60) * 10));
    lists.push(900 + p);
  }
  w.editorial = lists.slice(0, 10);
  w.genreLists[METAL] = lists.slice(10, 18);
  w.genreLists[132] = lists.slice(18, 26);
  // The new-bucket branch too (the host's own cursor, a curated seed of 20 artists with 2 albums each, and the chart).
  const seed = Array.from({ length: 20 }, (_, i) => seedArtist(30 + i, [300 + i, 320 + i]));
  w.chart = Array.from({ length: 20 }, (_, i) => 3000 + i * 10);
  const variants = [
    { deezerMs: 2_000, hostMs: 2_000 }, { deezerMs: 2_000, hostMs: 0 }, { deezerMs: 2_000, hostMs: 0, fetchMany: true },
    { deezerMs: 2_000, hostMs: 0, hostCursor: true, seed }, { deezerMs: 2_000, hostMs: 2_000, hostCursor: true, seed }, { deezerMs: 2_000, hostMs: 0, fetchMany: true, hostCursor: true, seed },
  ];
  for (const opts of variants) {
    const h = fillHost(w, opts);
    // 6 h apart: every call is the first of its bucket (seed refresh, chart read, playlist pass).
    const calls = opts.hostCursor ? h.run(6, { spacingMs: 6 * 3600_000 }) : h.run(8);
    for (const c of calls) {
      const name = JSON.stringify({ ...opts, seed: undefined });
      assert.ok(c.ms <= 22_000, `${name}: call took ${c.ms} ms`);
      assert.ok(c.lastReadStart < 18_000, `${name}: a read started at ${c.lastReadStart} ms`);
    }
    if (!opts.hostMs) assert.ok([...h.store.rows.keys()].some((k) => k.startsWith("al-3")), "it still makes progress");
  }
});

test("I3 probe (round 3 R3-1): a playlist never shrinks; members appear as their albums arrive", () => {
  const w = fillWorld();
  for (let i = 0; i < 50; i++) w.addAlbum(400 + i, 40 + i, [4000 + i]);
  w.playlists.set(901, Array.from({ length: 50 }, (_, i) => 4000 + i));
  w.genreLists[METAL] = [901];
  const h = fillHost(w);
  const shown: number[] = [];
  for (const p of h.run(8)) {
    for (const pl of byLevel(p.res.upserts, "playlist")) assert.equal((pl as any).members.length, 50);
    shown.push(h.store.shown("pl-901").length);
  }
  assert.ok(shown.every((n, i) => i === 0 || n >= shown[i - 1]), `${shown}`);
  assert.equal(shown[shown.length - 1], 50);
});

test("the queue order: charts and editorial picks first, then Metal, then the other genres", () => {
  const w = fillWorld();
  w.addAlbum(501, 51, [5011]);
  w.addAlbum(502, 52, [5021]);
  w.addAlbum(503, 53, [5031]);
  w.playlists.set(951, [5011]); // Pop
  w.playlists.set(952, [5021]); // Metal
  w.playlists.set(953, [5031]); // editorial
  w.genreLists[132] = [951];
  w.genreLists[METAL] = [952];
  w.editorial = [953];
  const h = fillHost(w);
  const cat = h.make();
  (cat as any).changes(`v6-${Math.floor(h.now() / (6 * 3600_000))}`);
  const q = JSON.parse(h.kvMap.get("kv:fill:v1")!).v.al;
  assert.ok(q["503"] === undefined || q["503"].p < q["502"].p);
  const pri = (id: string) => (JSON.parse(h.kvMap.get("kv:fill:v1")!).v.pl[id] || {}).p;
  assert.ok(pri("953") < pri("952") && pri("952") < pri("951"), `${pri("953")} ${pri("952")} ${pri("951")}`);
});

test("output check: a fill row that would violate I1 or I2 is held back and its album stays queued", () => {
  const { h } = basic();
  const cat = h.make() as any;
  const bucket = `v6-${Math.floor(h.now() / (6 * 3600_000))}`;
  // Between the queue's question and the send, the host gains al-101 in full (another path stored it).
  const realFill = cat.fillQueue.bind(cat);
  cat.fillQueue = (b: number) => {
    realFill(b);
    h.store.put({ id: "al-101", level: "album", parentId: "ar-11", leafCount: 2 });
    cat.lookupMemo = null;
    cat.hostLookup().ask(["al-101", "ar-11", "ar-12", "al-102", "ar-77", "al-103"]);
  };
  const res = cat.changes(bucket);
  assert.ok(!res.upserts.some((u: KindItem) => u.id === "al-101"), "a held full album is not overwritten");
  assert.ok(!res.upserts.some((u: KindItem) => u.parentId === "al-101"), "nor its tracks sent without it");
  assert.ok(res.upserts.some((u: KindItem) => u.id === "al-102"));
});

test("fail closed mid-call: when the read-back fails after chart tags were staged, nothing staged goes out", () => {
  const w = fillWorld();
  for (let i = 1; i <= 12; i++) w.addAlbum(800 + i, 80 + i, [8000 + i * 10]);
  w.chart = Array.from({ length: 12 }, (_, i) => 8000 + (i + 1) * 10);
  w.addAlbum(899, 89, [8990]);
  w.playlists.set(990, [8990]);
  w.editorial = [990];
  const h = fillHost(w);
  const cat = h.make();
  for (let i = 1; i <= 12; i++) {
    const a = cat.loadCanonicalAlbum(800 + i, { allowMusicBrainz: false })!;
    h.store.put({ id: `ar-${80 + i}`, level: "artist" });
    h.store.put({ id: a.id, level: "album", parentId: `ar-${80 + i}`, leafCount: 1, fields: { curation: [] } });
    h.store.put({ id: a.tracks[0].id, level: "track", parentId: a.id, fields: {} });
  }
  // The chart tags ask first (a few pages); the fill queue's later asks fail.
  h.store.failWith = new Error("host_error: database is locked");
  h.store.failFrom = 9;
  const { res } = h.call();
  assert.deepEqual(res.upserts.filter((u) => u.level !== "playlist").map((u) => u.id), []);
  assert.equal(h.logs.filter((l) => l.includes("host read-back failed")).length, 1);
  // Next call, the service works again: the tags and the fill go out.
  h.store.failWith = null;
  h.advance(15 * 60_000);
  const next = h.call();
  assert.ok(next.res.upserts.some((u) => u.id === "al-801"));
  assert.ok(next.res.upserts.some((u) => u.id === "al-899"));
});

test("output check, directly: every row that breaks I1 or I2 is dropped, a valid page passes whole", () => {
  const { h } = basic();
  const cat = h.make() as any;
  const look = cat.hostLookup();
  look.ask(["ar-11", "ar-12", "ar-77", "al-101", "al-102", "al-103", "al-104", "ar-14", "ar-999", "al-105"]);
  const album = (id: string, parent: string, n: number) => ({ id, level: "album", parentId: parent, leafCount: n, title: id } as KindItem);
  const track = (id: string, parent: string) => ({ id, level: "track", parentId: parent, title: id } as KindItem);
  const artist = (id: string) => ({ id, level: "artist", title: id } as KindItem);
  const mark = (set: string, it: KindItem) => { cat[set].add(it); return it; };
  // Valid: a new artist (lacking) + its new album with all tracks; a new album under a held artist; a held summary under its host parent.
  const good = [
    mark("fillArtistRows", artist("ar-11")), mark("fillNewAlbumRows", album("al-101", "ar-11", 2)), track("tr-1011", "al-101"), track("tr-1012", "al-101"),
    mark("fillNewAlbumRows", album("al-102", "ar-12", 1)), track("tr-1021", "al-102"),
    mark("fillExpandRows", album("al-103", "ar-77", 1)), track("tr-1031", "al-103"),
  ];
  assert.deepEqual(cat.checkStaged(good).map((r: KindItem) => r.id), good.map((r) => r.id));
  const cases: Array<[string, KindItem[], string[]]> = [
    ["an artist row for a held artist", [mark("fillArtistRows", artist("ar-12"))], []],
    ["an artist row not built from a read", [artist("ar-11")], []],
    ["a new album whose parent is neither held nor in the page", [mark("fillNewAlbumRows", album("al-105", "ar-999", 1)), track("tr-1051", "al-105")], []],
    ["a new album without all its tracks", [mark("fillNewAlbumRows", album("al-102", "ar-12", 3)), track("tr-1021", "al-102")], []],
    ["a held full album sent as if it were a summary", [mark("fillExpandRows", album("al-104", "ar-14", 1)), track("tr-1041", "al-104")], []],
    ["a held summary moved to another parent", [mark("fillExpandRows", album("al-103", "ar-12", 1)), track("tr-1031", "al-103")], []],
    ["a new-album row for an album the host holds", [mark("fillNewAlbumRows", album("al-104", "ar-14", 1)), track("tr-1041", "al-104")], []],
    ["a track without its album", [track("tr-1011", "al-101")], []],
    ["an album nobody asked the host about", [mark("fillNewAlbumRows", album("al-106", "ar-12", 1)), track("tr-1061", "al-106")], []],
  ];
  for (const [why, rows, want] of cases) assert.deepEqual(cat.checkStaged(rows).map((r: KindItem) => r.id), want, why);
});

test("F1 regression: a member that sorts after every stored id (an empty kinds.items page, items: null) does not block the fill", () => {
  const w = fillWorld();
  w.addAlbum(9999990, 99, [9999999]);
  w.playlists.set(900, [9999999]);
  w.editorial = [900];
  const h = fillHost(w);
  h.store.put({ id: "ar-1", level: "artist" });
  h.run(3);
  assert.equal(h.logs.filter((l) => l.includes("host read-back failed")).length, 0);
  assert.ok(h.store.rows.has("tr-9999999") && h.store.rows.has("al-9999990") && h.store.rows.has("ar-99"));
});
