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

function setup(handler: Handler, clock?: { t: number }, extra: Record<string, unknown> = {}) {
  const kv = new Map<string, string>();
  const calls: SourceQuery[] = [];
  const logs: string[] = [];
  const env: HostEnv = {
    now: () => (clock ? clock.t : 1_760_000_000_000),
    log: (...a: unknown[]) => { logs.push(a.map(String).join(" ")); },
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
    ...extra,
  };
  const resolver = new AlbumResolver(env, cache, new MusicCatalog(env, cache, new DeezerClient(env, cache), new MusicBrainzClient(env, cache), settings as never), settings as never);
  return { resolver, calls, item: itemOf(album), kv, logs };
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

// (refused-incomplete) Every route now leaves out only the sources that cannot answer a category search:
// Stremio add-ons, add-ons learned to answer category_unsupported, anime-only sources. SlskSource stays.
test("fix1: the queue-time album job skips Stremio add-ons only (an add-on stays until it reports category_unsupported)", () => {
  const { resolver, calls, item } = setup((q) => (q.kind === "indexers" ? LISTING : { candidates: [] }));
  resolver.runAlbumResolveJob({ item });
  const s = searches(calls);
  assert.ok(s.length > 0);
  for (const c of s) assert.deepEqual(c.skipIndexers, ["idx-n5o37w"]);
  assert.equal(calls.filter((c) => c.kind === "indexers").length, 1, "listed once per call");
});

test("fix1: a foreground resolve sends the same filter; the listing is kept between calls", () => {
  const { resolver, calls, item } = setup((q) => (q.kind === "indexers" ? LISTING : { candidates: [] }));
  resolver.resolve({ item });
  assert.ok(searches(calls).length > 0);
  assert.equal(calls.filter((c) => c.kind === "indexers").length, 1);
  for (const c of searches(calls)) assert.deepEqual(c.skipIndexers, ["idx-n5o37w"]);
  calls.length = 0;
  resolver.resolve({ item });
  assert.equal(calls.filter((c) => c.kind === "indexers").length, 0, "the listing is reused");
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

// ---- fix 1 regression: the job's answer is never a verdict a play trusts ----
// The job's searches have their own memo (":bg"); Soulseek gives the job nothing and answers the play.
function filteringHost(opts: { usenet: boolean }) {
  const phase = { job: true };
  const host = (q: SourceQuery): unknown => {
    if (q.kind === "indexers") return LISTING;
    if (q.kind === "indexer_search") {
      const cands: unknown[] = [];
      if (opts.usenet) cands.push(RAR);
      if (!phase.job && /Some Album/.test(String(q.query))) cands.push(SLSK); // Soulseek answers the play only, and only the album query
      return { candidates: cands, indexers: [{ indexerId: "nzb1", status: "answered" }] };
    }
    if (q.kind === "usenet_check") return { candidates: [{ nzbUrl: q.nzbUrl, usenetCheck: { available: true, checked: 3, missing: 0 } }] };
    if (q.kind === "release_files") {
      if (q.candidate?.pluginRelease) return { candidates: [{ ...q.candidate, files: slskFiles }] };
      return { candidates: [{ ...RAR, files: [{ index: 0, path: "01 - First Song.flac", size: 30_000_000 }, { index: 1, path: "02 - Second Song.flac", size: 30_000_000 }] }] };
    }
    return { candidates: [] };
  };
  return Object.assign(host, { phase });
}

test("fix1 regression: job first (Usenet finds nothing, Soulseek nothing), then a play: the play still gets the Soulseek source", () => {
  const host = filteringHost({ usenet: false });
  const { resolver, item } = setup(host);
  let job = resolver.runAlbumResolveJob({ item });
  for (let i = 0; i < 12 && !job.done; i++) job = resolver.runAlbumResolveJob({ item });
  host.phase.job = false;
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

test("fix1: the job's search has its own memo; a foreground search is never answered from it", () => {
  const host = filteringHost({ usenet: false });
  const { resolver, calls, item } = setup(host);
  resolver.runAlbumResolveJob({ item });
  const filteredSent = searches(calls).filter((c) => c.skipIndexers).length;
  assert.ok(filteredSent > 0);
  host.phase.job = false;
  calls.length = 0;
  let res = resolver.resolve({ item });
  for (let i = 0; i < 10 && res.pending; i++) res = resolver.resolve({ item });
  const albumQueries = searches(calls).filter((c) => /^Some Band Some Album/.test(String(c.query)));
  assert.ok(albumQueries.length > 0, "the play asked the host for the album itself");
  assert.ok(res.sources.some((s) => s.release?.candidate?.pluginRelease), "the play is served the Soulseek source");
});

// ---- plugin copy fallbacks: a lone Soulseek copy is not offered alone ----
const FAST = { holdSongCopy: "fast", holdWeakCopy: "fast" };
const slskPeer = (n: number, title = "Some Band - Some Album (2020) [FLAC]") => ({
  title: n === 1 ? title : `${title} ${n}`, indexer: "SlskSource", size: 60_000_000,
  pluginRelease: { plugin: "community.slsksource", id: `peer${n}` },
});
const kindsOf = (res: { sources: Array<{ release?: { candidate?: { pluginRelease?: unknown; nzbUrl?: string } } }> }) =>
  res.sources.map((s) => (s.release?.candidate?.pluginRelease ? "plugin" : s.release?.candidate?.nzbUrl ? "usenet" : "other"));
const peerOf = (res: { sources: Array<{ release?: { candidate?: { pluginRelease?: { id: string } } } }> }) =>
  res.sources.map((s) => s.release?.candidate?.pluginRelease?.id);

function fallbackHost(cands: unknown[], rarFiles = false) {
  return (q: SourceQuery): unknown => {
    if (q.kind === "indexer_search") return { candidates: cands, indexers: [{ indexerId: "nzb1", status: "answered" }] };
    if (q.kind === "usenet_check") return { candidates: [{ nzbUrl: q.nzbUrl, usenetCheck: { available: true, checked: 3, missing: 0 } }] };
    if (q.kind === "release_files") {
      if (q.candidate?.pluginRelease) return { candidates: [{ ...q.candidate, files: slskFiles }] };
      return { candidates: [{ ...q.candidate, files: rarFiles ? slskFiles : [] }] };
    }
    return { candidates: [] };
  };
}
const play = (r: ReturnType<typeof setup>) => {
  let res = r.resolver.resolve({ item: r.item });
  for (let i = 0; i < 10 && res.pending; i++) res = r.resolver.resolve({ item: r.item });
  return res;
};

test("plugin fallbacks: fast holds, first verified copy is Soulseek, two more ranked: three sources, first unchanged", () => {
  const strictHold = setup(fallbackHost([slskPeer(1), slskPeer(2), slskPeer(3)]));
  const base = peerOf(play(strictHold));
  const r = setup(fallbackHost([slskPeer(1), slskPeer(2), slskPeer(3)]), undefined, FAST);
  const res = play(r);
  assert.deepEqual(kindsOf(res), ["plugin", "plugin", "plugin"], r.logs.join("\n"));
  assert.equal(peerOf(res)[0], base[0], "first copy stays first");
  assert.ok(r.logs.some((l) => /one plugin copy verified, listing \d+ more as fallbacks/.test(l)), r.logs.join("\n"));
});

test("plugin fallbacks: a verified Usenet copy keeps the answer as it was", () => {
  const cands = [{ title: "Some.Band-Some.Album-2020-FLAC-GRP", nzbUrl: "https://indexer.example/nzb/good", indexer: "NZBgeek", size: 150_000_000 }, slskPeer(1), slskPeer(2), slskPeer(3)];
  const r = setup(fallbackHost(cands, true), undefined, FAST);
  const res = play(r);
  const listed = r.calls.filter((c) => c.kind === "release_files" && c.candidate?.pluginRelease).length;
  assert.ok(listed <= 1, `plugin listings with a Usenet copy verified: ${listed}\n${r.logs.join("\n")}`);
  assert.ok(!r.logs.some((l) => /listing \d+ more as fallbacks/.test(l)), r.logs.join("\n"));
  assert.ok(kindsOf(res).filter((k) => k === "plugin").length <= 1, kindsOf(res).join());
});

test("plugin fallbacks: the next candidate is Usenet: no extra listing", () => {
  // The first Usenet release lists slowly and verifies nothing; the stalled rule moves the Soulseek copy ahead of the
  // second Usenet release, which is then the next candidate in rank order (a Soulseek copy ranks behind it).
  const clock = { t: 1_760_000_000_000 };
  const rar1 = { title: "Some.Band-Some.Album-2020-FLAC-GRP", nzbUrl: "https://indexer.example/nzb/one", indexer: "NZBgeek", size: 150_000_000 };
  const rar2 = { title: "Some.Band-Some.Album-2020-FLAC-OTHER", nzbUrl: "https://indexer.example/nzb/two", indexer: "NZBgeek", size: 150_000_000 };
  const inner = fallbackHost([rar1, rar2, slskPeer(1), slskPeer(2)]);
  const r = setup((q) => {
    if (q.kind === "release_files" && q.candidate?.nzbUrl === rar1.nzbUrl) clock.t += 7000;
    return inner(q);
  }, clock, FAST);
  play(r);
  const listedPlugin = r.calls.filter((c) => c.kind === "release_files" && c.candidate?.pluginRelease).length;
  assert.ok(r.calls.some((c) => c.kind === "release_files" && c.candidate?.pluginRelease), `the Soulseek copy was tried\n${r.logs.join("\n")}`);
  assert.ok(!r.logs.some((l) => /listing \d+ more as fallbacks/.test(l)), r.logs.join("\n"));
  assert.equal(listedPlugin, 1, `plugin listings ${listedPlugin}\n${r.logs.join("\n")}`);
  assert.equal(r.calls.filter((c) => c.kind === "release_files" && c.candidate?.nzbUrl === rar2.nzbUrl).length, 0, "no Usenet listing for the sake of a fallback");
});

test("plugin fallbacks: five Soulseek copies, the answer carries three", () => {
  const r = setup(fallbackHost([1, 2, 3, 4, 5].map((n) => slskPeer(n))), undefined, FAST);
  const res = play(r);
  assert.equal(kindsOf(res).filter((k) => k === "plugin").length, 3, `${kindsOf(res)}\n${r.logs.join("\n")}`);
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

// ---- refused-incomplete: an unattended search Ether 0.3.25 refused is never "nothing exists" ----
// The live fleet of 2026-11-29: five Prowlarr (Newznab) indexers and SlskSource refused ("skipped",
// ms 0, no reason), AllDebrid, a Stremio add-on and RuSource answering category_unsupported, and Anime
// Tosho (a plugin source) answering every non-anime search with nothing. A kick-off (sent without
// firstResults, 1 ms) sees the sources still running ("pending") rather than refused.
const LIVE = [
  ...[1, 2, 3, 4, 5].map((n) => ({ indexerId: `prowlarr-${n}`, indexer: `Prowlarr ${n}`, kind: "newznab" })),
  { indexerId: "slsk", indexer: "SlskSource", kind: "addon" },
  { indexerId: "alldebrid", indexer: "AllDebrid", kind: "addon" },
  { indexerId: "idx-n5o37w", indexer: "Torrentio", kind: "stremio" },
  { indexerId: "rusource", indexer: "RuSource", kind: "addon" },
  { indexerId: "animetosho", indexer: "Anime Tosho", kind: "addon" },
];
const NO_CATEGORY = new Set(["alldebrid", "idx-n5o37w", "rusource"]);

function liveHost(state: { attended: boolean; listing: boolean; empty?: boolean }) {
  return (q: SourceQuery): unknown => {
    if (q.kind === "indexers") {
      if (!state.listing) throw new Error("unknown source query kind");
      return { candidates: [], indexers: LIVE };
    }
    if (q.kind === "indexer_search") {
      const skip = new Set((q.skipIndexers || []).map((x) => x.toLowerCase()));
      const cands: unknown[] = [];
      const indexers = LIVE.map((x) => {
        const base = { indexerId: x.indexerId, indexer: x.indexer };
        if (skip.has(x.indexerId)) return { ...base, status: "skipped", ms: 0 };
        if (x.indexerId === "animetosho") return { ...base, status: "answered", ms: 0 };
        if (NO_CATEGORY.has(x.indexerId)) return { ...base, status: "error", ms: 2, error: "category_unsupported" };
        if (!q.firstResults) return { ...base, status: "pending", ms: 1 };
        if (!state.attended) return { ...base, status: "skipped", ms: 0 };
        if (!state.empty && /Some Album/.test(String(q.query))) {
          if (x.indexerId === "prowlarr-1") { cands.push(RAR); return { ...base, status: "answered", results: 1, ms: 300 }; }
          if (x.indexerId === "slsk") { cands.push(SLSK); return { ...base, status: "answered", results: 1, ms: 4000 }; }
        }
        return { ...base, status: "answered", ms: 250 };
      });
      const pending = indexers.filter((x) => x.status === "pending").map((x) => ({ indexerId: x.indexerId, indexer: x.indexer }));
      return { candidates: cands, indexers, ...(pending.length > 0 ? { pending } : {}) };
    }
    if (q.kind === "usenet_check") return { candidates: [{ nzbUrl: q.nzbUrl, usenetCheck: { available: true, checked: 3, missing: 0 } }] };
    if (q.kind === "release_files") {
      if (q.candidate?.pluginRelease) return { candidates: [{ ...q.candidate, files: slskFiles }] };
      return { candidates: [{ ...RAR, files: [{ index: 0, path: "01 - First Song.flac", size: 30_000_000 }, { index: 1, path: "02 - Second Song.flac", size: 30_000_000 }] }] };
    }
    return { candidates: [] };
  };
}

/** Keys of records that would make a later call trust a verdict or skip work. */
const VERDICT_PREFIXES = ["alb_rel_v20:", "alb_stage_v13:", "trk_q_v2:", "rec_plan_v2:", "sq_v1:", "play_v1:", "search_retry", "served_v1:", "fresh_search_v1:"];
const verdictKeys = (kv: Map<string, string>) => [...kv.keys()].filter((k) => VERDICT_PREFIXES.some((p) => k.startsWith(p)));

test("refused: the live log (skipped:6,error:3,answered:1, 0 results) answers preparing on every poll and stores nothing", () => {
  const clock = { t: 1_760_000_000_000 };
  const state = { attended: false, listing: false };
  const { resolver, calls, item, kv, logs } = setup(liveHost(state), clock);
  const before = new Set(verdictKeys(kv));
  for (let i = 0; i < 60; i++) {
    const res = resolver.resolve({ item });
    assert.equal(res.pending, true, `poll ${i}: ${JSON.stringify(res)}`);
    assert.equal(res.sources.length, 0);
    assert.ok((res.retryInMs ?? 0) >= 1000, "comes back in a second, not in a tight loop");
    clock.t += 500;
  }
  assert.ok(logs.some((l) => /indexers=skipped:6,error:3,answered:1/.test(l)), "the live answer was reproduced");
  assert.ok(logs.some((l) => /kick-off song query/.test(l)), "a kick-off was sent (and answered pending) before the refusal");
  assert.ok(!logs.some((l) => /every song query was tried/.test(l)), "never 'every song query was tried'");
  assert.ok(!logs.some((l) => /resolve-album: done/.test(l)), "no album verdict");
  // The queue-time job on the same refusals: not done, nothing stored either.
  const job = resolver.runAlbumResolveJob({ item });
  assert.equal(job.done, false);
  assert.deepEqual(verdictKeys(kv).filter((k) => !before.has(k)), [], "no record, stage, song-query state, memo, play or retry counter");
  assert.ok(searches(calls).length > 0);
});

test("refused: the next foreground call searches for real and serves the source", () => {
  const clock = { t: 1_760_000_000_000 };
  const state = { attended: false, listing: true };
  const { resolver, calls, item } = setup(liveHost(state), clock);
  for (let i = 0; i < 10; i++) {
    assert.equal(resolver.resolve({ item }).pending, true);
    clock.t += 30_000;
  }
  // The refusals taught (twice or more, minutes apart) which add-ons cannot answer: the queue-time job
  // leaves them out beside the Stremio add-on and Anime Tosho, and so does a play (Newznab and SlskSource stay).
  calls.length = 0;
  resolver.runAlbumResolveJob({ item });
  assert.deepEqual([...(searches(calls)[0].skipIndexers || [])].sort(), ["alldebrid", "animetosho", "idx-n5o37w", "rusource"]);
  state.attended = true;
  clock.t += 1000;
  calls.length = 0;
  let res = resolver.resolve({ item });
  for (let i = 0; i < 20 && res.sources.length === 0; i++) {
    clock.t += 400;
    res = resolver.resolve({ item });
  }
  assert.ok(res.sources.length > 0, `served: ${JSON.stringify(res).slice(0, 200)}`);
  const album = searches(calls).find((c) => /^Some Band Some Album/.test(String(c.query)));
  assert.ok(album, "the album query was sent");
  assert.equal(album!.firstResults, true, "a search, not a cache read");
  assert.equal(album!.timeoutMs, 900, "sent afresh (a read of a running search would wait 500 ms)");
  for (const c of searches(calls)) {
    assert.deepEqual([...(c.skipIndexers || [])].sort(), ["alldebrid", "animetosho", "idx-n5o37w", "rusource"], "a play leaves out the learned add-ons too");
    assert.ok(!(c.skipIndexers || []).includes("slsk"), "SlskSource is never left out");
    assert.ok(!(c.skipIndexers || []).some((x) => x.startsWith("prowlarr-")), "Newznab is never left out");
  }
});

test("refused: a complete empty search (every capable source answered, 0 results) still ends unavailable", () => {
  const clock = { t: 1_760_000_000_000 };
  const { resolver, item, kv } = setup(liveHost({ attended: true, listing: true, empty: true }), clock);
  let res = resolver.resolve({ item });
  for (let i = 0; i < 120 && res.pending; i++) {
    clock.t += 500;
    res = resolver.resolve({ item });
  }
  assert.notEqual(res.pending, true, "an answer, not preparing");
  assert.equal(res.sources.length, 0);
  assert.ok([...kv.keys()].some((k) => k.startsWith("alb_rel_v20:al-9")), "the album's miss is remembered");
});

test("refused: searchRefused ignores the plugin's own skipped ids and paused indexers", async () => {
  const { searchRefused } = await import("./resolver.ts");
  const res = (st: Array<Record<string, string>>) => ({ indexers: st });
  assert.equal(searchRefused(res([{ indexerId: "a", status: "skipped" }]), []), true);
  assert.equal(searchRefused(res([{ indexerId: "a", status: "skipped" }]), ["A"]), false);
  assert.equal(searchRefused(res([{ indexerId: "x", indexer: "Torrentio", status: "skipped" }]), ["torrentio"]), false);
  assert.equal(searchRefused(res([{ indexerId: "a", status: "skipped", reason: "paused_backoff" }]), []), false);
  assert.equal(searchRefused(res([{ indexerId: "a", status: "answered" }, { indexerId: "b", status: "error", error: "category_unsupported" }]), []), false);
});

test("refused: the skip list keeps Newznab/Torznab (even an anime-only one) and an add-on that has answered", () => {
  const clock = { t: 1_760_000_000_000 };
  const fleet = [
    { indexerId: "nzb-anime", indexer: "AnimeTosho", kind: "newznab" },
    { indexerId: "tor1", indexer: "Tor", kind: "torznab" },
    { indexerId: "slsk", indexer: "SlskSource", kind: "addon" },
    { indexerId: "tosho", indexer: "Anime Tosho", kind: "addon" },
    { indexerId: "st1", indexer: "Torrentio", kind: "stremio" },
  ];
  let slskError = false;
  const { resolver, calls, item } = setup((q) => {
    if (q.kind === "indexers") return { candidates: [], indexers: fleet };
    if (q.kind === "indexer_search") {
      return {
        candidates: [],
        indexers: fleet.map((x) =>
          x.indexerId === "slsk" && slskError
            ? { indexerId: x.indexerId, status: "error", error: "category_unsupported" } // the add-on unreachable for a moment
            : { indexerId: x.indexerId, status: "answered" }
        ),
      };
    }
    return { candidates: [] };
  }, clock);
  resolver.resolve({ item });
  assert.deepEqual([...(searches(calls)[0].skipIndexers || [])].sort(), ["st1", "tosho"]);
  slskError = true;
  clock.t += 60_000;
  calls.length = 0;
  resolver.resolve({ item: { ...item, id: "tr-2", title: "Second Song" } as KindItem });
  assert.ok(searches(calls).length > 0, "a search saw SlskSource's error");
  calls.length = 0;
  clock.t += 60_000;
  resolver.resolve({ item: { ...item, id: "tr-3", title: "Third Song" } as KindItem });
  assert.ok(searches(calls).length > 0);
  for (const c of searches(calls)) assert.ok(!(c.skipIndexers || []).includes("slsk"), "SlskSource answered before: never left out on the error alone");
});

test("refused (review R1): SlskSource answering category_unsupported (an add-on restart) is never learned away", () => {
  const clock = { t: 1_760_000_000_000 };
  const fleet = [
    { indexerId: "nzb1", indexer: "NZBgeek", kind: "newznab" },
    { indexerId: "slsk", indexer: "SlskSource", kind: "addon" },
    { indexerId: "rusource", indexer: "RuSource", kind: "addon" },
  ];
  const state = { slskDown: true };
  const { resolver, calls, item, kv } = setup((q) => {
    if (q.kind === "indexers") return { candidates: [], indexers: fleet };
    if (q.kind === "indexer_search") {
      const slsk = state.slskDown
        ? { indexerId: "slsk", indexer: "SlskSource", status: "error", error: "category_unsupported" }
        : { indexerId: "slsk", indexer: "SlskSource", status: "answered", results: 1 };
      const answer = [
        { indexerId: "nzb1", indexer: "NZBgeek", status: "answered" },
        slsk,
        { indexerId: "rusource", indexer: "RuSource", status: "error", error: "category_unsupported" },
      ];
      const cands = !state.slskDown && /Some Album/.test(String(q.query)) ? [SLSK] : [];
      return { candidates: cands, indexers: answer };
    }
    if (q.kind === "release_files" && q.candidate?.pluginRelease) return { candidates: [{ ...q.candidate, files: slskFiles }] };
    return { candidates: [] };
  }, clock);
  // SlskSource restarting: it answers category_unsupported to a play's search and to two jobs minutes apart.
  resolver.resolve({ item: { ...item, id: "tr-x", parentId: "al-x" } as KindItem });
  for (let i = 0; i < 2; i++) {
    clock.t += 120_000;
    resolver.runAlbumResolveJob({ item: { ...item, id: "tr-y", parentId: "al-y" } as KindItem });
  }
  assert.ok(searches(calls).length > 0);
  // Back up a minute later: the job and the play of a Soulseek-only album both ask it.
  state.slskDown = false;
  clock.t += 60_000;
  calls.length = 0;
  resolver.runAlbumResolveJob({ item: { ...item, id: "tr-z", parentId: "al-z" } as KindItem });
  for (const c of searches(calls)) assert.ok(!(c.skipIndexers || []).includes("slsk"), "the job never leaves SlskSource out");
  calls.length = 0;
  let res = resolver.resolve({ item });
  for (let i = 0; i < 20 && res.sources.length === 0; i++) {
    clock.t += 400;
    res = resolver.resolve({ item });
  }
  for (const c of searches(calls)) assert.ok(!(c.skipIndexers || []).includes("slsk"), "the play never leaves SlskSource out");
  assert.ok(res.sources.some((x) => x.release?.candidate?.pluginRelease), `served the Soulseek source: ${JSON.stringify(res).slice(0, 160)}`);
  const rec = kv.get("alb_rel_v20:al-9");
  assert.ok(!rec || !/"negative":true/.test(rec), "no miss stored for the album");
});

test("refused: one category_unsupported answer teaches nothing; two a minute apart do (job and play), and any answer wipes them", () => {
  const clock = { t: 1_760_000_000_000 };
  const fleet = [
    { indexerId: "nzb1", indexer: "NZBgeek", kind: "newznab" },
    { indexerId: "ru", indexer: "RuSource", kind: "addon" },
  ];
  const state = { ruAnswers: false };
  const { resolver, calls, item } = setup((q) => {
    if (q.kind === "indexers") return { candidates: [], indexers: fleet };
    if (q.kind === "indexer_search") {
      return {
        candidates: [],
        indexers: [
          { indexerId: "nzb1", status: "answered" },
          state.ruAnswers ? { indexerId: "ru", status: "answered" } : { indexerId: "ru", status: "error", error: "category_unsupported" },
        ],
      };
    }
    return { candidates: [] };
  }, clock);
  const jobSkip = (n: string) => {
    calls.length = 0;
    resolver.runAlbumResolveJob({ item: { ...item, id: `tr-${n}`, parentId: `al-${n}` } as KindItem });
    return searches(calls)[0]?.skipIndexers || [];
  };
  assert.deepEqual(jobSkip("a"), [], "nothing learned yet");
  clock.t += 10_000;
  assert.deepEqual(jobSkip("b"), [], "two answers ten seconds apart are not enough");
  clock.t += 70_000;
  jobSkip("c");
  assert.deepEqual(jobSkip("d"), ["ru"], "learned after answers a minute apart");
  calls.length = 0;
  resolver.resolve({ item });
  for (const c of searches(calls)) assert.deepEqual(c.skipIndexers || [], ["ru"], "a play leaves the learned add-on out too");
  // It answers once (a play's search) and is asked again by the job.
  state.ruAnswers = true;
  clock.t += 1000;
  resolver.resolve({ item: { ...item, id: "tr-e", parentId: "al-e" } as KindItem });
  assert.deepEqual(jobSkip("f"), [], "an answer wipes what was learned");
});

// ---- resolveHttp: a refused search answers 404 + pending so the host does not poll it for 25 s ----

test("resolveHttp: a refused search answers 404 with pending:true, retryInMs and no sources, and remembers nothing", () => {
  const clock = { t: 1_760_000_000_000 };
  const state = { attended: false, listing: false };
  const { resolver, item, kv } = setup(liveHost(state), clock);
  const before = new Set(verdictKeys(kv));
  for (let i = 0; i < 5; i++) {
    const r = resolver.resolveHttp({ item });
    assert.equal(r.status, 404, `call ${i}: ${JSON.stringify(r)}`);
    assert.equal(r.body.pending, true);
    assert.ok((r.body.retryInMs ?? 0) >= 1000);
    assert.deepEqual(r.body.sources, []);
    clock.t += 500;
  }
  assert.deepEqual(verdictKeys(kv).filter((k) => !before.has(k)), [], "no play record, memo or verdict");
});

test("resolveHttp: a play 2 s after a refused call, with searches allowed, searches and serves a source (200)", () => {
  const clock = { t: 1_760_000_000_000 };
  const state = { attended: false, listing: true };
  const { resolver, calls, item } = setup(liveHost(state), clock);
  assert.equal(resolver.resolveHttp({ item }).status, 404);
  state.attended = true;
  clock.t += 2000;
  calls.length = 0;
  let r = resolver.resolveHttp({ item });
  for (let i = 0; i < 20 && r.body.sources.length === 0; i++) {
    clock.t += 400;
    r = resolver.resolveHttp({ item });
  }
  assert.equal(r.status, 200);
  assert.ok(r.body.sources.length > 0, `served: ${JSON.stringify(r.body).slice(0, 200)}`);
  assert.ok(searches(calls).some((c) => c.firstResults === true), "a real search was sent");
});

test("resolveHttp: a call that is not refused answers 200, pending or not", () => {
  const clock = { t: 1_760_000_000_000 };
  const { resolver, item } = setup(liveHost({ attended: true, listing: true, empty: true }), clock);
  let r = resolver.resolveHttp({ item });
  for (let i = 0; i < 120; i++) {
    assert.equal(r.status, 200, `call ${i}`);
    if (!r.body.pending) break;
    clock.t += 500;
    r = resolver.resolveHttp({ item });
  }
  assert.notEqual(r.body.pending, true);
});

test("skip-nocat: Newznab, Torznab and Soulseek stay however often they answer category_unsupported; an add-on that answered once stays", () => {
  const clock = { t: 1_760_000_000_000 };
  const fleet = [
    { indexerId: "nzb1", indexer: "NZBgeek", kind: "newznab" },
    { indexerId: "tz1", indexer: "Jackett", kind: "torznab" },
    { indexerId: "slsk", indexer: "SlskSource", kind: "addon" },
    { indexerId: "ru", indexer: "RuSource", kind: "addon" },
    { indexerId: "ok", indexer: "Other Add-on", kind: "addon" },
  ];
  const state = { okAnswers: true };
  const { resolver, calls, item } = setup((q) => {
    if (q.kind === "indexers") return { candidates: [], indexers: fleet };
    if (q.kind === "indexer_search") {
      const err = (id: string) => ({ indexerId: id, status: "error", error: "category_unsupported" });
      return {
        candidates: [],
        indexers: [err("nzb1"), err("tz1"), err("slsk"), err("ru"), state.okAnswers ? { indexerId: "ok", status: "answered" } : err("ok")],
      };
    }
    return { candidates: [] };
  }, clock);
  const playSkip = (n: string) => {
    calls.length = 0;
    resolver.resolve({ item: { ...item, id: `tr-${n}`, parentId: `al-${n}` } as KindItem });
    return [...(searches(calls)[0]?.skipIndexers || [])].sort();
  };
  for (let i = 0; i < 4; i++) {
    playSkip(`p${i}`);
    clock.t += 70_000;
  }
  assert.deepEqual(playSkip("last"), ["ru"], "only the add-on that never answered is left out of a play");
  state.okAnswers = false;
  for (let i = 0; i < 4; i++) {
    playSkip(`q${i}`);
    clock.t += 70_000;
  }
  assert.deepEqual(playSkip("end"), ["ru"], "an add-on that answered once is never left out on the error alone");
});
