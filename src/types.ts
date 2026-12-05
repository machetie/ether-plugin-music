// Core types for Ether's Music content plugin.

export interface EtherRequest {
  method: string;
  path: string;
  query?: Record<string, string | string[]>;
  headers?: Record<string, string>;
  body?: unknown;
  settings?: Record<string, unknown>;
}

export interface EtherResponse {
  status: number;
  headers?: Record<string, string>;
  body?: unknown;
  /** Frontend adapters: Ether serves this playable item's bytes itself. */
  media?: { itemRef: string; partIndex?: number; source?: string };
  /** Frontend adapters: Ether serves this item's stored artwork itself. */
  art?: { itemRef: string; role?: string };
}

export interface KindArtRef {
  role: "poster" | "backdrop" | "thumb" | "logo" | string;
  url: string;
  width?: number;
  height?: number;
}

export interface KindItem {
  id: string;
  level: "artist" | "album" | "track" | "concert" | "playlist";
  /** A playlist's ordered members (external ids of tracks). */
  members?: string[];
  parentId?: string;
  index?: number;
  title: string;
  sortTitle?: string;
  summary?: string;
  year?: number;
  released?: number;
  rating?: number;
  playable?: boolean;
  childCount?: number;
  leafCount?: number;
  art?: KindArtRef[];
  fields?: Record<string, unknown>;
  hints?: Record<string, unknown>;
  /** The recording this item is a copy of ("isrc:<ISRC>"), the same on every release. */
  recording?: string;
  etag?: string;
}

export interface KindBrowseRequest {
  parentId?: string;
  level?: string;
  cursor?: string;
  limit?: number;
  sort?: string;
  desc?: boolean;
  facets?: Record<string, string[]>;
  query?: string;
}

export interface KindPage {
  items: KindItem[];
  nextCursor?: string;
  total?: number;
}

export interface KindChangePage {
  upserts?: KindItem[];
  deletes?: string[];
  nextCursor?: string;
  complete: boolean;
}

export interface KindExpandRequest {
  facet?: string;
  value?: string;
  valueId?: number;
  parentId?: string;
  level?: string;
  cursor?: string;
}

export interface KindExpandResponse {
  items?: KindItem[];
  cursor?: string;
  nextCursor?: string;
  job?: string;
}

export interface ReleaseMember {
  index: number;
  path: string;
  size: number;
  stored?: boolean;
}

export interface ReleaseFile {
  index: number;
  path: string;
  size: number;
  sizeApproximate?: boolean;
  members?: ReleaseMember[];
}

export interface UsenetCheckResult {
  available: boolean;
  checked: number;
  missing: number;
  cached?: boolean;
  playbackFailed?: boolean;
  reason?: string;
  checkedAt?: number;
}

export interface SourceCandidate {
  infoHash?: string;
  magnet?: string;
  nzbUrl?: string;
  fileIndex?: number;
  title?: string;
  size?: number;
  seeders?: number;
  cached?: boolean;
  indexer?: string;
  indexerId?: string;
  score?: number;
  resolution?: number;
  source?: string;
  codec?: string;
  files?: ReleaseFile[];
  usenetCheck?: UsenetCheckResult;
  /** A release a source plugin answered a category search with: no hash, magnet or NZB. */
  pluginRelease?: { plugin: string; id: string };
}

export interface SourceQuery {
  kind: "indexer_search" | "indexers" | "debrid_check" | "debrid_acquire" | "release_files" | "usenet_check";
  query?: string;
  category?: string;
  profile?: string;
  firstResults?: boolean;
  settleMs?: number;
  timeoutMs?: number;
  minResults?: number;
  /** indexer_search only: indexer ids or names left out of this search. */
  skipIndexers?: string[];
  /** release_files: start the listing and answer at once (`started` in the answer); a later normal call joins it. */
  detach?: boolean;
  /** release_files (Usenet): skip the host's content probe; sizes of the answer are approximate. */
  skipProbe?: boolean;
  infoHashes?: string[];
  infoHash?: string;
  magnet?: string;
  torrentUrl?: string;
  nzbUrl?: string;
  candidate?: SourceCandidate;
}

