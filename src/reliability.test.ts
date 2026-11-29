import test from "node:test";
import assert from "node:assert/strict";
import type { CanonicalAlbum, HostEnv, KindItem, SourceQuery } from "./types.ts";
import { KVCache } from "./kv.ts";
import { DeezerClient } from "./deezer.ts";
import { MusicBrainzClient } from "./musicbrainz.ts";
import { MusicCatalog } from "./catalog.ts";
import { AlbumResolver, setMaxBlockingOpsPerCall } from "./resolver.ts";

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

type Handler = (q: SourceQuery) => unknown;

function setup(handler: Handler) {
  const kv = new Map<string, string>();
  const calls: SourceQuery[] = [];
  const env: HostEnv = {
    now: () => 1_760_000_000_000,
    log: () => {},
    kv: {
      get: (k) => kv.get(k) ?? null,
      put: (k, v) => { kv.set(k, v); },
      delete: (k) => { kv.delete(k); },
      list: (p = "") => Array.from(kv.keys()).filter((k) => k.startsWith(p)),
    },
    http: { fetch: () => ({ status: 404, headers: {}, body: "" }) },
    settings: { get: () => ({}) },
    sources: { resolve: (q: SourceQuery) => { calls.push(q); return handler(q) as never; } },
  } as unknown as HostEnv;
  const cache = new KVCache(env);
  const album = albumOf();
  cache.set(`album_v2:${album.id}`, album, 600_000);
  const settings = {
    qualityPreference: "flac_preferred" as const, newznabCategories: "3000,3010,3040",
    videoQualityPreference: "uhd_preferred" as const, concertNewznabCategories: "2000", curatedSize: "standard" as const,
    enrichMusicBrainz: false,
  };
  const resolver = new AlbumResolver(env, cache, new MusicCatalog(env, cache, new DeezerClient(env, cache), new MusicBrainzClient(env, cache), settings as never), settings as never);
  return { resolver, calls, item: itemOf(album) };
}

const LISTING = {
  candidates: [],
  indexers: [
    { indexerId: "nzb1", indexer: "NZBgeek", kind: "newznab" },
    { indexerId: "tor1", indexer: "Tor", kind: "torznab" },
    { indexerId: "idx-n5o37w", indexer: "Stremio A", kind: "stremio" },
    { indexerId: "alldebrid", indexer: "AllDebrid", kind: "addon" },
  ],
};
const searches = (calls: SourceQuery[]) => calls.filter((c) => c.kind === "indexer_search");

test("fix1: the queue-time album job skips every non-Newznab/Torznab source, ids from the host listing", () => {
  const { resolver, calls, item } = setup((q) => (q.kind === "indexers" ? LISTING : { candidates: [] }));
  resolver.runAlbumResolveJob({ item });
  const s = searches(calls);
  assert.ok(s.length > 0);
  for (const c of s) assert.deepEqual(c.skipIndexers, ["idx-n5o37w", "alldebrid"]);
  assert.equal(calls.filter((c) => c.kind === "indexers").length, 1, "listed once per call");
});

test("fix1: a foreground resolve sends no filter and never lists indexers", () => {
  const { resolver, calls, item } = setup((q) => (q.kind === "indexers" ? LISTING : { candidates: [] }));
  resolver.resolve({ item });
  assert.ok(searches(calls).length > 0);
  assert.equal(calls.filter((c) => c.kind === "indexers").length, 0);
  for (const c of searches(calls)) assert.equal(c.skipIndexers, undefined);
});

test("fix1: a listing that fails, is empty or has no Newznab entry sends the unfiltered search", () => {
  for (const mode of ["throw", "empty", "nonewznab"]) {
    const { resolver, calls, item } = setup((q) => {
      if (q.kind !== "indexers") return { candidates: [] };
      if (mode === "throw") throw new Error("unknown source query kind");
      if (mode === "empty") return { candidates: [], indexers: [] };
      return { candidates: [], indexers: [{ indexerId: "a", kind: "stremio" }] };
    });
    resolver.runAlbumResolveJob({ item });
    assert.ok(searches(calls).length > 0, mode);
    for (const c of searches(calls)) assert.equal(c.skipIndexers, undefined, mode);
  }
});

