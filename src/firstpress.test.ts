import test from "node:test";
import assert from "node:assert/strict";
import type { CanonicalAlbum, HostEnv, KindItem, SourceQuery } from "./types.ts";
import { KVCache, readSettings } from "./kv.ts";
import { DeezerClient } from "./deezer.ts";
import { MusicBrainzClient } from "./musicbrainz.ts";
import { MusicCatalog } from "./catalog.ts";
import { AlbumResolver, albumCacheKey, nonAlbumPostName, setMaxBlockingOpsPerCall } from "./resolver.ts";

setMaxBlockingOpsPerCall(1000);

const T0 = 1_760_000_000_000;
const DAY = 24 * 60 * 60 * 1000;

function albumOf(id: string): CanonicalAlbum {
  return {
    id, deezerAlbumId: 9, artistId: "ar-9", deezerArtistId: 9,
    artistName: "Some Band", title: "Some Album", releaseDate: "2020-01-01", year: 2020, releaseType: "album",
    genres: [], label: "", fans: 1, durationSec: 360, trackCount: 2, discCount: 1, coverXL: "", coverBig: "", curation: [],
    tracks: [1, 2].map((n) => ({
      id: `${id}-tr-${n}`, deezerTrackId: n, title: n === 1 ? "First Song" : "Second Song", disc: 1, trackNumber: n,
      durationSec: 180, explicit: false, artistName: "Some Band",
    })),
  };
}

function itemOf(album: CanonicalAlbum): KindItem {
  const tr = album.tracks[0];
  return {
    id: tr.id, level: "track", parentId: album.id, index: 1, title: tr.title, playable: true, year: album.year,
    fields: { artistName: album.artistName, albumTitle: album.title, duration: tr.durationSec, disc: 1 },
    hints: { albumId: album.id, deezerAlbumId: album.deezerAlbumId, artistName: album.artistName, albumTitle: album.title, year: album.year, releaseType: "album", disc: 1, trackNumber: 1, durationSec: 180 },
  } as KindItem;
}

const cand = (title: string, x: string) => ({ title, nzbUrl: `https://indexer.example/nzb/${x}`, indexer: "NZBgeek", size: 60_000_000 });
const GOOD = ["01 - First Song.flac", "02 - Second Song.flac"].map((path, index) => ({ index, path, size: 25_000_000 }));

function setup(cands: unknown[], listingOf: (q: SourceQuery) => unknown, userSettings: Record<string, unknown> = {}, check?: (q: SourceQuery) => unknown) {
  const kv = new Map<string, string>();
  const calls: SourceQuery[] = [];
  const logs: string[] = [];
  let clock = T0;
  const env: HostEnv = {
    now: () => clock,
    log: (...a: unknown[]) => { logs.push(a.map(String).join(" ")); },
    kv: {
      get: (k) => kv.get(k) ?? null,
      put: (k, v) => { kv.set(k, v); },
      delete: (k) => { kv.delete(k); },
      list: (p = "") => Array.from(kv.keys()).filter((k) => k.startsWith(p)),
    },
    http: { fetch: () => ({ status: 404, headers: {}, body: "" }) },
    settings: { get: () => userSettings },
    sources: {
      resolve: (q: SourceQuery) => {
        calls.push(q);
        if (q.kind === "indexers") return { candidates: [], indexers: [{ indexerId: "nzb1", indexer: "NZBgeek", kind: "newznab" }] } as never;
        if (q.kind === "indexer_search") return { candidates: cands, indexers: [{ indexerId: "nzb1", status: "answered" }] } as never;
        if (q.kind === "release_files") return listingOf(q) as never;
        if (q.kind === "usenet_check" && check) return check(q) as never;
        return { candidates: [] } as never;
      },
    },
  } as unknown as HostEnv;
  const cache = new KVCache(env);
  const settings = { ...readSettings(env), enrichMusicBrainz: false };
  const resolver = new AlbumResolver(env, cache, new MusicCatalog(env, cache, new DeezerClient(env, cache), new MusicBrainzClient(env, cache), settings as never), settings as never);
  const items: Record<string, KindItem> = {};
  for (const id of ["al-9", "al-10"]) {
    const album = albumOf(id);
    cache.set(`album_v2:${id}`, album, 100 * DAY);
    items[id] = itemOf(album);
  }
  const play = (albumId: string) => {
    let res = resolver.resolve({ item: items[albumId] });
    for (let i = 0; i < 10 && res.pending; i++) res = resolver.resolve({ item: items[albumId] });
    return res;
  };
  const press = (albumId: string) => {
    let job = resolver.runAlbumResolveJob({ item: items[albumId] });
    for (let i = 0; i < 12 && !job.done; i++) job = resolver.runAlbumResolveJob({ item: items[albumId] });
    return job;
  };
  const listed = (nzb: string) => calls.filter((c) => c.kind === "release_files" && c.candidate?.nzbUrl === nzb).length;
  return { press, play, calls, logs, kv, listed, cache, resolver, items, advance: (ms: number) => { clock += ms; } };
}