export interface TrackHint {
  disc?: number;
  number?: number;
  title?: string;
}

export interface ReleaseHint {
  fileIndex?: number;
  nzbUrl?: string;
  magnet?: string;
  infoHash?: string;
  torrentUrl?: string;
  candidate?: SourceCandidate;
  file?: string;
  fileHint?: string;
  track?: TrackHint;
  passwordSecret?: string;
  cachedOnly?: boolean;
}

export interface PlayableSource {
  id: string;
  label?: string;
  pattern: "release" | "range" | "direct" | "download" | "container" | "file";
  mime: string;
  size?: number;
  durationSec?: number;
  /**
   * With a positive value and `durationSec`, the host reads the file's real running time on open
   * and refuses the source as wrong content when it differs by more than this many seconds.
   */
  durationToleranceSec?: number;
  url?: string;
  headers?: Record<string, string>;
  release?: ReleaseHint;
  /**
   * Set (true) only on a source whose own quality tier is lossy while `lossyUpgrade` is on and a lossless copy
   * may still be found: the host may ask again later. Absent otherwise (never sent as false).
   */
  provisional?: boolean;
}

export interface KindResolveRequest {
  libraryKey?: string;
  item: KindItem;
  partIndex?: number;
  client?: {
    exclude?: string[];
    /** true: the call is an upgrade ask (the host looking for a lossless copy after a provisional answer). */
    upgrade?: boolean;
    [key: string]: unknown;
  };
}

export interface KindResolveResponse {
  pending?: boolean;
  retryInMs?: number;
  job?: string;
  sources: PlayableSource[];
  ttlSec?: number;
}

export interface KindMatchRequest {
  item: KindItem;
  candidates: SourceCandidate[];
  settings?: Record<string, unknown>;
}

export interface KindMatchScore {
  candidateRef: string;
  score: number;
  reasons?: string[];
}

export interface HttpFetchRequest {
  method?: string;
  url: string;
  headers?: Record<string, string>;
  body?: string;
  timeoutMs?: number;
}

export interface HttpFetchResponse {
  status: number;
  headers?: Record<string, string>;
  body: string;
}

export interface HostEnv {
  now: () => number;
  log: (...args: unknown[]) => void;
  kv: {
    get: (key: string) => string | null;
    put: (key: string, value: string) => void;
    delete: (key: string) => void;
    list: (prefix?: string) => string[];
    /** The host's running tally of this plugin's store (one row read), when the host has it. */
    usage?: () => { bytes: number; keys: number; quotaBytes: number; quotaKeys: number };
  };
  http: {
    fetch: (req: HttpFetchRequest) => HttpFetchResponse;
    /** Concurrent GETs on the host (v0.3.18+); absent on older hosts and in test fakes. Answers keep input order. */
    fetchMany?: (
      reqs: HttpFetchRequest[],
      opts?: { concurrency?: number }
    ) => Array<HttpFetchResponse | { error: { code: string; message: string } }>;
  };
  settings: {
    get: () => Record<string, unknown>;
  };
  /** The effective limits of the current host call (ether.runtime.limits). `deadline` is a Go duration string such as "12s"
   * (a number is read as ms). Absent in older hosts and test fakes: the resolver then assumes a 5 s call. */
  runtime?: { limits: () => { deadline?: number | string; unitBudget?: number } };
  /** Read-back of this plugin's own stored items (host service kinds.items, capability catalog_provider). Absent in
   * older test fakes; the code that needs it then sends nothing (src/host-holds.ts). */
  kinds?: {
    items: (kind: string, cursor: string, limit: number) => { items?: Array<{ id: string; level?: string; parentId?: string; leafCount?: number; childCount?: number; fields?: Record<string, unknown>; hints?: Record<string, unknown> }> | null; nextCursor?: string };
  };
  sources: {
    resolve: (q: SourceQuery) => {
      candidates?: SourceCandidate[];
      /** The host's verdict: every indexer it asked has answered or been skipped. */
      done?: boolean;
      /** release_files with detach: the host started (or joined) the listing and answered at once. */
      started?: boolean;
      /** release_files with skipProbe: the probe was skipped (file sizes are approximate). */
      probeSkipped?: boolean;
      /** Indexers still searching in the background (early-returning indexer_search). */
      pending?: Array<{ indexerId?: string; indexer?: string }>;
      /** Per-indexer outcome: answered, pending, timed_out, skipped or error. */
      indexers?: Array<{ indexerId?: string; indexer?: string; status?: string; results?: number; ms?: number; kind?: string; reason?: string; error?: string }>;
    };
  };
}