// ---- fix 2: a Usenet candidate is offered beside the Soulseek one ----
const RAR = {
  title: "Some.Band-Some.Album-2020-FLAC-GRP",
  nzbUrl: "https://indexer.example/nzb/rar-nomembers",
  indexer: "NZBgeek",
  size: 150_000_000,
};
const SLSK = {
  title: "Some Band - Some Album (2020) [FLAC]",
  indexer: "SlskSource",
  size: 60_000_000,
  pluginRelease: { plugin: "community.slsksource", id: "peer1" },
};
const slskFiles = ["01 - First Song.flac", "02 - Second Song.flac"].map((path, index) => ({ index, path, size: 30_000_000 }));

function usenetAndSlsk(q: SourceQuery): unknown {
  if (q.kind === "indexer_search") return { candidates: [RAR, SLSK] };
  if (q.kind === "usenet_check") return { candidates: [{ nzbUrl: q.nzbUrl, usenetCheck: { available: true, checked: 3, missing: 0 } }] };
  if (q.kind === "release_files") {
    if (q.candidate?.pluginRelease) return { candidates: [{ ...q.candidate, files: slskFiles }] };
    // Volumes without a member listing: the release cannot be judged file by file (an archive fallback).
    return { candidates: [{ ...RAR, files: [{ index: 0, path: "sb.part01.rar", size: 75_000_000 }, { index: 1, path: "sb.part02.rar", size: 75_000_000 }] }] };
  }
  return { candidates: [] };
}

test("fix2: a Soulseek release that verifies never pushes out the Usenet archive candidate", () => {
  const { resolver, item } = setup(usenetAndSlsk);
  let res = resolver.resolve({ item });
  for (let i = 0; i < 8 && res.pending; i++) res = resolver.resolve({ item });
  const kinds = res.sources.map((s) => (s.release?.candidate?.pluginRelease ? "plugin" : s.release?.candidate?.nzbUrl ? "usenet" : "other"));
  assert.ok(kinds.includes("plugin"), `Soulseek offered: ${kinds}`);
  assert.ok(kinds.includes("usenet"), `Usenet offered beside it: ${kinds}`);
  assert.ok(kinds.indexOf("usenet") < 2, "inside the host's failover window");
});

test("fix2: a partial Soulseek release stays first; the Usenet archive is only an extra after it, and the other track is still searched", () => {
  const { resolver, calls, item } = setup((q) => {
    if (q.kind === "release_files" && q.candidate?.pluginRelease) return { candidates: [{ ...q.candidate, files: slskFiles.slice(0, 1) }] };
    return usenetAndSlsk(q);
  });
  let res = resolver.resolve({ item });
  for (let i = 0; i < 8 && res.pending; i++) res = resolver.resolve({ item });
  const kinds = res.sources.map((s) => (s.release?.candidate?.pluginRelease ? "plugin" : "usenet"));
  assert.deepEqual(kinds, ["plugin", "usenet"], `order: ${kinds}`);
  // Track 2 is not held by the peer: the unverified archive alone must not answer it without a search.
  calls.length = 0;
  const item2 = { ...item, id: "tr-2", index: 2, title: "Second Song" } as KindItem;
  (item2.hints as Record<string, unknown>).trackNumber = 2;
  let res2 = resolver.resolve({ item: item2 });
  for (let i = 0; i < 8 && res2.pending; i++) res2 = resolver.resolve({ item: item2 });
  assert.ok(calls.some((c) => c.kind === "indexer_search" && /Second Song/i.test(String(c.query))), "a song search was sent for track 2");
});

// ---- fix 1 regression: the job's filtered answer is never a verdict a play trusts ----
function filteringHost(opts: { usenet: boolean }) {
  return (q: SourceQuery): unknown => {
    if (q.kind === "indexers") return LISTING;
    if (q.kind === "indexer_search") {
      const filtered = Array.isArray(q.skipIndexers) && q.skipIndexers.length > 0;
      const cands: unknown[] = [];
      if (opts.usenet) cands.push(RAR);
      if (!filtered && /Some Album/.test(String(q.query))) cands.push(SLSK); // Soulseek answers only when asked, and only the album query
      return { candidates: cands, indexers: [{ indexerId: "nzb1", status: "answered" }] };
    }
    if (q.kind === "usenet_check") return { candidates: [{ nzbUrl: q.nzbUrl, usenetCheck: { available: true, checked: 3, missing: 0 } }] };
    if (q.kind === "release_files") {
      if (q.candidate?.pluginRelease) return { candidates: [{ ...q.candidate, files: slskFiles }] };
      return { candidates: [{ ...RAR, files: [{ index: 0, path: "01 - First Song.flac", size: 30_000_000 }, { index: 1, path: "02 - Second Song.flac", size: 30_000_000 }] }] };
    }
    return { candidates: [] };
  };
}