const asListing = (q: SourceQuery, files: unknown[]) => ({ candidates: [{ ...(q.candidate as object), files }] });
const NO_AUDIO = ["release.par2", "release.nfo", "release.sfv"].map((path, index) => ({ index, path, size: 1000 }));

test("nonAlbumPostName: file-name posts match, a word containing par2 does not", () => {
  assert.equal(nonAlbumPostName('"Iron Maiden - Fear of the dark [Flac].par2"'), ".par2");
  assert.equal(nonAlbumPostName('"Iron Maiden - Fear of the dark [Flac].par2" Iron Maiden - Fear yEnc (1/9)'), ".par2");
  assert.equal(nonAlbumPostName('[01/29] "The_Clash-Hits_Back.par2"'), ".par2");
  assert.equal(nonAlbumPostName("Neu! - Neu! '75.vol00+01.PAR2"), ".par2");
  assert.equal(nonAlbumPostName("Band - Album.vol03+04"), ".vol+");
  for (const e of ["sfv", "nfo", "nzb", "jpg", "m3u"]) assert.equal(nonAlbumPostName(`Band - Album.${e}`), `.${e}`);
  assert.equal(nonAlbumPostName("Spar2 Band - Album FLAC"), null);
  assert.equal(nonAlbumPostName("Band - Par2 (2020) FLAC"), null);
  assert.equal(nonAlbumPostName("Band-Album-WEB-FLAC-2020"), null);
});

const mixed = [cand("Some.Band-Some.Album-2020-FLAC.par2", "p"), cand("Some.Band-Some.Album-2020-FLAC-A", "a"), cand("Some.Band-Some.Album-2020-FLAC-B", "b")];
const order = (h: ReturnType<typeof setup>) => h.calls.filter((c) => c.kind === "release_files").map((c) => String(c.candidate?.nzbUrl).split("/").pop());

test("par2-named post is listed after the normal ones and the ranking line says so", () => {
  const h = setup(mixed, (q) => asListing(q, NO_AUDIO));
  h.press("al-9");
  const o = order(h);
  assert.ok(o.length >= 3, o.join(","));
  assert.equal(o[o.length - 1], "p");
  assert.ok(h.logs.some((l) => l.includes("candidates ranked") && l.includes("non-album name, demoted")), h.logs.join("\n"));
  assert.ok(h.logs.some((l) => l.includes("nonAlbumDemoted=1")));
});

test("skipNonAlbumPosts=false: the post keeps its place (today's order), nothing is remembered", () => {
  const h = setup(mixed, (q) => asListing(q, NO_AUDIO), { skipNonAlbumPosts: false });
  h.press("al-9");
  assert.equal(order(h)[0], "p");
  assert.ok(!h.logs.some((l) => l.includes("demoted") || l.includes("nonAlbumDemoted")));
  assert.ok(!Array.from(h.kv.keys()).some((k) => k.startsWith("unplayable_v1:")));
  const before = h.listed("https://indexer.example/nzb/a");
  h.advance(60_000);
  h.press("al-10");
  assert.ok(h.listed("https://indexer.example/nzb/a") > before, "listed again for the other album");
});

