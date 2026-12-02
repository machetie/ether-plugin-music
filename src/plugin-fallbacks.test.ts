// @ts-nocheck (a test file: the project has no node typings, as for the other tests)
// Plugin (Soulseek) copy fallbacks under the REAL per-call limits (no setMaxBlockingOpsPerCall): a lone Soulseek copy
// is not answered alone while more plugin copies can be listed cheaply.
import test from "node:test";
import assert from "node:assert/strict";
import type { CanonicalAlbum, HostEnv, KindItem, SourceQuery } from "./types.ts";
import { KVCache } from "./kv.ts";
import { DeezerClient } from "./deezer.ts";
import { MusicBrainzClient } from "./musicbrainz.ts";
import { MusicCatalog } from "./catalog.ts";
import { AlbumResolver } from "./resolver.ts";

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

type Handler = (q: SourceQuery, clock: { t: number }) => unknown;
/** deadline: what the host's runtime.limits() reports ("12s"); none: the legacy 5 s budget. */
function setup(handler: Handler, opts: { deadline?: string } = {}) {
  const clock = { t: 1_760_000_000_000 };
  const kv = new Map<string, string>();
  const calls: SourceQuery[] = [];
  const logs: string[] = [];
  const env = {
    now: () => clock.t,
    log: (...a: unknown[]) => { logs.push(a.map(String).join(" ")); },
    kv: {
      get: (k: string) => kv.get(k) ?? null,
      put: (k: string, v: string) => { kv.set(k, v); },
      delete: (k: string) => { kv.delete(k); },
      list: (p = "") => Array.from(kv.keys()).filter((k) => k.startsWith(p)),
    },
    http: { fetch: () => ({ status: 404, headers: {}, body: "" }) },
    settings: { get: () => ({}) },
    sources: { resolve: (q: SourceQuery) => { calls.push(q); return handler(q, clock) as never; } },
    ...(opts.deadline ? { runtime: { limits: () => ({ deadline: opts.deadline }) } } : {}),
  } as unknown as HostEnv;
  const cache = new KVCache(env);
  const album = albumOf();
  cache.set(`album_v2:${album.id}`, album, 600_000);
  const settings = {
    qualityPreference: "flac_preferred" as const, newznabCategories: "3000,3010,3040",
    videoQualityPreference: "uhd_preferred" as const, concertNewznabCategories: "2000", curatedSize: "standard" as const,
    enrichMusicBrainz: false, holdSongCopy: "fast", holdWeakCopy: "fast",
    ...(opts.deadline ? {} : { resolverBudget: "legacy" }),
  };
  const resolver = new AlbumResolver(env, cache, new MusicCatalog(env, cache, new DeezerClient(env, cache), new MusicBrainzClient(env, cache), settings as never), settings as never);
  return { resolver, calls, item: itemOf(album), logs, clock };
}

const FILES = ["01 - First Song.flac", "02 - Second Song.flac"].map((path, index) => ({ index, path, size: 30_000_000 }));
const PARTIAL = FILES.slice(0, 1);
const peer = (n: number, title = "Some Band - Some Album (2020) [FLAC]") => ({
  title: n === 1 ? title : `${title} ${n}`, indexer: "SlskSource", size: 60_000_000,
  pluginRelease: { plugin: "community.slsksource", id: `peer${n}` },
});
const kindsOf = (res: { sources: Array<{ release?: { candidate?: { pluginRelease?: unknown; nzbUrl?: string } } }> }) =>
  res.sources.map((s) => (s.release?.candidate?.pluginRelease ? "plugin" : s.release?.candidate?.nzbUrl ? "usenet" : "other"));
const peersOf = (res: { sources: Array<{ release?: { candidate?: { pluginRelease?: { id: string } } } }> }) =>
  res.sources.map((s) => s.release?.candidate?.pluginRelease?.id);

function host(cands: unknown[], opts: { filesOf?: (id: string) => typeof FILES; listMs?: number; searchMs?: number } = {}): Handler {
  return (q, clock) => {
    if (q.kind === "indexer_search") { clock.t += opts.searchMs ?? 0; return { candidates: cands, indexers: [{ indexerId: "nzb1", status: "answered" }] }; }
    if (q.kind === "usenet_check") return { candidates: [{ nzbUrl: q.nzbUrl, usenetCheck: { available: true, checked: 3, missing: 0 } }] };
    if (q.kind === "release_files") {
      if (q.candidate?.pluginRelease) {
        clock.t += opts.listMs ?? 8;
        return { candidates: [{ ...q.candidate, files: opts.filesOf ? opts.filesOf(q.candidate.pluginRelease.id) : FILES }] };
      }
      return { candidates: [{ ...q.candidate, files: [] }] };
    }
    return { candidates: [] };
  };
}
const play = (r: ReturnType<typeof setup>) => {
  let res = r.resolver.resolve({ item: r.item });
  for (let i = 0; i < 12 && res.pending; i++) res = r.resolver.resolve({ item: r.item });
  return res;
};
const FALLBACK_LINE = /one plugin copy verified, listing \d+ more as fallbacks/;