export type QualityPreference = "flac_preferred" | "lossless_only" | "high_bitrate";
export type VideoQualityPreference = "uhd_preferred" | "1080p_preferred" | "balanced";
export type CuratedSize = "compact" | "standard" | "large";
/** Every release type the plugin can emit: each must be in the manifest's releaseType enum (the host refuses a batch otherwise). */
export const RELEASE_TYPES = ["album", "ep", "single", "live", "compilation", "soundtrack", "remix", "other"] as const;
export type ReleaseType = (typeof RELEASE_TYPES)[number];

export interface PluginSettings {
  qualityPreference: QualityPreference;
  newznabCategories: string;
  videoQualityPreference: VideoQualityPreference;
  concertNewznabCategories: string;
  curatedSize: CuratedSize;
  enrichMusicBrainz: boolean;
  /** Country charts to offer: names or ISO codes, "all" or "none". */
  chartCountries: string;
  /** /resolve call budget: "deadline" (default) derives it from the host's call deadline, "legacy" keeps the 5 s-era numbers. */
  resolverBudget?: "deadline" | "legacy";
  /** Long operations (file listings, fetches) one /resolve call may start when the deadline allows (1-4, default 2). */
  resolverProbesPerCall?: number;
  /** Worst-case ms assumed for one file listing when deciding whether it still fits in the call (default 5000). */
  resolverProbeWorstMs?: number;
  /** Seconds an album search that found no candidate at all is remembered as "nothing" (30 to 1800, default 1800 = 30 min). */
  emptyMemorySec?: number;
  /** "fast": a verified single-song copy answers without waiting ALBUM_VERDICT_WAIT_MS for the album's verdict. Default "strict". */
  holdSongCopy?: "strict" | "fast";
  /** "fast": a verified weak partial copy (archive member, under 60% of the album) answers at once. Default "strict". */
  holdWeakCopy?: "strict" | "fast";
  /** "fast": the usenet_check of an accepted copy runs in the same call when the hard budget allows. Default "strict". */
  checkInSameCall?: "strict" | "fast";
  /** "skip": file listings ask the host to skip its content probe (sizes come back approximate). Default "auto" (never asks). */
  listingProbe?: "auto" | "skip";
  /** 1 to 3: with more than 1, the next candidates' listings are started detached beside the one being listed. Default 1 (off). */
  resolverParallelListings?: number;
  /** false: posts named like a single file (.par2, .sfv, ...) are not ranked last, and releases found unplayable are not remembered. Default on. */
  skipNonAlbumPosts?: boolean;
  /** "on" (default): Usenet posts that are one part of a larger post (`[3/37] - "..."`) or far too small for the album are ranked after every other candidate (album query only). */
  demoteTrackPosts?: "off" | "on";
  /** 900 to 4000, default 3000: how long a play's first album search waits for the first Usenet answer (ms). 900 is the earlier behaviour. */
  firstSearchWaitMs?: number;
  /** false: after the host refuses a copy and no other copy is listed, the answer is empty (the album's next ranked candidate is not listed). Default on. */
  listNextAfterRefusal?: boolean;
  /** 0 to 10, default 5: the duration tolerance of a file in the matched album release whose name carries the requested track number and title is at least this percent of the track's length. 0 turns it off. */
  exactMatchTolPct?: number;
  /** false: the album record's answer is not widened with a copy from a second source, and a copy the host refused stays in the record for its track. Default on. */
  secondCopyFromOtherSource?: boolean;
  /** 0 or 5000 to 25000, default 15000: a play with no accepted copy after this many ms gets one rescue (single-track queries, the track-match gate, no holds). 0 turns it off. */
  firstPressRescueMs?: number;
  /** false: no usenet_check is started beside a Usenet listing. Default on. */
  checkBesideListing?: boolean;
  /** 0 or 500 to 5000, default 2500: a Usenet listing still running after this many ms gets a usenet_check in the same call; a dead release is dropped and the next one listed. 0 = no early check (the listing is waited for as before). */
  earlyCheckMs?: number;
  /** "on" (default): the usenet_check after the match names the wanted track's file when the listing mapped one; a hole in that file drops the release for that track only. "off" = the whole release is checked as before. */
  checkWantedFile?: "off" | "on";
  /** U6: 0 (default) = off; else the next ranked Usenet candidate starts detached once the leading listing was still running after this many ms (500 to 10000). */
  secondListingAfterMs?: number;
  /** "on": the host's album-open call (prewarm route) resolves the album in the background. Default "off". */
  prewarmOnOpen?: "off" | "on";
  /** "on" (default): in the first call of a play, a plugin copy of a fast-opening source is listed and may answer while a slow Usenet listing is still running. "off" = the Usenet listing is waited for as before. */
  pluginCopyFirstCall?: "off" | "on";
  /** Comma-separated plugin ids whose copies take part in pluginCopyFirstCall (default community.slsksource,community.easynews-music; RuSource is not in it). */
  pluginCopyFirstCallSources?: string;
  /** "on": a lossy source is marked `provisional` in the answer while a lossless copy may still be found. Default "off" (nothing changes). */
  lossyUpgrade?: "off" | "on";
  /** 1 to 6, default 4: how many upgrade tries an album gets before its lossy sources stop being marked provisional. */
  lossyUpgradeTries?: number;
}