test("no audio in a complete plain listing: not listed again for album X or Y within 7 days, listed again after", () => {
  const url = "https://indexer.example/nzb/a";
  const h = setup([cand("Some.Band-Some.Album-2020-FLAC-A", "a")], (q) => asListing(q, NO_AUDIO));
  h.press("al-9");
  assert.equal(h.listed(url), 1);
  assert.ok(Array.from(h.kv.keys()).some((k) => k.startsWith("unplayable_v1:")));
  h.advance(60_000);
  h.press("al-10");
  assert.equal(h.listed(url), 1, "album Y");
  h.advance(DAY);
  h.press("al-9");
  assert.equal(h.listed(url), 1, "album X, a day later");
  h.advance(7 * DAY);
  h.press("al-9");
  assert.equal(h.listed(url), 2, "after 7 days");
});

test("multi-volume archive listing with 0 audio members is not remembered", () => {
  const url = "https://indexer.example/nzb/a";
  const vols = [1, 2, 3].map((n, index) => ({
    index, path: `rel.part0${n}.rar`, size: 20_000_000,
    ...(n === 1 ? { members: [{ path: "rel.nfo", size: 100 }, { path: "rel.sfv", size: 100 }] } : {}),
  }));
  const h = setup([cand("Some.Band-Some.Album-2020-FLAC-A", "a")], (q) => asListing(q, vols));
  h.press("al-9");
  assert.equal(h.listed(url), 1);
  assert.ok(h.logs.some((l) => l.includes("has no audio members") && l.includes('"rel.nfo"')), h.logs.join("\n"));
  assert.ok(!Array.from(h.kv.keys()).some((k) => k.startsWith("unplayable_v1:")));
  h.advance(60_000);
  h.press("al-10");
  assert.equal(h.listed(url), 2, "listed again for the other album");
});

test("usenet_check archive_compressed is remembered; a transient answer is not", () => {
  const url = "https://indexer.example/nzb/a";
  const dead = (reason: string) => (_q: SourceQuery) => ({ candidates: [{ usenetCheck: { available: false, reason, checked: 10, missing: 10 } }] });
  const h = setup([cand("Some.Band-Some.Album-2020-FLAC-A", "a")], (q) => asListing(q, GOOD), { checkBesideListing: false }, dead("archive_compressed"));
  h.play("al-9");
  assert.equal(h.listed(url), 1);
  h.advance(60_000);
  h.play("al-10");
  assert.equal(h.listed(url), 1);
  const t = setup([cand("Some.Band-Some.Album-2020-FLAC-A", "a")], (q) => asListing(q, GOOD), { checkBesideListing: false }, dead("timeout"));
  t.play("al-9");
  t.advance(60_000);
  t.play("al-10");
  assert.equal(t.listed(url), 2);
});

test("the unplayable store is capped, oldest out", () => {
  const h = setup([cand("Some.Band-Some.Album-2020-FLAC-A", "a")], (q) => asListing(q, NO_AUDIO));
  const old = Array.from({ length: 2005 }, (_, i) => [`id${i}`.padEnd(16, "0"), T0 - 1000 + i]);
  h.kv.set("unplayable_v1:all", JSON.stringify({ v: { e: old }, exp: T0 + 7 * DAY }));
  h.press("al-9");
  const rec = JSON.parse(h.kv.get("unplayable_v1:all")!).v.e as Array<[string, number]>;
  assert.equal(rec.length, 2000);
  assert.equal(rec[0][0], old[6][0]);
});

// ---- A5: usenet_check beside the listing (checkBesideListing) ----

