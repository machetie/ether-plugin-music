import test from "node:test";
import assert from "node:assert/strict";
import type {
  CanonicalAlbum,
  HostEnv,
  KindItem,
  KindResolveRequest,
  SourceCandidate,
  SourceQuery,
  VerifiedAlbumRelease,
} from "./types.ts";
import { KVCache, isHostFaultOrAbort, parseDeadlineMs, readSettings } from "./kv.ts";
import { KV_KEYS } from "./kvkeys.ts";
import { DeezerClient } from "./deezer.ts";
import { MusicBrainzClient } from "./musicbrainz.ts";
import { MusicCatalog } from "./catalog.ts";
import {
  stripEditionSuffix,
  normalizeText,
  indexerQueryText,
  joinedArtistSpelling,
  coreReleaseTitle,
  coreTrackTitle,
  trackQueryVariants,
} from "./normalize.ts";
import {
  AlbumResolver,
  albumCacheKey,
  archiveMembersContradictAlbum,
  buildArchiveTrackHint,
  candidateRefOf,
  classifyReleaseQuality,
  classifyVideoQuality,
  durationToleranceFor,
  fileNamesTrack,
  expandReleaseFiles,
  formatDroppedAtNameRanking,
  formatRankedCandidates,
  isReleaseExcluded,
  isStrictlyNarrowerQuery,
  isUsenetCandidate,
  matchAlbumReleaseFiles,
  matchTracksInRelease,
  pickRecordingReleases,
  matchConcertReleaseFiles,
  preScoreAlbumCandidate,
  preScoreConcertCandidate,
  searchIncomplete,
  searchRefused,
  searchMemoKey,
  setMaxBlockingOpsPerCall,
  setCheckBesideDefault,
  callBudgetFor,
  shortDeadlineBudgetFor,
} from "./resolver.ts";

// The fake host here has no latency, so most tests here check WHAT is accepted, not how a play is split into
// calls: they run without the per-call ceiling of blocking operations. The cold-start tests below use the real one.
setMaxBlockingOpsPerCall(1000);
// The tests below pin the behaviour without a usenet_check beside the listing (firstpress.test.ts covers checkBesideListing).
setCheckBesideDefault(false);
/** A test that runs with the real ceiling of blocking host operations per call. */
function coldTest(name: string, fn: () => void): void {
  test(name, () => {
    const before = setMaxBlockingOpsPerCall(2);
    try { fn(); } finally { setMaxBlockingOpsPerCall(before); }
  });
}
import { buildConcertItem, getCuratedConcertById } from "./concerts.ts";
import { isRejectedReleaseForRequest, isWrongVersionRelease, parseTrackFilename } from "./normalize.ts";

function makeFakeHost(opts: {
  onResolve?: HostEnv["sources"]["resolve"];
  settings?: Record<string, unknown>;
} = {}): { env: HostEnv; kvMap: Map<string, string>; calls: SourceQuery[] } {
  const kvMap = new Map<string, string>();
  const calls: SourceQuery[] = [];
  let now = 1_760_000_000_000;
  const env: HostEnv = {
    now: () => now,
    log: () => {},
    kv: {
      get: (k) => kvMap.get(k) ?? null,
      put: (k, v) => { kvMap.set(k, v); },
      delete: (k) => { kvMap.delete(k); },
      list: (prefix = "") => Array.from(kvMap.keys()).filter((k) => k.startsWith(prefix)),
    },
    http: {
      fetch: () => ({ status: 404, body: "" }),
    },
    settings: {
      get: () => opts.settings || {},
    },
    sources: {
      resolve: (q) => {
        calls.push(q);
        return opts.onResolve ? opts.onResolve(q) : { candidates: [] };
      },
    },
  };
  return { env, kvMap, calls };
}

function sampleDiscoveryAlbum(): CanonicalAlbum {
  return {
    id: "al-302127",
    deezerAlbumId: 302127,
    artistId: "ar-27",
    deezerArtistId: 27,
    artistName: "Daft Punk",
    title: "Discovery",
    releaseDate: "2001-03-07",
    year: 2001,
    releaseType: "album",
    genres: ["Electronic"],
    label: "Daft Life Ltd.",
    fans: 345823,
    durationSec: 1200,
    trackCount: 4,
    discCount: 1,
    coverXL: "https://example.test/cover.jpg",
    coverBig: "https://example.test/cover500.jpg",
    curation: ["classic-album"],
    tracks: [
      { id: "tr-1", deezerTrackId: 1, title: "One More Time", disc: 1, trackNumber: 1, durationSec: 320, explicit: false, artistName: "Daft Punk" },
      { id: "tr-2", deezerTrackId: 2, title: "Aerodynamic", disc: 1, trackNumber: 2, durationSec: 212, explicit: false, artistName: "Daft Punk" },
      { id: "tr-3", deezerTrackId: 3, title: "Digital Love", disc: 1, trackNumber: 3, durationSec: 301, explicit: false, artistName: "Daft Punk" },
      { id: "tr-4", deezerTrackId: 4, title: "Harder, Better, Faster, Stronger", disc: 1, trackNumber: 4, durationSec: 224, explicit: false, artistName: "Daft Punk" },
    ],
  };
}

function trackItemFor(album: CanonicalAlbum, trackIdx: number): KindItem {
  const tr = album.tracks[trackIdx];
  return {
    id: tr.id,
    level: "track",
    parentId: album.id,
    index: trackIdx + 1,
    title: tr.title,
    playable: true,
    year: album.year,
    fields: {
      artistName: album.artistName,
      albumTitle: album.title,
      duration: tr.durationSec,
      disc: tr.disc,
    },
    hints: {
      albumId: album.id,
      deezerAlbumId: album.deezerAlbumId,
      deezerTrackId: tr.deezerTrackId,
      artistName: album.artistName,
      albumTitle: album.title,
      year: album.year,
      releaseType: album.releaseType,
      disc: tr.disc,
      trackNumber: tr.trackNumber,
      durationSec: tr.durationSec,
    },
  };
}

test("rejects compilations, discographies, live bootlegs, and tributes for studio albums", () => {
  assert.equal(isRejectedReleaseForRequest("Daft Punk - Greatest Hits (2010) FLAC", "Discovery", "album").rejected, true);
  assert.equal(isRejectedReleaseForRequest("Daft Punk - Complete Discography 1997-2013 FLAC", "Discovery", "album").rejected, true);
  assert.equal(isRejectedReleaseForRequest("Daft Punk - Live at Bercy (2007) FLAC", "Discovery", "album").rejected, true);
  assert.equal(isRejectedReleaseForRequest("Piano Tribute to Daft Punk - Discovery (2015) MP3", "Discovery", "album").rejected, true);
  assert.equal(isRejectedReleaseForRequest("Daft Punk - Discovery (2001) [WEB FLAC]", "Discovery", "album").rejected, false);
  // Genuine live album request should NOT reject live recordings
  assert.equal(isRejectedReleaseForRequest("Daft Punk - Alive 2007 (Live at Bercy) FLAC", "Alive 2007 (Live)", "live").rejected, false);
});

test("quality preference ranks FLAC > ALAC/WAV > MP3 320 > lower lossy and obeys lossless_only", () => {
  const flac = classifyReleaseQuality("Daft Punk - Discovery (2001) [WEB FLAC]", undefined, "flac_preferred");
  const alac = classifyReleaseQuality("Daft Punk - Discovery (2001) [ALAC]", undefined, "flac_preferred");
  const mp3 = classifyReleaseQuality("Daft Punk - Discovery (2001) [MP3 320]", undefined, "flac_preferred");
  const low = classifyReleaseQuality("Daft Punk - Discovery (2001) [MP3 128]", undefined, "flac_preferred");
  assert.ok(flac.points > alac.points);
  assert.ok(alac.points > mp3.points);
  assert.ok(mp3.points > low.points);

  const mp3LosslessOnly = classifyReleaseQuality("Daft Punk - Discovery (2001) [MP3 320]", undefined, "lossless_only");
  assert.ok(mp3LosslessOnly.points < 0);
});

test("parses single-disc and multi-disc track filenames cleanly", () => {
  assert.deepEqual(
    { disc: parseTrackFilename("01 - One More Time.flac").disc, track: parseTrackFilename("01 - One More Time.flac").track, title: parseTrackFilename("01 - One More Time.flac").titleGuess },
    { disc: null, track: 1, title: "One More Time" }
  );
  const d2 = parseTrackFilename("CD2/2-03. Daft Punk - Digital Love.flac", 2);
  assert.equal(d2.disc, 2);
  assert.equal(d2.track, 3);
  assert.equal(d2.titleGuess, "Digital Love");

  const compact = parseTrackFilename("204 - Harder Better Faster Stronger.flac", 2);
  assert.equal(compact.disc, 2);
  assert.equal(compact.track, 4);
});

test("matchAlbumReleaseFiles maps tracks uniquely, ignores artwork/log/cue, and rejects mismatched track counts", () => {
  const album = sampleDiscoveryAlbum();

  // Exact album + non-audio extras (cover.jpg, album.log, album.cue, par2)
  const goodFiles = [
    { index: 0, path: "Discovery/cover.jpg", size: 120_000 },
    { index: 1, path: "Discovery/01 - One More Time.flac", size: 36_800_000 },
    { index: 2, path: "Discovery/02 - Aerodynamic.flac", size: 24_400_000 },
    { index: 3, path: "Discovery/03 - Digital Love.flac", size: 34_600_000 },
    { index: 4, path: "Discovery/04 - Harder, Better, Faster, Stronger.flac", size: 25_700_000 },
    { index: 5, path: "Discovery/Discovery.cue", size: 2_048 },
    { index: 6, path: "Discovery/Discovery.log", size: 4_096 },
  ];
  const res = matchAlbumReleaseFiles(album, "Daft Punk - Discovery (2001) [FLAC]", goodFiles, "flac_preferred");
  assert.equal(res.matched, true);
  assert.equal(res.tracks["tr-1"].fileIndex, 1);
  assert.equal(res.tracks["tr-1"].mime, "audio/flac");
  assert.equal(res.tracks["tr-3"].fileIndex, 3);
  assert.equal(res.tracks["tr-4"].file, "Discovery/04 - Harder, Better, Faster, Stronger.flac");

  // Incomplete release (missing track 4) must be rejected
  const incomplete = matchAlbumReleaseFiles(album, "Daft Punk - Discovery (2001) FLAC", goodFiles.slice(0, 4), "flac_preferred");
  assert.equal(incomplete.matched, false);
  assert.match(incomplete.reason || "", /incomplete/i);

  // Huge multi-album pack (20 files vs 4 expected) must be rejected
  const hugePack = Array.from({ length: 20 }, (_, i) => ({
    index: i,
    path: `Discography/${String(i + 1).padStart(2, "0")} - Track ${i + 1}.flac`,
    size: 25_000_000,
  }));
  const tooMany = matchAlbumReleaseFiles(album, "Daft Punk - Discovery FLAC", hugePack, "flac_preferred");
  assert.equal(tooMany.matched, false);
  assert.match(tooMany.reason || "", /mismatched track count/i);
});

test("matchAlbumReleaseFiles handles multi-disc albums accurately", () => {
  const multi: CanonicalAlbum = {
    ...sampleDiscoveryAlbum(),
    id: "al-multi",
    title: "The Wall",
    artistName: "Pink Floyd",
    year: 1979,
    trackCount: 4,
    discCount: 2,
    tracks: [
      { id: "tr-d1-1", deezerTrackId: 101, title: "In the Flesh?", disc: 1, trackNumber: 1, durationSec: 199, explicit: false, artistName: "Pink Floyd" },
      { id: "tr-d1-2", deezerTrackId: 102, title: "The Thin Ice", disc: 1, trackNumber: 2, durationSec: 147, explicit: false, artistName: "Pink Floyd" },
      { id: "tr-d2-1", deezerTrackId: 201, title: "Hey You", disc: 2, trackNumber: 1, durationSec: 280, explicit: false, artistName: "Pink Floyd" },
      { id: "tr-d2-2", deezerTrackId: 202, title: "Comfortably Numb", disc: 2, trackNumber: 2, durationSec: 382, explicit: false, artistName: "Pink Floyd" },
    ],
  };

  const files = [
    { index: 0, path: "CD1/01 - In the Flesh.flac", size: 22_000_000 },
    { index: 1, path: "CD1/02 - The Thin Ice.flac", size: 17_000_000 },
    { index: 2, path: "CD2/01 - Hey You.flac", size: 32_000_000 },
    { index: 3, path: "CD2/02 - Comfortably Numb.flac", size: 44_000_000 },
  ];
  const res = matchAlbumReleaseFiles(multi, "Pink Floyd - The Wall (1979) [2CD FLAC]", files, "flac_preferred");
  assert.equal(res.matched, true);
  assert.equal(res.tracks["tr-d1-1"].fileIndex, 0);
  assert.equal(res.tracks["tr-d2-1"].fileIndex, 2);
  assert.equal(res.tracks["tr-d2-2"].fileIndex, 3);
});

test("album-unit resolution resolves ONCE for track 1, prefers FLAC over MP3 320, and serves track 2..4 instantaneously from KV with failover", () => {
  const album = sampleDiscoveryAlbum();
  const flacCand: SourceCandidate = {
    infoHash: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    title: "Daft Punk - Discovery (2001) [WEB FLAC]",
    size: 130_000_000,
    indexer: "Redacted",
  };
  const mp3Cand: SourceCandidate = {
    nzbUrl: "https://nzb.test/discovery-mp3.nzb",
    title: "Daft Punk - Discovery (2001) [MP3 320]",
    size: 42_000_000,
    indexer: "NZBgeek",
  };
  const compCand: SourceCandidate = {
    infoHash: "cccccccccccccccccccccccccccccccccccccccc",
    title: "Daft Punk - Greatest Hits (2010) [FLAC]",
    size: 200_000_000,
    indexer: "Tracker",
  };

  const { env, calls } = makeFakeHost({
    onResolve: (q) => {
      if (q.kind === "indexer_search") {
        assert.equal(q.category, "3000,3010,3040");
        return { candidates: [compCand, mp3Cand, flacCand] };
      }
      if (q.kind === "debrid_check") {
        return {
          candidates: (q.infoHashes || []).map((h) => ({ infoHash: h, cached: h === flacCand.infoHash })),
        };
      }
      if (q.kind === "release_files") {
        if (q.candidate?.infoHash === flacCand.infoHash) {
          return {
            candidates: [{
              ...flacCand,
              cached: true,
              files: [
                { index: 0, path: "01 - One More Time.flac", size: 36_800_000 },
                { index: 1, path: "02 - Aerodynamic.flac", size: 24_400_000 },
                { index: 2, path: "03 - Digital Love.flac", size: 34_600_000 },
                { index: 3, path: "04 - Harder, Better, Faster, Stronger.flac", size: 25_700_000 },
              ],
            }],
          };
        }
        if (q.candidate?.nzbUrl === mp3Cand.nzbUrl) {
          return {
            candidates: [{
              ...mp3Cand,
              files: [
                { index: 0, path: "01. One More Time.mp3", size: 12_800_000 },
                { index: 1, path: "02. Aerodynamic.mp3", size: 8_400_000 },
                { index: 2, path: "03. Digital Love.mp3", size: 12_000_000 },
                { index: 3, path: "04. Harder Better Faster Stronger.mp3", size: 8_900_000 },
              ],
            }],
          };
        }
      }
      return { candidates: [] };
    },
  });

  const cache = new KVCache(env);
  cache.set("album_v2:al-302127", album, 60_000);
  const settings = {
    qualityPreference: "flac_preferred" as const,
    newznabCategories: "3000,3010,3040",
    videoQualityPreference: "uhd_preferred" as const,
    concertNewznabCategories: "2000,2040,2045,3020,5000",
    curatedSize: "standard" as const,
    enrichMusicBrainz: false,
  };
  const catalog = new MusicCatalog(env, cache, new DeezerClient(env, cache), new MusicBrainzClient(env, cache), settings);
  const resolver = new AlbumResolver(env, cache, catalog, settings);

  // 1. Track 1 cold resolve completes album-unit resolution on first call when fast (preferring FLAC!)
  const req1: KindResolveRequest = { item: trackItemFor(album, 0) };
  const hot1 = resolver.resolve(req1);
  assert.equal(hot1.pending, undefined);
  assert.ok(hot1.sources.length >= 1);
  assert.equal(hot1.sources[0].mime, "audio/flac");
  assert.equal(hot1.sources[0].release?.fileIndex, 0);
  assert.equal(hot1.sources[0].release?.file, "01 - One More Time.flac");
  const callsAfterCold = calls.length;

  // 2. Track 3 plays immediately from the SAME cached album release with ZERO source queries!
  const hot3 = resolver.resolve({ item: trackItemFor(album, 2) });
  assert.equal(hot3.pending, undefined);
  assert.equal(hot3.sources[0].mime, "audio/flac");
  assert.equal(hot3.sources[0].release?.fileIndex, 2);
  assert.equal(hot3.sources[0].release?.file, "03 - Digital Love.flac");
  assert.equal(calls.length, callsAfterCold);

  // 3. Failover: if FLAC release is excluded by client, automatically yields MP3 320 release!
  const failover = resolver.resolve({
    item: trackItemFor(album, 2),
    client: { exclude: [hot3.sources[0].id] },
  });
  assert.equal(failover.sources.length, 1);
  assert.equal(failover.sources[0].mime, "audio/mpeg");
  assert.equal(failover.sources[0].size, undefined);
  assert.equal(failover.sources[0].release?.fileIndex, 2);
  assert.equal(failover.sources[0].release?.file, "03. Digital Love.mp3");
});

test("preScoreAlbumCandidate rejects uncached torrents & honors compilation guard", () => {
  const album = { artistName: "Daft Punk", title: "Discovery", year: 2001, releaseType: "album" as const, durationSec: 3662 };
  const good = preScoreAlbumCandidate(
    { title: "Daft Punk - Discovery (2001) [WEB FLAC]", cached: true, infoHash: "abc", size: 420_000_000 },
    album,
    "flac_preferred"
  );
  assert.equal(good.accepted, true);

  const wrongArtist = preScoreAlbumCandidate(
    { title: "Mike Oldfield - Discovery (1984) [FLAC]", cached: true, infoHash: "def", size: 300_000_000 },
    album,
    "flac_preferred"
  );
  assert.equal(wrongArtist.accepted, false);
});

test("isUsenetCandidate accepts real NZB candidates and rejects Cardigann torrent URLs", () => {
  assert.equal(
    isUsenetCandidate({
      nzbUrl: "https://api.nzbgeek.info/api?t=get&id=abc123",
      indexer: "NZBgeek",
      title: "Miles Davis - Kind of Blue (1959) [FLAC]",
    }),
    true
  );
  assert.equal(
    isUsenetCandidate({
      nzbUrl: "https://www.limetorrents.fun/Miles-Davis-torrent-19999846.html",
      indexer: "LimeTorrents",
      seeders: 12,
      title: "Miles Davis - Kind of Blue (1959) [FLAC]",
    }),
    false
  );
  assert.equal(
    isUsenetCandidate({
      nzbUrl: "https://example.org/download.torrent",
      indexer: "SomeIndexer",
      seeders: 4,
      title: "Daft Punk - Discovery (2001) [FLAC]",
    }),
    false
  );
});

test("stripEditionSuffix strips ordinal anniversary and reissue tags", () => {
  assert.equal(stripEditionSuffix("Back To Black (20th Anniversary Edition)"), "Back To Black");
  assert.equal(stripEditionSuffix("OK Computer (25th Anniversary Super Deluxe)"), "OK Computer");
  assert.equal(stripEditionSuffix("1 (Remastered 2015)"), "1");
  assert.equal(stripEditionSuffix("Rumours - 35th Anniversary Deluxe Edition"), "Rumours");
  assert.equal(stripEditionSuffix("72 Seasons"), "72 Seasons");
  assert.equal(normalizeText("Lux Æterna"), "lux aeterna");
  assert.equal(normalizeText("Tool - Ænima"), "tool aenima");
});

test("matchAlbumReleaseFiles allows standard edition FLAC for expanded Anniversary editions", () => {
  const expanded: CanonicalAlbum = {
    id: "al-1122870082",
    deezerAlbumId: 1122870082,
    artistId: "ar-9052",
    deezerArtistId: 9052,
    artistName: "Amy Winehouse",
    title: "Back To Black (20th Anniversary Edition)",
    releaseDate: "2026-10-30",
    year: 2026,
    releaseType: "album",
    genres: ["Soul"],
    label: "Island",
    fans: 100000,
    durationSec: 6000,
    trackCount: 16,
    discCount: 2,
    coverXL: "",
    coverBig: "",
    curation: [],
    tracks: [
      { id: "tr-1", deezerTrackId: 1, disc: 1, trackNumber: 1, title: "Rehab", artistName: "Amy Winehouse", durationSec: 214, explicit: false, rank: 900000 },
      { id: "tr-2", deezerTrackId: 2, disc: 1, trackNumber: 2, title: "You Know I'm No Good", artistName: "Amy Winehouse", durationSec: 257, explicit: false, rank: 800000 },
      { id: "tr-3", deezerTrackId: 3, disc: 1, trackNumber: 3, title: "Me & Mr Jones", artistName: "Amy Winehouse", durationSec: 153, explicit: false, rank: 700000 },
      { id: "tr-4", deezerTrackId: 4, disc: 1, trackNumber: 4, title: "Just Friends", artistName: "Amy Winehouse", durationSec: 193, explicit: false, rank: 600000 },
      { id: "tr-5", deezerTrackId: 5, disc: 1, trackNumber: 5, title: "Back To Black", artistName: "Amy Winehouse", durationSec: 241, explicit: false, rank: 950000 },
      { id: "tr-6", deezerTrackId: 6, disc: 1, trackNumber: 6, title: "Love Is A Losing Game", artistName: "Amy Winehouse", durationSec: 155, explicit: false, rank: 850000 },
      { id: "tr-7", deezerTrackId: 7, disc: 1, trackNumber: 7, title: "Tears Dry On Their Own", artistName: "Amy Winehouse", durationSec: 186, explicit: false, rank: 820000 },
      { id: "tr-8", deezerTrackId: 8, disc: 1, trackNumber: 8, title: "Wake Up Alone", artistName: "Amy Winehouse", durationSec: 222, explicit: false, rank: 650000 },
      { id: "tr-9", deezerTrackId: 9, disc: 1, trackNumber: 9, title: "Some Unholy War", artistName: "Amy Winehouse", durationSec: 142, explicit: false, rank: 610000 },
      { id: "tr-10", deezerTrackId: 10, disc: 1, trackNumber: 10, title: "He Can Only Hold Her", artistName: "Amy Winehouse", durationSec: 166, explicit: false, rank: 600000 },
      { id: "tr-11", deezerTrackId: 11, disc: 2, trackNumber: 1, title: "Rehab (Demo Version)", artistName: "Amy Winehouse", durationSec: 210, explicit: false, rank: 300000 },
      { id: "tr-12", deezerTrackId: 12, disc: 2, trackNumber: 2, title: "Back To Black (Demo)", artistName: "Amy Winehouse", durationSec: 240, explicit: false, rank: 300000 },
      { id: "tr-13", deezerTrackId: 13, disc: 2, trackNumber: 3, title: "Love Is A Losing Game (Live)", artistName: "Amy Winehouse", durationSec: 160, explicit: false, rank: 300000 },
      { id: "tr-14", deezerTrackId: 14, disc: 2, trackNumber: 4, title: "Tears Dry (Live)", artistName: "Amy Winehouse", durationSec: 190, explicit: false, rank: 300000 },
      { id: "tr-15", deezerTrackId: 15, disc: 2, trackNumber: 5, title: "Valerie (Live)", artistName: "Amy Winehouse", durationSec: 220, explicit: false, rank: 300000 },
      { id: "tr-16", deezerTrackId: 16, disc: 2, trackNumber: 6, title: "Monkey Man", artistName: "Amy Winehouse", durationSec: 175, explicit: false, rank: 300000 },
    ],
  };

  const standardFiles = expanded.tracks.slice(0, 10).map((t, i) => ({
    index: i,
    path: `Amy Winehouse - Back To Black/${String(i + 1).padStart(2, "0")} - ${t.title}.flac`,
    size: 25_000_000,
  }));
  const res = matchAlbumReleaseFiles(expanded, "Amy Winehouse - Back To Black (2006) [FLAC]", standardFiles);
  assert.equal(res.matched, true);
  assert.equal(res.partial, true);
  assert.equal(res.tracks["tr-1"].fileIndex, 0);
  assert.equal(res.tracks["tr-5"].fileIndex, 4);

  // Tiny 3-track sample is STILL rejected even on an Anniversary edition.
  const tiny = matchAlbumReleaseFiles(expanded, "Amy Winehouse - Back To Black [FLAC]", standardFiles.slice(0, 3));
  assert.equal(tiny.matched, false);
});

test("AlbumResolver probes cached Debrid FLAC before 6 Usenet RAR posts", () => {
  const album = sampleDiscoveryAlbum();
  const rarPosts: SourceCandidate[] = Array.from({ length: 6 }, (_, i) => ({
    title: `Daft Punk - Discovery (2001) [24BIT-96kHz WEB-FLAC] Release${i}`,
    indexer: "NinjaCentral",
    nzbUrl: `https://ninjacentral.co.za/getnzb/rar-${i}.nzb`,
    size: 1_200_000_000,
  }));
  const debridFlac: SourceCandidate = {
    title: "Daft Punk - Discovery (2001) [16bit FLAC]",
    indexer: "TorrentGalaxy",
    infoHash: "feedface1234567890abcdef1234567890abcdef",
    size: 420_000_000,
  };

  const probedRefs: string[] = [];
  const { env } = makeFakeHost({
    onResolve: (q) => {
      if (q.kind === "indexer_search") return { candidates: [...rarPosts, debridFlac] };
      if (q.kind === "debrid_check") {
        return {
          candidates: (q.infoHashes || []).map((h) => ({ infoHash: h, cached: h === debridFlac.infoHash })),
        };
      }
      if (q.kind === "release_files") {
        const cand = q.candidate!;
        probedRefs.push(cand.infoHash || cand.nzbUrl || "");
        if (cand.infoHash === debridFlac.infoHash) {
          return {
            candidates: [
              {
                ...debridFlac,
                cached: true,
                files: album.tracks.map((t, idx) => ({
                  index: idx,
                  path: `${String(idx + 1).padStart(2, "0")} - ${t.title}.flac`,
                  size: 30_000_000,
                })),
              },
            ],
          };
        }
        return {
          candidates: [
            {
              ...cand,
              files: [{ index: 0, path: "Daft.Punk.part01.rar", size: 50_000_000 }],
            },
          ],
        };
      }
      return { candidates: [] };
    },
  });

  const cache = new KVCache(env);
  cache.set("album_v2:al-302127", album, 60_000);
  const settings = {
    qualityPreference: "flac_preferred" as const,
    newznabCategories: "3000,3010,3040",
    videoQualityPreference: "uhd_preferred" as const,
    concertNewznabCategories: "2000,2040,2045,3020,5000",
    curatedSize: "standard" as const,
    enrichMusicBrainz: false,
  };
  const catalog = new MusicCatalog(env, cache, new DeezerClient(env, cache), new MusicBrainzClient(env, cache), settings);
  const resolver = new AlbumResolver(env, cache, catalog, settings);

  const res = resolver.resolve({ item: trackItemFor(album, 1) });
  assert.equal(res.pending, undefined);
  assert.ok(res.sources.length >= 1);
  assert.equal(res.sources[0].release?.candidate?.infoHash, debridFlac.infoHash);
  assert.equal(probedRefs[0], debridFlac.infoHash);
});

test("AlbumResolver deduplicates scene Usenet reposts and prefers unpacked P2P FLAC", () => {
  const album = sampleDiscoveryAlbum();
  const dupScene: SourceCandidate[] = Array.from({ length: 4 }, (_, i) => ({
    title: "Daft Punk-Discovery-24BIT-WEB-FLAC-2001-MOONBLOOD",
    indexer: "NinjaCentral",
    nzbUrl: `https://ninjacentral.co.za/getnzb/scene-${i}.nzb`,
    size: 1_200_000_000 + i * 1000,
  }));
  const p2pFlac: SourceCandidate = {
    title: "Daft Punk - Discovery 2001 [24Bit-48kHz] FLAC [PMEDIA]",
    indexer: "NinjaCentral",
    nzbUrl: "https://ninjacentral.co.za/getnzb/pmedia-unpacked.nzb",
    size: 900_000_000,
  };

  const probedUrls: string[] = [];
  const { env } = makeFakeHost({
    onResolve: (q) => {
      if (q.kind === "indexer_search") return { candidates: [...dupScene, p2pFlac] };
      if (q.kind === "release_files") {
        const cand = q.candidate!;
        probedUrls.push(cand.nzbUrl || "");
        if (cand.nzbUrl === p2pFlac.nzbUrl) {
          return {
            candidates: [
              {
                ...p2pFlac,
                files: album.tracks.map((t, idx) => ({
                  index: idx,
                  path: `${String(idx + 1).padStart(2, "0")}. ${t.title}.flac`,
                  size: 32_000_000,
                })),
              },
            ],
          };
        }
        return {
          candidates: [
            {
              ...cand,
              files: [{ index: 0, path: "release.part01.rar", size: 50_000_000 }],
            },
          ],
        };
      }
      return { candidates: [] };
    },
  });

  const cache = new KVCache(env);
  cache.set("album_v2:al-302127", album, 60_000);
  const settings = {
    qualityPreference: "flac_preferred" as const,
    newznabCategories: "3000,3010,3040",
    videoQualityPreference: "uhd_preferred" as const,
    concertNewznabCategories: "2000,2040,2045,3020,5000",
    curatedSize: "standard" as const,
    enrichMusicBrainz: false,
  };
  const catalog = new MusicCatalog(env, cache, new DeezerClient(env, cache), new MusicBrainzClient(env, cache), settings);
  const resolver = new AlbumResolver(env, cache, catalog, settings);

  const res = resolver.resolve({ item: trackItemFor(album, 0) });
  assert.equal(res.pending, undefined);
  assert.equal(probedUrls[0], p2pFlac.nzbUrl);
  assert.equal(res.sources[0].release?.candidate?.nzbUrl, p2pFlac.nzbUrl);
  // All 4 identical scene titles deduplicated to at most 1 probe.
  assert.ok(probedUrls.filter((u) => u.includes("scene-")).length <= 1);
});

test("AlbumResolver uses usenet_check to drop dead and playbackFailed NZBs before offering", () => {
  // Discovery runs about an hour; the shared fixture's 1200 s would make these 1.1 and 1.2 GB packs "oversized".
  const album = { ...sampleDiscoveryAlbum(), durationSec: 3660 };
  const deadFlac: SourceCandidate = {
    title: "Daft Punk - Discovery 2001 [24Bit-96kHz] FLAC [PMEDIA]",
    indexer: "NinjaCentral",
    nzbUrl: "https://ninjacentral.co.za/getnzb/dead-articles.nzb",
    size: 1_100_000_000,
  };
  const failedRar: SourceCandidate = {
    title: "Daft Punk-Discovery-24BIT-WEB-FLAC-2001-MOONBLOOD",
    indexer: "NinjaCentral",
    nzbUrl: "https://ninjacentral.co.za/getnzb/failed-rar.nzb",
    size: 1_200_000_000,
  };
  const healthyFlac: SourceCandidate = {
    title: "Daft Punk - Discovery (2001) [FLAC]",
    indexer: "NZBgeek",
    nzbUrl: "https://api.nzbgeek.info/api?t=get&id=healthy123",
    size: 430_000_000,
  };

  const checkedUrls: string[] = [];
  const { env } = makeFakeHost({
    onResolve: (q) => {
      if (q.kind === "indexer_search") return { candidates: [deadFlac, failedRar, healthyFlac] };
      if (q.kind === "release_files") {
        const cand = q.candidate!;
        if (cand.nzbUrl === failedRar.nzbUrl) {
          return { candidates: [{ ...cand, files: [{ index: 0, path: "album.part01.rar", size: 50_000_000 }] }] };
        }
        return {
          candidates: [
            {
              ...cand,
              files: album.tracks.map((t, idx) => ({
                index: idx,
                path: `${String(idx + 1).padStart(2, "0")} - ${t.title}.flac`,
                size: 30_000_000,
              })),
            },
          ],
        };
      }
      if (q.kind === "usenet_check") {
        const u = q.nzbUrl || q.candidate?.nzbUrl || "";
        checkedUrls.push(u);
        if (u === deadFlac.nzbUrl) {
          return {
            candidates: [
              {
                ...deadFlac,
                usenetCheck: { available: false, checked: 32, missing: 12, reason: "articles_missing" },
              },
            ],
          };
        }
        if (u === failedRar.nzbUrl) {
          return {
            candidates: [
              {
                ...failedRar,
                usenetCheck: {
                  available: false,
                  checked: 0,
                  missing: 1,
                  cached: true,
                  playbackFailed: true,
                  reason: "playback_article_missing",
                },
              },
            ],
          };
        }
        return {
          candidates: [
            {
              ...healthyFlac,
              usenetCheck: { available: true, checked: 32, missing: 0, cached: false },
            },
          ],
        };
      }
      return { candidates: [] };
    },
  });

  const cache = new KVCache(env);
  cache.set("album_v2:al-302127", album, 60_000);
  const settings = {
    qualityPreference: "flac_preferred" as const,
    newznabCategories: "3000,3010,3040",
    videoQualityPreference: "uhd_preferred" as const,
    concertNewznabCategories: "2000,2040,2045,3020,5000",
    curatedSize: "standard" as const,
    enrichMusicBrainz: false,
  };
  const catalog = new MusicCatalog(env, cache, new DeezerClient(env, cache), new MusicBrainzClient(env, cache), settings);
  const resolver = new AlbumResolver(env, cache, catalog, settings);

  const res = resolver.resolve({ item: trackItemFor(album, 0) });
  assert.equal(res.pending, undefined);
  assert.equal(res.sources.length, 1);
  assert.equal(res.sources[0].release?.candidate?.nzbUrl, healthyFlac.nzbUrl);
  assert.ok(checkedUrls.includes(deadFlac.nzbUrl!));
  assert.ok(checkedUrls.includes(healthyFlac.nzbUrl!));
});

test("AlbumResolver degrades gracefully when usenet_check is unavailable or rate-limited and skips it in background jobs", () => {
  const album = sampleDiscoveryAlbum();
  const nzbFlac: SourceCandidate = {
    title: "Daft Punk - Discovery (2001) [FLAC]",
    indexer: "NZBgeek",
    nzbUrl: "https://api.nzbgeek.info/api?t=get&id=compat123",
    size: 430_000_000,
  };

  let checkCalls = 0;
  const { env } = makeFakeHost({
    onResolve: (q) => {
      if (q.kind === "indexer_search") return { candidates: [nzbFlac] };
      if (q.kind === "release_files") {
        return {
          candidates: [
            {
              ...nzbFlac,
              files: album.tracks.map((t, idx) => ({
                index: idx,
                path: `${String(idx + 1).padStart(2, "0")} - ${t.title}.flac`,
                size: 30_000_000,
              })),
            },
          ],
        };
      }
      if (q.kind === "usenet_check") {
        checkCalls++;
        throw new Error("rate_limited: 429");
      }
      return { candidates: [] };
    },
  });

  const cache = new KVCache(env);
  cache.set("album_v2:al-302127", album, 60_000);
  const settings = {
    qualityPreference: "flac_preferred" as const,
    newznabCategories: "3000,3010,3040",
    videoQualityPreference: "uhd_preferred" as const,
    concertNewznabCategories: "2000,2040,2045,3020,5000",
    curatedSize: "standard" as const,
    enrichMusicBrainz: false,
  };
  const catalog = new MusicCatalog(env, cache, new DeezerClient(env, cache), new MusicBrainzClient(env, cache), settings);
  const resolver = new AlbumResolver(env, cache, catalog, settings);

  // 1. Background job must never invoke usenet_check.
  const jobRes = resolver.runAlbumResolveJob({ item: trackItemFor(album, 0) });
  assert.equal(jobRes.verifiedCount, 1);
  assert.equal(checkCalls, 0);

  // 2. Interactive resolve tolerates host error/429 and still offers the verified release.
  cache.delete(albumCacheKey("al-302127"));
  const liveRes = resolver.resolve({ item: trackItemFor(album, 0) });
  assert.equal(liveRes.sources.length, 1);
  assert.equal(liveRes.sources[0].release?.candidate?.nzbUrl, nzbFlac.nzbUrl);
  assert.equal(checkCalls, 1);
});

test("classifyVideoQuality ranks 4K HDR > 1080p BluRay > 720p > DVD and respects 1080p_preferred", () => {
  const uhd = classifyVideoQuality("Stop.Making.Sense.1984.2160p.UHD.BluRay.HDR10.Atmos.x265", undefined, "uhd_preferred");
  const hd = classifyVideoQuality("Stop.Making.Sense.1984.1080p.BluRay.DTS-HD.MA.5.1.x264", undefined, "uhd_preferred");
  const p720 = classifyVideoQuality("Stop.Making.Sense.1984.720p.WEB-DL.x264", undefined, "uhd_preferred");
  const dvd = classifyVideoQuality("Stop.Making.Sense.1984.DVDRip.x264", undefined, "uhd_preferred");
  assert.equal(uhd.tier, "uhd");
  assert.equal(hd.tier, "1080p");
  assert.ok(uhd.points > hd.points && hd.points > p720.points && p720.points > dvd.points);

  const hdPref = classifyVideoQuality("Stop.Making.Sense.1984.1080p.BluRay.x264", undefined, "1080p_preferred");
  const uhdUnder1080 = classifyVideoQuality("Stop.Making.Sense.1984.2160p.BluRay.x265", undefined, "1080p_preferred");
  assert.ok(hdPref.points > uhdUnder1080.points);
});

test("preScoreConcertCandidate rejects audio-only rips, accepts acronym/BluRay+FLAC, and matches standalone titles", () => {
  const pulse = {
    artistName: "Pink Floyd",
    title: "P.U.L.S.E. Live at Earls Court",
    year: 1995,
    filmedYear: 1994,
    standaloneTitle: false,
  };
  // Audio-only FLAC must be rejected for video concerts!
  const audioOnly = preScoreConcertCandidate(
    { title: "Pink Floyd - P.U.L.S.E. (1995) [FLAC]", cached: true, size: 950_000_000 },
    pulse
  );
  assert.equal(audioOnly.accepted, false);

  // Blu-ray video release with FLAC 5.1 audio track must be ACCEPTED (and acronym P.U.L.S.E. == PULSE).
  const blurayWithFlac = preScoreConcertCandidate(
    { title: "Pink.Floyd.PULSE.1995.1080p.BluRay.FLAC.5.1.x264-GROUP", cached: true, size: 12_000_000_000 },
    pulse
  );
  assert.equal(blurayWithFlac.accepted, true);
  assert.ok(blurayWithFlac.score > 90);

  // Standalone theatrical concert film without artist name in release title must match!
  const sms = {
    artistName: "Talking Heads",
    title: "Stop Making Sense",
    year: 1984,
    filmedYear: 1983,
    standaloneTitle: true,
  };
  const smsUhd = preScoreConcertCandidate(
    { title: "Stop.Making.Sense.1984.2160p.UHD.BluRay.HDR.Atmos.x265", cached: true, size: 18_500_000_000 },
    sms
  );
  assert.equal(smsUhd.accepted, true);

  // Generic concert title without matching artist must be rejected!
  const wembley = {
    artistName: "Queen",
    title: "Live at Wembley Stadium",
    year: 1986,
    filmedYear: 1986,
    standaloneTitle: false,
  };
  const wrongArtist = preScoreConcertCandidate(
    { title: "Foo.Fighters.Live.at.Wembley.Stadium.2008.1080p.BluRay.x264", cached: true, size: 9_000_000_000 },
    wembley
  );
  assert.equal(wrongArtist.accepted, false);
});

test("matchConcertReleaseFiles picks main feature video and ignores samples, extras, and audio-only packs", () => {
  const mixed = matchConcertReleaseFiles("Stop.Making.Sense.1984.2160p.BluRay.x265", [
    { index: 0, path: "Stop Making Sense/Sample/sample.mkv", size: 80_000_000 },
    { index: 1, path: "Stop Making Sense/Extras/Bonus Interview.mkv", size: 650_000_000 },
    { index: 2, path: "Stop Making Sense/Stop.Making.Sense.1984.2160p.mkv", size: 16_400_000_000 },
    { index: 3, path: "Stop Making Sense/soundtrack.flac", size: 420_000_000 },
  ]);
  assert.equal(mixed.matched, true);
  assert.equal(mixed.file?.index, 2);
  assert.equal(mixed.quality.mime, "video/x-matroska");

  const audioPack = matchConcertReleaseFiles("Pink Floyd - Pulse", [
    { index: 0, path: "01 - Shine On.flac", size: 70_000_000 },
    { index: 1, path: "02 - Learning to Fly.flac", size: 55_000_000 },
  ]);
  assert.equal(audioPack.matched, false);
});

test("AlbumResolver resolves video concerts via concertNewznabCategories, drops dead Usenet, and caches verified MKV", () => {
  const curated = getCuratedConcertById("co-talking-heads-stop-making-sense")!;
  assert.ok(curated);
  const concertItem = buildConcertItem(curated);

  const audioDecoy: SourceCandidate = {
    title: "Talking Heads - Stop Making Sense (1984) [FLAC]",
    infoHash: "aaaa1111aaaa1111aaaa1111aaaa1111aaaa1111",
    size: 520_000_000,
    cached: true,
  };
  const deadUsenet: SourceCandidate = {
    title: "Stop.Making.Sense.1984.2160p.UHD.BluRay.x265",
    indexer: "NZBgeek",
    nzbUrl: "https://api.nzbgeek.info/api?t=get&id=dead-concert",
    size: 19_000_000_000,
  };
  const cachedDebrid: SourceCandidate = {
    title: "Stop.Making.Sense.1984.1080p.BluRay.DTS-HD.MA.5.1.x264",
    infoHash: "bbbb2222bbbb2222bbbb2222bbbb2222bbbb2222",
    size: 11_200_000_000,
  };

  let searchCalls = 0;
  let lastCategory = "";
  let firstSearchQuery: SourceQuery | null = null;
  const { env } = makeFakeHost({
    onResolve: (q) => {
      if (q.kind === "indexer_search") {
        searchCalls++;
        if (!firstSearchQuery) firstSearchQuery = q;
        lastCategory = q.category || "";
        return { candidates: [audioDecoy, deadUsenet, cachedDebrid] };
      }
      if (q.kind === "debrid_check") {
        return { candidates: [{ infoHash: cachedDebrid.infoHash, cached: true }] };
      }
      if (q.kind === "release_files") {
        if (q.infoHash === cachedDebrid.infoHash) {
          return {
            candidates: [
              {
                ...cachedDebrid,
                cached: true,
                files: [
                  { index: 0, path: "Sample/sample.mkv", size: 60_000_000 },
                  { index: 1, path: "Stop.Making.Sense.1984.1080p.BluRay.mkv", size: 11_100_000_000 },
                ],
              },
            ],
          };
        }
        return {
          candidates: [
            {
              ...deadUsenet,
              files: [{ index: 0, path: "Stop.Making.Sense.1984.2160p.mkv", size: 18_900_000_000 }],
            },
          ],
        };
      }
      if (q.kind === "usenet_check") {
        return {
          candidates: [
            { ...deadUsenet, usenetCheck: { available: false, checked: 32, missing: 32, reason: "dmca" } },
          ],
        };
      }
      return { candidates: [] };
    },
  });

  const cache = new KVCache(env);
  const settings = {
    qualityPreference: "flac_preferred" as const,
    newznabCategories: "3000,3010,3040",
    videoQualityPreference: "uhd_preferred" as const,
    concertNewznabCategories: "2000,2040,2045,3020,5000",
    curatedSize: "standard" as const,
    enrichMusicBrainz: false,
  };
  const catalog = new MusicCatalog(env, cache, new DeezerClient(env, cache), new MusicBrainzClient(env, cache), settings);
  const resolver = new AlbumResolver(env, cache, catalog, settings);

  const first = resolver.resolve({ item: concertItem });
  assert.equal(first.pending, undefined);
  assert.equal(lastCategory, "2000,2040,2045,3020,5000");
  assert.equal(firstSearchQuery?.firstResults, true);
  assert.equal(firstSearchQuery?.settleMs, 300);
  assert.equal(firstSearchQuery?.timeoutMs, 2500);
  assert.equal(first.sources.length, 1);
  assert.equal(first.sources[0].mime, "video/x-matroska");
  assert.equal(first.sources[0].release?.fileIndex, 1);
  assert.match(first.sources[0].label || "", /1080p.*Debrid/);

  // Second call hits KV cache with zero indexer searches.
  const callsAfterFirst = searchCalls;
  const second = resolver.resolve({ item: concertItem });
  assert.equal(second.sources.length, 1);
  assert.equal(searchCalls, callsAfterFirst);
});

test("isHostFaultOrAbort propagates fatal lifecycle faults and allows non-fatal structured faults (like usenet_check invalid_input) to degrade cleanly", () => {
  // Fatal faults MUST propagate.
  assert.equal(isHostFaultOrAbort(new Error('__ETHER_FAULT__{"code":"timeout","message":"timed out"}')), true);
  assert.equal(isHostFaultOrAbort(new Error('__ETHER_FAULT__{"code":"governance","message":"budget"}')), true);
  assert.equal(isHostFaultOrAbort(new Error('__ETHER_FAULT__{"code":"aborted","message":"stop"}')), true);
  assert.equal(isHostFaultOrAbort(new Error('__ETHER_FAULT__{"code":"deadline_exceeded","message":"deadline"}')), true);
  assert.equal(isHostFaultOrAbort(new Error("__ETHER_FAULT__")), true);
  assert.equal(isHostFaultOrAbort(Object.assign(new Error("aborted"), { name: "AbortError" })), true);

  // Non-fatal host faults MUST be catchable so optional queries (usenet_check, enrichment) degrade gracefully.
  assert.equal(
    isHostFaultOrAbort(new Error('__ETHER_FAULT__{"code":"invalid_input","message":"unknown source query kind \\"usenet_check\\""}')),
    false
  );
  assert.equal(isHostFaultOrAbort(new Error('__ETHER_FAULT__{"code":"rate_limited","message":"429"}')), false);
  assert.equal(isHostFaultOrAbort(new Error('__ETHER_FAULT__{"code":"host_error","message":"dns failed"}')), false);
  assert.equal(isHostFaultOrAbort(new Error('__ETHER_FAULT__{"code":"upstream","message":"503"}')), false);
  assert.equal(isHostFaultOrAbort(new Error('__ETHER_FAULT__{"code":"check_dependency","message":"offline"}')), false);

  // End-to-end check: concert Usenet resolve survives Ether throwing __ETHER_FAULT__ invalid_input on usenet_check.
  const kv = new Map<string, string>();
  const env: HostEnv = {
    now: () => 20_000,
    log: () => {},
    kv: {
      get: (k) => kv.get(k) ?? null,
      put: (k, v) => { kv.set(k, v); },
      delete: (k) => { kv.delete(k); },
      list: (p = "") => Array.from(kv.keys()).filter((k) => k.startsWith(p)),
    },
    http: { fetch: () => ({ status: 200, headers: {}, body: "{}" }) },
    settings: { get: () => ({}) },
    sources: {
      resolve: (q: SourceQuery) => {
        if (q.kind === "indexer_search") {
          return {
            candidates: [
              {
                id: "nzb-c1",
                title: "Talking.Heads.Stop.Making.Sense.1984.1080p.BluRay.x264-GRP",
                protocol: "usenet",
                nzbUrl: "https://indexer.example/nzb/c1",
                indexer: "NZBgeek",
                size: 8_200_000_000,
                seeders: 0,
                cached: false,
              },
            ],
          };
        }
        if (q.kind === "usenet_check") {
          const e = new Error('__ETHER_FAULT__{"code":"invalid_input","message":"unknown source query kind \\"usenet_check\\""}');
          (e as { code?: string }).code = "invalid_input";
          throw e;
        }
        if (q.kind === "release_files") {
          return {
            candidates: [
              {
                id: "nzb-c1",
                nzbUrl: "https://indexer.example/nzb/c1",
                files: [
                  { index: 0, path: "Talking.Heads.Stop.Making.Sense.1984.1080p.BluRay.mkv", size: 8_100_000_000 },
                ],
              },
            ],
          };
        }
        return { candidates: [] };
      },
    },
  };
  const cache = new KVCache(env);
  const settings = {
    qualityPreference: "flac_preferred" as const,
    newznabCategories: "3000,3010,3040",
    videoQualityPreference: "uhd_preferred" as const,
    concertNewznabCategories: "2000,2040,2045,3020,5000",
    curatedSize: "standard" as const,
    enrichMusicBrainz: false,
  };
  const catalog = new MusicCatalog(env, cache, new DeezerClient(env, cache), new MusicBrainzClient(env, cache), settings);
  const resolver = new AlbumResolver(env, cache, catalog, settings);

  const res = resolver.resolve({
    item: {
      id: "co-talking-heads-stop-making-sense-1984",
      level: "concert",
      parent: "ar-230",
      title: "Stop Making Sense",
      year: 1984,
      fields: { artist: "Talking Heads", venue: "Pantages Theatre, Hollywood", imdbId: "tt0088178" },
    },
  });
  assert.equal(res.sources.length, 1);
  assert.equal(res.sources[0].mime, "video/x-matroska");
  assert.equal(res.sources[0].release?.candidate?.nzbUrl, "https://indexer.example/nzb/c1");
});

test("Issue #753: RAR/ZIP archive with release_files.members expands exact inner member path into fileHint only", () => {
  const album: CanonicalAlbum = {
    id: "al-753001",
    deezerAlbumId: 753001,
    artistId: "ar-259",
    deezerArtistId: 259,
    artistName: "Michael Jackson",
    title: "HIStory: Past, Present and Future, Book I",
    releaseDate: "1995-06-16",
    year: 1995,
    releaseType: "album",
    genres: ["Pop"],
    label: "Epic",
    fans: 1_200_000,
    durationSec: 1200,
    trackCount: 4,
    discCount: 2,
    coverXL: "",
    coverBig: "",
    curation: [],
    tracks: [
      { id: "tr-7531", deezerTrackId: 7531, title: "Billie Jean", disc: 1, trackNumber: 1, durationSec: 294, explicit: false, artistName: "Michael Jackson" },
      { id: "tr-7532", deezerTrackId: 7532, title: "Beat It", disc: 1, trackNumber: 2, durationSec: 258, explicit: false, artistName: "Michael Jackson" },
      { id: "tr-7533", deezerTrackId: 7533, title: "Scream (feat. Janet Jackson)", disc: 2, trackNumber: 1, durationSec: 278, explicit: false, artistName: "Michael Jackson" },
      { id: "tr-7534", deezerTrackId: 7534, title: "They Don't Care About Us", disc: 2, trackNumber: 2, durationSec: 284, explicit: false, artistName: "Michael Jackson" },
    ],
  };

  const rarCand: SourceCandidate = {
    title: "Michael.Jackson-HIStory.Past.Present.and.Future.Book.I-1995-FLAC-GRP",
    nzbUrl: "https://indexer.example/nzb/mj-rar",
    indexer: "NZBgeek",
    size: 160_000_000,
  };

  const zipCand: SourceCandidate = {
    title: "Michael.Jackson-HIStory.Past.Present.and.Future.Book.I-1995-MP3-320-GRP",
    nzbUrl: "https://indexer.example/nzb/mj-zip",
    indexer: "NZBgeek",
    size: 48_000_000,
  };

  const { env } = makeFakeHost({
    onResolve: (q) => {
      if (q.kind === "indexer_search") {
        return { candidates: [rarCand, zipCand] };
      }
      if (q.kind === "usenet_check") {
        return { candidates: [{ nzbUrl: q.nzbUrl, usenetCheck: { available: true, checked: 4, missing: 0 } }] };
      }
      if (q.kind === "release_files") {
        if (q.candidate?.nzbUrl === rarCand.nzbUrl) {
          return {
            candidates: [
              {
                ...rarCand,
                files: [
                  { index: 0, path: "release.nfo", size: 1200 },
                  {
                    index: 1,
                    path: "mj-history.part01.rar",
                    size: 80_000_000,
                    members: [
                      { index: 0, path: "CD1/01 - Michael Jackson - Billie Jean.flac", size: 32_000_000, stored: true },
                      { index: 1, path: "CD1/02 - Michael Jackson - Beat It.flac", size: 28_000_000, stored: true },
                      { index: 2, path: "CD2/01 - Michael Jackson - Scream.flac", size: 31_000_000, stored: true },
                      { index: 3, path: "CD2/02 - Michael Jackson - They Don't Care About Us.flac", size: 33_000_000, stored: true },
                      { index: 4, path: "cover.jpg", size: 250_000, stored: true },
                    ],
                  },
                  { index: 2, path: "mj-history.part02.rar", size: 80_000_000 },
                ],
              },
            ],
          };
        }
        return {
          candidates: [
            {
              ...zipCand,
              files: [
                {
                  index: 0,
                  path: "mj-history-mp3.zip",
                  size: 48_000_000,
                  members: [
                    { index: 0, path: "Disc 1/01. Billie Jean.mp3", size: 11_700_000, stored: false },
                    { index: 1, path: "Disc 1/02. Beat It.mp3", size: 10_300_000, stored: false },
                    { index: 2, path: "Disc 2/01. Scream.mp3", size: 11_100_000, stored: false },
                    { index: 3, path: "Disc 2/02. They Don't Care About Us.mp3", size: 11_400_000, stored: false },
                  ],
                },
              ],
            },
          ],
        };
      }
      return { candidates: [] };
    },
  });

  const cache = new KVCache(env);
  cache.set("album_v2:al-753001", album, 60_000);
  const settings = {
    qualityPreference: "flac_preferred" as const,
    newznabCategories: "3000,3010,3040",
    videoQualityPreference: "uhd_preferred" as const,
    concertNewznabCategories: "2000,2040,2045,3020,5000",
    curatedSize: "standard" as const,
    enrichMusicBrainz: false,
  };
  const catalog = new MusicCatalog(env, cache, new DeezerClient(env, cache), new MusicBrainzClient(env, cache), settings);
  const resolver = new AlbumResolver(env, cache, catalog, settings);

  const res = resolver.resolve({ item: trackItemFor(album, 3) });
  assert.equal(res.sources.length, 1, "fast-finishes after verifying full-coverage lossless Usenet archive");

  // First source: FLAC RAR expanded archive member -> exact inner member path as fileHint ONLY.
  const s0 = res.sources[0];
  assert.equal(s0.mime, "audio/flac");
  assert.match(s0.label || "", /FLAC.*Usenet Archive/);
  assert.equal(s0.release?.fileHint, "CD2/02 - Michael Jackson - They Don't Care About Us.flac");
  assert.equal(s0.release?.fileIndex, undefined, "archive member must NOT set outer fileIndex");
  assert.equal(s0.release?.file, undefined, "archive member must NOT set outer file");
  assert.equal(s0.release?.track, undefined, "exact member match uses fileHint, not fallback track");

  // Failover to second source: MP3 ZIP expanded archive member -> exact inner member path as fileHint ONLY.
  const failover = resolver.resolve({
    item: trackItemFor(album, 3),
    client: { exclude: [s0.id] },
  });
  assert.equal(failover.sources.length, 1);
  const s1 = failover.sources[0];
  assert.equal(s1.mime, "audio/mpeg");
  assert.equal(s1.release?.fileHint, "Disc 2/02. They Don't Care About Us.mp3");
  assert.equal(s1.release?.fileIndex, undefined);
  assert.equal(s1.release?.file, undefined);
});

test("Issue #753: archive fallback without release_files.members sends structured release.track and omits synthetic fileHint", () => {
  const album: CanonicalAlbum = {
    id: "al-753002",
    deezerAlbumId: 753002,
    artistId: "ar-259",
    deezerArtistId: 259,
    artistName: "Michael Jackson",
    title: "HIStory: Past, Present and Future, Book I",
    releaseDate: "1995-06-16",
    year: 1995,
    releaseType: "album",
    genres: ["Pop"],
    label: "Epic",
    fans: 1_200_000,
    durationSec: 1200,
    trackCount: 3,
    discCount: 2,
    coverXL: "",
    coverBig: "",
    curation: [],
    tracks: [
      { id: "tr-7541", deezerTrackId: 7541, title: "Billie Jean", disc: 1, trackNumber: 1, durationSec: 294, explicit: false, artistName: "Michael Jackson" },
      { id: "tr-7542", deezerTrackId: 7542, title: "Scream (feat. Janet Jackson)", disc: 2, trackNumber: 1, durationSec: 278, explicit: false, artistName: "Michael Jackson" },
      { id: "tr-7543", deezerTrackId: 7543, title: "They Don't Care About Us (2011 Remastered)", disc: 2, trackNumber: 3, durationSec: 284, explicit: false, artistName: "Michael Jackson" },
    ],
  };

  const unexpandedRar: SourceCandidate = {
    title: "Michael.Jackson-HIStory.Past.Present.and.Future.Book.I-1995-FLAC-FALLBACK",
    nzbUrl: "https://indexer.example/nzb/mj-rar-nomembers",
    indexer: "NZBgeek",
    size: 150_000_000,
  };

  const { env } = makeFakeHost({
    onResolve: (q) => {
      if (q.kind === "indexer_search") return { candidates: [unexpandedRar] };
      if (q.kind === "usenet_check") {
        return { candidates: [{ nzbUrl: q.nzbUrl, usenetCheck: { available: true, checked: 3, missing: 0 } }] };
      }
      if (q.kind === "release_files") {
        return {
          candidates: [
            {
              ...unexpandedRar,
              files: [
                { index: 0, path: "mj-history.part01.rar", size: 75_000_000 },
                { index: 1, path: "mj-history.part02.rar", size: 75_000_000 },
              ],
            },
          ],
        };
      }
      return { candidates: [] };
    },
  });

  const cache = new KVCache(env);
  cache.set("album_v2:al-753002", album, 60_000);
  const settings = {
    qualityPreference: "flac_preferred" as const,
    newznabCategories: "3000,3010,3040",
    videoQualityPreference: "uhd_preferred" as const,
    concertNewznabCategories: "2000,2040,2045,3020,5000",
    curatedSize: "standard" as const,
    enrichMusicBrainz: false,
  };
  const catalog = new MusicCatalog(env, cache, new DeezerClient(env, cache), new MusicBrainzClient(env, cache), settings);
  const resolver = new AlbumResolver(env, cache, catalog, settings);

  const res = resolver.resolve({ item: trackItemFor(album, 2) });
  assert.equal(res.sources.length, 1);
  const rel = res.sources[0].release;
  assert.ok(rel);
  assert.equal(rel.fileHint, undefined, "archive fallback must NOT send synthetic fileHint");
  assert.equal(rel.fileIndex, undefined, "archive fallback must NOT send fileIndex");
  assert.equal(rel.file, undefined, "archive fallback must NOT send file");
  assert.deepEqual(rel.track, {
    disc: 2,
    number: 3,
    title: "They Don't Care About Us",
  });
});

test("Issue #753: archive with expanded audio members of a wrong album is rejected without archive fallback", () => {
  const album: CanonicalAlbum = {
    id: "al-753003",
    deezerAlbumId: 753003,
    artistId: "ar-27",
    deezerArtistId: 27,
    artistName: "Daft Punk",
    title: "Discovery",
    releaseDate: "2001-03-12",
    year: 2001,
    releaseType: "album",
    genres: ["Electronic"],
    label: "Virgin",
    fans: 1_500_000,
    durationSec: 1200,
    trackCount: 3,
    discCount: 1,
    coverXL: "",
    coverBig: "",
    curation: [],
    tracks: [
      { id: "tr-7551", deezerTrackId: 7551, title: "One More Time", disc: 1, trackNumber: 1, durationSec: 320, explicit: false, artistName: "Daft Punk" },
      { id: "tr-7552", deezerTrackId: 7552, title: "Aerodynamic", disc: 1, trackNumber: 2, durationSec: 212, explicit: false, artistName: "Daft Punk" },
      { id: "tr-7553", deezerTrackId: 7553, title: "Digital Love", disc: 1, trackNumber: 3, durationSec: 298, explicit: false, artistName: "Daft Punk" },
    ],
  };

  const wrongArchive: SourceCandidate = {
    title: "Daft.Punk-Discovery-2001-FLAC-MISLABELED",
    nzbUrl: "https://indexer.example/nzb/dp-wrong-rar",
    indexer: "NZBgeek",
    size: 140_000_000,
  };

  const { env } = makeFakeHost({
    onResolve: (q) => {
      if (q.kind === "indexer_search") return { candidates: [wrongArchive] };
      if (q.kind === "release_files") {
        return {
          candidates: [
            {
              ...wrongArchive,
              files: [
                {
                  index: 0,
                  path: "dp.part01.rar",
                  size: 70_000_000,
                  members: [
                    { index: 0, path: "01 - Completely Different Song A.flac", size: 30_000_000 },
                    { index: 1, path: "02 - Unrelated Track B.flac", size: 28_000_000 },
                    { index: 2, path: "03 - Another Artist Song C.flac", size: 29_000_000 },
                    { index: 3, path: "04 - Fourth Track D.flac", size: 31_000_000 },
                    { index: 4, path: "05 - Fifth Track E.flac", size: 30_000_000 },
                    { index: 5, path: "06 - Sixth Track F.flac", size: 30_000_000 },
                  ],
                },
                { index: 1, path: "dp.part02.rar", size: 70_000_000 },
              ],
            },
          ],
        };
      }
      return { candidates: [] };
    },
  });

  const cache = new KVCache(env);
  cache.set("album_v2:al-753003", album, 60_000);
  const settings = {
    qualityPreference: "flac_preferred" as const,
    newznabCategories: "3000,3010,3040",
    videoQualityPreference: "uhd_preferred" as const,
    concertNewznabCategories: "2000,2040,2045,3020,5000",
    curatedSize: "standard" as const,
    enrichMusicBrainz: false,
  };
  const catalog = new MusicCatalog(env, cache, new DeezerClient(env, cache), new MusicBrainzClient(env, cache), settings);
  const resolver = new AlbumResolver(env, cache, catalog, settings);

  const res = resolver.resolve({ item: trackItemFor(album, 0) });
  assert.equal(res.sources.length, 0, "mislabeled archive whose expanded members failed matching must not fall back");
});

test("Issue #753: expandReleaseFiles handles split archives and matchConcertReleaseFiles expands RAR video members", () => {
  const expanded = expandReleaseFiles([
    { index: 0, path: "concert.nfo", size: 900 },
    {
      index: 1,
      path: "concert.part01.rar",
      size: 4_000_000_000,
      members: [
        { index: 0, path: "Stop.Making.Sense.1984.1080p.BluRay.mkv", size: 8_200_000_000, stored: true },
        { index: 1, path: "sample.mkv", size: 60_000_000, stored: true },
      ],
    },
    { index: 2, path: "concert.part02.rar", size: 4_200_000_000 },
  ]);
  assert.equal(expanded.length, 4);
  assert.equal(expanded[1].isArchiveMember, true);
  assert.equal(expanded[1].path, "Stop.Making.Sense.1984.1080p.BluRay.mkv");

  const match = matchConcertReleaseFiles(
    "Stop.Making.Sense.1984.1080p.BluRay.x264-GRP",
    [
      {
        index: 0,
        path: "concert.part01.rar",
        size: 4_000_000_000,
        members: [
          { index: 0, path: "Stop.Making.Sense.1984.1080p.BluRay.mkv", size: 8_200_000_000, stored: true },
        ],
      },
    ],
    "uhd_preferred"
  );
  assert.equal(match.matched, true);
  assert.equal(match.file?.isArchiveMember, true);
  assert.equal(match.file?.path, "Stop.Making.Sense.1984.1080p.BluRay.mkv");

  const th = buildArchiveTrackHint({
    id: "tr-1",
    deezerTrackId: 1,
    title: "Song Name (2020 Remaster) (feat. Guest)",
    disc: 1,
    trackNumber: 5,
    durationSec: 210,
    explicit: false,
    artistName: "Artist",
  });
  assert.deepEqual(th, { disc: 1, number: 5, title: "Song Name" });
});

test("Issue #753: multi-volume RAR with partial volume-1 members falls back to structured release.track", () => {
  const album: CanonicalAlbum = {
    id: "al-753004",
    deezerAlbumId: 753004,
    artistId: "ar-27",
    deezerArtistId: 27,
    artistName: "Daft Punk",
    title: "Discovery",
    releaseDate: "2001-03-12",
    year: 2001,
    releaseType: "album",
    genres: ["Electronic"],
    label: "Virgin",
    fans: 1_500_000,
    durationSec: 1200,
    trackCount: 4,
    discCount: 1,
    coverXL: "",
    coverBig: "",
    curation: [],
    tracks: [
      { id: "tr-7561", deezerTrackId: 7561, title: "One More Time", disc: 1, trackNumber: 1, durationSec: 320, explicit: false, artistName: "Daft Punk" },
      { id: "tr-7562", deezerTrackId: 7562, title: "Aerodynamic", disc: 1, trackNumber: 2, durationSec: 212, explicit: false, artistName: "Daft Punk" },
      { id: "tr-7563", deezerTrackId: 7563, title: "Digital Love", disc: 1, trackNumber: 3, durationSec: 298, explicit: false, artistName: "Daft Punk" },
      { id: "tr-7564", deezerTrackId: 7564, title: "Harder, Better, Faster, Stronger", disc: 1, trackNumber: 4, durationSec: 224, explicit: false, artistName: "Daft Punk" },
    ],
  };

  const multiRar: SourceCandidate = {
    title: "Daft.Punk-Discovery-2001-FLAC-MULTIVOL",
    nzbUrl: "https://indexer.example/nzb/dp-multivol-rar",
    indexer: "NZBgeek",
    size: 160_000_000,
  };

  const { env } = makeFakeHost({
    onResolve: (q) => {
      if (q.kind === "indexer_search") return { candidates: [multiRar] };
      if (q.kind === "usenet_check") {
        return { candidates: [{ nzbUrl: q.nzbUrl, usenetCheck: { available: true, checked: 6, missing: 0 } }] };
      }
      if (q.kind === "release_files") {
        return {
          candidates: [
            {
              ...multiRar,
              files: [
                {
                  index: 0,
                  path: "dp.part01.rar",
                  size: 50_000_000,
                  members: [
                    // Only first 2 tracks visible in volume 1 (partialRARMembers)
                    { index: 0, path: "01 - One More Time.flac", size: 32_000_000, stored: true },
                    { index: 1, path: "02 - Aerodynamic.flac", size: 22_000_000, stored: true },
                  ],
                },
                { index: 1, path: "dp.part02.rar", size: 50_000_000 },
                { index: 2, path: "dp.part03.rar", size: 60_000_000 },
              ],
            },
          ],
        };
      }
      return { candidates: [] };
    },
  });

  const cache = new KVCache(env);
  cache.set("album_v2:al-753004", album, 60_000);
  const settings = {
    qualityPreference: "flac_preferred" as const,
    newznabCategories: "3000,3010,3040",
    videoQualityPreference: "uhd_preferred" as const,
    concertNewznabCategories: "2000,2040,2045,3020,5000",
    curatedSize: "standard" as const,
    enrichMusicBrainz: false,
  };
  const catalog = new MusicCatalog(env, cache, new DeezerClient(env, cache), new MusicBrainzClient(env, cache), settings);
  const resolver = new AlbumResolver(env, cache, catalog, settings);

  // Track 4 lives in part03.rar -> must fall back cleanly to structured release.track (not drop release!)
  const res = resolver.resolve({ item: trackItemFor(album, 3) });
  assert.equal(res.sources.length, 1);
  assert.equal(res.sources[0].release?.fileHint, undefined);
  assert.deepEqual(res.sources[0].release?.track, {
    disc: 1,
    number: 4,
    title: "Harder, Better, Faster, Stronger",
  });
});

test("0.2.5: Real-Debrid/AllDebrid unconfirmed torrent (debrid_check cached=false) still probes release_files and verifies album tracks", () => {
  const album: CanonicalAlbum = {
    id: "al-900101",
    deezerAlbumId: 900101,
    deezerArtistId: 27,
    artistName: "Daft Punk",
    title: "Discovery",
    year: 2001,
    releaseDate: "2001-03-07",
    releaseType: "album",
    genres: ["Electronic"],
    durationSec: 600,
    fans: 1_500_000,
    discCount: 1,
    tracks: [
      { id: "tr-9001", deezerTrackId: 9001, title: "One More Time", disc: 1, trackNumber: 1, durationSec: 320, explicit: false, artistName: "Daft Punk" },
      { id: "tr-9002", deezerTrackId: 9002, title: "Aerodynamic", disc: 1, trackNumber: 2, durationSec: 212, explicit: false, artistName: "Daft Punk" },
    ],
  };

  const torrentCand: SourceCandidate = {
    title: "Daft Punk - Discovery (2001) [FLAC]",
    infoHash: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    magnet: "magnet:?xt=urn:btih:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    indexer: "The Pirate Bay",
    seeders: 42,
    size: 420_000_000,
  };

  let releaseFilesCalled = 0;
  const { env } = makeFakeHost({
    onResolve: (q) => {
      if (q.kind === "indexer_search") return { candidates: [torrentCand] };
      // Simulate Real-Debrid / AllDebrid / Debrid-Link: bulk CheckCached unsupported -> cached=false.
      if (q.kind === "debrid_check") {
        return { candidates: [{ infoHash: torrentCand.infoHash, cached: false }] };
      }
      if (q.kind === "release_files") {
        releaseFilesCalled++;
        // Ether 0.3.19 ListReleaseFiles acquires on-demand and returns cached=true + complete files.
        return {
          candidates: [
            {
              ...torrentCand,
              cached: true,
              files: [
                { index: 0, path: "Daft Punk - Discovery/01 - One More Time.flac", size: 36_000_000 },
                { index: 1, path: "Daft Punk - Discovery/02 - Aerodynamic.flac", size: 24_000_000 },
              ],
            },
          ],
        };
      }
      return { candidates: [] };
    },
  });

  const cache = new KVCache(env);
  cache.set("album_v2:al-900101", album, 60_000);
  const settings = {
    qualityPreference: "flac_preferred" as const,
    newznabCategories: "3000,3010,3040",
    videoQualityPreference: "uhd_preferred" as const,
    concertNewznabCategories: "2000,2040,2045,3020,5000",
    curatedSize: "standard" as const,
    enrichMusicBrainz: false,
  };
  const catalog = new MusicCatalog(env, cache, new DeezerClient(env, cache), new MusicBrainzClient(env, cache), settings);
  const resolver = new AlbumResolver(env, cache, catalog, settings);

  const res = resolver.resolve({ item: trackItemFor(album, 1) });
  assert.equal(releaseFilesCalled, 1, "must probe release_files on top unconfirmed torrent when debrid_check has 0 hits");
  assert.equal(res.sources.length, 1);
  assert.equal(res.sources[0].mime, "audio/flac");
  assert.equal(res.sources[0].release?.fileIndex, 1);
  assert.equal(res.sources[0].release?.file, "Daft Punk - Discovery/02 - Aerodynamic.flac");
  assert.equal(res.sources[0].release?.candidate?.cached, true);
});

test("0.2.5: cached Debrid torrent with empty file listing falls back to structured release.track; confirmed uncached is dropped", () => {
  const album: CanonicalAlbum = {
    id: "al-900102",
    deezerAlbumId: 900102,
    deezerArtistId: 27,
    artistName: "Daft Punk",
    title: "Discovery",
    year: 2001,
    releaseDate: "2001-03-07",
    releaseType: "album",
    genres: ["Electronic"],
    durationSec: 600,
    fans: 1_500_000,
    discCount: 1,
    tracks: [
      { id: "tr-9011", deezerTrackId: 9011, title: "One More Time", disc: 1, trackNumber: 1, durationSec: 320, explicit: false, artistName: "Daft Punk" },
      { id: "tr-9012", deezerTrackId: 9012, title: "Aerodynamic", disc: 1, trackNumber: 2, durationSec: 212, explicit: false, artistName: "Daft Punk" },
    ],
  };

  const cachedNoFiles: SourceCandidate = {
    title: "Daft Punk - Discovery (2001) [FLAC]",
    infoHash: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    magnet: "magnet:?xt=urn:btih:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    indexer: "1337x",
    seeders: 30,
    size: 400_000_000,
  };
  const trulyUncached: SourceCandidate = {
    title: "Daft Punk - Discovery (2001) [MP3 320]",
    infoHash: "cccccccccccccccccccccccccccccccccccccccc",
    magnet: "magnet:?xt=urn:btih:cccccccccccccccccccccccccccccccccccccccc",
    indexer: "1337x",
    seeders: 15,
    size: 130_000_000,
  };

  const { env } = makeFakeHost({
    onResolve: (q) => {
      if (q.kind === "indexer_search") return { candidates: [cachedNoFiles, trulyUncached] };
      if (q.kind === "debrid_check") {
        return {
          candidates: [
            { infoHash: cachedNoFiles.infoHash, cached: false },
            { infoHash: trulyUncached.infoHash, cached: false },
          ],
        };
      }
      if (q.kind === "release_files") {
        if (q.infoHash === cachedNoFiles.infoHash) {
          return { candidates: [{ ...cachedNoFiles, cached: true, files: [] }] };
        }
        return { candidates: [{ ...trulyUncached, cached: false, files: [] }] };
      }
      return { candidates: [] };
    },
  });

  const cache = new KVCache(env);
  cache.set("album_v2:al-900102", album, 60_000);
  const settings = {
    qualityPreference: "flac_preferred" as const,
    newznabCategories: "3000,3010,3040",
    videoQualityPreference: "uhd_preferred" as const,
    concertNewznabCategories: "2000,2040,2045,3020,5000",
    curatedSize: "standard" as const,
    enrichMusicBrainz: false,
  };
  const catalog = new MusicCatalog(env, cache, new DeezerClient(env, cache), new MusicBrainzClient(env, cache), settings);
  const resolver = new AlbumResolver(env, cache, catalog, settings);

  const res = resolver.resolve({ item: trackItemFor(album, 0) });
  assert.equal(res.sources.length, 1, "only cached Debrid fallback should be emitted; confirmed uncached dropped");
  assert.equal(res.sources[0].release?.candidate?.infoHash, cachedNoFiles.infoHash);
  assert.equal(res.sources[0].release?.fileHint, undefined);
  assert.deepEqual(res.sources[0].release?.track, { disc: 1, number: 1, title: "One More Time" });
});

test("0.2.5: Real-Debrid/AllDebrid unconfirmed concert torrent probes release_files and verifies MKV", () => {
  const concertCand: SourceCandidate = {
    title: "Daft Punk - Alive 2007 (2007) 1080p BluRay x264",
    infoHash: "dddddddddddddddddddddddddddddddddddddddd",
    magnet: "magnet:?xt=urn:btih:dddddddddddddddddddddddddddddddddddddddd",
    indexer: "1337x",
    seeders: 25,
    size: 8_500_000_000,
  };
  const { env } = makeFakeHost({
    onResolve: (q) => {
      if (q.kind === "indexer_search") return { candidates: [concertCand] };
      if (q.kind === "debrid_check") return { candidates: [{ infoHash: concertCand.infoHash, cached: false }] };
      if (q.kind === "release_files") {
        return {
          candidates: [
            {
              ...concertCand,
              cached: true,
              files: [{ index: 0, path: "Daft.Punk.Alive.2007.1080p.BluRay.mkv", size: 8_400_000_000 }],
            },
          ],
        };
      }
      return { candidates: [] };
    },
  });

  const cache = new KVCache(env);
  const settings = {
    qualityPreference: "flac_preferred" as const,
    newznabCategories: "3000,3010,3040",
    videoQualityPreference: "uhd_preferred" as const,
    concertNewznabCategories: "2000,2040,2045,3020,5000",
    curatedSize: "standard" as const,
    enrichMusicBrainz: false,
  };
  const catalog = new MusicCatalog(env, cache, new DeezerClient(env, cache), new MusicBrainzClient(env, cache), settings);
  const resolver = new AlbumResolver(env, cache, catalog, settings);

  const res = resolver.resolve({
    item: {
      id: "co-daft-punk-alive-2007",
      level: "concert",
      parentId: "ar-27",
      title: "Alive 2007",
      year: 2007,
      playable: true,
      fields: { artistName: "Daft Punk", duration: 5100 },
      hints: { artistName: "Daft Punk", durationSec: 5100 },
    },
  });
  assert.equal(res.sources.length, 1);
  assert.equal(res.sources[0].release?.file, "Daft.Punk.Alive.2007.1080p.BluRay.mkv");
  assert.equal(res.sources[0].release?.candidate?.cached, true);
});

test("0.2.5: single-volume archive with inspected non-audio members is rejected without archive fallback", () => {
  const album: CanonicalAlbum = {
    id: "al-900103",
    deezerAlbumId: 900103,
    deezerArtistId: 27,
    artistName: "Daft Punk",
    title: "Discovery",
    year: 2001,
    releaseDate: "2001-03-07",
    releaseType: "album",
    genres: ["Electronic"],
    durationSec: 600,
    fans: 1_500_000,
    discCount: 1,
    tracks: [
      { id: "tr-9021", deezerTrackId: 9021, title: "One More Time", disc: 1, trackNumber: 1, durationSec: 320, explicit: false, artistName: "Daft Punk" },
    ],
  };

  const scansOnlyZip: SourceCandidate = {
    title: "Daft.Punk-Discovery-2001-FLAC-SCANS",
    nzbUrl: "https://indexer.example/nzb/dp-scans",
    indexer: "NZBgeek",
    size: 80_000_000,
  };

  const { env } = makeFakeHost({
    onResolve: (q) => {
      if (q.kind === "indexer_search") return { candidates: [scansOnlyZip] };
      if (q.kind === "release_files") {
        return {
          candidates: [
            {
              ...scansOnlyZip,
              files: [
                {
                  index: 0,
                  path: "booklet.zip",
                  size: 80_000_000,
                  members: [
                    { index: 0, path: "Booklet/Page01.jpg", size: 40_000_000, stored: true },
                    { index: 1, path: "Booklet/Page02.jpg", size: 40_000_000, stored: true },
                  ],
                },
              ],
            },
          ],
        };
      }
      return { candidates: [] };
    },
  });

  const cache = new KVCache(env);
  cache.set("album_v2:al-900103", album, 60_000);
  const settings = {
    qualityPreference: "flac_preferred" as const,
    newznabCategories: "3000,3010,3040",
    videoQualityPreference: "uhd_preferred" as const,
    concertNewznabCategories: "2000,2040,2045,3020,5000",
    curatedSize: "standard" as const,
    enrichMusicBrainz: false,
  };
  const catalog = new MusicCatalog(env, cache, new DeezerClient(env, cache), new MusicBrainzClient(env, cache), settings);
  const resolver = new AlbumResolver(env, cache, catalog, settings);

  const res = resolver.resolve({ item: trackItemFor(album, 0) });
  assert.equal(res.sources.length, 0, "single-volume archive with inspected non-audio members must be rejected");
});

test("0.2.5: KVCache auto-evicts low-priority dz:* entries on quota_exceeded and sweepLegacyBloat purges <=0.2.4 bloat", () => {
  const store = new Map<string, string>();
  const now = 1_700_000_000_000;
  let maxKeys = 5;

  const env: HostEnv = {
    now: () => now,
    log: () => {},
    kv: {
      get: (k) => store.get(k) ?? null,
      put: (k, v) => {
        if (!store.has(k) && store.size >= maxKeys) {
          throw new Error('__ETHER_FAULT__{"code":"quota_exceeded","message":"kv quota exceeded"}');
        }
        store.set(k, v);
      },
      delete: (k) => { store.delete(k); },
      list: (prefix = "") => Array.from(store.keys()).filter((k) => k.startsWith(prefix)),
    },
    http: { fetch: () => ({ status: 404, body: "" }) },
    settings: { get: () => ({}) },
    sources: { resolve: () => ({ candidates: [] }) },
  };

  // Fill store to quota with legacy & bulky dz:* entries + 1 protected alb_rel_v20 key.
  store.set("alb_rel_v5:al-1", JSON.stringify({ v: {}, e: now + 60_000 }));
  store.set("dz:album:123", JSON.stringify({ v: { big: "x".repeat(500) }, e: now + 60_000 }));
  store.set("dz:artist:27:albums:p:0:100", JSON.stringify({ v: { data: [] }, e: now + 60_000 }));
  store.set("dz:search:ar:daft:8", JSON.stringify({ v: { data: [] }, e: now + 60_000 }));
  store.set("alb_rel_v20:al-keep", JSON.stringify({ v: { keep: true }, e: now + 60_000 }));

  const cache = new KVCache(env);
  // 1. Writing a new alb_rel_v20 key while at quota must auto-evict low-priority bloat and succeed!
  cache.set("alb_rel_v20:al-new", { ok: true }, 60_000);
  assert.ok(store.has("alb_rel_v20:al-new"), "new alb_rel_v20 write must succeed after quota auto-eviction");
  assert.ok(store.has("alb_rel_v20:al-keep"), "existing alb_rel_v20 entry must be preserved");

  // 2. sweepLegacyBloat cleans remaining legacy prefixes + bulky dz:* keys while keeping album_v2 & alb_rel_v20.
  maxKeys = 50;
  store.set("album_meta:al-old", JSON.stringify({ v: {}, e: now + 60_000 }));
  store.set("alb_stage_v4:al-old", JSON.stringify({ v: {}, e: now + 60_000 }));
  store.set("concert_rel_v1:co-old", JSON.stringify({ v: {}, e: now + 60_000 }));
  store.set("dz:album:999", JSON.stringify({ v: {}, e: now + 60_000 }));
  store.set("dz:artist:27:albums:p:100:100", JSON.stringify({ v: {}, e: now + 60_000 }));
  store.set("album_v2:al-keep", JSON.stringify({ v: { keep: true }, e: now + 60_000 }));

  const deleted = cache.sweepLegacyBloat(50);
  assert.ok(deleted >= 5, `expected >= 5 legacy/bloat keys swept, got ${deleted}`);
  assert.equal(store.has("album_meta:al-old"), false);
  assert.equal(store.has("alb_stage_v4:al-old"), false);
  assert.equal(store.has("concert_rel_v1:co-old"), false);
  assert.equal(store.has("dz:album:999"), false);
  assert.equal(store.has("dz:artist:27:albums:p:100:100"), false);
  assert.equal(store.has("album_v2:al-keep"), true);
  assert.equal(store.has("alb_rel_v20:al-keep"), true);
  assert.equal(store.has("alb_rel_v20:al-new"), true);
});

test("0.2.6: stops at the first query that yields a well-matched release and skips strictly narrower variants on 0 results", () => {
  assert.equal(isStrictlyNarrowerQuery("Daft Punk Discovery", "Daft Punk Discovery 2001"), true);
  assert.equal(isStrictlyNarrowerQuery("Stop Making Sense 1984", "Talking Heads Stop Making Sense"), false);

  const album = sampleDiscoveryAlbum();
  const singleFlac: SourceCandidate = {
    title: "Daft Punk - Discovery (2001) [FLAC]",
    nzbUrl: "https://althub.test/api?t=get&id=1",
    indexer: "altHUB",
    size: 130_000_000,
  };
  const backupFlac: SourceCandidate = {
    title: "Daft Punk - Discovery (2001) [WEB FLAC] Alt",
    nzbUrl: "https://althub.test/api?t=get&id=2",
    indexer: "altHUB",
    size: 135_000_000,
  };

  // 1. Even a SINGLE well-matched release on query #1 stops immediately (no year variant #2)
  //    AND Usenet fast-finishes after verifying 1 full-coverage FLAC (no 2nd FetchNZB).
  const searchQueries: string[] = [];
  const probedNzbs: string[] = [];
  const { env } = makeFakeHost({
    onResolve: (q) => {
      if (q.kind === "indexer_search") {
        // The track's own song query is started beside the album search (cold start); not an album query.
        if (!/one more time/i.test(q.query || "")) searchQueries.push(q.query || "");
        return { candidates: [singleFlac, backupFlac] };
      }
      if (q.kind === "release_files") {
        probedNzbs.push(q.candidate?.nzbUrl || "");
        return {
          candidates: [
            {
              ...q.candidate!,
              files: album.tracks.map((t, i) => ({
                index: i,
                path: `${String(i + 1).padStart(2, "0")} - ${t.title}.flac`,
                size: 30_000_000,
              })),
            },
          ],
        };
      }
      if (q.kind === "usenet_check") {
        return { candidates: [{ nzbUrl: q.nzbUrl, usenetCheck: { available: true, checked: 4, missing: 0 } }] };
      }
      return { candidates: [] };
    },
  });

  const cache = new KVCache(env);
  cache.set("album_v2:al-302127", album, 60_000);
  const settings = {
    qualityPreference: "flac_preferred" as const,
    newznabCategories: "3000,3010,3040",
    videoQualityPreference: "uhd_preferred" as const,
    concertNewznabCategories: "2000,2040,2045,3020,5000",
    curatedSize: "standard" as const,
    enrichMusicBrainz: false,
  };
  const catalog = new MusicCatalog(env, cache, new DeezerClient(env, cache), new MusicBrainzClient(env, cache), settings);
  const resolver = new AlbumResolver(env, cache, catalog, settings);

  const res = resolver.resolve({ item: trackItemFor(album, 0) });
  assert.equal(res.sources.length, 1);
  assert.deepEqual(searchQueries, ["Daft Punk Discovery"], "must stop after query #1 when well-matched release found");
  assert.equal(probedNzbs.length, 1, "Usenet-only user must stop after 1 verified full-coverage FLAC FetchNZB");

  // 2. When query #1 returns 0 results, strictly narrower year variant #2 must be skipped.
  const emptyQueries: string[] = [];
  const { env: envEmpty } = makeFakeHost({
    onResolve: (q) => {
      if (q.kind === "indexer_search") {
        // The track's own song query is started beside the album search (cold start); not an album query.
        if (!/one more time/i.test(q.query || "")) emptyQueries.push(q.query || "");
        return { candidates: [] };
      }
      return { candidates: [] };
    },
  });
  const cacheEmpty = new KVCache(envEmpty);
  cacheEmpty.set("album_v2:al-302127", album, 60_000);
  const resEmpty = new AlbumResolver(
    envEmpty,
    cacheEmpty,
    new MusicCatalog(envEmpty, cacheEmpty, new DeezerClient(envEmpty, cacheEmpty), new MusicBrainzClient(envEmpty, cacheEmpty), settings),
    settings
  ).resolve({ item: trackItemFor(album, 0) });
  assert.equal(resEmpty.sources.length, 0);
  assert.deepEqual(emptyQueries, ["Daft Punk Discovery"], "must not run narrower year variant when broader query returned 0 results");

  // 3. When query #1 returns ONLY noisy non-matching releases, sequentially fall back to year variant #2.
  const noisyQueries: string[] = [];
  const { env: envNoisy } = makeFakeHost({
    onResolve: (q) => {
      if (q.kind === "indexer_search") {
        // The track's own song query is started beside the album search (cold start); not an album query.
        if (!/one more time/i.test(q.query || "")) noisyQueries.push(q.query || "");
        if (q.query === "Daft Punk Discovery") {
          return {
            candidates: [
              { title: "Daft Punk - Greatest Hits (2010) [FLAC]", nzbUrl: "https://althub.test/gh.nzb", indexer: "altHUB", size: 200_000_000 },
            ],
          };
        }
        return { candidates: [singleFlac] };
      }
      if (q.kind === "release_files") {
        return {
          candidates: [
            {
              ...singleFlac,
              files: album.tracks.map((t, i) => ({
                index: i,
                path: `${String(i + 1).padStart(2, "0")} - ${t.title}.flac`,
                size: 30_000_000,
              })),
            },
          ],
        };
      }
      return { candidates: [] };
    },
  });
  const cacheNoisy = new KVCache(envNoisy);
  cacheNoisy.set("album_v2:al-302127", album, 60_000);
  const resNoisy = new AlbumResolver(
    envNoisy,
    cacheNoisy,
    new MusicCatalog(envNoisy, cacheNoisy, new DeezerClient(envNoisy, cacheNoisy), new MusicBrainzClient(envNoisy, cacheNoisy), settings),
    settings
  ).resolve({ item: trackItemFor(album, 0) });
  assert.equal(resNoisy.sources.length, 1);
  assert.deepEqual(noisyQueries, ["Daft Punk Discovery", "Daft Punk Discovery 2001"]);
});

function emptyMemoryCase(short: boolean): void {
  const album = sampleDiscoveryAlbum();
  let now = 1_760_000_000_000;
  let emptySearches = 0;
  const kvMap = new Map<string, string>();
  const env: HostEnv = {
    now: () => now,
    log: () => {},
    kv: {
      get: (k) => kvMap.get(k) ?? null,
      put: (k, v) => { kvMap.set(k, v); },
      delete: (k) => { kvMap.delete(k); },
      list: (p = "") => Array.from(kvMap.keys()).filter((k) => k.startsWith(p)),
    },
    http: { fetch: () => ({ status: 404, body: "" }) },
    settings: { get: () => (short ? { emptyMemorySec: 60 } : {}) },
    sources: {
      resolve: (q) => {
        if (q.kind === "indexer_search") {
          // Only the album's own query counts here: the song queries that follow are another matter.
          if (/discovery/i.test(q.query || "")) emptySearches++;
          return { candidates: [] };
        }
        return { candidates: [] };
      },
    },
  };
  const cache = new KVCache(env);
  cache.set("album_v2:al-302127", album, 24 * 60 * 60 * 1000);
  const settings = {
    qualityPreference: "flac_preferred" as const,
    newznabCategories: "3000,3010,3040",
    videoQualityPreference: "uhd_preferred" as const,
    concertNewznabCategories: "2000,2040,2045,3020,5000",
    curatedSize: "standard" as const,
    enrichMusicBrainz: false,
    ...(short ? { emptyMemorySec: 60 } : {}),
  };
  const catalog = new MusicCatalog(env, cache, new DeezerClient(env, cache), new MusicBrainzClient(env, cache), settings);
  const resolver = new AlbumResolver(env, cache, catalog, settings);

  let r1 = resolver.resolve({ item: trackItemFor(album, 0) });
  for (let i = 0; i < 6 && r1.pending; i++) r1 = resolver.resolve({ item: trackItemFor(album, 0) });
  assert.equal(r1.sources.length, 0);
  assert.equal(emptySearches, 1);
  now += 2 * 60 * 1000;
  let r2 = resolver.resolve({ item: trackItemFor(album, 0) });
  for (let i = 0; i < 6 && r2.pending; i++) r2 = resolver.resolve({ item: trackItemFor(album, 0) });
  assert.equal(emptySearches, short ? 2 : 1, short ? "60 s memory: searched again after 2 min" : "default: still remembered after 2 min");
  assert.equal(readSettings(env, { x: 1 }).emptyMemorySec, 1800);
  assert.equal(readSettings(env, { emptyMemorySec: 5 }).emptyMemorySec, 30);
  assert.equal(readSettings(env, { emptyMemorySec: 99999 }).emptyMemorySec, 1800);
}
test("emptyMemorySec: a search that found no candidate is remembered for that many seconds (default 30 min); 60 s lets the next press search again", () => {
  emptyMemoryCase(false);
  emptyMemoryCase(true);
});

test("0.2.6: negative results are cached per album for 30m (empty) / 60m (unmatched) and survive exclude retries", () => {
  const album = sampleDiscoveryAlbum();
  let now = 1_760_000_000_000;
  let emptySearches = 0;
  const kvMap = new Map<string, string>();
  const env: HostEnv = {
    now: () => now,
    log: () => {},
    kv: {
      get: (k) => kvMap.get(k) ?? null,
      put: (k, v) => { kvMap.set(k, v); },
      delete: (k) => { kvMap.delete(k); },
      list: (p = "") => Array.from(kvMap.keys()).filter((k) => k.startsWith(p)),
    },
    http: { fetch: () => ({ status: 404, body: "" }) },
    settings: { get: () => ({}) },
    sources: {
      resolve: (q) => {
        if (q.kind === "indexer_search") {
          // Only the album's own query counts here: the song queries that follow are another matter.
          if (/discovery/i.test(q.query || "")) emptySearches++;
          // One indexer answered with nothing; one cannot search by category (it must not keep the miss pending).
          return {
            candidates: [],
            indexers: [
              { status: "answered", results: 0 },
              { status: "error", error: "category_unsupported" },
            ],
          };
        }
        return { candidates: [] };
      },
    },
  };
  const cache = new KVCache(env);
  cache.set("album_v2:al-302127", album, 24 * 60 * 60 * 1000);
  const settings = {
    qualityPreference: "flac_preferred" as const,
    newznabCategories: "3000,3010,3040",
    videoQualityPreference: "uhd_preferred" as const,
    concertNewznabCategories: "2000,2040,2045,3020,5000",
    curatedSize: "standard" as const,
    enrichMusicBrainz: false,
  };
  const catalog = new MusicCatalog(env, cache, new DeezerClient(env, cache), new MusicBrainzClient(env, cache), settings);
  const resolver = new AlbumResolver(env, cache, catalog, settings);

  let r1 = resolver.resolve({ item: trackItemFor(album, 0) });
  for (let i = 0; i < 6 && r1.pending; i++) r1 = resolver.resolve({ item: trackItemFor(album, 0) });
  assert.equal(r1.pending, undefined);
  assert.equal(r1.sources.length, 0);
  assert.ok((r1.ttlSec || 0) >= 600, `expected negative ttlSec >= 600, got ${r1.ttlSec}`);
  assert.equal(emptySearches, 1);

  // 15 minutes later (other track AND with client.exclude): MUST stay cached with 0 extra searches.
  now += 15 * 60 * 1000;
  const r2 = resolver.resolve({ item: trackItemFor(album, 2), client: { exclude: ["nzb:old"] } });
  assert.equal(r2.sources.length, 0);
  assert.equal(emptySearches, 1, "negative cache must not re-search within 30m even with exclude");

  // 31 minutes later: negative cache expired -> allowed to re-search once.
  now += 16 * 60 * 1000;
  resolver.resolve({ item: trackItemFor(album, 1) });
  assert.equal(emptySearches, 2);

  // Unmatched case (indexer answered cleanly with non-matching results) -> 60m negative cache.
  let unmatchedSearches = 0;
  const kvMap2 = new Map<string, string>();
  let now2 = 1_760_000_000_000;
  const env2: HostEnv = {
    ...env,
    now: () => now2,
    kv: {
      get: (k) => kvMap2.get(k) ?? null,
      put: (k, v) => { kvMap2.set(k, v); },
      delete: (k) => { kvMap2.delete(k); },
      list: (p = "") => Array.from(kvMap2.keys()).filter((k) => k.startsWith(p)),
    },
    sources: {
      resolve: (q) => {
        if (q.kind === "indexer_search") {
          if (/discovery/i.test(q.query || "")) unmatchedSearches++;
          return {
            indexers: [{ status: "answered" }],
            candidates: [
              { title: "Daft Punk - Greatest Hits (2010) [FLAC]", nzbUrl: "https://althub.test/gh.nzb", indexer: "altHUB", size: 200_000_000 },
            ],
          };
        }
        return { candidates: [] };
      },
    },
  };
  const cache2 = new KVCache(env2);
  cache2.set("album_v2:al-302127", album, 24 * 60 * 60 * 1000);
  const resolver2 = new AlbumResolver(
    env2,
    cache2,
    new MusicCatalog(env2, cache2, new DeezerClient(env2, cache2), new MusicBrainzClient(env2, cache2), settings),
    settings
  );
  let u1 = resolver2.resolve({ item: trackItemFor(album, 0) });
  for (let i = 0; i < 6 && u1.pending; i++) u1 = resolver2.resolve({ item: trackItemFor(album, 0) });
  assert.equal(u1.sources.length, 0);
  assert.ok((u1.ttlSec || 0) >= 900, `expected unmatched negative ttlSec >= 900, got ${u1.ttlSec}`);
  const initialCount = unmatchedSearches;
  now2 += 45 * 60 * 1000;
  resolver2.resolve({ item: trackItemFor(album, 1) });
  assert.equal(unmatchedSearches, initialCount, "unmatched negative cache must hold for 60 minutes");
});

test("0.2.6: never repeats the same (album, query) within the short dedup window (failover, concurrent in-flight, and timed-out retries)", () => {
  const album = sampleDiscoveryAlbum();
  const nzb1: SourceCandidate = {
    title: "Daft Punk - Discovery (2001) [FLAC] ReleaseA",
    nzbUrl: "https://althub.test/a.nzb",
    indexer: "altHUB",
    size: 130_000_000,
  };
  const nzb2: SourceCandidate = {
    title: "Daft Punk - Discovery (2001) [FLAC] ReleaseB",
    nzbUrl: "https://althub.test/b.nzb",
    indexer: "altHUB",
    size: 132_000_000,
  };

  let now = 1_760_000_000_000;
  let searchCount = 0;
  const kvMap = new Map<string, string>();
  const env: HostEnv = {
    now: () => now,
    log: () => {},
    kv: {
      get: (k) => kvMap.get(k) ?? null,
      put: (k, v) => { kvMap.set(k, v); },
      delete: (k) => { kvMap.delete(k); },
      list: (p = "") => Array.from(kvMap.keys()).filter((k) => k.startsWith(p)),
    },
    http: { fetch: () => ({ status: 404, body: "" }) },
    settings: { get: () => ({}) },
    sources: {
      resolve: (q) => {
        if (q.kind === "indexer_search") {
          // Only the album's own query counts: the track's song query is started beside it (cold start).
          if (/discovery/i.test(q.query || "")) searchCount++;
          return { candidates: [nzb1, nzb2] };
        }
        if (q.kind === "release_files") {
          return {
            candidates: [
              {
                ...q.candidate!,
                files: album.tracks.map((t, i) => ({
                  index: i,
                  path: `${String(i + 1).padStart(2, "0")} - ${t.title}.flac`,
                  size: 30_000_000,
                })),
              },
            ],
          };
        }
        return { candidates: [] };
      },
    },
  };
  const settings = {
    qualityPreference: "flac_preferred" as const,
    newznabCategories: "3000,3010,3040",
    videoQualityPreference: "uhd_preferred" as const,
    concertNewznabCategories: "2000,2040,2045,3020,5000",
    curatedSize: "standard" as const,
    enrichMusicBrainz: false,
  };
  const cache = new KVCache(env);
  cache.set("album_v2:al-302127", album, 24 * 60 * 60 * 1000);
  const resolver = new AlbumResolver(
    env,
    cache,
    new MusicCatalog(env, cache, new DeezerClient(env, cache), new MusicBrainzClient(env, cache), settings),
    settings
  );

  // 1. Initial resolve searches once; failover (exclude nzb1) reuses the search memo with ZERO new searches!
  const first = resolver.resolve({ item: trackItemFor(album, 0) });
  assert.equal(first.sources.length, 1);
  assert.equal(searchCount, 1);

  now += 20_000;
  const failover = resolver.resolve({ item: trackItemFor(album, 0), client: { exclude: [first.sources[0].id] } });
  assert.equal(failover.sources.length, 1);
  assert.notEqual(failover.sources[0].id, first.sources[0].id);
  assert.equal(searchCount, 1, "failover within 5m must reuse cached query candidates without re-searching indexer");

  // 2. Concurrent worker guard: if another worker started the same (album, query) <6s ago,
  //    yield pending without firing a parallel search or caching a premature negative result.
  const kvInflight = new Map<string, string>();
  let nowInfl = 1_760_000_000_000;
  let inflSearches = 0;
  const envInfl: HostEnv = {
    ...env,
    now: () => nowInfl,
    kv: {
      get: (k) => kvInflight.get(k) ?? null,
      put: (k, v) => { kvInflight.set(k, v); },
      delete: (k) => { kvInflight.delete(k); },
      list: (p = "") => Array.from(kvInflight.keys()).filter((k) => k.startsWith(p)),
    },
    sources: {
      resolve: (q) => {
        if (q.kind === "indexer_search") {
          if (/discovery/i.test(q.query || "")) inflSearches++;
          return { candidates: [nzb1] };
        }
        return { candidates: [] };
      },
    },
  };
  const cacheInfl = new KVCache(envInfl);
  cacheInfl.set("album_v2:al-302127", album, 24 * 60 * 60 * 1000);
  // Simulate Worker 1 having written inflight 500ms ago (still running).
  cacheInfl.set(
    searchMemoKey(album.id, "Daft Punk Discovery"),
    { status: "inflight", at: nowInfl - 500, rawCount: 0 },
    5 * 60 * 1000
  );
  const resolverInfl = new AlbumResolver(
    envInfl,
    cacheInfl,
    new MusicCatalog(envInfl, cacheInfl, new DeezerClient(envInfl, cacheInfl), new MusicBrainzClient(envInfl, cacheInfl), settings),
    settings
  );

  const concurrent = resolverInfl.resolve({ item: trackItemFor(album, 1) });
  assert.equal(concurrent.pending, true, "concurrent worker must yield pending while primary search is in-flight");
  assert.equal(inflSearches, 0, "concurrent worker must NOT launch parallel duplicate search");
  assert.equal(cacheInfl.get(albumCacheKey(album.id)), null, "must not write negative cache while primary search is in-flight");

  // 3. If Worker 1 timed out / died (>6s ago without updating memo), its attempt said nothing
  //    about the album (W348): the next call searches again, exactly once. (Whatever that fresh,
  //    complete search finds decides the album; pending indexers are covered by the W348 test.)
  nowInfl += 10_000;
  resolverInfl.resolve({ item: trackItemFor(album, 1) });
  assert.equal(inflSearches, 1, "a dead in-flight attempt is searched again after the wait window");
  resolverInfl.resolve({ item: trackItemFor(album, 1) });
  assert.equal(inflSearches, 1, "and that new answer is reused, not searched again");
});

test("an indexer that cannot search audio does not keep an answered miss pending", () => {
  const answered = { indexerId: "audio", status: "answered", results: 0 };
  const unsupported = { indexerId: "video", status: "error", error: "category_unsupported" };

  assert.equal(searchIncomplete({ indexers: [answered, unsupported] }), false);
  assert.equal(searchIncomplete({ indexers: [unsupported] }), true);
  // A skipped indexer is not "pending" here: searchRefused() catches the ones the host refused (see below), and a paused one is a source that is down.
  assert.equal(searchIncomplete({ indexers: [answered, unsupported, { status: "skipped" }] }), false);
  assert.equal(searchRefused({ indexers: [answered, unsupported, { status: "skipped" }] }), true);
  assert.equal(searchIncomplete({ indexers: [answered], done: false }), true);
  assert.equal(searchIncomplete({ indexers: [] }), true);
  assert.equal(searchIncomplete({ indexers: [answered, unsupported, { status: "timed_out" }] }), true);
  assert.equal(searchIncomplete({ indexers: [answered, unsupported], pending: [{ indexerId: "slow" }] }), true);
});

test("W348: indexers still searching never turn an album negative; the resolver keeps answering pending", () => {
  const album = sampleDiscoveryAlbum();
  const late: SourceCandidate = {
    title: "Daft Punk - Discovery (2001) [FLAC]",
    indexer: "SlowIndexer",
    nzbUrl: "https://slow.test/discovery.nzb",
    size: 430_000_000,
  };
  let clock = 1_760_000_000_000;
  let searches = 0;
  const { env } = makeFakeHost({
    onResolve: (q) => {
      if (q.kind === "indexer_search") {
        // The track's own song query (started beside the album search) finds nothing, still running.
        if (/one more time/i.test(q.query || "")) return { candidates: [], pending: [{ indexerId: "slow", indexer: "SlowIndexer" }], indexers: [{ indexerId: "slow", status: "pending" }] };
        searches++;
        // First answers: nothing yet, one indexer still running; then it answers.
        return searches < 3
          ? { candidates: [], pending: [{ indexerId: "slow", indexer: "SlowIndexer" }], indexers: [{ indexerId: "slow", status: "pending" }] }
          : { candidates: [late], indexers: [{ indexerId: "slow", status: "answered", results: 1 }] };
      }
      if (q.kind === "release_files") {
        return { candidates: [{ ...q.candidate!, files: album.tracks.map((t, i) => ({ index: i, path: `${String(i + 1).padStart(2, "0")} - ${t.title}.flac`, size: 30_000_000 })) }] };
      }
      if (q.kind === "usenet_check") return { candidates: [{ ...late, usenetCheck: { available: true, checked: 8, missing: 0 } }] };
      return { candidates: [] };
    },
  });
  env.now = () => clock;
  const cache = new KVCache(env);
  cache.set("album_v2:al-302127", album, 24 * 60 * 60 * 1000);
  const settings = {
    qualityPreference: "flac_preferred" as const,
    newznabCategories: "3000,3010,3040",
    videoQualityPreference: "uhd_preferred" as const,
    concertNewznabCategories: "2000,2040,2045,3020,5000",
    curatedSize: "standard" as const,
    enrichMusicBrainz: false,
  };
  const resolver = new AlbumResolver(env, cache, new MusicCatalog(env, cache, new DeezerClient(env, cache), new MusicBrainzClient(env, cache), settings), settings);

  const first = resolver.resolve({ item: trackItemFor(album, 0) });
  assert.equal(first.pending, true, "an empty answer with indexers pending is not a verdict");
  assert.equal(cache.get(albumCacheKey(album.id)), null, "no negative album while indexers are pending");
  // Every track of the album asks meanwhile; none gets a cached empty answer.
  assert.equal(resolver.resolve({ item: trackItemFor(album, 3) }).pending, true);

  let res = first;
  for (let i = 0; res.pending && i < 10; i++) {
    clock += 7_000; // past the in-flight wait window
    res = resolver.resolve({ item: trackItemFor(album, 0) });
  }
  assert.equal(res.pending, undefined);
  assert.equal(res.sources[0]?.release?.candidate?.nzbUrl, late.nzbUrl);
  assert.equal(searches, 3);
});

test("#781: a usenet_check that would not fit the 5 s /resolve deadline is deferred to the next slice without re-listing", () => {
  const album = sampleDiscoveryAlbum();
  const flac: SourceCandidate = {
    title: "Daft Punk - Discovery (2001) [FLAC]",
    indexer: "NZBgeek",
    nzbUrl: "https://api.nzbgeek.info/api?t=get&id=slow-archive",
    size: 430_000_000,
  };
  let clock = 1_760_000_000_000;
  // Host timings from the issue: a quick search, a slow multi-volume listing, a slow check.
  const cost: Record<string, number> = { indexer_search: 300, release_files: 2000, usenet_check: 3000 };
  const { env, calls } = makeFakeHost({
    onResolve: (q) => {
      clock += cost[q.kind] || 0;
      if (q.kind === "indexer_search") return { candidates: [flac] };
      if (q.kind === "release_files") {
        return {
          candidates: [{
            ...q.candidate!,
            files: album.tracks.map((t, idx) => ({ index: idx, path: `${String(idx + 1).padStart(2, "0")} - ${t.title}.flac`, size: 30_000_000 })),
          }],
        };
      }
      if (q.kind === "usenet_check") {
        return { candidates: [{ ...flac, usenetCheck: { available: true, checked: 32, missing: 0, cached: false } }] };
      }
      return { candidates: [] };
    },
  });
  env.now = () => clock;
  const cache = new KVCache(env);
  cache.set("album_v2:al-302127", album, 60_000);
  const settings = {
    qualityPreference: "flac_preferred" as const,
    newznabCategories: "3000,3010,3040",
    videoQualityPreference: "uhd_preferred" as const,
    concertNewznabCategories: "2000,2040,2045,3020,5000",
    curatedSize: "standard" as const,
    enrichMusicBrainz: false,
  };
  const catalog = new MusicCatalog(env, cache, new DeezerClient(env, cache), new MusicBrainzClient(env, cache), settings);
  const resolver = new AlbumResolver(env, cache, catalog, settings);

  let res: ReturnType<typeof resolver.resolve> = { sources: [], pending: true };
  let slices = 0;
  while (res.pending && slices < 8) {
    const before = clock;
    res = resolver.resolve({ item: trackItemFor(album, 0) });
    slices++;
    assert.ok(clock - before < 5000, `slice ${slices} took ${clock - before} ms`);
  }
  assert.equal(res.pending, undefined);
  assert.equal(res.sources[0]?.release?.candidate?.nzbUrl, flac.nzbUrl);
  assert.equal(calls.filter((q) => q.kind === "release_files").length, 1);
  assert.equal(calls.filter((q) => q.kind === "usenet_check").length, 1);
  assert.equal(slices, 2);
});

test("a play call logs the start and end of each blocking host step (op start / op end)", () => {
  const album = sampleDiscoveryAlbum();
  const flac: SourceCandidate = {
    title: "Daft Punk - Discovery (2001) [FLAC]",
    indexer: "NZBgeek",
    nzbUrl: "https://api.nzbgeek.info/api?t=get&id=oplog",
    size: 430_000_000,
  };
  let clock = 1_760_000_000_000;
  const cost: Record<string, number> = { indexer_search: 300, release_files: 1500, usenet_check: 500 };
  const { env } = makeFakeHost({
    onResolve: (q) => {
      clock += cost[q.kind] || 0;
      if (q.kind === "indexer_search") return { candidates: [flac] };
      if (q.kind === "release_files") {
        return { candidates: [{ ...q.candidate!, files: album.tracks.map((t, idx) => ({ index: idx, path: `${String(idx + 1).padStart(2, "0")} - ${t.title}.flac`, size: 30_000_000 })) }] };
      }
      if (q.kind === "usenet_check") return { candidates: [{ ...flac, usenetCheck: { available: true, checked: 32, missing: 0, cached: false } }] };
      return { candidates: [] };
    },
  });
  env.now = () => clock;
  const logs: string[] = [];
  env.log = (...args: unknown[]) => { logs.push(`${String(args[0])} ${String(args[1])}`); };
  const cache = new KVCache(env);
  cache.set("album_v2:al-302127", album, 60_000);
  const settings = {
    qualityPreference: "flac_preferred" as const,
    newznabCategories: "3000,3010,3040",
    videoQualityPreference: "uhd_preferred" as const,
    concertNewznabCategories: "2000,2040,2045,3020,5000",
    curatedSize: "standard" as const,
    enrichMusicBrainz: false,
  } as never;
  const catalog = new MusicCatalog(env, cache, new DeezerClient(env, cache), new MusicBrainzClient(env, cache), settings);
  const resolver = new AlbumResolver(env, cache, catalog, settings);
  let res: ReturnType<typeof resolver.resolve> = { sources: [], pending: true };
  for (let i = 0; i < 8 && res.pending; i++) res = resolver.resolve({ item: trackItemFor(album, 0) });
  const startAt = logs.findIndex((l) => /^info op start release_files "Daft Punk - Discovery/.test(l));
  const endAt = logs.findIndex((l) => /op end release_files "Daft Punk - Discovery.* took=1500ms/.test(l));
  assert.ok(startAt >= 0, logs.join("\n"));
  assert.ok(endAt > startAt, logs.join("\n"));
  assert.match(logs[startAt], / at=\d+ms blk=\d+ms ops=\d+\/\d+ hard=\d+ dl=\d+$/);
  assert.match(logs[endAt], /^info /, "a step of 1 s or more is logged at info");
  assert.ok(logs.some((l) => /^info op start usenet_check "Daft Punk - Discovery/.test(l)), logs.join("\n"));
  assert.ok(logs.some((l) => /^debug op end usenet_check .* took=500ms/.test(l)), "a quick step ends at debug level");
});

test("a song its album could not play is found on a single carrying the same recording (ISRC)", () => {
  const album = sampleDiscoveryAlbum();
  const single: SourceCandidate = {
    title: "Daft Punk - One More Time (2000) [FLAC]",
    indexer: "NZBgeek",
    nzbUrl: "https://api.nzbgeek.info/api?t=get&id=omt-single",
    size: 90_000_000,
  };
  let skipAlternate = true;
  const { env, calls } = makeFakeHost({
    onResolve: (q) => {
      if (q.kind === "indexer_search") {
        const alternate = /one more time/i.test(q.query || "");
        if (alternate && skipAlternate) return { candidates: [], indexers: [{ status: "skipped" }] };
        return { candidates: alternate ? [single] : [], indexers: [{ status: "answered" }] };
      }
      if (q.kind === "release_files") {
        return { candidates: [{ ...q.candidate!, files: [
          { index: 0, path: "01 - One More Time.flac", size: 40_000_000 },
          { index: 1, path: "02 - One More Time (Radio Edit).flac", size: 25_000_000 },
        ] }] };
      }
      if (q.kind === "usenet_check") return { candidates: [{ ...single, usenetCheck: { available: true, checked: 8, missing: 0 } }] };
      return { candidates: [] };
    },
  });
  env.http.fetch = (req) => req.url.includes("musicbrainz.org/ws/2/recording")
    ? { status: 200, body: JSON.stringify({ recordings: [{ "artist-credit": [{ name: "Daft Punk" }], releases: [
        { title: "Discovery", status: "Official", "track-count": 14, "release-group": { "primary-type": "Album" } },
        { title: "One More Time", status: "Official", "track-count": 2, "release-group": { "primary-type": "Single" } },
        { title: "Club Hits 2001", status: "Official", "track-count": 30, "release-group": { "primary-type": "Album", "secondary-types": ["Compilation"] } },
      ] }] }) }
    : { status: 404, body: "" };
  const cache = new KVCache(env);
  cache.set("album_v2:al-302127", album, 60_000);
  const settings = {
    qualityPreference: "flac_preferred" as const,
    newznabCategories: "3000,3010,3040",
    videoQualityPreference: "uhd_preferred" as const,
    concertNewznabCategories: "2000,2040,2045,3020,5000",
    curatedSize: "standard" as const,
    enrichMusicBrainz: false,
  };
  const catalog = new MusicCatalog(env, cache, new DeezerClient(env, cache), new MusicBrainzClient(env, cache), settings);
  const resolver = new AlbumResolver(env, cache, catalog, settings);
  const item = trackItemFor(album, 0);
  item.hints = { ...(item.hints || {}), isrc: "GBDUW0000053" };

  assert.equal(resolver.resolve({ item }).pending, true);
  assert.equal(cache.get(albumCacheKey("rec-GBDUW0000053")), null);
  assert.equal(cache.get(albumCacheKey("rec-GBDUW0000053-0")), null);
  skipAlternate = false;
  let res = resolver.resolve({ item });
  for (let i = 0; res.pending && i < 12; i++) res = resolver.resolve({ item });
  assert.equal(res.pending, undefined);
  assert.equal(res.sources[0]?.release?.candidate?.nzbUrl, single.nzbUrl);
  assert.equal(res.sources[0]?.release?.fileHint, "01 - One More Time.flac");
  // The single was searched; the album itself and the compilation were not tried after it matched.
  assert.ok(calls.some((q) => q.kind === "indexer_search" && /one more time/i.test(q.query || "")));
  assert.ok(!calls.some((q) => q.kind === "indexer_search" && /club hits/i.test(q.query || "")));
  // Any album's copy of the same recording now plays from the remembered answer at once.
  const other = { ...item, id: "tr-999", parentId: "al-999", hints: { ...(item.hints || {}), albumId: "al-999", albumTitle: "Club Hits 2001" } };
  cache.set(albumCacheKey("al-999"), { albumId: "al-999", resolvedAt: env.now(), expiresAt: env.now() + 60_000, releases: [], negative: true, completedSearch: true }, 60_000);
  const again = resolver.resolve({ item: other });
  assert.equal(again.sources[0]?.release?.candidate?.nzbUrl, single.nzbUrl);
});

function resolverFor(album: CanonicalAlbum, onResolve: (q: SourceQuery) => { candidates: SourceCandidate[] }) {
  const { env } = makeFakeHost({ onResolve });
  const cache = new KVCache(env);
  cache.set(`album_v2:${album.id}`, album, 60_000);
  const settings = {
    qualityPreference: "flac_preferred" as const,
    newznabCategories: "3000,3010,3040",
    videoQualityPreference: "uhd_preferred" as const,
    concertNewznabCategories: "2000,2040,2045,3020,5000",
    curatedSize: "standard" as const,
    enrichMusicBrainz: false,
  };
  const catalog = new MusicCatalog(env, cache, new DeezerClient(env, cache), new MusicBrainzClient(env, cache), settings);
  return new AlbumResolver(env, cache, catalog, settings);
}

test("titles: a trailing undefined/null/NaN left by upstream metadata is dropped, real titles stay", () => {
  assert.equal(coreReleaseTitle("Римейкер: undefined"), "Римейкер");
  assert.equal(coreReleaseTitle("Album - null"), "Album");
  assert.equal(coreReleaseTitle("Album (Undefined)"), "Album");
  assert.equal(coreTrackTitle("Track NaN"), "Track");
  assert.equal(coreTrackTitle("Song (null)"), "Song");
  assert.equal(coreReleaseTitle("Undefined"), "Undefined");
  assert.equal(coreTrackTitle("Null"), "Null");
  assert.equal(coreTrackTitle("Null and Void"), "Null and Void");
  assert.equal(coreReleaseTitle("Undefined Behaviour"), "Undefined Behaviour");
  assert.equal(coreReleaseTitle("Abbey Road"), "Abbey Road");
});

test("titles: real titles ending in the word Null/Undefined/NaN keep it", () => {
  for (const t of ["Not Null", "Return to Null", "Dividing by Null", "Hello Null", "Song - Null", "Song - Undefined", "Song: Null Island", "Song NaN Nation"]) {
    assert.equal(coreReleaseTitle(t), t);
    assert.equal(coreTrackTitle(t), t);
  }
  // The exact lowercase literals are junk after a plain space or a dash too.
  assert.equal(coreReleaseTitle("Song undefined"), "Song");
  assert.equal(coreReleaseTitle("Song - null"), "Song");
  assert.equal(coreTrackTitle("Track NaN"), "Track");
});

test("a catalog title ending in ': undefined' is searched without the word (real query builder)", () => {
  const album: CanonicalAlbum = { ...sampleDiscoveryAlbum(), id: "al-758425451", artistName: "Квадраты Малевича", title: "Римейкер: undefined", year: 2025 };
  const queries: string[] = [];
  const resolver = resolverFor(album, (q) => {
    if (q.kind === "indexer_search") queries.push(q.query || "");
    return { candidates: [] };
  });
  resolver.resolve({ item: trackItemFor(album, 0) });
  assert.ok(queries.length > 0);
  assert.ok(queries.includes("Квадраты Малевича Римейкер"), queries.join(" | "));
  assert.ok(!queries.some((q) => /undefined/i.test(q) && !/one more time/i.test(q)), queries.join(" | "));
});

test("a real title ending in Null keeps the word in the album query (real query builder)", () => {
  const album: CanonicalAlbum = { ...sampleDiscoveryAlbum(), id: "al-9999001", artistName: "Some Band", title: "Not Null", year: 2020 };
  const queries: string[] = [];
  const resolver = resolverFor(album, (q) => {
    if (q.kind === "indexer_search") queries.push(q.query || "");
    return { candidates: [] };
  });
  resolver.resolve({ item: trackItemFor(album, 0) });
  assert.ok(queries.includes("Some Band Not Null"), queries.join(" | "));
});

test("search text: punctuation and accents in names, and tags a release name never carries", () => {
  assert.equal(indexerQueryText("AC/DC"), "AC DC");
  assert.equal(indexerQueryText("Beyoncé"), "Beyonce");
  assert.equal(indexerQueryText("Guns N' Roses"), "Guns N Roses");
  assert.equal(indexerQueryText("Simon & Garfunkel"), "Simon Garfunkel");
  assert.equal(indexerQueryText("A$AP Rocky"), "ASAP Rocky");
  assert.equal(indexerQueryText("Кино"), "Кино", "letters of other scripts are kept");
  assert.equal(indexerQueryText("Кайно"), "Кайно", "only Latin accents are folded");

  assert.equal(joinedArtistSpelling("AC/DC"), "ACDC");
  assert.equal(joinedArtistSpelling("R.E.M."), "REM");
  assert.equal(joinedArtistSpelling("blink-182"), "blink182");
  assert.equal(joinedArtistSpelling("Daft Punk"), "");

  assert.equal(
    coreReleaseTitle("Flower In A Hurricane (feat. Tame Impala, SZA, King Gizzard & the Lizard Wizard) [From GTAVI: Original Score]"),
    "Flower In A Hurricane"
  );
  assert.equal(coreReleaseTitle("Interstellar (Original Motion Picture Soundtrack)"), "Interstellar");
  assert.equal(coreReleaseTitle("Metallica (Remastered 2021)"), "Metallica");
  assert.equal(coreReleaseTitle("Discovery"), "Discovery");
});

test("an artist name with punctuation is searched as words, then as one word", () => {
  const album: CanonicalAlbum = { ...sampleDiscoveryAlbum(), id: "al-9410086", artistName: "AC/DC", title: "Highway to Hell", year: 1979 };
  const queries: string[] = [];
  const resolver = resolverFor(album, (q) => {
    // The track's own song query is started beside the album search (cold start); these tests are about the album's queries.
    if (q.kind === "indexer_search" && !/one more time/i.test(q.query || "")) queries.push(q.query || "");
    return { candidates: [] };
  });
  resolver.resolve({ item: trackItemFor(album, 0) });
  assert.equal(queries[0], "AC DC Highway to Hell");
  assert.ok(queries.includes("ACDC Highway to Hell"), `joined spelling is searched too: ${queries.join(" | ")}`);
});

test("a single is searched and matched by its title alone", () => {
  const album: CanonicalAlbum = {
    ...sampleDiscoveryAlbum(),
    id: "al-1119445672",
    artistName: "Justice",
    title: "Flower In A Hurricane (feat. Tame Impala, SZA, King Gizzard & the Lizard Wizard) [From GTAVI: Original Score]",
    year: 2026,
  };
  const queries: string[] = [];
  const resolver = resolverFor(album, (q) => {
    // The track's own song query is started beside the album search (cold start); these tests are about the album's queries.
    if (q.kind === "indexer_search" && !/one more time/i.test(q.query || "")) queries.push(q.query || "");
    return { candidates: [] };
  });
  resolver.resolve({ item: trackItemFor(album, 0) });
  assert.equal(queries[0], "Justice Flower In A Hurricane");

  const pre = preScoreAlbumCandidate(
    { title: "Justice-Flower_In_A_Hurricane-SINGLE-WEB-FLAC-2026-GRP", nzbUrl: "https://x.test/1", indexer: "x" },
    { artistName: album.artistName, title: album.title, year: 2026, releaseType: "single", durationSec: 200 },
    "flac_preferred"
  );
  assert.equal(pre.accepted, true, pre.reasons.join(", "));
});

test("a self-titled album does not match the artist's other releases", () => {
  const album = { artistName: "Metallica", title: "Metallica (Remastered 2021)", year: 1991, releaseType: "album" as const, durationSec: 3750 };
  const score = (title: string) =>
    preScoreAlbumCandidate({ title, nzbUrl: "https://x.test/1", indexer: "x" }, album, "flac_preferred");

  for (const other of [
    "Metallica - Nothing Else Matters CDM (Wav + Mp3)",
    "Metallica-ReLoad-REMASTERED-24BIT-WEB-FLAC-2026-ENTiTLED",
    "Metallica - Reload (1997) [FLAC 24bit-96kHz]-NICFEIN",
    "Metallica - Master of Puppets (1986) [FLAC]",
    "Metallica.-.S&M.(1999).[FLAC].88",
    "Metallica - (1991) The Unforgiven (CDS)",
    '[2/6] "6711_Disc 2/Disc 2/Metallica - Mandatory Metallica (US Promo CD, Disc 2).flac"',
    '[2/10] "Metallica - One 1989 UK Vertigo METCD5/Metallica - One (Vertigo METCD5).flac"',
  ]) {
    const pre = score(other);
    assert.equal(pre.accepted, false, `${other} is another title`);
    assert.match(pre.reasons.join(" "), /self-titled/);
  }
  for (const same of [
    "Metallica-Metallica-REMASTERED-24BIT-WEB-FLAC-2021-ENTiTLED",
    "Metallica - Metallica (1991) [FLAC]",
    "Metallica (1991) [FLAC]",
    "Metallica 1991 Vertigo FLAC",
    "Metallica - The Black Album (1991) FLAC",
    "Metallica.-.Metallica.[1991].[MP3.320].88 [54d0d6b31]",
    "Metallica - 1991 - Metallica (The Black Album) (2001) 96-24 - Metallica - 1991 - Metallica",
  ]) {
    assert.equal(score(same).accepted, true, `${same} is the album`);
  }
  // An album that is not self-titled is unaffected.
  assert.equal(
    preScoreAlbumCandidate(
      { title: "Metallica - Reload (1997) [FLAC]", nzbUrl: "https://x.test/1", indexer: "x" },
      { ...album, title: "Reload", year: 1997 },
      "flac_preferred"
    ).accepted,
    true
  );
});

test("archive members that are not the album stop the archive fallback", () => {
  const album = sampleDiscoveryAlbum();
  const t = album.tracks.map((x) => x.title);
  // A single packed as WAV and MP3: one album title, twice.
  assert.equal(
    archiveMembersContradictAlbum(album, [
      { path: `wav/01 - ${t[0]}.wav` },
      { path: `mp3/01 - ${t[0]}.mp3` },
    ]),
    true
  );
  // Another release: most members name no track of the album.
  assert.equal(
    archiveMembersContradictAlbum(album, [
      { path: "01 - Some Other Song.flac" },
      { path: "02 - And Another.flac" },
      { path: `03 - ${t[0]}.flac` },
    ]),
    true
  );
  // The first volume of the right album: its first tracks, once each.
  assert.equal(
    archiveMembersContradictAlbum(album, [
      { path: `01 - ${t[0]}.flac` },
      { path: `02 - ${t[1]}.flac` },
      { path: `03 - ${t[2]}.flac` },
    ]),
    false
  );
  assert.equal(archiveMembersContradictAlbum(album, []), false, "nothing listed says nothing");
  // Scene file names carry the artist and underscores: they still name the album's tracks.
  assert.equal(
    archiveMembersContradictAlbum(album, [
      { path: "01-daft_punk-one_more_time.flac" },
      { path: "02-daft_punk-aerodynamic.flac" },
      { path: "03-daft_punk-digital_love.flac" },
      { path: "00-daft_punk-discovery-cd-flac-2001.nfo.flac" },
    ]),
    false
  );

  // End to end: a multi-volume release whose listed members are a single in two formats is not
  // offered as the album, whatever its Usenet health.
  const single: SourceCandidate = {
    title: "Daft Punk - Discovery CDM (Wav + Mp3)",
    nzbUrl: "https://althub.test/api?t=get&id=9",
    indexer: "altHUB",
    size: 90_000_000,
  };
  let checks = 0;
  const resolver = resolverFor(album, (q) => {
    if (q.kind === "indexer_search") return { candidates: [single] };
    if (q.kind === "release_files") {
      return {
        candidates: [
          {
            ...q.candidate!,
            files: [
              {
                index: 0,
                path: "dp-cdm.part01.rar",
                size: 50_000_000,
                members: [
                  { index: 0, path: `wav/01 - ${t[0]}.wav`, size: 40_000_000 },
                  { index: 1, path: `mp3/01 - ${t[0]}.mp3`, size: 8_000_000 },
                ],
              },
              { index: 1, path: "dp-cdm.part02.rar", size: 40_000_000 },
            ],
          },
        ],
      };
    }
    if (q.kind === "usenet_check") {
      checks++;
      return { candidates: [{ nzbUrl: q.nzbUrl, usenetCheck: { available: true, checked: 4, missing: 0 } }] };
    }
    return { candidates: [] };
  });
  let res = resolver.resolve({ item: trackItemFor(album, 0) });
  for (let i = 0; i < 6 && res.pending; i++) res = resolver.resolve({ item: trackItemFor(album, 0) });
  assert.equal(res.sources.length, 0, "the single must not be offered for the album");
  assert.equal(checks, 0, "no Usenet check is spent on it");
});

test("ranking a long result list stops when the slice is out of time instead of being cut off", () => {
  const album = sampleDiscoveryAlbum();
  const many: SourceCandidate[] = Array.from({ length: 300 }, (_, i) => ({
    title: `Daft Punk - Discovery (2001) [FLAC] repost ${i}`,
    nzbUrl: `https://althub.test/api?t=get&id=${i}`,
    indexer: "altHUB",
    size: 130_000_000,
  }));
  const { env } = makeFakeHost({
    onResolve: (q) => {
      // The engine turns slow once the album's own search has been sent (the song query before it is not what is measured).
      if (q.kind === "indexer_search" && /discovery/i.test(q.query || "")) slow = true;
      return q.kind === "indexer_search" ? { candidates: many } : { candidates: [] };
    },
  });
  // A slow engine: every look at the clock is 120 ms later.
  let now = 1_760_000_000_000;
  let slow = false;
  env.now = () => (slow ? (now += 120) : now);
  const logs: string[] = [];
  env.log = (_level, line) => { logs.push(line); };
  const cache = new KVCache(env);
  cache.set(`album_v2:${album.id}`, album, 600_000);
  const settings = {
    qualityPreference: "flac_preferred" as const,
    newznabCategories: "3000,3010,3040",
    videoQualityPreference: "uhd_preferred" as const,
    concertNewznabCategories: "2000,2040,2045,3020,5000",
    curatedSize: "standard" as const,
    enrichMusicBrainz: false,
  };
  const catalog = new MusicCatalog(env, cache, new DeezerClient(env, cache), new MusicBrainzClient(env, cache), settings);
  const resolver = new AlbumResolver(env, cache, catalog, settings);
  resolver.resolve({ item: trackItemFor(album, 0) });
  const ranked = logs.find((l) => /raw=300/.test(l)) || "";
  assert.match(ranked, /unscored=\d+/, `the names not reached are counted: ${ranked}`);
  assert.match(ranked, /usenet=[1-9]/, "the names scored in time are still used");
});

test("a 24-bit tag without a format word is read as lossless, in either order", () => {
  const q = (title: string) => classifyReleaseQuality(title, undefined, "flac_preferred");
  for (const title of [
    "Metallica - 1991 - Metallica (The Black Album) (2001) 96-24",
    "Artist - Album (1977) 24-96 vinyl",
    "Artist - Album [24-192]",
  ]) {
    assert.equal(q(title).lossless, true, title);
    assert.equal(q(title).tier, "flac24", title);
  }
  assert.equal(q("Artist - Album (1977) MP3 320").lossless, false);
  assert.equal(q("Artist - Album 24-96 MP3").lossless, false, "a lossy format beside the tag wins");
  // The files decide once they are listed.
  assert.equal(q("Artist - Album 96-24").lossless, true);
  assert.equal(
    classifyReleaseQuality("Artist - Album 96-24", [{ index: 0, path: "01 - Song.mp3", size: 9_000_000 }], "flac_preferred").lossless,
    false
  );
});

test("an indexer that only errors does not keep a search open once the others have answered", () => {
  const st = (...statuses: string[]) => ({ candidates: [], indexers: statuses.map((status) => ({ status })) });
  assert.equal(searchIncomplete(st("answered", "answered", "error")), false);
  assert.equal(searchIncomplete(st("answered", "skipped")), false);
  assert.equal(searchIncomplete(st("answered", "pending")), true, "an indexer still searching keeps it open");
  assert.equal(searchIncomplete(st("answered", "timed_out")), true);
  assert.equal(searchIncomplete(st("error", "error")), true, "nobody answered: no verdict");
  assert.equal(searchIncomplete({ candidates: [], pending: [{ id: "x" }] }), true);
  assert.equal(searchIncomplete(null), true);
});

test("a release answered by a source plugin plays when nothing else has the album, and only then", () => {
  const album = sampleDiscoveryAlbum();
  const fromPlugin: SourceCandidate = {
    title: "Daft Punk - Discovery (2001) [FLAC]",
    indexer: "SlskSource",
    size: 130_000_000,
    pluginRelease: { plugin: "community.slsksource", id: "abc123" },
  };
  const files = album.tracks.map((t, i) => ({ index: i, path: `${String(i + 1).padStart(2, "0")} - ${t.title}.flac`, size: 30_000_000 }));

  // 1. The plugin's release is the only candidate: it is listed through Ether and offered.
  const listed: SourceCandidate[] = [];
  const resolver = resolverFor(album, (q) => {
    if (q.kind === "indexer_search") return { candidates: [fromPlugin] };
    if (q.kind === "release_files") {
      listed.push(q.candidate!);
      return { candidates: [{ ...q.candidate!, files }] };
    }
    return { candidates: [] };
  });
  let res = resolver.resolve({ item: trackItemFor(album, 1) });
  for (let i = 0; i < 6 && res.pending; i++) res = resolver.resolve({ item: trackItemFor(album, 1) });
  assert.equal(res.sources.length, 1, "the plugin's release is offered");
  const src = res.sources[0];
  assert.equal(src.pattern, "release");
  assert.deepEqual(src.release?.candidate?.pluginRelease, { plugin: "community.slsksource", id: "abc123" }, "Ether opens it through the plugin");
  assert.equal(src.release?.fileIndex, 1, "by the file's place in the plugin's listing");
  assert.match(src.label || "", /SlskSource/);
  assert.equal(listed[0]?.pluginRelease?.id, "abc123", "release_files is asked with the plugin release");

  // 2. With a Usenet release that verifies, the plugin's release is never asked for its files.
  const usenet: SourceCandidate = { title: "Daft Punk - Discovery (2001) [FLAC]", nzbUrl: "https://althub.test/api?t=get&id=1", indexer: "altHUB", size: 130_000_000 };
  const asked: string[] = [];
  const both = resolverFor({ ...album, id: "al-302128" }, (q) => {
    if (q.kind === "indexer_search") return { candidates: [fromPlugin, usenet] };
    if (q.kind === "release_files") {
      asked.push(q.candidate?.pluginRelease ? "plugin" : "usenet");
      return { candidates: [{ ...q.candidate!, files }] };
    }
    if (q.kind === "usenet_check") return { candidates: [{ nzbUrl: q.nzbUrl, usenetCheck: { available: true, checked: 4, missing: 0 } }] };
    return { candidates: [] };
  });
  const item = { ...trackItemFor(album, 0), parentId: "al-302128" };
  let r2 = both.resolve({ item });
  for (let i = 0; i < 6 && r2.pending; i++) r2 = both.resolve({ item });
  assert.equal(r2.sources.length, 1);
  assert.ok(r2.sources[0].release?.candidate?.nzbUrl, "the Usenet release is the one offered");
  assert.deepEqual(asked, ["usenet"], "the last resort is not touched");
});

test("a source plugin's folder with only some of the album serves the tracks it has", () => {
  const album = sampleDiscoveryAlbum();
  const folder = (id: string, idxs: number[]): { cand: SourceCandidate; files: Array<{ index: number; path: string; size: number }> } => ({
    cand: { title: "Daft Punk - Discovery (2001) [FLAC]", indexer: "SlskSource", size: 60_000_000, pluginRelease: { plugin: "community.slsksource", id } },
    files: idxs.map((ti, i) => ({ index: i, path: `${String(ti + 1).padStart(2, "0")} - ${album.tracks[ti].title}.flac`, size: 30_000_000 })),
  });
  const a = folder("first", [0, 1, 2]);
  const b = folder("second", [3]);
  const resolver = resolverFor(album, (q) => {
    if (q.kind === "indexer_search") return { candidates: [a.cand, b.cand] };
    if (q.kind === "release_files") {
      const f = q.candidate?.pluginRelease?.id === "first" ? a.files : b.files;
      return { candidates: [{ ...q.candidate!, files: f }] };
    }
    return { candidates: [] };
  });
  const play = (ti: number) => {
    let r = resolver.resolve({ item: trackItemFor(album, ti) });
    for (let i = 0; i < 8 && r.pending; i++) r = resolver.resolve({ item: trackItemFor(album, ti) });
    return r;
  };
  const second = play(1);
  assert.equal(second.sources.length, 1, "a track the first folder has");
  assert.equal(second.sources[0].release?.candidate?.pluginRelease?.id, "first");
  assert.equal(second.sources[0].release?.fileIndex, 1);
  const fourth = play(3);
  assert.equal(fourth.sources[0]?.release?.candidate?.pluginRelease?.id, "second", "a track only the other folder has");
  assert.equal(fourth.sources[0]?.release?.fileIndex, 0);

  // A Usenet release still has to be the whole album.
  const part = matchAlbumReleaseFiles(album, "Daft Punk - Discovery (2001) [FLAC]", a.files, "flac_preferred");
  assert.equal(part.matched, false);
  assert.equal(matchAlbumReleaseFiles(album, "Daft Punk - Discovery (2001) [FLAC]", a.files, "flac_preferred", { allowPartial: true }).matched, true);
  // A folder of other songs is not this album, however partial it may be.
  const other = [0, 1, 2].map((i) => ({ index: i, path: `0${i + 1} - Some Other Song ${i}.flac`, size: 30_000_000 }));
  assert.equal(matchAlbumReleaseFiles(album, "Daft Punk - Discovery (2001) [FLAC]", other, "flac_preferred", { allowPartial: true }).matched, false);
});

test("a partial folder serves only the tracks it names exactly", () => {
  const titles = ["I Want You", "I Want You (JUNGWON Ver.)", "I Want You (JAY Ver.)", "I Want You (JAKE Ver.)"];
  const album: CanonicalAlbum = {
    ...sampleDiscoveryAlbum(),
    id: "al-1148845481",
    artistName: "ENHYPEN",
    title: "I Want You (ENHYPEN Remix)",
    year: 2026,
    trackCount: titles.length,
    tracks: titles.map((title, i) => ({ id: `tr-${i + 1}`, deezerTrackId: i + 1, title, disc: 1, trackNumber: i + 1, durationSec: 197, explicit: false, artistName: "ENHYPEN" })),
  };
  const file = (name: string, i: number) => ({ index: i, path: name, size: 44_000_000 });
  // The folder of the remix release: every version but the plain song.
  const own = ["01-02. I Want You (JUNGWON Ver.).flac", "01-03. I Want You (JAY Ver.).flac", "01-04. I Want You (JAKE Ver.).flac"].map(file);
  const m = matchAlbumReleaseFiles(album, "(2026) I Want You (ENHYPEN Remix) [FLAC]", own, "flac_preferred", { allowPartial: true });
  assert.equal(m.matched, true);
  assert.deepEqual(Object.keys(m.tracks).sort(), ["tr-2", "tr-3", "tr-4"], "the plain song is not in it");
  assert.equal(m.tracks["tr-2"].file, "01-02. I Want You (JUNGWON Ver.).flac");
  // Another remix set with the same numbering is other recordings.
  const others = ["01-02. I Want You (Holiday Ver.).flac", "01-03. I Want You (Sped Up Ver.).flac", "01-04. I Want You (Slowed Ver.).flac"].map(file);
  assert.equal(matchAlbumReleaseFiles(album, "ENHYPEN - (2026) I Want You (Remix) [FLAC]", others, "flac_preferred", { allowPartial: true }).matched, false);
  // The single holds the plain song and only that.
  const single = matchAlbumReleaseFiles(album, "ENHYPEN - I Want You [FLAC]", [file("01 - I Want You.flac", 0)], "flac_preferred", { allowPartial: true });
  assert.equal(single.matched, true);
  assert.deepEqual(Object.keys(single.tracks), ["tr-1"]);
});


function clockedResolverFor(album: CanonicalAlbum, onResolve: (q: SourceQuery) => { candidates: SourceCandidate[]; indexers?: Array<{ status: string }> }) {
  const { env } = makeFakeHost({ onResolve });
  let now = 1_760_000_000_000;
  env.now = () => now;
  const cache = new KVCache(env);
  cache.set(`album_v2:${album.id}`, album, 600_000);
  const settings = {
    qualityPreference: "flac_preferred" as const,
    newznabCategories: "3000,3010,3040",
    videoQualityPreference: "uhd_preferred" as const,
    concertNewznabCategories: "2000,2040,2045,3020,5000",
    curatedSize: "standard" as const,
    enrichMusicBrainz: false,
  };
  const catalog = new MusicCatalog(env, cache, new DeezerClient(env, cache), new MusicBrainzClient(env, cache), settings);
  return { resolver: new AlbumResolver(env, cache, catalog, settings), advance: (ms: number) => { now += ms; } };
}

test("an incomplete search is asked again so a late source is picked up", () => {
  const album = sampleDiscoveryAlbum();
  const title = "Daft Punk - Discovery (2001) [FLAC]";
  const usenet: SourceCandidate = { title, nzbUrl: "https://althub.test/api?t=get&id=1", indexer: "altHUB", size: 300_000_000 };
  const slsk: SourceCandidate = { title, indexer: "SlskSource", size: 300_000_000, pluginRelease: { plugin: "community.slsksource", id: "x" } };
  const goodFiles = album.tracks.map((t, i) => ({ index: i, path: `${String(i + 1).padStart(2, "0")} - ${t.title}.flac`, size: 30_000_000 }));
  const badFiles = [{ index: 0, path: "01 - Unrelated Song.flac", size: 30_000_000 }];
  let searches = 0;
  const { resolver, advance } = clockedResolverFor(album, (q) => {
    if (q.kind === "indexer_search") {
      searches++;
      if (searches === 1) return { candidates: [usenet], indexers: [{ status: "answered" }, { status: "pending" }] };
      return { candidates: [usenet, slsk], indexers: [{ status: "answered" }, { status: "answered" }] };
    }
    if (q.kind === "release_files") {
      const files = q.candidate?.pluginRelease?.id === "x" ? goodFiles : badFiles;
      return { candidates: [{ ...q.candidate!, files }] };
    }
    return { candidates: [] };
  });
  let res = resolver.resolve({ item: trackItemFor(album, 0) });
  for (let i = 0; i < 8 && res.sources.length === 0; i++) {
    advance(1500);
    res = resolver.resolve({ item: trackItemFor(album, 0) });
  }
  assert.equal(res.sources[0]?.release?.candidate?.pluginRelease?.id, "x");
  assert.ok(searches >= 2 && searches <= 4, `searches=${searches}`);
});

test("a complete search answer is not searched again within 5 minutes", () => {
  const album = sampleDiscoveryAlbum();
  let searches = 0;
  const { resolver, advance } = clockedResolverFor(album, (q) => {
    if (q.kind === "indexer_search") {
      if (/discovery/i.test(q.query || "")) searches++;
      return { candidates: [], indexers: [{ status: "answered" }, { status: "answered" }] };
    }
    return { candidates: [] };
  });
  resolver.resolve({ item: trackItemFor(album, 0) });
  const afterFirst = searches;
  assert.ok(afterFirst >= 1);
  for (let i = 0; i < 12; i++) {
    advance(20_000);
    resolver.resolve({ item: trackItemFor(album, 0) });
  }
  assert.equal(searches, afterFirst, "a complete answer is reused for 5 minutes");
});

test("a refresh that comes back empty or fails keeps the earlier incomplete answer", () => {
  const album = sampleDiscoveryAlbum();
  let searches = 0;
  const seenLists: number[] = [];
  const { resolver, advance: tick } = clockedResolverFor(album, (req: any) => {
    if (req.kind === "indexer_search") {
      searches++;
      if (searches === 1) {
        return { candidates: [{ title: "Daft Punk - Discovery (2001) [FLAC]", nzbUrl: "https://x.test/1", indexer: "altHUB", size: 400_000_000 }], indexers: [{ status: "answered" }, { status: "pending" }] };
      }
      if (searches === 2) return { candidates: [], indexers: [{ status: "pending" }, { status: "pending" }] };
      throw new Error("indexer search failed");
    }
    if (req.kind === "release_files") {
      seenLists.push(searches);
      return { files: [{ path: "unrelated.flac", size: 1 }] };
    }
    return null;
  });
  const item = trackItemFor(album, 0);
  for (let i = 0; i < 6; i++) {
    resolver.resolve({ item });
    tick(3000);
  }
  assert(searches >= 3, `expected refreshes, got ${searches}`);
  // The first answer's candidate was still probed after the empty and the failed refresh.
  assert(seenLists.some((n) => n >= 2), `candidate lost after refresh: ${JSON.stringify(seenLists)}`);
});


test("dropped-at-name-ranking line: grouping, order, caps, source suffix, null case", () => {
  assert.equal(formatDroppedAtNameRanking("al-1", [], 5), null);
  const dropped = [
    { name: "A1", reason: "album title mismatch" },
    { name: "B1", indexer: "SlskSource", reason: "artist name mismatch" },
    { name: "B2", reason: "artist name mismatch" },
    { name: "B3", reason: "artist name mismatch" },
    { name: "B4 " + "x".repeat(100), reason: "artist name mismatch" },
    { name: "C1", reason: "size outside plausible album range" },
    { name: "C2", reason: "size outside plausible album range" },
    { name: "D1", reason: "uncached torrent" },
    { name: "E1", reason: "" },
  ];
  const line = formatDroppedAtNameRanking("al-1", dropped, 12)!;
  console.log(line);
  assert.match(line, /^resolve-album: al-1 dropped 9 of 12 at name ranking: artist name mismatch x4 \[/);
  assert.ok(line.indexOf("artist name mismatch x4") < line.indexOf("size outside plausible album range x2"));
  assert.match(line, /"B1" \(SlskSource\)/);
  assert.ok(!line.includes('"B4'), "only three examples per reason");
  assert.ok(!line.includes("no reason"), "only the 4 most frequent reasons");
  const longName = formatDroppedAtNameRanking("al-1", [{ name: "y".repeat(200), reason: "r" }], 1)!;
  assert.ok(longName.includes(`"${"y".repeat(70)}..."`));
  assert.ok(!longName.includes("y".repeat(71)));
  const many = Array.from({ length: 40 }, (_, i) => ({ name: "n".repeat(70) + i, indexer: "Src", reason: `reason ${i % 4} ` + "z".repeat(60) }));
  const capped = formatDroppedAtNameRanking("al-1", many, 40)!;
  assert.ok(capped.length <= 900 && capped.endsWith("..."));
});

test("ranked-candidates line: one line, up to 8 in rank order, name cut to 40, source, MB, score, null case", () => {
  assert.equal(formatRankedCandidates("al-1", "album", []), null);
  const ranked = Array.from({ length: 10 }, (_, i) => ({
    title: i === 0 ? "A".repeat(80) : `Release ${i}`,
    indexer: i === 1 ? undefined : "DrunkenSlug",
    size: (300 + i) * 1048576,
    score: 90 - i + 0.4,
  }));
  const line = formatRankedCandidates("al-1", "song", ranked)!;
  assert.match(line, /^resolve-album: al-1 song candidates ranked: 1\. "A{40}"\|DrunkenSlug\|300MB\|90; 2\. "Release 1"\|\?\|301MB\|89; /);
  assert.ok(!line.includes("A".repeat(41)), "name cut to 40");
  assert.ok(line.includes("8. ") && !line.includes("9. "), "at most 8 candidates");
  assert.ok(line.endsWith("(+2 more)"));
  assert.ok(!line.includes("\n"));
});

test("ranked-candidates line from a real ranking call carries each candidate's name, indexer, size and a non-zero score", () => {
  const f = walkingFixture();
  const line = f.h.logs.find((l) => /candidates ranked:/.test(l));
  assert.ok(line, f.h.logs.join("\n"));
  assert.ok(!/""\|\?\|0MB\|0/.test(line!), line);
  assert.match(line!, /1\. "Red Hot Chili Peppers - Californication "\|NZBgeek\|467MB\|[1-9]\d*; .*\|SlskSource\|114MB\|[1-9]\d*/, line);
});

test("names dropped at ranking are logged once per shortlist build, not per poll", () => {
  const album = sampleDiscoveryAlbum();
  const bad: SourceCandidate[] = [
    { title: "Other Band - Discovery (2001) [FLAC]", nzbUrl: "https://althub.test/1", indexer: "altHUB", size: 130_000_000 },
    { title: "Other Band - Discovery (2001) [FLAC] repost", nzbUrl: "https://althub.test/2", indexer: "altHUB", size: 130_000_000 },
    { title: "Other Band - Discovery [MP3]", nzbUrl: "https://althub.test/3", indexer: "altHUB", size: 130_000_000 },
    { title: "Daft Punk - Homework (1997) [FLAC]", nzbUrl: "https://althub.test/4", indexer: "altHUB", size: 130_000_000 },
  ];
  const resolver = resolverFor(album, (q) => (q.kind === "indexer_search" ? { candidates: bad } : { candidates: [] }));
  const logs: string[] = [];
  (resolver as unknown as { env: HostEnv }).env.log = (_l: string, line: string) => { logs.push(line); };
  resolver.resolve({ item: trackItemFor(album, 0) });
  const first = logs.filter((l) => /dropped \d+ of \d+ at name ranking/.test(l));
  assert.equal(first.length, 1, logs.join("\n"));
  console.log(first[0]);
  assert.match(first[0], /dropped 4 of 4/);
  assert.match(first[0], /artist name mismatch x3/);
  assert.match(first[0], /album title mismatch x1/);
  assert.match(first[0], /Other Band - Discovery/);
  for (let i = 0; i < 5; i++) resolver.resolve({ item: trackItemFor(album, 0) });
  const raws = logs.filter((l) => /raw=\d+/.test(l)).length;
  const drops = logs.filter((l) => /at name ranking/.test(l)).length;
  assert.ok(raws >= 1 && drops <= raws, `raw=${raws} dropped=${drops}`);
});


test("indexerQueryText keeps combining marks of non-Latin scripts and still folds Latin accents", () => {
  assert.equal(indexerQueryText("ทุกคืน"), "ทุกคืน");
  assert.equal(indexerQueryText("The Studio Project ทุกคืน"), "The Studio Project ทุกคืน");
  assert.equal(indexerQueryText("हिंदी"), "हिंदी");
  assert.equal(indexerQueryText("שָׁלוֹם"), "שָׁלוֹם");
  assert.equal(indexerQueryText("مَرْحَبًا"), "مَرْحَبًا");
  assert.equal(indexerQueryText("Beyoncé"), "Beyonce");
  assert.equal(indexerQueryText("Beyoncé"), "Beyonce");
  assert.equal(indexerQueryText("AC/DC"), "AC DC");
  assert.equal(indexerQueryText("Rock & Roll!"), "Rock Roll");
});

test("a track artist that differs from the album credit is searched after the primary query", () => {
  const base = sampleDiscoveryAlbum();
  const album: CanonicalAlbum = {
    ...base,
    id: "al-case-lang-veirs",
    artistName: "case/lang/veirs",
    title: "Accidental Tattoo",
    year: 2026,
    tracks: base.tracks.map((t) => ({ ...t, artistName: "k.d. lang" })),
  };
  const queries: string[] = [];
  const resolver = resolverFor(album, (q) => {
    // The track's own song query is started beside the album search (cold start); these tests are about the album's queries.
    if (q.kind === "indexer_search" && !/one more time/i.test(q.query || "")) queries.push(q.query || "");
    return { candidates: [] };
  });
  resolver.resolve({ item: trackItemFor(album, 0) });
  const alt = `${indexerQueryText("k.d. lang")} Accidental Tattoo`;
  assert.equal(queries[0], "case lang veirs Accidental Tattoo");
  assert.ok(queries.includes(alt), `alternate artist query sent: ${queries.join(" | ")}`);
  assert.ok(queries.indexOf(alt) >= 1);

  const cand = { title: "k.d. lang - Accidental Tattoo (2026) [FLAC]", nzbUrl: "https://x.test/1", indexer: "x" };
  const args = { artistName: album.artistName, title: album.title, year: 2026, releaseType: "album" as const, durationSec: 1200 };
  assert.equal(preScoreAlbumCandidate(cand, args, "flac_preferred").accepted, false);
  const withAlt = preScoreAlbumCandidate(cand, { ...args, altArtistName: "k.d. lang" }, "flac_preferred");
  assert.equal(withAlt.accepted, true, withAlt.reasons.join(", "));
});

test("a compilation with different track artists gets no extra artist query", () => {
  const base = sampleDiscoveryAlbum();
  const album: CanonicalAlbum = {
    ...base,
    id: "al-comp",
    artistName: "Various Artists",
    title: "Summer Hits",
    tracks: base.tracks.map((t, i) => ({ ...t, artistName: i % 2 ? "Artist B" : "Artist A" })),
  };
  const queries: string[] = [];
  const resolver = resolverFor(album, (q) => {
    if (q.kind === "indexer_search") queries.push(q.query || "");
    return { candidates: [] };
  });
  resolver.resolve({ item: trackItemFor(album, 0) });
  assert.ok(queries.length > 0);
  assert.ok(queries.every((q) => !q.includes("Artist A") && !q.includes("Artist B")), queries.join(" | "));
});

test("an album whose tracks share the album artist sends the same queries as before", () => {
  const album: CanonicalAlbum = {
    ...sampleDiscoveryAlbum(),
    id: "al-9410087",
    artistName: "AC/DC",
    title: "Highway to Hell",
    year: 1979,
    tracks: sampleDiscoveryAlbum().tracks.map((t) => ({ ...t, artistName: "AC/DC" })),
  };
  const queries: string[] = [];
  const resolver = resolverFor(album, (q) => {
    // The track's own song query is started beside the album search (cold start); these tests are about the album's queries.
    if (q.kind === "indexer_search" && !/one more time/i.test(q.query || "")) queries.push(q.query || "");
    return { candidates: [] };
  });
  resolver.resolve({ item: trackItemFor(album, 0) });
  assert.deepEqual(queries.slice(0, 2), ["AC DC Highway to Hell", "ACDC Highway to Hell"]);
});


type VersionAlbum = { artistName: string; title: string; year: number; releaseType: "album" | "single"; durationSec: number };
const versionCheck = (release: string, album: VersionAlbum) =>
  preScoreAlbumCandidate({ title: release, nzbUrl: "https://x.test/1", indexer: "x" } as never, album, "flac_preferred");
const va = (artistName: string, title: string, year = 2000, releaseType: "album" | "single" = "album"): VersionAlbum =>
  ({ artistName, title, year, releaseType, durationSec: 2400 });

test("name gate rejects releases that declare a version the request does not", () => {
  const cases: Array<[string, VersionAlbum, RegExp]> = [
    ["U2.-.Atomic.City.(Tiësto.Remix).(2024).[24Bit-48kHz].FLAC", va("U2", "Atomic City", 2023, "single"), /remix/],
    ["Buena.Vista.Social.Club-Buena.Vista.Social.Club.At.Carnegie.Hall.Live", va("Buena Vista Social Club", "Buena Vista Social Club", 1997), /live/],
    ["Delaney Davidson & Marlon Williams - Sad But True: Volume 1 (2012) MP3", va("Delaney Davidson", "Sad But True", 2020), /volume/],
    ["Pink Floyd-1974-Dark Side Of The Moon (Alan Parson's 4.1 Mix) (2496 FLAC)", va("Pink Floyd", "The Dark Side of the Moon", 1973), /alternate mix/],
  ];
  for (const [rel, album, re] of cases) {
    const r = versionCheck(rel, album);
    assert.equal(r.accepted, false, rel);
    assert.match(r.reasons.join(","), re, rel);
  }
});

test("name gate keeps the requested version and ordinary edition words", () => {
  const cases: Array<[string, VersionAlbum]> = [
    ["U2-Atomic_City-SINGLE-WEB-FLAC-2023-GRP", va("U2", "Atomic City", 2023, "single")],
    ["Buena Vista Social Club - Buena Vista Social Club (1997) [FLAC]", va("Buena Vista Social Club", "Buena Vista Social Club", 1997)],
    ["Pink Floyd - The Dark Side Of The Moon (1973) [2011 Remaster] [FLAC 24-96]", va("Pink Floyd", "The Dark Side of the Moon", 1973)],
    ["Nirvana - MTV Unplugged in New York (1994) FLAC", va("Nirvana", "MTV Unplugged in New York", 1994)],
    ["Hole - Live Through This (1994) [FLAC]", va("Hole", "Live Through This", 1994)],
    ["Live - Throwing Copper (1994) FLAC", va("Live", "Throwing Copper", 1994)],
    ["Daft Punk - Alive 2007 (2007) [FLAC]", va("Daft Punk", "Alive 2007", 2007)],
    ["Linkin Park - Reanimation (2002) FLAC", va("Linkin Park", "Reanimation", 2002)],
    ["Daft Punk - Random Access Memories (Drumless Edition) FLAC", va("Daft Punk", "Random Access Memories (Drumless Edition)", 2013)],
    ["Nirvana - Nevermind (30th Anniversary Super Deluxe) (2021) [FLAC]", va("Nirvana", "Nevermind (Remastered)", 1991)],
    ["Linkin Park - Hybrid Theory (Live Around The World) FLAC", va("Linkin Park", "Hybrid Theory (Live Around the World)", 2000)],
    ["Artist - Album Remixes (2021) FLAC", va("Artist", "Album (Remixes)", 2021)],
    ["Artist - Volume 2 (2005) FLAC", va("Artist", "Volume 2", 2005)],
  ];
  for (const [rel, album] of cases) {
    const r = versionCheck(rel, album);
    assert.equal(r.accepted, true, `${rel}: ${r.reasons.join(",")}`);
  }
  const v1 = versionCheck("Artist - Volume 1 (2004) FLAC", va("Artist", "Volume 2", 2005));
  assert.equal(v1.accepted, false);
  assert.match(v1.reasons.join(","), /volume/);
});

test("name gate: notes about extras, bare live tags and radio edits are not a different version", () => {
  const keep: Array<[string, string, string]> = [
    ["Artist - Album (Deluxe Edition incl. Live Bonus Disc) FLAC", "Album", "Artist"],
    ["Artist.-.Album.Deluxe.Edition.Incl.Live.Bonus.Disc.FLAC", "Album", "Artist"],
    ["Radiohead - Kid A Mnesia (Live Bonus)", "Kid A Mnesia", "Radiohead"],
    ["Artist - Album (Remastered + Demos) FLAC", "Album", "Artist"],
    ["Artist - Album (Deluxe Edition with Demos)", "Album", "Artist"],
    ["Artist - Album (Deluxe) [Bonus Tracks: Acoustic Version]", "Album", "Artist"],
    ["Artist - Song (Radio Edit) (2010) Single", "Song", "Artist"],
    ["Artist - Album (Remixed & Remastered)", "Album", "Artist"],
    ["DJ Shadow - Endtroducing (Mixed By DJ Shadow)", "Endtroducing", "DJ Shadow"],
    ["Various - Now That's What I Call Music! Vol 5", "Now That's What I Call Music! 5", "Various Artists"],
    ["Peter Frampton - Frampton Comes Alive! (Live 1976)", "Frampton Comes Alive!", "Peter Frampton"],
    ["Johnny Cash - At Folsom Prison (Live) [FLAC]", "At Folsom Prison", "Johnny Cash"],
    ["The Band - The Last Waltz [Live]", "The Last Waltz", "The Band"],
    ["Artist - Album v4.1", "Album", "Artist"],
  ];
  for (const [rel, album, artist] of keep) {
    assert.equal(isWrongVersionRelease(rel, album, artist).rejected, false, rel);
  }
  const drop: Array<[string, string, string, RegExp]> = [
    ["Jay-Z - The Black Album (Acapella)", "The Black Album", "Jay-Z", /alternate mix/],
    ["Buena.Vista.Social.Club-Buena.Vista.Social.Club.At.Carnegie.Hall.Live", "Buena Vista Social Club", "Buena Vista Social Club", /live/],
    ["Fleetwood Mac-Fleetwood Mac Live 1975-24BIT-96KHZ-WEB-FLAC-2", "Fleetwood Mac (Deluxe Edition)", "Fleetwood Mac", /live/],
    ["U2.-.Atomic.City.(Tiësto.Remix).(2024).[24Bit-48kHz].FLAC", "Atomic City", "U2", /remix/],
    ["bjork - homogenic (surrounded) [5.1 dts rip] (1997) FLAC", "Homogenic", "Björk", /alternate mix/],
    ["Various - Now That's What I Call Music! Vol 6", "Now That's What I Call Music! 5", "Various Artists", /volume/],
    ["Artist - Album (Live at Wembley 1986)", "Album", "Artist", /live/],
  ];
  for (const [rel, album, artist, why] of drop) {
    const v = isWrongVersionRelease(rel, album, artist);
    assert.equal(v.rejected, true, rel);
    assert.match(v.reason || "", why, rel);
  }
});

test("an incomplete answer is asked again about a second later, and only once per window", () => {
  const album = sampleDiscoveryAlbum();
  const cand: SourceCandidate = { title: "Daft Punk - Discovery (2001) [FLAC]", nzbUrl: "https://althub.test/api?t=get&id=1", indexer: "altHUB", size: 300_000_000 };
  let elapsed = 0;
  const searchedAt: number[] = [];
  const { resolver, advance } = clockedResolverFor(album, (req: any) => {
    if (req.kind === "indexer_search") {
      // The album's own query (the song query started beside it is another one).
      if (/discovery/i.test(req.query || "")) searchedAt.push(elapsed);
      return { candidates: [cand], indexers: [{ status: "answered" }, { status: "pending" }] } as any;
    }
    if (req.kind === "release_files") return { files: [{ path: "unrelated.flac", size: 1 }] } as any;
    return null as any;
  });
  const item = trackItemFor(album, 0);
  // Polls every 500 ms for 7 seconds, as a waiting client does.
  for (let i = 0; i <= 14; i++) {
    resolver.resolve({ item });
    advance(500);
    elapsed += 500;
  }
  assert.equal(searchedAt[0], 0);
  assert.ok(searchedAt.length >= 2, `no second search: ${JSON.stringify(searchedAt)}`);
  assert.ok(searchedAt[1] <= 1500, `second search too late: ${JSON.stringify(searchedAt)}`);
  for (let i = 1; i < searchedAt.length; i++) {
    assert.ok(searchedAt[i] - searchedAt[i - 1] >= 800, `searches too close: ${JSON.stringify(searchedAt)}`);
  }
});

// ---------------------------------------------------------------------------------------------
// Track-first acceptance: which of the album's tracks does a release verifiably hold?
// ---------------------------------------------------------------------------------------------

function albumOf(
  id: string,
  artistName: string,
  title: string,
  year: number,
  titles: string[],
  extra: Partial<CanonicalAlbum> = {},
  durationSec = 240
): CanonicalAlbum {
  const n = Number(id.replace(/\D/g, "")) || 1;
  return {
    ...sampleDiscoveryAlbum(),
    id,
    deezerAlbumId: n,
    artistName,
    title,
    year,
    releaseDate: `${year}-01-01`,
    durationSec: titles.length * durationSec,
    trackCount: titles.length,
    discCount: 1,
    tracks: titles.map((t, i) => ({
      id: `tr-${n}${String(i + 1).padStart(2, "0")}`,
      deezerTrackId: n * 1000 + i,
      title: t,
      disc: 1,
      trackNumber: i + 1,
      durationSec,
      explicit: false,
      artistName,
    })),
    ...extra,
  };
}

const trackTitles = (prefix: string, n: number, from = 1) => Array.from({ length: n }, (_, i) => `${prefix} ${from + i}`);
const pad2 = (n: number) => String(n).padStart(2, "0");

function harness(
  album: CanonicalAlbum,
  onResolve: (q: SourceQuery) => { candidates?: SourceCandidate[] },
  extra: { mbBody?: string } = {}
) {
  const { env, calls } = makeFakeHost({ onResolve: onResolve as never });
  const logs: string[] = [];
  env.log = (...args: unknown[]) => { logs.push(String(args[1])); };
  if (extra.mbBody) {
    env.http.fetch = (req) => req.url.includes("musicbrainz.org/ws/2/recording")
      ? { status: 200, body: extra.mbBody! }
      : { status: 404, body: "" };
  }
  const cache = new KVCache(env);
  cache.set(`album_v2:${album.id}`, album, 600_000);
  const settings = {
    qualityPreference: "flac_preferred" as const,
    newznabCategories: "3000,3010,3040",
    videoQualityPreference: "uhd_preferred" as const,
    concertNewznabCategories: "2000,2040,2045,3020,5000",
    curatedSize: "standard" as const,
    enrichMusicBrainz: true,
  };
  const catalog = new MusicCatalog(env, cache, new DeezerClient(env, cache), new MusicBrainzClient(env, cache), settings);
  const resolver = new AlbumResolver(env, cache, catalog, settings);
  const play = (item: KindItem, exclude?: string[]) => {
    const req = (): KindResolveRequest => ({ item, ...(exclude ? { client: { exclude } } : {}) });
    let r = resolver.resolve(req());
    for (let i = 0; i < 14 && r.pending; i++) r = resolver.resolve(req());
    return r;
  };
  return { resolver, env, calls, logs, cache, play };
}

const usenetOk = (cand: SourceCandidate) => ({ candidates: [{ ...cand, usenetCheck: { available: true, checked: 8, missing: 0 } }] });
const filesOf = (names: string[], size = 30_000_000) => names.map((path, index) => ({ index, path, size }));

test("Kick 25 (Deluxe Edition): the 12-track standard release serves the tracks it holds, not the bonus tracks", () => {
  const titles = [...trackTitles("Standard Song", 12), ...trackTitles("Bonus Song", 13)];
  const album = albumOf("al-9025", "INXS", "Kick 25 (Deluxe Edition)", 2012, titles);
  const cand: SourceCandidate = { title: "INXS - Kick 25 (2012) FLAC", indexer: "NZBgeek", nzbUrl: "https://nzb.test/kick25", size: 360_000_000 };
  const h = harness(album, (q) => {
    if (q.kind === "indexer_search") return { candidates: [cand] };
    if (q.kind === "release_files") return { candidates: [{ ...cand, files: filesOf(titles.slice(0, 12).map((t, i) => `INXS - Kick 25/${pad2(i + 1)} - ${t}.flac`)) }] };
    if (q.kind === "usenet_check") return usenetOk(cand);
    return { candidates: [] };
  });
  const held = h.play(trackItemFor(album, 4));
  assert.equal(held.sources.length, 1, "a track the release holds");
  assert.equal(held.sources[0].release?.fileIndex, 4);
  assert.match(held.sources[0].label || "", /partial/);
  const bonus = h.play(trackItemFor(album, 20));
  assert.equal(bonus.sources.length, 0, "a bonus track the release does not hold");
  assert.ok(h.logs.some((l) => /resolve-album: partial al-9025 \[usenet\] "INXS - Kick 25 \(2012\) FLAC" serves=12\/25 tracks requested=yes/.test(l)), h.logs.join("\n"));
  // Asking again for the bonus track does not search again and again; another bonus track gets its
  // own song query, the album's query is not repeated.
  const searches = h.calls.filter((q) => q.kind === "indexer_search").length;
  h.play(trackItemFor(album, 20));
  assert.equal(h.calls.filter((q) => q.kind === "indexer_search").length, searches);
  h.play(trackItemFor(album, 21));
  assert.equal(h.calls.filter((q) => q.kind === "indexer_search" && /kick 25$/i.test(q.query || "")).length, 1, "the album's query once");
});

test("B'Day (14 tracks): a 19-track deluxe release serves every standard track", () => {
  const titles = trackTitles("Standard Song", 14);
  const album = albumOf("al-9014", "Beyoncé", "B'Day", 2006, titles);
  const deluxe = [...titles, ...trackTitles("Deluxe Extra", 5)];
  const cand: SourceCandidate = { title: "Beyonce - B'Day (Deluxe Edition) (2007) FLAC", indexer: "NZBgeek", nzbUrl: "https://nzb.test/bday", size: 570_000_000 };
  const h = harness(album, (q) => {
    if (q.kind === "indexer_search") return { candidates: [cand] };
    if (q.kind === "release_files") return { candidates: [{ ...cand, files: filesOf(deluxe.map((t, i) => `${pad2(i + 1)}. ${t}.flac`)) }] };
    if (q.kind === "usenet_check") return usenetOk(cand);
    return { candidates: [] };
  });
  for (const ti of [0, 6, 13]) {
    const r = h.play(trackItemFor(album, ti));
    assert.equal(r.sources.length, 1, `track ${ti + 1}`);
    assert.equal(r.sources[0].release?.fileIndex, ti);
  }
  // The same release is also a 31-file one: more files than the album has tracks never rejects it.
  const wide = [...deluxe, ...trackTitles("Remix Extra", 12)];
  assert.equal(matchTracksInRelease(album, cand.title!, filesOf(wide.map((t, i) => `${pad2(i + 1)} ${t}.flac`)), "flac_preferred").tracks[album.tracks[3].id]?.fileIndex, 3);
});

test("The Studio Album Collection (68 tracks): a release of one constituent album serves that album's tracks", () => {
  const titles = [
    ...trackTitles("Chic Song", 20),
    ...["Take It Off", "Burn", "Baby Doll", "Stage Fright", "Your Love", "Loving Feeling", "Mind Games", "Rapture", "Hard Times", "Closer"],
    ...trackTitles("Later Song", 38, 31),
  ];
  const album = albumOf("al-9068", "Chic", "The Studio Album Collection 1977-1992", 2018, titles, {}, 240);
  const cand: SourceCandidate = { title: "Chic - Take It Off (1981) FLAC", indexer: "NZBgeek", nzbUrl: "https://nzb.test/takeitoff", size: 300_000_000 };
  const own = titles.slice(20, 30);
  const h = harness(album, (q) => {
    if (q.kind === "indexer_search") return { candidates: [cand] };
    if (q.kind === "release_files") return { candidates: [{ ...cand, files: filesOf(own.map((t, i) => `Chic - Take It Off/${pad2(i + 1)} ${t}.flac`)) }] };
    if (q.kind === "usenet_check") return usenetOk(cand);
    return { candidates: [] };
  });
  const r = h.play(trackItemFor(album, 22));
  assert.equal(r.sources.length, 1);
  assert.equal(r.sources[0].release?.fileIndex, 2);
  assert.ok(h.calls.some((q) => q.kind === "indexer_search" && /chic baby doll/i.test(q.query || "")), "the song itself is searched for a box set");
  // A track of another album of the box set is not in it.
  assert.equal(h.play(trackItemFor(album, 5)).sources.length, 0);
  // One file shared on its own, named "Artist - Album Year - Number - Title".
  const lone = matchTracksInRelease(album, "Chic - Take It Off 1981 - 10 - Baby Doll", filesOf(["Chic - Take It Off 1981 - 10 - Baby Doll.flac"]), "flac_preferred");
  assert.deepEqual(Object.keys(lone.tracks), [album.tracks[22].id]);
  // The name check does not drop one album of a box set for lacking the box set's title.
  assert.equal(preScoreAlbumCandidate(cand, { ...album, trackCount: 68 }, "flac_preferred").accepted, true);
});

test("Atlas (From the Hunger Games soundtrack): a one-file Soulseek folder and a 6-file scene release serve the single", () => {
  const album = albumOf("al-9001", "Coldplay", "Atlas (From “The Hunger Games: Catching Fire” Soundtrack)", 2013, ["Atlas (From “The Hunger Games: Catching Fire” Soundtrack)"], { releaseType: "single" }, 270);
  const plugin: SourceCandidate = { title: "Coldplay - Atlas (2013) [FLAC]", indexer: "SlskSource", size: 30_000_000, pluginRelease: { plugin: "community.slsksource", id: "folder1" } };
  const scene: SourceCandidate = { title: "Coldplay-Atlas-WEB-2013-BPM", indexer: "NZBgeek", nzbUrl: "https://nzb.test/atlas", size: 54_000_000 };
  const h = harness(album, (q) => {
    if (q.kind === "indexer_search") return { candidates: [plugin, scene] };
    if (q.kind === "release_files") {
      if (q.candidate?.pluginRelease) return { candidates: [{ ...plugin, files: [{ index: 0, path: "01 Atlas.flac", size: 30_000_000 }] }] };
      return { candidates: [{ ...scene, files: filesOf([
        "01-coldplay-atlas.mp3",
        "02-coldplay-atlas_(instrumental).mp3",
        "03-coldplay-atlas_(acapella).mp3",
        "04-coldplay-atlas_(live).mp3",
        "05-coldplay-atlas_(radio_edit).mp3",
        "00-coldplay-atlas-web-2013-bpm.nfo.mp3",
      ], 9_000_000) }] };
    }
    if (q.kind === "usenet_check") return usenetOk(scene);
    return { candidates: [] };
  });
  const r = h.play(trackItemFor(album, 0));
  const byKind = new Map(r.sources.map((s) => [s.release?.candidate?.pluginRelease ? "plugin" : "usenet", s]));
  assert.equal(r.sources.length, 2, h.logs.join("\n"));
  assert.equal(byKind.get("plugin")?.release?.fileIndex, 0);
  assert.equal(byKind.get("usenet")?.release?.fileHint, "01-coldplay-atlas.mp3", "not the instrumental, live or radio edit");
  // Unnumbered, artist-less file names serve it too.
  const bare = matchTracksInRelease(album, "Coldplay - Atlas [FLAC]", filesOf(["Atlas.flac"]), "flac_preferred");
  assert.equal(bare.matched, true);
});

test("First in Line on a 29-track various-artists soundtrack: the single-track fallback serves it", () => {
  const album = albumOf("al-9100", "Some Band", "Some Album", 2010, trackTitles("Album Song", 10));
  const own = album.tracks[3];
  const item = trackItemFor(album, 3);
  item.hints = { ...(item.hints || {}), isrc: "USABC1200004", trackArtistName: "Some Band" };
  own.title = "First in Line";
  item.title = "First in Line";
  const folder: SourceCandidate = { title: "VA - Original Motion Picture Soundtrack (2012) [FLAC]", indexer: "SlskSource", size: 870_000_000, pluginRelease: { plugin: "community.slsksource", id: "ost" } };
  const soundtrack = [...trackTitles("OST Cue", 13), "First in Line", ...trackTitles("OST Cue", 15, 14)];
  const h = harness(album, (q) => {
    // Only the query for the song itself finds the folder.
    if (q.kind === "indexer_search") return { candidates: /first in line/i.test(q.query || "") ? [folder] : [] };
    if (q.kind === "release_files") return { candidates: [{ ...folder, files: filesOf(soundtrack.map((t, i) => `VA - OST/${pad2(i + 1)} - ${t}.flac`)) }] };
    return { candidates: [] };
  }, { mbBody: JSON.stringify({ recordings: [{ "artist-credit": [{ name: "Some Band" }], releases: [
    { title: "Original Motion Picture Soundtrack", status: "Official", "track-count": 29, "artist-credit": [{ name: "Various Artists" }], "release-group": { "primary-type": "Album", "secondary-types": ["Soundtrack"] } },
  ] }] }) });
  const r = h.play(item);
  assert.equal(r.sources.length, 1, h.logs.join("\n"));
  assert.equal(r.sources[0].release?.fileIndex, 13);
  assert.ok(h.calls.some((q) => q.kind === "indexer_search" && /some band first in line/i.test(q.query || "")), "the song itself is among the queries");
});

test("version safety: a live, early or remix file is not the studio song; a remaster is", () => {
  const album = albumOf("al-9200", "Pink Floyd", "Wish You Were Here", 1975, ["Money", "World Turning (Early Version)", "Time", "Us and Them (feat. Someone)"]);
  const serve = (name: string, files = [name], count = 4) =>
    matchTracksInRelease(album, "Pink Floyd - Wish You Were Here FLAC", filesOf(files).concat([]).slice(0, count), "flac_preferred").tracks;
  assert.deepEqual(Object.keys(serve("05 Money (Live).flac")), [], "Money (Live) is not Money");
  assert.deepEqual(Object.keys(serve("Money - Live.flac")), []);
  assert.deepEqual(Object.keys(serve("Money (Demo).flac")), []);
  assert.deepEqual(Object.keys(serve("Money (Radio Edit).flac")), []);
  assert.deepEqual(Object.keys(serve("Pink Floyd - Money (Mono).flac")), []);
  assert.deepEqual(Object.keys(serve("World Turning.flac")), [], "World Turning is not World Turning (Early Version)");
  assert.deepEqual(Object.keys(serve("World Turning (Early Version).flac")), [album.tracks[1].id]);
  for (const ok of ["Money (2011 Remaster).flac", "Money - Remastered 2011.flac", "Money (Album Version).flac", "Money.flac", "Pink Floyd - Money.flac", "money-(remastered).flac"]) {
    assert.deepEqual(Object.keys(serve(ok)), [album.tracks[0].id], ok);
  }
  assert.deepEqual(Object.keys(serve("Us and Them.flac")), [album.tracks[3].id], "a credit on one side only");
  assert.deepEqual(Object.keys(serve("Us and Them (with Someone Else).flac")), [album.tracks[3].id]);
  // Same edition (4 files for 4 tracks): a track number that disagrees is another song.
  const same = matchTracksInRelease(album, "Pink Floyd - Wish You Were Here FLAC", filesOf(["03 Money.flac", "03 Time.flac", "04 Filler.flac", "01 Filler Two.flac"]), "flac_preferred");
  assert.deepEqual(Object.keys(same.tracks), [album.tracks[2].id], "Time is track 3 and agrees; Money is track 1, not 3");
  // A different edition ignores numbers.
  const other = matchTracksInRelease(album, "Pink Floyd - Wish You Were Here FLAC", filesOf(["07 Money.flac", "08 Filler.flac"]), "flac_preferred");
  assert.deepEqual(Object.keys(other.tracks), [album.tracks[0].id]);
  // A file of the wrong size for the track's length is not it (a 3 s sample, a 20 minute mix).
  assert.deepEqual(Object.keys(matchTracksInRelease(album, "x FLAC", [{ index: 0, path: "Money.flac", size: 900_000_000 }], "flac_preferred").tracks), []);
  // Two files for one track: the lowest disc, then the first.
  const two = matchTracksInRelease(album, "x FLAC", filesOf(["CD2/01 Money.flac", "CD1/05 Money.flac", "Money.flac"]), "flac_preferred");
  assert.equal(two.tracks[album.tracks[0].id].file, "CD1/05 Money.flac");
  assert.equal(Object.keys(two.tracks).length, 1, "one file never serves two tracks");
});

test("sources: every verified release for a track is returned, whole albums first, each verified by duration on open", () => {
  assert.equal(durationToleranceFor(240), 7);
  assert.equal(durationToleranceFor(400), 12);
  assert.equal(durationToleranceFor(1000), 30);
  const titles = trackTitles("Disc Song", 5);
  const album = albumOf("al-9300", "Test Band", "Test Album", 2001, titles, {}, 400);
  const mk = (id: string, partial: boolean, kind: "usenet" | "plugin", score: number): VerifiedAlbumRelease => ({
    releaseId: kind === "usenet" ? `nzb:https://nzb.test/${id}` : `plg:community.slsksource:${id}`,
    sourceKind: kind,
    qualityTier: "flac",
    codec: "FLAC",
    mime: "audio/flac",
    label: `FLAC ${id}`,
    score,
    candidate: kind === "usenet" ? { title: id, nzbUrl: `https://nzb.test/${id}` } : { title: id, pluginRelease: { plugin: "community.slsksource", id } },
    ...(partial ? { partial: true } : {}),
    tracks: { [album.tracks[0].id]: { fileIndex: 0, file: "01.flac", fileHint: "01.flac", size: 40_000_000, mime: "audio/flac", confidence: 0.95 } },
  });
  const h = harness(album, () => ({ candidates: [] }));
  Object.assign((h.resolver as unknown as { settings: Record<string, unknown> }).settings, { secondCopyFromOtherSource: false }); // these tests pin the full list of copies (F6 caps an answer at two)
  h.cache.set(albumCacheKey(album.id), {
    albumId: album.id, resolvedAt: 0, expiresAt: Date.now() + 3_600_000, exhausted: true,
    releases: [mk("partial-a", true, "usenet", 190), mk("whole-d", false, "usenet", 160), mk("whole-b", false, "plugin", 120), mk("partial-c", true, "plugin", 150)],
  }, 3_600_000);
  const r = h.play(trackItemFor(album, 0));
  assert.deepEqual(r.sources.map((s) => s.label?.replace(" · partial", "")), ["FLAC whole-d", "FLAC whole-b", "FLAC partial-a", "FLAC partial-c"], "whole albums first, then partial, each by rank");
  for (const s of r.sources) {
    assert.equal(s.durationSec, 400);
    assert.equal(s.durationToleranceSec, 12);
  }
  // No tolerance for a track whose length is unknown or under 30 s.
  const unknown = trackItemFor(album, 0);
  unknown.hints = { ...(unknown.hints || {}), durationSec: 0 };
  unknown.fields = { ...(unknown.fields || {}), duration: 0 };
  assert.equal(h.play(unknown).sources[0].durationToleranceSec, undefined);
  const brief = trackItemFor(album, 0);
  brief.hints = { ...(brief.hints || {}), durationSec: 25 };
  assert.equal(h.play(brief).sources[0].durationToleranceSec, undefined);
  // Not for a single-file image of the whole album.
  const imageRel = mk("image", false, "usenet", 100);
  imageRel.candidate.title = "Test Band - Test Album (image + cue) FLAC";
  h.cache.set(albumCacheKey(album.id), { albumId: album.id, resolvedAt: 0, expiresAt: Date.now() + 3_600_000, exhausted: true, releases: [imageRel] }, 3_600_000);
  assert.equal(h.play(trackItemFor(album, 0)).sources[0].durationToleranceSec, undefined);
  // The cap.
  const many = Array.from({ length: 8 }, (_, i) => mk(`rel-${i}`, false, "usenet", 100 - i));
  h.cache.set(albumCacheKey(album.id), { albumId: album.id, resolvedAt: 0, expiresAt: Date.now() + 3_600_000, exhausted: true, releases: many }, 3_600_000);
  assert.equal(h.play(trackItemFor(album, 0)).sources.length, 5);
});

test("client.exclude in the host's id form removes that source from the answer", () => {
  const album = albumOf("al-9400", "Test Band", "Test Album", 2001, trackTitles("Disc Song", 5));
  const usenet: VerifiedAlbumRelease = {
    releaseId: "nzb:https://nzb.test/one", sourceKind: "usenet", qualityTier: "flac", codec: "FLAC", mime: "audio/flac", label: "usenet", score: 150,
    candidate: { title: "one", nzbUrl: "https://nzb.test/one" },
    tracks: { [album.tracks[0].id]: { fileIndex: 0, file: "01.flac", fileHint: "01.flac", size: 1, mime: "audio/flac", confidence: 1 } },
  };
  const plugin: VerifiedAlbumRelease = {
    ...usenet, releaseId: "plg:community.slsksource:abc", sourceKind: "plugin", label: "plugin", score: 140,
    candidate: { title: "two", pluginRelease: { plugin: "community.slsksource", id: "abc" } },
  };
  const torrent: VerifiedAlbumRelease = {
    ...usenet, releaseId: "ih:aabbccddeeff00112233445566778899aabbccdd", sourceKind: "debrid", label: "torrent", score: 130,
    candidate: { title: "three", infoHash: "AABBCCDDEEFF00112233445566778899AABBCCDD", cached: true },
  };
  const h = harness(album, () => ({ candidates: [] }));
  Object.assign((h.resolver as unknown as { settings: Record<string, unknown> }).settings, { secondCopyFromOtherSource: false }); // these tests pin the full list of copies (F6 caps an answer at two)
  h.cache.set(albumCacheKey(album.id), { albumId: album.id, resolvedAt: 0, expiresAt: Date.now() + 3_600_000, exhausted: true, releases: [usenet, plugin, torrent] }, 3_600_000);
  const item = trackItemFor(album, 0);
  const labels = (exclude?: string[]) => h.play(item, exclude).sources.map((s) => s.label);
  assert.deepEqual(labels(), ["usenet", "plugin", "torrent"]);
  assert.deepEqual(labels(["kind:https://nzb.test/one:file:9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08"]), ["plugin", "torrent"]);
  assert.deepEqual(labels(["kind:plugin:community.slsksource:lazy:abc"]), ["usenet", "torrent"]);
  assert.deepEqual(labels(["kind:plugin:community.slsksource:lazy:abc:file:1234"]), ["usenet", "torrent"]);
  assert.deepEqual(labels(["kind:aabbccddeeff00112233445566778899aabbccdd"]), ["usenet", "plugin"]);
  // The plugin's own refs still work, and an unrelated host id removes nothing.
  assert.deepEqual(labels(["plg:community.slsksource:abc"]), ["usenet", "torrent"]);
  assert.deepEqual(labels(["kind:https://nzb.test/other"]), ["usenet", "plugin", "torrent"]);
  assert.equal(isReleaseExcluded(new Set(["kind:https://nzb.test/one-more"]), usenet.releaseId, usenet.candidate), false, "a longer url is another release");
});

test("a source plugin's folder without the artist in its name reaches the file stage when the album title is in it", () => {
  const titles = trackTitles("Hunt Theme", 6);
  const album = albumOf("al-9500", "Capcom Sound Team", "Monster Hunter Tri Original Soundtrack", 2009, titles);
  const folder: SourceCandidate = { title: "Monster Hunter Tri Original Soundtrack - FLAC (16bit-44.1kHz)", indexer: "SlskSource", size: 180_000_000, pluginRelease: { plugin: "community.slsksource", id: "mh" } };
  const asNzb: SourceCandidate = { ...folder, pluginRelease: undefined, nzbUrl: "https://nzb.test/mh" };
  assert.equal(preScoreAlbumCandidate(asNzb, album, "flac_preferred").reasons[0], "artist name mismatch", "Usenet keeps the rule");
  const pre = preScoreAlbumCandidate(folder, album, "flac_preferred");
  assert.equal(pre.accepted, true);
  const withArtist = preScoreAlbumCandidate({ ...folder, title: `Capcom Sound Team - ${folder.title}` }, album, "flac_preferred");
  assert.ok(withArtist.score > pre.score, "a name that carries the artist scores higher");
  // A short title is not enough to take an artist-less name.
  const short = { ...album, title: "Discovery" };
  assert.equal(preScoreAlbumCandidate({ ...folder, title: "Discovery [FLAC]" }, short, "flac_preferred").accepted, false);
  // Letters of other scripts count: a Japanese soundtrack named by its own title.
  const jp = { ...album, artistName: "Capcom", title: "モンスターハンター3 (tri-) オリジナル・サウンドトラック" };
  assert.equal(preScoreAlbumCandidate({ ...folder, title: "モンスターハンター3 (tri-) オリジナル・サウンドトラック - FLAC (16bit-44.1kHz)" }, jp, "flac_preferred").accepted, true);

  const h = harness(album, (q) => {
    if (q.kind === "indexer_search") return { candidates: [folder] };
    if (q.kind === "release_files") return { candidates: [{ ...folder, files: filesOf(titles.map((t, i) => `${pad2(i + 1)} ${t}.flac`)) }] };
    return { candidates: [] };
  });
  const r = h.play(trackItemFor(album, 2));
  assert.equal(r.sources.length, 1);
  assert.equal(r.sources[0].release?.fileIndex, 2);
});

test("a later play of another track re-uses the listed releases and goes on only with the rest of the shortlist", () => {
  const titles = trackTitles("Shared Song", 6);
  const album = albumOf("al-9600", "Test Band", "Test Album", 2001, titles);
  const mk = (i: number, flac: boolean): SourceCandidate => ({
    title: flac ? `Test Band - Test Album (2001) FLAC repost ${i}` : `Test Band - Test Album (2001) MP3 320 repost ${i}`,
    indexer: "NZBgeek", nzbUrl: `https://nzb.test/r${i}`, size: flac ? 150_000_000 : 60_000_000,
  });
  const cands = [mk(1, true), mk(2, true), mk(3, true), mk(4, false)];
  const listed: string[] = [];
  const h = harness(album, (q) => {
    if (q.kind === "indexer_search") return { candidates: cands };
    if (q.kind === "release_files") {
      listed.push(q.candidate!.nzbUrl!);
      // The first three hold tracks 1-3; the last one is the only one with track 6.
      const names = q.candidate!.nzbUrl === "https://nzb.test/r4" ? [5] : [0, 1, 2];
      return { candidates: [{ ...q.candidate!, files: filesOf(names.map((ti) => `${pad2(ti + 1)} ${titles[ti]}.${q.candidate!.nzbUrl === "https://nzb.test/r4" ? "mp3" : "flac"}`), q.candidate!.nzbUrl === "https://nzb.test/r4" ? 9_000_000 : 30_000_000) }] };
    }
    if (q.kind === "usenet_check") return usenetOk(q.candidate!);
    return { candidates: [] };
  });
  assert.equal(h.play(trackItemFor(album, 0)).sources.length, 3);
  assert.equal(listed.length, 3, "the last candidate was not needed yet");
  const sixth = h.play(trackItemFor(album, 5));
  assert.equal(sixth.sources.length, 1, h.logs.join("\n"));
  assert.equal(sixth.sources[0].release?.candidate?.nzbUrl, "https://nzb.test/r4");
  assert.deepEqual(listed, ["https://nzb.test/r1", "https://nzb.test/r2", "https://nzb.test/r3", "https://nzb.test/r4"], "nothing listed twice");
  // The earlier releases still answer for their tracks.
  assert.equal(h.play(trackItemFor(album, 1)).sources.length, 3);
  // A track nothing holds ends: the shortlist is used up, no further listing; its song query is sent once.
  assert.equal(h.play(trackItemFor(album, 4)).sources.length, 0);
  const searches = h.calls.length;
  assert.equal(h.play(trackItemFor(album, 4)).sources.length, 0);
  assert.equal(h.calls.length, searches, "no loop");
});

test("an edition of the library album is tried by the single-track fallback, after the other releases", () => {
  const releases = [
    { title: "Kick", year: 1987, primaryType: "Album", secondaryTypes: [], trackCount: 12, artistName: "INXS" },
    { title: "Kick (Deluxe Edition)", year: 2012, primaryType: "Album", secondaryTypes: [], trackCount: 25, artistName: "INXS" },
    { title: "Need You Tonight", year: 1987, primaryType: "Single", secondaryTypes: [], trackCount: 2, artistName: "INXS" },
    { title: "Kick 25", year: 2012, primaryType: "Album", secondaryTypes: [], trackCount: 25, artistName: "INXS" },
  ];
  const picked = pickRecordingReleases(releases, "Kick 25");
  assert.deepEqual(picked.map((p) => p.title), ["Need You Tonight", "Kick"], "the single first; one edition last; the library's own title is not repeated");
});

test("a requested box set is not rejected for being a box set; dotted SACD.5.1 names are a surround mix", () => {
  assert.equal(isRejectedReleaseForRequest("Chic - The Studio Album Collection 1977-1992 (2014) [FLAC]", "The Studio Album Collection 1977-1992", "album").rejected, false);
  assert.equal(isRejectedReleaseForRequest("Chic - Discography 1977-1992 FLAC", "Risqué", "album").rejected, true);
  assert.equal(isWrongVersionRelease("Pink.Floyd.-.The.Dark.Side.Of.The.Moon.(1973.Prog.Rock).[Flac.24-88.SACD.5.1]", "The Dark Side of the Moon", "Pink Floyd").rejected, true);
  assert.equal(isWrongVersionRelease("Pink Floyd - The Dark Side Of The Moon [FLAC 24-44.1]", "The Dark Side of the Moon", "Pink Floyd").rejected, false);
  assert.equal(isWrongVersionRelease("Artist - Album v4.1", "Album", "Artist").rejected, false);
});

// ---------------------------------------------------------------------------------------------
// Review 3 fixes
// ---------------------------------------------------------------------------------------------

function review3Settings() {
  return {
    qualityPreference: "flac_preferred" as const,
    newznabCategories: "3000,3010,3040",
    videoQualityPreference: "uhd_preferred" as const,
    concertNewznabCategories: "2000,2040,2045,3020,5000",
    curatedSize: "standard" as const,
    enrichMusicBrainz: true,
  };
}

test("defect 7: a MusicBrainz failure is not remembered as 'no such recording'", () => {
  const album = sampleDiscoveryAlbum();
  const single: SourceCandidate = {
    title: "Daft Punk - One More Time (2000) [FLAC]",
    indexer: "NZBgeek",
    nzbUrl: "https://api.nzbgeek.info/api?t=get&id=omt-single7",
    size: 90_000_000,
  };
  const mbOk = JSON.stringify({ recordings: [{ "artist-credit": [{ name: "Daft Punk" }], releases: [
    { title: "One More Time", status: "Official", "track-count": 2, "release-group": { "primary-type": "Single" } },
  ] }] });
  const failures: Array<() => { status: number; body: string }> = [
    () => ({ status: 500, body: "" }),
    () => ({ status: 502, body: "bad gateway" }),
    () => { throw new Error("network down"); },
    () => ({ status: 200, body: "<html>not json" }),
    () => ({ status: 200, body: JSON.stringify({ error: "oops" }) }),
  ];
  for (const fail of failures) {
    let mbMode: "fail" | "ok" = "fail";
    const { env, kvMap } = makeFakeHost({
      onResolve: (q) => {
        if (q.kind === "indexer_search") return { candidates: /one more time/i.test(q.query || "") ? [single] : [] };
        if (q.kind === "release_files") return { candidates: [{ ...q.candidate!, files: [{ index: 0, path: "01 - One More Time.flac", size: 40_000_000 }] }] };
        if (q.kind === "usenet_check") return { candidates: [{ ...single, usenetCheck: { available: true, checked: 8, missing: 0 } }] };
        return { candidates: [] };
      },
    });
    env.http.fetch = (req) => {
      if (!req.url.includes("musicbrainz.org/ws/2/recording")) return { status: 404, body: "" };
      return mbMode === "ok" ? { status: 200, body: mbOk } : fail();
    };
    const cache = new KVCache(env);
    cache.set("album_v2:al-302127", album, 60_000);
    const settings = review3Settings();
    const catalog = new MusicCatalog(env, cache, new DeezerClient(env, cache), new MusicBrainzClient(env, cache), settings);
    const resolver = new AlbumResolver(env, cache, catalog, settings);
    const item = trackItemFor(album, 0);
    item.hints = { ...(item.hints || {}), isrc: "GBDUW0000053" };
    // The album itself is known not to hold the song: straight to the recording path.
    cache.set(albumCacheKey("al-302127"), { albumId: "al-302127", resolvedAt: 0, expiresAt: Date.now() + 3_600_000, releases: [], negative: true }, 3_600_000);
    // The song's own query was tried already (it would find the single by itself): this is about MusicBrainz.
    cache.set("trk_q_v2:al-302127:tr-1", { tried: ["Daft Punk One More Time"], attempts: {} }, 600_000);

    const first = resolver.resolve({ item });
    assert.equal(first.sources.length, 0);
    assert.ok((first.ttlSec ?? 0) > 0 && (first.ttlSec ?? 0) <= 60, `short ttl, got ${first.ttlSec}`);
    assert.equal(cache.get(albumCacheKey("rec-GBDUW0000053")), null);
    assert.equal(cache.get("mb:isrc:GBDUW0000053"), null, "the failure is not cached as a miss");

    // MusicBrainz is back: the recording is found.
    mbMode = "ok";
    cache.delete("rl:musicbrainz");
    for (const k of kvMap.keys()) if (k.includes("rl:musicbrainz")) kvMap.delete(k);
    let res = resolver.resolve({ item });
    for (let i = 0; res.pending && i < 12; i++) res = resolver.resolve({ item });
    assert.equal(res.sources[0]?.release?.candidate?.nzbUrl, single.nzbUrl);
  }
});

function resumeHarness(opts: { searchAnswer: (n: number) => { candidates: SourceCandidate[]; pending?: unknown[] } }) {
  const titles = ["Song 1", "Song 2", "Song 3", "Song 4", "Song 5", "Bonus Song"];
  const album: CanonicalAlbum = {
    ...sampleDiscoveryAlbum(),
    id: "al-777", deezerAlbumId: 777, artistName: "Test Band", title: "Test Album", year: 2001, trackCount: titles.length,
    tracks: titles.map((t, i) => ({ id: `tr-77${i}`, deezerTrackId: 7700 + i, title: t, disc: 1, trackNumber: i + 1, durationSec: 240, explicit: false, artistName: "Test Band" })),
  };
  const cand = (i: number): SourceCandidate => ({ title: `Test Band - Test Album (2001) FLAC r${i}`, indexer: "NZBgeek", nzbUrl: `https://nzb.test/r${i}`, size: 150_000_000 });
  let clock = 1_760_000_000_000;
  let searches = 0;
  const { env, kvMap, calls } = makeFakeHost({
    onResolve: (q) => {
      clock += 300;
      if (q.kind === "indexer_search") return opts.searchAnswer(++searches);
      if (q.kind === "release_files") {
        return { candidates: [{ ...q.candidate!, files: titles.slice(0, 5).map((t, i) => ({ index: i, path: `${String(i + 1).padStart(2, "0")} ${t}.flac`, size: 30_000_000 })) }] };
      }
      if (q.kind === "usenet_check") return { candidates: [{ ...q.candidate!, usenetCheck: { available: true, checked: 8, missing: 0 } }] };
      return { candidates: [] };
    },
  });
  env.now = () => clock;
  const cache = new KVCache(env);
  cache.set(`album_v2:${album.id}`, album, 24 * 3_600_000);
  const settings = review3Settings();
  const resolver = new AlbumResolver(env, cache, new MusicCatalog(env, cache, new DeezerClient(env, cache), new MusicBrainzClient(env, cache), settings), settings);
  const poll = (idx: number, max = 30) => {
    let res = resolver.resolve({ item: trackItemFor(album, idx) });
    for (let i = 0; res.pending && i < max; i++) {
      clock += 400;
      res = resolver.resolve({ item: trackItemFor(album, idx) });
    }
    return res;
  };
  return { album, cand, cache, resolver, poll, advance: (ms: number) => { clock += ms; }, kvMap, calls, searches: () => searches };
}

test("defect 5: a resumed search that was incomplete never records the album as exhausted or a long-lived miss", () => {
  const pendingNote = [{ indexerId: "slow", indexer: "Slow" }];
  let complete = false;
  const c1: SourceCandidate = { title: "Test Band - Test Album (2001) FLAC r1", indexer: "NZBgeek", nzbUrl: "https://nzb.test/r1", size: 150_000_000 };
  const c2: SourceCandidate = { ...c1, title: "Test Band - Test Album (2001) FLAC r2", nzbUrl: "https://nzb.test/r2" };
  let n = 0;
  // Search 1: both candidates, one indexer still running. Later searches: only the second.
  const h2 = resumeHarness({
    searchAnswer: () => {
      n++;
      return n === 1 ? { candidates: [c1, c2], pending: pendingNote } : (complete ? { candidates: [c2] } : { candidates: [c2], pending: pendingNote });
    },
  });
  const first = h2.poll(0);
  assert.equal(first.sources.length, 1, "the partial release plays track 1");
  // The bonus track: no cached release serves it, the second search is incomplete too.
  h2.advance(10_000);
  const bonus = h2.poll(5);
  assert.equal(bonus.sources.length, 0);
  assert.ok((bonus.ttlSec ?? 0) <= 60, `short ttl while the search was incomplete, got ${bonus.ttlSec}`);
  const rec = h2.cache.get<{ exhausted?: boolean; negative?: boolean }>(albumCacheKey("al-777"));
  assert.ok(rec, "the releases found so far stay cached");
  assert.notEqual(rec!.exhausted, true, "not exhausted after an incomplete search");
  assert.notEqual(rec!.negative, true);
  // The next play searches again; the indexer has finished now: only then is the album exhausted.
  complete = true;
  h2.advance(60_000);
  const again = h2.poll(5);
  assert.equal(again.sources.length, 0);
  const rec2 = h2.cache.get<{ exhausted?: boolean }>(albumCacheKey("al-777"));
  assert.equal(rec2?.exhausted, true, "a complete search with nothing more does exhaust it");
});

test("defect 5: an incomplete resumed search with nothing to list answers pending, then briefly empty; nothing remembered", () => {
  const pendingNote = [{ indexerId: "slow", indexer: "Slow" }];
  const c1 = (() => ({ title: "Test Band - Test Album (2001) FLAC r1", indexer: "NZBgeek", nzbUrl: "https://nzb.test/r1", size: 150_000_000 }))();
  let n = 0;
  const h = resumeHarness({
    searchAnswer: () => (++n === 1 ? { candidates: [c1], pending: pendingNote } : { candidates: [], pending: pendingNote }),
  });
  assert.equal(h.poll(0).sources.length, 1);
  h.advance(10_000);
  let res = h.resolver.resolve({ item: trackItemFor(h.album, 5) });
  assert.equal(res.pending, true, "an unfinished search is asked again, not answered");
  let pendings = 1;
  for (; res.pending && pendings < 30; pendings++) {
    h.advance(1_500);
    res = h.resolver.resolve({ item: trackItemFor(h.album, 5) });
  }
  assert.ok(pendings <= 10, `bounded by the inconclusive budget, took ${pendings}`);
  assert.equal(res.sources.length, 0);
  assert.ok((res.ttlSec ?? 0) > 0 && (res.ttlSec ?? 0) <= 60, `short ttl, got ${res.ttlSec}`);
  const rec = h.cache.get<{ exhausted?: boolean; negative?: boolean }>(albumCacheKey("al-777"));
  assert.notEqual(rec?.exhausted, true);
  assert.notEqual(rec?.negative, true);
});

// ---- Review 3: file-name matching (defects 1-4, 8), exclusions (9, 10), folder guard (11) ----
import { isPlausibleTrackSize, isGenericAlbumTitle } from "./resolver.ts";
import { classifyLead } from "./normalize.ts";
import { isBenignTitleNote, titleSignature, fileTitleRuns } from "./normalize.ts";

const R3MB = 1_000_000;

interface R3Opts {
  artist?: string;
  albumTitle?: string;
  dur?: number;
  size?: number;
  others?: string[];
  trackNo?: number;
  trackArtists?: string[];
  release?: string;
  recording?: boolean;
  /** Titles of the album's other tracks (default: two fillers, the files hold them). */
  tracks?: string[];
}

function r3Album(titles: string[], o: R3Opts = {}): CanonicalAlbum {
  const artist = o.artist ?? "Coldplay";
  return {
    ...sampleDiscoveryAlbum(),
    id: "al-r3",
    artistName: artist,
    title: o.albumTitle ?? "Alb",
    trackCount: titles.length,
    discCount: 1,
    tracks: titles.map((t, i) => ({
      id: `t${i}`, deezerTrackId: i, title: t, disc: 1, trackNumber: i + 1, durationSec: o.dur ?? 240, explicit: false,
      artistName: o.trackArtists?.[i] ?? artist,
    })),
    ...(o.recording ? { recordingTarget: { releaseTrackCount: 12 } } : {}),
  };
}

/** Whether `file` (alone among two filler files of the same edition) serves a track titled `trackTitle`. */
function r3Serves(file: string, trackTitle: string, o: R3Opts = {}): boolean {
  const others = o.others ?? ["Other A", "Other B"];
  const album = r3Album([trackTitle, ...others], o);
  const m = file.match(/^(\d+)[ -]/);
  album.tracks[0].trackNumber = o.trackNo ?? (m ? Number(m[1]) : 1);
  const files = [{ index: 0, path: file, size: o.size ?? 30 * R3MB }];
  others.forEach((t, i) => files.push({ index: i + 1, path: `${String(i + 2).padStart(2, "0")} ${t}.flac`, size: 30 * R3MB }));
  const r = matchTracksInRelease(album, o.release ?? "Coldplay - Alb [FLAC]", files, "flac_preferred");
  return Boolean(r.tracks["t0"]);
}

/** The same, in a dump of 30 unrelated files (so no file count or number settles it). */
function r3ServesInDump(file: string, trackTitle: string, o: R3Opts = {}): boolean {
  const filler = Array.from({ length: 30 }, (_, i) => `Filler ${i}`);
  const album = r3Album([trackTitle, ...filler.slice(0, 10)], o);
  const files = [{ index: 0, path: file, size: o.size ?? 30 * R3MB }, ...filler.map((f, i) => ({ index: i + 1, path: `${String(i + 20).padStart(2, "0")} ${f}x.flac`, size: 30 * R3MB }))];
  return Boolean(matchTracksInRelease(album, o.release ?? "Coldplay - Alb [FLAC]", files, "flac_preferred").tracks["t0"]);
}

function r3Single(file: string, release: string, albumTracks = 1, extra: Partial<R3Opts> = {}): boolean {
  const album = r3Album(["Atlas", ...Array.from({ length: albumTracks - 1 }, (_, i) => `Other ${i + 1}`)], { albumTitle: "Atlas", dur: 270, ...extra });
  const r = matchTracksInRelease(album, release, [{ index: 0, path: file, size: 30 * R3MB }], "flac_preferred");
  return Boolean(r.tracks["t0"]);
}

test("defect 1: a one-file release named for the song takes its title from the release only when the file has none", () => {
  const rel = "Coldplay - Atlas [FLAC]";
  for (const albumTracks of [1, 3]) {
    // The file's own title decides, version notes and all.
    for (const f of ["01 Atlas (Demo).flac", "01 Atlas (Live at Wembley).flac", "01 Atlas - Acoustic.flac", "01 Atlas (Tiësto Remix).flac", "01 Something Else Entirely.flac", "01 Intro.flac"]) {
      assert.equal(r3Single(f, rel, albumTracks), false, `${f} (${albumTracks}-track album)`);
    }
    // No title of its own: the release name stands in.
    for (const f of ["01.flac", "track01.flac", "audio.flac", "Track 01.flac"]) {
      assert.equal(r3Single(f, rel, albumTracks), true, `${f} (${albumTracks}-track album)`);
    }
    for (const f of ["01 Atlas.flac", "Coldplay - Atlas.flac", "01-coldplay-atlas.flac"]) {
      assert.equal(r3Single(f, rel, albumTracks), true, `${f} has the title itself`);
    }
    // A name that is just the release name.
    assert.equal(r3Single("Coldplay - Atlas [FLAC].flac", rel, albumTracks), true);
    assert.equal(r3Single("Coldplay - Atlas (2013) [FLAC].flac", "Coldplay - Atlas (2013) [FLAC]", albumTracks), true);
  }
  // The release name's own brackets are read for version notes.
  for (const release of ["Coldplay - Atlas (Radio Edit) [FLAC]", "Coldplay - Atlas (Demo)", "Coldplay - Atlas (Tiësto Remix) [FLAC]", "Coldplay - Atlas - Acoustic [FLAC]"]) {
    for (const f of ["01.flac", "track01.flac", `${release}.flac`]) assert.equal(r3Single(f, release), false, `${release} / ${f}`);
  }
  // Format and edition brackets are ignored.
  for (const release of ["Coldplay - Atlas [FLAC]", "Coldplay - Atlas (2013)", "Coldplay - Atlas [single]", "Coldplay - Atlas (Deluxe)", "Coldplay - Atlas (2013) [FLAC 24-96]", "Coldplay - Atlas (Remastered) [WEB]"]) {
    assert.equal(r3Single("01.flac", release), true, release);
  }
  // A bare "(Live)" on the release name is read as isWrongVersionRelease reads it at the name stage: ignored.
  assert.equal(isWrongVersionRelease("Coldplay - Atlas (Live)", "Atlas", "Coldplay").rejected, false);
  assert.equal(r3Single("01.flac", "Coldplay - Atlas (Live)"), true);
  // Another artist's release does not serve the song.
  assert.equal(r3Single("01.flac", "Other Artist - Atlas [FLAC]"), false);
});

test("defect 2: the artist in a file name is checked", () => {
  const O = { others: ["Other A", "Other B"] };
  for (const f of ["03 - Other Artist - Atlas.flac", "Other Artist - Atlas.flac", "03-other_artist-atlas.mp3", "Other Artist - Alb - 03 - Atlas.flac", "04. Someone Else - Atlas.flac"]) {
    assert.equal(r3Serves(f, "Atlas", { ...O, size: 9 * R3MB, trackNo: 3 }), false, f);
    assert.equal(r3ServesInDump(f, "Atlas", { size: 9 * R3MB }), false, `${f} (dump)`);
  }
  // Still served.
  for (const f of ["01 Atlas.flac", "01-coldplay-atlas.mp3", "Coldplay - Atlas.flac", "Coldplay - Alb - 03 - Atlas.flac", "01 - Coldplay - Atlas.flac",
    "Coldplay feat. Rihanna - Atlas.flac", "COLDPLAY - ATLAS.flac", "coldplay_-_atlas.flac", "2013 - Coldplay - Atlas.flac", "Coldplay - Alb 2013 - 01 - Atlas.flac"]) {
    assert.equal(r3Serves(f, "Atlas", { ...O, size: 9 * R3MB }), true, f);
  }
  // The album named in the file; the release's own segments.
  assert.equal(r3Serves("Coldplay - Ghost Stories - 03 - Atlas.flac", "Atlas", { albumTitle: "Ghost Stories", trackNo: 3 }), true);
  assert.equal(r3Serves("Coldplay - Ghost Stories 2014 - 03 - Atlas.flac", "Atlas", { albumTitle: "Ghost Stories", trackNo: 3 }), true);
  assert.equal(r3Serves("Ghost Stories - Atlas.flac", "Atlas", { albumTitle: "Ghost Stories (Deluxe Edition)" }), true);
  assert.equal(r3Serves("Other Artist - Ghost Stories - 03 - Atlas.flac", "Atlas", { albumTitle: "Ghost Stories", trackNo: 3 }), false);
  // Artist spellings: "The", joined names, a name with a credit.
  assert.equal(r3Serves("Beatles - Hey Jude.flac", "Hey Jude", { artist: "The Beatles" }), true);
  assert.equal(r3Serves("ACDC - Thunderstruck.flac", "Thunderstruck", { artist: "AC/DC" }), true);
  assert.equal(r3Serves("Coldplay - Atlas.flac", "Atlas", { artist: "Coldplay feat. Someone" }), true);
  assert.equal(r3Serves("Simon and Garfunkel - America.flac", "America", { artist: "Simon & Garfunkel" }), true);
  assert.equal(r3Serves("Other Artist - America.flac", "America", { artist: "Simon & Garfunkel" }), false);
  // Various-artists album: each track has its own artist.
  const va = { artist: "Various Artists", trackArtists: ["Coldplay", "Other A Artist", "Other B Artist"] };
  assert.equal(r3Serves("Coldplay - Atlas.flac", "Atlas", va), true);
  assert.equal(r3Serves("Other Artist - Atlas.flac", "Atlas", va), false);
  assert.equal(r3Serves("Various Artists - Atlas.flac", "Atlas", va), true);
  assert.equal(r3Serves("Atlas.flac", "Atlas", va), true);
  // The track's artist is unknown: nothing is judged, as before.
  assert.equal(r3Serves("Other Artist - Atlas.flac", "Atlas", { artist: "", trackArtists: ["", "", ""], size: 9 * R3MB }), true);
  assert.equal(r3Serves("Other Artist - Atlas.flac", "Atlas", { artist: "Various Artists", trackArtists: ["Various Artists", "x", "y"] }), true);
  // The recording path (a song looked for on another release, compilations allowed).
  assert.equal(r3Serves("Other Artist - Atlas.flac", "Atlas", { recording: true, others: [] }), false);
  assert.equal(r3Serves("Coldplay - Atlas.flac", "Atlas", { recording: true, others: [] }), true);
});

test("defect 3: durations under 60 s are checked with a tight tolerance; short tracks and oversized files", () => {
  assert.equal(durationToleranceFor(10), 3);
  assert.equal(durationToleranceFor(20), 3);
  assert.equal(durationToleranceFor(30), 3);
  assert.equal(durationToleranceFor(45), 5);
  assert.equal(durationToleranceFor(59), 6);
  assert.equal(durationToleranceFor(60), 7);
  assert.equal(durationToleranceFor(240), 7);
  assert.equal(durationToleranceFor(400), 12);
  assert.equal(durationToleranceFor(1000), 30);

  // Size window: lossless 0.25x-4.5x of 920 kbps (4 min: 27.6 MB), lossy 0.2x-2.5x, hi-res up to 6x.
  const flac = 920, mp3 = 320;
  assert.equal(isPlausibleTrackSize(80 * R3MB, 240, flac, { lossless: true }), true);
  // 4.5x of 27.6 MB is 124 MB: unlabelled 24/96 passes, a file past that does not.
  assert.equal(isPlausibleTrackSize(84 * R3MB, 240, flac, { lossless: true }), true);
  assert.equal(isPlausibleTrackSize(130 * R3MB, 240, flac, { lossless: true }), false);
  assert.equal(isPlausibleTrackSize(84 * R3MB, 240, flac, { lossless: true, hiRes: true }), true);
  assert.equal(isPlausibleTrackSize(160 * R3MB, 240, flac, { lossless: true, hiRes: true }), true);
  assert.equal(isPlausibleTrackSize(170 * R3MB, 240, flac, { lossless: true, hiRes: true }), false);
  assert.equal(isPlausibleTrackSize(7 * R3MB, 240, flac, { lossless: true }), true);
  assert.equal(isPlausibleTrackSize(6 * R3MB, 240, flac, { lossless: true }), false);
  assert.equal(isPlausibleTrackSize(23 * R3MB, 240, mp3, { lossless: false }), true);
  assert.equal(isPlausibleTrackSize(25 * R3MB, 240, mp3, { lossless: false }), false);
  assert.equal(isPlausibleTrackSize(1.8 * R3MB, 240, mp3, { lossless: false }), false);
  assert.equal(isPlausibleTrackSize(3.5 * R3MB, 240, mp3, { lossless: false }), true);
  // Under 45 s: 1.5 MB on the upper bound, the ratio is the same. A 20 s FLAC is 2.3 MB typical.
  assert.equal(isPlausibleTrackSize(8 * R3MB, 20, flac, { lossless: true }), true);
  assert.equal(isPlausibleTrackSize(11 * R3MB, 20, flac, { lossless: true }), true);
  assert.equal(isPlausibleTrackSize(13 * R3MB, 20, flac, { lossless: true }), false);
  assert.equal(isPlausibleTrackSize(0.5 * R3MB, 20, flac, { lossless: true }), false, "the lower bound has no allowance");
  assert.equal(isPlausibleTrackSize(0, 20, flac), true, "unknown size passes");
  assert.equal(isPlausibleTrackSize(9 * R3MB, 0, flac), true, "unknown length passes");

  // A 20 s "Intro" does not take a 14 MB "Intro.flac" out of a 300-file dump (a bare 9 MB one is
  // refused by the generic-title rule and, on open, by the running-time check).
  const album = r3Album(["Intro", "Other"], { dur: 240 });
  album.tracks[0].durationSec = 20;
  const dump = (introSize: number, name = "Dump/Intro.flac") =>
    Array.from({ length: 300 }, (_, i) => ({ index: i, path: i === 150 ? name : `Dump/Filler ${i}.flac`, size: i === 150 ? introSize : 30 * R3MB }));
  assert.equal(Boolean(matchTracksInRelease(album, "Dump", dump(14 * R3MB, "Coldplay - Intro.flac"), "flac_preferred").tracks["t0"]), false, "oversized");
  assert.equal(Boolean(matchTracksInRelease(album, "Dump", dump(2.5 * R3MB, "Coldplay - Intro.flac"), "flac_preferred").tracks["t0"]), true, "right size, artist named");
  // Hi-res release: the same file is possible.
  assert.equal(Boolean(matchTracksInRelease(album, "Coldplay - Dump [FLAC 24-96]", dump(14 * R3MB, "Coldplay - Intro.flac"), "flac_preferred").tracks["t0"]), true, "a release labelled hi-res may hold up to 6x");
});

test("defect 3: a generic title matches in a partial release only with its number or a named artist/album", () => {
  const album = r3Album(["Intro", "Song Two", "Song Three", "Outro"], { albumTitle: "Ghost Stories" });
  for (const i of [0, 1, 3]) album.tracks[i].durationSec = 60;
  const dump = (name: string, n = 40) => [{ index: 0, path: name, size: 6 * R3MB }, ...Array.from({ length: n }, (_, i) => ({ index: i + 1, path: `Filler ${i}.flac`, size: 30 * R3MB }))];
  const serves = (name: string, track = "t0") => Boolean(matchTracksInRelease(album, "Misc Dump", dump(name), "flac_preferred").tracks[track]);
  assert.equal(serves("Intro.flac"), false, "bare title in a dump");
  assert.equal(serves("Some Folder - Intro.flac"), false, "foreign text before it (rule 2)");
  assert.equal(serves("07 Intro.flac"), false, "a number that is not the track's");
  assert.equal(serves("01 Intro.flac"), true, "the number agrees");
  assert.equal(serves("Coldplay - Intro.flac"), true, "artist named");
  assert.equal(serves("Ghost Stories - Intro.flac"), true, "album named");
  assert.equal(serves("Outro.flac", "t3"), false);
  assert.equal(serves("04 Outro.flac", "t3"), true);
  // A whole-album match is unchanged.
  const whole = [{ index: 0, path: "Intro.flac", size: 6 * R3MB }, { index: 1, path: "Song Two.flac", size: 6 * R3MB }, { index: 2, path: "Song Three.flac", size: 30 * R3MB }, { index: 3, path: "Outro.flac", size: 6 * R3MB }];
  const res = matchTracksInRelease(album, "Coldplay - Ghost Stories [FLAC]", whole, "flac_preferred");
  assert.equal(res.partial, false);
  assert.ok(res.tracks["t0"] && res.tracks["t3"]);
  // Generic words are never matched to another song, and a specific title is not held back.
  assert.equal(serves("Song Two.flac", "t1"), true);
});

test("defect 4: credit and version notes, and hyphens inside words", () => {
  const Q = ["Song (feat. Drake Remix).flac", "Song (feat. X Live).flac", "Song (From Live at Wembley).flac", "Song (New Version).flac", "Song (Special Version).flac", "Song (With Orchestra).flac",
    "Song (Single Version).flac", "Song (Clean Version).flac", "Song (Early Version).flac", "Song (Late Version).flac", "Song (Alternate Version).flac", "Song (ft. Y Acoustic).flac",
    "Song (with X) (Live).flac", "Song feat. X Remix.flac", "Song feat. X (Live).flac", "Song (Mono Version).flac", "Song (Version 2).flac"];
  for (const f of Q) {
    assert.equal(r3ServesInDump(f, "Song"), false, `${f} must not serve "Song"`);
    assert.equal(r3Serves(`05 ${f}`, "Song"), false, `05 ${f}`);
  }
  // Credits, sources, standard versions: harmless.
  const B = ["Song (feat. X & Z).flac", "Song (feat. Jay-Z).flac", "Song (with Y).flac", "Song (From the Motion Picture X).flac", "Song (From \"X\" Soundtrack).flac",
    "Song (Album Version).flac", "Song (Original Version).flac", "Song (Explicit Version).flac", "Song (Remastered Version).flac", "Song (Stereo Version).flac",
    "Song (2011 Remaster).flac", "Song - Remastered 2011.flac", "Song (Explicit).flac", "Song feat. X.flac", "Song ft. X.flac", "Song (Bonus Track).flac", "Song (Deluxe Edition).flac", "Song (prod. by Z).flac"];
  for (const f of B) assert.equal(r3ServesInDump(f, "Song"), true, `${f} serves "Song"`);
  assert.equal(r3ServesInDump("Song.flac", "Song (feat. Drake) (Album Version)"), true);
  assert.equal(r3ServesInDump("Song (feat. Drake Remix).flac", "Song (feat. Drake Remix)"), true, "the same note on both sides");
  assert.equal(r3ServesInDump("Song.flac", "Song (feat. Drake Remix)"), false);
  // isBenignTitleNote, listed.
  const benign = ["feat. X", "ft. X & Y", "featuring Jay-Z", "with Y", "prod. Z", "From the Motion Picture X", "From \"X\" Soundtrack", "Album Version", "Original Version", "Explicit Version", "Remastered Version",
    "Stereo Version", "2011 Remaster", "Remastered 2011", "Explicit", "Clean", "Bonus Track", "Deluxe Edition", "Digital Remaster", "Original Soundtrack", "LP Version"];
  const notBenign = ["feat. Drake Remix", "feat. X Live", "From Live at Wembley", "With Orchestra", "New Version", "Special Version", "Single Version", "Clean Version", "Early Version", "Late Version",
    "Alternate Version", "Version", "Version 2", "Mono Version", "Live", "Remix", "Radio Edit", "Demo", "Acoustic", "Instrumental", "with strings", "feat. DJ Mix", "prod. X (Remix)", "Taylor's Version", "Original Mix"];
  for (const n of benign) assert.equal(isBenignTitleNote(n), true, `benign: ${n}`);
  for (const n of notBenign) assert.equal(isBenignTitleNote(n), false, `not benign: ${n}`);
  for (const w of ["live", "remix", "mix", "edit", "demo", "acoustic", "instrumental", "karaoke", "version", "session", "orchestra", "orchestral", "mono", "stereo", "unplugged", "cover", "rework", "bootleg", "extended", "radio", "club", "dub", "a cappella", "acapella", "piano", "strings", "stripped", "alternate", "alt", "take", "rehearsal", "concert", "tour"]) {
    assert.equal(isBenignTitleNote(`feat. X ${w}`), false, `a credit holding "${w}"`);
  }
  // Hyphens inside a word never split a title.
  assert.deepEqual(fileTitleRuns("Spider-Man"), ["Spider-Man"]);
  assert.equal(r3ServesInDump("Spider-Man.flac", "Man"), false);
  assert.equal(r3ServesInDump("05 Time-Out.flac", "Out"), false);
  assert.equal(r3ServesInDump("05 Ex-Girlfriend.flac", "Girlfriend"), false);
  assert.equal(r3ServesInDump("Spider-Man.flac", "Spider-Man"), true);
  assert.equal(r3ServesInDump("05 Time-Out.flac", "Time-Out"), true);
  assert.equal(r3Serves("Spider-Man.flac", "Spider-Man"), true);
  // " - " (spaces) and the scene style "nn-artist-title" still split; there the title is the last segment(s).
  assert.deepEqual(fileTitleRuns("Coldplay - Atlas"), ["Coldplay - Atlas", "Atlas"]);
  assert.equal(r3ServesInDump("01-coldplay-atlas.mp3", "Atlas", { size: 9 * R3MB }), true);
  assert.equal(r3ServesInDump("01-other_artist-atlas.mp3", "Atlas", { size: 9 * R3MB }), false);
  assert.equal(r3ServesInDump("05-Time-Out.mp3", "Time-Out", { size: 9 * R3MB }), true);
  assert.equal(r3ServesInDump("05-Time-Out.mp3", "Out", { size: 9 * R3MB }), false);
  assert.equal(r3ServesInDump("05-coldplay-spider-man.mp3", "Spider-Man", { size: 9 * R3MB }), true);
  // The versions that must stay distinct.
  assert.equal(r3Serves("Money (Live).flac", "Money"), false);
  assert.equal(r3Serves("World Turning.flac", "World Turning (Early Version)"), false);
  assert.equal(r3Serves("05 - Money (2011 Remaster).flac", "Money"), true);
  assert.equal(r3Serves("05 Money - Remastered 2011.flac", "Money"), true);
  assert.equal(r3Serves("1-05 Money.flac", "Money", { trackNo: 5 }), true);
  assert.equal(r3Serves("Deja Vu (feat. Jay-Z).flac", "Deja Vu (feat. JAŸ-Z) (Album Version)"), true);
  assert.equal(r3Serves("ギルドからの招待状.flac", "ギルドからの招待状"), true);
  assert.equal(r3Serves("ทุกคืน.flac", "ทุกคืน"), true);
  assert.equal(r3Serves("Senorita.flac", "Señorita"), true);
  assert.equal(r3Serves("Señorita.flac", "Senorita"), true);
  assert.equal(r3Serves("Dont Stop.flac", "Don't Stop"), true);
  assert.equal(r3Serves("Don’t Stop.flac", "Dont Stop"), true);
  assert.equal(r3Serves("Rock and Roll.flac", "Rock & Roll"), true);
  assert.equal(r3Serves("Rock & Roll.flac", "Rock and Roll"), true);
  assert.equal(r3Serves("01 Atlas.flac", "Atlas"), true);
  assert.equal(titleSignature("Song (feat. Drake Remix)")?.sig, "song|feat drake remix");
});

test("defect 8: version notes every track carries are album-level; the release name's notes count for a recording", () => {
  const caravan = (n: string) => `${n} (feat. Van Morrison) (Concert Version)`;
  const titles = ["Caravan", "Moondance", "Brown Eyed Girl", "Gloria", "Madame George"].map(caravan);
  const live = r3Album(titles, { albumTitle: "A Night in San Francisco" });
  const files = (names: string[]) => names.map((n, i) => ({ index: i, path: `${String(i + 1).padStart(2, "0")} ${n}.flac`, size: 30 * R3MB }));
  const plain = ["Caravan", "Moondance", "Brown Eyed Girl", "Gloria", "Madame George"];
  let r = matchTracksInRelease(live, "Van Morrison - A Night in San Francisco [FLAC]", files(plain), "flac_preferred");
  assert.equal(Object.keys(r.tracks).length, 5, "files without the note serve every track");
  assert.equal(r.partial, false);
  r = matchTracksInRelease(live, "Van Morrison - A Night in San Francisco [FLAC]", files(plain.map((n) => `${n} (Concert Version)`)), "flac_preferred");
  assert.equal(Object.keys(r.tracks).length, 5, "files with the note too");
  // "(Live)" on every track.
  const liveAll = r3Album(["Alpha (Live)", "Beta (Live)", "Gamma (Live)", "Delta (Live)"]);
  r = matchTracksInRelease(liveAll, "Coldplay - Alb [FLAC]", files(["Alpha", "Beta", "Gamma", "Delta"]), "flac_preferred");
  assert.equal(Object.keys(r.tracks).length, 4);
  // A different note on a file is still a different version.
  r = matchTracksInRelease(liveAll, "Coldplay - Alb [FLAC]", files(["Alpha (Acoustic)", "Beta", "Gamma", "Delta"]), "flac_preferred");
  assert.equal(r.tracks["t0"], undefined);
  assert.ok(r.tracks["t1"]);
  // A note on only some tracks stays strict (2 of 5), and under 4 tracks nothing is album-level.
  const some = r3Album(["Alpha (Live)", "Beta (Live)", "Gamma", "Delta", "Epsilon"]);
  r = matchTracksInRelease(some, "Coldplay - Alb [FLAC]", files(["Alpha", "Beta", "Gamma", "Delta", "Epsilon"]), "flac_preferred");
  assert.equal(r.tracks["t0"], undefined);
  assert.equal(r.tracks["t1"], undefined);
  assert.ok(r.tracks["t2"]);
  const three = r3Album(["Alpha (Live)", "Beta (Live)", "Gamma (Live)"]);
  assert.equal(matchTracksInRelease(three, "Coldplay - Alb [FLAC]", files(["Alpha", "Beta", "Gamma"]), "flac_preferred").matched, false);
  // 3 of 5 is under 80 %.
  const sixty = r3Album(["Alpha (Live)", "Beta (Live)", "Gamma (Live)", "Delta", "Epsilon"]);
  assert.equal(matchTracksInRelease(sixty, "Coldplay - Alb [FLAC]", files(["Alpha", "Beta", "Gamma", "Delta", "Epsilon"]), "flac_preferred").tracks["t0"], undefined);
  // 4 of 5 is 80 %.
  const eighty = r3Album(["Alpha (Live)", "Beta (Live)", "Gamma (Live)", "Delta (Live)", "Epsilon"]);
  assert.ok(matchTracksInRelease(eighty, "Coldplay - Alb [FLAC]", files(["Alpha", "Beta", "Gamma", "Delta", "Epsilon"]), "flac_preferred").tracks["t0"]);
  // A note the release name and the album title both carry.
  const wembley = r3Album(["Alpha (Live at Wembley)", "Beta", "Gamma"], { albumTitle: "Live at Wembley" });
  r = matchTracksInRelease(wembley, "Coldplay - Live at Wembley [FLAC]", files(["Alpha", "Beta", "Gamma"]), "flac_preferred");
  assert.ok(r.tracks["t0"], "release name and album title both say it");
  const studio = r3Album(["Alpha (Live at Wembley)", "Beta", "Gamma"], { albumTitle: "Greatest Hits" });
  assert.equal(matchTracksInRelease(studio, "Coldplay - Greatest Hits [FLAC]", files(["Alpha", "Beta", "Gamma"]), "flac_preferred").tracks["t0"], undefined);
  // The recording path: a note in the song's title that the release name carries is satisfied.
  const rec = r3Album(["Alpha (Live at Wembley)"], { albumTitle: "Live at Wembley", recording: true });
  const one = (p: string, rel: string) => matchTracksInRelease(rec, rel, [{ index: 0, path: p, size: 30 * R3MB }], "flac_preferred");
  assert.ok(one("Alpha.flac", "Coldplay - Live at Wembley [FLAC]").tracks["t0"]);
  assert.equal(one("Alpha.flac", "Coldplay - Greatest Hits [FLAC]").tracks["t0"], undefined);
  assert.equal(one("Alpha (Acoustic).flac", "Coldplay - Live at Wembley [FLAC]").tracks["t0"], undefined);
  // Still strict on the plain cases the reviewer listed.
  assert.equal(r3Serves("Caravan.flac", "Caravan (Live)"), false);
  assert.equal(r3Serves("Money (Live).flac", "Money"), false);
});

test("defect 9: an exclude id's hash is compared in lower case, URLs keep the case of path and query", () => {
  const hash = "ab12cd34ef56ab12cd34ef56ab12cd34ef56ab12";
  const cand = { title: "x", indexer: "i", infoHash: hash, size: 1 } as SourceCandidate;
  assert.equal(isReleaseExcluded(new Set([`kind:${hash}`]), "ih:1", cand), true);
  assert.equal(isReleaseExcluded(new Set([`kind:${hash.toUpperCase()}`]), "ih:1", cand), true);
  assert.equal(isReleaseExcluded(new Set([`kind:${hash.toUpperCase()}:file:${"AB".repeat(32)}`]), "ih:1", cand), true);
  assert.equal(isReleaseExcluded(new Set([`kind:${hash}:file:${"ab".repeat(32)}`]), "ih:1", cand), true);
  assert.equal(isReleaseExcluded(new Set([`kind:${"0".repeat(40)}`]), "ih:1", cand), false);
  const magnetCand = { title: "m", indexer: "i", magnet: `magnet:?xt=urn:btih:${hash.toUpperCase()}&dn=x`, size: 1 } as SourceCandidate;
  assert.equal(isReleaseExcluded(new Set([`kind:${hash.toUpperCase()}`]), "mg:1", magnetCand), true);
  const nzb = { title: "n", indexer: "i", nzbUrl: "https://Nzb.Test/get?id=AbC", size: 1 } as SourceCandidate;
  assert.equal(isReleaseExcluded(new Set(["kind:https://nzb.test/get?id=AbC"]), "nzb:1", nzb), true, "host case");
  assert.equal(isReleaseExcluded(new Set(["kind:HTTPS://NZB.TEST/get?id=AbC"]), "nzb:1", nzb), true, "scheme and host case");
  assert.equal(isReleaseExcluded(new Set(["kind:https://nzb.test/get?id=abc"]), "nzb:1", nzb), false, "query is case-sensitive");
  assert.equal(isReleaseExcluded(new Set(["kind:https://nzb.test/GET?id=AbC"]), "nzb:1", nzb), false, "path is case-sensitive");
});

test("defect 10: the album is resolved again once per distinct exclude set during the recording fallback", () => {
  const T = Array.from({ length: 10 }, (_, i) => `Song ${i + 1}`);
  const album = albumOf("al-700", "Test Band", "Test Album", 2001, [...T, "Bonus Song"]);
  const mb = JSON.stringify({ recordings: [{ "artist-credit": [{ name: "Test Band" }], releases: [
    { title: "Bonus Single", date: "2001", status: "Official", "track-count": 2, "release-group": { "primary-type": "Single" } },
    { title: "Other Album", date: "2003", status: "Official", "track-count": 12, "release-group": { "primary-type": "Album" } },
    { title: "Third", date: "2004", status: "Official", "track-count": 1, "release-group": { "primary-type": "Single" } },
  ] }] });
  const run = (exclude: string[] | undefined) => {
    let clock = 1_760_000_000_000;
    const cands = [1, 2, 3, 4].map((i): SourceCandidate => ({ title: `Test Band - Test Album (2001) ${i < 3 ? "FLAC" : "MP3 320"} r${i}`, indexer: "NZBgeek", nzbUrl: `https://nzb.test/r${i}`, size: 150_000_000 }));
    const { env, calls } = makeFakeHost({
      onResolve: (q) => {
        clock += q.kind === "release_files" ? 400 : 200;
        if (q.kind === "indexer_search") return { candidates: cands };
        if (q.kind === "release_files") return { candidates: [{ ...q.candidate!, files: T.map((t, i) => ({ index: i, path: `${pad2(i + 1)} ${t}.flac`, size: 30_000_000 })) }] };
        if (q.kind === "usenet_check") return usenetOk(q.candidate!);
        return { candidates: [] };
      },
    });
    env.now = () => clock;
    env.http.fetch = (req) => (req.url.includes("musicbrainz.org/ws/2/recording") ? { status: 200, body: mb } : { status: 404, body: "" });
    const cache = new KVCache(env);
    cache.set(`album_v2:${album.id}`, album, 24 * 3_600_000);
    const settings = review3Settings();
    const resolver = new AlbumResolver(env, cache, new MusicCatalog(env, cache, new DeezerClient(env, cache), new MusicBrainzClient(env, cache), settings), settings);
    const item = trackItemFor(album, 10);
    item.hints = { ...(item.hints || {}), isrc: "USXXX0000001" };
    let res = resolver.resolve({ item, ...(exclude ? { client: { exclude } } : {}) });
    for (let i = 0; res.pending && i < 40; i++) {
      clock += 250;
      res = resolver.resolve({ item, ...(exclude ? { client: { exclude } } : {}) });
    }
    return { res, listed: calls.filter((q) => q.kind === "release_files").length };
  };
  const plain = run(undefined);
  const excluded = run(["kind:https://nzb.test/unrelated"]);
  assert.equal(plain.res.sources.length, 0);
  assert.equal(excluded.res.sources.length, 0);
  assert.equal(excluded.listed, plain.listed, `exclude run listed ${excluded.listed}, plain ${plain.listed}`);
});

test("defect 11: a source plugin's folder without the artist needs a title that names one release", () => {
  const cand = (title: string): SourceCandidate => ({ title, indexer: "SlskSource", size: 60_000_000, pluginRelease: { plugin: "community.slsksource", id: "x" } });
  const mk = (title: string): CanonicalAlbum => ({ ...sampleDiscoveryAlbum(), title, artistName: "Daft Punk" });
  const score = (albumTitle: string, folder: string) => preScoreAlbumCandidate(cand(folder), mk(albumTitle), "flac_preferred").accepted;
  assert.equal(score("Random Access Memories", "Random Access Memories [FLAC]"), true, "distinctive title: still let through");
  assert.equal(score("Homework Sessions Unlimited", "Homework Sessions Unlimited [FLAC]"), true);
  for (const t of ["Greatest Hits", "The Best Of", "Live", "Unplugged", "Original Soundtrack", "The Collection", "Singles", "The Very Best Of", "Greatest Hits Vol. 2", "Best Of 2004", "Original Motion Picture Soundtrack", "The Essential Collection"]) {
    assert.equal(isGenericAlbumTitle(t), true, t);
    assert.equal(score(t, `${t} [FLAC]`), false, `folder "${t}" without the artist`);
  }
  assert.equal(isGenericAlbumTitle("Random Access Memories"), false);
  assert.equal(isGenericAlbumTitle("Discovery"), false);
  // With the artist in the name nothing changes.
  assert.equal(score("Greatest Hits", "Daft Punk - Greatest Hits [FLAC]"), true);
});

test("an artist in another script, small lossy files and unlabelled hi-res FLAC are not refused", () => {
  assert.notEqual(classifyLead(["Mumiy Troll"], { artists: ["Мумий Тролль"], albums: [], releaseSegments: [] }), "foreign");
  assert.equal(classifyLead(["Other Artist"], { artists: ["Coldplay"], albums: [], releaseSegments: [] }), "foreign");
  // 240 s at 64 kbps MP3 is about 1.9 MB; at 24/96 FLAC about 85 MB.
  assert.equal(isPlausibleTrackSize(2_100_000, 240, 320), true);
  assert.equal(isPlausibleTrackSize(85_000_000, 240, 950, { lossless: true }), true);
  assert.equal(isPlausibleTrackSize(200_000, 240, 320), false);
});

test("round 3: an album-level note is forgiven on the track's side only; hyphen-joined and composer-led names", () => {
  const f = (path: string, size = 28 * R3MB, index = 0) => ({ index, path, size });
  const serves = (album: CanonicalAlbum, release: string, files: Array<{ index: number; path: string; size: number }>, ti = 0) =>
    Boolean(matchTracksInRelease(album, release, files, "flac_preferred").tracks[`t${ti}`]);

  // Song-first path: a studio song is not served by a file that says it is live, whatever the release is called.
  const tune = r3Album(["Tune"], { recording: true });
  assert.equal(serves(tune, "Coldplay - Tune (Live) [FLAC]", [f("01 Tune (Live).flac")]), false);
  assert.equal(serves(tune, "Coldplay - Live in Paris [FLAC]", [f("01 Tune (Live).flac"), f("02 Other.flac", 28 * R3MB, 1)]), false);
  // The other way round stays: the live song, a release that says live, a file that omits it.
  const liveTune = r3Album(["Tune (Live)"], { recording: true });
  assert.equal(serves(liveTune, "Coldplay - Live in Paris (Live) [FLAC]", [f("01 Tune.flac"), f("02 Other.flac", 28 * R3MB, 1)]), true);
  assert.equal(serves(liveTune, "Coldplay - Live in Paris (Live) [FLAC]", [f("01 Tune (Acoustic).flac"), f("02 Other.flac", 28 * R3MB, 1)]), false);

  // "Live Through This": the album's name is no licence for live files.
  const hole = r3Album(["Violet", "Miss World", "Plump", "Asking for It", "Jennifer's Body"], { artist: "Hole", albumTitle: "Live Through This" });
  const holeFiles = (suffix: string) => hole.tracks.map((t, i) => f(`0${i + 1} ${t.title}${suffix}.flac`, 28 * R3MB, i));
  assert.equal(serves(hole, "Hole - Live Through This (1994) [FLAC]", holeFiles(" (Live)")), false);
  assert.equal(serves(hole, "Hole - Live Through This (1994) [FLAC]", holeFiles("")), true);

  // A concert album whose every title says so: files without the note serve, files with another note do not.
  const waltz = r3Album(["Caravan (Concert Version)", "Up on Cripple Creek (Concert Version)", "The Weight (Concert Version)", "Ophelia (Concert Version)", "Stage Fright (Concert Version)"], { artist: "The Band", albumTitle: "The Last Waltz" });
  const waltzFiles = (suffix: string) => waltz.tracks.map((t, i) => f(`0${i + 1} ${t.title.replace(" (Concert Version)", "")}${suffix}.flac`, 28 * R3MB, i));
  assert.equal(serves(waltz, "The Band - The Last Waltz (2002) FLAC", waltzFiles("")), true);
  assert.equal(serves(waltz, "The Band - The Last Waltz (2002) FLAC", waltzFiles(" (Concert Version)")), true);
  assert.equal(serves(waltz, "The Band - The Last Waltz (2002) FLAC", waltzFiles(" (Studio Version)")), false);
  assert.equal(serves(waltz, "The Band - The Last Waltz (2002) FLAC", waltzFiles(" (Demo)")), false);

  // Hyphen-joined names without a number; the artist in front is still checked.
  const para = r3Album(["Yellow", "Man"], { albumTitle: "Parachutes" });
  const dump = (name: string) => [f(name, 9 * R3MB), f("x-filler-one.mp3", 9 * R3MB, 1), f("x-filler-two.mp3", 9 * R3MB, 2)];
  assert.equal(serves(para, "Dump", dump("coldplay-yellow.mp3")), true);
  assert.equal(serves(para, "Dump", dump("Coldplay-Parachutes-05-Yellow.mp3")), true);
  assert.equal(serves(para, "Dump", dump("other_artist-yellow.mp3")), false);
  assert.equal(serves(para, "Dump", dump("spider-man.mp3"), 1), false, "Spider-Man is not Man");

  // An artist in another script: a Latin artist is never written in Cyrillic; the reverse is transliteration.
  assert.equal(serves(para, "Dump", dump("03 - Другой - Yellow.mp3")), false);
  const troll = r3Album(["Утекай", "Другая"], { artist: "Мумий Тролль" });
  assert.equal(serves(troll, "Dump", dump("Mumiy Troll - Утекай.mp3")), true);

  // Classical: the composer leads, the orchestra is the track's artist; a long title is its own evidence.
  const sym = r3Album(["Symphony No. 5 in C minor, Op. 67 - I. Allegro con brio", "Other"], { artist: "Berliner Philharmoniker", albumTitle: "Symphonies" });
  assert.equal(serves(sym, "Dump", dump("05 - Beethoven - Symphony No. 5 in C minor, Op. 67 - I. Allegro con brio.mp3")), true);
  // A short title gets no such tolerance.
  assert.equal(serves(para, "Dump", dump("03 - Other Artist - Yellow.mp3")), false);
});

// ---------------------------------------------------------------------------------------------
// Build 18 fixes
// ---------------------------------------------------------------------------------------------

/** A verified release holding the first track of `album` (a stand-in for what the album stage cached). */
function verifiedFor(album: CanonicalAlbum, id: string, opts: { partial?: boolean; kind?: "usenet" | "plugin"; member?: boolean; trackIdx?: number; all?: boolean; file?: string; score?: number } = {}): VerifiedAlbumRelease {
  const kind = opts.kind || "usenet";
  const tracks: VerifiedAlbumRelease["tracks"] = {};
  const idxs = opts.all ? album.tracks.map((_, i) => i) : [opts.trackIdx ?? 0];
  for (const i of idxs) {
    const file = i === (opts.trackIdx ?? 0) && opts.file ? opts.file : `${pad2(i + 1)} ${album.tracks[i].title}.flac`;
    tracks[album.tracks[i].id] = opts.member
      ? { fileHint: file, isArchiveMember: true, size: 30_000_000, mime: "audio/flac", confidence: 0.95 }
      : { fileIndex: i, file, fileHint: file, size: 30_000_000, mime: "audio/flac", confidence: 0.95 };
  }
  return {
    releaseId: kind === "usenet" ? `nzb:https://nzb.test/${id}` : `plg:community.slsksource:${id}`,
    sourceKind: kind,
    qualityTier: "flac", codec: "FLAC", mime: "audio/flac", label: `FLAC ${id}`, score: opts.score ?? 100,
    candidate: kind === "usenet" ? { title: id, nzbUrl: `https://nzb.test/${id}` } : { title: id, pluginRelease: { plugin: "community.slsksource", id } },
    ...(opts.partial ? { partial: true } : {}),
    tracks,
  };
}

test("fix 1a: a live, concert, session or demo track gets max(15 s, 10 %); a plain one keeps max(7 s, 3 %)", () => {
  assert.equal(durationToleranceFor(254), 8);
  assert.equal(durationToleranceFor(254, { title: "Come As You Are (Live)" }), 25, "10 % of 254 s");
  assert.equal(durationToleranceFor(120, { title: "Intro" , albumTitle: "MTV Unplugged in New York" }), 15, "the album marks it");
  assert.equal(durationToleranceFor(200, { title: "Song (Demo)" }), 20);
  assert.equal(durationToleranceFor(200, { title: "Song", albumTitle: "Album (2011 Remastered)" }), 7, "a remaster has the same length");
  assert.equal(durationToleranceFor(240, { title: "Live Forever", albumTitle: "Definitely Maybe" }), 7, "a bare word in the title");
  assert.equal(durationToleranceFor(240, { title: "Song", albumTitle: "Sessions" }), 7);
  assert.equal(durationToleranceFor(240, { title: "Song", albumTitle: "Alternative Nation" }), 7);
  assert.equal(durationToleranceFor(240, { title: "Song", albumTitle: "MTV Hits" }), 7);
  assert.equal(durationToleranceFor(240, { title: "Live and Let Die" }), 7);
  assert.equal(durationToleranceFor(240, { title: "Come As You Are (Live)", albumTitle: "MTV Unplugged In New York" }), 24);
  assert.equal(durationToleranceFor(240, { title: "Caravan (feat. Van Morrison) (Concert Version)", albumTitle: "The Last Waltz (Deluxe Version)" }), 24);
  assert.equal(durationToleranceFor(240, { title: "Blow Your House Down", albumTitle: "Achtung Baby (Deluxe Edition)" }), 7);
  assert.equal(durationToleranceFor(240, { title: "Song - Live at Wembley" }), 24);
  assert.equal(durationToleranceFor(240, { title: "Song", albumTitle: "Live at Wembley" }), 24);
  assert.equal(durationToleranceFor(240, { title: "Song", albumTitle: "BBC Sessions" }), 24);
  assert.equal(durationToleranceFor(240, { title: "Song [Demo]" }), 24);
  assert.equal(durationToleranceFor(254, { title: "Come As You Are", albumTitle: "Nevermind" }), 8);
  assert.equal(durationToleranceFor(30, { title: "Live Intro" }), 3, "under a minute the old rule stays");
  // End to end: the source carries the wide tolerance for a live track of an unplugged album.
  const album = albumOf("al-9501", "Nirvana", "MTV Unplugged In New York", 1994, ["About a Girl", "Come As You Are (Live)", "Polly"], {}, 254);
  const h = harness(album, () => ({ candidates: [] }));
  h.cache.set(albumCacheKey(album.id), { albumId: album.id, resolvedAt: 0, expiresAt: Date.now() + 3_600_000, exhausted: true, releases: [verifiedFor(album, "one", { trackIdx: 1 })] }, 3_600_000);
  const r = h.play(trackItemFor(album, 1));
  assert.equal(r.sources[0].durationSec, 254);
  assert.equal(r.sources[0].durationToleranceSec, 25);
});

/** Moves the harness's clock on by `ms` (the fake host's clock stands still otherwise). */
function advance(h: { env: HostEnv }, ms: number): void {
  const at = h.env.now() + ms;
  h.env.now = () => at;
}

/** No answer ever lacks a tolerance: a source leaves the plugin checked or not at all. */
function assertAllChecked(sources: Array<{ durationSec?: number; durationToleranceSec?: number }>, note = ""): void {
  for (const s of sources) assert.ok((s.durationToleranceSec ?? 0) > 0, `a source without durationToleranceSec ${note}`);
}

test("fix 1b: a repeat never drops a source or its tolerance; sources not offered before lead, the rest keep their order", () => {
  const album = albumOf("al-9502", "Test Band", "Test Album", 2001, trackTitles("Disc Song", 6), {}, 254);
  const item = trackItemFor(album, 1);
  const h = harness(album, () => ({ candidates: [] }));
  const put = (releases: VerifiedAlbumRelease[]) =>
    h.cache.set(albumCacheKey(album.id), { albumId: album.id, resolvedAt: 0, expiresAt: Date.now() + 3_600_000, releases, exhausted: true }, 3_600_000);
  const labels = (r: { sources: Array<{ label?: string }> }) => r.sources.map((s) => s.label);

  put([verifiedFor(album, "a", { all: true, score: 200 }), verifiedFor(album, "b", { all: true, score: 100 })]);
  const first = h.play(item);
  assert.deepEqual(labels(first), ["FLAC a", "FLAC b"]);
  assertAllChecked(first.sources);
  // The host refused a and played b; it asks again later: both are still there, a before b, checked.
  for (let i = 0; i < 3; i++) {
    advance(h, 10_000);
    const again = h.play(item);
    assert.deepEqual(labels(again), ["FLAC a", "FLAC b"], `repeat ${i + 1}`);
    assertAllChecked(again.sources, `repeat ${i + 1}`);
    assert.equal(again.sources[0].durationToleranceSec, 8);
  }
  // A source found since is offered first; the earlier ones follow in their order.
  put([verifiedFor(album, "a", { all: true, score: 200 }), verifiedFor(album, "b", { all: true, score: 100 }), verifiedFor(album, "c", { all: true, score: 50 })]);
  advance(h, 10_000);
  const withC = h.play(item);
  assert.deepEqual(labels(withC), ["FLAC c", "FLAC a", "FLAC b"]);
  assertAllChecked(withC.sources);
  // One source alone (Nirvana): still checked on every repeat, never stripped.
  const solo = trackItemFor(album, 2);
  put([verifiedFor(album, "only", { all: true, trackIdx: 2 })]);
  assert.equal(h.play(solo).sources[0].durationToleranceSec, 8);
  for (let i = 0; i < 3; i++) {
    advance(h, 10_000);
    const r = h.play(solo);
    assert.equal(r.sources.length, 1);
    assertAllChecked(r.sources);
  }
  assert.ok(h.logs.every((l) => !/last resort/.test(l)));

  // Not a repeat: at once (under 5 s), long after (over 60 s), or with an exclusion.
  const it5 = trackItemFor(album, 5);
  put([verifiedFor(album, "x", { all: true, trackIdx: 5 }), verifiedFor(album, "y", { all: true, trackIdx: 5, score: 50 })]);
  h.play(it5);
  assert.deepEqual(labels(h.play(it5)), ["FLAC x", "FLAC y"]);
  advance(h, 400_000);
  assert.deepEqual(labels(h.play(it5)), ["FLAC x", "FLAC y"]);
  advance(h, 10_000);
  const ex = h.play(it5, ["nzb:https://nzb.test/x"]);
  assert.deepEqual(labels(ex), ["FLAC y"], "only client.exclude removes a source");
  assertAllChecked(ex.sources);
});

test("fix 1b: when the album search is not finished, a repeat goes on searching and the new release leads, the old ones kept", () => {
  const album = albumOf("al-9503", "Test Band", "Test Album", 2001, trackTitles("Disc Song", 5), {}, 240);
  const item = trackItemFor(album, 1);
  const one: SourceCandidate = { title: "Test Band - Test Album (2001) [FLAC]", indexer: "NZBgeek", nzbUrl: "https://nzb.test/one", size: 150_000_000 };
  const two: SourceCandidate = { title: "Test Band - Test Album (2001) FLAC", indexer: "NZBgeek", nzbUrl: "https://nzb.test/two", size: 150_000_000 };
  const h = harness(album, (q) => {
    if (q.kind === "indexer_search") return { candidates: [one, two] };
    if (q.kind === "release_files") {
      const c = q.candidate as SourceCandidate;
      return { candidates: [{ ...c, files: filesOf(album.tracks.map((t, i) => `${pad2(i + 1)} ${t.title}.flac`)) }] };
    }
    if (q.kind === "usenet_check") return usenetOk(q.candidate as SourceCandidate);
    return { candidates: [] };
  });
  h.cache.set(albumCacheKey(album.id), {
    albumId: album.id, resolvedAt: 0, expiresAt: Date.now() + 3_600_000, exhausted: false, resumes: 0, probedRefs: ["nzb:https://nzb.test/one"],
    releases: [{ ...verifiedFor(album, "one", { all: true }), releaseId: "nzb:https://nzb.test/one", candidate: one }],
  }, 3_600_000);
  const first = h.play(item);
  assert.equal(first.sources.length, 1);
  advance(h, 10_000);
  const again = h.play(item);
  assert.equal(again.sources.length, 2, h.logs.join("\n"));
  assert.equal(again.sources[0].id, "nzb:https://nzb.test/two", "the release found now leads");
  assert.equal(again.sources[1].id, "nzb:https://nzb.test/one");
  assertAllChecked(again.sources);
});

/** A track whose album record serves it from one release only (the "Under the Bridge" case); another release of the song exists on MusicBrainz. */
function rejectedCopyHarness(withOtherCopy: boolean, onlyViaRecording = false) {
  const album = albumOf("al-9601", "Test Band", "Greatest Hits", 2003, trackTitles("Hit Song", 4), {}, 264);
  const item = trackItemFor(album, 0);
  item.hints = { ...(item.hints || {}), isrc: "USABC1200004", trackArtistName: "Test Band" };
  const other: SourceCandidate = { title: "Test Band - Blood Sugar (1991) [FLAC]", indexer: "NZBgeek", nzbUrl: "https://nzb.test/bloodsugar", size: 90_000_000 };
  const searches: string[] = [];
  const h = harness(album, (q) => {
    if (q.kind === "indexer_search") { searches.push(q.query || ""); return { candidates: withOtherCopy && (!onlyViaRecording || /blood sugar/i.test(q.query || "")) ? [other] : [] }; }
    if (q.kind === "release_files") return { candidates: [{ ...q.candidate!, files: filesOf([`01 Hit Song 1.flac`], 40_000_000) }] };
    if (q.kind === "usenet_check") return usenetOk(q.candidate as SourceCandidate);
    return { candidates: [] };
  }, { mbBody: JSON.stringify({ recordings: [{ "artist-credit": [{ name: "Test Band" }], releases: [
    { title: "Blood Sugar", status: "Official", "track-count": 17, "artist-credit": [{ name: "Test Band" }], "release-group": { "primary-type": "Album" } },
  ] }] }) });
  const put = (releases: VerifiedAlbumRelease[]) =>
    h.cache.set(albumCacheKey(album.id), { albumId: album.id, resolvedAt: 0, expiresAt: Date.now() + 3_600_000, releases, exhausted: true }, 3_600_000);
  put([verifiedFor(album, "gh", { all: true })]);
  const ghId = "nzb:https://nzb.test/gh";
  const rejKey = `trk_rej_v1:${item.id}`;
  return { album, item, h, put, ghId, rejKey, searches, otherUrl: other.nzbUrl };
}

test("rejected copy: a single source the host came back for is remembered; the next answer leads with the other release of the song", () => {
  const { item, h, ghId, rejKey, otherUrl } = rejectedCopyHarness(true);
  const first = h.play(item);
  assert.deepEqual(first.sources.map((s) => s.id), [ghId], h.logs.join("\n"));
  assert.equal(h.cache.get(rejKey), null, "a first answer records nothing");
  // The host refused it (length off) and asks again with nothing excluded.
  advance(h, 10_000);
  const again = h.play(item);
  assert.deepEqual(h.cache.get<{ ids: string[] }>(rejKey)?.ids, [ghId]);
  assert.equal(again.sources.length, 2, h.logs.join("\n"));
  assert.equal(again.sources[0].release?.candidate?.nzbUrl, otherUrl, "the other release leads");
  assert.equal(again.sources[1].id, ghId, "the refused copy stays, last");
  assertAllChecked(again.sources);
  assert.ok(h.logs.some((l) => /^rejected-copy tr-\d+ ".*" demoted \(n=1\)$/.test(l)), h.logs.join("\n"));
  // Long after (not a repeat) it is still demoted: the memory is the track's, not the answer's.
  advance(h, 400_000);
  const later = h.play(item);
  assert.equal(later.sources[0].release?.candidate?.nzbUrl, otherUrl);
  assert.equal(later.sources[later.sources.length - 1].id, ghId);
});

test("rejected copy: a sibling release that serves the very file the host refused is refused with it; one with another file is not", () => {
  for (const sameFile of [true, false]) {
    const { item, album, h, put, ghId, rejKey, otherUrl } = rejectedCopyHarness(true);
    h.play(item);
    // A later search adds a second release of the same single: the refused file, or another file.
    put([verifiedFor(album, "gh", { all: true }), verifiedFor(album, "gh2", { all: true, file: sameFile ? undefined : "01 Hit Song 1 (other rip).flac" })]);
    advance(h, 10_000);
    const again = h.play(item);
    assert.deepEqual(h.cache.get<{ ids: string[]; files?: string[] }>(rejKey)?.files?.length, 1, "the refused file is remembered");
    const ids = again.sources.map((s) => s.id);
    if (sameFile) {
      assert.equal(again.sources[0].release?.candidate?.nzbUrl, otherUrl, `the other release of the song leads, not the sibling: ${ids.join(",")}`);
      assert.ok(ids.includes(ghId) && ids.includes("nzb:https://nzb.test/gh2"), "both stay, after it");
    } else {
      assert.equal(ids[0], "nzb:https://nzb.test/gh2", "a sibling with another file leads");
      assert.equal(ids[ids.length - 1], ghId);
    }
  }
});

test("rejected copy: when no other copy exists the refused one is still answered alone, and the search is not run again within FRESH_SEARCH_TTL_MS", () => {
  const { item, h, ghId, rejKey, searches } = rejectedCopyHarness(false);
  const guardKey = (id: string) => `fresh_search_v1:rej:${id}`;
  h.play(item);
  advance(h, 10_000);
  const again = h.play(item);
  assert.deepEqual(again.sources.map((s) => s.id), [ghId], "never zero sources when one exists");
  assertAllChecked(again.sources);
  assert.deepEqual(h.cache.get<{ ids: string[] }>(rejKey)?.ids, [ghId]);
  assert.ok(searches.some((q) => /blood sugar/i.test(q)), `the other release was searched: ${searches.join(" | ")}`);
  assert.ok(h.logs.some((l) => /no other copy found/.test(l)), h.logs.join("\n"));
  assert.equal(h.cache.get(guardKey(item.id)), 1, "the once-per-TTL guard is set where the search ended with nothing");
  // Presses within the TTL do not search the other releases again (the album's own repeat search is the older rule's).
  const other = () => searches.filter((q) => /blood sugar/i.test(q)).length;
  const sent = other();
  assert.ok(sent >= 1);
  for (let i = 0; i < 3; i++) {
    advance(h, 10_000);
    assert.deepEqual(h.play(item).sources.map((s) => s.id), [ghId]);
  }
  assert.equal(other(), sent, "no further search of the other releases inside the TTL");
});

test("rejected copy: the recording's remembered answer holds only the refused release: it is not answered as the other copy, the other releases are searched", () => {
  const { item, h, album, ghId, otherUrl, searches } = rejectedCopyHarness(true, true);
  h.cache.set(albumCacheKey("rec-USABC1200004"), { albumId: "rec-USABC1200004", resolvedAt: 0, expiresAt: Date.now() + 3_600_000, releases: [verifiedFor(album, "gh", { all: true })] }, 3_600_000);
  h.play(item);
  advance(h, 10_000);
  const again = h.play(item);
  assert.equal(again.sources[0].release?.candidate?.nzbUrl, otherUrl, h.logs.join("\n"));
  assert.equal(again.sources[again.sources.length - 1].id, ghId);
  assert.equal(again.sources.filter((s) => s.id === ghId).length, 1, "the refused copy once");
  assert.ok(searches.some((q) => /blood sugar/i.test(q)), searches.join(" | "));
});

test("rejected copy: an answer of two sources followed by a repeat records nothing", () => {
  const album = albumOf("al-9602", "Test Band", "Test Album", 2001, trackTitles("Disc Song", 3), {}, 254);
  const item = trackItemFor(album, 0);
  const h = harness(album, () => ({ candidates: [] }));
  h.cache.set(albumCacheKey(album.id), { albumId: album.id, resolvedAt: 0, expiresAt: Date.now() + 3_600_000, exhausted: true, releases: [verifiedFor(album, "a", { all: true, score: 200 }), verifiedFor(album, "b", { all: true, score: 100 })] }, 3_600_000);
  const labels = (r: { sources: Array<{ label?: string }> }) => r.sources.map((s) => s.label);
  assert.deepEqual(labels(h.play(item)), ["FLAC a", "FLAC b"]);
  for (let i = 0; i < 3; i++) {
    advance(h, 10_000);
    assert.deepEqual(labels(h.play(item)), ["FLAC a", "FLAC b"], `repeat ${i + 1}`);
  }
  assert.equal(h.cache.get(`trk_rej_v1:${item.id}`), null);
  assert.ok(h.logs.every((l) => !/rejected-copy/.test(l)));
});

test("rejected copy: a press outside the 5-60 s repeat window records nothing", () => {
  const { item, h, rejKey } = rejectedCopyHarness(true);
  h.play(item);
  advance(h, 2_000);
  h.play(item);
  assert.equal(h.cache.get(rejKey), null, "under 5 s is not a repeat");
  advance(h, 70_000);
  h.play(item);
  assert.equal(h.cache.get(rejKey), null, "over 60 s is not a repeat");
});

test("rejected copy: an explicit client.exclude still removes sources and starts no search for other copies", () => {
  const { item, h, ghId, rejKey, searches, put, album } = rejectedCopyHarness(true);
  put([verifiedFor(album, "gh", { all: true }), verifiedFor(album, "gh2", { all: true, score: 50 })]);
  h.play(item);
  advance(h, 10_000);
  const ex = h.play(item, [ghId]);
  assert.deepEqual(ex.sources.map((s) => s.id), ["nzb:https://nzb.test/gh2"], "only client.exclude removes a source");
  assertAllChecked(ex.sources);
  assert.equal(h.cache.get(rejKey), null);
  assert.equal(searches.length, 0, "no search of other releases");
});

test("rejected copy: an entry older than 24 h no longer demotes; at most 8 ids are kept, newest last", () => {
  const { item, h, put, album, ghId, rejKey } = rejectedCopyHarness(false);
  put([verifiedFor(album, "gh", { all: true }), verifiedFor(album, "other", { all: true, score: 50 })]);
  const labels = (r: { sources: Array<{ label?: string }> }) => r.sources.map((s) => s.label);
  h.cache.set(rejKey, { ids: [ghId], at: h.env.now() }, 48 * 3_600_000);
  assert.deepEqual(labels(h.play(item)), ["FLAC other", "FLAC gh"], "inside 24 h the refused copy is last");
  advance(h, 25 * 3_600_000);
  h.cache.set(albumCacheKey(album.id), { albumId: album.id, resolvedAt: 0, expiresAt: h.env.now() + 3_600_000, releases: [verifiedFor(album, "gh", { all: true }), verifiedFor(album, "other", { all: true, score: 50 })], exhausted: true }, 3_600_000);
  assert.deepEqual(labels(h.play(item)), ["FLAC gh", "FLAC other"], "older than 24 h: the order is the ranking's again");
  // The cap: the ninth id pushes the oldest out.
  const ten = Array.from({ length: 10 }, (_, i) => `nzb:https://nzb.test/r${i}`);
  h.cache.set(rejKey, { ids: ten.slice(0, 8), at: h.env.now() }, 48 * 3_600_000);
  put([verifiedFor(album, "r8", { all: true })]);
  h.cache.delete(`served_v1:${item.id}`);
  h.cache.set(`served_v1:${item.id}`, { at: h.env.now() - 10_000, offered: ["nzb:https://nzb.test/r8"], refused: [] }, 300_000);
  h.play(item);
  assert.deepEqual(h.cache.get<{ ids: string[] }>(rejKey)?.ids, [...ten.slice(1, 8), "nzb:https://nzb.test/r8"]);
});

test("fix 2: probing does not stop at a lone archive member or partial release; whole plain files lead", () => {
  const album = albumOf("al-9504", "Test Band", "Test Album", 2001, trackTitles("Disc Song", 8), {}, 240);
  const item = trackItemFor(album, 2);
  const mk = (n: number): SourceCandidate => ({ title: `Test Band - Test Album (2001) FLAC r${n}`, indexer: "NZBgeek", nzbUrl: `https://nzb.test/r${n}`, size: 250_000_000 });
  const boxMembers = [2, 3, 4].map((i, k) => ({ index: k, path: `Box/CD3/${pad2(i + 1)} Disc Song ${i + 1}.flac`, size: 30_000_000 }));
  const answer = (withWhole: boolean) => (q: SourceQuery) => {
    if (q.kind === "indexer_search") return { candidates: withWhole ? [mk(1), mk(3)] : [mk(1)] };
    if (q.kind === "release_files") {
      const c = q.candidate as SourceCandidate;
      if (c.nzbUrl === "https://nzb.test/r1") return { candidates: [{ ...c, files: [{ index: 0, path: "box.rar", size: 90_000_000, members: boxMembers }] }] };
      if (c.nzbUrl === "https://nzb.test/r2") return { candidates: [{ ...c, files: [{ index: 0, path: "other.rar", size: 90_000_000, members: boxMembers.map((m) => ({ ...m, path: m.path.replace("CD3", "CD4") })) }] }] };
      return { candidates: [{ ...c, files: filesOf(album.tracks.map((t, i) => `${pad2(i + 1)} ${t.title}.flac`)) }] };
    }
    if (q.kind === "usenet_check") return usenetOk(q.candidate as SourceCandidate);
    return { candidates: [] };
  };
  const timed = (h: ReturnType<typeof harness>) => {
    let clock = 1_760_000_000_000;
    h.env.now = () => clock;
    const inner = h.env.sources.resolve;
    h.env.sources.resolve = (q) => { clock += 450; return inner(q); };
    return h;
  };
  // A lone archive member, then more candidates: the loop goes on and finds the plain whole album.
  const h = timed(harness(album, answer(true)));
  const r = h.play(item);
  assert.equal(r.sources.length, 2, h.logs.join("\n"));
  assert.equal(r.sources[0].release?.candidate?.nzbUrl, "https://nzb.test/r3", "the whole plain album leads");
  assert.ok(/partial/.test(r.sources[1].label || ""), "the member follows");
  // With nothing else to find, the lone member is still offered once the candidates are exhausted.
  const h2 = timed(harness(album, answer(false)));
  const r2 = h2.play(item);
  assert.equal(r2.sources.length, 1);
  assert.match(r2.sources[0].label || "", /partial/);
});

test("fix 2: in a box set (many more files than the album) a member in a folder named for another version is not the track", () => {
  const album = albumOf("al-9505", "Test Band", "Test Album", 2001, ["Alpha", "Bravo", "Charlie", "Delta"], {}, 240);
  const files = (dir: string) => [
    ...["Alpha", "Bravo", "Charlie", "Delta", "Echo", "Foxtrot", "Golf"].map((t, i) => ({ index: i, path: `Box/CD1/${pad2(i + 1)} ${t}.flac`, size: 30_000_000 })),
    { index: 20, path: `Box/${dir}/01 Alpha.flac`, size: 30_000_000 },
  ];
  // The CD1 member serves Alpha in every case; look at what the remix-folder file did.
  const mapped = (dir: string, release?: string) => matchTracksInRelease(album, release || "Test Band - Test Album Box (6-CD) FLAC", files(dir), "flac_preferred").tracks[album.tracks[0].id]?.file;
  assert.equal(mapped("CD4 Remixes"), "Box/CD1/01 Alpha.flac");
  assert.equal(mapped("CD2 Bonus"), "Box/CD1/01 Alpha.flac");
  // Only the remix-folder file exists for a track: refused.
  const only = matchTracksInRelease(album, "Test Band - Test Album Box (6-CD) FLAC", [
    ...["Echo", "Foxtrot", "Golf", "Hotel", "India", "Juliet", "Kilo"].map((t, i) => ({ index: i, path: `Box/CD1/${pad2(i + 1)} ${t}.flac`, size: 30_000_000 })),
    { index: 20, path: "Box/CD4 Remixes/01 Alpha.flac", size: 30_000_000 },
    { index: 21, path: "Box/CD5 Live at Wembley/02 Bravo.flac", size: 30_000_000 },
    { index: 22, path: "Box/CD6 Bonus/03 Charlie.flac", size: 30_000_000 },
  ], "flac_preferred");
  // Found once or not: a file in a folder named for another version is not the plain track.
  assert.deepEqual(Object.keys(only.tracks), [album.tracks[2].id], "only the bonus-disc file serves");
  const twice = matchTracksInRelease(album, "Test Band - Test Album Box (6-CD) FLAC", [
    ...["Echo", "Foxtrot", "Golf", "Hotel", "India", "Juliet", "Kilo"].map((t, i) => ({ index: i, path: `Box/CD1/${pad2(i + 1)} ${t}.flac`, size: 30_000_000 })),
    { index: 20, path: "Box/CD1/01 Alpha.flac", size: 30_000_000 },
    { index: 21, path: "Box/CD4 Remixes/01 Alpha.flac", size: 30_000_000 },
  ], "flac_preferred");
  assert.equal(twice.tracks[album.tracks[0].id]?.file, "Box/CD1/01 Alpha.flac", "found twice: the remix folder's file is not it");
  // A live box set: the same folder is the release's own version.
  const live = matchTracksInRelease(album, "Test Band - Live at Wembley Box (6-CD) FLAC", [
    ...["Echo", "Foxtrot", "Golf", "Hotel", "India", "Juliet", "Kilo"].map((t, i) => ({ index: i, path: `Box/CD1/${pad2(i + 1)} ${t}.flac`, size: 30_000_000 })),
    { index: 21, path: "Box/CD5 Live at Wembley/02 Bravo.flac", size: 30_000_000 },
  ], "flac_preferred");
  assert.deepEqual(Object.keys(live.tracks), [album.tracks[1].id]);
});

test("fix 5: on the recording path catalogue labels are optional, real version differences are not; featured artists are copied", () => {
  const rec = (title: string, extra: Partial<CanonicalAlbum["tracks"][number]> = {}): CanonicalAlbum => {
    const a = albumOf("al-9506", "The Band", "The Last Waltz", 2002, [title], { recordingTarget: { releaseTrackCount: 54 } });
    a.tracks[0] = { ...a.tracks[0], artistName: "The Band", ...extra };
    return a;
  };
  const filler = filesOf(trackTitles("Filler", 12).map((t, i) => `${pad2(i + 2)} ${t}.flac`)).map((f, i) => ({ ...f, index: i + 1 }));
  const serves = (album: CanonicalAlbum, name: string, release = "The Band - The Last Waltz (40th Anniversary) [FLAC]") =>
    Object.keys(matchTracksInRelease(album, release, [{ index: 0, path: name, size: 30_000_000 }, ...filler], "flac_preferred").tracks).includes(album.tracks[0].id);
  const wanted = rec("Caravan (feat. Van Morrison) (Concert Version)", { featuredArtists: ["Van Morrison"] });
  for (const ok of ["01 Caravan.flac", "Caravan (Live).flac", "01 Caravan (feat. Van Morrison).flac", "Caravan (Concert Version).flac", "The Band - Caravan.flac", "Van Morrison - Caravan.flac"]) {
    assert.equal(serves(wanted, ok), true, ok);
  }
  for (const bad of ["Caravan (Remix).flac", "Caravan (Acoustic).flac", "Caravan (Instrumental).flac", "Caravan (Demo).flac", "Caravan (Karaoke Version).flac", "Caravan (Cover).flac", "Caravan (Radio Edit).flac", "Somebody Else - Caravan.flac"]) {
    assert.equal(serves(wanted, bad), false, bad);
  }
  // Without the featured artist known, the featured artist's own lead is a foreign one.
  assert.equal(serves(rec("Caravan (feat. Van Morrison) (Concert Version)"), "Van Morrison - Caravan.flac"), false);
  // A studio wanted title: live and the other versions are still refused; the album label is optional.
  const studio = rec("Caravan (Album Version)");
  assert.equal(serves(studio, "Caravan.flac"), true);
  assert.equal(serves(studio, "Caravan (Live).flac"), false, "live is not studio");
  assert.equal(serves(studio, "Caravan (Remix).flac"), false);
  assert.equal(serves(rec("Caravan (Single Version)"), "Caravan.flac"), true);
  assert.equal(serves(rec("Caravan"), "Caravan (Live).flac"), false);
  // The same labels are strict for a whole album (not the recording path).
  const album = albumOf("al-9507", "The Band", "The Last Waltz", 2002, ["Caravan (Concert Version)", "Other One", "Third One", "Fourth One"]);
  // (Changed in build 19: a release of this very album forgives the catalogue label; another release does not.)
  assert.equal(Object.keys(matchTracksInRelease(album, "The Band - The Last Waltz [FLAC]", filesOf(["Caravan.flac", "Other One.flac", "Third One.flac", "Fourth One.flac"]), "flac_preferred").tracks).includes(album.tracks[0].id), true);
  assert.equal(Object.keys(matchTracksInRelease(album, "The Band - Big Band Greats [FLAC]", filesOf(["Caravan.flac", "Other One.flac", "Third One.flac", "Fourth One.flac"]), "flac_preferred").tracks).includes(album.tracks[0].id), false);

  // recordingAlbum copies the featured artists from the item.
  const base = albumOf("al-9508", "Hozier", "Some Album", 2020, ["Caravan (feat. Van Morrison) (Concert Version)", "Two", "Three"]);
  const h = harness(base, () => ({ candidates: [] }), { mbBody: JSON.stringify({ recordings: [{ "artist-credit": [{ name: "The Band" }], releases: [
    { title: "The Last Waltz", status: "Official", "track-count": 54, "artist-credit": [{ name: "The Band" }], "release-group": { "primary-type": "Album", "secondary-types": ["Live"] } },
  ] }] }) });
  const item = trackItemFor(base, 0);
  item.hints = { ...(item.hints || {}), isrc: "USWB19903716", trackArtistName: "The Band" };
  item.fields = { ...(item.fields || {}), featuredArtists: ["Van Morrison"] };
  h.cache.set(albumCacheKey(base.id), { albumId: base.id, resolvedAt: 0, expiresAt: Date.now() + 3_600_000, releases: [], negative: true }, 3_600_000);
  h.play(item);
  const synth = h.cache.get<CanonicalAlbum>("album_v2:rec-USWB19903716-0");
  assert.deepEqual(synth?.tracks[0].featuredArtists, ["Van Morrison"]);
});

test("fix 3: the song is searched for after the album gave nothing for it: labels stripped, a short form for a long title, one search per call, remembered across calls", () => {
  const title = "Fade To Black (Metallica Tribute Live with Symphony Orchestra)";
  const album = albumOf("al-9510", "SaD - Symphony and Metallica", "Live Tribute Night", 2024, [title, "Master of Puppets", "One"], {}, 300);
  const single: SourceCandidate = { title: "SaD - Fade To Black (2024) [FLAC]", indexer: "NZBgeek", nzbUrl: "https://nzb.test/sad", size: 60_000_000 };
  const sent: string[] = [];
  const h = harness(album, (q) => {
    if (q.kind === "indexer_search") { sent.push(q.query || ""); return { candidates: q.query === "SaD Fade To Black" ? [single] : [] }; }
    if (q.kind === "release_files") return { candidates: [{ ...single, files: filesOf([`SaD - ${title}.flac`], 50_000_000) }] };
    if (q.kind === "usenet_check") return usenetOk(single);
    return { candidates: [] };
  });
  const item = trackItemFor(album, 0);
  let perCall: number[] = [];
  let r = h.resolver.resolve({ item });
  for (let i = 0; i < 20; i++) {
    const before = sent.length;
    perCall.push(0);
    if (!r.pending) break;
    r = h.resolver.resolve({ item });
    perCall[perCall.length - 1] = sent.length - before;
  }
  assert.equal(r.sources.length, 1, `${sent.join(" | ")}\n${h.logs.join("\n")}`);
  assert.equal(r.sources[0].release?.candidate?.nzbUrl, "https://nzb.test/sad");
  const album0 = sent.findIndex((q) => /Live Tribute Night/.test(q));
  const long = sent.indexOf("SaD Symphony and Metallica Fade To Black");
  const short = sent.indexOf("SaD Fade To Black");
  // Cold start: the song's first query is started in the first call, beside the album's own query.
  assert.ok(album0 >= 0 && album0 <= 1 && long >= 0 && long <= 1 && short > Math.max(album0, long), `order: ${sent.join(" | ")}`);
  assert.ok(perCall.every((n) => n <= 1), `at most one search per call: ${perCall.join(",")}`);
  assert.equal(sent.filter((q) => q === "SaD Fade To Black").length, 1, "each query once");
  // Remembered for a few minutes: the state lists what was tried.
  const state = h.cache.get<{ tried: string[] }>(`trk_q_v2:${album.id}:${album.tracks[0].id}`);
  assert.ok(state?.tried.includes("SaD Symphony and Metallica Fade To Black"), JSON.stringify(state));
});

test("fix 3: a multi-track album whose own release does not hold the song: the song query is sent, with labels stripped", () => {
  const titles = ["Caravan (feat. Van Morrison) (Album Version)", ...trackTitles("Waltz Song", 5)];
  const album = albumOf("al-9511", "The Band", "The Last Waltz", 2002, titles, {}, 240);
  const own: SourceCandidate = { title: "The Band - The Last Waltz (2002) [FLAC]", indexer: "NZBgeek", nzbUrl: "https://nzb.test/waltz", size: 200_000_000 };
  const lone: SourceCandidate = { title: "The Band - Caravan [FLAC]", indexer: "NZBgeek", nzbUrl: "https://nzb.test/caravan", size: 30_000_000 };
  const sent: string[] = [];
  const h = harness(album, (q) => {
    if (q.kind === "indexer_search") { sent.push(q.query || ""); return { candidates: /caravan/i.test(q.query || "") ? [lone] : [own] }; }
    if (q.kind === "release_files") {
      const files = q.candidate!.nzbUrl === "https://nzb.test/waltz"
        ? filesOf(titles.slice(1).map((t, i) => `${pad2(i + 2)} ${t}.flac`))
        : filesOf(["The Band - Caravan.flac"], 25_000_000);
      return { candidates: [{ ...q.candidate!, files }] };
    }
    if (q.kind === "usenet_check") return usenetOk(q.candidate!);
    return { candidates: [] };
  });
  const r = h.play(trackItemFor(album, 0));
  assert.equal(r.sources.length, 1, `${sent.join(" | ")}\n${h.logs.join("\n")}`);
  assert.equal(r.sources[0].release?.candidate?.nzbUrl, "https://nzb.test/caravan");
  assert.ok(sent.includes("The Band Caravan"), sent.join(" | "));
  assert.ok(!sent.some((q) => /concert|version|feat/i.test(q)), "no catalogue labels in a query");
  // The album's other tracks are still served by the album's own release.
  assert.equal(h.play(trackItemFor(album, 2)).sources[0].release?.candidate?.nzbUrl, "https://nzb.test/waltz");
});

test("fix 3: a title with a part tail is also searched without it", () => {
  const album = albumOf("al-9512", "Silent Hill", "Этот город, часть 1", 2022, ["Этот город", "Другая песня", "Третья песня"]);
  const sent: string[] = [];
  const h = harness(album, (q) => { if (q.kind === "indexer_search") sent.push(q.query || ""); return { candidates: [] }; });
  h.play(trackItemFor(album, 0));
  assert.ok(sent.includes("Silent Hill Этот город часть 1"), sent.join(" | "));
  assert.ok(sent.includes("Silent Hill Этот город"), `without the tail: ${sent.join(" | ")}`);
});

test("fix 3: song query variants drop credits and catalogue labels, shorten long titles, drop part tails", () => {
  const v = (a: string, t: string) => trackQueryVariants(a, t);
  assert.deepEqual(v("The Band", "Caravan (feat. Van Morrison) (Concert Version)"), ["The Band Caravan"]);
  assert.deepEqual(v("Nirvana", "Come As You Are - Live"), ["Nirvana Come As You Are"]);
  assert.deepEqual(v("X", "Song (From \"The Movie\") - 2011 Remaster"), ["X Song"]);
  assert.deepEqual(v("SaD - Symphony and Metallica", "Fade To Black (Metallica Tribute Live with Symphony Orchestra)"), ["SaD Symphony and Metallica Fade To Black", "SaD Fade To Black"]);
  assert.deepEqual(v("Silent Hill", "Этот город, часть 1"), ["Silent Hill Этот город часть 1", "Silent Hill Этот город"]);
  assert.deepEqual(v("Y", "Hits Vol. 2"), ["Y Hits Vol 2", "Y Hits"]);
  assert.deepEqual(v("Bestia Metálica", "Solo Vivire"), ["Bestia Metalica Solo Vivire"]);
  assert.equal(coreTrackTitle("(I Can't Get No) Satisfaction"), "(I Can't Get No) Satisfaction", "a leading bracket is part of the title");
  assert.equal(coreTrackTitle("(Live)"), "(Live)", "never empty");
});

test("fix 4: a single is looked for on a release named for the artist or a compilation, not dropped by its name; at most 4 are listed", () => {
  const accidental = albumOf("al-9520", "k.d. lang", "Accidental Tattoo", 2026, ["Accidental Tattoo"], {}, 230);
  const tenth: SourceCandidate = { title: "2016 - case_lang_veirs (10th Anniversary Edition) [MP3]", indexer: "SlskSource", size: 220_000_000, pluginRelease: { plugin: "community.slsksource", id: "tenth" } };
  const noise: SourceCandidate = { title: "Somebody Else - Another Record [FLAC]", indexer: "SlskSource", size: 220_000_000, pluginRelease: { plugin: "community.slsksource", id: "noise" } };
  const tenthFiles = [...trackTitles("Case Song", 26).map((t, i) => `${pad2(i + 1)} - ${t}.mp3`), "27 - Accidental Tattoo.mp3"];
  const h = harness(accidental, (q) => {
    if (q.kind === "indexer_search") return { candidates: [tenth, noise] };
    if (q.kind === "release_files") return { candidates: [{ ...q.candidate!, files: filesOf(q.candidate!.pluginRelease!.id === "tenth" ? tenthFiles : ["01 - Unrelated.mp3"], 8_000_000) }] };
    return { candidates: [] };
  });
  const r = h.play(trackItemFor(accidental, 0));
  assert.equal(r.sources.length, 1, h.logs.join("\n"));
  assert.equal(r.sources[0].release?.candidate?.pluginRelease?.id, "tenth");
  assert.equal(r.sources[0].release?.fileIndex, 26);
  assert.match(r.sources[0].label || "", /partial/);

  // MØ on a compilation named for another band: a "presents" release is listed.
  const mo = albumOf("al-9521", "MØ", "Attack of the Ghost Riders", 2023, ["Attack of the Ghost Riders"], {}, 200);
  const rip: SourceCandidate = { title: "Raveonettes Presents - Rip It Off (320)", indexer: "SlskSource", size: 120_000_000, pluginRelease: { plugin: "community.slsksource", id: "rip" } };
  const h2 = harness(mo, (q) => {
    if (q.kind === "indexer_search") return { candidates: [rip] };
    if (q.kind === "release_files") return { candidates: [{ ...rip, files: filesOf([...trackTitles("Cover", 11).map((t, i) => `${pad2(i + 1)} - ${t}.mp3`), "12 - MØ - Attack of the Ghost Riders.mp3"], 8_000_000) }] };
    return { candidates: [] };
  });
  const r2 = h2.play(trackItemFor(mo, 0));
  assert.equal(r2.sources.length, 1, h2.logs.join("\n"));
  assert.equal(r2.sources[0].release?.fileIndex, 11);

  // At most 4 such releases are listed per search, those sharing the artist first.
  const many: SourceCandidate[] = [
    ...Array.from({ length: 6 }, (_, i) => ({ title: `Various Artists - Hits ${i} [MP3]`, indexer: "SlskSource", size: 100_000_000 + i, pluginRelease: { plugin: "community.slsksource", id: `va${i}` } })),
    { title: "k.d. lang - Ingenue [MP3]", indexer: "SlskSource", size: 90_000_000, pluginRelease: { plugin: "community.slsksource", id: "own" } },
  ];
  const listed: string[] = [];
  const h3 = harness(accidental, (q) => {
    if (q.kind === "indexer_search") return { candidates: many };
    if (q.kind === "release_files") { listed.push(q.candidate!.pluginRelease!.id); return { candidates: [{ ...q.candidate!, files: filesOf(["01 - Nothing.mp3"], 8_000_000) }] }; }
    return { candidates: [] };
  });
  h3.play(trackItemFor(accidental, 0));
  const firstSearch = listed.slice(0, listed.length);
  assert.ok(firstSearch.includes("own"), "the release naming the artist is listed");
  assert.ok(listed.filter((id) => id.startsWith("va")).length <= 3, `at most 4 maybes in all: ${listed.join(",")}`);
  assert.ok(listed.length <= 4, `at most 4 listed: ${listed.join(",")}`);

  // An album of many tracks is not looked at this way in its own search: such a name is still dropped.
  const five = albumOf("al-9522", "k.d. lang", "Some Long Album", 2020, trackTitles("Long Song", 6));
  const h4 = harness(five, (q) => {
    if (q.kind === "indexer_search") return { candidates: [tenth] };
    if (q.kind === "release_files") return { candidates: [{ ...tenth, files: filesOf(["01 - Long Song 1.mp3"], 8_000_000) }] };
    return { candidates: [] };
  });
  h4.play(trackItemFor(five, 0));
  assert.ok(h4.logs.some((l) => /dropped 1 of 1 at name ranking: album title mismatch/.test(l)), h4.logs.join("\n"));

  // Safety: a remix of the song on such a release is no match.
  const h5 = harness(accidental, (q) => {
    if (q.kind === "indexer_search") return { candidates: [tenth] };
    if (q.kind === "release_files") return { candidates: [{ ...tenth, files: filesOf(["01 - Case Song 1.mp3", "27 - Accidental Tattoo (Remix).mp3", "28 - Accidental Tattoo (Live).mp3"], 8_000_000) }] };
    return { candidates: [] };
  });
  assert.equal(h5.play(trackItemFor(accidental, 0)).sources.length, 0);
});

test("fix 7: the recording path says why it stops; each served source has one line with file, length and tolerance", () => {
  const album = albumOf("al-9530", "Test Band", "Test Album", 2001, trackTitles("Disc Song", 3), {}, 200);
  const h = harness(album, () => ({ candidates: [] }));
  const item = trackItemFor(album, 0);
  h.cache.set(albumCacheKey(album.id), { albumId: album.id, resolvedAt: 0, expiresAt: Date.now() + 3_600_000, releases: [], negative: true }, 3_600_000);
  const r = h.play(item);
  assert.equal(r.sources.length, 0);
  assert.ok(h.logs.some((l) => /resolve-recording: tr-953001 "Disc Song 1" stops: no valid ISRC/.test(l)), h.logs.join("\n"));
  assert.ok(h.logs.every((l) => !l.includes("\n") && l.length < 400), "single-line, compact");
  // A served source.
  h.cache.set(albumCacheKey(album.id), { albumId: album.id, resolvedAt: 0, expiresAt: Date.now() + 3_600_000, exhausted: true, releases: [verifiedFor(album, "rel-a", { all: true })] }, 3_600_000);
  h.logs.length = 0;
  assert.equal(h.play(item).sources.length, 1);
  const line = h.logs.find((l) => l.startsWith("serve "));
  assert.ok(line && /"rel-a"/.test(line) && /file="01 Disc Song 1\.flac"/.test(line) && /dur=200s/.test(line) && /tol=7/.test(line), String(line));
});

test("fix 6: another volume is refused by name as before, but listed last when the request names no volume; only an exact title counts", () => {
  const album = albumOf("al-9540", "Delaney Davidson", "Sad But True", 2020, ["Travelling Creature", "Song Two", "Song Three", "Song Four"], {}, 190);
  const vol1: SourceCandidate = { title: "Delaney Davidson & Marlon Williams - Sad But True: Volume 1 (2012) MP3", indexer: "DrunkenSlug", nzbUrl: "https://nzb.test/vol1", size: 60_000_000 };
  const other: SourceCandidate = { title: "Delaney Davidson - Sad But True [FLAC]", indexer: "NZBgeek", nzbUrl: "https://nzb.test/flac", size: 150_000_000 };
  // The gate itself is unchanged.
  assert.equal(preScoreAlbumCandidate(vol1, { artistName: "Delaney Davidson", title: "Sad But True", year: 2020, releaseType: "album", durationSec: 760 }, "flac_preferred").accepted, false);
  assert.equal(isWrongVersionRelease(vol1.title!, "Sad But True: Volume 3", "Delaney Davidson").rejected, true, "a request with another volume number still refuses");
  const listed: string[] = [];
  const run = (volFiles: string[], others: SourceCandidate[]) => {
    listed.length = 0;
    const h = harness(album, (q) => {
      if (q.kind === "indexer_search") return { candidates: [vol1, ...others] };
      if (q.kind === "release_files") {
        listed.push(q.candidate!.nzbUrl!);
        return { candidates: [{ ...q.candidate!, files: filesOf(q.candidate!.nzbUrl === vol1.nzbUrl ? volFiles : ["01 - Unrelated One.flac", "02 - Unrelated Two.flac", "03 - Unrelated Three.flac"], 6_000_000) }] };
      }
      if (q.kind === "usenet_check") return usenetOk(q.candidate!);
      return { candidates: [] };
    });
    return h.play(trackItemFor(album, 0));
  };
  // Exact title on the volume: served (last, as a partial source), after the other release was looked at.
  const ok = run(["01 - Travelling Creature.mp3", "02 - Other A.mp3", "03 - Other B.mp3", "04 - Other C.mp3"], [other]);
  assert.equal(ok.sources.length, 1);
  assert.equal(ok.sources[0].release?.candidate?.nzbUrl, vol1.nzbUrl);
  assert.equal(listed[listed.length - 1], vol1.nzbUrl, "listed last");
  assert.ok(listed.indexOf(other.nzbUrl!) < listed.indexOf(vol1.nzbUrl!));
  // A near title or another version is no exact title.
  assert.equal(run(["01 - Travelling Creatures.mp3", "02 - Other A.mp3"], [other]).sources.length, 0);
  assert.equal(run(["01 - Travelling Creature (Live).mp3", "02 - Other A.mp3"], [other]).sources.length, 0);
  assert.equal(run(["01 - Other.mp3"], []).sources.length, 0);
});

test("fix 8 (partly): a numbered part of a Usenet post is probed after the same name without one", () => {
  const album = { artistName: "Gorillaz", title: "Gorillaz", year: 2001, releaseType: "album" as const, durationSec: 2400 };
  const whole = preScoreAlbumCandidate({ title: "Gorillaz - Gorillaz (2001) [FLAC]", nzbUrl: "https://nzb.test/w", size: 300_000_000 }, album, "flac_preferred");
  const part = preScoreAlbumCandidate({ title: "[3/17] Gorillaz - Gorillaz (2001) [FLAC]", nzbUrl: "https://nzb.test/p", size: 300_000_000 }, album, "flac_preferred");
  assert.equal(whole.accepted, true);
  assert.equal(part.accepted, true);
  assert.ok(part.score < whole.score - 5, `${part.score} vs ${whole.score}`);
});

test("fix 1b: a repeat whose resumed search stays unfinished still answers with the sources it has, every time", () => {
  const album = albumOf("al-9600", "Test Band", "Test Album", 2001, trackTitles("Disc Song", 6), {}, 254);
  const item = trackItemFor(album, 1);
  const h = harness(album, (q) => q.kind === "indexer_search"
    ? ({ candidates: [], pending: [{ indexerId: "slow", indexer: "S" }], indexers: [{ indexerId: "slow", status: "pending" }] } as never)
    : { candidates: [] });
  h.cache.set(albumCacheKey(album.id), { albumId: album.id, resolvedAt: 0, expiresAt: Date.now() + 3_600_000, releases: [verifiedFor(album, "a", { all: true, score: 200 }), verifiedFor(album, "b", { all: true, score: 100 })], exhausted: false, resumes: 0 }, 3_600_000);
  const first = h.resolver.resolve({ item });
  assert.deepEqual(first.sources.map((s) => s.label), ["FLAC a", "FLAC b"]);
  // The host refused a, played b and asks again, many times, while the indexers never finish.
  for (let i = 0; i < 40; i++) {
    advance(h, i % 2 ? 1500 : 10_000);
    const r = h.resolver.resolve({ item });
    assert.ok(!r.pending, `ask ${i + 1} must not leave the listener waiting`);
    assert.deepEqual(r.sources.map((s) => s.label), ["FLAC a", "FLAC b"], `ask ${i + 1}`);
    assertAllChecked(r.sources, `ask ${i + 1}`);
  }
});

test("build 19 / 1: an exhausted record with one source the host keeps coming back to: one fresh search, [new, old]; nothing new keeps [old], never pending", () => {
  const album = albumOf("al-9550", "Test Band", "Test Album", 2001, trackTitles("Disc Song", 5), {}, 240);
  const item = trackItemFor(album, 1);
  const one: SourceCandidate = { title: "Test Band - Test Album (2001) [FLAC]", indexer: "NZBgeek", nzbUrl: "https://nzb.test/one", size: 150_000_000 };
  const two: SourceCandidate = { title: "Test Band - Test Album (2001) FLAC", indexer: "NZBgeek", nzbUrl: "https://nzb.test/two", size: 150_000_000 };
  const setup = (found: SourceCandidate[]) => {
    const sent: string[] = [];
    const h = harness(album, (q) => {
      if (q.kind === "indexer_search") { sent.push(q.query || ""); return { candidates: /Test Album$/.test(q.query || "") ? found : [] }; }
      if (q.kind === "release_files") return { candidates: [{ ...(q.candidate as SourceCandidate), files: filesOf(album.tracks.map((t, i) => `${pad2(i + 1)} ${t.title}.flac`)) }] };
      if (q.kind === "usenet_check") return usenetOk(q.candidate as SourceCandidate);
      return { candidates: [] };
    });
    h.cache.set(albumCacheKey(album.id), {
      albumId: album.id, resolvedAt: 0, expiresAt: Date.now() + 3_600_000, exhausted: true, resumes: 3, probedRefs: ["nzb:https://nzb.test/one"],
      releases: [{ ...verifiedFor(album, "one", { all: true }), releaseId: "nzb:https://nzb.test/one", candidate: one }],
    }, 3_600_000);
    return { h, sent };
  };
  // A second release exists: found by the fresh search, new first, old kept.
  const a = setup([one, two]);
  assert.equal(a.h.play(item).sources.length, 1);
  advance(a.h, 10_000);
  const r = a.h.play(item);
  assert.deepEqual(r.sources.map((s) => s.id), ["nzb:https://nzb.test/two", "nzb:https://nzb.test/one"], a.h.logs.join("\n"));
  assertAllChecked(r.sources);
  // Nothing new: the old source answers every time, no pending, one fresh album search in 10 minutes.
  const b = setup([one]);
  b.h.play(item);
  for (let i = 0; i < 6; i++) {
    advance(b.h, 10_000);
    const x = b.h.resolver.resolve({ item });
    assert.ok(!x.pending, `call ${i + 1} is not pending`);
    assert.deepEqual(x.sources.map((s) => s.id), ["nzb:https://nzb.test/one"]);
    assertAllChecked(x.sources);
  }
  const albumSearches = () => b.sent.filter((q) => /Test Album$/.test(q)).length;
  assert.equal(albumSearches(), 1, b.sent.join(" | "));
  // The song's own queries got their turn on the repeats.
  assert.ok(b.sent.some((q) => /Disc Song 2/.test(q)), `song query sent: ${b.sent.join(" | ")}`);
  // Ten minutes on, one more fresh search is allowed.
  advance(b.h, 11 * 60_000);
  b.h.play(item);
  advance(b.h, 10_000);
  b.h.resolver.resolve({ item });
  assert.equal(albumSearches(), 2, b.sent.join(" | "));
});

test("build 19 / 2: on the album path a release of this album serves a title with catalogue labels from a plain file", () => {
  const titles = ["Caravan (feat. Van Morrison) (Concert Version)", ...trackTitles("Waltz Song", 53)];
  const album = albumOf("al-9560", "The Band", "The Last Waltz (Deluxe Version)", 2002, titles);
  const files = (first: string) => [first, ...titles.slice(1, 30).map((t, i) => `${pad2(i + 2)} ${t}.flac`)];
  const serves = (release: string, name: string) =>
    Object.keys(matchTracksInRelease(album, release, filesOf(files(name), 40_000_000), "flac_preferred").tracks).includes(album.tracks[0].id);
  const rel = "The Band - The Last Waltz [FLAC]";
  for (const ok of ["01 Caravan.flac", "14 Caravan.flac", "Caravan (feat. Van Morrison).flac", "01 Caravan (Concert Version).flac"]) assert.equal(serves(rel, ok), true, ok);
  for (const bad of ["01 Caravan (Remix).flac", "01 Caravan (Acoustic).flac", "01 Caravan (Demo).flac", "01 Caravan (Instrumental).flac", "01 Caravan (Karaoke).flac", "01 Caravan (Radio Edit).flac", "01 Caravan (Studio Version).flac"]) {
    assert.equal(serves(rel, bad), false, bad);
  }
  // A release that is not this album keeps the strict rule.
  assert.equal(serves("The Band - Big Band Classics [FLAC]", "01 Caravan.flac"), false);
});

test("build 19 / 3: candidates the call had no time to score are carried to the next call, likeliest first; 'Band, The' is 'The Band'", () => {
  const album = albumOf("al-9570", "The Band", "The Last Waltz", 2002, trackTitles("Waltz Song", 5), {}, 240);
  const noise = Array.from({ length: 20 }, (_, i): SourceCandidate => ({ title: `Protest Hero ${i} - Pacific Myth ${i} [FLAC]`, indexer: "NZBgeek", nzbUrl: `https://nzb.test/n${i}`, size: 150_000_000 }));
  const good: SourceCandidate = { title: "Band, The - The Last Waltz [FLAC]", indexer: "NZBgeek", nzbUrl: "https://nzb.test/good", size: 150_000_000 };
  let slow = true;
  const h = harness(album, (q) => {
    // The slow search is the album's own (the song query started beside it is answered at once).
    if (q.kind === "indexer_search") { if (slow && /last waltz/i.test(q.query || "")) { slow = false; advance(h, 3000); } return { candidates: [...noise, good] }; }
    if (q.kind === "release_files") return { candidates: [{ ...(q.candidate as SourceCandidate), files: filesOf(album.tracks.map((t, i) => `${pad2(i + 1)} ${t.title}.flac`)) }] };
    if (q.kind === "usenet_check") return usenetOk(q.candidate as SourceCandidate);
    return { candidates: [] };
  });
  const r = h.play(trackItemFor(album, 0));
  assert.equal(r.sources.length, 1, h.logs.join("\n"));
  assert.equal(r.sources[0].release?.candidate?.nzbUrl, "https://nzb.test/good");
  assert.ok(h.logs.some((l) => /unscored=\d+/.test(l)), "the first call did run out of time");
  assert.ok(!h.logs.some((l) => /dropped .*not scored: out of time/.test(l)), "never dropped for want of time");
  assert.equal(preScoreAlbumCandidate({ title: "Band, The - The Last Waltz, Disc 2 [FLAC]", nzbUrl: "https://nzb.test/d2", size: 300_000_000 }, { artistName: "The Band", title: "The Last Waltz", year: 2002, releaseType: "album", durationSec: 1200 }, "flac_preferred").accepted, true);
});

test("build 19 / 4: in a requested box set, the folder of the sub-album the track is known to sit on is listed first; the song query is sent on a repeat that has a source", () => {
  const titles = ["Risque", "Good Times", "Take It Off", "Telling Lies", "My Forbidden Lover", "Dance Dance Dance"];
  const album = albumOf("al-9580", "Chic", "The Studio Album Collection 1977-1992", 2014, titles, {}, 160);
  const item = trackItemFor(album, 3);
  const mk = (n: string): SourceCandidate => ({ title: n, indexer: "SlskSource", size: 400_000_000, pluginRelease: { plugin: "community.slsksource", id: n } });
  const cands = [mk("Chic - Studio Album Collection - CD02 [FLAC]"), mk("Chic - Studio Album Collection - CD03 [FLAC]"), mk("Chic - Studio Album Collection - Take It Off [FLAC]")];
  const listed: string[] = [];
  const sent: string[] = [];
  const h = harness(album, (q) => {
    if (q.kind === "indexer_search") { sent.push(q.query || ""); return { candidates: cands }; }
    if (q.kind === "release_files") { listed.push(q.candidate!.pluginRelease!.id); return { candidates: [{ ...q.candidate!, files: filesOf(["01 - Nothing Here.flac"], 30_000_000) }] }; }
    return { candidates: [] };
  });
  const rel = verifiedFor(album, "box", { trackIdx: 3, partial: true, file: "Box/1981 - Take It Off/5-05 - Telling Lies.flac" });
  h.cache.set(albumCacheKey(album.id), { albumId: album.id, resolvedAt: 0, expiresAt: Date.now() + 3_600_000, exhausted: false, resumes: 0, probedRefs: [], releases: [rel] }, 3_600_000);
  assert.equal(h.play(item).sources.length, 1);
  advance(h, 10_000);
  const r = h.play(item);
  assert.equal(r.sources.length, 1, "the known source answers throughout");
  assertAllChecked(r.sources);
  assert.match(listed[0], /Take It Off/, listed.join(" | "));
  // The search is used up: the song's query runs on later repeats, with the source still answering.
  for (let i = 0; i < 4; i++) { advance(h, 10_000); assert.equal(h.play(item).sources.length, 1); }
  assert.ok(sent.some((q) => /^Chic Telling Lies$/.test(q)), sent.join(" | "));
});

test("review b20 / 1: a known fallback source survives a fresh search and the song phase, on every call", () => {
  const album = albumOf("al-9650", "Test Band", "Test Album", 2001, trackTitles("Disc Song", 5), {}, 240);
  const item = trackItemFor(album, 1);
  const fb = { ...verifiedFor(album, "fb", { all: true }), isArchiveFallback: true, sourceKind: "usenet" as const };
  const check = (h: ReturnType<typeof harness>, upTo = 8) => {
    const first = h.play(item);
    assert.deepEqual(first.sources.map((s) => s.id), [fb.releaseId]);
    for (let i = 0; i <= upTo; i++) {
      advance(h, 10_000);
      const r = h.resolver.resolve({ item });
      assert.ok(!r.pending, `call ${i} is not pending`);
      assert.ok(r.sources.some((s) => s.id === fb.releaseId), `call ${i} keeps the fallback source`);
      assertAllChecked(r.sources, `call ${i}`);
    }
  };
  const put = (h: ReturnType<typeof harness>) =>
    h.cache.set(albumCacheKey(album.id), { albumId: album.id, resolvedAt: 0, expiresAt: Date.now() + 3_600_000, exhausted: true, resumes: 3, probedRefs: [], releases: [fb] }, 3_600_000);
  // The fresh search and the song queries find nothing.
  const h = harness(album, () => ({ candidates: [] }));
  put(h);
  check(h);
  // A song query verifies another release (holding other tracks only): the fallback is still in the record.
  const other: SourceCandidate = { title: "Test Band - Disc Song 2 (2001) [FLAC]", indexer: "NZBgeek", nzbUrl: "https://nzb.test/other", size: 100_000_000 };
  const h2 = harness(album, (q) => {
    if (q.kind === "indexer_search") return { candidates: /Disc Song 2$/.test(q.query || "") ? [other] : [] };
    if (q.kind === "release_files") return { candidates: [{ ...(q.candidate as SourceCandidate), files: filesOf(["03 Disc Song 3.flac", "04 Disc Song 4.flac"]) }] };
    if (q.kind === "usenet_check") return usenetOk(q.candidate as SourceCandidate);
    return { candidates: [] };
  });
  put(h2);
  check(h2);
  const rec = h2.cache.get<{ releases: VerifiedAlbumRelease[]; negative?: boolean }>(albumCacheKey(album.id));
  assert.ok(!rec?.negative);
  assert.ok(rec?.releases.some((r) => r.releaseId === fb.releaseId), "the record keeps the fallback release");
});

test("review b20 / 2: the answer is capped and the same on every call; new sources first, then the earlier answer in its order", () => {
  const album = albumOf("al-9651", "Test Band", "Test Album", 2001, trackTitles("Disc Song", 5), {}, 240);
  const item = trackItemFor(album, 1);
  const nw: SourceCandidate = { title: "Test Band - Test Album (2001) FLAC", indexer: "NZBgeek", nzbUrl: "https://nzb.test/new", size: 150_000_000 };
  const h = harness(album, (q) => {
    if (q.kind === "indexer_search") return { candidates: /Test Album$/.test(q.query || "") ? [nw] : [] };
    if (q.kind === "release_files") return { candidates: [{ ...(q.candidate as SourceCandidate), files: filesOf(album.tracks.map((t, i) => `${pad2(i + 1)} ${t.title}.flac`)) }] };
    if (q.kind === "usenet_check") return usenetOk(q.candidate as SourceCandidate);
    return { candidates: [] };
  });
  const olds = ["a", "b", "c", "d", "e"].map((n) => ({ ...verifiedFor(album, n, { all: true, score: 1 }), partial: true, releaseId: `nzb:https://nzb.test/${n}`, qualityTier: "lossy" as const }));
  h.cache.set(albumCacheKey(album.id), { albumId: album.id, resolvedAt: 0, expiresAt: Date.now() + 3_600_000, exhausted: true, resumes: 3, probedRefs: olds.map((o) => o.releaseId), releases: olds }, 3_600_000);
  const ids = (r: { sources: Array<{ id: string }> }) => r.sources.map((s) => s.id.split("/").pop());
  assert.deepEqual(ids(h.play(item)), ["a", "b", "c", "d", "e"]);
  advance(h, 10_000);
  const searched = ids(h.resolver.resolve({ item }));
  assert.equal(searched.length, MAX_SOURCES_FOR_TEST);
  assert.equal(searched[0], "new", h.logs.join("\n"));
  for (let i = 0; i < 4; i++) {
    advance(h, 10_000);
    const r = h.resolver.resolve({ item });
    assert.deepEqual(ids(r), searched, `call ${i} answers what the searching call answered`);
    assertAllChecked(r.sources);
  }
});
const MAX_SOURCES_FOR_TEST = 5;

test("review b20 / 3: a catalogue label is optional only on a file with none or the same one", () => {
  const run = (wanted: string, files: string[], release = "Some Artist - Test Album [FLAC]") => {
    const album = albumOf("al-9660", "Some Artist", "Test Album", 2002, [wanted, ...trackTitles("Other Song", 5)]);
    const oth = trackTitles("Other Song", 5).map((t, i) => `${pad2(i + 8)} ${t}.flac`);
    const r = matchTracksInRelease(album, release, filesOf([...files, ...oth], 40_000_000), "flac_preferred");
    return r.tracks[album.tracks[0].id]?.file;
  };
  assert.equal(run("Song (Single Version)", ["01 Song.flac"]), "01 Song.flac");
  assert.equal(run("Song (Single Version)", ["01 Song (Single Version).flac"]), "01 Song (Single Version).flac");
  assert.equal(run("Song (Single Version)", ["01 Song (Album Version).flac"]), undefined, "another label");
  assert.equal(run("Song (Concert Version)", ["01 Song (Studio Version).flac"]), undefined, "another label");
  assert.equal(run("Song (Single Version)", ["01 Song.flac", "07 Song (Single Version).flac"]), "07 Song (Single Version).flac", "the same label wins");
  assert.equal(run("Song (Single Version)", ["01 Song (Album Version).flac", "07 Song.flac"]), "07 Song.flac", "unlabelled beats another label");
  assert.equal(run("Song (Single Version)", ["01 Song (Album Version).flac", "07 Song (Single Version).flac"]), "07 Song (Single Version).flac");
  // The recording path holds the same rule.
  const rec = albumOf("al-9661", "Some Artist", "Test Album", 2002, ["Song (Concert Version)"], { recordingTarget: { releaseTrackCount: 12 } });
  const recRun = (f: string) => matchTracksInRelease(rec, "Some Artist - Test Album [FLAC]", filesOf([f, ...trackTitles("Other Song", 5).map((t, i) => `${pad2(i + 8)} ${t}.flac`)], 40_000_000), "flac_preferred").tracks[rec.tracks[0].id]?.file;
  assert.equal(recRun("01 Song.flac"), "01 Song.flac");
  assert.equal(recRun("01 Song (Studio Version).flac"), undefined);
});

test("review b20 / 4: label forgiveness needs the release's album part to be the album, or the album plus an edition/disc/format suffix", () => {
  const run = (albumTitle: string, rel: string) => {
    const album = albumOf("al-9670", "Some Artist", albumTitle, 2002, ["Song (Single Version)", ...trackTitles("Other Song", 5)]);
    const files = ["01 Song.flac", ...trackTitles("Other Song", 5).map((t, i) => `${pad2(i + 2)} ${t}.flac`)];
    return Object.keys(matchTracksInRelease(album, rel, filesOf(files, 40_000_000), "flac_preferred").tracks).includes(album.tracks[0].id);
  };
  assert.equal(run("Love", "Elvis Presley - Love Me Tender [FLAC]"), false);
  assert.equal(run("Love", "Elvis Presley - Love Songs [FLAC]"), false);
  assert.equal(run("Love", "Elvis Presley - Love (1985) [FLAC]"), true);
  assert.equal(run("The Last Waltz", "Band, The - The Last Waltz, Disc 2 [FLAC]"), true);
  assert.equal(run("The Last Waltz", "The Band - The Last Waltz (Deluxe) [FLAC]"), true);
  assert.equal(run("The Last Waltz", "The Band - The Last Waltz 1978 [FLAC]"), true);
  assert.equal(run("The Last Waltz", "The Band - The Last Waltz Rehearsals [FLAC]"), false);
  assert.equal(run("Greatest Hits Live", "Artist - Greatest Hits Live [FLAC]"), false);
  assert.equal(run("The Very Best of Sting", "Sting - The Very Best of Sting [FLAC]"), false);
  assert.equal(run("Best of Queen", "Queen - Best of Queen [FLAC]"), false);
});

test("review b20 / 5: carried unscored candidates live 2 minutes and never enter a song query's call", () => {
  const album = albumOf("al-9680", "The Band", "The Last Waltz", 2002, trackTitles("Waltz Song", 5), {}, 240);
  const noise = Array.from({ length: 12 }, (_, i): SourceCandidate => ({ title: `Protest Hero ${i} - Pacific Myth ${i} [FLAC]`, indexer: "NZBgeek", nzbUrl: `https://nzb.test/n${i}`, size: 150_000_000 }));
  let slow = true;
  const h = harness(album, (q) => {
    // The slow search is the album's own (the song query started beside it is answered at once).
    if (q.kind === "indexer_search") { if (slow && /last waltz/i.test(q.query || "")) { slow = false; advance(h, 3000); } return { candidates: noise }; }
    return { candidates: [] };
  });
  h.resolver.resolve({ item: trackItemFor(album, 0) });
  const key = `unscored_v1:${album.id}`;
  assert.ok(h.cache.get(key), "leftovers were carried");
  advance(h, 119_000);
  assert.ok(h.cache.get(key), "still there before 2 minutes");
  advance(h, 2_000);
  assert.equal(h.cache.get(key), null, "gone after 2 minutes");
  // A song query call neither reads nor writes them.
  const listed: string[] = [];
  const h3 = harness(album, (q) => { if (q.kind === "release_files") listed.push(q.candidate?.title || ""); return { candidates: q.kind === "indexer_search" ? [noise[0]] : [] }; });
  const marker = { title: "The Band - The Last Waltz [FLAC]", nzbUrl: "https://nzb.test/marker", size: 150_000_000 };
  h3.cache.set(key, [marker], 120_000);
  h3.cache.set(albumCacheKey(album.id), { albumId: album.id, resolvedAt: 0, expiresAt: Date.now() + 3_600_000, exhausted: true, resumes: 3, probedRefs: [], releases: [verifiedFor(album, "x", { trackIdx: 3, partial: true })] }, 3_600_000);
  h3.play(trackItemFor(album, 0));
  assert.ok(h3.logs.some((l) => /song query/.test(l)), h3.logs.join("\n"));
  assert.ok(!listed.some((t) => /Last Waltz/.test(t)), "the album's carried candidate is not listed by the song query");
  assert.deepEqual(h3.cache.get(key), [marker], "and stays for the album's own search");
});

test("a source that answered lately and now reports an error is down: a miss found meanwhile is remembered only briefly", () => {
  const album = albumOf("al-9700", "Test Band", "Test Album", 2001, trackTitles("Disc Song", 6), {}, 254);
  const item = trackItemFor(album, 1);
  const statuses = (slsk: string) => [{ indexerId: "nzb1", indexer: "N", status: "answered" }, { indexerId: "films", indexer: "F", status: "error" }, { indexerId: "slsk", indexer: "SlskSource", status: slsk }];
  const life = (h: { cache: { get<T>(k: string): T | undefined | null } }) => {
    const rec = h.cache.get<{ negative?: boolean; expiresAt: number; resolvedAt: number }>(albumCacheKey(album.id));
    return rec?.negative ? rec.expiresAt - rec.resolvedAt : -1;
  };
  // Healthy day: everything that can answer answers with nothing. A verdict, remembered for long.
  const up = harness(album, (q) => q.kind === "indexer_search" ? ({ candidates: [], indexers: statuses("answered") } as never) : { candidates: [] });
  up.play(item);
  assert.ok(life(up) >= 30 * 60 * 1000, "a finished empty search is remembered");
  assert.ok(up.logs.every((l) => !/sources down/.test(l)), "a source that always errors is not 'down'");
  // Soulseek answered a while ago and now errors: the play ends as quickly, the miss lives 2 minutes.
  const down = harness(album, (q) => q.kind === "indexer_search" ? ({ candidates: [], indexers: statuses("error") } as never) : { candidates: [] });
  down.cache.set("src_health_v1", { slsk: Date.now() - 60_000 }, 3_600_000);
  const r = down.play(item);
  assert.equal(r.sources.length, 0);
  assert.ok(!r.pending);
  assert.ok(life(down) > 0 && life(down) <= 2 * 60 * 1000, `an outage's miss is short-lived: ${life(down)}`);
  assert.ok(down.logs.some((l) => /sources down that normally answer: slsk/.test(l)), down.logs.join("\n"));
  assert.equal(down.calls.filter((q) => q.kind === "indexer_search").length, up.calls.filter((q) => q.kind === "indexer_search").length, "an outage adds no searches");
  // A broken health record never breaks a search.
  const odd = harness(album, (q) => q.kind === "indexer_search" ? ({ candidates: [], indexers: statuses("error") } as never) : { candidates: [] });
  odd.cache.set("src_health_v1", "abc" as never, 3_600_000);
  odd.play(item);
  assert.ok(odd.logs.every((l) => !/indexer_search failed/.test(l)), odd.logs.join("\n"));
});

const U2_TITLES = ["Zoo Station", "Even Better Than the Real Thing", "One", "Until the End of the World", "Who's Gonna Ride Your Wild Horses", "So Cruel", "The Fly", "Mysterious Ways", "Tryin' to Throw Your Arms Around the World", "Ultraviolet (Light My Way)", "Acrobat", "Love Is Blindness", "Blow Your House Down", "Lady with the Spinning Head (UV1)", "Satellite of Love", "Heaven and Hell", "Salome (Zooromancer Remix)", "Where Did It All Go Wrong?", "Down All the Days", "Fortunate Son", "Oh Berlin", "Near the Island", "Everybody Loves a Winner", "Alex Descends Into Hell", "Paint It Black", "Zoo Station (Bonus)"];
function u2Scenario(opts: { bonusDir?: string; extraSearch?: (q: SourceQuery) => SourceCandidate[] } = {}) {
  const album = albumOf("al-9700", "U2", "Achtung Baby (Deluxe Edition)", 2011, U2_TITLES, {}, 240);
  const target = album.tracks[12];
  const item = trackItemFor(album, 12);
  const mk = (title: string, n: number): SourceCandidate => ({ title, indexer: "DrunkenSlug", nzbUrl: `https://nzb.test/u2-${n}`, size: 3_000_000_000 });
  const superDeluxe = mk("U2 - Achtung Baby (Super Deluxe Edition)(6-CD)(2011)(flac)", 1);
  const musik = mk("Musikjunkie-U2 - 2011 Achtung Baby Deluxe Edition 6 CD FLAC Bitrate Lossless", 2);
  const boxName = mk("U2 - Achtung Baby (Super Deluxe Edition) (6 CD Box Set) (2011)", 3);
  const deluxe = mk("U2 - Achtung Baby (Deluxe Edition) (2011) FLAC", 4);
  const plain = mk("U2 - Achtung Baby (2011) FLAC", 5);
  const dir = opts.bonusDir || "CD4 - B-Sides and Bonus Tracks";
  const memberFiles = (rar: string, members: Array<[string, string]>) => [{ index: 0, path: rar, size: 80_000_000, members: members.map(([d, n], i) => ({ index: i, path: `${d}/${n}`, size: 30_000_000, stored: true })) }];
  const num = (i: number) => `${pad2(i + 1)}. U2 - ${U2_TITLES[i]}.flac`;
  const filesFor = (c: SourceCandidate) => {
    if (c.nzbUrl.endsWith("u2-1") || c.nzbUrl.endsWith("u2-2") || c.nzbUrl.endsWith("u2-3")) {
      return memberFiles("u2.part01.rar", [
        ...[0, 1, 2, 3, 4, 5, 6, 7].map((i): [string, string] => ["CD1 - Achtung Baby", num(i)]),
        [dir, "02. U2 - Blow Your House Down.flac"], [dir, "01. U2 - Salome.flac"],
      ]);
    }
    if (c.nzbUrl.endsWith("u2-4")) {
      return memberFiles("deluxe.part01.rar", [...[0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19].map((i): [string, string] => ["U2 - Achtung Baby (Deluxe Edition)", `202-u2-${U2_TITLES[i].toLowerCase().replace(/[^a-z0-9]+/g, "_")}.flac`])]);
    }
    return memberFiles("plain.part01.rar", [0, 1, 2, 3, 4, 5, 6].map((i): [string, string] => ["U2 - Achtung Baby", num(i)]));
  };
  const calls: SourceQuery[] = [];
  const h = harness(album, (q) => {
    calls.push(q);
    if (q.kind === "indexer_search") return { candidates: [boxName, deluxe, plain, musik, superDeluxe, ...(opts.extraSearch?.(q) || [])] };
    if (q.kind === "release_files") return { candidates: [{ ...(q.candidate as SourceCandidate), files: filesFor(q.candidate as SourceCandidate) }] };
    if (q.kind === "usenet_check") return usenetOk(q.candidate as SourceCandidate);
    return { candidates: [] };
  });
  return { album, item, target, h, calls, cands: { superDeluxe, musik, boxName, deluxe, plain } };
}

test("u2 regression: the 6-CD super deluxe edition still serves a bonus track and leads the sources", () => {
  const { item, h, cands } = u2Scenario();
  const r = h.play(item);
  const ids = r.sources.map((s) => s.release?.candidate?.nzbUrl);
  assert.ok(ids.includes(cands.superDeluxe.nzbUrl), `super deluxe serves it: ${ids.join(",")}\n${h.logs.join("\n")}`);
  assert.ok(ids.includes(cands.musik.nzbUrl), "Musikjunkie 6 CD serves it");
  assertAllChecked(r.sources);
});

test("u2 regression (timed): with many candidates and a slow search the 6-CD editions still serve", () => {
  const noise = Array.from({ length: 100 }, (_, i): SourceCandidate => ({ title: `Other Band ${i} - Other Album ${i} (2011) FLAC`, indexer: "DrunkenSlug", nzbUrl: `https://nzb.test/noise-${i}`, size: 400_000_000 }));
  const u = u2Scenario({ extraSearch: () => noise });
  let slow = true;
  const inner = u.h.env.sources.resolve;
  u.h.env.sources.resolve = (q) => { const r = inner(q); if (q.kind === "indexer_search" && slow) { slow = false; advance(u.h, 2900); } else if (q.kind !== "indexer_search") advance(u.h, 400); return r; };
  const r = u.h.play(u.item);
  const ids = r.sources.map((s) => s.release?.candidate?.nzbUrl);
  assert.ok(ids.includes(u.cands.superDeluxe.nzbUrl), `${ids.join(",")}\n${u.h.logs.filter((l) => !l.startsWith("indexer_search")).join("\n")}`);
});

test("u2 regression: the folder rule does not apply to a title found once; bonus-track folders are no version", () => {
  for (const dir of ["CD4 - B-Sides and Bonus Tracks", "CD6 - Remixes and Bonus Tracks", "Disc 4/Rarities, Outtakes and Extras"]) {
    const { item, h, cands } = u2Scenario({ bonusDir: dir });
    const ids = h.play(item).sources.map((s) => s.release?.candidate?.nzbUrl);
    assert.ok(ids.includes(cands.superDeluxe.nzbUrl), `${dir}: ${ids.join(",")}`);
  }
  // A box set with 40 files (more than the album): a "Bonus Tracks" folder is no version either.
  const album = albumOf("al-9701", "U2", "Achtung Baby (Deluxe Edition)", 2011, U2_TITLES, {}, 240);
  const files = [
    ...U2_TITLES.slice(0, 20).map((t, i) => `U2 - Achtung Baby (Super Deluxe Edition)/CD1/${pad2(i + 1)}. U2 - ${t}.flac`),
    ...U2_TITLES.slice(0, 18).map((t, i) => `U2 - Achtung Baby (Super Deluxe Edition)/CD2 - B-Sides and Bonus Tracks/${pad2(i + 1)}. U2 - ${t}.flac`),
  ];
  const r = matchTracksInRelease(album, "U2 - Achtung Baby (Super Deluxe Edition)(6-CD)(2011)(flac)", filesOf(files, 30_000_000), "flac_preferred");
  assert.ok(r.tracks[album.tracks[12].id], "found twice, neither folder names a version");
});

test("u2 regression: a 'Super Deluxe Edition (6 CD Box Set)' of the requested album is listed, after plain editions; real collections stay refused", () => {
  const album = { artistName: "U2", title: "Achtung Baby (Deluxe Edition)", year: 2011, releaseType: "album" as const, durationSec: 6240, trackCount: 26 };
  const sd = preScoreAlbumCandidate({ title: "U2 - Achtung Baby (Super Deluxe Edition) (6 CD Box Set) (2011)", nzbUrl: "https://nzb.test/sd", size: 3_000_000_000 }, album, "flac_preferred");
  const plain = preScoreAlbumCandidate({ title: "U2 - Achtung Baby (Deluxe Edition) (2011) FLAC", nzbUrl: "https://nzb.test/p", size: 800_000_000 }, album, "flac_preferred");
  assert.equal(sd.accepted, true);
  assert.ok(sd.score < plain.score, `${sd.score} after ${plain.score}`);
  for (const t of ["VA-Album Top 100 All Time-100CD-Boxset-2002-FAF - 065 U2 - Achtung Baby", "U2 - Discography 1980-2011 (flac) Box Set", "U2 - The Complete Studio Albums Box Set - Achtung Baby", "Various Artists - Achtung Baby Tribute (6 CD Box Set)", "NO TH@NKS ! POSTS   U2  Achtung Baby Outtakes 1990-1991", "Other Band - Achtung Baby (6 CD Box Set)"]) {
    assert.equal(preScoreAlbumCandidate({ title: t, nzbUrl: "https://nzb.test/x", size: 3_000_000_000 }, album, "flac_preferred").accepted, false, t);
  }
});

test("u2 regression: the stop rule counts sources that serve the requested track, not verified releases", () => {
  const { item, h, cands } = u2Scenario();
  // The plain editions verify (for other tracks) but do not serve the track; the loop must go on to the ones that do.
  const r = h.play(item);
  const ids = r.sources.map((s) => s.release?.candidate?.nzbUrl);
  assert.ok(ids.includes(cands.superDeluxe.nzbUrl) && ids.includes(cands.musik.nzbUrl), ids.join(","));
  assert.ok(!ids.includes(cands.plain.nzbUrl), "a verified release that does not hold the track is no source");
});

test("u2 regression: a search that goes on probes the names carrying the album's artist and title first", () => {
  const album = albumOf("al-9702", "Test Band", "Test Album", 2001, trackTitles("Disc Song", 5), {}, 240);
  const item = trackItemFor(album, 1);
  const names = ["Test Band - Greatest Moments [FLAC]", "Test Band - Test Album (2001) FLAC", "Test Band - Other Record (2003) FLAC"];
  const cands = names.map((title, i): SourceCandidate => ({ title, indexer: "NZBgeek", nzbUrl: `https://nzb.test/o${i}`, size: 150_000_000 }));
  const listed: string[] = [];
  const h = harness(album, (q) => {
    if (q.kind === "indexer_search") return { candidates: cands };
    if (q.kind === "release_files") { listed.push(q.candidate!.title || ""); return { candidates: [{ ...(q.candidate as SourceCandidate), files: filesOf(["01 Nothing.flac"]) }] }; }
    return { candidates: [] };
  });
  h.cache.set(albumCacheKey(album.id), { albumId: album.id, resolvedAt: 0, expiresAt: Date.now() + 3_600_000, exhausted: false, resumes: 0, probedRefs: ["nzb:https://nzb.test/zzz"], releases: [verifiedFor(album, "k", { trackIdx: 0, partial: true })] }, 3_600_000);
  h.play(item);
  assert.equal(listed[0], "Test Band - Test Album (2001) FLAC", listed.join(" | "));
});

test("a file's track number alone never refuses an exact title on a single or a release named for another album", () => {
  const single = albumOf("al-9800", "Burna Boy", "Bigger (from GTAVI: The Album)", 2026, ["Bigger (from GTAVI: The Album)"], {}, 169);
  single.releaseType = "single";
  const serves = (rel: string, path: string, album = single) =>
    Object.keys(matchTracksInRelease(album, rel, [{ index: 0, path, size: 20_793_977 }], "flac_preferred").tracks).length === 1;
  const gta = "Grand Theft Auto VI - The Album [FLAC]";
  for (const [rel, path] of [
    [gta, "113 - Burna Boy - Bigger.flac"],
    ["musicgh - Burna Boy - [] Grand Theft Auto VI The Album (2026) [FLAC]", "13 - Burna Boy - Bigger.flac"],
    ["Latte's CD Rips - Burna Boy - Grand Theft Auto VI: The Album [FLAC]", "Disc 1/13. Burna Boy - Bigger.flac"],
    ["Burna Boy - Bigger [FLAC]", "13 - Bigger.flac"],
    [gta, "13 - Burna Boy - Bigger (from GTAVI The Album).flac"],
    [gta, "1-13 Burna Boy - Bigger.flac"],
    [gta, "A3 Burna Boy - Bigger.flac"],
    [gta, "Burna Boy - Bigger.flac"],
    [gta, "01 - Burna Boy - Bigger.flac"],
    [gta, "01 - Bigger.flac"],
  ] as Array<[string, string]>) assert.equal(serves(rel, path), true, `${rel} | ${path}`);
  // The title or the lead artist still decide.
  assert.equal(serves(gta, "13 - Burna Boy - Bigger (Remix).flac"), false);
  assert.equal(serves(gta, "13 - Other Artist - Bigger.flac"), false);
  assert.equal(serves(gta, "13 - Burna Boy - Biggest.flac"), false);

  // A normal 12-track album in its own release: the number still decides between two files of a like title.
  const titles = ["Alpha Song", "Beta Song", "Gamma Song", "Delta Song", "Epsilon Song", "Zeta Song", "Eta Song", "Theta Song", "Iota Song", "Kappa Song", "Lambda Song", "Mu Song"];
  const album = albumOf("al-9801", "Some Artist", "Some Album", 2020, titles);
  const files = titles.map((t, i) => `${pad2(i + 1)} ${t}.flac`);
  files[4] = "05 Epsilon Song.flac";
  files[0] = "09 Alpha Song.flac";
  const r = matchTracksInRelease(album, "Some Artist - Some Album [FLAC]", filesOf(files), "flac_preferred");
  assert.equal(r.tracks[album.tracks[0].id], undefined, "Alpha Song is track 1, the file says 9: the same edition's numbering decides");
  assert.ok(r.tracks[album.tracks[4].id]);
});

// ---------------------------------------------------------------------------------------------
// Cold start: a never-played track whose only source is on a slow source (Soulseek answers about 6 s
// after a query is first sent) is found in time. The host's polling loop is simulated on a clock the
// fake host advances by what each call blocks.
// ---------------------------------------------------------------------------------------------

type ColdAnswer = { candidates: SourceCandidate[]; incomplete?: boolean };

function coldStartHost(opts: {
  /** What the host answers for a query `ageMs` after it was FIRST sent (key: normalised query). */
  answer: (query: string, ageMs: number) => ColdAnswer;
  mb?: string;
  isrc?: boolean;
  /** How long the MusicBrainz fetch takes. */
  mbMs?: number;
  /** How long an NZB file listing takes, and whether the Usenet release holds the whole album. */
  listMs?: number;
  usenetServes?: boolean;
  /** The Usenet release lists only this many of the album's tracks (a partial copy). */
  usenetTracks?: number;
  /** How long a usenet_check takes. */
  checkMs?: number;
  /** How long a Soulseek folder listing takes. */
  slskListMs?: number;
  /** Extra time a search of this query blocks (a slow indexer). */
  searchMs?: (query: string) => number;
  /** What the host's runtime.limits() returns as the call deadline (a Go duration string); none: the host has no runtime.limits. */
  deadline?: string;
  /** Plugin settings on top of the defaults (resolverBudget, resolverProbesPerCall, resolverProbeWorstMs). */
  settings?: Record<string, unknown>;
}) {
  const album = albumOf("al-7001", "ADÉLA", "PRIMA", 2024, ["Nicole Kidman", ...trackTitles("Prima Song", 10, 2)], {}, 200);
  const usenet: SourceCandidate = { title: "ADELA - PRIMA (2024) [FLAC]", indexer: "NZBgeek", nzbUrl: "https://nzb.test/prima", size: 300_000_000 };
  const slsk: SourceCandidate = { title: "ADÉLA - Nicole Kidman [FLAC]", indexer: "SlskSource", size: 30_000_000, pluginRelease: { plugin: "community.slsksource", id: "nk" } };
  const { env, kvMap } = makeFakeHost();
  let clock = 1_760_000_000_000;
  env.now = () => clock;
  const firstSent = new Map<string, number>();
  const sends: Array<{ at: number; query: string; timeoutMs?: number; firstResults?: boolean }> = [];
  const logs: string[] = [];
  env.log = (...args: unknown[]) => { logs.push(`${args[0]} ${String(args[1])}`); };
  let t0 = clock;
  const hooks: { onSearch?: (q: SourceQuery) => void } = {};
  let ops = 0;
  let longOps = 0;
  let playPuts = 0;
  let seq: string[] = [];
  const putOnHost = env.kv.put;
  env.kv.put = (k, v) => { if (k.startsWith("play_v1:")) playPuts++; putOnHost(k, v); };
  env.sources.resolve = (q: SourceQuery) => {
    // Blocking host operations of the call: a search with a wait, a listing, a check.
    if ((q.kind === "indexer_search" && (q.timeoutMs ?? 0) > 1) || q.kind === "release_files" || q.kind === "usenet_check" || q.kind === "debrid_check") ops++;
    if (q.kind === "release_files" || q.kind === "usenet_check" || q.kind === "debrid_check") longOps++;
    if ((q.kind === "indexer_search" && (q.timeoutMs ?? 0) > 1) || q.kind === "release_files" || q.kind === "usenet_check" || q.kind === "debrid_check") seq.push(q.kind);
    if (q.kind === "indexer_search") {
      const key = normalizeText(q.query || "");
      if (!firstSent.has(key)) firstSent.set(key, clock);
      sends.push({ at: clock - t0, query: q.query || "", timeoutMs: q.timeoutMs, firstResults: q.firstResults });
      const ans = opts.answer(key, clock - firstSent.get(key)!);
      const status = ans.incomplete ? "pending" : "answered";
      const indexers = [{ indexerId: "nzb", status: "answered" }, { indexerId: "slsk", status }];
      // A blocking ask waits for its first results (then a short settle) or its whole timeout.
      const waits = q.firstResults ? (ans.candidates.length > 0 ? Math.min(q.settleMs ?? 300, q.timeoutMs ?? 300) : ans.incomplete ? q.timeoutMs ?? 2500 : 5) : Math.min(q.timeoutMs ?? 1, 5);
      clock += waits + (opts.searchMs?.(key) ?? 0);
      hooks.onSearch?.(q);
      return { candidates: ans.candidates, indexers, ...(ans.incomplete ? { pending: [{ indexerId: "slsk" }] } : {}) } as never;
    }
    if (q.kind === "release_files") {
      const c = q.candidate as SourceCandidate;
      clock += c.pluginRelease ? opts.slskListMs ?? 50 : opts.listMs ?? 50;
      if (c.pluginRelease?.id.startsWith("bad")) return { candidates: [{ ...c, files: [{ index: 0, path: "Somebody Else - Another Song.flac", size: 30_000_000 }] }] };
      if (c.pluginRelease) return { candidates: [{ ...c, files: [{ index: 0, path: "ADÉLA - Nicole Kidman.flac", size: 30_000_000 }] }] };
      if (opts.usenetTracks && c.nzbUrl === usenet.nzbUrl) return { candidates: [{ ...c, files: filesOf(album.tracks.slice(0, opts.usenetTracks).map((t, i) => `ADELA - PRIMA/${pad2(i + 1)} - ${t.title}.flac`)) }] };
      if (opts.usenetServes) return { candidates: [{ ...c, files: filesOf(album.tracks.map((t, i) => `ADELA - PRIMA/${pad2(i + 1)} - ${t.title}.flac`)) }] };
      return { candidates: [{ ...c, files: filesOf(["Other Artist - Unrelated/01 - Something Else.flac"], 30_000_000) }] };
    }
    if (q.kind === "usenet_check") clock += opts.checkMs ?? 0;
    if (q.kind === "usenet_check") return { candidates: [{ ...(q.candidate as SourceCandidate), usenetCheck: { available: true, checked: 8, missing: 0 } }] };
    return { candidates: [] };
  };
  env.http.fetch = (req) => {
    if (!req.url.includes("musicbrainz.org/ws/2/recording")) return { status: 404, body: "" };
    ops++;
    longOps++;
    seq.push("mb");
    clock += opts.mbMs ?? 0;
    return opts.mb ? { status: 200, body: opts.mb } : { status: 404, body: "" };
  };
  const cache = new KVCache(env);
  cache.set(`album_v2:${album.id}`, album, 600_000);
  const settings = { ...review3Settings(), ...(opts.settings || {}) };
  if (opts.deadline) env.runtime = { limits: () => ({ deadline: opts.deadline }) };
  const make = (bulk = true) => {
    const c = new KVCache(env);
    (c as unknown as { setBulkEviction?: (b: boolean) => void }).setBulkEviction?.(bulk);
    return new AlbumResolver(env, c, new MusicCatalog(env, c, new DeezerClient(env, c), new MusicBrainzClient(env, c), settings), settings);
  };
  const resolver = new AlbumResolver(env, cache, new MusicCatalog(env, cache, new DeezerClient(env, cache), new MusicBrainzClient(env, cache), settings), settings);
  const item = trackItemFor(album, 0);
  item.hints = { ...(item.hints || {}), trackArtistName: "ADÉLA", ...(opts.isrc === false ? {} : { isrc: "USABC2400001" }) };
  /** The host's polling loop: ask, wait clamp(retryInMs, 250..2000), ask again, until an answer that is not pending or 18 s. */
  const play = (r = resolver) => {
    t0 = clock;
    const calls: Array<{ at: number; tookMs: number; ops: number; longOps: number; seq: string[]; playPuts: number; res: ReturnType<AlbumResolver["resolve"]> }> = [];
    while (clock - t0 <= 18_000) {
      const before = clock;
      ops = 0;
      longOps = 0;
      seq = [];
      playPuts = 0;
      const res = r.resolve({ item });
      calls.push({ at: before - t0, tookMs: clock - before, ops, longOps, seq: [...seq], playPuts, res });
      if (!res.pending) break;
      clock += Math.min(2000, Math.max(250, res.retryInMs ?? 250));
    }
    const last = calls[calls.length - 1];
    return { calls, last, servedAtMs: last.res.sources.length > 0 ? last.at + last.tookMs : -1 };
  };
  return { album, item, usenet, slsk, env, kvMap, cache, resolver, make, noteOp: (name: string) => { seq.push(name); ops++; longOps++; }, play, sends, logs, hooks, now: () => clock - t0, advance: (ms: number) => { clock += ms; } };
}

const albumQueryOf = "adela prima";
const songQueryOf = normalizeText(trackQueryVariants("ADÉLA", "Nicole Kidman")[0]);

coldTest("cold start T1: a track found only by its song query on a source that answers 6 s after it is asked is served by 9 s, never refused before", () => {
  const h = coldStartHost({
    answer: (query, age) => {
      if (query === albumQueryOf) return { candidates: [h.usenet], incomplete: age < 7000 };
      if (query === songQueryOf) return age >= 6000 ? { candidates: [h.slsk] } : { candidates: [], incomplete: true };
      return { candidates: [] };
    },
  });
  const r = h.play();
  assert.ok(r.servedAtMs >= 0, `not served: ${JSON.stringify(r.calls.map((c) => [c.at, c.res.pending, c.res.retryInMs, c.res.sources.length]))}\n${h.logs.join("\n")}`);
  assert.ok(r.servedAtMs <= 9000, `served after ${r.servedAtMs} ms\n${h.sends.map((s) => `${s.at} ${s.query} t=${s.timeoutMs}`).join("\n")}`);
  for (const c of r.calls.slice(0, -1)) {
    assert.equal(c.res.pending, true, `a call at ${c.at} ms was not pending: ${JSON.stringify(c.res)}`);
    assert.ok((c.res.retryInMs ?? 0) >= 250 && (c.res.retryInMs ?? 0) <= 500, `retry ${c.res.retryInMs} at ${c.at}`);
  }
  for (const c of r.calls) assert.ok(c.tookMs < 3500, `a call blocked ${c.tookMs} ms`);
  for (const c of r.calls) assert.ok(c.ops <= 2, `a call at ${c.at} started ${c.ops} blocking operations`);
  // Once per call; the first call writes it twice (right after the kick-off too, so a call killed later keeps it).
  for (const c of r.calls) assert.ok(c.playPuts <= (c.at === 0 ? 2 : 1), `the play record was written ${c.playPuts} times in the call at ${c.at}`);
  assert.equal(h.logs.filter((l) => /kick-off song query/.test(l)).length, 1, "the kick-off is logged once, when it is sent");
  // The song query is started in the first call, before the album's own query, without waiting for it.
  assert.equal(h.sends[0].query, "ADELA Nicole Kidman");
  assert.equal(h.sends[0].timeoutMs, 1);
  assert.equal(h.sends[0].firstResults, undefined);
  assert.equal(normalizeText(h.sends[1].query), albumQueryOf);
  assert.ok(r.calls[0].at === 0 && h.sends[1].at < 100);
  // Later asks of the song query only read it (short wait), and are not sent twice within a second.
  const songSends = h.sends.filter((s) => normalizeText(s.query) === songQueryOf);
  assert.ok(songSends.slice(1).every((s) => (s.timeoutMs ?? 0) <= 500), JSON.stringify(songSends));
  for (let i = 1; i < songSends.length; i++) assert.ok(songSends[i].at - songSends[i - 1].at >= 700, JSON.stringify(songSends));
  assert.ok(h.logs.some((l) => /^debug resolve: tr-\d+ kick-off song query "ADELA Nicole Kidman"/.test(l)), h.logs.join("\n"));
  assert.ok(h.logs.some((l) => new RegExp(`^info resolve: ${h.item.id} served after \\d+ms via song-query path=(cold|cache) calls=\\d+ call=\\d+ search=\\d+\\/\\d+ probe=\\d+\\/\\d+ fetch=\\d+ pending=\\d+ budget=\\d+\\/\\d+ hold=[sf]{3} acc=\\d+ chk=\\d+ wait=[a-z]+ lprobe=[sa] chkBeside=\\d+$`).test(l)), h.logs.join("\n"));
  assert.equal(r.last.res.sources[0].release?.candidate?.pluginRelease?.id, "nk");
});

coldTest("cold start T2: a track only on another release of its recording is served by 12 s", () => {
  const mb = JSON.stringify({ recordings: [{ "artist-credit": [{ name: "ADÉLA" }], releases: [
    { title: "Ain't in LA / Nicole Kidman", status: "Official", "track-count": 2, "artist-credit": [{ name: "ADÉLA" }], "release-group": { "primary-type": "Single" } },
  ] }] });
  const recQuery = normalizeText("ADELA Aint in LA Nicole Kidman");
  const h = coldStartHost({
    mb,
    answer: (query, age) => {
      if (query === albumQueryOf) return { candidates: [h.usenet], incomplete: age < 3000 };
      if (query === songQueryOf) return { candidates: [], incomplete: age < 2000 };
      if (query === recQuery) return age >= 6000 ? { candidates: [h.slsk] } : { candidates: [], incomplete: true };
      return { candidates: [] };
    },
  });
  const r = h.play();
  assert.ok(r.servedAtMs >= 0, `not served: ${JSON.stringify(r.calls.map((c) => [c.at, c.res.pending, c.res.sources.length]))}\n${h.logs.join("\n")}`);
  assert.ok(r.servedAtMs <= 12_000, `served after ${r.servedAtMs} ms`);
  for (const c of r.calls.slice(0, -1)) assert.equal(c.res.pending, true, `a call at ${c.at} ms was not pending: ${JSON.stringify(c.res)}`);
  const recSend = h.sends.find((s) => normalizeText(s.query) === recQuery);
  assert.ok(recSend && recSend.at <= 3000, `the other release's first query was sent at ${recSend?.at} ms`);
  for (const c of r.calls) assert.ok(c.ops <= 2, `a call at ${c.at} started ${c.ops} blocking operations`);
  assert.ok(h.logs.some((l) => new RegExp(`^info resolve: ${h.item.id} served after \\d+ms via other-release path=(cold|cache) calls=\\d+ call=\\d+ search=\\d+\\/\\d+ probe=\\d+\\/\\d+ fetch=\\d+ pending=\\d+ budget=\\d+\\/\\d+ hold=[sf]{3} acc=\\d+ chk=\\d+ wait=[a-z]+ lprobe=[sa] chkBeside=\\d+$`).test(l)), h.logs.join("\n"));
});

coldTest("cold start T3: nothing anywhere: every query completes empty, the plugin answers empty within 18 s and sends at most 24 distinct searches", () => {
  const releases = ["Ain't in LA / Nicole Kidman", "Nicole Kidman EP", "Prima Deluxe", "Greatest Hits", "Fifth One"].map((title, i) => ({
    title, status: "Official", "track-count": 2 + i, "artist-credit": [{ name: "ADÉLA" }], "release-group": { "primary-type": i === 0 ? "Single" : i === 1 ? "EP" : "Album" },
  }));
  const h = coldStartHost({
    mb: JSON.stringify({ recordings: [{ "artist-credit": [{ name: "ADÉLA" }], releases }] }),
    answer: () => ({ candidates: [] }),
  });
  const r = h.play();
  assert.equal(r.last.res.pending, undefined, `still pending at ${r.last.at}: ${h.logs.join("\n")}`);
  assert.equal(r.last.res.sources.length, 0);
  assert.ok(r.last.at + r.last.tookMs <= 18_000, `ended at ${r.last.at + r.last.tookMs} ms`);
  const distinct = new Set(h.sends.map((s) => s.query));
  assert.ok(distinct.size <= 24, `${distinct.size} distinct searches`);
  assert.ok(distinct.size >= 3, "it did look");
});

coldTest("cold start T3b: a play that already made most of the host's 24 searches sends only what is left and still ends cleanly", () => {
  const releases = ["Ain't in LA / Nicole Kidman", "Nicole Kidman EP", "Prima Deluxe", "Greatest Hits"].map((title, i) => ({
    title, status: "Official", "track-count": 2 + i, "artist-credit": [{ name: "ADÉLA" }], "release-group": { "primary-type": i === 0 ? "Single" : i === 1 ? "EP" : "Album" },
  }));
  const h = coldStartHost({
    mb: JSON.stringify({ recordings: [{ "artist-credit": [{ name: "ADÉLA" }], releases }] }),
    answer: () => ({ candidates: [] }),
  });
  // The play has made 20 other distinct searches already (kept in the play's record).
  h.cache.set(`play_v1:${h.item.id}`, {
    first: 1_760_000_000_000, last: 1_760_000_000_000, kicked: false,
    queries: Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`filler ${i}|3000,3010,3040`, { at: 1_760_000_000_000, done: true }])),
  }, 60_000);
  const r = h.play();
  assert.equal(r.last.res.pending, undefined, `still pending at ${r.last.at}`);
  assert.equal(r.last.res.sources.length, 0);
  assert.ok(r.last.at + r.last.tookMs <= 18_000);
  const distinct = new Set(h.sends.map((s) => s.query));
  assert.ok(distinct.size <= 4, `${distinct.size} distinct searches went out, 4 were left: ${[...distinct].join(" | ")}`);
  assert.ok(h.logs.some((l) => /not sent: 24 distinct searches already made/.test(l)), "the stop is logged");
});

coldTest("cold start T4: a warm album (a record that serves the track) sends no kick-off search and answers in one call", () => {
  const h = coldStartHost({ answer: () => ({ candidates: [] }) });
  const own: SourceCandidate = { title: "ADELA - PRIMA (2024) [FLAC]", indexer: "NZBgeek", nzbUrl: "https://nzb.test/prima", size: 300_000_000 };
  const rel = { ...verifiedFor(h.album, "warm", { all: true, kind: "usenet" }), candidate: own };
  h.cache.set(albumCacheKey(h.album.id), { albumId: h.album.id, resolvedAt: 0, expiresAt: Date.now() + 3_600_000, exhausted: true, resumes: 3, probedRefs: [], releases: [rel] }, 3_600_000);
  const r = h.play();
  assert.equal(r.calls.length, 1, "one call");
  assert.ok(r.last.res.sources.length > 0 && !r.last.res.pending);
  assert.equal(h.sends.length, 0, `no search was sent: ${h.sends.map((s) => s.query).join(" | ")}`);
  assert.ok(!h.logs.some((l) => /served after/.test(l)), `a warm hit logs nothing new: ${h.logs.join(" | ")}`);
});

coldTest("cold start T4b: a play still pending at 15 s logs one 'still pending' summary, and the play that ends empty logs 'gave up'", () => {
  const h = coldStartHost({ answer: () => ({ candidates: [], incomplete: true }) });
  const r = h.play();
  const pend = r.calls.filter((c) => c.res.pending).length;
  // The plugin ends this play empty at about 12 s: no 'still pending' yet, one 'gave up'.
  assert.equal(h.logs.filter((l) => /still pending after/.test(l)).length, 0, h.logs.join("\n"));
  const gave = h.logs.filter((l) => /gave up after/.test(l));
  assert.equal(gave.length, 1, `${pend} pending calls\n${h.logs.join("\n")}`);
  assert.match(gave[0], new RegExp(`^info resolve: ${h.item.id} gave up after \\d+ms via \\S+ path=cold calls=${r.calls.length} call=\\d+ search=\\d+/\\d+ probe=\\d+/\\d+ fetch=\\d+ pending=\\d+ budget=\\d+\\/\\d+ hold=[sf]{3} acc=\\d+ chk=\\d+ wait=[a-z]+ lprobe=[sa] chkBeside=\\d+$`));
});

coldTest("cold start T4d: the first pending answer of a play 15 s old logs 'still pending' once, further pending calls log nothing", () => {
  const h = coldStartHost({ answer: () => ({ candidates: [], incomplete: true }) });
  const first = h.item.id;
  // A play that began 14 s ago and has a search of its own still running on the host.
  const t = 1_760_000_000_000;
  h.cache.set(`play_v1:${first}`, { first: t - 14_000, last: t, kicked: true, queries: { [`${albumQueryOf}|3000,3010,3040`]: { at: t - 14_000, done: false } } }, 60_000);
  const out: Array<{ pending?: boolean }> = [];
  for (let i = 0; i < 6; i++) {
    out.push(h.resolver.resolve({ item: h.item }));
    h.advance(600);
  }
  const lines = h.logs.filter((l) => /still pending after/.test(l));
  assert.ok(out.filter((x) => x.pending).length >= 3, JSON.stringify(out));
  assert.equal(lines.length, 1, h.logs.join("\n"));
  assert.match(lines[0], new RegExp(`^info resolve: ${first} still pending after \\d+ms via \\S+ path=cold calls=\\d+ call=\\d+ search=\\d+/\\d+ probe=\\d+/\\d+ fetch=\\d+ pending=\\d+ budget=\\d+\\/\\d+ hold=[sf]{3} acc=\\d+ chk=\\d+ wait=[a-z]+ lprobe=[sa] chkBeside=\\d+$`));
  assert.ok(Number(/after (\d+)ms/.exec(lines[0])![1]) >= 15_000, lines[0]);
});

coldTest("cold start T4c: a cold play with a search and two probes over several calls logs one served summary with the counters", () => {
  const other: SourceCandidate = { title: "ADELA - PRIMA (2024) WEB", indexer: "NZBgeek", nzbUrl: "https://nzb.test/prima2", size: 280_000_000 };
  const h = coldStartHost({
    listMs: 700,
    answer: (query, age) => {
      if (query === albumQueryOf) return { candidates: [h.usenet, other] };
      if (query === songQueryOf) return age >= 6000 ? { candidates: [h.slsk] } : { candidates: [], incomplete: true };
      return { candidates: [] };
    },
  });
  const r = h.play();
  assert.ok(r.servedAtMs >= 0, `not served\n${h.logs.join("\n")}`);
  assert.ok(r.calls.length > 1, "several calls");
  const lines = h.logs.filter((l) => / served after /.test(l));
  assert.equal(lines.length, 1, h.logs.join("\n"));
  const m = /calls=(\d+) call=(\d+) search=(\d+)\/(\d+) probe=(\d+)\/(\d+) fetch=(\d+) pending=(\d+)/.exec(lines[0]);
  assert.ok(m, lines[0]);
  assert.equal(Number(m![1]), r.calls.length, lines[0]);
  // The counters agree with what the host saw of the blocking operations.
  const seen = r.calls.flatMap((c) => c.seq);
  assert.equal(Number(m![3]), seen.filter((k) => k === "indexer_search").length, `${lines[0]} vs ${seen.join(",")}`);
  assert.equal(Number(m![5]), seen.filter((k) => k === "release_files").length, `${lines[0]} vs ${seen.join(",")}`);
  assert.ok(Number(m![5]) >= 2, lines[0]);
  assert.ok(Number(m![6]) >= 1400, `700 ms listings: ${lines[0]}`);
  assert.ok(Number(m![8]) > 0, `time between calls: ${lines[0]}`);
});

/** Three usenet copies that all list as the wrong release: each one is a file listing (a long operation). */
function threeCopiesHost(opts: { deadline?: string; settings?: Record<string, unknown> }) {
  const copies: SourceCandidate[] = [1, 2, 3].map((n) => ({ title: `ADELA - PRIMA (2024) copy ${n} [FLAC]`, indexer: "NZBgeek", nzbUrl: `https://nzb.test/prima-${n}`, size: 300_000_000 + n }));
  return coldStartHost({
    isrc: false,
    listMs: 700,
    deadline: opts.deadline,
    settings: opts.settings,
    answer: (query) => (query === albumQueryOf ? { candidates: copies } : { candidates: [] }),
  });
}
const listingsPerCall = (r: { calls: Array<{ seq: string[] }> }): number[] => r.calls.map((c) => c.seq.filter((k) => k === "release_files").length);

coldTest("budget B1: with a 12 s call deadline and resolverProbesPerCall=3, three file listings run in one call, and the line shows budget=9000/3", () => {
  const h = threeCopiesHost({ deadline: "12s", settings: { resolverProbesPerCall: 3 } });
  const r = h.play();
  const per = listingsPerCall(r);
  assert.equal(Math.max(...per), 3, `listings per call ${per.join(",")}`);
  assert.equal(per.reduce((a, b) => a + b, 0), 3, per.join(","));
  for (const c of r.calls) assert.ok(c.tookMs < 9000, `a call blocked ${c.tookMs} ms`);
  const line = h.logs.find((l) => /(gave up|served) after/.test(l));
  assert.match(line || "", / budget=9000\/3 hold=sss acc=\d+ chk=\d+ wait=[a-z]+ lprobe=[sa] chkBeside=\d+$/, h.logs.join("\n"));
});

coldTest("budget B2: with a 12 s call deadline and the default setting, two file listings run in one call (at most)", () => {
  const h = threeCopiesHost({ deadline: "12s" });
  const r = h.play();
  const per = listingsPerCall(r);
  assert.equal(Math.max(...per), 2, `listings per call ${per.join(",")}`);
  assert.ok(h.logs.some((l) => / budget=9000\/2 hold=sss acc=\d+ chk=\d+ wait=[a-z]+ lprobe=[sa] chkBeside=\d+$/.test(l)), h.logs.join("\n"));
});

coldTest("budget B3: without runtime.limits (old host, test fake) a call starts one file listing, as before", () => {
  const h = threeCopiesHost({});
  const r = h.play();
  const per = listingsPerCall(r);
  assert.equal(Math.max(...per), 1, `listings per call ${per.join(",")}`);
  assert.ok(h.logs.some((l) => / budget=4300\/1 hold=sss acc=\d+ chk=\d+ wait=[a-z]+ lprobe=[sa] chkBeside=\d+$/.test(l)), h.logs.join("\n"));
});

coldTest("budget B4: resolverBudget=legacy with a 12 s deadline keeps one file listing per call; a deadline under 10 s too", () => {
  const legacy = threeCopiesHost({ deadline: "12s", settings: { resolverBudget: "legacy", resolverProbesPerCall: 4 } });
  assert.equal(Math.max(...listingsPerCall(legacy.play())), 1);
  assert.ok(legacy.logs.some((l) => / budget=4300\/1 hold=sss acc=\d+ chk=\d+ wait=[a-z]+ lprobe=[sa] chkBeside=\d+$/.test(l)), legacy.logs.join("\n"));
  const short = threeCopiesHost({ deadline: "5s", settings: { resolverProbesPerCall: 4 } });
  assert.equal(Math.max(...listingsPerCall(short.play())), 1);
});

test("budget B5: callBudgetFor, parseDeadlineMs and the settings", () => {
  assert.deepEqual(callBudgetFor(12_000, 2), { hardMs: 9000, total: 3, long: 2, cutoffMs: 5000 });
  assert.deepEqual(callBudgetFor(12_000, 9), { hardMs: 9000, total: 5, long: 4, cutoffMs: 5000 });
  assert.deepEqual(callBudgetFor(9_999, 3), { hardMs: 4300, total: 2, long: 1, cutoffMs: 1500 });
  assert.equal(parseDeadlineMs("12s"), 12_000);
  assert.equal(parseDeadlineMs("1m0s"), 60_000);
  assert.equal(parseDeadlineMs("500ms"), 500);
  assert.equal(parseDeadlineMs("12.5s"), 12_500);
  assert.equal(parseDeadlineMs(12_000), 12_000);
  assert.equal(parseDeadlineMs("soon"), null);
  assert.equal(parseDeadlineMs(undefined), null);
  const env = makeFakeHost().env;
  const d = readSettings(env, { qualityPreference: "flac_preferred" });
  assert.deepEqual([d.resolverBudget, d.resolverProbesPerCall, d.resolverProbeWorstMs], ["deadline", 2, 5000]);
  const c = readSettings(env, { resolverBudget: "legacy", resolverProbesPerCall: 9, resolverProbeWorstMs: 100 });
  assert.deepEqual([c.resolverBudget, c.resolverProbesPerCall, c.resolverProbeWorstMs], ["legacy", 4, 500]);
});

coldTest("cold start T5: two overlapping resolve calls for the same track do not send the same query twice", () => {
  const h = coldStartHost({ answer: () => ({ candidates: [] }) });
  const other = h.make();
  let nested: ReturnType<AlbumResolver["resolve"]> | null = null;
  let fired = false;
  h.hooks.onSearch = (q) => {
    // While the album's own search is running on the host, the host sends a second call for the same track.
    if (!fired && normalizeText(q.query || "") === albumQueryOf) {
      fired = true;
      h.advance(300);
      nested = other.resolve({ item: h.item });
    }
  };
  const first = h.resolver.resolve({ item: h.item });
  assert.ok(fired && nested, "the second call ran inside the first");
  assert.equal((nested as ReturnType<AlbumResolver["resolve"]> | null)?.pending, true, "the second call waits");
  assert.equal((nested as ReturnType<AlbumResolver["resolve"]> | null)?.sources.length, 0);
  assert.ok(first.pending || first.sources.length === 0);
  const counts = new Map<string, number>();
  for (const s of h.sends) counts.set(normalizeText(s.query), (counts.get(normalizeText(s.query)) || 0) + 1);
  for (const [query, n] of counts) assert.equal(n, 1, `"${query}" was sent ${n} times: ${h.sends.map((s) => `${s.at} ${s.query}`).join(" | ")}`);
});

coldTest("cold start T5b: a second call that arrives while a long blocking search is still running does not send it again", () => {
  // The album's query waits its whole 2.5 s (nothing answered yet); the second call comes 1.5 s into it.
  const h = coldStartHost({ answer: (query) => (query === albumQueryOf ? { candidates: [], incomplete: true } : { candidates: [] }) });
  const other = h.make();
  let nested: ReturnType<AlbumResolver["resolve"]> | null = null;
  let fired = false;
  h.hooks.onSearch = (q) => {
    if (!fired && normalizeText(q.query || "") === albumQueryOf) {
      fired = true;
      h.advance(-1000); // the call is 1.5 s into its 2.5 s wait (the fake added the whole wait already)
      nested = other.resolve({ item: h.item });
      h.advance(1000);
    }
  };
  h.resolver.resolve({ item: h.item });
  assert.ok(fired && nested);
  assert.equal((nested as ReturnType<AlbumResolver["resolve"]> | null)?.pending, true);
  assert.equal(h.sends.filter((s) => normalizeText(s.query) === albumQueryOf).length, 1, h.sends.map((s) => `${s.at} ${s.query}`).join(" | "));
});

coldTest("cold start: no blocking step starts in a call that cannot finish it before 4.3 s (slow MusicBrainz, slow NZB listing)", () => {
  // A slow MusicBrainz (3.5 s) after an album wait of 2.5 s: the lookup waits for the next call.
  const mb = JSON.stringify({ recordings: [{ "artist-credit": [{ name: "ADÉLA" }], releases: [
    { title: "Ain't in LA / Nicole Kidman", status: "Official", "track-count": 2, "artist-credit": [{ name: "ADÉLA" }], "release-group": { "primary-type": "Single" } },
  ] }] });
  const recQuery = normalizeText("ADELA Aint in LA Nicole Kidman");
  const h = coldStartHost({
    mb,
    mbMs: 3500,
    // The album's search is slow (1.9 s) and finds nothing, for good: the call has used 1.9 s when the song's other releases come up.
    searchMs: (query) => (query === albumQueryOf ? 1900 : 0),
    answer: (query, age) => {
      if (query === albumQueryOf) return { candidates: [] };
      if (query === songQueryOf) return { candidates: [], incomplete: age < 1000 };
      if (query === recQuery) return age >= 6000 ? { candidates: [h.slsk] } : { candidates: [], incomplete: true };
      return { candidates: [] };
    },
  });
  const r = h.play();
  for (const c of r.calls) assert.ok(c.tookMs < 4500, `a call at ${c.at} blocked ${c.tookMs} ms`);
  for (const c of r.calls) assert.ok(c.ops <= 2 && c.longOps <= 1, `a call at ${c.at} started ${c.ops} blocking operations, ${c.longOps} long`);
  assert.ok(r.servedAtMs >= 0 && r.servedAtMs <= 14_000, `served at ${r.servedAtMs}: ${JSON.stringify(r.calls.map((c) => [c.at, c.tookMs, c.res.pending]))}\n${h.logs.join("\n")}`);
  for (const c of r.calls.slice(0, -1)) assert.equal(c.res.pending, true);

  // A Usenet release whose NZB listing takes 3 s is not listed in a call that has used about 2 s already
  // (the step that lists it is a later one in the call, so its own clock starts fresh).
  const longTitle = "Nicole Kidman And The Long Walk Home From The Prima Sessions";
  const variants = trackQueryVariants("ADÉLA", longTitle).map((q) => normalizeText(q));
  assert.ok(variants.length >= 2, `needs two song queries: ${variants.join(" | ")}`);
  const nzb: SourceCandidate = { title: "ADELA - Nicole Kidman (2024) [FLAC]", indexer: "NZBgeek", nzbUrl: "https://nzb.test/nk", size: 30_000_000 };
  const g = coldStartHost({
    listMs: 3000,
    // The first song query is slow to answer each time it is asked, and never finishes within the play.
    searchMs: (query) => (query === variants[0] ? 1500 : 0),
    answer: (query) => {
      if (query === variants[0]) return { candidates: [], incomplete: true };
      if (query === variants[1]) return { candidates: [nzb] };
      return { candidates: [] };
    },
  });
  g.item.title = longTitle;
  const r2 = g.play();
  for (const c of r2.calls) assert.ok(c.tookMs < 4500, `a call at ${c.at} blocked ${c.tookMs} ms`);
  assert.ok(g.sends.some((x) => normalizeText(x.query) === variants[1]), "the second song query was sent");
});

test("the album job (not a play) keeps the earlier cadence: same searches at the same times as before the cold-start change, no kick-off", () => {
  // Outside a play the host answers a repeated query with a brand new fan-out to every indexer, so the
  // job must not ask more often than it did: a search that stays unfinished is asked again after 6 s.
  // The timeline below is what the version before the change (dddb4ca) sent for this exact script.
  const album = albumOf("al-1", "Some Band", "Some Album", 2020, ["First Song", "Second Song"]);
  const { env } = makeFakeHost();
  let clock = 1_760_000_000_000;
  env.now = () => clock;
  const sent: string[] = [];
  env.sources.resolve = (q: SourceQuery) => {
    if (q.kind !== "indexer_search") return { candidates: [] };
    sent.push(`${clock - 1_760_000_000_000} ${q.query}`);
    clock += 100;
    return { candidates: [], pending: [{ indexerId: "s" }], indexers: [{ indexerId: "n", status: "answered" }, { indexerId: "s", status: "pending" }] } as never;
  };
  const cache = new KVCache(env);
  cache.set(`album_v2:${album.id}`, album, 600_000);
  const settings = review3Settings();
  const resolver = new AlbumResolver(env, cache, new MusicCatalog(env, cache, new DeezerClient(env, cache), new MusicBrainzClient(env, cache), settings), settings);
  const item = trackItemFor(album, 0);
  for (let i = 0; i < 25; i++) {
    resolver.runAlbumResolveJob({ item });
    clock += 500;
  }
  assert.deepEqual(sent, [
    "0 Some Band Some Album",
    "100 Some Band Some Album 2020",
    "6200 Some Band Some Album",
    "6300 Some Band Some Album 2020",
    "12400 Some Band Some Album",
    "12500 Some Band Some Album 2020",
  ]);
  assert.ok(!sent.some((l) => /first song/i.test(l)), "no song query is kicked off outside a play");
});

coldTest("cold start: a search the play's cap refused is never remembered as a miss (no negative album, no recording miss, no tried mark)", () => {
  const releases = ["Ain't in LA / Nicole Kidman", "Nicole Kidman EP"].map((title, i) => ({
    title, status: "Official", "track-count": 2 + i, "artist-credit": [{ name: "ADÉLA" }], "release-group": { "primary-type": i === 0 ? "Single" : "EP" },
  }));
  const mb = JSON.stringify({ recordings: [{ "artist-credit": [{ name: "ADÉLA" }], releases }] });
  const negatives = (h: { kvMapKeys: () => string[]; read: (k: string) => { negative?: boolean } | null }) =>
    h.kvMapKeys().filter((k) => k.startsWith("alb_rel_v20:") && h.read(k)?.negative);
  for (const used of [24, 22]) {
    const h = coldStartHost({ mb, answer: () => ({ candidates: [] }) });
    h.cache.set(`play_v1:${h.item.id}`, {
      first: 1_760_000_000_000, last: 1_760_000_000_000, kicked: false,
      queries: Object.fromEntries(Array.from({ length: used }, (_, i) => [`filler ${i}|3000,3010,3040`, { at: 1_760_000_000_000, done: true }])),
    }, 60_000);
    const r = h.play();
    assert.equal(r.last.res.sources.length, 0);
    assert.equal(r.last.res.pending, undefined, `ended: ${JSON.stringify(r.last.res)}`);
    assert.ok((r.last.res.ttlSec ?? 999) <= 30, `an unfinished answer's short ttl, got ${r.last.res.ttlSec}`);
    const keys = [...(h.env.kv.list("") as string[])];
    const read = (k: string) => {
      const raw = h.env.kv.get(k);
      return raw ? ((JSON.parse(raw) as { v: { negative?: boolean } }).v) : null;
    };
    const neg = negatives({ kvMapKeys: () => keys, read });
    if (used === 24) {
      assert.deepEqual(keys.filter((k) => k.startsWith("alb_rel_v20:")), [], "nothing was searched, nothing is concluded");
    } else {
      // Two searches were left (the kick-off and the album's): the album answered, complete and empty, which is a real verdict.
      assert.ok(!keys.some((k) => k.startsWith("alb_rel_v20:rec-")), `no recording record: ${keys.join(" ")}`);
      assert.deepEqual(neg.filter((k) => k.startsWith("alb_rel_v20:rec-")), []);
    }
    const state = h.cache.get<{ tried: string[]; attempts: Record<string, number> }>(`trk_q_v2:${h.album.id}:${h.item.id}`);
    assert.ok(!(state?.tried || []).includes("ADELA Nicole Kidman") || used === 22, `a query that was never sent is not marked tried: ${JSON.stringify(state)}`);
    assert.ok(!h.logs.some((l) => /remembered/.test(l)) || used === 22);
  }
});

coldTest("cold start: a call starts at most 2 blocking host operations, at most one of them long (listing, usenet_check, fetch)", () => {
  // A cold album found on Usenet needs a search, an NZB listing and a usenet_check: three blocking operations.
  const h = coldStartHost({
    usenetServes: true,
    answer: (query) => (query === albumQueryOf ? { candidates: [h.usenet] } : { candidates: [] }),
  });
  const r = h.play();
  assert.ok(r.servedAtMs >= 0, `not served: ${JSON.stringify(r.calls.map((c) => [c.at, c.ops, c.res.pending]))}`);
  assert.ok(r.calls.length >= 2, "the three operations were split over at least two calls");
  for (const c of r.calls) assert.ok(c.ops <= 2, `a call at ${c.at} started ${c.ops} blocking operations`);
  for (const c of r.calls) assert.ok(c.longOps <= 1, `a call at ${c.at} started ${c.longOps} long operations`);
});

// ---------------------------------------------------------------------------------------------
// The play at the store's key limit (the live server's state): host KV operations it costs.
// ---------------------------------------------------------------------------------------------

/** The live store's proportions: 10,000 keys, most of them album_v2:, ~340 dead versions, the current resolver keys, control keys. */
function fillStoreAtQuota(store: Map<string, string>, now: number, total = 10_000): void {
  const put = (k: string) => store.set(k, JSON.stringify({ v: { k }, exp: now + 24 * 3_600_000 }));
  const add = (prefix: string, n: number) => { for (let i = 0; i < n; i++) put(`${prefix}${i}`); };
  for (const [v, n] of [[6, 6], [7, 4], [8, 13], [11, 69], [12, 35], [14, 62], [15, 63], [16, 60]]) add(`alb_rel_v${v}:al-`, n);
  add("trk_q_v1:al-", 25);
  add("alb_rel_v20:al-", 28);
  add("trk_q_v2:al-", 10);
  add("search_retry:al-", 20);
  add("sq_v2:al-", 40);
  add("alb_stage_v13:al-", 3);
  add("play_v1:tr-", 5);
  add("served_v1:tr-", 5);
  add("dz:search:x", 15);
  for (const k of ["rl:deezer:win", "rl:musicbrainz:nextAt", "kv:bloat_swept:v1", "ss:genres:v1"]) put(k);
  add("album_v2:fill-", total - store.size);
}

// Host KV operations of the T1 cold play with the store at its 10,000-key limit (list + get + put + delete),
// measured on commit ea5aeda (the version before the KV change) by running this same test there: 1,965 operations
// (11 listings of the whole store = 110,000 keys, 1,839 single-key reads, 11 quota failures, 24 deletions); on this version: about 270.
const KV_OPS_ON_EA5ACEDA = 1_965;

coldTest("cold start: a cold play with the store at its key limit costs at least 5 times fewer host KV operations than before the KV change", () => {
  const h = coldStartHost({
    answer: (query, age) => {
      if (query === albumQueryOf) return { candidates: [h.usenet], incomplete: age < 7000 };
      if (query === songQueryOf) return age >= 6000 ? { candidates: [h.slsk] } : { candidates: [], incomplete: true };
      return { candidates: [] };
    },
  });
  // The store is full, as on the live server; every host KV call is counted.
  // As routed in production: a /resolve call may not run the full reclaim pass.
  h.cache.setBulkEviction(false);
  const kvMap = h.kvMap;
  fillStoreAtQuota(kvMap, 1_760_000_000_000);
  assert.equal(kvMap.size, 10_000);
  const ops = { list: 0, get: 0, put: 0, delete: 0, listedKeys: 0, quotaFails: 0 };
  const kv = h.env.kv;
  const [oget, oput, odel, olist] = [kv.get, kv.put, kv.delete, kv.list];
  kv.get = (k) => { ops.get++; return oget(k); };
  kv.delete = (k) => { ops.delete++; odel(k); };
  kv.list = (p) => { ops.list++; const r = olist(p); ops.listedKeys += r.length; return r; };
  kv.put = (k, v) => {
    ops.put++;
    if (!kvMap.has(k) && kvMap.size >= 10_000) { ops.quotaFails++; throw new Error('__ETHER_FAULT__{"code":"quota_exceeded","message":"plugins: storage quota exceeded"}'); }
    oput(k, v);
  };
  // /resolve never runs the full pass: it frees a small batch (the player waits). A new resolver (and cache
  // instance) for every call, as the host runs it.
  const probe = { resolve: (req: KindResolveRequest) => h.make(false).resolve(req) } as unknown as AlbumResolver;
  const r = h.play(probe);
  assert.ok(r.servedAtMs >= 0, "still served at the key limit");
  const total = ops.list + ops.get + ops.put + ops.delete;
  console.log(`KVOPS cold play at quota: total=${total} list=${ops.list} (${ops.listedKeys} keys) get=${ops.get} put=${ops.put} delete=${ops.delete} quotaFailures=${ops.quotaFails} calls=${r.calls.length}`);
  assert.ok(total * 5 <= KV_OPS_ON_EA5ACEDA, `${total} operations; before the change ${KV_OPS_ON_EA5ACEDA}`);
});

coldTest("cold start: a 3 s usenet_check after a 0.9 s search: no call blocks more than 4 s", () => {
  // The first call's search waits 0.9 s and lists the NZB (1.2 s); the 3 s check is the one long operation of the next call.
  const h = coldStartHost({
    usenetServes: true,
    listMs: 1200,
    checkMs: 3000,
    searchMs: (query) => (query === albumQueryOf ? 600 : 0),
    answer: (query) => (query === albumQueryOf ? { candidates: [h.usenet] } : { candidates: [] }),
  });
  const r = h.play();
  assert.ok(r.servedAtMs >= 0, `not served: ${JSON.stringify(r.calls.map((c) => [c.at, c.tookMs, c.ops, c.longOps]))}`);
  for (const c of r.calls) {
    assert.ok(c.tookMs <= 4000, `a call at ${c.at} blocked ${c.tookMs} ms`);
    assert.ok(c.ops <= 2 && c.longOps <= 1, `a call at ${c.at} started ${c.ops} operations, ${c.longOps} long`);
  }
  assert.ok(Math.max(...r.calls.map((c) => c.tookMs)) >= 3000, "the check really ran, alone in its call");
});

coldTest("cold start: a Soulseek single found by the song query never answers ahead of a whole album the album stage is about to verify", () => {
  for (const songAt of [0, 3000]) {
    const h = coldStartHost({
      usenetServes: true,
      listMs: 400,
      checkMs: 500,
      // The album search answers at 1 s with a Usenet release that serves the track; it needs a listing and a usenet_check.
      answer: (query, age) => {
        if (query === albumQueryOf) return age >= 1000 ? { candidates: [h.usenet] } : { candidates: [], incomplete: true };
        if (query === songQueryOf) return age >= songAt ? { candidates: [h.slsk] } : { candidates: [], incomplete: true };
        return { candidates: [] };
      },
    });
    const r = h.play();
    const answers = r.calls.filter((c) => !c.res.pending);
    assert.ok(answers.length > 0 && answers[0].res.sources.length > 0, `not served: ${JSON.stringify(r.calls.map((c) => [c.at, c.ops, c.res.pending]))}`);
    const first = answers[0].res.sources;
    assert.equal(first[0].release?.candidate?.nzbUrl, h.usenet.nzbUrl, `song query at ${songAt} ms: the Usenet album is source #1 (${first.map((x) => x.id).join(", ")})`);
    assert.ok(!first.some((x) => x.release?.candidate?.pluginRelease) || first.indexOf(first.find((x) => x.release?.candidate?.pluginRelease)!) > 0);
    assert.ok(r.calls.filter((c) => c.res.pending).length >= 2, "the album needed several calls (search, listing, check)");
  }
});

coldTest("cold start: an answer from song-query results goes out with what is verified at that moment (several candidates, none held up for more)", () => {
  const mk = (id: string): SourceCandidate => ({ title: "ADÉLA - Nicole Kidman [FLAC]", indexer: "SlskSource", size: 30_000_000, pluginRelease: { plugin: "community.slsksource", id } });
  const h = coldStartHost({
    answer: (query, age) => {
      if (query === albumQueryOf) return { candidates: [] };
      if (query === songQueryOf) return age >= 500 ? { candidates: [mk("u1"), mk("u2"), mk("u3")] } : { candidates: [], incomplete: true };
      return { candidates: [] };
    },
  });
  const r = h.play();
  const ids = r.last.res.sources.map((x) => x.release?.candidate?.pluginRelease?.id);
  assert.ok(r.servedAtMs >= 0, "served");
  assert.ok(ids.length >= 1 && ids.length <= 5, `${ids.join(",")}`);
  assert.equal(ids[0], "u1");
  // The album has its verdict (empty, complete): the first verified source is not held for fallbacks.
  assert.ok(r.servedAtMs <= 4000, `served at ${r.servedAtMs}`);
});

coldTest("cold start: a lone Soulseek single among four candidates is not held past 10 s however slow the listings (album search never completes)", () => {
  const figures: string[] = [];
  for (const listMs of [1200, 2400, 3000]) {
    const mk = (id: string): SourceCandidate => ({ title: "ADÉLA - Nicole Kidman [FLAC]", indexer: "SlskSource", size: 30_000_000, pluginRelease: { plugin: "community.slsksource", id } });
    const h = coldStartHost({
      slskListMs: listMs,
      answer: (query) => {
        if (query === albumQueryOf) return { candidates: [], incomplete: true };
        if (query === songQueryOf) return { candidates: [mk("good"), mk("bad1"), mk("bad2"), mk("bad3")], incomplete: true };
        return { candidates: [] };
      },
    });
    const r = h.play();
    const answers = r.calls.filter((c) => !c.res.pending);
    assert.ok(answers.length > 0 && answers[0].res.sources.length > 0, `listings ${listMs}: not served: ${JSON.stringify(r.calls.map((c) => [c.at, c.tookMs, c.ops, c.res.pending]))}`);
    const firstAt = answers[0].at + answers[0].tookMs;
    figures.push(`${listMs} ms listings: first answer at ${firstAt} ms`);
    assert.ok(firstAt <= 10_000, figures[figures.length - 1]);
    assert.equal(answers[0].res.sources[0].release?.candidate?.pluginRelease?.id, "good");
    for (const c of r.calls) assert.ok(c.ops <= 2 && c.longOps <= 1 && c.tookMs <= 4300, `a call at ${c.at}: ${c.ops} ops, ${c.longOps} long, ${c.tookMs} ms`);
  }
  console.log(`FIGURES ${figures.join("; ")}`);
});


function fillStoreNoDead(store: Map<string, string>, now: number): void {
  const put = (k: string) => store.set(k, JSON.stringify({ v: { k }, exp: now + 24 * 3_600_000 }));
  for (let i = 0; i < 28; i++) put(`alb_rel_v20:al-${i}`);
  for (let i = 0; i < 20; i++) put(`sq_v2:al-${i}`);
  for (const k of ["rl:deezer:win", "kv:bloat_swept:v1"]) put(k);
  for (let i = 0; store.size < 10_000; i++) put(`album_v2:al-${100_000 + ((i * 7919) % 900_000)}`);
}

coldTest("cold start at the key limit with nothing to free (no pool, no dead keys): still served, at most 2 listings of the store per call, the play's clock survives", () => {
  const h = coldStartHost({
    answer: (query, age) => {
      if (query === albumQueryOf) return { candidates: [], incomplete: true };
      if (query === songQueryOf) return age >= 3000 ? { candidates: [h.slsk] } : { candidates: [], incomplete: true };
      return { candidates: [] };
    },
  });
  fillStoreNoDead(h.kvMap, 1_760_000_000_000);
  assert.equal(h.kvMap.size, 10_000);
  let lists = 0;
  const kv = h.env.kv;
  const [oput, olist] = [kv.put, kv.list];
  kv.list = (p) => { lists++; return olist(p); };
  kv.put = (k, v) => {
    if (!h.kvMap.has(k) && h.kvMap.size >= 10_000) throw new Error('__ETHER_FAULT__{"code":"quota_exceeded","message":"plugins: storage quota exceeded"}');
    oput(k, v);
  };
  let worst = 0;
  // A new resolver (a new cache instance) for every call, as the host runs it.
  const probe = { resolve: (req: KindResolveRequest) => { lists = 0; const res = h.make(false).resolve(req); worst = Math.max(worst, lists); return res; } } as unknown as AlbumResolver;
  const r = h.play(probe);
  assert.ok(r.servedAtMs >= 0, `not served: ${JSON.stringify(r.calls.map((c) => [c.at, c.res.pending]))}`);
  assert.ok(worst <= 2, `${worst} listings of the store in one call`);
  console.log(`NOTHING-TO-FREE served at ${r.servedAtMs} ms, worst listings per call ${worst}, calls ${r.calls.length}`);
  assert.ok(h.kvMap.has(`play_v1:${h.item.id}`) || r.last.res.sources.length > 0);
});

coldTest("cold start at the key limit with a fully stale pool: the first failed write recovers, later writes do not repeat the stale deletes", () => {
  const h = coldStartHost({ answer: () => ({ candidates: [] }) });
  fillStoreNoDead(h.kvMap, 1_760_000_000_000);
  // A pool naming 600 keys that are not there, tagged as if a full pass had left it.
  h.kvMap.delete("album_v2:al-100000");
  h.kvMap.set("kv:evict_pool:v1", JSON.stringify({ tag: "x", keys: Array.from({ length: 600 }, (_, i) => `album_v2:al-gone-${i}`) }));
  assert.equal(h.kvMap.size, 10_000);
  const ops = { delete: 0, list: 0, put: 0, putFailed: 0 };
  const kv = h.env.kv;
  const [oput, odel, olist] = [kv.put, kv.delete, kv.list];
  kv.delete = (k) => { ops.delete++; odel(k); };
  kv.list = (p) => { ops.list++; return olist(p); };
  kv.put = (k, v) => {
    ops.put++;
    if (!h.kvMap.has(k) && h.kvMap.size >= 10_000) { ops.putFailed++; throw new Error('__ETHER_FAULT__{"code":"quota_exceeded","message":"plugins: storage quota exceeded"}'); }
    oput(k, v);
  };
  const cache = new KVCache(h.env);
  cache.setBulkEviction(false);
  cache.set("play_v1:tr-a", { n: 1 }, 60_000);
  assert.ok(h.kvMap.has("play_v1:tr-a"), "the first failed write recovered");
  const deletesAfterFirst = ops.delete;
  const failsAfterFirst = ops.putFailed;
  assert.ok(deletesAfterFirst <= 40 + 1 + 40, `${deletesAfterFirst} deletes for the first write`);
  assert.ok(ops.list <= 1, `${ops.list} listings`);
  assert.equal(h.kvMap.has("kv:evict_pool:v1"), false, "the stale pool was dropped");
  for (let i = 0; i < 7; i++) cache.set(`play_v1:tr-b${i}`, { n: i }, 60_000);
  for (let i = 0; i < 7; i++) assert.ok(h.kvMap.has(`play_v1:tr-b${i}`), `write ${i} stored`);
  assert.equal(ops.delete, deletesAfterFirst, "no stale delete repeated");
  assert.equal(ops.putFailed, failsAfterFirst, "no further failed puts");
});

coldTest("cold start: a 4 s metadata fetch, a 3.5 s MusicBrainz fetch and a debrid_check: no call starts two of them, nothing blocking after a fetch, and the play completes", () => {
  const mb = JSON.stringify({ recordings: [{ "artist-credit": [{ name: "ADÉLA" }], releases: [
    { title: "Ain't in LA / Nicole Kidman", status: "Official", "track-count": 2, "artist-credit": [{ name: "ADÉLA" }], "release-group": { "primary-type": "Single" } },
  ] }] });
  const recQuery = normalizeText("ADELA Aint in LA Nicole Kidman");
  const torrent: SourceCandidate = { title: "ADELA - PRIMA (2024) FLAC", infoHash: "a".repeat(40), seeders: 5, size: 300_000_000 };
  const h = coldStartHost({
    mb,
    mbMs: 3500,
    answer: (query, age) => {
      if (query === albumQueryOf) return { candidates: [torrent], incomplete: age < 30_000 };
      if (query === recQuery) return age >= 2000 ? { candidates: [h.slsk] } : { candidates: [], incomplete: true };
      return { candidates: [] };
    },
  });
  // The album is not known yet: its metadata comes from the provider (2 s the album + 2 s its track list).
  h.kvMap.delete(`album_v2:${h.album.id}`);
  h.cache.delete(`album_v2:${h.album.id}`);
  const trackJson = h.album.tracks.slice(0, 3).map((t, i) => ({ id: 700101 + i, title: t.title, duration: 200, isrc: i === 0 ? "USABC2400001" : undefined, track_position: i + 1, disk_number: 1, artist: { name: "ADÉLA" } }));
  const detail = { id: 7001, title: "PRIMA", release_date: "2024-01-01", nb_tracks: 3, record_type: "album", artist: { id: 77, name: "ADÉLA" }, tracks: { data: trackJson }, genres: { data: [] } };
  const base = h.env.http.fetch;
  h.env.http.fetch = (req) => {
    if (/\/album\/7001\/tracks/.test(req.url)) { h.noteOp("deezer"); h.advance(2000); return { status: 200, body: JSON.stringify({ data: trackJson, total: 3 }) }; }
    if (/\/album\/7001(\?|$)/.test(req.url)) { h.noteOp("deezer"); h.advance(2000); return { status: 200, body: JSON.stringify(detail) }; }
    return base(req);
  };
  let debrid = 0;
  const baseResolve = h.env.sources.resolve;
  h.env.sources.resolve = (q) => {
    if (q.kind === "debrid_check") { debrid++; h.advance(1000); }
    return baseResolve(q);
  };
  const r = h.play();
  const heavy = (k: string) => k === "deezer" || k === "mb" || k === "debrid_check";
  for (const c of r.calls) {
    const heavies = c.seq.filter(heavy);
    // The two Deezer requests are one metadata fetch.
    const distinct = heavies.filter((k, i) => !(k === "deezer" && heavies[i - 1] === "deezer"));
    assert.ok(distinct.length <= 1, `a call at ${c.at} started ${distinct.join(",")}`);
    const lastHeavy = Math.max(...c.seq.map((k, i) => (k === "deezer" || k === "mb" ? i : -1)));
    assert.ok(lastHeavy < 0 || c.seq.slice(lastHeavy + 1).length === 0 || c.seq.slice(lastHeavy + 1).every((k) => k === "deezer"), `a call at ${c.at} started ${c.seq.slice(lastHeavy + 1).join(",")} after a fetch: ${c.seq.join(",")}`);
    assert.ok(c.tookMs <= 4600, `a call at ${c.at} blocked ${c.tookMs} ms`);
  }
  assert.ok(debrid >= 1, "the debrid_check was made, not skipped");
  assert.ok(r.calls.some((c) => c.seq.includes("deezer")) && r.calls.some((c) => c.seq.includes("mb")), "the metadata fetch and the MusicBrainz fetch happened");
  assert.ok(r.servedAtMs >= 0, `the play completes: ${JSON.stringify(r.calls.map((c) => [c.at, c.tookMs, c.seq.join("+"), c.res.pending]))}`);
  console.log(`FETCHES served at ${r.servedAtMs} ms in ${r.calls.length} calls`);
});


// ---- wrong version picked (2026-11-28): the whole-album fallback took a near-miss title on the strength of the track number ----
function singleAlbumOf(id: string, artist: string, title: string, year: number, tracks: Array<{ id: string; title: string; durationSec: number; feat?: string[] }>): CanonicalAlbum {
  return {
    id, deezerAlbumId: 1, artistId: "ar-1", deezerArtistId: 1, artistName: artist, title, releaseDate: `${year}-01-01`, year, releaseType: "single",
    genres: [], label: "", fans: 0, durationSec: tracks.reduce((a, t) => a + t.durationSec, 0), trackCount: tracks.length, discCount: 1, coverXL: "", coverBig: "", curation: [],
    tracks: tracks.map((t, i) => ({ id: t.id, deezerTrackId: i + 1, title: t.title, disc: 1, trackNumber: i + 1, durationSec: t.durationSec, explicit: false, artistName: artist, featuredArtists: t.feat })),
  };
}
const wrongVersionCases = [
  {
    name: "Ordinary / Wedding Version",
    album: singleAlbumOf("al-705691371", "Alex Warren", "Ordinary", 2025, [{ id: "tr-1", title: "Ordinary", durationSec: 186 }]),
    release: "Alex Warren-Ordinary (Wedding Version)-(075679615237)-SINGLE-16BIT-WEB-FLAC-2025-7SH",
    files: [{ index: 0, path: "01-alex_warren-ordinary_(wedding_version).flac", size: 21_537_332 }],
    wanted: "tr-1",
  },
  {
    name: "Dracula (with JENNIE) / JENNIE Remix",
    album: singleAlbumOf("al-910510411", "Tame Impala", "Dracula (with JENNIE)", 2026, [
      { id: "tr-1", title: "Dracula (with JENNIE)", durationSec: 209, feat: ["JENNIE"] },
      { id: "tr-2", title: "Dracula", durationSec: 205 },
    ]),
    release: "Tame Impala [FLAC]",
    files: [
      { index: 0, path: "1. Tame Impala - Dracula (JENNIE Remix).flac", size: 69_901_053 },
      { index: 1, path: "2. Tame Impala - Dracula.flac", size: 73_171_471 },
    ],
    wanted: "tr-1",
  },
  {
    name: "expectations / Chappell Roan x Olivia Rodrigo (Original Mix)",
    album: singleAlbumOf("al-1121904292", "Olivia Rodrigo", "expectations", 2026, [
      { id: "tr-1", title: "expectations", durationSec: 223 },
      { id: "tr-2", title: "expectations", durationSec: 221 },
    ]),
    release: "Chappell Roan x Olivia Rodrigo-ExpEctations-(00881061725206)-16BIT-WEB-FLAC-2026-1TZNH",
    files: [
      { index: 0, path: "01-chappell_roan_x_olivia_rodrigo-expectations_(original_mix).flac", size: 28_899_595 },
      { index: 1, path: "02-olivia_rodrigo-expectations_(original_mix).flac", size: 28_666_028 },
    ],
    wanted: "tr-1",
  },
];

for (const c of wrongVersionCases) {
  test(`a file that names a version the track does not is no match, whatever its number says: ${c.name}`, () => {
    const whole = matchAlbumReleaseFiles(c.album, c.release, c.files, "flac_preferred");
    assert.equal(Boolean(whole.tracks[c.wanted]), false, `whole-album mapping must not serve ${c.wanted}: ${JSON.stringify(whole.tracks[c.wanted])}`);
    const byTitle = matchTracksInRelease(c.album, c.release, c.files, "flac_preferred");
    assert.equal(Boolean(byTitle.tracks[c.wanted]), false);
  });
}

const FLAC = "flac_preferred" as const;
const oneFile = (path: string, size = 30_000_000) => [{ index: 0, path, size }];

test("whole-album fallback controls: plain, requested remix, credits, remaster, album-title version word and catalogue label still map", () => {
  const ordinary = wrongVersionCases[0].album;
  assert.equal(matchAlbumReleaseFiles(ordinary, "Alex Warren - Ordinary (2025) [FLAC]", oneFile("01 - Ordinary.flac", 21_000_000), FLAC).matched, true, "plain");
  const remix = singleAlbumOf("al-x", "Tame Impala", "Dracula (JENNIE Remix)", 2026, [{ id: "tr-1", title: "Dracula (JENNIE Remix)", durationSec: 209 }]);
  assert.equal(matchAlbumReleaseFiles(remix, "Tame Impala - Dracula (JENNIE Remix) [FLAC]", oneFile("01 - Dracula (JENNIE Remix).flac", 40_000_000), FLAC).matched, true, "requested remix");
  const remixNear = matchAlbumReleaseFiles(remix, "Tame Impala [FLAC]", oneFile("01 - Tame Impala - Dracula (JENNIE Remix).flac", 40_000_000), FLAC);
  assert.equal(Boolean(remixNear.tracks["tr-1"]), true, "requested remix, artist in the file name");
  const credit = singleAlbumOf("al-y", "Tame Impala", "Dracula (with JENNIE)", 2026, [{ id: "tr-1", title: "Dracula (with JENNIE)", durationSec: 209, feat: ["JENNIE"] }]);
  assert.equal(matchAlbumReleaseFiles(credit, "Tame Impala - Dracula [FLAC]", oneFile("01 - Dracula (feat. JENNIE) (2011 Remaster).flac"), FLAC).matched, true, "credit + remaster");
  assert.equal(matchAlbumReleaseFiles(credit, "Tame Impala - Dracula [FLAC]", oneFile("01 - Dracula (with JENNIE).flac"), FLAC).matched, true, "with-credit");
  assert.equal(matchAlbumReleaseFiles(ordinary, "Alex Warren - Ordinary [FLAC]", oneFile("01 - Ordinary (2011 Remaster).flac", 21_000_000), FLAC).matched, true, "remaster");
  assert.equal(matchAlbumReleaseFiles(ordinary, "Alex Warren - Ordinary [FLAC]", oneFile("01 - Ordinary (Album Version).flac", 21_000_000), FLAC).matched, true, "album version label");
  assert.equal(matchAlbumReleaseFiles(ordinary, "Alex Warren - Ordinary [FLAC]", oneFile("01 - Ordinary (Single Version).flac", 21_000_000), FLAC).matched, true, "single version label");
  const live = singleAlbumOf("al-z", "Alex Warren", "Ordinary (Live Version)", 2025, [{ id: "tr-1", title: "Ordinary", durationSec: 186 }]);
  assert.equal(matchAlbumReleaseFiles(live, "Alex Warren - Ordinary [FLAC]", oneFile("01 - Ordinary (Live).flac", 21_000_000), FLAC).matched, true, "version word in the album title");
});

test("whole-album fallback refuses the other version words: mashup, flip, sped up, slowed, nightcore", () => {
  const ordinary = wrongVersionCases[0].album;
  for (const note of ["Mashup", "Flip", "Sped Up", "Slowed", "Nightcore", "Wedding Version"]) {
    const m = matchAlbumReleaseFiles(ordinary, "Alex Warren - Ordinary [FLAC]", oneFile(`01 - Ordinary (${note}).flac`, 21_000_000), FLAC);
    assert.equal(m.matched, false, note);
  }
});

test("whole-album fallback refuses a file led by a collaboration the catalogue does not credit", () => {
  const album = singleAlbumOf("al-c", "Olivia Rodrigo", "expectations", 2026, [{ id: "tr-1", title: "expectations", durationSec: 223 }]);
  for (const name of [
    "01-chappell_roan_x_olivia_rodrigo-expectations.flac",
    "01 - Chappell Roan vs Olivia Rodrigo - expectations.flac",
  ]) {
    assert.equal(matchAlbumReleaseFiles(album, "Olivia Rodrigo [FLAC]", oneFile(name, 28_000_000), FLAC).matched, false, name);
  }
  // Controls: the artist alone, a credited featured artist, and a collaboration that is the artist's own name.
  assert.equal(matchAlbumReleaseFiles(album, "Olivia Rodrigo [FLAC]", oneFile("01 - Olivia Rodrigo - expectations (2011 Remaster).flac", 28_000_000), FLAC).matched, true);
  const feat = singleAlbumOf("al-f", "Olivia Rodrigo", "expectations", 2026, [{ id: "tr-1", title: "expectations", durationSec: 223, feat: ["Chappell Roan"] }]);
  assert.equal(matchAlbumReleaseFiles(feat, "Olivia Rodrigo [FLAC]", oneFile("01-olivia_rodrigo_x_chappell_roan-expectations_(2011_remaster).flac", 28_000_000), FLAC).matched, true, "credited feature");
  const duo = singleAlbumOf("al-d", "Daryl Hall & John Oates", "Rich Girl", 1977, [{ id: "tr-1", title: "Rich Girl", durationSec: 143 }]);
  assert.equal(matchAlbumReleaseFiles(duo, "Hall & Oates [FLAC]", oneFile("01 - Hall & Oates - Rich Girl (2011 Remaster).flac", 20_000_000), FLAC).matched, true, "duo is the artist");
  const rock = singleAlbumOf("al-r", "Olivia Rodrigo", "Rock & Roll", 2026, [{ id: "tr-1", title: "Rock & Roll", durationSec: 143 }]);
  assert.equal(matchAlbumReleaseFiles(rock, "Olivia Rodrigo [FLAC]", oneFile("01 - Rock & Roll (2011 Remaster).flac", 20_000_000), FLAC).matched, true, "title with a joiner");
});

test("Ordinary: with the Wedding Version and a plain release on offer, the plain file is served", () => {
  const album = wrongVersionCases[0].album;
  const wedding: SourceCandidate = { title: wrongVersionCases[0].release, indexer: "SlskSource", size: 21_537_332, pluginRelease: { plugin: "community.slsksource", id: "wed" } };
  const plainC: SourceCandidate = { title: "Alex Warren-Ordinary-(075679615236)-SINGLE-16BIT-WEB-FLAC-2025-7SH", indexer: "SlskSource", size: 22_000_000, pluginRelease: { plugin: "community.slsksource", id: "plain" } };
  const resolver = resolverFor(album, (q) => {
    if (q.kind === "indexer_search") return { candidates: [wedding, plainC] };
    if (q.kind === "release_files") {
      const files = q.candidate?.pluginRelease?.id === "wed"
        ? [{ index: 0, path: "01-alex_warren-ordinary_(wedding_version).flac", size: 21_537_332 }]
        : [{ index: 0, path: "01-alex_warren-ordinary.flac", size: 22_000_000 }];
      return { candidates: [{ ...q.candidate!, files }] };
    }
    return { candidates: [] };
  });
  let res = resolver.resolve({ item: trackItemFor(album, 0) });
  for (let i = 0; i < 8 && res.pending; i++) res = resolver.resolve({ item: trackItemFor(album, 0) });
  assert.ok(res.sources.length >= 1);
  assert.ok(res.sources.every((s) => s.release?.candidate?.pluginRelease?.id === "plain"), JSON.stringify(res.sources.map((s) => s.release?.file)));
});

// ---- review follow-up: the title matcher refuses an untagged collaboration too; "version" alone, release-wide tags, credits in the title ----
const bothMatch = (album: CanonicalAlbum, release: string, files: Array<{ index: number; path: string; size: number }>, id = "tr-1") => ({
  whole: Boolean(matchAlbumReleaseFiles(album, release, files, FLAC).tracks[id]),
  title: Boolean(matchTracksInRelease(album, release, files, FLAC).tracks[id]),
});

test("an untagged collaboration lead is refused by the title matcher as well as the fallback", () => {
  const album = singleAlbumOf("al-c2", "Olivia Rodrigo", "expectations", 2026, [{ id: "tr-1", title: "expectations", durationSec: 223 }]);
  for (const name of [
    "01 - Chappell Roan x Olivia Rodrigo - expectations.flac",
    "01 - Chappell Roan X Olivia Rodrigo - expectations.flac",
    "01 - Chappell Roan vs. Olivia Rodrigo - expectations.flac",
    "01 - Chappell Roan × Olivia Rodrigo - expectations.flac",
    "01-chappell_roan_x_olivia_rodrigo-expectations.flac",
  ]) {
    assert.deepEqual(bothMatch(album, "Olivia Rodrigo [FLAC]", oneFile(name, 28_000_000)), { whole: false, title: false }, name);
  }
  // Controls: the artist alone, credited collaborations and single-name duos, unknown artist, Various Artists.
  assert.deepEqual(bothMatch(album, "Olivia Rodrigo [FLAC]", oneFile("01 - Olivia Rodrigo - expectations.flac", 28_000_000)), { whole: true, title: true });
  const feat = singleAlbumOf("al-f2", "Olivia Rodrigo", "expectations", 2026, [{ id: "tr-1", title: "expectations", durationSec: 223, feat: ["Chappell Roan"] }]);
  assert.equal(bothMatch(feat, "Olivia Rodrigo [FLAC]", oneFile("01 - Chappell Roan x Olivia Rodrigo - expectations.flac", 28_000_000)).title, true, "credited collaboration");
  const duo = singleAlbumOf("al-d2", "Hall & Oates", "Rich Girl", 1977, [{ id: "tr-1", title: "Rich Girl", durationSec: 143 }]);
  assert.deepEqual(bothMatch(duo, "Hall & Oates [FLAC]", oneFile("01 - Hall & Oates - Rich Girl.flac", 20_000_000)), { whole: true, title: true });
  const va = singleAlbumOf("al-v2", "Various Artists", "Hits", 2026, [{ id: "tr-1", title: "expectations", durationSec: 223 }]);
  va.tracks[0].artistName = "Various Artists";
  assert.deepEqual(bothMatch(va, "Hits [FLAC]", oneFile("01 - Chappell Roan x Olivia Rodrigo - expectations.flac", 28_000_000)), { whole: true, title: true }, "Various Artists");
  const unknown = singleAlbumOf("al-u2", "", "expectations", 2026, [{ id: "tr-1", title: "expectations", durationSec: 223 }]);
  unknown.tracks[0].artistName = "";
  assert.equal(bothMatch(unknown, "Hits [FLAC]", oneFile("01 - Chappell Roan x Olivia Rodrigo - expectations.flac", 28_000_000)).title, true, "unknown artist");
});

test("a lone 'version' word is carried by the title's own version word", () => {
  for (const [title, note] of [["Song (Live)", "Live Version"], ["Song (Acoustic)", "Acoustic Version"], ["Song (Mono)", "Mono Version"]]) {
    const album = singleAlbumOf("al-lv", "Some Band", title, 2020, [{ id: "tr-1", title, durationSec: 200 }]);
    assert.equal(matchAlbumReleaseFiles(album, "Some Band [FLAC]", oneFile(`01 - Some Band - Song (${note}).flac`, 30_000_000), FLAC).matched, true, `${title} / ${note}`);
  }
  const plain = singleAlbumOf("al-pl", "Some Band", "Song", 2020, [{ id: "tr-1", title: "Song", durationSec: 200 }]);
  for (const note of ["Wedding Version", "Radio Edit"]) {
    assert.equal(matchAlbumReleaseFiles(plain, "Some Band [FLAC]", oneFile(`01 - Some Band - Song (${note}).flac`, 30_000_000), FLAC).matched, false, note);
  }
  const radio = singleAlbumOf("al-rd", "Some Band", "Song (Radio Edit)", 2020, [{ id: "tr-1", title: "Song (Radio Edit)", durationSec: 200 }]);
  assert.equal(matchAlbumReleaseFiles(radio, "Some Band [FLAC]", oneFile("01 - Some Band - Song (Radio Edit).flac", 30_000_000), FLAC).matched, true, "requested radio edit");
});

test("live-type words are one family: a live-type word in the album or track title carries a '(Live)' tag, a studio title carries none", () => {
  const titles = ["Pennyroyal Tea", "Dumb", "Polly", "On a Plain", "Something in the Way", "Plateau", "Oh Me", "Lake of Fire"];
  const tracks = titles.map((t, i) => ({ id: `tr-${i + 1}`, title: t, durationSec: 200 }));
  const files = titles.map((t, i) => ({ index: i, path: `${String(i + 1).padStart(2, "0")} - ${t} (Live).flac`, size: 30_000_000 }));
  for (const name of ["MTV Unplugged in New York", "Live at Wembley"]) {
    const live = singleAlbumOf("al-live", "Some Band", name, 1994, tracks);
    live.releaseType = "album";
    assert.equal(matchAlbumReleaseFiles(live, "Rel", files, FLAC).matched, true, name);
  }
  const studio = singleAlbumOf("al-studio", "Some Band", "Plain Album", 1994, tracks);
  studio.releaseType = "album";
  assert.equal(matchAlbumReleaseFiles(studio, "Rel", files, FLAC).matched, false, "a full (Live) pack on a studio album");
  // Accepted cost: a live album whose title has no live-type word is refused in the fallback.
  const alive = singleAlbumOf("al-alive", "Some Band", "Alive 2007", 2007, tracks);
  alive.releaseType = "album";
  assert.equal(matchAlbumReleaseFiles(alive, "Rel", files, FLAC).matched, false, "Alive 2007");
  // A track title with the word carries it for that track.
  const one = singleAlbumOf("al-one", "Some Band", "Plain Album", 1994, [{ id: "tr-1", title: "Song (Live)", durationSec: 200 }]);
  assert.equal(matchAlbumReleaseFiles(one, "Rel", oneFile("01 - Song (Unplugged).flac"), FLAC).matched, true, "family within the track title");
});

test("artists credited in the title text count as credited for the lead check", () => {
  const album = singleAlbumOf("al-ti", "David Guetta", "Titanium (feat. Sia)", 2011, [{ id: "tr-1", title: "Titanium (feat. Sia)", durationSec: 245 }]);
  assert.equal(matchAlbumReleaseFiles(album, "David Guetta [FLAC]", oneFile("01 - David Guetta & Sia - Titanium (2011 Remaster).flac", 30_000_000), FLAC).matched, true);
  const other = singleAlbumOf("al-ti2", "David Guetta", "Titanium", 2011, [{ id: "tr-1", title: "Titanium", durationSec: 245 }]);
  assert.equal(matchAlbumReleaseFiles(other, "David Guetta [FLAC]", oneFile("01 - David Guetta x Sia - Titanium (2011 Remaster).flac", 30_000_000), FLAC).matched, false, "not credited");
  assert.equal(matchAlbumReleaseFiles(album, "David Guetta [FLAC]", oneFile("01 - David Guetta x Sia - Titanium (2011 Remaster).flac", 30_000_000), FLAC).matched, true, "credited in the title");
});

test("an '&' lead is no mashup: real collaborations credited to one name map in both matchers", () => {
  const cases: Array<[string, string, string, string]> = [
    ["Calvin Harris", "One Kiss", "01 - Calvin Harris & Dua Lipa - One Kiss.flac", "Calvin Harris [FLAC]"],
    ["Hootie", "Only Wanna Be With You", "01 - Hootie & The Blowfish - Only Wanna Be With You.flac", "Hootie [FLAC]"],
    ["Olivia Rodrigo", "expectations", "Olivia Rodrigo & Chappell Roan - expectations.flac", "Olivia Rodrigo [FLAC]"],
  ];
  for (const [artist, title, file, rel] of cases) {
    const album = singleAlbumOf("al-amp", artist, title, 2020, [{ id: "tr-1", title, durationSec: 200 }]);
    assert.deepEqual(bothMatch(album, rel, oneFile(file, 30_000_000)), { whole: true, title: true }, file);
  }
  // The same mashup, joined by "&" and tagged "(original_mix)", is still refused through its version note.
  const album = singleAlbumOf("al-amp2", "Olivia Rodrigo", "expectations", 2026, [{ id: "tr-1", title: "expectations", durationSec: 223 }]);
  assert.equal(bothMatch(album, "Rel", oneFile("01 - Chappell Roan & Olivia Rodrigo - expectations (original_mix).flac", 28_000_000)).whole, false);
});

test("a pack of other versions is refused however many files carry the note", () => {
  const titles = ["Alpha", "Bravo", "Charlie", "Delta", "Echo", "Foxtrot", "Golf", "Hotel"];
  const album = singleAlbumOf("al-pack", "Some Band", "Plain Album", 2020, titles.map((t, i) => ({ id: `tr-${i + 1}`, title: t, durationSec: 200 })));
  album.releaseType = "album";
  const packFiles = (note: string) => titles.map((t, i) => ({ index: i, path: `${String(i + 1).padStart(2, "0")} - ${t} (${note}).flac`, size: 30_000_000 }));
  for (const note of ["Remix", "Karaoke Version", "Instrumental", "Acoustic", "Sped Up", "Wedding Version", "Nightcore", "Slowed", "Mashup", "Piano Version", "Demo"]) {
    const files = packFiles(note);
    assert.equal(matchAlbumReleaseFiles(album, "Rel", files, FLAC).matched, false, `full pack: ${note}`);
    // Half the album tagged: still no release-wide exemption.
    const half = files.map((f, i) => (i % 2 === 0 ? f : { ...f, path: f.path.replace(` (${note})`, "") }));
    assert.equal(Object.keys(matchAlbumReleaseFiles(album, "Rel", half, FLAC).tracks).some((id) => Number(id.slice(3)) % 2 === 1), false, `half pack: ${note}`);
  }
  const ep = singleAlbumOf("al-ep", "Some Band", "Plain EP", 2020, titles.slice(0, 3).map((t, i) => ({ id: `tr-${i + 1}`, title: t, durationSec: 200 })));
  assert.equal(matchAlbumReleaseFiles(ep, "Rel", packFiles("Remix").slice(0, 3), FLAC).matched, false, "3-remix EP");
  assert.equal(matchAlbumReleaseFiles(album, "Rel", packFiles("Live"), FLAC).matched, false, "live pack on a studio album");
});

// ---------------------------------------------------------------------------------------------
// A press plays any copy at once, and the search goes on for FLAC (Californication / "Around the World").
// ---------------------------------------------------------------------------------------------

const RHCP_TITLES = ["Around the World", "Parallel Universe", "Scar Tissue", "Otherside", "Get on Top", "Californication", "Easily", "Porcelain", "Emit Remmus", "I Like Dirt", "This Velvet Glove", "Savior", "Purple Stain", "Right on Time", "Road Trippin'"];
/** The 26 files of the live release "Red Hot Chili Peppers - Californication (1999) FLAC" (scene names, group tag -eos). */
const RHCP_SCENE_FILES = [
  "00-red_hot_chili_peppers-californication-flac-1999-eos.m3u", "00-red_hot_chili_peppers-californication-flac-1999-eos.nfo", "00-red_hot_chili_peppers-californication-flac-1999-eos.sfv",
  "01-red_hot_chili_peppers-around_the_world-eos.flac", "02-red_hot_chili_peppers-parallel_universe-eos.flac", "03-red_hot_chili_peppers-scar_tissue-eos.flac",
  "04-red_hot_chili_peppers-otherside-eos.flac", "05-red_hot_chili_peppers-get_on_top-eos.flac", "06-red_hot_chili_peppers-californication-eos.flac",
  "07-red_hot_chili_peppers-easily-eos.flac", "08-red_hot_chili_peppers-porcelain-eos.flac", "09-red_hot_chili_peppers-emit_remmus-eos.flac",
  "10-red_hot_chili_peppers-i_like_dirt-eos.flac", "11-red_hot_chili_peppers-this_velvet_glove-eos.flac", "12-red_hot_chili_peppers-savior-eos.flac",
  "13-red_hot_chili_peppers-purple_stain-eos.flac", "14-red_hot_chili_peppers-right_on_time-eos.flac", "15-red_hot_chili_peppers-road_trippin-eos.flac",
  "Red_Hot_Chili_Peppers-Californication-FLAC-1999-EOS.par2", "Red_Hot_Chili_Peppers-Californication-FLAC-1999-EOS.vol000+01.PAR2",
  "Red_Hot_Chili_Peppers-Californication-FLAC-1999-EOS.vol001+02.PAR2", "Red_Hot_Chili_Peppers-Californication-FLAC-1999-EOS.vol003+04.PAR2",
  "Red_Hot_Chili_Peppers-Californication-FLAC-1999-EOS.vol007+08.PAR2", "Red_Hot_Chili_Peppers-Californication-FLAC-1999-EOS.vol015+16.PAR2",
  "Red_Hot_Chili_Peppers-Californication-FLAC-1999-EOS.vol031+27.PAR2", "Red_Hot_Chili_Peppers-Californication-FLAC-1999-EOS.vol058+53.PAR2",
];

/** The harness with a settable clock (the fake host's own never moves). */
function clockedHarness(album: CanonicalAlbum, onResolve: (q: SourceQuery, clock: { now: number }) => { candidates?: SourceCandidate[] }) {
  const clock = { now: 1_760_000_000_000 };
  const h = harness(album, (q) => onResolve(q, clock));
  h.env.now = () => clock.now;
  h.cache.set(`album_v2:${album.id}`, album, 24 * 3_600_000); // the harness keeps it 10 min: presses here are minutes apart
  return { ...h, clock };
}

/** Runs the resolver's slices (the host re-calls a pending answer); returns the answer and the slice count. */
function runSlices(h: { resolver: AlbumResolver; clock: { now: number } }, item: KindItem, max = 10) {
  let slices = 1;
  let res = h.resolver.resolve({ item });
  while (res.pending && slices < max) {
    h.clock.now += 250;
    res = h.resolver.resolve({ item });
    slices++;
  }
  return { res, slices };
}

/** Matching takes `ms` of the clock in the plugin runtime (the real one is the slow fuzzy album mapping, 2.7 s for the 26 files). */
function slowMatching<T>(clock: { now: number }, ms: number, fn: (matches: { n: number }) => T): T {
  const proto = AlbumResolver.prototype as unknown as { matchRelease: (...a: unknown[]) => unknown };
  const orig = proto.matchRelease;
  const matches = { n: 0 };
  proto.matchRelease = function (this: unknown, ...a: unknown[]) {
    matches.n++;
    const r = orig.apply(this, a);
    clock.now += ms;
    return r;
  };
  try { return fn(matches); } finally { proto.matchRelease = orig; }
}

function californicationUsenet() {
  const album = albumOf("al-90875", "Red Hot Chili Peppers", "Californication", 1999, RHCP_TITLES, {}, 220);
  const cand: SourceCandidate = { title: "Red Hot Chili Peppers - Californication (1999) FLAC", indexer: "NZBgeek", nzbUrl: "https://nzb.test/rhcp-californication", size: 430_000_000 };
  return { album, cand };
}

test("any-copy 1: a match that takes 2.7 s does not loop the stage: the usenet_check starts in the next slice and the release is served", () => {
  const { album, cand } = californicationUsenet();
  const h = clockedHarness(album, (q, clock) => {
    if (q.kind === "indexer_search") return { candidates: [cand] };
    if (q.kind === "release_files") { clock.now += 300; return { candidates: [{ ...cand, files: filesOf(RHCP_SCENE_FILES, 30_000_000) }] }; }
    if (q.kind === "usenet_check") { clock.now += 500; return usenetOk(cand); }
    return { candidates: [] };
  });
  const { res, slices } = slowMatching(h.clock, 2700, () => runSlices(h, trackItemFor(album, 0), 8));
  assert.equal(res.pending, undefined, `still pending after ${slices} slices\n${h.logs.join("\n")}`);
  assert.ok(slices <= 3, `${slices} slices`);
  assert.equal(h.calls.filter((q) => q.kind === "usenet_check").length, 1);
  assert.equal(h.calls.filter((q) => q.kind === "release_files").length, 1, "the kept listing is not asked again");
  assert.equal(res.sources[0]?.release?.candidate?.nzbUrl, cand.nzbUrl);
});

test("any-copy 2: the kept match is reused: the deferring slice matches, the next one does not", () => {
  const { album, cand } = californicationUsenet();
  const h = clockedHarness(album, (q, clock) => {
    if (q.kind === "indexer_search") return { candidates: [cand] };
    if (q.kind === "release_files") return { candidates: [{ ...cand, files: filesOf(RHCP_SCENE_FILES, 30_000_000) }] };
    if (q.kind === "usenet_check") return usenetOk(cand);
    return { candidates: [] };
  });
  const { res, matches } = slowMatching(h.clock, 2700, (m) => ({ ...runSlices(h, trackItemFor(album, 0), 8), matches: m }));
  assert.equal(res.pending, undefined);
  assert.equal(matches.n, 1, "matched once for the whole album");
  const probes = h.logs.filter((l) => /^resolve-album: probe al-90875/.test(l));
  assert.equal(probes.length, 2, h.logs.join("\n"));
  assert.match(probes[1], /matched in 0ms/);
});

test("any-copy 3: a usenet_check put off twice is verified unchecked in the third slice; the stage moves on", () => {
  const { album, cand } = californicationUsenet();
  const h = clockedHarness(album, (q) => {
    if (q.kind === "indexer_search") return { candidates: [cand] };
    if (q.kind === "release_files") return { candidates: [{ ...cand, files: filesOf(RHCP_SCENE_FILES, 30_000_000) }] };
    if (q.kind === "usenet_check") return usenetOk(cand);
    return { candidates: [] };
  });
  // The check never fits a slice (the first long operation, the listing, is the one that does).
  const proto = AlbumResolver.prototype as unknown as { canStart: (kind: string, worstMs: number) => boolean };
  const orig = proto.canStart;
  let longAsks = 0;
  proto.canStart = function (this: unknown, kind: string, worstMs: number) {
    if (kind === "long" && worstMs === 3000 && ++longAsks > 1) return false;
    return orig.call(this, kind, worstMs);
  };
  let out: ReturnType<typeof runSlices>;
  try { out = runSlices(h, trackItemFor(album, 0), 8); } finally { proto.canStart = orig; }
  assert.equal(out.res.pending, undefined, h.logs.join("\n"));
  assert.equal(out.slices, 3, "two deferrals, then verified unchecked");
  assert.equal(h.calls.filter((q) => q.kind === "usenet_check").length, 0);
  assert.ok(h.logs.some((l) => /put off 2 times, verified unchecked/.test(l)));
  assert.equal(out.res.sources[0]?.release?.candidate?.nzbUrl, cand.nzbUrl);
});

/** Two Usenet releases (a slow listing each) and a Soulseek copy, as in the live album stage. */
function stalledAlbumFixture(listMs: { current: number }) {
  const album = albumOf("al-90875", "Red Hot Chili Peppers", "Californication", 1999, RHCP_TITLES, {}, 220);
  const junk: SourceCandidate = { title: "Red Hot Chili Peppers - Californication (1999) FLAC", indexer: "NZBgeek", nzbUrl: "https://nzb.test/rhcp-junk", size: 430_000_000 };
  const flac: SourceCandidate = { title: "Red.Hot.Chili.Peppers.Californication.1999.CD.FLAC-GRP", indexer: "NZBgeek", nzbUrl: "https://nzb.test/rhcp-flac", size: 420_000_000 };
  const slsk: SourceCandidate = { title: "Red Hot Chili Peppers - Californication (1999) [MP3]", indexer: "SlskSource", size: 120_000_000, pluginRelease: { plugin: "community.slsksource", id: "folder-mp3" } };
  const h = clockedHarness(album, (q, clock) => {
    if (q.kind === "indexer_search") return { candidates: [junk, flac, slsk] };
    if (q.kind === "release_files") {
      if (q.candidate?.pluginRelease) return { candidates: [{ ...slsk, files: filesOf(RHCP_TITLES.map((t, i) => `${pad2(i + 1)} ${t}.mp3`), 8_000_000) }] };
      clock.now += listMs.current;
      if (q.candidate?.nzbUrl === junk.nzbUrl) return { candidates: [{ ...junk, files: filesOf(["readme.nfo", "cover.jpg"], 1000) }] };
      return { candidates: [{ ...flac, files: filesOf(RHCP_TITLES.map((t, i) => `${pad2(i + 1)} ${t}.flac`), 30_000_000) }] };
    }
    if (q.kind === "usenet_check") return usenetOk(q.candidate as SourceCandidate);
    return { candidates: [] };
  });
  return { album, junk, flac, slsk, h };
}

test("any-copy 4: a stalled album stage lets a plugin copy serve on the first press, ahead of the Usenet candidates still queued", () => {
  const listMs = { current: 3000 };
  const { album, flac, slsk, h } = stalledAlbumFixture(listMs);
  const { res, slices } = runSlices(h, trackItemFor(album, 0), 10);
  assert.equal(res.pending, undefined, h.logs.join("\n"));
  assert.ok(slices <= 3, `${slices} slices`);
  assert.ok(h.logs.some((l) => /resolve-album: stalled al-90875/.test(l)), h.logs.join("\n"));
  assert.equal(res.sources[0]?.release?.candidate?.pluginRelease?.id, slsk.pluginRelease!.id);
  assert.equal(res.sources[0]?.release?.candidate?.nzbUrl, undefined);
  const listed = h.calls.filter((q) => q.kind === "release_files").map((q) => q.candidate?.pluginRelease ? "plugin" : q.candidate?.nzbUrl);
  assert.ok(listed.indexOf("plugin") >= 0 && listed.indexOf("plugin") < listed.indexOf(flac.nzbUrl), `plugin listed ahead of the queued FLAC: ${listed.join(", ")}`);
});

test("any-copy 5: a slice that defers a usenet_check with a release verified already serves that release at once", () => {
  const album = albumOf("al-90875", "Red Hot Chili Peppers", "Californication", 1999, RHCP_TITLES, {}, 220);
  const partial: SourceCandidate = { title: "Red Hot Chili Peppers - Californication (1999) FLAC", indexer: "NZBgeek", nzbUrl: "https://nzb.test/rhcp-partial", size: 300_000_000 };
  const whole: SourceCandidate = { title: "Red.Hot.Chili.Peppers.Californication.1999.CD.FLAC-GRP", indexer: "NZBgeek", nzbUrl: "https://nzb.test/rhcp-whole", size: 430_000_000 };
  const h = clockedHarness(album, (q, clock) => {
    if (q.kind === "indexer_search") return { candidates: [partial, whole] };
    if (q.kind === "release_files") {
      clock.now += 1500;
      const n = q.candidate?.nzbUrl === partial.nzbUrl ? 11 : 15;
      return { candidates: [{ ...(q.candidate as SourceCandidate), files: filesOf(RHCP_TITLES.slice(0, n).map((t, i) => `${pad2(i + 1)} ${t}.flac`), 30_000_000) }] };
    }
    if (q.kind === "usenet_check") { clock.now += 500; return usenetOk(q.candidate as SourceCandidate); }
    return { candidates: [] };
  });
  const { res, slices } = runSlices(h, trackItemFor(album, 0), 6);
  assert.equal(res.pending, undefined, h.logs.join("\n"));
  assert.ok(slices <= 3, `${slices} slices`);
  assert.ok(res.sources.length >= 1);
});

type AnyCopyRecord = { expiresAt: number; exhausted: boolean; upgradeAt?: number; resumes?: number; releases: Array<{ qualityTier: string }> };

/** The first press of the stalled album: the Soulseek mp3 plays, the Usenet FLAC is still unlisted. */
function lossyFirstPress() {
  const listMs = { current: 3000 };
  const fx = stalledAlbumFixture(listMs);
  const item = trackItemFor(fx.album, 0);
  const first = runSlices(fx.h, item, 10);
  assert.equal(first.res.sources[0]?.release?.candidate?.pluginRelease?.id, fx.slsk.pluginRelease!.id);
  const rec = fx.h.cache.get<AnyCopyRecord>(albumCacheKey(fx.album.id))!;
  return { ...fx, listMs, item, rec, t0: fx.h.clock.now };
}
const searchesOf = (h: { calls: SourceQuery[] }) => h.calls.filter((q) => q.kind === "indexer_search").length;
const listingsOf = (h: { calls: SourceQuery[] }) => h.calls.filter((q) => q.kind === "release_files").length;

/** Press spacing of real listening: a song is 3-4 minutes, the stage (2 min) is gone by the next press. */
const PRESS_GAP_MS = 4 * 60_000;

/**
 * The stalled album with several Usenet releases ahead of the FLAC: junk ones (no audio), then the FLAC, which is
 * found only after some presses. `flacAt`: how many junk releases are listed before the FLAC is reachable.
 */
function walkingFixture(withFlac = true, junkCount = 2) {
  const album = albumOf("al-90875", "Red Hot Chili Peppers", "Californication", 1999, RHCP_TITLES, {}, 220);
  const junk: SourceCandidate[] = Array.from({ length: junkCount }, (_, i) => i + 1).map((n) => ({ title: `Red Hot Chili Peppers - Californication (1999) FLAC rel${n}`, indexer: "NZBgeek", nzbUrl: `https://nzb.test/rhcp-junk${n}`, size: (500 - n * 10) * 1_000_000 }));
  const flac: SourceCandidate = { title: "Red Hot Chili Peppers - Californication (1999)", indexer: "NZBgeek", nzbUrl: "https://nzb.test/rhcp-flac-last", size: 100_000_000 };
  const slsk: SourceCandidate = { title: "Red Hot Chili Peppers - Californication (1999) [MP3]", indexer: "SlskSource", size: 120_000_000, pluginRelease: { plugin: "community.slsksource", id: "folder-mp3" } };
  const h = clockedHarness(album, (q, clock) => {
    if (q.kind === "indexer_search") return { candidates: [...junk, ...(withFlac ? [flac] : []), slsk] };
    if (q.kind === "release_files") {
      if (q.candidate?.pluginRelease) return { candidates: [{ ...slsk, files: filesOf(RHCP_TITLES.map((t, i) => `${pad2(i + 1)} ${t}.mp3`), 8_000_000) }] };
      clock.now += 3000;
      if (q.candidate?.nzbUrl === flac.nzbUrl) return { candidates: [{ ...flac, files: filesOf(RHCP_TITLES.map((t, i) => `${pad2(i + 1)} ${t}.flac`), 30_000_000) }] };
      return { candidates: [{ ...(q.candidate as SourceCandidate), files: filesOf(["readme.nfo"], 1000) }] };
    }
    if (q.kind === "usenet_check") return usenetOk(q.candidate as SourceCandidate);
    return { candidates: [] };
  });
  const item = trackItemFor(album, 0);
  const first = runSlices(h, item, 12);
  assert.equal(first.res.sources[0]?.release?.candidate?.pluginRelease?.id, slsk.pluginRelease!.id, h.logs.join("\n"));
  const nzbListed = () => h.calls.filter((q) => q.kind === "release_files" && q.candidate?.nzbUrl).map((q) => q.candidate!.nzbUrl as string);
  /** One press, 4 minutes after the last, one call: no polling. */
  const press = () => {
    h.clock.now += PRESS_GAP_MS;
    const before = h.calls.length;
    const res = h.resolver.resolve({ item });
    return { res, newCalls: h.calls.slice(before), rec: h.cache.get<AnyCopyRecord>(albumCacheKey(album.id))! };
  };
  return { album, junk, flac, slsk, h, item, nzbListed, press };
}

test("any-copy 6a: presses 4 minutes apart each play the lossy copy after at most one host operation, walk on through new candidates, and the FLAC leads once reached", () => {
  const f = walkingFixture();
  const seen = new Set(f.nzbListed());
  let flacPress = 0;
  let prevListed = f.nzbListed().length;
  let lastResumes = 0;
  for (let n = 1; n <= 6 && !flacPress; n++) {
    const { res, rec, newCalls } = f.press();
    assert.equal(res.pending, undefined, `press ${n} answers at once`);
    assert.ok(newCalls.length <= 1, `press ${n}: ${newCalls.length} host operations (${newCalls.map((q) => q.kind).join(",")})`);
    const top = res.sources[0]?.release?.candidate;
    if (top?.nzbUrl === f.flac.nzbUrl) { flacPress = n; break; }
    assert.equal(top?.pluginRelease?.id, f.slsk.pluginRelease!.id, `press ${n} plays the known lossy copy`);
    assert.ok((rec.resumes || 0) >= lastResumes && (rec.resumes || 0) <= 3);
    lastResumes = rec.resumes || 0;
    const listed = f.nzbListed();
    const fresh = listed.slice(prevListed);
    assert.ok(fresh.every((u) => !seen.has(u)), `press ${n} listed only candidates not probed before: ${fresh.join(",")}`);
    fresh.forEach((u) => seen.add(u));
    prevListed = listed.length;
    if (n === 1) assert.ok(newCalls.every((q) => q.kind === "indexers" || q.kind === "indexer_search"), "the first upgrade press only searches and keeps the shortlist");
  }
  assert.ok(flacPress > 1, "the FLAC was reached within the resume limit\n" + f.h.logs.slice(-12).join("\n"));
  assert.ok(seen.size >= 2, "presses walked through several candidates");
  // From then on the FLAC leads, with the lossy copy second and no more searching.
  const searches = searchesOf(f.h);
  const next = f.press();
  assert.equal(next.res.sources[0]?.release?.candidate?.nzbUrl, f.flac.nzbUrl);
  assert.equal(next.res.sources[1]?.release?.candidate?.pluginRelease?.id, f.slsk.pluginRelease!.id);
  assert.equal(next.rec.upgradeAt, undefined);
  assert.equal(searchesOf(f.h), searches);
});

test("any-copy 6f: an upgrade press does at most one host operation before answering, whatever the stage holds", () => {
  const f = walkingFixture(true, 3);
  for (let n = 1; n <= 5; n++) {
    const { res, newCalls } = f.press();
    assert.equal(res.pending, undefined);
    assert.ok(newCalls.length <= 1, `press ${n}: ${newCalls.map((q) => q.kind).join(",")}`);
  }
});

test("any-copy 6b: a press before upgradeAt answers the lossy copy at once, with no search", () => {
  const f = lossyFirstPress();
  const { h } = f;
  const [searches, listings] = [searchesOf(h), listingsOf(h)];
  h.clock.now = f.t0 + 75_000; // past the repeat window, before upgradeAt
  const res = h.resolver.resolve({ item: f.item });
  assert.equal(res.pending, undefined);
  assert.equal(res.sources[0]?.release?.candidate?.pluginRelease?.id, f.slsk.pluginRelease!.id);
  assert.equal(searchesOf(h), searches, h.calls.filter((q) => q.kind === "indexer_search").map((q) => q.query).join(" | ") + "\n" + h.logs.slice(-6).join("\n"));
  assert.equal(listingsOf(h), listings, h.calls.filter((q) => q.kind === "release_files").map((q) => q.candidate?.nzbUrl || q.candidate?.pluginRelease?.id).join(" | ") + "\n" + h.logs.slice(-8).join("\n"));
});

test("any-copy 6c: a search at its end, or at its resume limit, is not gone on with by later presses", () => {
  // Resume limit: the record says three resumes were made.
  const f = lossyFirstPress();
  f.h.cache.set(albumCacheKey(f.album.id), { ...f.rec, resumes: 3 }, 3_600_000);
  const [searches, listings] = [searchesOf(f.h), listingsOf(f.h)];
  f.h.clock.now = f.t0 + 200_000;
  const res = f.h.resolver.resolve({ item: f.item });
  assert.equal(res.sources[0]?.release?.candidate?.pluginRelease?.id, f.slsk.pluginRelease!.id);
  assert.equal(searchesOf(f.h), searches, "no search at the resume limit");
  assert.equal(listingsOf(f.h), listings);
  // Exhausted: every candidate was listed (only a plugin copy and a junk release): no upgradeAt, no search.
  const album = albumOf("al-90876", "Red Hot Chili Peppers", "Californication", 1999, RHCP_TITLES, {}, 220);
  const slsk: SourceCandidate = { title: "Red Hot Chili Peppers - Californication (1999) [MP3]", indexer: "SlskSource", size: 120_000_000, pluginRelease: { plugin: "community.slsksource", id: "only-mp3" } };
  const h = clockedHarness(album, (q) => {
    if (q.kind === "indexer_search") return { candidates: [slsk] };
    if (q.kind === "release_files") return { candidates: [{ ...slsk, files: filesOf(RHCP_TITLES.map((t, i) => `${pad2(i + 1)} ${t}.mp3`), 8_000_000) }] };
    return { candidates: [] };
  });
  const item = trackItemFor(album, 0);
  assert.equal(runSlices(h, item, 6).res.sources.length, 1);
  const rec = h.cache.get<AnyCopyRecord>(albumCacheKey(album.id))!;
  assert.equal(rec.exhausted, true);
  assert.equal(rec.upgradeAt, undefined);
  const n = searchesOf(h);
  h.clock.now += 500_000;
  assert.equal(h.resolver.resolve({ item }).sources.length, 1);
  assert.equal(searchesOf(h), n, "no search for an exhausted album");
});

test("any-copy 6d: the stall rule promotes the plugin copy once per stage, and not at all when the record already plays a copy", () => {
  const f = walkingFixture(false);
  const stalled = () => f.h.logs.filter((l) => /resolve-album: stalled/.test(l)).length;
  assert.equal(stalled(), 1, "once on the first press");
  for (let n = 0; n < 3; n++) {
    const r = f.press();
    assert.equal(r.res.sources[0]?.release?.candidate?.pluginRelease?.id, f.slsk.pluginRelease!.id);
  }
  assert.equal(stalled(), 1, "never again on the resume presses");
});

test("any-copy 6e: with no FLAC anywhere the search stops after MAX_ALBUM_RESUMES resumes that did their work, and the lossy copy keeps playing", () => {
  const f = walkingFixture(false, 8);
  // Press 1 only searches (no resume counted); presses 2-4 probe: resumes 1, 2, 3, exhausted only after the third did its probe.
  const expected: Array<[number, boolean]> = [[0, false], [1, false], [2, false], [3, true]];
  expected.forEach(([resumes, exhausted], idx) => {
    const r = f.press();
    assert.equal(r.res.pending, undefined);
    assert.equal(r.rec.resumes || 0, resumes, `press ${idx + 1}`);
    assert.equal(Boolean(r.rec.exhausted), exhausted, `press ${idx + 1}`);
  });
  const [searches, listings] = [searchesOf(f.h), listingsOf(f.h)];
  for (let n = 0; n < 3; n++) {
    const r = f.press();
    assert.equal(r.res.sources[0]?.release?.candidate?.pluginRelease?.id, f.slsk.pluginRelease!.id);
    assert.equal(r.rec.resumes, 3);
  }
  assert.equal(searchesOf(f.h), searches, "no search after the limit");
  assert.equal(listingsOf(f.h), listings, "no listing after the limit");
});

// Live failure 2026-12-01: "Hips Don't Lie" on "Oral Fixation, Vol. 2 (Expanded Edition)" (a bonus track).
// The CD single's release name carries the song, but it was listed behind size-sorted "maybes".
const HIPS_RELEASES = {
  cds: "Shakira.feat..Wyclef.Jean-Hips.Dont.Lie-(82876.81739.2)-CDS-FLAC-2006-XXX",
  paren: "Shakira - Hips Don't Lie (feat. Wyclef Jean) [FLAC]",
  underscore: "Shakira-Hips_Dont_Lie-CDS-2006",
  other: "Shakira-Whenever.Wherever-CDS-FLAC",
};

test("song-tie: a release name carrying the song title is tied to a song query, apostrophe dropped or kept", () => {
  const album = { artistName: "Shakira", title: "Oral Fixation, Vol. 2 (Expanded Edition)", year: 2005, releaseType: "album" as const, durationSec: 3600,
    recording: true, lenient: true, trackCount: 16, otherArtists: ["Wyclef Jean"] };
  for (const altTitle of ["Hips Don't Lie", "Hips Don’t Lie", "Hips Don't Lie (feat. Wyclef Jean)"]) {
    for (const name of [HIPS_RELEASES.cds, HIPS_RELEASES.paren, HIPS_RELEASES.underscore]) {
      const pre = preScoreAlbumCandidate({ title: name, nzbUrl: "https://x.test/1", indexer: "x" }, { ...album, altTitle }, "flac_preferred");
      assert.equal(pre.accepted, true, `${name} / ${altTitle}`);
      assert.ok(!pre.maybe, `${name} is tied to "${altTitle}", not a maybe: ${pre.reasons.join(", ")}`);
    }
    const other = preScoreAlbumCandidate({ title: HIPS_RELEASES.other, nzbUrl: "https://x.test/1", indexer: "x" }, { ...album, altTitle }, "flac_preferred");
    assert.equal(other.maybe, true, "an unrelated Shakira single stays untied");
  }
});

test("song-tie: the song query ties names to the song asked for, even when the album's track list lacks that id", () => {
  const titles = ["Don't Bother", ...trackTitles("Oral Song", 14), "Hips Don't Lie (feat. Wyclef Jean)"];
  const album = albumOf("al-73323", "Shakira", "Oral Fixation, Vol. 2 (Expanded Edition)", 2005, titles);
  // The player's track is not under the id the album lists (a relinked copy of the song).
  const item = { ...trackItemFor(album, 15), id: "tr-562487" };
  const editions = Array.from({ length: 12 }, (_, i) => ({
    title: `Shakira - Oral Fixation Vol. 2 (2005) [FLAC] ${i}`, indexer: "NZBgeek", nzbUrl: `https://nzb.test/oral${i}`, size: (500 - i) * 1_000_000,
  }));
  const cds: SourceCandidate = { title: HIPS_RELEASES.cds, indexer: "DrunkenSlug", nzbUrl: "https://nzb.test/cds", size: 25_000_000 };
  const maybes = Array.from({ length: 6 }, (_, i) => ({
    title: `Shakira-Other.Single.${i}-CDS-FLAC-2006-GRP`, indexer: "DrunkenSlug", nzbUrl: `https://nzb.test/other${i}`, size: (300 + i) * 1_000_000,
  }));
  const listed: string[] = [];
  const h = harness(album, (q) => {
    if (q.kind === "indexer_search") return { candidates: /hips/i.test(q.query || "") ? [...maybes, cds] : editions };
    if (q.kind === "release_files") {
      listed.push(q.candidate!.nzbUrl || "");
      if (q.candidate!.nzbUrl === "https://nzb.test/cds") return { candidates: [{ ...q.candidate!, files: filesOf(["Shakira - Hips Dont Lie (feat. Wyclef Jean).flac"], 25_000_000) }] };
      return { candidates: [{ ...q.candidate!, files: filesOf(titles.slice(0, 12).map((t, i) => `${pad2(i + 1)} - ${t}.flac`)) }] };
    }
    if (q.kind === "usenet_check") return usenetOk(q.candidate!);
    return { candidates: [] };
  });
  h.play(item);
  // The album's own shortlist is probed first (a separate phase); among the song query's releases the
  // single comes before every size-sorted maybe (before the fix it was dropped, or listed after them).
  const at = listed.indexOf("https://nzb.test/cds");
  assert.ok(at >= 0, `the single is probed: ${listed.join(" ")}\n${h.logs.join("\n")}`);
  assert.ok(listed.slice(0, at).every((u) => /oral/.test(u)), `no maybe is probed before the single: ${listed.join(" ")}`);
});

// Live failure 2026-12-01 20:09 AEDT: the played track is not in the album's track list (idx 0, added separately),
// so no album copy can ever serve it. The song's own query must be probed first, not after the album's shortlist.
function songFirstFixture(listedId: boolean) {
  const titles = ["Don't Bother", ...trackTitles("Oral Song", 14), "Hips Don't Lie (feat. Wyclef Jean)"];
  const album = albumOf("al-73323", "Shakira", "Oral Fixation, Vol. 2 (Expanded Edition)", 2005, titles, {}, 218);
  const item = listedId ? trackItemFor(album, 3) : { ...trackItemFor(album, 15), id: "tr-562487" };
  const editions = Array.from({ length: 13 }, (_, i) => ({
    title: `Shakira - Oral Fixation Vol. 2 (2005) FLAC ${i}`, indexer: "NZBgeek", nzbUrl: `https://nzb.test/oral${i}`, size: (500 - i) * 1_000_000,
  }));
  const cds: SourceCandidate = { title: HIPS_RELEASES.cds, indexer: "DrunkenSlug", nzbUrl: "https://nzb.test/cds", size: 30_000_000 };
  const listed: string[] = [];
  const h = harness(album, (q) => {
    if (q.kind === "indexer_search") return { candidates: /hips/i.test(q.query || "") ? [cds, ...editions.slice(0, 2)] : editions };
    if (q.kind === "release_files") {
      listed.push(q.candidate!.nzbUrl || "");
      if (q.candidate!.nzbUrl === "https://nzb.test/cds") return { candidates: [{ ...q.candidate!, files: filesOf(["01-shakira_feat._wyclef_jean-hips_dont_lie.flac"], 30_000_000) }] };
      return { candidates: [{ ...q.candidate!, files: filesOf(titles.slice(0, 12).map((t, i) => `${pad2(i + 1)} - ${t}.flac`)) }] };
    }
    if (q.kind === "usenet_check") return usenetOk(q.candidate!);
    return { candidates: [] };
  });
  return { h, item, listed };
}

test("song-first: a track missing from the album's list is served from the song query's single within two probes", () => {
  const { h, item, listed } = songFirstFixture(false);
  const r = h.play(item);
  const at = listed.indexOf("https://nzb.test/cds");
  assert.ok(at >= 0 && at <= 1, `the single is probed within the first two listings: ${listed.join(" ")}\n${h.logs.join("\n")}`);
  assert.ok(r.sources.length > 0, `the single is served\n${h.logs.join("\n")}`);
  assert.match(String(r.sources[0].release?.candidate?.title || r.sources[0].label || ""), /Hips|hips/);
});

test("song-first: a track the album lists still resolves via the album, no song query listed first", () => {
  const { h, item, listed } = songFirstFixture(true);
  const r = h.play(item);
  assert.ok(r.sources.length > 0, `served\n${h.logs.join("\n")}`);
  assert.ok(/oral/.test(listed[0]), `album copy probed first: ${listed.join(" ")}`);
  assert.ok(!listed.includes("https://nzb.test/cds"), `the single is not probed: ${listed.join(" ")}`);
});

// Round 2 of song-first: the alias must not pick a different version, the album search must not wait on the song phase,
// and the single's name boost needs the whole title.
function aliasFixture(titles: string[], files: string[], wantedTitle: string) {
  const album = albumOf("al-73323", "Shakira", "Oral Fixation, Vol. 2 (Expanded Edition)", 2005, titles, {}, 218);
  const item = { ...trackItemFor(album, 0), id: "tr-562487", title: wantedTitle };
  const cand: SourceCandidate = { title: "Shakira - Oral Fixation Vol. 2 (2005) FLAC", indexer: "NZBgeek", nzbUrl: "https://nzb.test/oral", size: 400_000_000 };
  const h = harness(album, (q) => {
    if (q.kind === "indexer_search") return { candidates: [cand] };
    if (q.kind === "release_files") return { candidates: [{ ...q.candidate!, files: filesOf(files) }] };
    if (q.kind === "usenet_check") return usenetOk(q.candidate!);
    return { candidates: [] };
  });
  return { h, item };
}

test("song-first alias: an album with a live and a studio version serves the studio file for the studio title", () => {
  const titles = ["Don't Bother", "Hips Don't Lie (Live)", "Hips Don't Lie", ...trackTitles("Oral Song", 13)];
  const files = titles.map((t, i) => `${pad2(i + 1)} - ${t}.flac`);
  const { h, item } = aliasFixture(titles, files, "Hips Don't Lie");
  const r = h.play(item);
  assert.ok(r.sources.length > 0, h.logs.join("\n"));
  const idx = r.sources[0].release?.fileIndex;
  assert.equal(idx, 2, `the studio file, not the live one (index ${idx})`);
});

test("song-first alias: two same-titled tracks leave the unlisted id unaliased", () => {
  const titles = ["Don't Bother", "Hips Don't Lie", "Hips Don't Lie", ...trackTitles("Oral Song", 13)];
  const files = titles.map((t, i) => `${pad2(i + 1)} - ${t}.flac`);
  const { h, item } = aliasFixture(titles, files, "Hips Don't Lie");
  const r = h.play(item);
  assert.equal(r.sources.length, 0, "no source for an ambiguous title");
});

test("song-first alias: only a live version on the album is not aliased to a studio title", () => {
  const titles = ["Don't Bother", "Hips Don't Lie (Live)", ...trackTitles("Oral Song", 14)];
  const files = titles.map((t, i) => `${pad2(i + 1)} - ${t}.flac`);
  const { h, item } = aliasFixture(titles, files, "Hips Don't Lie");
  assert.equal(h.play(item).sources.length, 0);
});

test("song-first: a pending song query does not hold the album search back past ALBUM_VERDICT_WAIT_MS", () => {
  const titles = ["Don't Bother", ...trackTitles("Oral Song", 14), "Hips Don't Lie"];
  const album = albumOf("al-73323", "Shakira", "Oral Fixation, Vol. 2 (Expanded Edition)", 2005, titles, {}, 218);
  const item = { ...trackItemFor(album, 15), id: "tr-562487" };
  let clock = 1_760_000_000_000;
  let albumSearches = 0;
  const { env } = makeFakeHost({
    onResolve: (q) => {
      if (q.kind === "indexer_search") {
        if (/hips/i.test(q.query || "")) return { candidates: [], pending: [{ indexerId: "slow", indexer: "Slow" }], indexers: [{ indexerId: "slow", status: "pending" }] };
        albumSearches++;
        return { candidates: [] };
      }
      return { candidates: [] };
    },
  });
  env.now = () => clock;
  const cache = new KVCache(env);
  cache.set(`album_v2:${album.id}`, album, 600_000);
  const settings = {
    qualityPreference: "flac_preferred" as const, newznabCategories: "3000,3010,3040", videoQualityPreference: "uhd_preferred" as const,
    concertNewznabCategories: "2000,2040,2045,3020,5000", curatedSize: "standard" as const, enrichMusicBrainz: false,
  };
  const resolver = new AlbumResolver(env, cache, new MusicCatalog(env, cache, new DeezerClient(env, cache), new MusicBrainzClient(env, cache), settings), settings);
  let ranAt = -1;
  for (let i = 0; i < 30 && albumSearches === 0; i++) {
    resolver.resolve({ item });
    if (albumSearches > 0) ranAt = clock - 1_760_000_000_000;
    clock += 700;
  }
  assert.ok(albumSearches > 0, "the album search ran");
  assert.ok(ranAt <= 12_000, `the album search ran within 12 s of the first call (${ranAt} ms)`);
});

test("song-first boost: the song title as a whole phrase, not 'Love Story Again' for 'Love Story'", () => {
  const titles = ["Fearless", ...trackTitles("Fearless Song", 13), "Love Story"];
  const album = albumOf("al-9001", "Taylor Swift", "Fearless (Taylor's Version)", 2021, titles, {}, 235);
  const item = { ...trackItemFor(album, 14), id: "tr-424242" };
  const again: SourceCandidate = { title: "Taylor.Swift-Love.Story.Again-CDS-FLAC-2009-GRP", indexer: "A", nzbUrl: "https://nzb.test/again", size: 40_000_000 };
  const single: SourceCandidate = { title: "Taylor.Swift-Love.Story-CDS-FLAC-2008-GRP", indexer: "A", nzbUrl: "https://nzb.test/single", size: 30_000_000 };
  const listed: string[] = [];
  const h = harness(album, (q) => {
    if (q.kind === "indexer_search") return { candidates: /love story/i.test(q.query || "") ? [again, single] : [] };
    if (q.kind === "release_files") { listed.push(q.candidate!.nzbUrl || ""); return { candidates: [{ ...q.candidate!, files: filesOf(["01 - Love Story.flac"]) }] }; }
    if (q.kind === "usenet_check") return usenetOk(q.candidate!);
    return { candidates: [] };
  });
  h.play(item);
  assert.equal(listed[0], "https://nzb.test/single", `the exact title first: ${listed.join(" ")}\n${h.logs.join("\n")}`);
});

// ---- PL2: the holds on an accepted copy (holdSongCopy, holdWeakCopy, checkInSameCall) ----

/** coldStartHost whose Usenet candidates list by name: ".../weak" holds 3 of the album's tracks, ".../full" all of them, others nothing. */
function holdHost(settings: Record<string, unknown>, opts: { songOnly?: boolean; checkMs?: number; listMs?: number; second?: "full" | "junk" } = {}) {
  const weak: SourceCandidate = { title: "ADELA - PRIMA (2024) [FLAC] weak", indexer: "NZBgeek", nzbUrl: "https://nzb.test/weak", size: 100_000_000 };
  const other: SourceCandidate = { title: "ADELA - PRIMA (2024) [FLAC] other", indexer: "NZBgeek", nzbUrl: opts.second === "junk" ? "https://nzb.test/junk" : "https://nzb.test/full", size: 90_000_000 };
  const h = coldStartHost({
    settings,
    usenetServes: true,
    listMs: opts.listMs ?? 400,
    checkMs: opts.checkMs ?? 500,
    answer: (query) => {
      if (query === albumQueryOf) return opts.songOnly ? { candidates: [], incomplete: true } : { candidates: [weak, other] };
      if (query === songQueryOf) return opts.songOnly ? { candidates: [weak] } : { candidates: [] };
      return { candidates: [] };
    },
  });
  const prev = h.env.sources.resolve;
  h.env.sources.resolve = (q: SourceQuery) => {
    if (q.kind === "release_files" && q.candidate?.nzbUrl === weak.nzbUrl) {
      return { candidates: [{ ...(q.candidate as SourceCandidate), files: filesOf(h.album.tracks.slice(0, 3).map((t, i) => `ADELA - PRIMA/${pad2(i + 1)} - ${t.title}.flac`)) }] } as never;
    }
    if (q.kind === "release_files" && q.candidate?.nzbUrl === "https://nzb.test/junk") return { candidates: [{ ...(q.candidate as SourceCandidate), files: filesOf(["readme.nfo"], 1000) }] } as never;
    return prev(q);
  };
  return { h, weak, other };
}

coldTest("holds PL2 song: strict waits for the album's verdict (6 s) on a verified single-song copy, fast serves it earlier", () => {
  const strict = holdHost({}, { songOnly: true });
  const fast = holdHost({ holdSongCopy: "fast" }, { songOnly: true });
  const a = strict.h.play();
  const b = fast.h.play();
  assert.ok(a.servedAtMs >= 6000, `strict served at ${a.servedAtMs}: ${strict.h.logs.join("\n")}`);
  assert.ok(b.servedAtMs >= 0 && b.servedAtMs < a.servedAtMs, `fast ${b.servedAtMs} against strict ${a.servedAtMs}: ${fast.h.logs.join("\n")}`);
  assert.ok(fast.h.logs.some((l) => / hold=fss acc=\d+ chk=\d+ wait=[a-z]+ lprobe=[sa] chkBeside=\d+$/.test(l)), fast.h.logs.join("\n"));
});

coldTest("holds PL2 weak: strict probes on past a lone weak copy, fast serves it at once", () => {
  const strict = holdHost({}, { second: "junk", listMs: 3000, checkMs: 200 });
  const fast = holdHost({ holdWeakCopy: "fast" }, { second: "junk", listMs: 3000, checkMs: 200 });
  const a = strict.h.play();
  const b = fast.h.play();
  assert.ok(a.servedAtMs >= 0 && b.servedAtMs >= 0, `${a.servedAtMs} ${b.servedAtMs}\n${strict.h.logs.join("\n")}`);
  assert.ok(b.servedAtMs < a.servedAtMs, `fast ${b.servedAtMs} against strict ${a.servedAtMs}`);
  assert.ok(b.calls.length < a.calls.length, `calls fast ${b.calls.length} strict ${a.calls.length}`);
  assert.ok(fast.h.logs.some((l) => / hold=sfs acc=\d+ chk=\d+ wait=[a-z]+ lprobe=[sa] chkBeside=\d+$/.test(l)), fast.h.logs.join("\n"));
});

coldTest("holds PL2 check: strict puts the usenet_check off to a later call, fast runs it in the listing's call", () => {
  const strict = holdHost({}, { second: "full", listMs: 400, checkMs: 500 });
  const fast = holdHost({ checkInSameCall: "fast" }, { second: "full", listMs: 400, checkMs: 500 });
  const a = strict.h.play();
  const b = fast.h.play();
  const sameCall = (r: typeof a) => r.calls.some((c) => c.seq.includes("release_files") && c.seq.includes("usenet_check"));
  assert.ok(!sameCall(a), JSON.stringify(a.calls.map((c) => c.seq)));
  assert.ok(sameCall(b), JSON.stringify(b.calls.map((c) => c.seq)));
  assert.ok(b.servedAtMs >= 0 && b.servedAtMs <= a.servedAtMs, `fast ${b.servedAtMs} strict ${a.servedAtMs}`);
  for (const c of b.calls) assert.ok(c.tookMs <= 4300, `a call took ${c.tookMs} ms`);
});

coldTest("holds PL2 refusal: in fast mode a lone weak copy is served, and when the host refuses it the next call offers another candidate", () => {
  const { h, weak, other } = holdHost({ holdWeakCopy: "fast" }, { second: "full", listMs: 400, checkMs: 200 });
  const r = h.play();
  assert.ok(r.servedAtMs >= 0, h.logs.join("\n"));
  const first = r.last.res.sources;
  assert.equal(first[0].release?.candidate?.nzbUrl, weak.nzbUrl, first.map((s) => s.id).join(","));
  const refused = first.map((s) => s.id);
  let again = h.resolver.resolve({ item: h.item, client: { exclude: refused } });
  for (let i = 0; i < 8 && again.pending; i++) { h.advance(500); again = h.resolver.resolve({ item: h.item, client: { exclude: refused } }); }
  assert.ok(again.sources.length > 0, `nothing offered after the refusal\n${h.logs.join("\n")}`);
  assert.ok(again.sources.some((s) => s.release?.candidate?.nzbUrl === other.nzbUrl), again.sources.map((s) => s.id).join(","));
  assert.ok(!again.sources.some((s) => refused.includes(s.id)));
});

coldTest("holds PL2 defaults: the summary line says hold=sss and an accepted age", () => {
  const { h } = holdHost({}, { second: "full" });
  const r = h.play();
  assert.ok(r.servedAtMs >= 0);
  assert.ok(h.logs.some((l) => /served after \d+ms .* hold=sss acc=[1-9]\d* chk=\d+ wait=[a-z]+ lprobe=[sa] chkBeside=\d+$/.test(l)), h.logs.join("\n"));
});

coldTest("PL3a: a checked weak partial copy is served by the press after the stage expired, without listing and matching again", () => {
  // Real play (ab 35): a 16 of 42 track copy was listed, matched and checked in the first press, which gave up
  // pending; the press two minutes later started over and ended pending again.
  const more: SourceCandidate[] = Array.from({ length: 12 }, (_, i) => i + 2).map((n) => ({ title: `ADELA - PRIMA (2024) [FLAC] r${n}`, indexer: "NZBgeek", nzbUrl: `https://nzb.test/prima${n}`, size: 290_000_000 }));
  const h = coldStartHost({
    listMs: 1500,
    usenetTracks: 4,
    answer: (query) => (query === albumQueryOf || query === songQueryOf ? { candidates: [h.usenet, ...more] } : { candidates: [] }),
  });
  // The runner's press: calls as the host would, given up after 12 s (the real press gave up 13 s in).
  const press = (limitMs: number) => {
    const start = h.now();
    const calls: Array<{ pending?: boolean; sources: number; seq: string[] }> = [];
    let res = h.resolver.resolve({ item: h.item });
    calls.push({ pending: res.pending, sources: res.sources.length, seq: [] });
    while (res.pending && h.now() - start < limitMs) {
      h.advance(Math.min(2000, Math.max(250, res.retryInMs ?? 250)));
      res = h.resolver.resolve({ item: h.item });
      calls.push({ pending: res.pending, sources: res.sources.length, seq: [] });
    }
    return { res, calls };
  };
  const first = press(12_000);
  assert.equal(first.res.sources.length, 0, "precondition: the first press gave up pending");
  assert.ok(h.logs.some((l) => /usenet_check ok/.test(l)), "precondition: the copy was accepted and checked");
  assert.ok(!h.logs.some((l) => /resolve-album: done/.test(l)), "precondition: the album stage did not finish");
  // The next press comes just after the stage's 2 minutes.
  h.advance(122_000);
  const logsBefore = h.logs.length;
  const second = press(12_000);
  const probes = h.logs.slice(logsBefore).filter((l) => /probe al-7001 "ADELA - PRIMA \(2024\) \[FLAC\]"/.test(l));
  assert.equal(second.calls[0].sources, 1, "the accepted copy is served in the press's first call");
  assert.equal(probes.length, 0, "the accepted copy is not listed and matched again");
});

// ---- PL2b: the hold settings act on the real probe order (reconcile.md plays 2, 4, 8, 10, 36) ----

/**
 * A real-order host: 12 s call deadline, a song-query copy (".../song", 1 track) listed in songMs, album candidates
 * ".../albN" listed in albMs each (junk: no audio), a usenet_check of checkMs. The album's own query is
 * unfinished until `albumAfterMs`, so its candidates arrive in a later call, as in the logs.
 */
function realOrderHost(settings: Record<string, unknown>, opts: { songMs?: number; albMs?: number; checkMs?: number; albumAfterMs?: number; weakTracks?: number; albums?: number; firstWeak?: boolean; searchMs?: number; songAfterMs?: number } = {}) {
  const song: SourceCandidate = { title: "ADELA - PRIMA (2024) [FLAC] song", indexer: "NZBgeek", nzbUrl: "https://nzb.test/song", size: 100_000_000 };
  const albs: SourceCandidate[] = Array.from({ length: opts.albums ?? 3 }, (_, i) => ({ title: `ADELA - PRIMA (2024) [FLAC] alb${i + 1}`, indexer: "NZBgeek", nzbUrl: `https://nzb.test/alb${i + 1}`, size: 200_000_000 - i }));
  const h = coldStartHost({
    settings,
    deadline: "12s",
    usenetServes: true,
    checkMs: opts.checkMs ?? 300,
    searchMs: (q) => (q === albumQueryOf ? opts.searchMs ?? 0 : 0),
    answer: (query, age) => {
      if (query === albumQueryOf) return age < (opts.albumAfterMs ?? 2500) ? { candidates: [], incomplete: true } : { candidates: albs };
      if (query === songQueryOf) return opts.firstWeak ? { candidates: [] } : age < (opts.songAfterMs ?? 0) ? { candidates: [], incomplete: true } : { candidates: [song] };
      return { candidates: [] };
    },
  });
  const listed: string[] = [];
  const prev = h.env.sources.resolve;
  h.env.sources.resolve = (q: SourceQuery) => {
    if (q.kind === "release_files") {
      const c = q.candidate as SourceCandidate;
      listed.push(c.nzbUrl || "");
      if (c.nzbUrl === song.nzbUrl) {
        h.advance(opts.songMs ?? 4800);
        return { candidates: [{ ...c, files: filesOf(h.album.tracks.slice(0, opts.weakTracks ?? 1).map((t, i) => `ADELA - PRIMA/${pad2(i + 1)} - ${t.title}.flac`)) }] } as never;
      }
      h.advance(opts.albMs ?? 5000);
      if (opts.firstWeak && c.nzbUrl === "https://nzb.test/alb1") return { candidates: [{ ...c, files: filesOf(h.album.tracks.slice(0, opts.weakTracks ?? 1).map((t, i) => `ADELA - PRIMA/${pad2(i + 1)} - ${t.title}.flac`)) }] } as never;
      return { candidates: [{ ...c, files: filesOf(["readme.nfo"], 1000) }] } as never;
    }
    return prev(q);
  };
  return { h, song, albs, listed };
}

/** The time of the first usenet_check, of the first listing of an album candidate, and the serve, in ms from the first call. */
function realOrderTimes(h: ReturnType<typeof realOrderHost>["h"], r: ReturnType<ReturnType<typeof realOrderHost>["h"]["play"]>) {
  const checkCall = r.calls.findIndex((c) => c.seq.includes("usenet_check"));
  const albCall = r.calls.findIndex((c) => c.seq.includes("release_files") && !(c.seq.indexOf("release_files") === c.seq.lastIndexOf("release_files") && checkCall === 0));
  return { checkCall, albCall, served: r.servedAtMs };
}

for (const [songMs, searchMs] of [[4838, 700], [6500, 0]]) coldTest(`holds PL2b plays 2/4/8/10 (song listing ${songMs} ms, album search +${searchMs} ms): a song copy accepted late in a call is checked first, before the album's listings`, () => {
  const run = (settings: Record<string, unknown>) => {
    const x = realOrderHost(settings, { albumAfterMs: 5000, songMs, searchMs });
    const r = x.h.play();
    const checkAt = x.h.logs.findIndex((l) => /usenet_check ok/.test(l));
    const albListedBeforeCheck = x.listed.slice(0, x.listed.indexOf("https://nzb.test/song") + 1).length;
    const firstAlbListing = x.h.logs.findIndex((l) => /probe al-7001 "ADELA - PRIMA \(2024\) \[FLAC\] alb/.test(l));
    return { r, x, checkAt, firstAlbListing, albListedBeforeCheck };
  };
  const strict = run({});
  const fast = run({ checkInSameCall: "fast" });
  // The scenario holds: the song copy was accepted, its check put off by the call's budget.
  assert.ok(!strict.r.calls[0].seq.includes("usenet_check") && strict.x.h.logs.some((l) => /partial al-7001 .*song/.test(l)), JSON.stringify(strict.r.calls.map((c) => c.seq)));
  assert.ok(fast.r.servedAtMs >= 0 && strict.r.servedAtMs >= 0, `${fast.r.servedAtMs} ${strict.r.servedAtMs}\n${fast.x.h.logs.join("\n")}`);
  // Strict (today): an album candidate is listed before the deferred check ever runs.
  assert.ok(strict.firstAlbListing >= 0 && (strict.checkAt < 0 || strict.firstAlbListing < strict.checkAt), `strict: listing at log ${strict.firstAlbListing}, check at ${strict.checkAt}\n${strict.x.h.logs.join("\n")}`);
  // Fast: the check runs first thing, ahead of every album listing, and the play is served sooner.
  assert.ok(fast.checkAt >= 0 && (fast.firstAlbListing < 0 || fast.checkAt < fast.firstAlbListing), `fast: listing at log ${fast.firstAlbListing}, check at ${fast.checkAt}\n${fast.x.h.logs.join("\n")}`);
  assert.ok(fast.r.servedAtMs + 4000 <= strict.r.servedAtMs, `fast ${fast.r.servedAtMs} strict ${strict.r.servedAtMs}`);
  const line = fast.x.h.logs.find((l) => /served after/.test(l)) || "";
  assert.match(line, / acc=\d+ chk=\d+ wait=(none|check|second|song|other)$| acc=\d+ chk=\d+ wait=\S+ lprobe=[sa] chkBeside=\d+$/, line);
});

coldTest("holds PL2b play 36: a verified weak copy is served before the next listing starts when holdWeakCopy=fast", () => {
  const run = (settings: Record<string, unknown>) => {
    const x = realOrderHost(settings, { albMs: 4600, weakTracks: 1, albumAfterMs: 0, checkMs: 200, firstWeak: true });
    const r = x.h.play();
    return { r, x };
  };
  // The weak copy comes from the album's own candidates here: a lone member listed first, then more candidates.
  const strict = run({});
  const fast = run({ holdWeakCopy: "fast" });
  assert.ok(strict.r.servedAtMs >= 0 && fast.r.servedAtMs >= 0, `${strict.r.servedAtMs} ${fast.r.servedAtMs}\n${fast.x.h.logs.join("\n")}`);
  const listingsAfterCheck = (x: typeof strict) => {
    const at = x.x.h.logs.findIndex((l) => /usenet_check ok/.test(l));
    return x.x.h.logs.slice(at + 1).filter((l) => /resolve-album: probe al-7001/.test(l)).length;
  };
  assert.ok(listingsAfterCheck(strict) > 0, `strict: a listing follows the verified weak copy\n${strict.x.h.logs.join("\n")}`);
  assert.equal(listingsAfterCheck(fast), 0, `fast: no listing after the verified weak copy\n${fast.x.h.logs.join("\n")}`);
  assert.ok(fast.r.servedAtMs < strict.r.servedAtMs, `fast ${fast.r.servedAtMs} strict ${strict.r.servedAtMs}`);
});


coldTest("holds PL2b plays 2/4/8/10: the accepting call is stopped by the operation count, not the clock; fast checks in that call", () => {
  // Album search (blocking), the song query's read (blocking) and the song copy's listing are the call's three operations
  // (budget 9000/2: 3 in all). The listing is short, so the time test would allow the check; only the count stops it.
  const run = (settings: Record<string, unknown>) => {
    // Pinned to the earlier 900 ms first search: the album never answers here and the test counts operations.
    const x = realOrderHost({ firstSearchWaitMs: 900, ...settings }, { songMs: 500, albumAfterMs: 60_000, songAfterMs: 100 });
    return { x, r: x.h.play() };
  };
  const strict = run({});
  const fast = run({ checkInSameCall: "fast" });
  const first = (a: typeof strict) => a.r.calls[0].seq;
  assert.ok(!first(strict).includes("usenet_check") && strict.x.h.logs.some((l) => /partial al-7001 .*song/.test(l)), JSON.stringify(strict.r.calls.map((c) => c.seq)));
  assert.ok(first(fast).includes("usenet_check"), `${JSON.stringify(fast.r.calls.map((c) => [c.at, c.tookMs, c.seq]))}\n${fast.x.h.logs.join("\n")}`);
  assert.ok(fast.r.calls[0].tookMs <= 6000, `the call took ${fast.r.calls[0].tookMs} ms`);
});

/** A cold-start host whose Usenet listing answers "still running" (started, no files) for the first `pendingAsks` attached asks. */
function listingCapHost(opts: { deadline?: string; pendingAsks: number; withPlugin?: boolean; settings?: Record<string, unknown>; copies?: number }) {
  const asked = { usenet: 0 };
  // The peer copy's name matches the album (the host's own slsk fixture is dropped at name ranking here).
  const peer: SourceCandidate = { title: "ADELA - PRIMA (2024) [FLAC]", indexer: "SlskSource", size: 30_000_000, pluginRelease: { plugin: "community.slsksource", id: "nk" } };
  const h: ReturnType<typeof coldStartHost> = coldStartHost({
    isrc: false,
    listMs: 700,
    usenetServes: true,
    deadline: opts.deadline,
    settings: opts.settings,
    answer: (query) => (query === albumQueryOf ? { candidates: [...(opts.copies ? [1, 2, 3].slice(0, opts.copies).map((n) => ({ ...h.usenet, title: `ADELA - PRIMA (2024) copy ${n} [FLAC]`, nzbUrl: `https://nzb.test/prima-${n}`, size: 300_000_000 + n })) : [h.usenet]), ...(opts.withPlugin ? [peer] : [])] } : { candidates: [] }),
  });
  const inner = h.env.sources.resolve;
  const listings: Array<{ kind: string; ref: string; timeoutMs?: number; detach?: boolean }> = [];
  h.env.sources.resolve = (q: SourceQuery) => {
    if (q.kind === "release_files") {
      const c = q.candidate as SourceCandidate;
      listings.push({ kind: c.pluginRelease ? "plugin" : "usenet", ref: c.pluginRelease?.id || c.nzbUrl || "", timeoutMs: q.timeoutMs, detach: q.detach });
      if (!c.pluginRelease && !q.detach && ++asked.usenet <= opts.pendingAsks) return { candidates: [], started: true } as never;
      // The peer holds the whole album, so it is enough on its own.
      if (c.pluginRelease) return { candidates: [{ ...c, files: filesOf(h.album.tracks.map((t, i) => `ADELA - PRIMA/${pad2(i + 1)} - ${t.title}.flac`)) }] } as never;
    }
    return inner(q);
  };
  return { h, listings, asked, peer };
}

coldTest("listing cap 1: timeoutMs is sent on a deadline-mode play call (at most the hard budget), never without a deadline; a host that ignores it serves as before", () => {
  const withDl = listingCapHost({ deadline: "12s", pendingAsks: 0 });
  const r = withDl.h.play();
  assert.ok(r.servedAtMs >= 0, withDl.h.logs.join("\n"));
  assert.ok(withDl.listings.length > 0);
  for (const l of withDl.listings) assert.ok((l.timeoutMs ?? 0) >= 500 && (l.timeoutMs ?? 0) <= 9000, JSON.stringify(withDl.listings));
  const noDl = listingCapHost({ pendingAsks: 0 });
  const r2 = noDl.h.play();
  assert.ok(r2.servedAtMs >= 0, noDl.h.logs.join("\n"));
  assert.ok(noDl.listings.length > 0);
  for (const l of noDl.listings) assert.equal(l.timeoutMs, undefined);
});

coldTest("listing cap 2: a listing the host still runs answers pending, the stage is kept, the next call gets the files and verifies", () => {
  const x = listingCapHost({ deadline: "12s", pendingAsks: 1 });
  const r = x.h.play();
  assert.equal(r.calls[0].res.pending, true, JSON.stringify(r.calls[0].res));
  assert.ok(r.servedAtMs >= 0, x.h.logs.join("\n"));
  assert.equal(x.listings.filter((l) => l.kind === "usenet").length, 2, "asked once (still running), then joined");
  assert.ok(x.h.logs.some((l) => /listing still running on host "ADELA - PRIMA \(2024\) \[FLAC\]" polls=1/.test(l)), x.h.logs.join("\n"));
  assert.equal(x.h.sends.filter((s) => normalizeText(s.query) === albumQueryOf).length, 1, "the stage was kept: one album search");
});

coldTest("listing cap 3: a listing still running after 30 s is a failed listing (skipped, not asked again); asks are 2 s apart (was: six polls)", () => {
  const x = listingCapHost({ deadline: "12s", pendingAsks: 1000 });
  const r = x.h.play();
  assert.equal(r.servedAtMs, -1);
  // The host's play loop gave up; later presses go on with the kept stage until the listing is given up by time.
  for (let i = 0; i < 40 && !x.h.logs.some((l) => /listing still running on host .* given up/.test(l)); i++) {
    x.h.advance(1000);
    x.h.resolver.resolve({ item: x.h.item });
  }
  assert.ok(x.h.logs.some((l) => /listing still running on host .* polls=\d+ waited=\d+ms/.test(l)), x.h.logs.join("\n"));
  const given = x.h.logs.find((l) => /listing still running on host .* after \d+ polls waited=(\d+)ms; given up/.test(l));
  assert.ok(given, x.h.logs.join("\n"));
  assert.ok(Number(/waited=(\d+)ms/.exec(given!)![1]) >= 30_000, given);
  assert.ok(Number(/after (\d+) polls/.exec(given!)![1]) <= 20, `the time cap, not the count net: ${given}`);
});

coldTest("listing cap 4: a pending Usenet listing and a ready plugin copy: the next call serves the plugin copy without re-waiting on the listing", () => {
  const x = listingCapHost({ deadline: "12s", pendingAsks: 1, withPlugin: true });
  const r = x.h.play();
  assert.ok(r.servedAtMs >= 0, `${JSON.stringify(r.calls.map((c) => [c.at, c.res.pending]))}\n${x.h.logs.join("\n")}`);
  const order = x.listings.map((l) => l.kind);
  assert.deepEqual(order.slice(0, 2), ["usenet", "plugin"], `listings ${order.join(",")}\n${x.h.logs.join("\n")}`);
  assert.equal(order.length, 2, `the pending listing was not waited on again: ${order.join(",")}`);
  assert.equal(r.calls[0].res.pending, true);
  assert.equal(r.last.res.sources[0]?.release?.candidate?.pluginRelease?.id, x.peer.pluginRelease!.id);
  assert.ok(x.h.logs.some((l) => /resolve-album: stalled al-7001 nothing verified/.test(l)), x.h.logs.join("\n"));
});

coldTest("listing cap 5: a detached start never carries timeoutMs; a plugin copy's listing neither", () => {
  const x = listingCapHost({ deadline: "12s", pendingAsks: 0, copies: 3, withPlugin: true, settings: { resolverParallelListings: 2 } });
  x.h.play();
  const detached = x.listings.filter((l) => l.detach);
  assert.ok(detached.length >= 1, JSON.stringify(x.listings));
  for (const l of detached) assert.equal(l.timeoutMs, undefined);
  for (const l of x.listings.filter((l) => l.kind === "plugin")) assert.equal(l.timeoutMs, undefined);
  assert.ok(x.listings.some((l) => !l.detach && l.kind === "usenet" && (l.timeoutMs ?? 0) >= 500), JSON.stringify(x.listings));
});

coldTest("short deadline 1: a real 6 s deadline is deadline mode (timeoutMs sent, under 6000), one long op per call; 12 s keeps its numbers", () => {
  assert.deepEqual(shortDeadlineBudgetFor(6000), { hardMs: 4500, total: 2, long: 1, cutoffMs: 3000 });
  assert.deepEqual(shortDeadlineBudgetFor(1200), { hardMs: 900, total: 1, long: 0, cutoffMs: -600 });
  assert.deepEqual(shortDeadlineBudgetFor(100), { hardMs: 0, total: 1, long: 0, cutoffMs: -1500 });
  assert.deepEqual(callBudgetFor(12_000, 2), { hardMs: 9000, total: 3, long: 2, cutoffMs: 5000 });
  const x = listingCapHost({ deadline: "6s", pendingAsks: 0 });
  const r = x.h.play();
  assert.ok(r.servedAtMs >= 0, x.h.logs.join("\n"));
  assert.ok(x.listings.length > 0);
  for (const l of x.listings.filter((l) => l.kind === "usenet" && !l.detach)) assert.ok((l.timeoutMs ?? 0) >= 500 && (l.timeoutMs ?? 0) < 6000, JSON.stringify(x.listings));
  for (const c of r.calls) assert.ok(c.longOps <= 1, `a call at ${c.at} started ${c.longOps} long ops`);
});

coldTest("short deadline 2: a real 1.2 s deadline starts no listing and answers pending quickly", () => {
  const x = listingCapHost({ deadline: "1200ms", pendingAsks: 0 });
  const r = x.h.play();
  assert.equal(x.listings.filter((l) => !l.detach).length, 0, JSON.stringify(x.listings));
  assert.equal(r.calls[0].res.pending, true, JSON.stringify(r.calls[0].res));
  assert.ok(r.calls[0].tookMs < 1200, `took ${r.calls[0].tookMs}`);
});

/** Sets the deadline the host tells the next calls of a cold-start host. */
function setHostDeadline(h: ReturnType<typeof coldStartHost>, deadline: string) {
  h.env.runtime = { limits: () => ({ deadline }) } as never;
}

coldTest("short deadline 4: short slices that cannot fit a usenet_check defer it without counting; a 12 s slice then runs the check", () => {
  const x = checkCapHost({ deadline: "3s", pendingAsks: 0 });
  for (let i = 0; i < 3; i++) {
    const res = x.h.resolver.resolve({ item: x.h.item });
    assert.equal(res.pending, true, `slice ${i}: ${JSON.stringify(res)}\n${x.h.logs.join("\n")}`);
    assert.equal(x.checks.length, 0, `slice ${i} started a check`);
    x.h.advance(250);
  }
  assert.ok(!x.h.logs.some((l) => /verified unchecked/.test(l)), x.h.logs.join("\n"));
  setHostDeadline(x.h, "12s");
  const r = x.h.play();
  assert.ok(x.checks.length >= 1, `the check ran: ${x.h.logs.join("\n")}`);
  assert.ok(r.servedAtMs >= 0, x.h.logs.join("\n"));
  assert.ok(!x.h.logs.some((l) => /verified unchecked/.test(l)), x.h.logs.join("\n"));
});

coldTest("short deadline 5: a 3 s slice with uncached metadata answers pending and caches nothing; a 12 s slice fetches it and progresses", () => {
  const x = listingCapHost({ deadline: "3s", pendingAsks: 0 });
  x.h.cache.delete(`album_v2:${x.h.album.id}`);
  const keysBefore = [...x.h.kvMap.keys()].sort().join(",");
  const res = x.h.resolver.resolve({ item: x.h.item });
  assert.equal(res.pending, true, JSON.stringify(res));
  assert.equal(res.sources.length, 0);
  assert.equal(x.listings.length, 0);
  assert.ok(x.h.cache.get(`album_v2:${x.h.album.id}`) === null, "nothing cached for the album");
  assert.ok(![...x.h.kvMap.keys()].some((k) => /neg|empty|miss/i.test(k)), [...x.h.kvMap.keys()].join(","));
  void keysBefore;
  x.h.advance(500);
  setHostDeadline(x.h, "12s");
  x.h.cache.set(`album_v2:${x.h.album.id}`, x.h.album, 600_000); // the provider fetch of the fake host: the album is known again
  const r = x.h.play();
  assert.ok(r.servedAtMs >= 0, x.h.logs.join("\n"));
});

coldTest("short deadline 3: resolverBudget=legacy with a 6 s deadline is the legacy budget (no timeoutMs)", () => {
  const x = listingCapHost({ deadline: "6s", pendingAsks: 0, settings: { resolverBudget: "legacy" } });
  const r = x.h.play();
  assert.ok(r.servedAtMs >= 0, x.h.logs.join("\n"));
  for (const l of x.listings) assert.equal(l.timeoutMs, undefined);
});

/** A cold-start host whose usenet_check answers "still running" (started, no verdict) for the first `pendingAsks` asks. */
function checkCapHost(opts: { deadline?: string; pendingAsks: number; startedField?: boolean }) {
  const h: ReturnType<typeof coldStartHost> = coldStartHost({
    isrc: false,
    listMs: 700,
    usenetServes: true,
    deadline: opts.deadline,
    answer: (query) => (query === albumQueryOf ? { candidates: [h.usenet] } : { candidates: [] }),
  });
  const inner = h.env.sources.resolve;
  const checks: Array<{ timeoutMs?: number }> = [];
  const listings = { n: 0 };
  h.env.sources.resolve = (q: SourceQuery) => {
    if (q.kind === "release_files") listings.n++;
    if (q.kind === "usenet_check") {
      checks.push({ timeoutMs: q.timeoutMs });
      if (checks.length <= opts.pendingAsks) return (opts.startedField === false ? { candidates: [{ ...(q.candidate as SourceCandidate) }] } : { candidates: [], started: true }) as never;
    }
    return inner(q);
  };
  return { h, checks, listings };
}

coldTest("check cap 1: usenet_check carries timeoutMs only on a deadline-mode play call (at most the hard budget)", () => {
  const withDl = checkCapHost({ deadline: "12s", pendingAsks: 0 });
  const r = withDl.h.play();
  assert.ok(r.servedAtMs >= 0, withDl.h.logs.join("\n"));
  assert.ok(withDl.checks.length > 0);
  for (const c of withDl.checks) assert.ok((c.timeoutMs ?? 0) >= 500 && (c.timeoutMs ?? 0) <= 9000, JSON.stringify(withDl.checks));
  const noDl = checkCapHost({ pendingAsks: 0 });
  const r2 = noDl.h.play();
  assert.ok(r2.servedAtMs >= 0, noDl.h.logs.join("\n"));
  assert.ok(noDl.checks.length > 0);
  for (const c of noDl.checks) assert.equal(c.timeoutMs, undefined);
});

coldTest("check cap 2: a check the host still runs defers; the next call joins it, gets the verdict, and the listing is not repeated", () => {
  const x = checkCapHost({ deadline: "12s", pendingAsks: 1 });
  const r = x.h.play();
  assert.ok(r.servedAtMs >= 0, x.h.logs.join("\n"));
  assert.equal(x.checks.length, 2, "asked once (still running), then joined");
  assert.ok(x.h.logs.some((l) => /usenet_check still running on host "ADELA - PRIMA \(2024\) \[FLAC\]" polls=1/.test(l)), x.h.logs.join("\n"));
  assert.ok(x.h.logs.some((l) => /usenet_check ok/.test(l)), x.h.logs.join("\n"));
  assert.equal(x.listings.n, 1, "the listing was kept: listed once");
  assert.ok(!x.h.logs.some((l) => /verified unchecked/.test(l)), x.h.logs.join("\n"));
});

coldTest("check cap 3: two polls of a running check (2 s apart) do not end as verified unchecked (separate from the 2 normal deferrals)", () => {
  const x = checkCapHost({ deadline: "12s", pendingAsks: 2 });
  const r = x.h.play();
  assert.ok(r.servedAtMs >= 0, x.h.logs.join("\n"));
  assert.equal(x.checks.length, 3);
  assert.ok(x.h.logs.some((l) => /usenet_check still running on host .* polls=2/.test(l)), x.h.logs.join("\n"));
  assert.ok(x.h.logs.some((l) => /usenet_check ok/.test(l)), x.h.logs.join("\n"));
  assert.ok(!x.h.logs.some((l) => /verified unchecked/.test(l)), x.h.logs.join("\n"));
});

coldTest("check cap 4: polls count against the album's check allowance, so a check that never ends stops at 4 host calls", () => {
  const x = checkCapHost({ deadline: "12s", pendingAsks: 100 });
  const r = x.h.play();
  // The play's 6 s album wait ends with the third poll (polls are 2 s apart now); later presses go on with the kept stage.
  for (let i = 0; i < 20 && x.checks.length < 4; i++) {
    x.h.advance(1000);
    x.h.resolver.resolve({ item: x.h.item });
  }
  for (let i = 0; i < 10; i++) {
    x.h.advance(1000);
    x.h.resolver.resolve({ item: x.h.item });
  }
  // Each poll takes a token from the host's 20/min usenet_check limit: no more host calls than MAX_USENET_CHECKS_PER_ALBUM.
  assert.equal(x.checks.length, 4, "four polls, then the album's allowance is used up and the copy is verified unchecked");
  assert.ok(x.h.logs.some((l) => /usenet_check still running on host .* polls=4/.test(l)), x.h.logs.join("\n"));
  assert.ok(!x.h.logs.some((l) => /polls=5/.test(l)), x.h.logs.join("\n"));
  assert.ok(x.h.resolver.resolve({ item: x.h.item }).sources.length > 0, x.h.logs.join("\n"));
});

/** A host whose usenet_check / release_files for the Usenet release answer "still running" after only 250 ms until `flightMs` after the first ask. */
function flightHost(opts: { listFlightMs?: number; checkFlightMs?: number }) {
  const h: ReturnType<typeof coldStartHost> = coldStartHost({
    isrc: false,
    listMs: 700,
    usenetServes: true,
    deadline: "12s",
    answer: (query) => (query === albumQueryOf ? { candidates: [h.usenet] } : { candidates: [] }),
  });
  const inner = h.env.sources.resolve;
  const first: Record<string, number> = {};
  const asks: Record<string, number[]> = { release_files: [], usenet_check: [] };
  h.env.sources.resolve = (q: SourceQuery) => {
    const flight = q.kind === "release_files" ? opts.listFlightMs : q.kind === "usenet_check" ? opts.checkFlightMs : undefined;
    if (flight !== undefined && !(q.candidate as SourceCandidate).pluginRelease && !q.detach) {
      const now = h.env.now();
      // U3.1: the 500 ms re-ask of a pending listing is not a poll: the 2 s cadence below is about the polls.
      if (!(q.kind === "release_files" && q.timeoutMs === 500)) asks[q.kind].push(now);
      first[q.kind] ??= now;
      if (now - first[q.kind] < flight) {
        h.advance(250);
        return { candidates: [], started: true } as never;
      }
    }
    return inner(q);
  };
  /** Presses as the runner does: more calls after the play's own loop gave up, until served (or `maxMs`). */
  const until = (maxMs: number) => {
    let r = h.play();
    for (let i = 0; i < maxMs / 500 && r.servedAtMs < 0; i++) {
      h.advance(500);
      const res = h.resolver.resolve({ item: h.item });
      if (res.sources.length > 0) r = { ...r, servedAtMs: 0, last: { ...r.last, res } };
    }
    return r;
  };
  const gaps = (a: number[]) => a.slice(1).map((t, i) => t - a[i]);
  return { h, asks, until, gaps };
}

coldTest("pending cap a: a listing the host answers still running after 250 ms is not asked again within 2 s and is not given up while its flight (8 s) runs", () => {
  const x = flightHost({ listFlightMs: 8000 });
  const r = x.until(30_000);
  assert.ok(r.servedAtMs >= 0, x.h.logs.join("\n"));
  assert.ok(!x.h.logs.some((l) => /given up/.test(l)), x.h.logs.join("\n"));
  const asks = x.asks.release_files;
  assert.ok(asks.length >= 3 && asks.length <= 7, JSON.stringify(x.gaps(asks)));
  for (const g of x.gaps(asks)) assert.ok(g >= 2000, `host listing asks ${JSON.stringify(x.gaps(asks))}`);
  assert.ok(x.h.logs.some((l) => /listing still running on host .* polls=2 waited=\d+ms/.test(l)), x.h.logs.join("\n"));
  assert.ok(x.h.logs.some((l) => /usenet_check ok/.test(l)), x.h.logs.join("\n"));
});

coldTest("pending cap b: a check answered still running after 250 ms is asked at most 4 times, 2 s apart, and is not verified unchecked while its flight (3.5 s) runs", () => {
  const x = flightHost({ checkFlightMs: 3500 });
  const r = x.until(30_000);
  assert.ok(r.servedAtMs >= 0, x.h.logs.join("\n"));
  const asks = x.asks.usenet_check;
  assert.ok(asks.length <= 4 && asks.length >= 2, JSON.stringify(asks));
  for (const g of x.gaps(asks)) assert.ok(g >= 2000, `host check asks ${JSON.stringify(x.gaps(asks))}`);
  assert.ok(!x.h.logs.some((l) => /verified unchecked/.test(l)), x.h.logs.join("\n"));
  assert.ok(x.h.logs.some((l) => /usenet_check ok/.test(l)), x.h.logs.join("\n"));
  assert.ok(x.h.logs.some((l) => /usenet_check still running on host .* polls=1 waited=0ms/.test(l)), x.h.logs.join("\n"));
});

coldTest("pending cap c: a check still running 20 s after its first answer is verified unchecked (time cap, not the old 4 polls)", () => {
  const x = flightHost({ checkFlightMs: 1_000_000 });
  const r = x.until(60_000);
  assert.ok(r.servedAtMs >= 0, x.h.logs.join("\n"));
  assert.ok(x.asks.usenet_check.length <= 4, JSON.stringify(x.asks.usenet_check));
  for (const g of x.gaps(x.asks.usenet_check)) assert.ok(g >= 2000, JSON.stringify(x.gaps(x.asks.usenet_check)));
});

coldTest("pending cap c2: a check past 20 s since its first still-running answer is verified unchecked; a stage cached with a number in checkPolls does not crash", () => {
  const x = flightHost({ checkFlightMs: 1_000_000 });
  x.h.play();
  const r = x.h.resolver as unknown as { checkUsenetAvailability: (...a: unknown[]) => string };
  const cand = x.h.usenet;
  const ref = candidateRefOf(cand);
  const mk = (polls: unknown) => ({ usenetChecksUsed: 1, checkPolls: { [ref]: polls } });
  x.h.advance(5000);
  const now = x.h.env.now();
  assert.equal(r.checkUsenetAvailability("al-7001", cand, mk({ n: 1, since: now - 21_000, last: now - 5000 }), true, now), "unknown");
  assert.ok(x.h.logs.some((l) => /usenet_check still running on host .* waited=2\d{4}ms; verified unchecked/.test(l)), x.h.logs.join("\n"));
  assert.equal(r.checkUsenetAvailability("al-7001", cand, mk({ n: 1, since: now - 5000, last: now - 500 }), true, now), "defer", "held: no host call");
  assert.equal(r.checkUsenetAvailability("al-7001", cand, mk(2), true, now), "defer", "an old stage's number is a poll, asked again");
});

coldTest("check cap 5: an old host (no verdict, no started) is unknown as before: no deferral, no poll log", () => {
  const x = checkCapHost({ deadline: "12s", pendingAsks: 1, startedField: false });
  const r = x.h.play();
  assert.ok(r.servedAtMs >= 0, x.h.logs.join("\n"));
  assert.equal(x.checks.length, 1);
  assert.ok(!x.h.logs.some((l) => /usenet_check still running/.test(l)), x.h.logs.join("\n"));
});

const albumStageKey = (albumId: string): string => `${KV_KEYS.albumStage}${albumId}`;

/** exclude-fast: the host sends client.host_refused (the ids it refused, a subset of exclude) on its re-ask and on later presses; the plugin keeps its record and answers at once, at any deadline. */
function excludeFastHarness(withOtherCopy: boolean, deadline: string, onlyViaRecording = false) {
  const x = rejectedCopyHarness(withOtherCopy, onlyViaRecording);
  x.h.env.runtime = { limits: () => ({ deadline }) } as never;
  const searchCount = () => x.h.calls.filter((q) => q.kind === "indexer_search").length;
  const fastLogs = () => x.h.logs.filter((l) => /^exclude-fast /.test(l));
  const recordKept = () => (x.h.cache.get<{ releases: unknown[] }>(albumCacheKey(x.album.id))?.releases.length ?? 0) > 0;
  /** A press the host sends after refusing `refused`: exclude carries them, host_refused names them. */
  const refusedPress = (refused: string[], exclude: string[] = refused, hostRefused: string[] = refused) => {
    const req = (): KindResolveRequest => ({ item: x.item, client: { exclude, host_refused: hostRefused } });
    let r = x.h.resolver.resolve(req());
    for (let i = 0; i < 14 && r.pending; i++) r = x.h.resolver.resolve(req());
    return r;
  };
  return { ...x, searchCount, fastLogs, recordKept, refusedPress };
}

test("exclude-fast (a): three copies, the refused one excluded: the other two answer, nothing searched, no fast branch", () => {
  const { album, item, h, put, searchCount, fastLogs, recordKept, refusedPress } = excludeFastHarness(false, "12s");
  put([verifiedFor(album, "x", { all: true }), verifiedFor(album, "y", { all: true, score: 60 }), verifiedFor(album, "z", { all: true, score: 50 })]);
  const first = h.play(item);
  assert.equal(first.sources[0].id, "nzb:https://nzb.test/x");
  const before = searchCount();
  const again = refusedPress([first.sources[0].id]);
  assert.deepEqual(again.sources.map((s) => s.id), ["nzb:https://nzb.test/y", "nzb:https://nzb.test/z"]);
  assert.equal(searchCount(), before, "no new search");
  assert.ok(recordKept());
  assert.equal(fastLogs().length, 0, "the record still held other copies");
});

test("exclude-fast (b): host_refused in a short (3 s) call, one copy: empty at once, record and stage kept, search started once, later repeats never wipe", () => {
  const { item, h, ghId, album, searchCount, fastLogs, recordKept, refusedPress } = excludeFastHarness(false, "3s");
  assert.deepEqual(h.play(item).sources.map((s) => s.id), [ghId]);
  h.cache.set(albumStageKey(album.id), { sentinel: true }, 600_000);
  const before = searchCount();
  const callsBefore = h.calls.length;
  const r = refusedPress([ghId]);
  assert.equal(r.pending, undefined, "never pending");
  assert.deepEqual(r.sources, []);
  assert.ok(!h.calls.slice(callsBefore).some((q) => q.kind === "release_files" || q.kind === "usenet_check"), "no listing or check in the call");
  assert.ok(recordKept(), "the album record is not deleted");
  assert.ok(h.cache.get(albumStageKey(album.id)), "the stage is not deleted");
  assert.equal(h.cache.get<{ excludedSig?: string }>(albumCacheKey(album.id))?.excludedSig, undefined);
  assert.equal(searchCount(), before + 1, "the search was started (and not waited for)");
  assert.deepEqual(fastLogs(), [`exclude-fast ${item.id}: none listed, answering empty, background search started`]);
  // The same press again, seconds and minutes later (Ether's memory), and with a grown exclusion: empty, no wipe, no second search.
  for (const ms of [2000, 30_000, 120_000]) {
    advance(h, ms);
    assert.deepEqual(refusedPress([ghId]).sources, []);
    assert.ok(recordKept() && h.cache.get(albumStageKey(album.id)));
  }
  assert.deepEqual(refusedPress(["nzb:https://nzb.test/other"].concat(ghId)).sources, []);
  assert.equal(searchCount(), before + 1, "the search is not started twice");
  assert.equal(fastLogs().length, 1);
  assert.ok(recordKept());
});

test("exclude-fast (c): an exclude without host_refused (the user's failover) keeps the cold path, at any deadline", () => {
  for (const deadline of ["12s", "3s", ""]) {
    const { item, h, ghId, searchCount, fastLogs, cache } = { ...excludeFastHarness(true, deadline || "12s"), cache: null };
    void cache;
    if (!deadline) h.env.runtime = undefined;
    assert.deepEqual(h.play(item).sources.map((s) => s.id), [ghId]);
    const before = searchCount();
    h.play(item, [ghId]);
    assert.ok(searchCount() > before, `the album is resolved afresh (deadline ${deadline || "none"})`);
    assert.equal(fastLogs().length, 0);
  }
});

test("exclude-fast (d): the recording's memo lists other copies: they answer at once, record kept", () => {
  const { album, item, h, ghId, put, searchCount, fastLogs, recordKept, refusedPress } = excludeFastHarness(false, "12s");
  put([verifiedFor(album, "gh", { all: true })]);
  h.cache.set(albumCacheKey("rec-USABC1200004"), {
    albumId: "rec-USABC1200004", resolvedAt: 0, expiresAt: Date.now() + 3_600_000, exhausted: true,
    releases: [verifiedFor(album, "single1", { all: true, trackIdx: 0 }), verifiedFor(album, "single2", { all: true, trackIdx: 0, score: 50 })],
  }, 3_600_000);
  assert.deepEqual(h.play(item).sources.map((s) => s.id), [ghId]);
  const before = searchCount();
  const r = refusedPress([ghId]);
  assert.deepEqual(r.sources.map((s) => s.id), ["nzb:https://nzb.test/single1", "nzb:https://nzb.test/single2"]);
  assert.equal(searchCount(), before, "no search");
  assert.ok(recordKept());
  assert.deepEqual(fastLogs(), [`exclude-fast ${item.id}: 2 other listed copies`]);
});

test("exclude-fast (e): a track without an ISRC: copies its song query verified and the stage holds answer at once", () => {
  const { album, item, h, ghId, put, searchCount, fastLogs, recordKept, refusedPress } = excludeFastHarness(false, "12s");
  delete (item.hints as Record<string, unknown>).isrc;
  put([verifiedFor(album, "gh", { all: true })]);
  h.cache.set(albumCacheKey(album.id) + `~held:${item.id}`, {
    albumId: album.id, resolvedAt: 0, expiresAt: Date.now() + 3_600_000, exhausted: true,
    releases: [verifiedFor(album, "peer1", { trackIdx: 0, kind: "plugin" })],
  }, 3_600_000);
  h.cache.set(albumStageKey(album.id), { verified: [verifiedFor(album, "stage1", { trackIdx: 0, partial: true }), verifiedFor(album, "gh", { all: true })] }, 600_000);
  assert.deepEqual(h.play(item).sources.map((s) => s.id), [ghId]);
  const before = searchCount();
  const r = refusedPress([ghId]);
  assert.deepEqual(r.sources.map((s) => s.id).sort(), ["nzb:https://nzb.test/stage1", "plg:community.slsksource:peer1"].sort());
  assert.equal(searchCount(), before, "no search");
  assert.ok(recordKept());
  assert.deepEqual(fastLogs(), [`exclude-fast ${item.id}: 2 other listed copies`]);
});

test("exclude-fast (f): host_refused at 12 s, ISRC item without a memo: the plugin's recovery search runs and its other release answers", () => {
  const { item, h, ghId, otherUrl, searchCount, fastLogs, recordKept, refusedPress } = excludeFastHarness(true, "12s", true);
  assert.deepEqual(h.play(item).sources.map((s) => s.id), [ghId]);
  const before = searchCount();
  const r = refusedPress([ghId]);
  assert.deepEqual(r.sources.map((s) => s.release?.candidate?.nzbUrl), [otherUrl], h.logs.join("\n"));
  assert.ok(searchCount() > before, "the other releases were searched");
  assert.ok(recordKept(), "the album record is kept");
  assert.equal(fastLogs().filter((l) => /recovery search/.test(l)).length, 1);
});

test("exclude-fast (f2): the same press in a 3 s call: empty, one background kick, no recovery search", () => {
  const { item, h, ghId, searchCount, fastLogs, recordKept, refusedPress } = excludeFastHarness(true, "3s", true);
  h.play(item);
  const before = searchCount();
  assert.deepEqual(refusedPress([ghId]).sources, []);
  assert.equal(searchCount(), before + 1, "only the kick");
  assert.deepEqual(fastLogs(), [`exclude-fast ${item.id}: none listed, answering empty, background search started`]);
  assert.ok(recordKept());
  refusedPress([ghId]);
  assert.equal(searchCount(), before + 1, "the kick is not repeated");
});

test("exclude-fast (f3): the recovery finds nothing at 12 s: empty, record and stage kept, later presses do not wipe", () => {
  const { item, h, ghId, album, recordKept, refusedPress, fastLogs } = excludeFastHarness(false, "12s");
  h.play(item);
  h.cache.set(albumStageKey(album.id), { sentinel: true }, 600_000);
  for (const ms of [0, 20_000, 120_000]) {
    advance(h, ms);
    assert.deepEqual(refusedPress([ghId]).sources, []);
    assert.ok(recordKept() && h.cache.get(albumStageKey(album.id)));
  }
  assert.ok(fastLogs().some((l) => /none listed/.test(l)));
});

test("exclude-fast (g): the user's own exclusion empties the record, host_refused names something else: the cold path", () => {
  const { item, h, ghId, searchCount, fastLogs, refusedPress } = excludeFastHarness(true, "12s");
  h.play(item);
  const before = searchCount();
  refusedPress([ghId], [ghId], ["nzb:https://nzb.test/remembered"]);
  assert.ok(searchCount() > before, "resolved afresh");
  assert.equal(fastLogs().length, 0);
});

/** F5: exactMatchTolPct widens the declared tolerance for a file whose name carries the requested number and title, in a whole-album match. */
function exactTolFor(file: string, opts: { partial?: boolean; settings?: Record<string, unknown> } = {}): number | undefined {
  const album = albumOf("al-9621", "Test Band", "Rumours", 1977, trackTitles("Disc Song", 5), {}, 295);
  const item = trackItemFor(album, 1);
  const h = harness(album, () => ({ candidates: [] }));
  // The fixture's raw settings carry no default (readSettings gives 5): it is set here, as in production.
  Object.assign((h.resolver as unknown as { settings: Record<string, unknown> }).settings, { exactMatchTolPct: 5 }, opts.settings || {});
  h.cache.set(albumCacheKey(album.id), {
    albumId: album.id, resolvedAt: 0, expiresAt: Date.now() + 3_600_000, exhausted: true,
    releases: [verifiedFor(album, "x", { all: true, trackIdx: 1, file, partial: opts.partial })],
  }, 3_600_000);
  const r = h.play(item);
  assert.equal(r.sources.length, 1, h.logs.join("\n"));
  assert.equal(r.sources[0].durationSec, 295);
  return r.sources[0].durationToleranceSec;
}

test("exactMatchTolPct F5: number and title in the file name, whole-album release: tol 15 for 295 s (default 5 %)", () => {
  assert.equal(exactTolFor("02 Disc Song 2.flac"), 15);
  assert.equal(exactTolFor("Rumours-16BIT-WEB-FLAC-1977/02-test_band-disc_song_2.flac"), 15);
  assert.equal(exactTolFor("02 Disc Song 2.flac", { settings: { exactMatchTolPct: 3 } }), 9, "3 % of 295 = 9, today's tol");
  assert.equal(exactTolFor("02 Disc Song 2.flac", { settings: { exactMatchTolPct: 2 } }), 9, "never below today's tol");
});

test("exactMatchTolPct F5: title only, wrong number, partial release or setting 0: today's tol (9)", () => {
  assert.equal(exactTolFor("Disc Song 2.flac"), 9, "title only");
  assert.equal(exactTolFor("07 Disc Song 2.flac"), 9, "wrong track number");
  assert.equal(exactTolFor("02 Another Song.flac"), 9, "number only");
  assert.equal(exactTolFor("02 Disc Song 2.flac", { partial: true }), 9, "a partial release is not the matched album");
  assert.equal(exactTolFor("02 Disc Song 2.flac", { settings: { exactMatchTolPct: 0 } }), 9, "off");
});

test("fileNamesTrack: number leads, title words stand in the name, disc-track prefixes", () => {
  assert.ok(fileNamesTrack("11 Gold Dust Woman.flac", 11, "Gold Dust Woman"));
  assert.ok(fileNamesTrack("x/y/11-fleetwood_mac-gold_dust_woman.flac", 11, "Gold Dust Woman"));
  assert.ok(fileNamesTrack("2-11 Gold Dust Woman.flac", 11, "Gold Dust Woman", 2));
  assert.ok(!fileNamesTrack("2-11 Gold Dust Woman.flac", 11, "Gold Dust Woman", 1), "another disc");
  assert.ok(!fileNamesTrack("111 Gold Dust Woman.flac", 11, "Gold Dust Woman"));
  assert.ok(!fileNamesTrack("01 Gold Dust Woman.flac", 11, "Gold Dust Woman"));
  assert.ok(!fileNamesTrack("Gold Dust Woman.flac", 11, "Gold Dust Woman"));
  assert.ok(!fileNamesTrack("11 Gold Dust.flac", 11, "Gold Dust Woman"));
});

/** F5 step 0: after a host refusal with no other listed copy, the album's next ranked candidate is listed (pending meanwhile). */
function listNextHarness(deadline: string, more: boolean, settings: Record<string, unknown> = {}) {
  const album = albumOf("al-9611", "Test Band", "Test Album", 2001, trackTitles("Disc Song", 5), {}, 240);
  const item = trackItemFor(album, 0);
  const one: SourceCandidate = { title: "Test Band - Test Album (2001) [FLAC]", indexer: "NZBgeek", nzbUrl: "https://nzb.test/one", size: 150_000_000 };
  const two: SourceCandidate = { title: "Test Band - Test Album (2001) FLAC", indexer: "NZBgeek", nzbUrl: "https://nzb.test/two", size: 150_000_000 };
  const h = harness(album, (q) => {
    if (q.kind === "indexer_search") return { candidates: more ? [one, two] : [one] };
    if (q.kind === "release_files") {
      const c = q.candidate as SourceCandidate;
      return { candidates: [{ ...c, files: filesOf(album.tracks.map((t, i) => `${pad2(i + 1)} ${t.title}.flac`)) }] };
    }
    if (q.kind === "usenet_check") return usenetOk(q.candidate as SourceCandidate);
    return { candidates: [] };
  }, undefined as never);
  h.env.runtime = { limits: () => ({ deadline }) } as never;
  Object.assign((h.resolver as unknown as { settings: Record<string, unknown> }).settings, settings);
  h.cache.set(albumCacheKey(album.id), {
    albumId: album.id, resolvedAt: 0, expiresAt: Date.now() + 3_600_000, exhausted: !more, resumes: 0, probedRefs: ["nzb:https://nzb.test/one"],
    releases: [{ ...verifiedFor(album, "one", { all: true }), releaseId: "nzb:https://nzb.test/one", candidate: one }],
  }, 3_600_000);
  const oneId = "nzb:https://nzb.test/one";
  const press = () => h.resolver.resolve({ item, client: { exclude: [oneId], host_refused: [oneId] } });
  const listed = () => h.calls.filter((q) => q.kind === "release_files").map((q) => (q.candidate as SourceCandidate).nzbUrl);
  return { h, item, album, press, listed, oneId };
}

test("exclude-fast F5: refused copy, more ranked candidates: the next one is listed, nothing is answered empty", () => {
  const { h, press, listed, oneId } = listNextHarness("12s", true);
  let r = press();
  for (let i = 0; i < 14 && r.pending; i++) { advance(h, 400); r = press(); }
  assert.deepEqual(r.sources.map((s) => s.id), ["nzb:https://nzb.test/two"], h.logs.join("\n"));
  assert.ok(new Set(listed()).size === 1 && listed()[0] === "https://nzb.test/two", "rank 2 listed, the refused one not again");
  assert.ok(!h.logs.some((l) => /answering empty/.test(l)));
  // The refused release stays in the album's record (other tracks still play from it).
  assert.ok(h.cache.get<{ releases: Array<{ releaseId: string }> }>(albumCacheKey("al-9611"))?.releases.some((x) => x.releaseId === oneId));
});

test("exclude-fast F5: in Ether's 3 s re-ask the answer is pending (never empty), and the next press at the full deadline serves rank 2", () => {
  const { h, press, listed, oneId } = listNextHarness("3s", true);
  const r = press();
  assert.equal(r.pending, true, h.logs.join("\n"));
  assert.deepEqual(r.sources, []);
  assert.ok(!h.logs.some((l) => /answering empty/.test(l)));
  assert.ok(!listed().includes("https://nzb.test/one"));
  h.env.runtime = { limits: () => ({ deadline: "12s" }) } as never;
  advance(h, 5000);
  let r2 = press();
  for (let i = 0; i < 14 && r2.pending; i++) { advance(h, 400); r2 = press(); }
  assert.deepEqual(r2.sources.map((s) => s.id), ["nzb:https://nzb.test/two"], h.logs.join("\n"));
  assert.ok(!r2.sources.some((s) => s.id === oneId));
});

test("exclude-fast F5: refused copy, no candidates left: the empty answer as before", () => {
  const { h, press, listed } = listNextHarness("3s", false);
  const r = press();
  assert.equal(r.pending, undefined);
  assert.deepEqual(r.sources, []);
  assert.deepEqual(listed(), []);
  assert.ok(h.logs.some((l) => /none listed, answering empty/.test(l)), h.logs.join("\n"));
});

test("exclude-fast F5: listNextAfterRefusal=false keeps the empty answer", () => {
  const { h, press, listed } = listNextHarness("12s", true, { listNextAfterRefusal: false });
  const r = press();
  assert.equal(r.pending, undefined);
  assert.deepEqual(r.sources, []);
  assert.deepEqual(listed(), []);
  assert.ok(h.logs.some((l) => /none listed, answering empty/.test(l)));
});

test("cache-only detail and incomplete search results never delay another track's first Play", () => {
  const album = sampleDiscoveryAlbum();
  const answered = { indexerId: "live", status: "answered", ms: 200 };
  const skipped = { indexerId: "cold", status: "skipped", ms: 0 };
  const release: SourceCandidate = {
    title: "Daft Punk - Discovery (2001) [FLAC]",
    indexer: "Live",
    nzbUrl: "https://live.test/discovery.nzb",
    size: 430_000_000,
  };
  const settings = {
    qualityPreference: "flac_preferred" as const,
    newznabCategories: "3000,3010,3040",
    videoQualityPreference: "uhd_preferred" as const,
    concertNewznabCategories: "2000,2040,2045,3020,5000",
    curatedSize: "standard" as const,
    enrichMusicBrainz: false,
  };
  const inconclusiveAnswers: Array<ReturnType<HostEnv["sources"]["resolve"]>> = [
    { candidates: [], indexers: [skipped] },
    { candidates: [], indexers: [answered, { indexerId: "cold", status: "not_attempted" }] },
    { candidates: [], indexers: [] },
    { candidates: [], indexers: [answered], done: false },
    {
      candidates: [{ ...release, title: "Daft Punk - Greatest Hits (2010) [FLAC]" }],
      indexers: [answered, skipped],
    },
  ];

  for (const detailAnswer of inconclusiveAnswers) {
    let detail = true;
    const { env, calls, kvMap } = makeFakeHost({
      onResolve: (q) => {
        if (q.kind === "indexer_search") {
          return detail ? detailAnswer : { candidates: [release], indexers: [answered] };
        }
        if (q.kind === "release_files") {
          return { candidates: [{ ...release, files: album.tracks.map((t, index) => ({
            index, path: `0${index + 1} - ${t.title}.flac`, size: 30_000_000,
          })) }] };
        }
        if (q.kind === "usenet_check") {
          return { candidates: [{ ...release, usenetCheck: { available: true, checked: 8, missing: 0 } }] };
        }
        return { candidates: [] };
      },
    });
    let clock = env.now();
    env.now = () => clock;
    const cache = new KVCache(env);
    cache.set(`album_v2:${album.id}`, album, 60_000);
    const oldPoison = {
      albumId: album.id, resolvedAt: env.now(), expiresAt: env.now() + 60_000, releases: [], negative: true,
    };
    cache.set(`alb_rel_v6:${album.id}`, oldPoison, 60_000);
    cache.set(`sq_v1:${album.id}:daft punk discovery`, { status: "done", at: env.now(), rawCount: 0 }, 60_000);
    const catalog = new MusicCatalog(env, cache, new DeezerClient(env, cache), new MusicBrainzClient(env, cache), settings);
    const resolver = new AlbumResolver(env, cache, catalog, settings);
    const detailTrack = trackItemFor(album, 0);
    detailTrack.hints = { ...detailTrack.hints, isrc: "GBDUW0000053" };

    assert.equal(resolver.resolve({ item: detailTrack }).pending, true);
    assert.equal(cache.get(albumCacheKey(album.id)), null);
    assert.equal(cache.get(albumCacheKey("rec-GBDUW0000053")), null);
    // (This line keeps an incomplete answer for a moment, flagged, so polls do not repeat the host search; it never stands as an answer.)
    const keptMemo = kvMap.get(searchMemoKey(album.id, "Daft Punk Discovery"));
    assert.ok(!keptMemo || JSON.parse(keptMemo).v.incomplete !== undefined || JSON.parse(keptMemo).v.status === "inflight");

    // Simulate a fresh negative without provenance and Play on a different runtime worker.
    cache.set(albumCacheKey(album.id), oldPoison, 60_000);
    detail = false;
    clock += 2000;
    const previousSearchCount = calls.filter((q) => q.kind === "indexer_search").length;
    const playCache = new KVCache(env);
    const playResolver = new AlbumResolver(env, playCache, catalog, settings);
    const result = playResolver.resolve({ item: trackItemFor(album, 1) });
    // (Here the Play also sends the song's own query beside the album's: what matters is that the
    // negative without provenance did not stand in for the search, and that nothing is searched twice.)
    const playSearches = calls.filter((q) => q.kind === "indexer_search").slice(previousSearchCount);
    assert.ok(playSearches.length >= 1);
    assert.equal(new Set(playSearches.map((q) => q.query)).size, playSearches.length, "no query is sent twice");
    assert.equal(result.sources[0]?.release?.fileHint, "02 - Aerodynamic.flac");

    const upgraded = cache.get(albumCacheKey(album.id), { fresh: true });
    assert.ok(upgraded);
    cache.set(`alb_rel_v6:${album.id}`, upgraded, 60_000);
    cache.delete(albumCacheKey(album.id));
    const albumQueries = () => calls.filter((q) => q.kind === "indexer_search" && /discovery/i.test(q.query || "")).length;
    const albumQueriesBefore = albumQueries();
    assert.equal(resolver.resolve({ item: trackItemFor(album, 2) }).sources[0]?.release?.fileHint, "03 - Digital Love.flac");
    // The album's own search is not sent again (the third track may send its own song query).
    assert.equal(albumQueries(), albumQueriesBefore);
  }
});

// ---- 0.3.3-local.53: a release of another album must not be served through the archive fallback ----

test("sequel number: a release name that numbers the album ('NEU!.2', 'Led Zeppelin II') names another album", () => {
  const neu = { artistName: "Neu!", title: "NEU!", year: 1972, releaseType: "album" as const, durationSec: 2400 };
  const accepted = (album: typeof neu, title: string) =>
    preScoreAlbumCandidate({ title, nzbUrl: "https://x.test/1", indexer: "x" }, album, "flac_preferred").accepted;
  assert.equal(accepted(neu, "Neu!-NEU!.2-16BIT-44-KHZ-WEB-FLAC-2008-WALKMAN"), false, "the live release: another album of the band");
  assert.equal(accepted(neu, "Neu! - NEU! 2 (1973) [FLAC]"), false);
  assert.equal(accepted(neu, "Neu! - NEU! (1972) [FLAC]"), true, "the album itself");
  // Today's behaviour kept: a self-titled album's dated reissue passes (the year rule is skipped when the name repeats the album's).
  assert.equal(accepted(neu, "Neu!-NEU!-16BIT-WEB-FLAC-2001-WALKMAN"), true);
  // The requested album carries the number itself.
  assert.equal(accepted({ ...neu, title: "NEU! 2", year: 1973 }, "Neu! - NEU! 2 (1973) [FLAC]"), true);
  // A normal album: the sequel is another title; the numbered one is wanted by its own request.
  const zep = { artistName: "Led Zeppelin", title: "Led Zeppelin", year: 1969, releaseType: "album" as const, durationSec: 2400 };
  assert.equal(accepted(zep, "Led Zeppelin - Led Zeppelin II (1969) [FLAC]"), false);
  assert.equal(accepted(zep, "Led Zeppelin - Led Zeppelin (1969) [FLAC]"), true);
  assert.equal(accepted({ ...zep, title: "Led Zeppelin II" }, "Led Zeppelin - Led Zeppelin II (1969) [FLAC]"), true);
  assert.equal(accepted({ ...zep, title: "Led Zeppelin II" }, "Led Zeppelin - Led Zeppelin IV (1971) [FLAC]"), false);
  const dp = { artistName: "Daft Punk", title: "Discovery", year: 2001, releaseType: "album" as const, durationSec: 3600 };
  assert.equal(accepted(dp, "Daft Punk - Discovery 2 (2005) [FLAC]"), false);
  // Not sequel numbers: years, bit depths, sample rates, disc markers, track counts, a zero-padded track number.
  for (const same of [
    "Daft Punk - Discovery (2001) [FLAC 24BIT 96kHz]",
    "Daft Punk - Discovery 24BIT 96kHz FLAC",
    "Daft Punk - Discovery 16 bit 44 1 kHz FLAC",
    "Daft.Punk-Discovery-16BIT-44-KHZ-WEB-FLAC-2001-WALKMAN",
    "Daft Punk - Discovery (2001) CD2 FLAC",
    "Daft Punk - Discovery 2CD FLAC",
    "Daft Punk - Discovery 2 CD FLAC",
    "Daft Punk - Discovery 14 tracks FLAC",
    "Daft Punk - Discovery 2001 FLAC",
    "Daft Punk - Discovery 01 One More Time.flac",
    "Daft Punk - Discovery [2/14] - \"02-aerodynamic.flac\" yEnc",
    "Daft Punk - Discovery (16-44.1) FLAC",
    "Daft Punk - Discovery - 12 - Veridis Quo.flac",
    "Daft Punk - Discovery X",
    "Daft Punk - Discovery V FLAC",
  ]) {
    assert.equal(accepted(dp, same), true, `${same} is not a sequel`);
  }
});

test("archive fallback: top-level audio files that name no track of the album are a contradiction, not a hidden archive", () => {
  const album = sampleDiscoveryAlbum();
  // The live Neu! case: 11 visible audio files (another album's), one archive file beside them.
  const other = Array.from({ length: 11 }, (_, i) => ({ index: i, path: `${pad2(i + 1)}-Another Band-Some Other Song ${i + 1}.flac`, size: 30_000_000 }));
  const cand: SourceCandidate = { title: "Daft Punk - Discovery (2001) [FLAC]", nzbUrl: "https://althub.test/api?t=get&id=11", indexer: "altHUB", size: 400_000_000 };
  let checks = 0;
  const resolver = resolverFor(album, (q) => {
    if (q.kind === "indexer_search") return { candidates: [cand] };
    if (q.kind === "release_files") {
      return { candidates: [{ ...q.candidate!, files: [...other, { index: 11, path: "extras.part01.rar", size: 20_000_000 }, { index: 12, path: "dp.nfo", size: 2000 }] }] };
    }
    if (q.kind === "usenet_check") {
      checks++;
      return { candidates: [{ nzbUrl: q.nzbUrl, usenetCheck: { available: true, checked: 4, missing: 0 } }] };
    }
    return { candidates: [] };
  });
  let res = resolver.resolve({ item: trackItemFor(album, 0) });
  for (let i = 0; i < 6 && res.pending; i++) res = resolver.resolve({ item: trackItemFor(album, 0) });
  assert.equal(res.sources.length, 0, "a release whose visible audio is another album is not a fallback");
  assert.equal(checks, 0, "no Usenet check is spent on it");
});

/** A track whose only copy is an archive fallback (volumes without a member listing: the host picks the file). */
function refusedFallbackHarness() {
  const album = albumOf("al-9701", "Test Band", "Greatest Hits", 2003, trackTitles("Hit Song", 4), {}, 264);
  const item = trackItemFor(album, 0);
  const cand: SourceCandidate = { title: "Test Band - Greatest Hits (2003) [FLAC]", indexer: "NZBgeek", nzbUrl: "https://nzb.test/fb", size: 150_000_000 };
  const h = harness(album, (q) => {
    if (q.kind === "indexer_search") return { candidates: [cand] };
    if (q.kind === "release_files") return { candidates: [{ ...q.candidate!, files: filesOf(["tb-gh.part01.rar", "tb-gh.part02.rar"], 75_000_000) }] };
    if (q.kind === "usenet_check") return usenetOk(q.candidate as SourceCandidate);
    return { candidates: [] };
  });
  const fbId = "nzb:https://nzb.test/fb";
  const press = (client?: KindResolveRequest["client"]) => {
    const req = (): KindResolveRequest => ({ item, ...(client ? { client } : {}) });
    let r = h.resolver.resolve(req());
    for (let i = 0; i < 14 && r.pending; i++) r = h.resolver.resolve(req());
    return r;
  };
  const record = () => h.cache.get<{ releases: Array<{ releaseId: string; isArchiveFallback?: boolean }>; negative?: boolean; expiresAt: number }>(albumCacheKey(album.id));
  return { album, item, h, fbId, press, record };
}

test("refused archive fallback: dropped from the album record, never answered alone again, no long-lived negative; a 3 s re-ask lists and checks nothing", () => {
  for (const deadline of ["12s", "3s"]) {
    const { h, fbId, press, record } = refusedFallbackHarness();
    const first = press();
    assert.deepEqual(first.sources.map((s) => s.id), [fbId], `${deadline}: the fallback is the only copy\n${h.logs.join("\n")}`);
    assert.equal(record()?.releases.find((r) => r.releaseId === fbId)?.isArchiveFallback, true);
    h.env.runtime = { limits: () => ({ deadline }) } as never;
    advance(h, 45_000);
    const callsBefore = h.calls.length;
    const second = press({ exclude: [fbId], host_refused: [fbId] });
    assert.ok(!second.sources.some((s) => s.id === fbId), `${deadline}: not answered alone again\n${h.logs.join("\n")}`);
    if (deadline === "3s") {
      assert.equal(second.pending, undefined, "never pending");
      assert.ok(!h.calls.slice(callsBefore).some((q) => q.kind === "release_files" || q.kind === "usenet_check"), "no listing or check in the call");
    }
    const rec = record();
    assert.ok(!rec || !rec.releases.some((r) => r.releaseId === fbId), `${deadline}: the fallback is gone from the album record`);
    assert.ok(!rec?.negative || rec.expiresAt - h.env.now() <= 60_000, `${deadline}: no long-lived negative`);
    assert.ok((second.ttlSec ?? 0) <= 60, `${deadline}: a short answer (${second.ttlSec})`);
    // The next presses, with nothing excluded (the host's later asks): the search runs again, finds the same release and does not take it back.
    for (const gap of [30_000, 120_000]) {
      advance(h, gap);
      const later = press();
      assert.ok(!later.sources.some((s) => s.id === fbId), `${deadline}: still not served after ${gap} ms\n${h.logs.join("\n")}`);
      const r = record();
      assert.ok(!r?.negative || r.expiresAt - h.env.now() <= 60_000, `${deadline}: no long-lived negative after ${gap} ms`);
    }
  }
});

test("refused verified release keeps today's behaviour: answered alone again", () => {
  const { item, h, ghId } = rejectedCopyHarness(false);
  h.play(item);
  advance(h, 10_000);
  assert.deepEqual(h.play(item).sources.map((s) => s.id), [ghId]);
});

// ---- 0.3.3-local.54: a release the host refused for contradicting content is never served to that track again (any match type) ----

const hostRefKey = (itemId: string): string => `${KV_KEYS.trackHostRefused}${itemId}`;

test("host-refused verified release: not served to that track again, no other copy: empty and short, never answered alone", () => {
  const { item, h, ghId, album, refusedPress } = excludeFastHarness(false, "12s");
  assert.deepEqual(h.play(item).sources.map((s) => s.id), [ghId]);
  for (const ms of [0, 20_000, 120_000]) {
    advance(h, ms);
    const r = refusedPress([ghId]);
    assert.ok(!r.sources.some((s) => s.id === ghId), `host_refused press +${ms}\n${h.logs.join("\n")}`);
    assert.ok((r.ttlSec ?? 0) <= 60, `short answer (${r.ttlSec})`);
  }
  assert.ok(h.cache.get(hostRefKey(item.id)), "the refusal is remembered per track");
  // The host's later asks carry no exclusion at all.
  for (const ms of [30_000, 120_000, 400_000]) {
    advance(h, ms);
    let r = h.play(item);
    for (let i = 0; i < 14 && r.pending; i++) r = h.play(item);
    assert.ok(!r.sources.some((s) => s.id === ghId), `plain press +${ms} serves the refused release\n${h.logs.join("\n")}`);
    if (!r.pending) assert.ok((r.ttlSec ?? 0) <= 60, `short answer after +${ms} (${r.ttlSec})`);
    const rec = h.cache.get<{ negative?: boolean; expiresAt: number }>(albumCacheKey(album.id));
    assert.ok(!rec?.negative || rec.expiresAt - h.env.now() <= 60_000, "no long-lived negative for the album");
  }
  assert.ok(h.logs.every((l) => !/answered alone/.test(l)), h.logs.join("\n"));
});

test("host-refused partial release: same, a partial release is not served to that track again", () => {
  const { item, h, put, album, ghId, refusedPress } = excludeFastHarness(false, "12s");
  put([verifiedFor(album, "gh", { partial: true, trackIdx: 0 })]);
  assert.deepEqual(h.play(item).sources.map((s) => s.id), [ghId]);
  advance(h, 10_000);
  assert.ok(!refusedPress([ghId]).sources.some((s) => s.id === ghId));
  advance(h, 60_000);
  let r = h.play(item);
  for (let i = 0; i < 14 && r.pending; i++) r = h.play(item);
  assert.ok(!r.sources.some((s) => s.id === ghId), h.logs.join("\n"));
  assert.ok(h.logs.every((l) => !/answered alone/.test(l)), h.logs.join("\n"));
});

test("host-refused release: another release of the album that has the track is served", () => {
  const { item, h, put, album, ghId, refusedPress } = excludeFastHarness(false, "12s");
  put([verifiedFor(album, "gh", { all: true }), verifiedFor(album, "other", { all: true, score: 50 })]);
  assert.equal(h.play(item).sources[0].id, ghId);
  advance(h, 10_000);
  assert.deepEqual(refusedPress([ghId]).sources.map((s) => s.id), ["nzb:https://nzb.test/other"]);
  advance(h, 60_000);
  assert.deepEqual(h.play(item).sources.map((s) => s.id), ["nzb:https://nzb.test/other"], "a later press without exclusion keeps it out");
});

test("host-refused release: another track of the same album still gets it (the memory is per track)", () => {
  const { item, h, album, ghId, refusedPress } = excludeFastHarness(false, "12s");
  const u = trackItemFor(album, 1);
  assert.deepEqual(h.play(item).sources.map((s) => s.id), [ghId]);
  refusedPress([ghId]);
  assert.ok(!h.cache.get(hostRefKey(u.id)));
  assert.deepEqual(h.play(u).sources.map((s) => s.id), [ghId], h.logs.join("\n"));
});

test("an exclude without host_refused (the user's own skip) records no refusal; the old behaviour stays", () => {
  const { item, h, ghId, refusedPress } = excludeFastHarness(false, "12s");
  h.play(item);
  refusedPress([ghId], [ghId], []);
  assert.equal(h.cache.get(hostRefKey(item.id)), null);
});

test("host-refused memory expires after 24 h", () => {
  const { item, h, put, album, ghId, refusedPress } = excludeFastHarness(false, "12s");
  h.play(item);
  refusedPress([ghId]);
  advance(h, 24 * 3_600_000 + 60_000);
  put([verifiedFor(album, "gh", { all: true })]);
  let r = h.play(item);
  for (let i = 0; i < 14 && r.pending; i++) r = h.play(item);
  assert.deepEqual(r.sources.map((s) => s.id), [ghId], h.logs.join("\n"));
});

// ---- review follow-up for 5b3fff4 ----

test("sequel number: a dotted scene name is not a file name; count words after a number are not a sequel", () => {
  const accepted = (artistName: string, title: string, year: number, name: string) =>
    preScoreAlbumCandidate({ title: name, nzbUrl: "https://x.test/1", indexer: "x" }, { artistName, title, year, releaseType: "album", durationSec: 2400 }, "flac_preferred").accepted;
  assert.equal(accepted("Led Zeppelin", "Led Zeppelin", 1969, "Led.Zeppelin.Led.Zeppelin.II.1969.FLAC-GRP"), false);
  assert.equal(accepted("Neu!", "NEU!", 1972, "Neu.NEU.2.2008.FLAC-WALKMAN"), false);
  assert.equal(accepted("Neu!", "NEU!", 1972, "Neu!.NEU!.2.1973.FLAC-GRP"), false);
  // Real file names stay exempt (the number is a track number).
  assert.equal(accepted("Daft Punk", "Discovery", 2001, "Daft Punk - Discovery - 12 - Veridis Quo.flac"), true);
  assert.equal(accepted("Daft Punk", "Discovery", 2001, "Daft Punk - Discovery [2/14] - \"02-aerodynamic.flac\" yEnc"), true);
  for (const same of [
    "Album [2 Bonus Tracks]", "Album 2 Bonus", "Album 3 bonus tracks", "Album (2 Disk Set)", "Album 2 Disks", "Album 2 Disc",
    "Album 2CD", "Album 2 x CD", "Album 3 SACD", "Album 2LP", "Album 2 LP", "Album 2 Bonus Discs", "Album 2 Vinyl", "Album 2 Edition",
  ]) {
    assert.equal(accepted("Some Band", "Album", 1999, `Some Band - ${same} (1999) [FLAC]`), true, `${same} is not a sequel`);
  }
  assert.equal(accepted("Some Band", "Album", 1999, "Some Band - Album 2 (2003) [FLAC]"), false, "a real sequel stays rejected");
});

test("archive fallback: files with no title words and a format duplicate set do not contradict the album", () => {
  const album = sampleDiscoveryAlbum();
  const t = album.tracks.map((x) => x.title);
  const cand: SourceCandidate = { title: "Daft Punk - Discovery (2001) [FLAC]", nzbUrl: "https://althub.test/api?t=get&id=12", indexer: "altHUB", size: 400_000_000 };
  const served = (names: string[]) => {
    const resolver = resolverFor(album, (q) => {
      if (q.kind === "indexer_search") return { candidates: [cand] };
      if (q.kind === "release_files") {
        return { candidates: [{ ...q.candidate!, files: [...names.map((path, index) => ({ index, path, size: 30_000_000 })), { index: names.length, path: "dp.part01.rar", size: 20_000_000 }] }] };
      }
      if (q.kind === "usenet_check") return { candidates: [{ nzbUrl: q.nzbUrl, usenetCheck: { available: true, checked: 4, missing: 0 } }] };
      return { candidates: [] };
    });
    let res = resolver.resolve({ item: trackItemFor(album, 0) });
    for (let i = 0; i < 6 && res.pending; i++) res = resolver.resolve({ item: trackItemFor(album, 0) });
    return res.sources.length;
  };
  for (const names of [
    ["01.flac", "02.flac", "03.flac"],
    ["Track 01.flac", "Track 02.flac", "Track 03.flac"],
    ["01 - .flac", "02 - .flac", "03 - .flac"],
  ]) assert.equal(served(names), 1, `untitled files ${names[0]} say nothing against the album`);
  // The album twice, a FLAC folder and an MP3 folder with the same names: one set.
  assert.equal(served([...t.map((x, i) => `flac/${pad2(i + 1)} - ${x}.flac`), ...t.map((x, i) => `mp3/${pad2(i + 1)} - ${x}.mp3`)]), 1);
});

test("an oversized hi-res pack ranks below a normal-size copy, and is still accepted", () => {
  // System of a Down shape: 24-bit LP rip of 2.1 GB (ratio ~6.8) against a 323 MB CD FLAC.
  const album = { artistName: "System of a Down", title: "Toxicity", year: 2001, releaseType: "album" as const, durationSec: 2800 };
  const expected = (album.durationSec * 950 * 1000) / 8;
  const score = (title: string, size: number, a: Record<string, unknown> = {}) =>
    preScoreAlbumCandidate({ title, nzbUrl: "https://x.test/1", indexer: "x", size }, { ...album, ...a }, "flac_preferred");
  const lp = score("System of a Down - Toxicity (2001) [24-96 FLAC]", Math.round(expected * 6.8));
  const cd = score("System of a Down - Toxicity (2001) FLAC", 323_000_000);
  assert.equal(lp.accepted, true, lp.reasons.join(", "));
  assert.equal(cd.accepted, true, cd.reasons.join(", "));
  // 24-bit bonus: 105 vs 100 points at 0.45 = 2.25 before the penalty; penalty round((6.8-3)*4) = 15.
  const bonus = (105 - 100) * 0.45;
  assert.ok(Math.abs(lp.score - (cd.score + bonus - 15)) < 1e-9, `lp ${lp.score} cd ${cd.score}`);
  assert.ok(cd.score > lp.score, `cd ${cd.score} lp ${lp.score}`);
  assert.ok(lp.reasons.includes("oversized for the album (slow to list)"));
  assert.ok(!cd.reasons.includes("oversized for the album (slow to list)"));
  // The penalty is capped at 20: ratio 8.9 gives 20, not 24.
  const big = score("System of a Down - Toxicity (2001) [24-96 FLAC]", Math.round(expected * 8.9));
  const sameSize = score("System of a Down - Toxicity (2001) [24-96 FLAC]", Math.round(expected * 3));
  assert.ok(Math.abs(sameSize.score - big.score - 20) < 1e-9);
  // 24/96 at ratio 2.8: no penalty.
  const normal = score("System of a Down - Toxicity (2001) [24-96 FLAC]", Math.round(expected * 2.8));
  assert.ok(!normal.reasons.includes("oversized for the album (slow to list)"));
  // One-track request and a box edition: no penalty.
  const one = score("System of a Down - Toxicity (2001) [24-96 FLAC]", Math.round(expected * 6.8), { recording: true });
  assert.ok(!one.reasons.includes("oversized for the album (slow to list)"));
  const box = score("System of a Down - Toxicity (2001) [24-96 FLAC] Box Set", Math.round(expected * 6.8));
  assert.ok(!box.reasons.includes("oversized for the album (slow to list)"), box.reasons.join(", "));
  // The ranked debug line lists the penalised pack below the CD.
  const line = formatRankedCandidates("al-1", "album", [
    { title: "CD", indexer: "x", size: 323_000_000, score: cd.score },
    { title: "LP", indexer: "x", size: Math.round(expected * 6.8), score: lp.score },
  ])!;
  assert.match(line, /1\. "CD".*; 2\. "LP"/);
});

test("a cover release that names the artist after 'sings/plays/songs of/tribute to' is not that artist's release", () => {
  const song = { artistName: "The Beatles", title: "Come Together", year: 1969, releaseType: "single" as const, durationSec: 259, recording: true, lenient: true };
  const album = { artistName: "The Beatles", title: "Abbey Road", year: 1969, releaseType: "album" as const, durationSec: 2820 };
  const accepts = (title: string, a: typeof song | typeof album) =>
    preScoreAlbumCandidate({ title, nzbUrl: "https://x.test/1", indexer: "x" }, a, "flac_preferred").accepted;

  for (const cover of [
    "Roberta Flack Sings The Beatles",
    "Let It Be Roberta (Roberta Flack Sings The Beatles)",
    "Some Band Plays The Beatles [FLAC]",
    "Songs of The Beatles (2004) FLAC",
    "Song of The Beatles FLAC",
    "A Tribute to The Beatles FLAC",
    "Jazz Orchestra Performs The Beatles FLAC",
    "The Music of The Beatles FLAC",
  ]) {
    assert.equal(accepts(cover, song), false, `song: ${cover}`);
    assert.equal(accepts(cover, album), false, `album: ${cover}`);
  }
  for (const real of [
    "The Beatles - Abbey Road [FLAC]",
    "Beatles, The - Abbey Road (1969) FLAC",
    "Abbey Road - The Beatles FLAC",
  ]) {
    assert.equal(accepts(real, album), true, `album: ${real}`);
  }
  const one = { artistName: "The Beatles", title: "1 (2015 Remaster)", year: 2015, releaseType: "album" as const, durationSec: 4800 };
  assert.equal(accepts("The Beatles - Come Together (1969) FLAC", song), true);
  assert.equal(accepts("The Beatles - 1 (2015 Remaster) FLAC", one), true);
});

test("a cover phrase rejects only when the requested artist is the one covered", () => {
  const song = (artistName: string, title: string) => ({ artistName, title, year: 2000, releaseType: "single" as const, durationSec: 240, recording: true, lenient: true });
  const album = (artistName: string, title: string) => ({ artistName, title, year: 2000, releaseType: "album" as const, durationSec: 2400 });
  const accepts = (title: string, a: ReturnType<typeof song> | ReturnType<typeof album>) =>
    preScoreAlbumCandidate({ title, nzbUrl: "https://x.test/1", indexer: "x" }, a, "flac_preferred").accepted;

  for (const [rel, a] of [
    ["Nina Simone - Nina Simone Sings the Blues [FLAC]", song("Nina Simone", "Do I Move You?")],
    ["Nina Simone - Nina Simone Sings the Blues [FLAC]", album("Nina Simone", "Nina Simone Sings the Blues")],
    ["Ella Fitzgerald Sings the Cole Porter Song Book FLAC", song("Ella Fitzgerald", "Anything Goes")],
    ["Ella Fitzgerald Sings the Cole Porter Song Book FLAC", album("Ella Fitzgerald", "Ella Fitzgerald Sings the Cole Porter Song Book")],
    ["Johnny Cash Sings the Ballads of the True West FLAC", song("Johnny Cash", "Ballads of the True West")],
    ["Johnny Cash Sings the Ballads of the True West FLAC", album("Johnny Cash", "Ballads of the True West")],
    ["Frank Sinatra Sings the Select Cole Porter FLAC", song("Frank Sinatra", "Night and Day")],
    ["Bobby Darin Sings the Ray Charles Songbook FLAC", song("Bobby Darin", "Georgia on My Mind")],
    ["Bobby Darin Sings the Ray Charles Songbook FLAC", album("Bobby Darin", "Bobby Darin Sings the Ray Charles Songbook")],
    ["Ray Charles - Modern Sounds in Country and Western Music FLAC", album("Ray Charles", "Modern Sounds in Country and Western Music")],
    ["Billie Holiday - Lady Sings The Blues (2007) FLAC", album("Billie Holiday", "Lady Sings The Blues")],
    ["Billie Holiday - Lady Sings The Blues (2007) FLAC", song("Billie Holiday", "Strange Fruit")],
  ] as const) {
    assert.equal(accepts(rel, a), true, `${a.artistName} / ${a.title}: ${rel}`);
  }
  for (const [rel, a] of [
    ["Bobby Darin Sings the Ray Charles Songbook FLAC", song("Ray Charles", "Georgia on My Mind")],
    ["Bobby Darin Sings the Ray Charles Songbook FLAC", album("Ray Charles", "Genius of Ray Charles")],
    ["Roberta Flack Sings Beatles FLAC", song("The Beatles", "Come Together")],
    ["Songs of The Beatles (2004) FLAC", song("The Beatles", "Help!")],
  ] as const) {
    assert.equal(accepts(rel, a), false, `${a.artistName} / ${a.title}: ${rel}`);
  }
});

test("a cover phrase names the artist only when the artist ends there (word bound and what follows)", () => {
  const album = (artistName: string) => ({ artistName, title: "Some Album", year: 2000, releaseType: "single" as const, durationSec: 240, recording: true, lenient: true });
  const accepts = (title: string, artist: string) =>
    preScoreAlbumCandidate({ title, nzbUrl: "https://x.test/1", indexer: "x" }, album(artist), "flac_preferred").accepted;
  for (const [rel, artist] of [
    ["Roberta Flack Sings The Beatles", "The Beatles"],
    ["X Plays The Beatles", "The Beatles"],
    ["X Sings Beatles", "The Beatles"],
    ["Bobby Darin Sings the Ray Charles Songbook", "Ray Charles"],
    ["X Sings Queen", "Queen"],
    ["X Plays Queen - Greatest Hits", "Queen"],
    ["X Sings The Beatles Vol. 2", "The Beatles"],
  ] as const) assert.equal(accepts(rel, artist), false, rel);
  for (const [rel, artist] of [
    ["Roberta Flack Sings Love Songs", "Love"],
    ["X Sings Queen of Soul", "Queen"],
    ["X Sings Yes Please", "Yes"],
    ["X Sings Lovely Day", "Love"],
    ["Nina Simone Sings the Blues", "Nina Simone"],
    ["Ella Fitzgerald Sings the Cole Porter Song Book", "Ella Fitzgerald"],
    ["Bobby Darin Sings the Ray Charles Songbook", "Bobby Darin"],
    ["Billie Holiday - Lady Sings The Blues", "Billie Holiday"],
  ] as const) assert.equal(accepts(rel, artist), true, rel);
});

test("the cover phrases do not reject an album whose own title holds them", () => {
  const album = { artistName: "Billie Holiday", title: "Lady Sings The Blues", year: 1956, releaseType: "album" as const, durationSec: 2400 };
  const r = preScoreAlbumCandidate({ title: "Billie Holiday - Lady Sings The Blues (2007) FLAC", nzbUrl: "https://x.test/1", indexer: "x" }, album, "flac_preferred");
  assert.equal(r.accepted, true, r.reasons.join(", "));
});

test("a cover release already in the album record (saved before the cover check) is never served", () => {
  const { album, item, h, put } = excludeFastHarness(false, "12s");
  put([
    verifiedFor(album, "Test Band - Greatest Hits [FLAC]", { all: true }),
    verifiedFor(album, "Other Singer - 2012 Covers (Other Singer Sings Test Band) - - 01 Hit Song 1 .flac", { all: true, kind: "plugin", score: 90 }),
  ]);
  const ids = h.play(item).sources.map((s) => s.id);
  assert.deepEqual(ids, ["nzb:https://nzb.test/Test Band - Greatest Hits [FLAC]"], h.logs.join("\n"));
});