export interface CanonicalTrack {
  id: string;
  deezerTrackId: number;
  title: string;
  disc: number;
  trackNumber: number;
  durationSec: number;
  explicit: boolean;
  isrc?: string;
  rank?: number;
  artistName: string;
  featuredArtists?: string[];
}

export interface CanonicalAlbum {
  id: string;
  deezerAlbumId: number;
  artistId: string;
  deezerArtistId: number;
  artistName: string;
  title: string;
  releaseDate: string;
  year: number;
  releaseType: ReleaseType;
  genres: string[];
  label: string;
  upc?: string;
  fans: number;
  durationSec: number;
  trackCount: number;
  discCount: number;
  coverXL: string;
  coverBig: string;
  releaseGroupMbid?: string;
  releaseMbid?: string;
  artistMbid?: string;
  /** MusicBrainz answered "no such release group" for this album: it is not asked again while this copy lives. */
  mbChecked?: boolean;
  curation: string[];
  tracks: CanonicalTrack[];
  /** Set when this "album" is one song looked for on another release that carries it (a single,
   * a compilation): only that song must be found, among the release's own track count. */
  recordingTarget?: { releaseTrackCount: number };
}

export interface TrackFileMapping {
  fileIndex?: number;
  file?: string;
  fileHint?: string;
  track?: TrackHint;
  isArchiveMember?: boolean;
  size: number;
  /** size comes from a probe-less listing: an estimate, not to be stored or compared as exact. */
  sizeApproximate?: boolean;
  mime: string;
  confidence: number;
}