const checks = (h: ReturnType<typeof setup>) => h.calls.filter((c) => c.kind === "usenet_check");
const nzbOf = (c: SourceQuery) => String(c.candidate?.nzbUrl).split("/").pop();
const verdict = (available: boolean, reason?: string) => ({ candidates: [{ usenetCheck: { available, reason, checked: 10, missing: available ? 0 : 10 } }] });
const flacA = "Some.Band-Some.Album-2020-FLAC-A";

const PENDING = { started: true, candidates: [] };
/** A listing the host answers "still running" until `after` listing asks have been made, then with GOOD. */
const slowListing = (after: number) => {
  let n = 0;
  return (q: SourceQuery) => (++n < after ? PENDING : asListing(q, GOOD));
};
const order3 = (h: ReturnType<typeof setup>) => h.calls.map((c) => c.kind).filter((k) => k === "release_files" || k === "usenet_check");

test("beside-check: no check starts with the listing; it starts on the poll after the listing went pending, and dead drops the candidate", () => {
  let asks = 0;
  const h = setup([cand(flacA, "a")], () => PENDING, {}, () => (++asks === 1 ? { started: true, candidates: [] } : verdict(false, "segment_absent_from_nzb")));
  const url = "https://indexer.example/nzb/a";
  const first = h.play("al-9");
  assert.equal(first.sources.length, 0);
  assert.equal(h.listed(url), 1);
  assert.equal(asks, 0, "no check before or with the listing");
  assert.deepEqual(order3(h), ["release_files"]);
  h.advance(2500);
  h.play("al-9");
  assert.equal(asks, 1, "started on the next poll");
  assert.ok(checks(h).every((c) => typeof c.timeoutMs === "number" && c.timeoutMs <= 500));
  h.advance(2500);
  const listedBefore = h.listed(url);
  h.play("al-9");
  assert.equal(asks, 2, "re-asked once on the poll after");
  assert.equal(h.listed(url), listedBefore, "the listing is not asked again after the check said dead");
  assert.ok(h.logs.some((l) => l.includes("drop dead usenet") && l.includes("beside the listing")), h.logs.join("\n"));
  assert.ok(Array.from(h.kv.keys()).some((k) => k.startsWith("unplayable_v1:")), "conclusive reason remembered");
});

test("beside-check: a dead answer on the first ask drops the candidate and the next one is listed", () => {
  const h = setup(
    [cand(flacA, "a"), cand("Some.Band-Some.Album-2020-FLAC-B", "b")],
    (q) => (nzbOf(q) === "a" ? PENDING : asListing(q, GOOD)),
    {},
    (q) => (nzbOf(q) === "a" ? verdict(false, "segment_absent_from_nzb") : verdict(true))
  );
  h.play("al-9");
  h.advance(2500);
  const res = h.play("al-9");
  assert.equal(h.listed("https://indexer.example/nzb/a"), 1, "listed once, never again");
  assert.ok(h.listed("https://indexer.example/nzb/b") >= 1);
  assert.ok(res.sources.length > 0);
});

test("beside-check: an ok check is reused after the match, no second check runs", () => {
  const h = setup([cand(flacA, "a")], slowListing(3), {}, () => verdict(true));
  h.play("al-9");
  h.advance(2500);
  h.play("al-9");
  h.advance(2500);
  const res = h.play("al-9");
  assert.ok(res.sources.length > 0);
  assert.equal(checks(h).length, 1);
  assert.ok(h.logs.some((l) => l.includes("reused from the one started beside the listing")), h.logs.join("\n"));
});

test("beside-check: NinjaCentral candidates get no check beside the listing; the check after the match runs", () => {
  const nc = { ...cand(flacA, "a"), indexer: "NinjaCentral" };
  const h = setup([nc], slowListing(3), {}, () => verdict(true));
  for (let i = 0; i < 4; i++) {
    h.play("al-9");
    h.advance(2500);
  }
  assert.deepEqual(order3(h).filter((k) => k === "usenet_check"), ["usenet_check"], "one check, after the files are known");
  const firstCheck = order3(h).indexOf("usenet_check");
  assert.ok(order3(h).slice(0, firstCheck).every((k) => k === "release_files"));
  assert.ok(!h.logs.some((l) => l.includes("beside the listing")), h.logs.join("\n"));
});

