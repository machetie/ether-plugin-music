import test from "node:test";
import assert from "node:assert/strict";
import type { CanonicalAlbum, HostEnv, KindItem, PlayableSource, SourceQuery, VerifiedAlbumRelease } from "./types.ts";
import { KVCache, readSettings } from "./kv.ts";
import { DeezerClient } from "./deezer.ts";
import { MusicBrainzClient } from "./musicbrainz.ts";
import { MusicCatalog } from "./catalog.ts";
import { AlbumResolver, albumCacheKey, setMaxBlockingOpsPerCall } from "./resolver.ts";

setMaxBlockingOpsPerCall(1000);

// P1 of plans/music-lossy-then-flac.md (with amendments A1, A5): the `provisional` mark, its two settings and the per-album tries state.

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
const FILES = (ext: string) => ["01 - First Song", "02 - Second Song"].map((n, index) => ({ index, path: `${n}.${ext}`, size: 25_000_000 }));

function setup(userSettings: Record<string, unknown>, cands: unknown[] = [cand("Some.Band-Some.Album-2020-MP3-320-GRP", "mp3"), cand("Some.Band-Some.Album-2020-MP3-V0-GRP2", "mp3b"), cand("Some.Band-Some.Album-2020-MP3-256-GRP3", "mp3c")], ext = "mp3") {
  const kv = new Map<string, string>();
  const kvGets: string[] = [];
  const calls: SourceQuery[] = [];
  const logs: string[] = [];
  const env: HostEnv = {
    now: () => T0,
    log: (...a: unknown[]) => { logs.push(a.map(String).join(" ")); },
    kv: {
      get: (k) => { kvGets.push(k); return kv.get(k) ?? null; },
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
        if (q.kind === "release_files") return { candidates: [{ ...(q.candidate as object), files: FILES(ext) }] } as never;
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
  const play = () => {
    let res = resolver.resolve({ item });
    for (let i = 0; i < 10 && res.pending; i++) res = resolver.resolve({ item });
    return res;
  };
  return { resolver, cache, item, play, logs, calls, kvGets, kv, settings };
}

const rel = (id: string, tier: VerifiedAlbumRelease["qualityTier"]) => ({ releaseId: id, qualityTier: tier }) as unknown as VerifiedAlbumRelease;
const src = (id: string, mime: string): PlayableSource => ({ id, pattern: "release", mime, release: { candidate: { title: id } } as never });
const offer = (h: ReturnType<typeof setup>, sources: PlayableSource[], releases: VerifiedAlbumRelease[]) =>
  (h.resolver as unknown as { offerSources: (...a: unknown[]) => { sources: PlayableSource[]; ttlSec?: number } }).offerSources(h.item, sources, releases, null, "al-9");
const marks = (r: { sources: PlayableSource[] }) => r.sources.map((s) => s.provisional === true);

test("P1 settings: lossyUpgrade defaults off and lossyUpgradeTries to 4, clamped to 1..6", () => {
  const read = (s: Record<string, unknown>) => readSettings({ settings: { get: () => s } } as unknown as HostEnv);
  assert.equal(read({}).lossyUpgrade, "off");
  assert.equal(read({ lossyUpgrade: "yes" }).lossyUpgrade, "off");
  assert.equal(read({ lossyUpgrade: "on" }).lossyUpgrade, "on");
  assert.equal(read({}).lossyUpgradeTries, 4);
  assert.equal(read({ lossyUpgradeTries: "" }).lossyUpgradeTries, 4);
  assert.equal(read({ lossyUpgradeTries: null }).lossyUpgradeTries, 4);
  assert.equal(read({ lossyUpgradeTries: "abc" }).lossyUpgradeTries, 4);
  assert.equal(read({ lossyUpgradeTries: 0 }).lossyUpgradeTries, 1);
  assert.equal(read({ lossyUpgradeTries: 2 }).lossyUpgradeTries, 2);
  assert.equal(read({ lossyUpgradeTries: 99 }).lossyUpgradeTries, 6);
});

test("P1: lossy-only answer: every lossy source carries provisional, and a debug line says so", () => {
  const h = setup({ lossyUpgrade: "on" });
  const res = h.play();
  assert.ok(res.sources.length >= 1, "an answer");
  assert.ok(res.sources.every((s) => s.provisional === true));
  assert.ok(h.logs.some((l) => /^debug provisional al-9-tr-1 lead=lossy_high tries=0\/4$/.test(l)), h.logs.filter((l) => /provisional/.test(l)).join("|"));
});

test("P1: a FLAC answer carries no provisional (end to end)", () => {
  const h = setup({ lossyUpgrade: "on" }, [cand("Some.Band-Some.Album-2020-FLAC-GRP", "flac")], "flac");
  const res = h.play();
  assert.ok(res.sources.length >= 1);
  assert.ok(res.sources.every((s) => s.provisional === undefined));
  assert.ok(!h.logs.some((l) => /^debug provisional /.test(l)));
});

test("P1 (A1): FLAC-led answer with a lossy second copy: only the lossy source carries provisional", () => {
  const h = setup({ lossyUpgrade: "on" });
  const r = offer(h, [src("rel-a", "audio/flac"), src("rel-b", "audio/mpeg")], [rel("rel-a", "flac"), rel("rel-b", "lossy_high")]);
  assert.deepEqual(marks(r), [false, true]);
  assert.ok(!("provisional" in r.sources[0]));
  const hi = offer(h, [src("rel-a", "audio/flac"), src("rel-b", "audio/mpeg")], [rel("rel-a", "flac24"), rel("rel-b", "lossy")]);
  assert.deepEqual(marks(hi), [false, true]);
});

test("P1 (A1): lossy-led answer with a FLAC behind it: only the lossy source carries it; a source with no release falls back to its mime", () => {
  const h = setup({ lossyUpgrade: "on" });
  assert.deepEqual(marks(offer(h, [src("rel-b", "audio/mpeg"), src("rel-a", "audio/flac")], [rel("rel-b", "lossy"), rel("rel-a", "flac")])), [true, false]);
  assert.deepEqual(marks(offer(h, [src("x", "audio/mpeg"), src("y", "audio/flac")], [])), [true, false]);
});

test("P1: setting off: no provisional key on the wire, nothing read or written for it, answer equal to the one with the setting absent", () => {
  const sources = [src("rel-a", "audio/flac"), src("rel-b", "audio/mpeg")];
  const releases = [rel("rel-a", "flac"), rel("rel-b", "lossy")];
  const off = setup({ lossyUpgrade: "off" });
  const absent = setup({});
  delete (absent.resolver as unknown as { settings: Record<string, unknown> }).settings.lossyUpgrade;
  delete (absent.resolver as unknown as { settings: Record<string, unknown> }).settings.lossyUpgradeTries;
  const a = offer(off, sources, releases);
  const b = offer(absent, sources, releases);
  assert.equal(JSON.stringify(a), JSON.stringify(b));
  assert.ok(!JSON.stringify(a).includes("provisional"));
  assert.equal(a.sources[0], sources[0], "the sources are the very objects passed in");
  assert.ok(!off.kvGets.some((k) => k.startsWith("upg:") || k === albumCacheKey("al-9")), "no tries or record read");
  assert.ok(![...off.kv.keys()].some((k) => k.startsWith("upg:")));
  // End to end on a lossy-only answer: the wire JSON has no provisional key and no upg key was touched.
  const e2e = setup({ lossyUpgrade: "off" });
  const res = e2e.play();
  assert.ok(res.sources.length >= 1);
  assert.ok(!JSON.stringify(res).includes("provisional"));
  assert.ok(!e2e.logs.some((l) => /provisional/.test(l)));
  assert.ok(!e2e.kvGets.some((k) => k.startsWith("upg:")));
  // Turning it on changes the answer by the flag alone.
  const on = setup({ lossyUpgrade: "on" });
  const withFlag = on.play();
  assert.deepEqual(JSON.parse(JSON.stringify({ ...withFlag, sources: withFlag.sources.map(({ provisional: _p, ...rest }) => rest) })), JSON.parse(JSON.stringify(res)));
});

test("P1: lossless_only never marks provisional", () => {
  const h = setup({ lossyUpgrade: "on", qualityPreference: "lossless_only" });
  assert.deepEqual(marks(offer(h, [src("rel-b", "audio/mpeg")], [rel("rel-b", "lossy")])), [false]);
});

test("P1 (A5): tries are per album under upg:<albumId>; at the cap nothing is marked", () => {
  const h = setup({ lossyUpgrade: "on", lossyUpgradeTries: 2 });
  const s = [src("rel-b", "audio/mpeg")];
  const r = [rel("rel-b", "lossy")];
  assert.deepEqual(h.resolver.upgradeState("al-9"), { tries: 0, at: 0 });
  assert.deepEqual(marks(offer(h, s, r)), [true]);
  assert.equal(h.resolver.noteUpgradeTry("al-9"), 1);
  assert.deepEqual(marks(offer(h, s, r)), [true]);
  assert.equal(h.resolver.noteUpgradeTry("al-9"), 2);
  assert.equal(h.resolver.upgradeState("al-9").at, T0);
  assert.deepEqual(marks(offer(h, s, r)), [false]);
  assert.ok(h.kv.has("upg:al-9"));
  // another album's count is its own
  assert.equal(h.resolver.upgradeState("al-10").tries, 0);
});

test("P1: tries state lasts 2 h", () => {
  const h = setup({ lossyUpgrade: "on" });
  h.resolver.noteUpgradeTry("al-9");
  const raw = JSON.parse(h.kv.get("upg:al-9") as string) as { exp: number };
  assert.equal(raw.exp - T0, 2 * 60 * 60 * 1000);
});

test("P1: an exhausted album record with no queue left marks nothing; with a queue it still does", () => {
  const h = setup({ lossyUpgrade: "on" });
  const s = [src("rel-b", "audio/mpeg")];
  const r = [rel("rel-b", "lossy")];
  const base = { albumId: "al-9", resolvedAt: T0, expiresAt: T0 + DAY, releases: r, negative: false, exhausted: true };
  h.cache.set(albumCacheKey("al-9"), base, DAY);
  assert.deepEqual(marks(offer(h, s, r)), [false]);
  h.cache.set(albumCacheKey("al-9"), { ...base, upgradeQueue: [{ cand: { title: "q" }, score: 1 }] }, DAY);
  assert.deepEqual(marks(offer(h, s, r)), [true]);
  h.cache.set(albumCacheKey("al-9"), { ...base, exhausted: false }, DAY);
  assert.deepEqual(marks(offer(h, s, r)), [true]);
});