export interface VerifiedAlbumRelease {
  releaseId: string;
  sourceKind: "usenet" | "debrid" | "plugin";
  qualityTier: "flac24" | "flac" | "lossless" | "lossy_high" | "lossy";
  codec: string;
  mime: string;
  label: string;
  score: number;
  candidate: SourceCandidate;
  isArchiveFallback?: boolean;
  /** lossyUpgrade on: the release's usenet_check passed (only then may a Usenet FLAC lead over a lossy copy). */
  checkedOk?: boolean;
  /**
   * True when the torrent was not confirmed cached by bulk debrid_check (e.g.
   * Real-Debrid / AllDebrid / Debrid-Link, which do not support CheckCached)
   * and relies on Ether's acquire-time cache check + release.track selection.
   */
  isUnconfirmedDebridFallback?: boolean;
  /**
   * True when the release serves only some of the album's tracks (`tracks` lists them): another
   * edition, one album of a box set, a single, a soundtrack holding the song.
   */
  partial?: boolean;
  /** Found by the song's own query, not by the album's search: listed after the album's releases of the same kind. */
  viaSong?: boolean;
  /** Map from canonical track ID (e.g. "tr-3135553") -> matched file in release. */
  tracks: Record<string, TrackFileMapping>;
}

export interface CachedAlbumResolution {
  albumId: string;
  resolvedAt: number;
  expiresAt: number;
  releases: VerifiedAlbumRelease[];
  negative?: boolean;
  /** Every release of the shortlist was listed: a track none of `releases` serves has no copy here. */
  exhausted?: boolean;
  /** Refs of the candidates already listed, so a later search for another track skips them. */
  probedRefs?: string[];
  /** How often the search went on for a track the cached releases did not serve. */
  resumes?: number;
  /** An unverified Usenet archive kept beside a peer-to-peer release: offered after the others, never counted as serving a track. */
  usenetExtra?: VerifiedAlbumRelease;
  /** Found by a search that left some sources out (a background job): a play that needs more searches everything. */
  filtered?: boolean;
  /** The last search behind this record had indexers still running, timed out or failed: it is not a verdict. */
  searchIncomplete?: boolean;
  /** The exclude set (sorted, joined) the record was resolved under; "" or absent: none. */
  excludedSig?: string;
  /** No lossless release yet and the search not exhausted: a press from this time on resumes it, looking for one. */
  upgradeAt?: number;
  /** The listing and match of a candidate whose check an upgrade press put off: the next press starts with it. */
  /** The shortlist an upgrade press left unprobed (compact candidates, ranked): the next press probes the next one without searching. */
  upgradeQueue?: Array<{ cand: SourceCandidate; score: number; volume?: boolean }>;
  upgradeListed?: { ref: string; files: ReleaseFile[]; cached: boolean; match?: unknown };
  /** The search behind a negative record ran to completion (host `done`, every searchable indexer answered): only then is the miss a verdict. */
  completedSearch?: boolean;
}

export interface VerifiedConcertRelease {
  releaseId: string;
  sourceKind: "usenet" | "debrid" | "plugin";
  qualityTier: "uhd" | "1080p" | "720p" | "sd";
  codec: string;
  mime: string;
  label: string;
  score: number;
  candidate: SourceCandidate;
  isArchiveFallback?: boolean;
  isUnconfirmedDebridFallback?: boolean;
  isArchiveMember?: boolean;
  fileIndex?: number;
  file?: string;
  fileHint?: string;
  size: number;
}

export interface CachedConcertResolution {
  concertId: string;
  resolvedAt: number;
  expiresAt: number;
  releases: VerifiedConcertRelease[];
  negative?: boolean;
  completedSearch?: boolean;
}

export interface LyricsResult {
  syncedLyrics?: string;
  plainLyrics?: string;
  instrumental?: boolean;
  source: "lrclib";
}

/** One track of a playlist being imported (POST /ether/v1/kinds/{kind}/import and /identify). */
export interface ImportTrack {
  title: string;
  artist: string;
  album?: string;
  isrc?: string;
  durationSec?: number;
}