test("beside-check: a check still running when the listing finishes; the match goes on and the after-match check is one more ask", () => {
  let asks = 0;
  const h = setup([cand(flacA, "a")], slowListing(2), {}, () => (++asks === 1 ? { started: true, candidates: [] } : verdict(true)));
  h.play("al-9");
  h.advance(2500);
  const res = h.play("al-9"); // check started (still running) and the listing answers in the same call
  assert.ok(res.sources.length > 0);
  assert.equal(asks, 2, "one beside start, one after the match, no further beside re-ask");
  assert.equal(checks(h).length, 2);
  assert.ok(!h.logs.some((l) => l.includes("reused from the one started beside")), "not an ok yet, so not reused");
});

test("beside-check: after 3 beside-checks the reserved 4th check still runs after the match", () => {
  const cs = ["a", "b", "c", "d"].map((x) => cand(`Some.Band-Some.Album-2020-FLAC-${x.toUpperCase()}`, x));
  const seen = new Map<string, number>();
  const h = setup(
    cs,
    (q) => {
      const k = nzbOf(q)!;
      const n = (seen.get(k) || 0) + 1;
      seen.set(k, n);
      // a, b, c: pending first then no audio; d: pending first then the good listing
      return n < 2 ? PENDING : k === "d" ? asListing(q, GOOD) : asListing(q, NO_AUDIO);
    },
    {},
    (q) => (nzbOf(q) === "d" ? verdict(true) : { started: true, candidates: [] })
  );
  for (let i = 0; i < 12; i++) {
    h.play("al-9");
    h.advance(2500);
  }
  const byCand = (k: string) => checks(h).filter((c) => nzbOf(c) === k).length;
  const beside = ["a", "b", "c"].reduce((n, k) => n + Math.min(1, byCand(k)), 0);
  assert.equal(beside, 3, "three beside-checks");
  assert.ok(byCand("d") >= 1, "the reserved check ran after the match for d");
  assert.ok(h.listed("https://indexer.example/nzb/d") >= 1);
});

test("beside-check: at most 3 of the album's 4 checks are spent beside listings, one stays for the final check", () => {
  const many = ["a", "b", "c", "d"].map((x) => cand(`Some.Band-Some.Album-2020-FLAC-${x.toUpperCase()}`, x));
  const seen = new Map<string, number>();
  const h = setup(many, (q) => { const k = nzbOf(q)!; const n = (seen.get(k) || 0) + 1; seen.set(k, n); return n < 2 ? PENDING : asListing(q, NO_AUDIO); }, {}, () => verdict(true));
  for (let i = 0; i < 6; i++) { h.play("al-9"); h.advance(2500); }
  assert.ok(h.calls.filter((c) => c.kind === "release_files").length >= 4, "the 4th candidate listed without a beside-check");
  assert.equal(checks(h).length, 3);
});

test("beside-check: checkBesideListing=false starts no check before the listing (today's order)", () => {
  const h = setup([cand(flacA, "a")], (q) => asListing(q, GOOD), { checkBesideListing: false }, () => verdict(false, "archive_compressed"));
  h.play("al-9");
  const kinds = h.calls.map((c) => c.kind).filter((k) => k === "release_files" || k === "usenet_check");
  assert.deepEqual(kinds, ["release_files", "usenet_check"]);
});

// ---- A2: the first album search waits for the first usenet answer ----