for (const [label, opts] of [["12 s deadline", { deadline: "12s" }], ["5 s legacy budget", {}]] as const) {
  test(`plugin fallbacks (${label}, real limits): first verified copy Soulseek, two more ranked: three sources, first unchanged`, () => {
    const r = setup(host([peer(1), peer(2), peer(3)]), opts);
    const res = play(r);
    assert.deepEqual(kindsOf(res), ["plugin", "plugin", "plugin"], r.logs.join("\n"));
    assert.equal(peersOf(res)[0], "peer1", "first copy stays first");
    assert.ok(r.logs.some((l) => FALLBACK_LINE.test(l)), r.logs.join("\n"));
  });

  test(`plugin fallbacks (${label}, real limits): five Soulseek copies, the answer carries three`, () => {
    const r = setup(host([1, 2, 3, 4, 5].map((n) => peer(n))), opts);
    const res = play(r);
    assert.equal(kindsOf(res).length, 3, `${kindsOf(res)}\n${r.logs.join("\n")}`);
  });

  test(`plugin fallbacks (${label}, real limits): a partial extra copy is not added`, () => {
    const r = setup(host([peer(1), peer(2), peer(3)], { filesOf: (id) => (id === "peer1" ? FILES : PARTIAL) }), opts);
    const res = play(r);
    assert.deepEqual(peersOf(res), ["peer1"], `${peersOf(res)}\n${r.logs.join("\n")}`);
  });
}

test("plugin fallbacks (real limits): no time left for another listing: one source, as before", () => {
  // The search uses 2.7 s of the 4.3 s call, the first listing 0.6 s: another one (1 s worst case) does not fit.
  const r = setup(host([peer(1), peer(2), peer(3)], { searchMs: 2700, listMs: 600 }));
  const res = play(r);
  assert.deepEqual(peersOf(res), ["peer1"], `${peersOf(res)}\n${r.logs.join("\n")}`);
});

test("plugin fallbacks (real limits): a verified Usenet copy keeps the answer as it was", () => {
  const nzb = { title: "Some.Band-Some.Album-2020-FLAC-GRP", nzbUrl: "https://indexer.example/nzb/good", indexer: "NZBgeek", size: 150_000_000 };
  const base = host([nzb, peer(1), peer(2), peer(3)]);
  const r = setup((q, c) => {
    if (q.kind === "release_files" && q.candidate?.nzbUrl) return { candidates: [{ ...q.candidate, files: FILES }] };
    return base(q, c);
  }, { deadline: "12s" });
  play(r);
  assert.ok(!r.logs.some((l) => FALLBACK_LINE.test(l)), r.logs.join("\n"));
  assert.ok(r.calls.filter((c) => c.kind === "release_files" && c.candidate?.pluginRelease).length <= 1);
});

test("plugin fallbacks (real limits): a Usenet candidate next after the Soulseek copy: no extra listing", () => {
  // The first Usenet release lists slowly and verifies nothing; the stalled rule moves the Soulseek copy ahead of the
  // second Usenet release, which is then the next candidate in rank order (a Soulseek copy ranks behind it).
  const rar1 = { title: "Some.Band-Some.Album-2020-FLAC-GRP", nzbUrl: "https://indexer.example/nzb/one", indexer: "NZBgeek", size: 150_000_000 };
  const rar2 = { title: "Some.Band-Some.Album-2020-FLAC-OTHER", nzbUrl: "https://indexer.example/nzb/two", indexer: "NZBgeek", size: 150_000_000 };
  const inner = host([rar1, rar2, peer(1), peer(2)]);
  const r = setup((q, c) => {
    if (q.kind === "release_files" && q.candidate?.nzbUrl === rar1.nzbUrl) c.t += 7000;
    return inner(q, c);
  }, { deadline: "12s" });
  play(r);
  assert.ok(r.calls.some((c) => c.kind === "release_files" && c.candidate?.pluginRelease), `the Soulseek copy was tried\n${r.logs.join("\n")}`);
  assert.ok(!r.logs.some((l) => FALLBACK_LINE.test(l)), r.logs.join("\n"));
  assert.equal(r.calls.filter((c) => c.kind === "release_files" && c.candidate?.pluginRelease).length, 1, r.logs.join("\n"));
  assert.equal(r.calls.filter((c) => c.kind === "release_files" && c.candidate?.nzbUrl === rar2.nzbUrl).length, 0, "no Usenet listing for the sake of a fallback");
});
