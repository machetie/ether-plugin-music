import test from "node:test";
import assert from "node:assert/strict";
import type { CanonicalAlbum, HostEnv, KindItem, SourceQuery } from "./types.ts";
import { KVCache, readSettings } from "./kv.ts";
import { DeezerClient } from "./deezer.ts";
import { MusicBrainzClient } from "./musicbrainz.ts";
import { MusicCatalog } from "./catalog.ts";
import { AlbumResolver, isPlausibleTrackSize, setMaxBlockingOpsPerCall } from "./resolver.ts";

setMaxBlockingOpsPerCall(1000);

function albumOf(): CanonicalAlbum {
  return {
    id: "al-9", deezerAlbumId: 9, artistId: "ar-9", deezerArtistId: 9,
    artistName: "Some Band", title: "Some Album", releaseDate: "2020-01-01", year: 2020, releaseType: "album",
    genres: [], label: "", fans: 1, durationSec: 360, trackCount: 2, discCount: 1, coverXL: "", coverBig: "", curation: [],
    tracks: [1, 2].map((n) => ({
      id: `tr-${n}`, deezerTrackId: n, title: n === 1 ? "First Song" : "Second Song", disc: 1, trackNumber: n,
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

const CANDS = ["a", "b", "c"].map((x) => ({
  title: `Some.Band-Some.Album-2020-FLAC-${x.toUpperCase()}`,
  nzbUrl: `https://indexer.example/nzb/${x}`,
  indexer: "NZBgeek",
  size: 60_000_000,
}));
const listing = (approx: boolean) => ({
  files: ["01 - First Song.flac", "02 - Second Song.flac"].map((path, index) => ({ index, path, size: 25_000_000, ...(approx ? { sizeApproximate: true } : {}) })),
});

function setup(handler: (q: SourceQuery, calls: SourceQuery[]) => unknown, userSettings: Record<string, unknown> = {}) {
  const kv = new Map<string, string>();
  const calls: SourceQuery[] = [];
  const logs: string[] = [];
  const env: HostEnv = {
    now: () => 1_760_000_000_000,
    log: (...a: unknown[]) => { logs.push(a.map(String).join(" ")); },
    kv: {
      get: (k) => kv.get(k) ?? null,
      put: (k, v) => { kv.set(k, v); },
      delete: (k) => { kv.delete(k); },
      list: (p = "") => Array.from(kv.keys()).filter((k) => k.startsWith(p)),
    },
    http: { fetch: () => ({ status: 404, headers: {}, body: "" }) },
    settings: { get: () => userSettings },
    sources: { resolve: (q: SourceQuery) => { calls.push(q); return handler(q, calls) as never; } },
  } as unknown as HostEnv;
  const cache = new KVCache(env);
  const album = albumOf();
  cache.set(`album_v2:${album.id}`, album, 600_000);
  const settings = { ...readSettings(env), enrichMusicBrainz: false };
  const resolver = new AlbumResolver(env, cache, new MusicCatalog(env, cache, new DeezerClient(env, cache), new MusicBrainzClient(env, cache), settings as never), settings as never);
  return { resolver, calls, item: itemOf(album), kv, logs };
}

const base = (q: SourceQuery, approx = false): unknown => {
  if (q.kind === "indexers") return { candidates: [], indexers: [{ indexerId: "nzb1", indexer: "NZBgeek", kind: "newznab" }] };
  if (q.kind === "indexer_search") return { candidates: CANDS, indexers: [{ indexerId: "nzb1", status: "answered" }] };
  if (q.kind === "release_files") return { candidates: [{ ...(q.candidate as object), files: listing(approx).files }], ...(q.skipProbe && approx ? { probeSkipped: true } : {}) };
  return { candidates: [] };
};
const lists = (calls: SourceQuery[]) => calls.filter((c) => c.kind === "release_files");
const runJob = (r: ReturnType<typeof setup>) => {
  let job = r.resolver.runAlbumResolveJob({ item: r.item });
  for (let i = 0; i < 12 && !job.done; i++) job = r.resolver.runAlbumResolveJob({ item: r.item });
  return job;
};

test("defaults: no listing call carries skipProbe or detach", () => {
  const h = setup((q) => base(q));
  assert.equal(runJob(h).verifiedCount > 0, true);
  assert.ok(lists(h.calls).length > 0);
  for (const c of lists(h.calls)) {
    assert.equal(c.skipProbe, undefined);
    assert.equal(c.detach, undefined);
  }
  const s = readSettings({ settings: { get: () => ({}) } } as unknown as HostEnv);
  assert.deepEqual([s.listingProbe, s.resolverParallelListings, s.prewarmOnOpen], ["auto", 1, "off"]);
});

test("listingProbe=skip: listings send skipProbe, approximate sizes still verify the album", () => {
  const h = setup((q) => base(q, true), { listingProbe: "skip" });
  const job = runJob(h);
  assert.ok(job.verifiedCount > 0, h.logs.join("\n"));
  assert.ok(lists(h.calls).every((c) => c.skipProbe === true));
});

test("listingProbe=skip on a host that ignores the flag (full sizes, no probeSkipped) works the same", () => {
  const h = setup((q) => base(q, false), { listingProbe: "skip" });
  assert.ok(runJob(h).verifiedCount > 0);
});

test("approximate sizes: the bounds give 5%, exact sizes keep their bounds", () => {
  const typical = (180 * 900 * 1000) / 8;
  const edge = typical * 4.5;
  assert.equal(isPlausibleTrackSize(edge * 1.03, 180, 900, { lossless: true }), false);
  assert.equal(isPlausibleTrackSize(edge * 1.03, 180, 900, { lossless: true, approximate: true }), true);
  assert.equal(isPlausibleTrackSize(edge * 1.2, 180, 900, { lossless: true, approximate: true }), false);
});

test("resolverParallelListings=2: the next candidate is started detached, the first is listed normally", () => {
  const h = setup((q) => (q.kind === "release_files" && q.detach ? { candidates: [], started: true } : base(q)), { resolverParallelListings: 2 });
  assert.ok(runJob(h).verifiedCount > 0);
  const l = lists(h.calls);
  const detached = l.filter((c) => c.detach === true);
  assert.ok(detached.length >= 1, JSON.stringify(l));
  assert.ok(detached.every((c) => c.candidate?.nzbUrl !== CANDS[0].nzbUrl));
  const firstNormal = l.find((c) => !c.detach);
  assert.equal(firstNormal?.candidate?.nzbUrl, CANDS[0].nzbUrl);
  assert.ok(detached.length <= 1, "at most N-1 detached for N=2 at one position");
});

test("resolverParallelListings=3 starts at most two detached listings beside the first", () => {
  const h = setup((q) => (q.kind === "release_files" && q.detach ? { candidates: [], started: true } : base(q)), { resolverParallelListings: 3 });
  runJob(h);
  const urls = lists(h.calls).filter((c) => c.detach).map((c) => c.candidate?.nzbUrl);
  assert.deepEqual(urls.slice(0, 2), [CANDS[1].nzbUrl, CANDS[2].nzbUrl]);
});

test("parallel listings: a rate-limit error falls back to serial and the album still resolves", () => {
  const h = setup((q) => {
    if (q.kind === "release_files" && q.detach) throw new Error("rate_limited: too many detached listings");
    return base(q);
  }, { resolverParallelListings: 3 });
  assert.ok(runJob(h).verifiedCount > 0);
  assert.equal(lists(h.calls).filter((c) => c.detach).length, 1, "one refused ask, then serial");
});

test("parallel listings: an old host answers a detached ask with the listing; it is used and detach stops", () => {
  const h = setup((q) => base(q), { resolverParallelListings: 3 });
  assert.ok(runJob(h).verifiedCount > 0);
  assert.equal(lists(h.calls).filter((c) => c.detach).length, 1);
  // the early listing of candidate b is used without a second ask for it
  assert.equal(lists(h.calls).filter((c) => c.candidate?.nzbUrl === CANDS[1].nzbUrl).length, 1);
});

test("prewarm: off answers at once and searches nothing; on resolves the album from the host's body", () => {
  const body = (item: KindItem) => ({ libraryKey: "lib1", item });
  const off = setup((q) => base(q));
  const r0 = off.resolver.runAlbumResolveJob(body(off.item));
  assert.deepEqual(r0, { done: true, verifiedCount: 0 });
  assert.equal(off.calls.length, 0);

  const on = setup((q) => base(q), { prewarmOnOpen: "on" });
  let r1 = on.resolver.runAlbumResolveJob(body(on.item));
  for (let i = 0; i < 12 && !r1.done; i++) r1 = on.resolver.runAlbumResolveJob(body(on.item));
  assert.equal(r1.albumId, "al-9");
  assert.ok(r1.verifiedCount > 0, on.logs.join("\n"));
  assert.ok(on.calls.some((c) => c.kind === "indexer_search"));
  // a second call finds the stored result
  const n = on.calls.length;
  assert.deepEqual(on.resolver.runAlbumResolveJob(body(on.item)).done, true);
  assert.equal(on.calls.length, n);
});

test("the summary line says lprobe=s with skip and lprobe=a otherwise", () => {
  for (const [mode, letter] of [["skip", "s"], ["auto", "a"]] as const) {
    const h = setup((q) => base(q, true), { listingProbe: mode });
    h.resolver.resolve({ item: h.item });
    for (let i = 0; i < 8; i++) h.resolver.resolve({ item: h.item });
    const line = h.logs.find((l) => / resolve: .* (served|gave up|still pending) after/.test(l));
    assert.ok(line, h.logs.join("\n"));
    assert.match(line, new RegExp(` lprobe=${letter}$`));
  }
});