function timedPlay(opts: { arriveMs: number; indexersMs?: number; settings?: Record<string, unknown> }) {
  const kv = new Map<string, string>();
  const calls: Array<SourceQuery & { at: number }> = [];
  const logs: string[] = [];
  let clock = T0;
  const albumQ = /^Some Band Some Album$/;
  const env: HostEnv = {
    now: () => clock,
    log: (...a: unknown[]) => { logs.push(a.map(String).join(" ")); },
    kv: {
      get: (k) => kv.get(k) ?? null,
      put: (k, v) => { kv.set(k, v); },
      delete: (k) => { kv.delete(k); },
      list: (p = "") => Array.from(kv.keys()).filter((k) => k.startsWith(p)),
    },
    http: { fetch: () => ({ status: 404, headers: {}, body: "" }) },
    settings: { get: () => opts.settings || {} },
    runtime: { limits: () => ({ deadline: "12s" }) },
    sources: {
      resolve: (q: SourceQuery) => {
        calls.push({ ...q, at: clock - T0 });
        if (q.kind === "indexers") {
          clock += opts.indexersMs || 0;
          return { candidates: [], indexers: [{ indexerId: "nzb1", indexer: "NZBgeek", kind: "newznab" }] } as never;
        }
        if (q.kind === "indexer_search") {
          const wait = q.timeoutMs ?? 0;
          if (!albumQ.test(String(q.query))) {
            clock += Math.min(wait, 5);
            return { candidates: [], indexers: [{ indexerId: "nzb1", status: "pending" }] } as never;
          }
          if (opts.arriveMs <= wait) {
            clock += opts.arriveMs;
            return { candidates: [cand("Some.Band-Some.Album-2020-FLAC-A", "a")], indexers: [{ indexerId: "nzb1", status: "answered" }] } as never;
          }
          clock += wait;
          return { candidates: [], indexers: [{ indexerId: "nzb1", status: "pending" }] } as never;
        }
        if (q.kind === "release_files") {
          clock += 300;
          return { candidates: [{ ...(q.candidate as object), files: GOOD }] } as never;
        }
        return { candidates: [] } as never;
      },
    },
  } as unknown as HostEnv;
  const cache = new KVCache(env);
  const settings = { ...readSettings(env), enrichMusicBrainz: false };
  const resolver = new AlbumResolver(env, cache, new MusicCatalog(env, cache, new DeezerClient(env, cache), new MusicBrainzClient(env, cache), settings as never), settings as never);
  const album = albumOf("al-9");
  cache.set("album_v2:al-9", album, 100 * DAY);
  const item = itemOf(album);
  const albumSearch = () => calls.find((c) => c.kind === "indexer_search" && albumQ.test(String(c.query)));
  const otherSearches = () => calls.filter((c) => c.kind === "indexer_search" && !albumQ.test(String(c.query)) && (c.timeoutMs ?? 0) > 1);
  return { resolver, item, calls, logs, albumSearch, otherSearches, now: () => clock - T0 };
}

test("firstSearchWaitMs: default 3000, clamped to 900..4000", () => {
  const read = (v: unknown) => readSettings({ settings: { get: () => (v === undefined ? {} : { firstSearchWaitMs: v }) } } as unknown as HostEnv).firstSearchWaitMs;
  assert.equal(read(undefined), 3000);
  assert.equal(read(900), 900);
  assert.equal(read(100), 900);
  assert.equal(read(9000), 4000);
  assert.equal(read("2500"), 2500);
  assert.equal(read(""), 3000);
});

test("first album search answers at 1.4 s: the first candidate is listed in the same call, no recording query is sent", () => {
  const h = timedPlay({ arriveMs: 1400 });
  const res = h.resolver.resolve({ item: h.item });
  assert.equal(h.albumSearch()?.timeoutMs, 3000);
  assert.equal(h.albumSearch()?.firstResults, true);
  assert.ok(h.calls.some((c) => c.kind === "release_files"), `no listing: ${h.logs.join("\n")}`);
  assert.deepEqual(h.otherSearches(), []);
  assert.ok(res.sources.length > 0 || res.pending, JSON.stringify(res).slice(0, 200));
  assert.ok(h.logs.some((l) => /album search first answer after 1400ms results=1 waited=3000ms/.test(l)), h.logs.join("\n"));
});

