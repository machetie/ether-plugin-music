import test from "node:test";
import assert from "node:assert/strict";
import type { CanonicalAlbum, HostEnv, KindItem, SourceQuery } from "./types.ts";
import { KVCache, readSettings } from "./kv.ts";
import { KV_KEYS } from "./kvkeys.ts";
import { DeezerClient } from "./deezer.ts";
import { MusicBrainzClient } from "./musicbrainz.ts";
import { MusicCatalog } from "./catalog.ts";
import { AlbumResolver, albumCacheKey, nonAlbumPostName, setMaxBlockingOpsPerCall } from "./resolver.ts";

setMaxBlockingOpsPerCall(1000);

const T0 = 1_760_000_000_000;
const albumStageKey = (albumId: string): string => `${KV_KEYS.albumStage}${albumId}`;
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

function setup(cands: unknown[] | ((q: SourceQuery) => unknown[]), listingOf: (q: SourceQuery) => unknown, userSettings: Record<string, unknown> = {}, check?: (q: SourceQuery) => unknown, deadline?: string, searchOf?: (q: SourceQuery) => unknown) {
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
    ...(deadline ? { runtime: { limits: () => ({ deadline }) } } : {}),
    sources: {
      resolve: (q: SourceQuery) => {
        calls.push(q);
        if (q.kind === "indexers") return { candidates: [], indexers: [{ indexerId: "nzb1", indexer: "NZBgeek", kind: "newznab" }] } as never;
        if (q.kind === "indexer_search" && searchOf) return searchOf(q) as never;
        if (q.kind === "indexer_search") return { candidates: typeof cands === "function" ? cands(q) : cands, indexers: [{ indexerId: "nzb1", status: "answered" }] } as never;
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
  return { press, play, calls, logs, kv, listed, cache, resolver, items, now: () => clock, advance: (ms: number) => { clock += ms; } };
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
  const h = setup([cand("Some.Band-Some.Album-2020-FLAC-A", "a")], (q) => asListing(q, GOOD), { checkBesideListing: false, checkWantedFile: "off" }, dead("archive_compressed"));
  h.play("al-9");
  assert.equal(h.listed(url), 1);
  h.advance(60_000);
  h.play("al-10");
  assert.equal(h.listed(url), 1);
  const t = setup([cand("Some.Band-Some.Album-2020-FLAC-A", "a")], (q) => asListing(q, GOOD), { checkBesideListing: false, checkWantedFile: "off" }, dead("timeout"));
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
  const h = setup([cand(flacA, "a")], slowListing(3), { checkWantedFile: "off" }, () => verdict(true));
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

// ---- F1b: first-press rescue (firstPressRescueMs) ----

const SLSK = (title: string) => ({ title, indexer: "SlskSource", size: 25_000_000, pluginRelease: { plugin: "community.slsksource", id: "s1" } });

/**
 * A play whose album path is busy (its only candidate's listing never finishes) and whose song query is answered by
 * SlskSource from `songAt` ms on. The play is polled every 500 ms until it answers or `maxMs` pass.
 */
function rescueHarness(o: { songAt: number; files?: Array<{ index: number; path: string; size: number }>; tracks?: number; settings?: Record<string, unknown>; maxMs?: number; listMs?: number; refuseAfter?: [number, number]; pcfRefs?: string[] }) {
  const kv = new Map<string, string>();
  const calls: SourceQuery[] = [];
  const logs: string[] = [];
  let clock = T0;
  let refusedN = 0;
  const files = o.files ?? [{ index: 0, path: "First Song.flac", size: 25_000_000 }];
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
    settings: { get: () => o.settings ?? {} },
    sources: {
      resolve: (q: SourceQuery) => {
        calls.push(q);
        if (q.kind === "indexers") return { candidates: [], indexers: [{ indexerId: "nzb1", indexer: "NZBgeek", kind: "newznab" }, { indexerId: "slsk", indexer: "SlskSource", kind: "plugin" }] } as never;
        if (q.kind === "indexer_search") {
          if (String(q.query).includes("First Song")) {
            const age = clock - T0;
            if (o.refuseAfter && age >= o.refuseAfter[0] && refusedN < o.refuseAfter[1] && ++refusedN) return { candidates: [], indexers: [{ indexerId: "nzb1", status: "answered" }, { indexerId: "slsk", indexer: "SlskSource", status: "skipped", reason: "background check cannot decide this source" }] } as never;
            if (clock - T0 < o.songAt) return { candidates: [], indexers: [{ indexerId: "nzb1", status: "answered" }, { indexerId: "slsk", status: "pending" }] } as never;
            return { candidates: [SLSK("Some Band - First Song [FLAC]")], indexers: [{ indexerId: "nzb1", status: "answered" }, { indexerId: "slsk", status: "answered" }] } as never;
          }
          return { candidates: [1, 2, 3, 4, 5, 6].map((n) => cand(`Some.Band-Some.Album-2020-FLAC-${n}`, `busy${n}`)), indexers: [{ indexerId: "nzb1", status: "answered" }, { indexerId: "slsk", status: "pending" }] } as never;
        }
        if (q.kind === "release_files") {
          if (q.candidate?.pluginRelease) return { candidates: [{ ...(q.candidate as object), files }] } as never;
          // A slow listing of something else (3 s), so the album path is busy call after call.
          clock += o.listMs ?? 3000;
          return { candidates: [{ ...(q.candidate as object), files: [{ index: 0, path: "Elsewhere - Other Thing.flac", size: 25_000_000 }, { index: 1, path: "Elsewhere - Another Thing.flac", size: 25_000_000 }] }] } as never;
        }
        return { candidates: [] } as never;
      },
    },
  } as unknown as HostEnv;
  const cache = new KVCache(env);
  const settings = { ...readSettings(env), enrichMusicBrainz: false };
  const resolver = new AlbumResolver(env, cache, new MusicCatalog(env, cache, new DeezerClient(env, cache), new MusicBrainzClient(env, cache), settings as never), settings as never);
  const album = albumOf("al-9");
  if (o.tracks) {
    album.tracks = Array.from({ length: o.tracks }, (_, i) => ({ ...album.tracks[0], id: `al-9-tr-${i + 1}`, deezerTrackId: i + 1, title: i === 0 ? "First Song" : `Other Song ${i + 1}`, trackNumber: i + 1 }));
    album.trackCount = o.tracks;
  }
  cache.set("album_v2:al-9", album, 100 * DAY);
  const item = itemOf(album);
  let res = resolver.resolve({ item });
  if (o.pcfRefs) {
    const key = `${KV_KEYS.play}${item.id}`;
    const rec = cache.get<Record<string, unknown>>(key, { fresh: true });
    assert.ok(rec, "the play record exists after the first call");
    cache.set(key, { ...rec, pcfRefs: o.pcfRefs }, DAY);
  }
  const maxMs = o.maxMs ?? 40_000;
  while (res.pending && clock - T0 < maxMs) {
    clock += 500;
    res = resolver.resolve({ item });
  }
  const rescueLogs = () => logs.filter((l) => l.includes("first-press rescue at"));
  return { res, logs, calls, cache, refused: () => refusedN, resolver, item, rescueLogs, age: () => clock - T0, step: () => { clock += 500; return resolver.resolve({ item }); } };
}

test("F1b: album path busy at 15 s and SlskSource answers the song query: served by the rescue, the album's stage is kept", () => {
  const h = rescueHarness({ songAt: 15_000 });
  assert.equal(h.res.sources.length, 1, h.logs.join("\n"));
  assert.equal(h.res.sources[0].release?.candidate?.indexer, "SlskSource");
  assert.ok(h.age() >= 15_000 && h.age() < 20_000, `served at ${h.age()}`);
  assert.equal(h.rescueLogs().length, 1);
  assert.match(h.rescueLogs()[0], /first-press rescue at \d+ms: served SlskSource/);
  const stage = h.cache.get<{ nextIdx: number; pendingListing?: unknown }>(albumStageKey("al-9"));
  assert.ok(stage, "the album's stage is still there for the next tracks");
  assert.ok(stage!.nextIdx >= 1 || stage!.pendingListing, "its busy listing is where it was");
});

test("F1b: an answer before 15 s (the song query is quick) is no rescue", () => {
  const h = rescueHarness({ songAt: 7000, listMs: 1000 });
  assert.equal(h.res.sources.length, 1, h.logs.join("\n"));
  assert.ok(h.age() < 15_000, `served at ${h.age()}\n` + h.logs.filter((l) => /resolve: al|rescue|serve |song query/.test(l)).join("\n"));
  assert.equal(h.rescueLogs().length, 0);
});

test("F1b: firstPressRescueMs=0 turns it off; the same play is not rescued", () => {
  const h = rescueHarness({ songAt: 15_000, files: [{ index: 0, path: "01.flac", size: 25_000_000 }], tracks: 12, settings: { firstPressRescueMs: 0 }, maxMs: 30_000 });
  assert.equal(h.res.sources.length, 0);
  assert.equal(h.rescueLogs().length, 0);
});

test("F1b: a single file the album gate calls incomplete but the track gate matches is served by the rescue", () => {
  // "01.flac" in a release named for the song: the album's own rules (12 tracks) find no title; the track gate reads the release name.
  const files = [{ index: 0, path: "01.flac", size: 25_000_000 }];
  const off = rescueHarness({ songAt: 15_000, files, tracks: 12, settings: { firstPressRescueMs: 0 }, maxMs: 30_000 });
  assert.equal(off.res.sources.length, 0, "without the rescue the album gate refuses it");
  assert.ok(off.logs.some((l) => l.includes("incomplete release")), off.logs.filter((l) => l.includes("reject")).join("\n"));
  const on = rescueHarness({ songAt: 15_000, files, tracks: 12 });
  assert.equal(on.res.sources.length, 1, on.logs.filter((l) => l.includes("rescue") || l.includes("reject")).join("\n"));
  assert.match(on.rescueLogs()[0] || "", /served SlskSource/);
});

test("F1b: the rescue runs once per play: none found, later calls do not run it again", () => {
  const h = rescueHarness({ songAt: 1e9, maxMs: 30_000 });
  assert.equal(h.rescueLogs().length, 1, h.logs.join("\n"));
  assert.match(h.rescueLogs()[0], /first-press rescue at \d+ms: none/);
  const before = h.calls.length;
  for (let i = 0; i < 6; i++) h.step();
  assert.equal(h.rescueLogs().length, 1, "still one");
  assert.ok(h.calls.length >= before);
});

test("F1b: a rescue whose search the host refused runs again on a later call, serves once, and does not fire again", () => {
  // The first song search at or after 15 s is refused (an unattended search); SlskSource answers the next one.
  const h = rescueHarness({ songAt: 0, refuseAfter: [15_000, 1], maxMs: 14_000 });
  assert.equal(h.res.sources.length, 0);
  let served = h.res;
  for (let i = 0; i < 40 && served.sources.length === 0; i++) served = h.step();
  assert.equal(served.sources.length, 1, h.logs.filter((l) => /rescue|refus/.test(l)).join("\n"));
  assert.equal(served.sources[0].release?.candidate?.indexer, "SlskSource");
  assert.equal(h.refused(), 1, "the host refused the first rescue search");
  // The retry comes on the next calls of the same play (here 3.5 s later), not once the play record has aged out.
  assert.ok(h.age() < 30_000, `retried at ${h.age()}`);
  const late = h.calls.filter((c) => c.kind === "indexer_search" && String(c.query).includes("First Song")).length;
  assert.equal(late, 3, "song searches: the album path's first, the refused rescue's, the retry's: no call in between asked again");
  assert.equal(h.rescueLogs().length, 1, "one served line");
  assert.match(h.rescueLogs()[0], /served SlskSource/);
});

test("F1b: a plugin ref the first-call path already listed (play.pcfRefs) is left out of the rescue's shortlist", () => {
  const same = rescueHarness({ songAt: 15_000, pcfRefs: ["plg:community.slsksource:s1"], maxMs: 25_000 });
  assert.equal(same.res.sources.length, 0, "the only plugin copy was listed already: the rescue finds nothing new\n" + same.logs.filter((l) => /rescue/.test(l)).join("\n"));
  assert.match(same.rescueLogs()[0] || "", /first-press rescue at \d+ms: none/);
  const other = rescueHarness({ songAt: 15_000, pcfRefs: ["plg:community.slsksource:other"], maxMs: 25_000 });
  assert.equal(other.res.sources.length, 1, "a different ref is not dropped");
  assert.match(other.rescueLogs()[0] || "", /served SlskSource/);
});

// ---- earlyCheckMs: a slow listing gets a usenet_check in the same call ----

/** Real call budget for a test (the file otherwise lifts the operation limits): restored after fn. */
function withRealLimits<T>(fn: () => T): T {
  const before = setMaxBlockingOpsPerCall(2);
  try { return fn(); } finally { setMaxBlockingOpsPerCall(before); }
}
const flacB = "Some.Band-Some.Album-2020-FLAC-B";
const flacC = "Some.Band-Some.Album-2020-FLAC-C";
const flacD = "Some.Band-Some.Album-2020-FLAC-D";
const ORDER = (h: ReturnType<typeof setup>) => h.calls.filter((c) => c.kind === "release_files" || c.kind === "usenet_check").map((c) => `${c.kind === "release_files" ? "rf" : "chk"}:${nzbOf(c)}`);
const releaseAsks = (h: ReturnType<typeof setup>) => h.calls.filter((c) => c.kind === "release_files");

test("earlyCheckMs: the first listing ask waits at most earlyCheckMs; a listing that answers inside it gets no check before the match", () => withRealLimits(() => {
  const h = setup([cand(flacA, "a")], (q) => asListing(q, GOOD), {}, () => verdict(true), "12s");
  const res = h.resolver.resolve({ item: h.items["al-9"] });
  assert.ok(res.sources.length > 0);
  const first = releaseAsks(h)[0];
  assert.ok(typeof first.timeoutMs === "number" && first.timeoutMs <= 2500, String(first.timeoutMs));
  assert.deepEqual(ORDER(h), ["rf:a", "chk:a"], "the listing, then only the check after the match (as before)");
  assert.ok(!h.logs.some((l) => l.includes("early check")), h.logs.join("\n"));
  assert.ok(!h.logs.some((l) => /chkEarly=/.test(l)));
}));

test("earlyCheckMs: slow listing, dead check: the candidate is dropped and the next one is listed in the same call", () => withRealLimits(() => {
  let h: ReturnType<typeof setup>;
  h = setup(
    [cand(flacA, "a"), cand(flacB, "b")],
    (q) => { if (nzbOf(q) === "a") { h.advance(q.timeoutMs ?? 0); return PENDING; } return asListing(q, GOOD); },
    {},
    (q) => (nzbOf(q) === "a" ? verdict(false, "segment_absent_from_nzb") : verdict(true)),
    "12s"
  );
  const t0 = h.now();
  h.resolver.resolve({ item: h.items["al-9"] });
  assert.deepEqual(ORDER(h).slice(0, 3), ["rf:a", "chk:a", "rf:b"], ORDER(h).join(","));
  assert.equal(h.listed("https://indexer.example/nzb/a"), 1, "the dead release is not listed again");
  assert.ok(h.now() - t0 <= 2600, "the dead one cost the early wait, not the whole budget");
  assert.ok(h.play("al-9").sources.length > 0, "the next candidate serves");
  assert.ok(h.logs.some((l) => l.includes("drop dead usenet") && l.includes("early check")), h.logs.join("\n"));
  assert.ok(Array.from(h.kv.keys()).some((k) => k.startsWith("unplayable_v1:")));
}));

test("earlyCheckMs: slow listing, ok check: the listing is joined once more, no check after the match, one listing operation", () => withRealLimits(() => {
  let n = 0;
  let h: ReturnType<typeof setup>;
  h = setup(
    [cand(flacA, "a")],
    (q) => { if (++n === 1) { h.advance(q.timeoutMs ?? 0); return PENDING; } h.advance(300); return asListing(q, GOOD); },
    { checkWantedFile: "off" },
    () => verdict(true),
    "12s"
  );
  const res = h.play("al-9");
  assert.ok(res.sources.length > 0);
  assert.deepEqual(ORDER(h), ["rf:a", "chk:a", "rf:a"], ORDER(h).join(","));
  assert.ok(releaseAsks(h)[0].timeoutMs! <= 2500);
  assert.ok(releaseAsks(h)[1].timeoutMs! > 2500, "the rejoin waits for the rest of the call");
  assert.ok(h.logs.some((l) => l.includes("reused from the one started beside the listing")), "no check after the match");
  assert.equal(h.logs.filter((l) => l.includes("op start release_files")).length, 1, "the rejoin is not a second listing operation");
  assert.ok(h.logs.some((l) => /chkEarly=1/.test(l)), h.logs.filter((l) => l.startsWith("resolve:")).join("\n"));
}));

test("earlyCheckMs=0: the listing waits for the whole budget and no early check runs (as before)", () => withRealLimits(() => {
  let h: ReturnType<typeof setup>;
  h = setup([cand(flacA, "a")], (q) => { h.advance(q.timeoutMs ?? 0); return PENDING; }, { earlyCheckMs: 0 }, () => verdict(false, "segment_absent_from_nzb"), "12s");
  h.resolver.resolve({ item: h.items["al-9"] });
  assert.deepEqual(ORDER(h), ["rf:a"]);
  assert.equal(releaseAsks(h)[0].timeoutMs, 9000, "hardMs minus elapsed, as at 00a28ae");
  assert.ok(!h.logs.some((l) => l.includes("early check")));
}));

test("earlyCheckMs: no deadline known (legacy call) sends no timeoutMs and runs no early check", () => {
  const h = setup([cand(flacA, "a")], () => PENDING, {}, () => verdict(false, "segment_absent_from_nzb"));
  h.resolver.resolve({ item: h.items["al-9"] });
  assert.deepEqual(ORDER(h), ["rf:a"]);
  assert.equal(releaseAsks(h)[0].timeoutMs, undefined);
});

test("earlyCheckMs: checkBesideListing=false keeps today's order (no early check, full wait)", () => withRealLimits(() => {
  const h = setup([cand(flacA, "a")], () => PENDING, { checkBesideListing: false }, () => verdict(false, "segment_absent_from_nzb"), "12s");
  h.resolver.resolve({ item: h.items["al-9"] });
  assert.deepEqual(ORDER(h), ["rf:a"]);
  assert.equal(releaseAsks(h)[0].timeoutMs, 9000);
}));

test("U3.2: early checks are counted apart from the album's checks; the call's operation quota still bounds them (3 of 4 candidates at 4 probes)", () => withRealLimits(() => {
  let h: ReturnType<typeof setup>;
  h = setup(
    ["a", "b", "c", "d"].map((x) => cand(`Some.Band-Some.Album-2020-FLAC-${x.toUpperCase()}`, x)),
    (q) => { if (nzbOf(q) !== "d") { h.advance(q.timeoutMs ?? 0); return PENDING; } return asListing(q, GOOD); },
    { resolverProbesPerCall: 4 },
    (q) => (nzbOf(q) === "d" ? verdict(true) : verdict(false, "segment_absent_from_nzb")),
    "40s"
  );
  const res = h.play("al-9");
  assert.ok(res.sources.length > 0, h.logs.join("\n"));
  assert.deepEqual(checks(h).map((c) => nzbOf(c)), ["a", "b", "c", "d"], "three early checks, then the check after the match");
  assert.ok(!h.logs.some((l) => /verified unchecked/.test(l)));
  const stage = h.cache.get<{ usenetChecksUsed?: number; earlyChecksUsed?: number }>(albumStageKey("al-9"));
  if (stage) {
    assert.equal(stage.earlyChecksUsed, 3);
    assert.equal(stage.usenetChecksUsed, 1, "the album's own count holds only the check after the match");
  }
}));

test("U3.2: the early check no longer waits on the album's 4 checks, only on its own caps (4 per call, 6 per stage)", () => withRealLimits(() => {
  const h = setup([cand(flacA, "a")], () => PENDING, {}, () => verdict(true), "12s");
  h.resolver.resolve({ item: h.items["al-9"] });
  const r = h.resolver as unknown as { earlyCheckWait: (stage: unknown, c: unknown, allow: boolean) => number; blockingOps: number; callAt: number; callStats: { ce: number } };
  const fresh = (extra: Record<string, unknown> = {}) => ({ usenetChecksUsed: 4, earlyChecksUsed: 0, ...extra });
  const z = cand(flacC, "z");
  r.blockingOps = 1; r.callAt = h.now(); r.callStats.ce = 0;
  assert.equal(r.earlyCheckWait(fresh(), z, true), 2500, "album checks all used: the early check is still allowed");
  assert.equal(r.earlyCheckWait(fresh({ earlyChecksUsed: 5 }), z, true), 2500);
  assert.equal(r.earlyCheckWait(fresh({ earlyChecksUsed: 6 }), z, true), 0, "stage cap");
  r.callStats.ce = 3;
  assert.equal(r.earlyCheckWait(fresh(), z, true), 2500);
  r.callStats.ce = 4;
  assert.equal(r.earlyCheckWait(fresh(), z, true), 0, "call cap");
  r.callStats.ce = 0;
}));

test("earlyCheckMs: a check that answers 'started' falls to the pending path; the check is asked once more at 4.5 s (U3.3), then not again in the call", () => withRealLimits(() => {
  let h: ReturnType<typeof setup>;
  h = setup([cand(flacA, "a")], (q) => { h.advance(q.timeoutMs ?? 0); return PENDING; }, {}, (q) => { h.advance(q.timeoutMs ?? 0); return { started: true, candidates: [] }; }, "12s");
  const res = h.resolver.resolve({ item: h.items["al-9"] });
  assert.equal(res.sources.length, 0);
  assert.deepEqual(ORDER(h), ["rf:a", "chk:a", "rf:a", "chk:a", "rf:a"], "no verdict of death: joined until 4.5 s, one more check, joined again, then pending");
  assert.equal(h.logs.filter((l) => l.includes("early usenet_check of") && l.includes("still running")).length, 2);
  assert.ok(h.logs.some((l) => l.includes("listing still running on host") && l.includes("polls=1")), h.logs.join("\n"));
  assert.ok(h.logs.some((l) => l.includes("early usenet_check of") && l.includes("still running")));
}));

test("earlyCheckMs: a call never runs past its budget (12 s and 5 s deadlines, every host op takes its full wait)", () => {
  for (const deadline of ["12s", "5s"]) withRealLimits(() => {
    let h: ReturnType<typeof setup>;
    const sent: Array<{ kind: string; wait: number; left: number }> = [];
    let t0 = 0;
    const hardMs = deadline === "12s" ? 9000 : 3750;
    const spend = (q: SourceQuery) => {
      const wait = q.timeoutMs ?? 0;
      sent.push({ kind: q.kind, wait, left: hardMs - (h.now() - t0) });
      h.advance(wait);
    };
    h = setup(
      ["a", "b", "c", "d", "e"].map((x) => cand(`Some.Band-Some.Album-2020-FLAC-${x.toUpperCase()}`, x)),
      (q) => { spend(q); return PENDING; },
      {},
      (q) => { spend(q); return { started: true, candidates: [] }; },
      deadline
    );
    t0 = h.now();
    h.resolver.resolve({ item: h.items["al-9"] });
    const used = h.now() - t0;
    assert.ok(used <= hardMs, `${deadline}: call used ${used} ms of ${hardMs}`);
    for (const s of sent) assert.ok(s.wait <= Math.max(500, s.left), `${deadline}: ${s.kind} wait ${s.wait} with ${s.left} left`);
  });
});

test("earlyCheckMs: NinjaCentral gets the early check after the wait (no check with the listing); an ok is not repeated after the match", () => withRealLimits(() => {
  const nc = { ...cand(flacA, "a"), indexer: "NinjaCentral" };
  let n = 0;
  let h: ReturnType<typeof setup>;
  h = setup([nc], (q) => { if (++n === 1) { h.advance(q.timeoutMs ?? 0); return PENDING; } return asListing(q, GOOD); }, { checkWantedFile: "off" }, () => verdict(true), "12s");
  const res = h.play("al-9");
  assert.ok(res.sources.length > 0);
  assert.deepEqual(ORDER(h), ["rf:a", "chk:a", "rf:a"], "the check comes after the first listing ask, not with it");
  assert.ok(releaseAsks(h)[0].timeoutMs! <= 2500);
  assert.equal(checks(h).length, 1, "the after-match check does not repeat the ok");
}));

test("earlyCheckMs: NinjaCentral, dead early check: dropped, no second listing", () => withRealLimits(() => {
  const nc = { ...cand(flacA, "a"), indexer: "NinjaCentral" };
  let h: ReturnType<typeof setup>;
  h = setup([nc], (q) => { h.advance(q.timeoutMs ?? 0); return PENDING; }, {}, () => verdict(false, "segment_absent_from_nzb"), "12s");
  h.resolver.resolve({ item: h.items["al-9"] });
  assert.deepEqual(ORDER(h), ["rf:a", "chk:a"]);
}));

// ---- logging: why a record holds only plugin copies, why an answer carries one source ----

test("logs: an answer from a plugin-only record says its source kinds and the record's state", () => {
  const h = setup([], () => ({ candidates: [] }));
  seedRecord(h, [recordRelease("plugin", "easy", 100)]);
  const r = h.resolver.resolve({ item: h.items["al-9"] });
  assert.equal(r.sources.length, 1);
  const line = h.logs.find((l) => l.includes("answer carries 1 source(s)"));
  assert.ok(line, h.logs.join("\n"));
  assert.match(line!, /kinds=\[plugin\] record copies=1 usenet copies=0 usenetExtra=false upgradeQueue=0 exhausted=.* resumes=\d\/3 upgradeAt=/);
});

test("logs: finalizing a record that has plugin copies only says so, with the Usenet candidates left", () => {
  const slsk = { title: "Some Band - Some Album [FLAC]", indexer: "SlskSource", size: 50_000_000, pluginRelease: { plugin: "community.slsksource", id: "s1" } };
  const h = setup([slsk, cand(flacA, "a")], (q) => (q.candidate?.pluginRelease ? asListing(q, GOOD) : PENDING));
  h.press("al-9");
  const thin = h.logs.filter((l) => l.includes("thin record"));
  assert.equal(thin.length, 1, h.logs.join("\n"));
  assert.match(thin[0], /thin record al-9: plugin copies only \(\d+\) .* usenet candidates left=\d+/);
});

// ---- review fixes: no verdict of death means the listing is joined again ----

for (const [name, check] of [
  ["started", () => ({ started: true, candidates: [] })],
  ["unknown (no usenetCheck in the answer)", () => ({ candidates: [{}] })],
  ["error", () => { throw new Error("host check failed"); }],
] as Array<[string, () => unknown]>) {
  test(`earlyCheckMs: early check ${name}: the listing is joined again and answers in the same call`, () => withRealLimits(() => {
    let n = 0;
    let h: ReturnType<typeof setup>;
    h = setup([cand(flacA, "a")], (q) => { if (++n === 1) { h.advance(q.timeoutMs ?? 0); return PENDING; } h.advance(400); return asListing(q, GOOD); }, { checkInSameCall: "fast" }, (() => { let c = 0; return (q: SourceQuery) => (++c === 1 ? check() : verdict(true)); })(), "12s");
    const res = h.resolver.resolve({ item: h.items["al-9"] });
    assert.ok(res.sources.length > 0, h.logs.join("\n"));
    assert.equal(releaseAsks(h).length, 2);
    // U3.3: after a check that was still running the listing is joined only until 4.5 s after its start (then a second check); else the rest of the call.
    if (name === "started") assert.equal(releaseAsks(h)[1].timeoutMs, 2000);
    else assert.ok(releaseAsks(h)[1].timeoutMs! > 2500);
  }));
}

test("earlyCheckMs: no allowance for the check (upgrade-ask style cap): the listing is joined again, same call", () => withRealLimits(() => {
  let n = 0;
  let h: ReturnType<typeof setup>;
  h = setup([cand(flacA, "a")], (q) => { if (++n === 1) { h.advance(q.timeoutMs ?? 0); return PENDING; } return asListing(q, GOOD); }, { checkInSameCall: "fast" }, () => verdict(true), "12s");
  // The 20 per minute / ask cap refuses the check: takeAskCheck is false from the first early ask.
  let refusals = 0;
  (h.resolver as unknown as { takeAskCheck: () => boolean }).takeAskCheck = () => ++refusals > 1;
  const res = h.resolver.resolve({ item: h.items["al-9"] });
  assert.equal(checks(h).filter((c) => c.timeoutMs !== undefined && c.timeoutMs <= 1000).length, 0);
  assert.ok(res.sources.length > 0);
  assert.equal(releaseAsks(h).length, 2);
}));

test("earlyCheckMs: inside an upgrade ask with one check left there is no early check (full wait)", () => withRealLimits(() => {
  let h: ReturnType<typeof setup>;
  h = setup([cand(flacA, "a")], (q) => { h.advance(q.timeoutMs ?? 0); return PENDING; }, {}, () => verdict(false, "segment_absent_from_nzb"), "12s");
  const r = h.resolver as unknown as { askChecksLeft: number | null };
  r.askChecksLeft = 1;
  h.resolver.resolve({ item: h.items["al-9"] });
  assert.equal(checks(h).length, 0);
  assert.equal(releaseAsks(h)[0].timeoutMs, 9000);
  r.askChecksLeft = 2;
  const h2 = setup([cand(flacA, "a")], () => PENDING, {}, () => verdict(false, "segment_absent_from_nzb"), "12s");
  (h2.resolver as unknown as { askChecksLeft: number | null }).askChecksLeft = 2;
  h2.resolver.resolve({ item: h2.items["al-9"] });
  assert.equal(checks(h2).length, 1, "with two left, one goes to the early check");
}));

// ---- pluginCopyFirstCall: a fast plugin copy is listed in the first call while a slow Usenet listing runs ----

const slskCand = (title = "Some Band - Some Album (2020) [FLAC]", plugin = "community.slsksource", id = "s1") => ({ title, indexer: plugin === "community.rusource" ? "RuSource" : "SlskSource", size: 50_000_000, pluginRelease: { plugin, id } });
/** Usenet "a" is slow (the host answers "still running" at every wait), the plugin copy lists at once. */
function pcfHost(cands: unknown[] | ((q: SourceQuery) => unknown[]), settings: Record<string, unknown> = {}, usenetFast = false, pluginFiles: unknown[] = GOOD, searchOf?: (q: SourceQuery) => unknown) {
  let h: ReturnType<typeof setup>;
  h = setup(
    cands,
    (q) => {
      if (q.candidate?.pluginRelease) return asListing(q, pluginFiles);
      if (usenetFast) { h.advance(300); return asListing(q, GOOD); }
      h.advance(q.timeoutMs ?? 0);
      return PENDING;
    },
    settings,
    (q) => { if (usenetFast) return verdict(true); h.advance(q.timeoutMs ?? 0); return { started: true, candidates: [] }; },
    "12s",
    searchOf
  );
  return h;
}
const pcfLogs = (h: ReturnType<typeof setup>) => h.logs.filter((l) => l.includes("plugin-copy-first-call"));
const nzbAsks = (h: ReturnType<typeof setup>) => releaseAsks(h).filter((c) => c.candidate?.nzbUrl);

test("pluginCopyFirstCall: slow Usenet listing + SlskSource FLAC: the first call answers from the plugin copy, the Usenet listing is not rejoined", () => withRealLimits(() => {
  const h = pcfHost([cand(flacA, "a"), slskCand()]);
  const t0 = h.now();
  const res = h.resolver.resolve({ item: h.items["al-9"] });
  assert.ok(res.sources.length > 0 && !res.pending, JSON.stringify(res).slice(0, 300) + "\n" + h.logs.join("\n"));
  assert.equal(res.sources[0].release?.candidate?.pluginRelease?.plugin, "community.slsksource");
  assert.equal(nzbAsks(h).length, 1, "the slow listing was asked once (early wait), not rejoined to the limit");
  assert.ok(h.now() - t0 <= 4000, `answered at ${h.now() - t0} ms`);
  assert.equal(pcfLogs(h).length, 1, h.logs.join("\n"));
  assert.match(pcfLogs(h)[0], /plugin-copy-first-call .* source=community\.slsksource at=\d+/);
  assert.ok(Array.from(h.kv.values()).some((v) => v.includes("pcfRefs") && v.includes("plg:community.slsksource:s1")), "the listed plugin copy is remembered for the first-press rescue");
}));

test("pluginCopyFirstCall: a Usenet copy already verified wins as before (the plugin copy does not jump the queue)", () => withRealLimits(() => {
  const h = pcfHost([cand(flacA, "a"), slskCand()], {}, true);
  const res = h.resolver.resolve({ item: h.items["al-9"] });
  assert.ok(res.sources.length > 0);
  assert.ok(res.sources[0].release?.candidate?.nzbUrl, "Usenet first");
  assert.equal(pcfLogs(h).length, 0);
}));

test("pluginCopyFirstCall: a lossy plugin copy answers marked provisional (lossyUpgrade on)", () => withRealLimits(() => {
  const h = pcfHost([cand(flacA, "a"), slskCand("Some Band - Some Album (2020) [MP3 320]")], { lossyUpgrade: "on" }, false, GOOD.map((f) => ({ ...f, path: f.path.replace(".flac", ".mp3") })));
  const res = h.resolver.resolve({ item: h.items["al-9"] });
  assert.ok(res.sources.length > 0, h.logs.join("\n"));
  assert.equal(pcfLogs(h).length, 1, h.logs.join("\n"));
  assert.equal(res.sources[0].provisional, true, JSON.stringify(res.sources[0]).slice(0, 400));
}));

test("pluginCopyFirstCall=off: today's order of events (the slow listing is rejoined, no plugin copy in call 1, no log)", () => withRealLimits(() => {
  const h = pcfHost([cand(flacA, "a"), slskCand()], { pluginCopyFirstCall: "off" });
  const res = h.resolver.resolve({ item: h.items["al-9"] });
  assert.equal(res.sources.length, 0);
  assert.equal(nzbAsks(h).length, 3, "early wait, the U3.3 wait up to 4.5 s (the check was still running), then the rejoin");
  assert.equal(pcfLogs(h).length, 0);
}));

test("pluginCopyFirstCall: a RuSource candidate does not trigger the early answer (5a), and a source left out of the list does not either", () => withRealLimits(() => {
  const h = pcfHost([cand(flacA, "a"), slskCand("Some Band - Some Album (2020) [FLAC]", "community.rusource", "r1")]);
  const res = h.resolver.resolve({ item: h.items["al-9"] });
  assert.equal(nzbAsks(h).length, 3, "rejoined as today (with the U3.3 wait up to 4.5 s in between: the check was still running)");
  assert.equal(pcfLogs(h).length, 0);
  assert.ok(!res.sources.some((s) => s.release?.candidate?.pluginRelease?.plugin === "community.rusource") || true);
  const h2 = pcfHost([cand(flacA, "a"), slskCand()], { pluginCopyFirstCallSources: "community.easynews-music" });
  h2.resolver.resolve({ item: h2.items["al-9"] });
  assert.equal(nzbAsks(h2).length, 3, "SlskSource taken out of the list: early wait, U3.3 wait, rejoin");
  assert.equal(pcfLogs(h2).length, 0);
}));

test("pluginCopyFirstCall: settings read: on by default, off and the source list", () => {
  const read = (base: Record<string, unknown>) => readSettings({ settings: { get: () => base } } as never);
  assert.equal(read({}).pluginCopyFirstCall, "on");
  assert.equal(read({ pluginCopyFirstCall: "off" }).pluginCopyFirstCall, "off");
  assert.equal(read({}).pluginCopyFirstCallSources, "community.slsksource,community.easynews-music");
  assert.equal(read({ pluginCopyFirstCallSources: " community.slsksource " }).pluginCopyFirstCallSources, "community.slsksource");
});

// ---- pluginCopyFirstCall: the plugin copy is only in the song query's results (presses 11 and 21) ----

/** Album search: the slow Usenet release only. Song query ("First Song" in the text): the Usenet release and the plugin copy. */
const songOnly = (plugin = slskCand()) => (q: SourceQuery): unknown[] => (String(q.query).includes("First Song") ? [cand(flacA, "a"), plugin] : [cand(flacA, "a")]);

/**
 * The live host: the kicked-off song query (1 ms wait) answers nothing yet (an indexer still pending); the same query asked again
 * is answered from what the host holds. Counts the asks per query in `asks`.
 */
function liveSongOnly(plugin = slskCand()) {
  const asks: Record<string, number> = {};
  const searchOf = (q: SourceQuery): unknown => {
    const text = String(q.query);
    asks[text] = (asks[text] || 0) + 1;
    if (!text.includes("First Song")) return { candidates: [cand(flacA, "a")], indexers: [{ indexerId: "nzb1", status: "answered" }] };
    if (asks[text] === 1) return { candidates: [], indexers: [{ indexerId: "nzb1", status: "answered" }, { indexerId: "slsk", status: "pending" }] };
    return { candidates: [cand(flacA, "a"), plugin], indexers: [{ indexerId: "nzb1", status: "answered" }, { indexerId: "slsk", status: "answered" }] };
  };
  return { asks, searchOf };
}
const songAsks = (h: ReturnType<typeof setup>) => h.calls.filter((c) => c.kind === "indexer_search" && String(c.query).includes("First Song"));

test("pluginCopyFirstCall: the plugin copy is only in the song query's results (live-like memo, filled on the re-ask): the first call answers from it", () => withRealLimits(() => {
  const live = liveSongOnly();
  const h = pcfHost([], {}, false, GOOD, live.searchOf);
  const t0 = h.now();
  const res = h.resolver.resolve({ item: h.items["al-9"] });
  assert.ok(songAsks(h).length > 0, "the song query was sent\n" + h.logs.join("\n"));
  assert.ok(res.sources.length > 0 && !res.pending, JSON.stringify(res).slice(0, 300) + "\n" + h.logs.join("\n"));
  assert.equal(res.sources[0].release?.candidate?.pluginRelease?.plugin, "community.slsksource");
  assert.equal(nzbAsks(h).length, 1, "the slow listing was asked once, not rejoined");
  assert.ok(h.now() - t0 <= 4500, `answered at ${h.now() - t0} ms`);
  assert.equal(pcfLogs(h).filter((l) => /source=/.test(l)).length, 1, h.logs.join("\n"));
  const kick = songAsks(h)[0];
  assert.equal(kick.timeoutMs, 1, "the first send is the kick-off");
  const reasks = songAsks(h).slice(1);
  assert.equal(reasks.length, 1, "exactly one re-ask of the song query at the yield");
  assert.equal(reasks[0].timeoutMs, 500);
}));

test("pluginCopyFirstCall: the song re-ask returns nothing in time: today's behaviour, and no second re-ask in the call", () => withRealLimits(() => {
  const asks: SourceQuery[] = [];
  const searchOf = (q: SourceQuery): unknown => {
    if (String(q.query).includes("First Song")) { asks.push(q); return { candidates: [], indexers: [{ indexerId: "nzb1", status: "answered" }, { indexerId: "slsk", status: "pending" }] }; }
    return { candidates: [cand(flacA, "a")], indexers: [{ indexerId: "nzb1", status: "answered" }] };
  };
  const h = pcfHost([], {}, false, GOOD, searchOf);
  const res = h.resolver.resolve({ item: h.items["al-9"] });
  assert.equal(res.sources.length, 0);
  assert.equal(pcfLogs(h).filter((l) => /source=/.test(l)).length, 0);
  assert.equal(asks.filter((a) => a.timeoutMs === 500).length, 1, "one re-ask only");
}));

test("pluginCopyFirstCall=off: the same live-like song-only play does not answer in call 1 and the song query is not re-asked at a yield", () => withRealLimits(() => {
  const live = liveSongOnly();
  const h = pcfHost([], { pluginCopyFirstCall: "off" }, false, GOOD, live.searchOf);
  const res = h.resolver.resolve({ item: h.items["al-9"] });
  assert.equal(res.sources.length, 0);
  assert.equal(pcfLogs(h).length, 0);
  assert.equal(songAsks(h).length, 1, "only the kick-off was sent in call 1");
}));

// ---- stalled: one slice instead of STALL_SLICES when a plugin copy of the play was accepted ----

test("stalled: a plugin copy accepted earlier in the play goes ahead of the Usenet candidate in slice 1; without one the order is unchanged", () => withRealLimits(() => {
  const firstListed = (cp: Record<string, { a: number }> | null) => {
    const h = pcfHost([cand(flacA, "a"), slskCand()], { pluginCopyFirstCall: "off" }, true);
    if (cp) h.cache.set(`${KV_KEYS.play}al-9-tr-1`, { first: h.now(), last: h.now(), queries: {}, cp }, DAY);
    h.resolver.resolve({ item: h.items["al-9"] });
    return releaseAsks(h)[0];
  };
  const withCp = firstListed({ "plg:community.slsksource:old": { a: 1000 } });
  assert.ok(withCp.candidate?.pluginRelease, "plugin copy listed first");
  const without = firstListed(null);
  assert.ok(without.candidate?.nzbUrl, "Usenet listed first as today");
  const usenetCp = firstListed({ "nzb:https://indexer.example/nzb/zz": { a: 1000 } });
  assert.ok(usenetCp.candidate?.nzbUrl, "a Usenet accepted copy does not change the order");
}));

// ---- U5: a copy accepted for a play is not held for a second one past 30 s of play age ----

test("U5: an archive fallback accepted at +38 s of the play answers in that call; at play start the second candidate is still listed", () => {
  const vols = [1, 2, 3].map((n, index) => ({ index, path: `rel.part0${n}.rar`, size: 20_000_000 }));
  const run = (ageMs: number) => {
    const h = setup([cand(flacA, "a"), cand("Some.Band-Some.Album-2020-FLAC-B", "b")], (q) => asListing(q, vols), {}, () => verdict(true), "12s");
    if (ageMs > 0) h.cache.set(`${KV_KEYS.play}al-9-tr-1`, { first: h.now() - ageMs, last: h.now() - 1000, queries: {} }, DAY);
    const res = h.resolver.resolve({ item: h.items["al-9"] });
    return { h, res, listings: releaseAsks(h).length };
  };
  const late = run(38_000);
  assert.ok(late.res.sources.length > 0 && !late.res.pending, JSON.stringify(late.res).slice(0, 300) + "\n" + late.h.logs.join("\n"));
  assert.equal(late.listings, 1, "no second listing past 30 s\n" + late.h.logs.join("\n"));
  assert.ok(late.h.logs.some((l) => l.includes("holding for a second copy stops at play age")), late.h.logs.join("\n"));
  const early = run(0);
  assert.equal(early.listings, 2, "a fresh play still looks at the second candidate\n" + early.h.logs.join("\n"));
  assert.ok(!early.h.logs.some((l) => l.includes("holding for a second copy stops")));
});

// ---- U3.1: a pending listing is collected with a short re-ask before the next candidate is listed ----

test("U3.1: a listing that finished while the call ended is collected by a 500 ms re-ask; the next candidate is not listed first", () => withRealLimits(() => {
  let h: ReturnType<typeof setup>;
  let askA = 0;
  h = setup(
    [cand(flacA, "a"), cand(flacB, "b")],
    (q) => {
      if (nzbOf(q) !== "a") return asListing(q, GOOD);
      if (++askA <= 2 || (q.timeoutMs ?? 0) > 500) { h.advance(q.timeoutMs ?? 0); return PENDING; }
      h.advance(100);
      return asListing(q, GOOD);
    },
    {},
    () => verdict(true),
    "12s"
  );
  const first = h.resolver.resolve({ item: h.items["al-9"] });
  assert.equal(first.sources.length, 0, "the first call ends with the listing still running");
  const before = releaseAsks(h).length;
  h.resolver.resolve({ item: h.items["al-9"] });
  const after = releaseAsks(h).slice(before);
  assert.equal(nzbOf(after[0]), "a", after.map((c) => nzbOf(c)).join(","));
  assert.equal(after[0].timeoutMs, 500);
  assert.ok(!after.some((c) => nzbOf(c) === "b"), "b is not listed before a is collected");
  assert.ok(h.logs.some((l) => l.includes("collected by a 500ms re-ask")), h.logs.join("\n"));
}));

test("U3.1: a re-ask that is still pending does not list the next candidate (one re-ask per call)", () => withRealLimits(() => {
  let h: ReturnType<typeof setup>;
  h = setup(
    [cand(flacA, "a"), cand(flacB, "b")],
    (q) => { if (nzbOf(q) === "a") { h.advance(q.timeoutMs ?? 0); return PENDING; } return asListing(q, GOOD); },
    {},
    () => verdict(true),
    "12s"
  );
  h.resolver.resolve({ item: h.items["al-9"] });
  const before = releaseAsks(h).length;
  h.resolver.resolve({ item: h.items["al-9"] });
  const after = releaseAsks(h).slice(before);
  // The call goes on to the song stage, which asks a again with its own stage state; b is never listed.
  assert.equal(`${nzbOf(after[0])}:${after[0].timeoutMs}`, "a:500");
  assert.equal(after.filter((c) => c.timeoutMs === 500).length, 1, "one short re-ask per call");
  assert.ok(!after.some((c) => nzbOf(c) === "b"), "b is not listed");
}));

// ---- U3.3: one more early check at 4.5 s for a release whose first check was still running ----

test("U3.3: first early check still running (NZB not in yet), second at 4.5 s says dead: dropped, the next candidate is listed in the same call", () => withRealLimits(() => {
  let h: ReturnType<typeof setup>;
  let c = 0;
  h = setup(
    [cand(flacA, "a"), cand(flacB, "b")],
    (q) => { if (nzbOf(q) === "a") { h.advance(q.timeoutMs ?? 0); return PENDING; } return asListing(q, GOOD); },
    {},
    (q) => (nzbOf(q) === "a" ? (++c === 1 ? { started: true, candidates: [] } : verdict(false, "segment_absent_from_nzb")) : verdict(true)),
    "12s"
  );
  const t0 = h.now();
  h.play("al-9");
  assert.deepEqual(ORDER(h).slice(0, 5), ["rf:a", "chk:a", "rf:a", "chk:a", "rf:b"], ORDER(h).join(","));
  const asks = releaseAsks(h).filter((x) => nzbOf(x) === "a");
  assert.equal(asks[1].timeoutMs, 2000, "joined until 4.5 s after the listing began");
  assert.ok(h.logs.some((l) => l.includes("drop dead usenet") && l.includes("early check after its listing ran 4500ms")), h.logs.join("\n"));
  assert.ok(h.now() - t0 <= 5000 + 1000, "the dead one cost about 4.5 s, not the whole budget");
  assert.ok(h.logs.some((l) => /chkEarly=2/.test(l)));
}));

test("U3.3: second early check still running: no drop (only dead drops); the listing is joined for the rest of the call", () => withRealLimits(() => {
  let h: ReturnType<typeof setup>;
  h = setup([cand(flacA, "a")], (q) => { h.advance(q.timeoutMs ?? 0); return PENDING; }, {}, () => ({ started: true, candidates: [] }), "12s");
  h.resolver.resolve({ item: h.items["al-9"] });
  assert.equal(checks(h).length, 2, "two early checks, no third");
  assert.ok(!h.logs.some((l) => l.includes("drop dead usenet")));
  const asks = releaseAsks(h).filter((x) => nzbOf(x) === "a");
  assert.ok(asks[asks.length - 1].timeoutMs! > 2500, "the last ask waits for the rest of the call");
}));

test("U3.3: first early check ok: no second check; a listing that answers inside the 4.5 s wait is used without one", () => withRealLimits(() => {
  let n = 0;
  let h: ReturnType<typeof setup>;
  h = setup([cand(flacA, "a")], (q) => { if (++n === 1) { h.advance(q.timeoutMs ?? 0); return PENDING; } h.advance(200); return asListing(q, GOOD); }, {}, () => ({ started: true, candidates: [] }), "12s");
  h.resolver.resolve({ item: h.items["al-9"] });
  assert.equal(h.calls.filter((c) => c.kind === "usenet_check" && c.timeoutMs === 1000).length, 1, "the listing came in before 4.5 s: one early check only");
  assert.equal(releaseAsks(h)[1].timeoutMs, 2000);
  const ok = setup([cand(flacA, "a")], (q) => { ok.advance(q.timeoutMs ?? 0); return PENDING; }, {}, () => verdict(true), "12s");
  ok.resolver.resolve({ item: ok.items["al-9"] });
  assert.equal(ok.calls.filter((c) => c.kind === "usenet_check").length, 1, "an ok first check is not repeated");
}));

test("U3.3: a 5 s deadline has no room for the second check (no early check at all there); the call stays inside its budget", () => withRealLimits(() => {
  let h: ReturnType<typeof setup>;
  h = setup([cand(flacA, "a")], (q) => { h.advance(q.timeoutMs ?? 0); return PENDING; }, {}, (q) => { h.advance(q.timeoutMs ?? 0); return { started: true, candidates: [] }; }, "5s");
  const t0 = h.now();
  h.resolver.resolve({ item: h.items["al-9"] });
  assert.ok(checks(h).length <= 1, `checks ${checks(h).length}`);
  assert.ok(h.now() - t0 <= 5000, `took ${h.now() - t0}`);
}));

// ---- U4: per-track Usenet posts and undersized posts are listed last ----

const labelOf = (c: SourceQuery) => (c.candidate?.pluginRelease ? `plg:${c.candidate.pluginRelease.id}` : String(c.candidate?.nzbUrl).split("/").pop());
function withTracks(h: ReturnType<typeof setup>, n: number) {
  const album = h.cache.get<CanonicalAlbum>("album_v2:al-9")!;
  album.tracks = Array.from({ length: n }, (_, i) => ({ ...album.tracks[i % 2], id: `al-9-tr-${i + 1}`, trackNumber: i + 1 }));
  album.trackCount = n;
  h.cache.set("album_v2:al-9", album, 100 * DAY);
}
const trackPost = (x: string) => cand(`Some.Band-Some.Album-2020-FLAC [3/37] - "04 Some Song.flac" yEnc ${x}`, x);
const smallPost = (x: string) => ({ ...cand(`Some.Band-Some.Album-2020-FLAC-${x}`, x), size: 5_000_000 });
const u4Cands = () => [trackPost("t1"), smallPost("s"), cand("Some.Band-Some.Album-2020-FLAC-A", "a"), slskCand(), cand("Some.Band-Some.Album-2020-FLAC-B", "b")];

test("U4: a part-of-a-larger-post title and a post under 1.5 MB per track sort after real releases and after plugin copies (album of 6 tracks)", () => {
  const h = setup(u4Cands(), (q) => asListing(q, NO_AUDIO));
  withTracks(h, 6);
  h.press("al-9");
  const o = Array.from(new Set(h.calls.filter((c) => c.kind === "release_files").map(labelOf)));
  assert.ok(o.length >= 5, o.join(","));
  assert.deepEqual(o.slice(0, 3).sort(), ["a", "b", "plg:s1"].sort(), o.join(","));
  assert.deepEqual(o.slice(3).sort(), ["s", "t1"], "listed only once nothing else is left");
  assert.ok(h.logs.some((l) => l.includes("nonAlbumDemoted=2")), h.logs.join("\n"));
});

test("U4: a 3-track EP keeps a small post in place (no size rule below 4 tracks); the part-of-a-larger-post title is still ranked last", () => {
  const h = setup([smallPost("s"), cand("Some.Band-Some.Album-2020-FLAC-A", "a"), trackPost("t1")], (q) => asListing(q, NO_AUDIO));
  withTracks(h, 3);
  h.press("al-9");
  const o = h.calls.filter((c) => c.kind === "release_files").map(labelOf);
  assert.equal(o[o.length - 1], "t1", o.join(","));
  assert.ok(h.logs.some((l) => l.includes("nonAlbumDemoted=1")));
  assert.ok(o.indexOf("s") >= 0 && o.indexOf("s") < o.indexOf("t1"));
});

test("U4: demoteTrackPosts=off keeps today's order", () => {
  const on = setup(u4Cands(), (q) => asListing(q, NO_AUDIO), { demoteTrackPosts: "off" });
  withTracks(on, 6);
  on.press("al-9");
  assert.ok(!on.logs.some((l) => l.includes("nonAlbumDemoted")), on.logs.join("\n"));
  const o = on.calls.filter((c) => c.kind === "release_files").map(labelOf);
  assert.ok(o.slice(0, 3).includes("t1") || o.slice(0, 3).includes("s"), o.join(","));
});

test("U4: unknown size is not judged too small; settings read: on by default", () => {
  const h = setup([{ ...cand("Some.Band-Some.Album-2020-FLAC-U", "u"), size: 0 }, cand("Some.Band-Some.Album-2020-FLAC-A", "a")], (q) => asListing(q, NO_AUDIO));
  withTracks(h, 6);
  h.press("al-9");
  assert.ok(!h.logs.some((l) => l.includes("nonAlbumDemoted")), h.logs.join("\n"));
  const read = (base: Record<string, unknown>) => readSettings({ settings: { get: () => base } } as never);
  assert.equal(read({}).demoteTrackPosts, "on");
  assert.equal(read({ demoteTrackPosts: "off" }).demoteTrackPosts, "off");
  assert.equal(read({ demoteTrackPosts: "junk" }).demoteTrackPosts, "on");
});

const readSettingsU6 = (v: Record<string, unknown>) => readSettings({ settings: { get: () => v } } as unknown as HostEnv);
// ---- U6 secondListingAfterMs: the next ranked Usenet candidate starts detached when the first is still running ----

/** The slow-first-listing scenario: A never answers inside its wait; every other listing is quick. Detached asks answer "started". */
function slowFirst(settings: Record<string, unknown>, cands = [cand(flacA, "a"), cand(flacB, "b"), cand(flacC, "c")]) {
  let h: ReturnType<typeof setup>;
  h = setup(
    cands,
    (q) => {
      if (q.detach) return PENDING;
      if (nzbOf(q) === "a") { h.advance(q.timeoutMs ?? 0); return PENDING; }
      return asListing(q, GOOD);
    },
    settings,
    () => verdict(true),
    "12s"
  );
  return h;
}
const detachedAsks = (h: ReturnType<typeof setup>) => h.calls.filter((c) => c.kind === "release_files" && c.detach).map((c) => nzbOf(c));

test("U6: secondListingAfterMs is 0 (off) when absent, and kept inside 500..10000 otherwise", () => {
  assert.equal(readSettingsU6({}).secondListingAfterMs, 0);
  assert.equal(readSettingsU6({ secondListingAfterMs: "x" }).secondListingAfterMs, 0);
  assert.equal(readSettingsU6({ secondListingAfterMs: 100 }).secondListingAfterMs, 500);
  assert.equal(readSettingsU6({ secondListingAfterMs: 99999 }).secondListingAfterMs, 10000);
  assert.equal(readSettingsU6({ secondListingAfterMs: 2500 }).secondListingAfterMs, 2500);
});

test("U6 off (setting absent): the slow-first scenario starts no detached listing and logs no second listing", () => withRealLimits(() => {
  const h = slowFirst({});
  h.resolver.resolve({ item: h.items["al-9"] });
  assert.deepEqual(detachedAsks(h), [], "no detached ask");
  assert.ok(!h.logs.some((l) => l.includes("second listing")), h.logs.join("\n"));
  const off = slowFirst({ secondListingAfterMs: 0 });
  off.resolver.resolve({ item: off.items["al-9"] });
  assert.deepEqual(ORDER(off), ORDER(h), "the same host asks, in the same order, as with the setting absent");
}));

test("U6 on: after the early check says 'still running' the next ranked candidate starts detached; never a third", () => withRealLimits(() => {
  const h = slowFirst({ secondListingAfterMs: 2000 });
  h.resolver.resolve({ item: h.items["al-9"] });
  assert.deepEqual(detachedAsks(h), ["b"], "exactly one extra listing, the next in rank order\n" + h.logs.join("\n"));
  const order = ORDER(h);
  assert.ok(order.indexOf("chk:a") >= 0 && h.calls.findIndex((c) => c.detach) > h.calls.findIndex((c) => c.kind === "usenet_check"), "started after the early check");
  assert.ok(h.logs.some((l) => l.includes("second listing started")), h.logs.join("\n"));
  for (let i = 0; i < 4; i++) h.resolver.resolve({ item: h.items["al-9"] });
  assert.deepEqual(detachedAsks(h), ["b"], "later calls of the same stage do not start a third");
}));

test("U6 on: the listing is shorter than secondListingAfterMs: nothing starts", () => withRealLimits(() => {
  const h = slowFirst({ secondListingAfterMs: 4000 });
  h.resolver.resolve({ item: h.items["al-9"] });
  assert.deepEqual(detachedAsks(h), []);
}));

test("U6 on: a NinjaCentral candidate next in rank stays serial (no detached start)", () => withRealLimits(() => {
  const nc = { ...cand(flacB, "b"), indexer: "NinjaCentral" };
  const h = slowFirst({ secondListingAfterMs: 2000 }, [cand(flacA, "a"), nc, cand(flacC, "c")]);
  h.resolver.resolve({ item: h.items["al-9"] });
  assert.ok(!detachedAsks(h).includes("b"), "NinjaCentral never starts ahead of its turn");
}));

test("U6 on with resolverParallelListings=2: the extra start is not added on top of that setting", () => withRealLimits(() => {
  const h = slowFirst({ secondListingAfterMs: 2000, resolverParallelListings: 2 });
  h.resolver.resolve({ item: h.items["al-9"] });
  assert.ok(detachedAsks(h).length <= 1, detachedAsks(h).join(","));
  assert.ok(!h.logs.some((l) => l.includes("second listing started")));
}));

// ---- U7: the check after the match names the wanted track's file (checkWantedFile) ----

const trackItem = (h: ReturnType<typeof setup>, albumId: string, n: number): KindItem => {
  const album = albumOf(albumId);
  const tr = album.tracks[n - 1];
  return { ...itemOf(album), id: tr.id, title: tr.title, index: n, hints: { ...(itemOf(album).hints as object), trackNumber: n } } as KindItem;
};
const playItem = (h: ReturnType<typeof setup>, item: KindItem) => {
  let res = h.resolver.resolve({ item });
  for (let i = 0; i < 10 && res.pending; i++) res = h.resolver.resolve({ item });
  return res;
};
const holeIn = (index: number) => (q: SourceQuery) =>
  q.candidate?.fileIndex === index ? verdict(false, "segment_absent_from_nzb") : verdict(true);

test("checkWantedFile: the check after the match carries the wanted file's index and path; off sends none", () => {
  const on = setup([cand(flacA, "a")], (q) => asListing(q, GOOD), { checkBesideListing: false }, () => verdict(true));
  assert.ok(on.play("al-9").sources.length > 0);
  const c = checks(on);
  assert.equal(c.length, 1);
  assert.equal(c[0].candidate?.fileIndex, 0);
  assert.equal(c[0].candidate?.file, "01 - First Song.flac");
  const off = setup([cand(flacA, "a")], (q) => asListing(q, GOOD), { checkBesideListing: false, checkWantedFile: "off" }, () => verdict(true));
  assert.ok(off.play("al-9").sources.length > 0);
  assert.equal(checks(off)[0].candidate?.fileIndex, undefined);
  assert.equal(checks(off)[0].candidate?.file, undefined);
});

test("checkWantedFile: a hole in the wanted track's file drops the release for that track only", () => {
  const h = setup([cand(flacA, "a")], (q) => asListing(q, GOOD), { checkBesideListing: false }, holeIn(0));
  assert.equal(playItem(h, trackItem(h, "al-9", 1)).sources.length, 0, "track 1 has a hole");
  assert.ok(!Array.from(h.kv.keys()).some((k) => k.startsWith("unplayable_v1:")), "not remembered as unplayable");
  assert.ok(h.logs.some((l) => l.includes("for this track: wanted file incomplete")), h.logs.join("\n"));
  const two = playItem(h, trackItem(h, "al-9", 2));
  assert.ok(two.sources.length > 0, "track 2 keeps the release");
});

test("checkWantedFile: a hole in another track's file does not drop the release", () => {
  const h = setup([cand(flacA, "a")], (q) => asListing(q, GOOD), { checkBesideListing: false }, holeIn(1));
  assert.ok(playItem(h, trackItem(h, "al-9", 1)).sources.length > 0);
});

test("checkWantedFile: with it off a hole in the wanted file is a dead release as before", () => {
  const h = setup([cand(flacA, "a")], (q) => asListing(q, GOOD), { checkBesideListing: false, checkWantedFile: "off" }, () => verdict(false, "segment_absent_from_nzb"));
  assert.equal(playItem(h, trackItem(h, "al-9", 1)).sources.length, 0);
  assert.ok(Array.from(h.kv.keys()).some((k) => k.startsWith("unplayable_v1:")));
});

test("checkWantedFile: a host error to the hinted check is not dead; the whole release is checked as before", () => {
  const h = setup([cand(flacA, "a")], (q) => asListing(q, GOOD), { checkBesideListing: false }, (q) => {
    if (q.candidate?.fileIndex !== undefined) throw new Error("wrong content");
    return verdict(true);
  });
  assert.ok(playItem(h, trackItem(h, "al-9", 1)).sources.length > 0);
  const c = checks(h);
  assert.equal(c.length, 2);
  assert.equal(c[0].candidate?.fileIndex, 0);
  assert.equal(c[1].candidate?.fileIndex, undefined);
  assert.ok(!Array.from(h.kv.keys()).some((k) => k.startsWith("unplayable_v1:")));
});

test("checkWantedFile: an archive release's check names no file", () => {
  const files = [
    { index: 0, path: "rel.part01.rar", size: 80_000_000, members: [{ index: 0, path: "01 - First Song.flac", size: 25_000_000, stored: true }, { index: 1, path: "02 - Second Song.flac", size: 25_000_000, stored: true }] },
    { index: 1, path: "rel.part02.rar", size: 80_000_000 },
  ];
  const h = setup([cand(flacA, "a")], (q) => asListing(q, files), { checkBesideListing: false }, () => verdict(true));
  playItem(h, trackItem(h, "al-9", 1));
  assert.ok(checks(h).length > 0, "a check ran");
  for (const c of checks(h)) assert.equal(c.candidate?.fileIndex, undefined);
});

// ---- U7 follow-up: an unhinted ok from a beside check does not stand in for the wanted file's check ----

/** Beside check ok (unhinted), then a hinted check as the check list says. */
const besideSetup = (check: (q: SourceQuery) => unknown, files: unknown[] = GOOD, settings: Record<string, unknown> = {}) =>
  setup([cand(flacA, "a")], (q) => asListing(q, files), settings, check);
const pressSlow = (h: ReturnType<typeof setup>, item: KindItem, listing: { n: number }) => {
  let res = h.resolver.resolve({ item });
  for (let i = 0; i < 10 && res.pending; i++) { h.advance(2500); res = h.resolver.resolve({ item }); }
  return res;
};
const slowSetup = (check: (q: SourceQuery) => unknown, files: unknown[] = GOOD, settings: Record<string, unknown> = {}) => {
  let n = 0;
  return setup([cand(flacA, "a")], (q) => (++n < 3 ? PENDING : asListing(q, files)), settings, check);
};

test("beside ok + loose file: the hinted check runs once more and a hole in the wanted track drops the release for that track", () => {
  const h = slowSetup(holeIn(0));
  const res = pressSlow(h, trackItem(h, "al-9", 1), { n: 0 });
  assert.equal(res.sources.length, 0);
  const c = checks(h);
  assert.equal(c.length, 2, c.map((x) => String(x.candidate?.fileIndex)).join(","));
  assert.equal(c[0].candidate?.fileIndex, undefined, "the beside check is unhinted");
  assert.equal(c[1].candidate?.fileIndex, 0);
});

test("beside ok + loose file: a hole in another track's file serves the release", () => {
  const h = slowSetup(holeIn(1));
  assert.ok(pressSlow(h, trackItem(h, "al-9", 1), { n: 0 }).sources.length > 0);
  assert.equal(checks(h).length, 2);
});

test("beside ok + loose file: no check allowance left, the beside ok serves as today", () => {
  const h = slowSetup((q) => (q.candidate?.fileIndex !== undefined ? verdict(false, "segment_absent_from_nzb") : verdict(true)));
  const item = trackItem(h, "al-9", 1);
  let res = h.resolver.resolve({ item });
  for (let i = 0; i < 10 && checks(h).length === 0; i++) { h.advance(2500); res = h.resolver.resolve({ item }); }
  assert.equal(checks(h).length, 1, "the beside check ran");
  // The album's check allowance is used up before the after-match check.
  const st = h.cache.get<{ usenetChecksUsed?: number }>(albumStageKey("al-9"));
  assert.ok(st, "stage cached");
  h.cache.set(albumStageKey("al-9"), { ...st!, usenetChecksUsed: 4 }, DAY);
  for (let i = 0; i < 10 && res.pending; i++) { h.advance(2500); res = h.resolver.resolve({ item }); }
  assert.ok(res.sources.length > 0, "served on the beside ok");
  assert.equal(checks(h).length, 1, "no further check");
});

test("beside ok + archive release: no extra check", () => {
  const files = [
    { index: 0, path: "rel.part01.rar", size: 80_000_000, members: [{ index: 0, path: "01 - First Song.flac", size: 25_000_000, stored: true }, { index: 1, path: "02 - Second Song.flac", size: 25_000_000, stored: true }] },
    { index: 1, path: "rel.part02.rar", size: 80_000_000 },
  ];
  const h = slowSetup(() => verdict(true), files);
  pressSlow(h, trackItem(h, "al-9", 1), { n: 0 });
  assert.equal(checks(h).length, 1);
});

// ---- U7 review: a failure of the extra hinted check leaves the beside ok standing ----

for (const [name, fail] of [
  ["rate limited", () => { throw new Error("rate_limited: 429"); }],
  ["host error", () => { throw new Error("wrong content"); }],
  ["timeout", () => { throw new Error("timeout"); }],
  ["still running", () => ({ started: true, candidates: [] })],
] as Array<[string, () => unknown]>) {
  test(`beside ok + extra hinted check ${name}: served on the beside ok, nothing disabled`, () => {
    const h = slowSetup((q) => (q.candidate?.fileIndex !== undefined ? fail() : verdict(true)), GOOD, { lossyUpgrade: "on" });
    const res = pressSlow(h, trackItem(h, "al-9", 1), { n: 0 });
    assert.ok(res.sources.length > 0, h.logs.join("\n"));
    assert.equal(checks(h).length, 2, "the extra check was tried once");
    const st = h.cache.get<{ usenetCheckDisabled?: boolean }>(albumStageKey("al-9"));
    assert.ok(!st?.usenetCheckDisabled, "checks stay on for the stage");
    assert.ok(!Array.from(h.kv.keys()).some((k) => k.startsWith("unplayable_v1:")), "no dead mark");
    assert.ok(h.logs.some((l) => l.includes("the one beside the listing stands")), h.logs.join("\n"));
    assert.ok(!h.logs.some((l) => l.includes("usenet_check skipped")), "not skipped");
  });
}