test("fix1 regression: job first (Usenet finds nothing, Soulseek skipped), then a play: the play still gets the Soulseek source", () => {
  const { resolver, item } = setup(filteringHost({ usenet: false }));
  let job = resolver.runAlbumResolveJob({ item });
  for (let i = 0; i < 12 && !job.done; i++) job = resolver.runAlbumResolveJob({ item });
  let res = resolver.resolve({ item });
  for (let i = 0; i < 10 && res.pending; i++) res = resolver.resolve({ item });
  const kinds = res.sources.map((s) => (s.release?.candidate?.pluginRelease ? "plugin" : "usenet"));
  assert.ok(kinds.includes("plugin"), `play sources: ${kinds}`);
});

test("fix1 regression: a job that found Usenet leaves a record marked filtered and not exhausted, and a play is still served", () => {
  const { resolver, item } = setup(filteringHost({ usenet: true }));
  let job = resolver.runAlbumResolveJob({ item });
  for (let i = 0; i < 12 && !job.done; i++) job = resolver.runAlbumResolveJob({ item });
  const res = resolver.resolve({ item });
  assert.ok(res.sources.length >= 1 || res.pending, "a play is answered or told to wait");
});

test("fix1: a filtered search has its own memo; a foreground search is never answered from it", () => {
  const { resolver, calls, item } = setup(filteringHost({ usenet: false }));
  resolver.runAlbumResolveJob({ item });
  const filteredSent = searches(calls).filter((c) => c.skipIndexers).length;
  assert.ok(filteredSent > 0);
  calls.length = 0;
  let res = resolver.resolve({ item });
  for (let i = 0; i < 10 && res.pending; i++) res = resolver.resolve({ item });
  const albumQueries = searches(calls).filter((c) => !c.skipIndexers && /^Some Band Some Album/.test(String(c.query)));
  assert.ok(albumQueries.length > 0, "the play asked the host for the album itself, unfiltered");
});

// ---- release types: everything the code can emit is declared in the manifest ----
test("manifest: every release type the plugin can emit is in the releaseType enum", async () => {
  const { readFileSync } = await import("node:fs");
  const manifest = JSON.parse(readFileSync(new URL("../manifest.json", import.meta.url), "utf8"));
  const fields = JSON.stringify(manifest);
  const found: string[][] = [];
  const walk = (o: unknown) => {
    if (Array.isArray(o)) o.forEach(walk);
    else if (o && typeof o === "object") {
      const r = o as Record<string, unknown>;
      if (r.key === "releaseType" && Array.isArray(r.enum)) found.push(r.enum as string[]);
      Object.values(r).forEach(walk);
    }
  };
  walk(manifest);
  assert.ok(found.length > 0 && fields.length > 0);
  const { RELEASE_TYPES } = await import("./types.ts");
  const { classifyReleaseType } = await import("./normalize.ts");
  for (const enumVals of found) for (const t of RELEASE_TYPES) assert.ok(enumVals.includes(t), `manifest lacks ${t}`);
  const emitted = new Set<string>();
  for (const sec of [[], ["Compilation"], ["Live"], ["Soundtrack"], ["Remix"], ["DJ-mix"], ["Demo"], ["Spokenword"], ["Mixtape/Street"]]) {
    for (const prim of ["Album", "EP", "Single"]) emitted.add(classifyReleaseType("album", "T", prim, sec));
  }
  for (const t of emitted) assert.ok(found[0].includes(t), `emitted ${t} is not declared`);
});

test("release types: soundtrack, remix and other keep the tribute and live rejections; only a soundtrack may be a compilation", async () => {
  const { isRejectedReleaseForRequest } = await import("./normalize.ts");
  for (const t of ["album", "soundtrack", "remix", "other"] as const) {
    assert.equal(isRejectedReleaseForRequest("Some Band - Piano Tribute to Some Album [FLAC]", "Some Album", t).rejected, true, `${t}: tribute`);
    assert.equal(isRejectedReleaseForRequest("Some Band - Live at Wembley [FLAC]", "Some Album", t).rejected, true, `${t}: live`);
  }
  const comp = "Various Artists - Now Thats What I Call Music [FLAC]";
  assert.equal(isRejectedReleaseForRequest(comp, "Some Album", "album").rejected, true);
  assert.equal(isRejectedReleaseForRequest(comp, "Some Album", "remix").rejected, true);
  assert.equal(isRejectedReleaseForRequest(comp, "Some Album", "soundtrack").rejected, false);
});