test("no answer by 3 s: the wait ends there and the call goes on as before (song queries, pending)", () => {
  const h = timedPlay({ arriveMs: 60_000 });
  const res = h.resolver.resolve({ item: h.item });
  assert.equal(h.albumSearch()?.timeoutMs, 3000);
  assert.ok(h.logs.some((l) => /album search first answer after 3000ms results=0 waited=3000ms/.test(l)), h.logs.join("\n"));
  assert.equal(res.pending, true);
  assert.ok(!h.calls.some((c) => c.kind === "release_files"));
  // The 3 s wait used the call's soft budget (2.5 s): the song queries and the recording stage start on the next call,
  // where today's path (900 ms wait) starts them in its own first call.
  assert.equal(h.otherSearches().length, 0);
});

test("firstSearchWaitMs=900: today's path exactly (900 ms wait, no wait log, results at 1.4 s are missed)", () => {
  const h = timedPlay({ arriveMs: 1400, settings: { firstSearchWaitMs: 900 } });
  const res = h.resolver.resolve({ item: h.item });
  assert.equal(h.albumSearch()?.timeoutMs, 900);
  assert.ok(!h.logs.some((l) => l.includes("album search first answer")));
  assert.equal(res.pending, true);
  assert.ok(!h.calls.some((c) => c.kind === "release_files"));
});

test("a slow first step shrinks the wait so a listing can still start, never below 900", () => {
  const a = timedPlay({ arriveMs: 60_000, indexersMs: 1500 });
  a.resolver.resolve({ item: a.item });
  const t = a.albumSearch()!;
  assert.equal(t.timeoutMs, 4000 - t.at - 500, `search sent at ${t.at}`);
  assert.ok((t.timeoutMs ?? 0) < 3000 && (t.timeoutMs ?? 0) >= 900);
  const b = timedPlay({ arriveMs: 60_000, indexersMs: 2900 });
  b.resolver.resolve({ item: b.item });
  assert.equal(b.albumSearch()?.timeoutMs, 900);
});

test("a later call of the play keeps the short read (the long wait is for the first call only)", () => {
  const h = timedPlay({ arriveMs: 60_000 });
  h.resolver.resolve({ item: h.item });
  const before = h.calls.length;
  h.resolver.resolve({ item: h.item });
  const later = h.calls.slice(before).filter((c) => c.kind === "indexer_search" && (c.timeoutMs ?? 0) > 1);
  for (const c of later) assert.ok((c.timeoutMs ?? 0) <= 900, JSON.stringify(c));
});

/** F6 step 3: the album record offers a second copy from another source; a refused copy leaves the record for its track. */
function recordRelease(kind: "plugin" | "usenet", id: string, score: number, albumId = "al-9") {
  const tracks: Record<string, unknown> = {};
  for (const [i, t] of albumOf(albumId).tracks.entries()) tracks[t.id] = { fileIndex: i, file: `0${i + 1} - ${t.title}.flac`, fileHint: `0${i + 1} - ${t.title}.flac`, size: 25_000_000, mime: "audio/flac", confidence: 0.95 };
  return {
    releaseId: kind === "plugin" ? `plg:community.easynews-music:${id}` : `nzb:https://indexer.example/nzb/${id}`,
    sourceKind: kind, qualityTier: "flac", codec: "FLAC", mime: "audio/flac", label: `FLAC ${id}`, score,
    candidate: kind === "plugin" ? { title: id, pluginRelease: { plugin: "community.easynews-music", id } } : { title: id, nzbUrl: `https://indexer.example/nzb/${id}`, indexer: "NZBgeek" },
    tracks,
  };
}
function seedRecord(h: ReturnType<typeof setup>, releases: unknown[], extra: Record<string, unknown> = {}) {
  h.cache.set(albumCacheKey("al-9"), { albumId: "al-9", resolvedAt: T0, expiresAt: T0 + DAY, exhausted: true, resumes: 0, releases, ...extra } as never, DAY);
}
const ok = (q: SourceQuery) => ({ candidates: [{ ...(q.candidate as object), usenetCheck: { available: true, checked: 10, missing: 0 } }] });
const EASY = "plg:community.easynews-music:easy";
const NZB = "nzb:https://indexer.example/nzb/news";

test("F6: a record with an Easynews Music copy and a usenet copy answers both, the better first, never more than two", () => {
  const h = setup([], () => ({ candidates: [] }));
  seedRecord(h, [recordRelease("plugin", "easy", 100), recordRelease("plugin", "easy2", 98), recordRelease("usenet", "news", 90)]);
  const r = h.resolver.resolve({ item: h.items["al-9"] });
  assert.deepEqual(r.sources.map((s) => s.id), [EASY, NZB, "plg:community.easynews-music:easy2"], h.logs.join("\n"));
});

test("F6: a record whose copies all come from one source answers as before", () => {
  const h = setup([], () => ({ candidates: [] }));
  seedRecord(h, [recordRelease("plugin", "easy", 100), recordRelease("plugin", "easy2", 98), recordRelease("plugin", "easy3", 97)]);
  const r = h.resolver.resolve({ item: h.items["al-9"] });
  assert.equal(r.sources.length, 3);
});

test("F6: secondCopyFromOtherSource=false keeps every copy of the record and a refused copy in it", () => {
  const h = setup([], () => ({ candidates: [] }), { secondCopyFromOtherSource: false });
  seedRecord(h, [recordRelease("plugin", "easy", 100), recordRelease("plugin", "easy2", 98), recordRelease("usenet", "news", 90)]);
  const r = h.resolver.resolve({ item: h.items["al-9"] });
  assert.deepEqual(r.sources.map((s) => s.id), [EASY, "plg:community.easynews-music:easy2", NZB]);
  h.resolver.resolve({ item: h.items["al-9"], client: { exclude: [EASY], host_refused: [EASY] } });
  const rec = h.cache.get<{ releases: Array<{ releaseId: string; tracks: Record<string, unknown> }> }>(albumCacheKey("al-9"))!;
  assert.ok(rec.releases.find((x) => x.releaseId === EASY)!.tracks["al-9-tr-1"], "still in the record for the track");
});

test("F6: the host's refusal of the Easynews copy drops it from the record for that track; the usenet copy answers, other tracks keep both", () => {
  const h = setup([], () => ({ candidates: [] }));
  seedRecord(h, [recordRelease("plugin", "easy", 100), recordRelease("usenet", "news", 90)]);
  const r = h.resolver.resolve({ item: h.items["al-9"], client: { exclude: [EASY], host_refused: [EASY] } });
  assert.deepEqual(r.sources.map((s) => s.id), [NZB], h.logs.join("\n"));
  const rec = h.cache.get<{ releases: Array<{ releaseId: string; tracks: Record<string, unknown> }> }>(albumCacheKey("al-9"))!;
  const easy = rec.releases.find((x) => x.releaseId === EASY)!;
  assert.equal(easy.tracks["al-9-tr-1"], undefined);
  assert.ok(easy.tracks["al-9-tr-2"], "the album's other track still has it");
  // The next press with no exclusion no longer offers it to this track.
  const again = h.resolver.resolve({ item: h.items["al-9"] });
  assert.deepEqual(again.sources.map((s) => s.id), [NZB]);
});

test("F6: a record with only the refused copy goes the album path (the next ranked candidate is listed), not an empty answer", () => {
  const more = cand("Some.Band-Some.Album-2020-FLAC-next", "next");
  const h = setup([more], (q) => asListing(q, GOOD), {}, ok);
  seedRecord(h, [recordRelease("plugin", "easy", 100)], { exhausted: false, probedRefs: [EASY] });
  const press = () => h.resolver.resolve({ item: h.items["al-9"], client: { exclude: [EASY], host_refused: [EASY] } });
  let r = press();
  for (let i = 0; i < 14 && r.pending; i++) { h.advance(400); r = press(); }
  assert.deepEqual(r.sources.map((s) => s.id), ["nzb:https://indexer.example/nzb/next"], h.logs.join("\n"));
  assert.ok(h.calls.some((c) => c.kind === "release_files"), "the next candidate was listed");
});
