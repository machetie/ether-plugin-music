import type {
  CanonicalAlbum,
  CanonicalTrack,
  HostEnv,
  KindArtRef,
  KindBrowseRequest,
  KindChangePage,
  KindExpandRequest,
  KindExpandResponse,
  KindItem,
  KindPage,
  PluginSettings,
  ReleaseType,
  ImportTrack,
} from "./types.ts";
import { KVCache, HOUR_MS, DAY_MS, rethrowHostFault } from "./kv.ts";
import {
  DeezerClient,
  RateLimitError,
  type DeezerSpec,
  type DeezerAlbumDetail,
  type DeezerAlbumSummary,
  type DeezerArtist,
  type DeezerTrack,
} from "./deezer.ts";
import { MusicBrainzClient } from "./musicbrainz.ts";
import { UNRELEASED_SEED } from "./unreleased-seed.ts";
import { HostLookup, type HeldRow } from "./host-holds.ts";
import { STALE_CHARTING_ALBUMS } from "./charting-stale-seed.ts";
import { DEFAULT_CHART_COUNTRIES, parseChartCountriesEx, type ChartCountry } from "./charts.ts";
import { GENRE_CHARTS, GENRE_TO_DEEZER_ID, ICONIC_ARTISTS, DECADE_QUERIES } from "./curated.ts";
import {
  CURATED_CONCERTS,
  buildConcertItem,
  getCuratedConcertArtistSeeds,
  getCuratedConcertById,
  getCuratedConcertsForArtist,
  searchCuratedConcerts,
  searchLiveConcerts,
  type CuratedConcert,
} from "./concerts.ts";
import {
  canonicalizeGenre,
  classifyReleaseType,
  computeAlbumOrderIndex,
  decadeOfYear,
  extractFeaturedFromTitle,
  formatCount,
  formatDuration,
  isDerivativeAlbumEdition,
  isReissueEdition,
  isRemixOrBSideEdition,
  isTributeOrNoveltyRelease,
  normalizeText,
  parseReleaseDate,
  popularityToRating,
  stripEditionSuffix,
  stripFeaturing,
  textSimilarity,
} from "./normalize.ts";

interface ArtistSeedEntry {
  deezerId: number;
  name: string;
  pictureXL: string;
  pictureBig: string;
  fans: number;
  nbAlbum: number;
  genres: string[];
  curation: string[];
  chartAlbumIds: number[];
  newReleaseAlbumIds: number[];
  classic: boolean;
  hasConcert?: boolean;
  era: string;
  chartBonus: number;
  latestReleaseSec: number;
  latestYear: number;
}

interface CuratedSeedPlan {
  builtAt: number;
  bucket: string;
  artists: ArtistSeedEntry[];
}

export interface AlbumLoadOptions {
  artistGenres?: string[];
  extraCuration?: string[];
  isClassicArtist?: boolean;
  allowMusicBrainz?: boolean;
  requireTrackDetails?: boolean;
  timeoutMs?: number;
}

/** A canonical album plus load markers (kept out of types.ts; both are optional). */
export type LoadedAlbum = CanonicalAlbum & {
  /** Built from a partial answer (track list not fetched); never cached. Treat as inconclusive. */
  incomplete?: boolean;
  /** An expired cached copy served because the refresh failed. */
  stale?: boolean;
};

export interface AlbumLoadResult {
  album: LoadedAlbum | null;
  status: "ok" | "stale" | "not_found" | "failed";
}

export function artistExternalId(deezerId: number): string {
  return `ar-${deezerId}`;
}

export function albumExternalId(deezerId: number): string {
  return `al-${deezerId}`;
}

export function trackExternalId(deezerId: number): string {
  return `tr-${deezerId}`;
}

export function parseNumericId(extId: string, prefix: string): number {
  if (!extId.startsWith(prefix)) return 0;
  const n = Number(extId.slice(prefix.length));
  return Number.isInteger(n) && n > 0 ? n : 0;
}

function sizeCaps(size: PluginSettings["curatedSize"]): {
  artistLimit: number;
  albumsPerArtist: number;
  genreChartCount: number;
  chartArtistLimit: number;
} {
  switch (size) {
    case "compact":
      return { artistLimit: 76, albumsPerArtist: 2, genreChartCount: 7, chartArtistLimit: 15 };
    case "large":
      return { artistLimit: 140, albumsPerArtist: 5, genreChartCount: GENRE_CHARTS.length, chartArtistLimit: 32 };
    case "standard":
    default:
      return { artistLimit: 105, albumsPerArtist: 3, genreChartCount: 8, chartArtistLimit: 20 };
  }
}

function cleanArtUrl(url?: string): string {
  const s = String(url || "").trim();
  if (!s) return "";
  // Filter Deezer blank avatar/cover placeholders (double-slash hash or MD5 of empty string).
  if (/\/images\/(?:artist|cover)\/\//.test(s)) return "";
  if (s.includes("d41d8cd98f00b204e9800998ecf8427e")) return "";
  return s;
}

function makeArt(xl?: string, big?: string): KindArtRef[] {
  const art: KindArtRef[] = [];
  const cxl = cleanArtUrl(xl);
  const cbig = cleanArtUrl(big);
  const main = cxl || cbig || "";
  const thumb = cbig || cxl || "";
  if (main) {
    art.push({ role: "poster", url: main, width: 1000, height: 1000 });
    art.push({ role: "backdrop", url: main, width: 1000, height: 1000 });
  }
  if (thumb) {
    art.push({ role: "thumb", url: thumb, width: 500, height: 500 });
  }
  return art;
}

function uniqueStrings(list: Array<string | null | undefined>): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const s of list) {
    const clean = String(s || "").trim();
    if (clean && !seen.has(clean)) {
      seen.add(clean);
      out.push(clean);
    }
  }
  return out;
}

export const BACKFILL_QUEUE_KEY = "backfill:queue:v1";
export const BACKFILL_TRIED_KEY = "backfill:tried:v1";
export const MAX_BACKFILL_QUEUE = 200;
export const ARTIST_ART_KEY = "artist_art_v1:";
/** Editorial playlists the library offers, and how many of each one's songs. */
/** A track's recording identity: the same song on every release that carries it. */
export function recordingOf(isrc?: string): string | undefined {
  const code = (isrc || "").trim().toUpperCase().replace(/-/g, "");
  return /^[A-Z]{2}[A-Z0-9]{3}\d{7}$/.test(code) ? `isrc:${code}` : undefined;
}

export const PLAYLIST_PICKS = 10;
/** At most this many tracks are read from one imported link. */
const IMPORT_MAX_TRACKS = 500;
// Live search with parallel HTTP. Every batch timeout comes from one deadline (start + 1800 ms,
// the host waits about 2 s): a batch gets min(its cap, time left - margin) and is skipped when
// less than SEARCH_MIN_BATCH_MS remain. Worst case (every batch runs into its timeout), with the
// batches in this order: round 1 (cap 800) ends at 800; the artist-albums fallback (cap 600) at
// 1400; round 2 (cap 700, 1800-1400-50 = 350 left) at 1750; the track-page batch finds only 50 ms
// left and is skipped. Without the fallback: 800 + 700 = 1500, then the track-page batch gets
// 1800-1500-50 = 250 and ends at 1750. Either way the last request ends by 1750 ms; the only
// later work is cache reads, and the optional IMDb concert lookup (one request of 550 ms) starts
// only before 1150 ms, so it ends by 1700 ms.
const SEARCH_ROUND1_TIMEOUT_MS = 800;
const SEARCH_ROUND2_TIMEOUT_MS = 700;
const SEARCH_FALLBACK_TIMEOUT_MS = 600;
const SEARCH_DEADLINE_MS = 1800;
const SEARCH_BATCH_MARGIN_MS = 50;
const SEARCH_MIN_BATCH_MS = 250;
const SEARCH_ROUND2_MIN_USEFUL_MS = 550;
const SEARCH_CONCERT_LOOKUP_BEFORE_MS = 1150;
const SEARCH_BUDGET_MS = 1700;
/** Albums with more tracks than one /tracks page holds (second page = a sequential fetch). */
const SEARCH_MAX_ONE_PAGE_TRACKS = 100;
/** A namesake artist with fewer fans than this (and under 2% of the real hit's) loses "exact name first". */
const NAMESAKE_FAN_FLOOR = 25_000;
const NAMESAKE_FAN_RATIO = 0.02;
/** One /identify call stops starting new lookups after this long (its deadline is 10 s). */
const IDENTIFY_BUDGET_MS = 6500;

/** A Deezer track as an imported playlist entry. */
function importTrackOf(t: DeezerTrack): ImportTrack {
  return {
    title: t.title || "",
    artist: t.artist?.name || "",
    album: t.album?.title || undefined,
    isrc: t.isrc || undefined,
    durationSec: t.duration || undefined,
  };
}
export const PLAYLIST_MEMBERS = 50;
/** A country chart lists all of its (up to 100) songs, in chart order. */
export const CHART_MEMBERS = 100;
const PLAYLISTS_BUCKET_KEY = "playlists_bucket";
/** Where the chart refresh stopped: which picks it was walking and the next one to read. */
const PLAYLISTS_CURSOR_KEY = "playlists_cursor";
/** The country chart ids last offered (small control key, never evicted), for removals. */
const CHARTS_OFFERED_KEY = "kv:charts_offered:v1";
/** Removed charts whose delete was sent fewer than CHART_DELETE_SENDS times: [{ id, sent }]. */
const CHARTS_GONE_KEY = "kv:charts_gone:v1";
/** A delete is sent on this many /changes calls before it is forgotten, so one lost response does
 * not lose it. Deleting an id the host no longer has is a no-op (it selects by item ref). */
const CHART_DELETE_SENDS = 2;
/** The track ids a chart's last emission listed: one record per chart (at most 70 x 100 ids), in the
 * evictable provider class (dz:). Missing means "emit everything". */
const chartMembersKey = (playlistId: number) => `dz:chartmem:${playlistId}`;
/** The member ids a chart's last /changes response carried, not yet known to have been stored by the
 * host: { seq, members }. Promoted to the chartMembersKey record when a later call proves delivery
 * (see changes), dropped when that proof is missing. One per chart, evictable (dz:). */
const chartStageKey = (playlistId: number) => `dz:chartstage:${playlistId}`;
/** Counter behind the cursor suffix: `v6-<bucket>.<seq>`. Small control key, never evicted. */
const CHANGES_SEQ_KEY = "kv:changes_seq:v1";
/** Albums hidden from Ether until their release date: { [albumId]: HeldAlbum }. Small control key, never evicted. */
const UNRELEASED_HELD_KEY = "kv:unreleased_held:v1";
/** Set once the production seed (unreleased-seed.ts) was merged into the held map. */
const UNRELEASED_SEEDED_KEY = "kv:unreleased_seeded:v1";
const HELD_MAX = 500;
const STORED_ARTIST_ALBUMS_MAX = 60;
/** An album dated further ahead than this is not kept (the date is a placeholder). */
const HELD_MAX_AHEAD_SEC = 2 * 365 * 86400;
/** A hidden album's delete is sent on this many /changes calls (one lost response must not lose it). */
const HELD_DELETE_SENDS = 2;
const CHANGES_MAX_DELETES = 50;
/** Release day: albums brought back per /changes call, fetches per call, wall time of the fetches, and
 * how long a failing one is retried before it is dropped. */
const RELEASE_MAX_PER_CALL = 25;
/** A release-day upsert is sent on this many consecutive /changes calls (upserts are idempotent), then forgotten. */
const RELEASE_UPSERT_SENDS = 2;
const RELEASE_MAX_FETCHES = 5;
const RELEASE_FETCH_BUDGET_MS = 3_000;
const RELEASE_GIVE_UP_MS = 14 * DAY_MS;

/** An album kept out of Ether until `releaseSec`. `sent`: delete sends so far; `failSince`: the first failed release-day load. */
export interface HeldAlbum {
  releaseSec: number;
  parentId: string;
  sent?: number;
  failSince?: number;
  /** The last failed release-day load (ms): it is retried in a later 6 h bucket, not on every /changes call. */
  failAt?: number;
  /** The album title (for the twin check). */
  title?: string;
  /** false: delete only, never brought back on release day (undefined = true). */
  readd?: boolean;
  /** The readd flag was set by the seed or the twin rule and no later sighting changes it. */
  fixed?: boolean;
  /** Release-day upserts sent so far. */
  relSent?: number;
  /** Seen as a summary (track-less) record. */
  stub?: boolean;
}

/** Deezer editorial genres that get a "<Genre> playlists" row, in Home order (the label is also the playlist's `genres` value). */
export const PLAYLIST_GENRES: ReadonlyArray<{ label: string; id: number }> = [
  { label: "Pop", id: 132 },
  { label: "Hip-Hop", id: 116 },
  { label: "Rock", id: 152 },
  { label: "Dance", id: 113 },
  { label: "R&B", id: 165 },
  { label: "Alternative", id: 85 },
  { label: "Electronic", id: 106 },
  { label: "Metal", id: 464 },
  { label: "Jazz", id: 129 },
  { label: "Latin", id: 197 },
  { label: "Soul & Funk", id: 169 },
  { label: "Classical", id: 98 },
  { label: "Country & Folk", id: 466 },
  { label: "Reggae", id: 144 },
  // Added after the first 14 so the Home order and the fill order of those stay as they were (new genres fill last).
  { label: "Blues", id: 153 },
  { label: "Soundtracks", id: 173 },
  { label: "Afro", id: 2 },
];
/** The order genre lists are read and their playlists handed over (and filled): Metal first, then Home order. */
const GENRE_WORK_ORDER = [...PLAYLIST_GENRES.filter((g) => g.label === "Metal"), ...PLAYLIST_GENRES.filter((g) => g.label !== "Metal")];
/** How many of each genre's chart playlists are offered. */
export const GENRE_PLAYLIST_PICKS = 8;
/** The last good list of playlist ids per genre label (Deezer's own order): { [label]: number[] }. Small control key, never evicted. */
const GENRE_LISTS_KEY = "kv:genre_lists:v1";
/** When each genre's list was last read from Deezer (ms): { [label]: number }. The least recently read genre is read first. */
const GENRE_READS_KEY = "kv:genre_reads:v1";
/** Playlists offered with the "Genre Playlist" tag: { [playlistId]: { g: labels, sent?: clearing sends so far } }. Never evicted. */
const GENRE_OFFERED_KEY = "kv:genre_offered:v1";
/** A playlist that left every genre list is re-sent without its tag on this many passes. */
const GENRE_CLEAR_SENDS = 2;
/** The genre lists are read within this long per call; the rest keep their last good list. */
const GENRE_READ_BUDGET_MS = 6_000;
/** At most this many genre lists are fetched from Deezer per call (stored copies cost nothing). */
const GENRE_MAX_FETCHES = 6;

/** One playlist the library offers, and why: a country chart, a worldwide editorial pick and/or Deezer genre lists. */
export interface PlaylistPick {
  id: number;
  chart?: ChartCountry;
  /** Position of the chart among the owner's selected charts (1 = first). */
  chartPos?: number;
  editorial?: boolean;
  genres?: Array<{ label: string; pos: number }>;
  /** Offered with the genre tag before, in no list now: re-sent without it, never deleted. */
  orphan?: boolean;
}

/** No Deezer, MusicBrainz or host read starts later than this into a /changes call (one call-level deadline). */
const READ_DEADLINE_MS = 18_000;
/** Host read-back pages (kinds.items) per /changes call. */
const HOST_LOOKUP_MAX_CALLS = 1_500;
/** The fill queue: { pl: per playlist { p: priority, m: [trackId, albumId][], h: track ids the host holds, ha: when h was
 * started, at: last handed over }, al: per candidate album { p, t: member track ids the host lacks, since, sent?,
 * failSince? }, skip: track ids that cannot be filled, with when }. Control key, never evicted. */
const FILL_KEY = "kv:fill:v1";
interface FillState {
  pl: Record<string, { p: number; m: Array<[number, number]>; h: number[]; ha: number; at: number }>;
  al: Record<string, { p: number; t: number[]; since: number; sent?: number; failSince?: number }>;
  skip: Record<string, number>;
}
/** Members asked about per call, candidate albums asked about and warmed together, and per-call caps. */
const FILL_ASK_MAX = 600;
const FILL_BATCH = 6;
const FILL_MAX_LOADS = 40;
const FILL_MAX_SENDS_PER_CALL = 60;
/** An album is re-sent at most this many times while the host does not show its tracks (a lost response). */
const FILL_MAX_SENDS = 3;
/** Each fill read waits at most this long, and none starts with less than FILL_READ_ROOM_MS to the deadline. */
const FILL_READ_TIMEOUT_MS = 2_000;
const FILL_READ_ROOM_MS = 2_500;
/** A candidate whose reads keep failing is dropped unsent after this long; a skipped track is asked again after it. */
const FILL_GIVE_UP_MS = 14 * DAY_MS;
/** Positive host answers are trusted this long per playlist, then asked again. */
const FILL_HELD_RECHECK_MS = 7 * DAY_MS;
/** A playlist not handed over for this long leaves the queue (it is no longer offered). */
const FILL_PLAYLIST_TTL_MS = 3 * DAY_MS;
const FILL_QUEUE_MAX = 6_000;
/** The fill queue's share of a call, and of the response (the host takes up to 8 MiB). */
const FILL_BUDGET_MS = 10_000;
const FILL_BYTES_MAX = 2_500_000;

/** How many of Deezer's worldwide chart tracks set "Popular albums right now" and "Top songs". */
export const CHART_NOW_TRACKS = 100;
/** What the chart tags follow. Control key, never evicted. */
const CHART_NOW_KEY = "kv:chart_now:v1";
/** Set once the stale "Charting" tags of earlier builds (charting-stale-seed.ts) were queued for clearing. */
const CHARTING_CLEANED_KEY = "kv:charting_cleaned:v1";
/** Tag re-sends per entry and bucket while the host does not show the wanted state. */
const CHART_NOW_SENDS = 3;
/** The chart read of a bucket: albums and tracks on it (`done`: the host showed the tag this bucket, `n`: sends),
 * and what left it (`clear`, re-sent without the tag; never deleted). */
export interface ChartNowRec {
  bucket: string;
  albums: Record<string, { n?: number; done?: boolean }>;
  tracks: Record<string, { a: string; n?: number; done?: boolean }>;
  clear: Array<{ id: string; kind: "album" | "track"; a?: string; n?: number }>;
  failed?: { bucket: string; n: number };
}

/** A pick refused with rate-limit semantics (403, 429, quota) on this many calls in a row is
 * skipped for the pass instead of holding it up. */
/** A chart pass that skipped unreadable picks (a Deezer timeout now reads as one) is marked done for 3 h, not 12 h. */
const CHART_PARTIAL_RETRY_MS = 3 * HOUR_MS;
const CHART_PICK_MAX_FAILS = 2;

/** `v6-123.45` is bucket `v6-123`, response number 45; a plain `v6-123` (the browse probe, older
 * versions) is response number 0, which proves nothing. */
function splitCursor(since: string): { base: string; seq: number; numbered: boolean } {
  const m = /^(.*)\.(\d+)$/.exec(since);
  return m ? { base: m[1], seq: Number(m[2]), numbered: true } : { base: since, seq: 0, numbered: false };
}
/** One /browse page stops looking for a readable playlist after this long. */
const BROWSE_PLAYLIST_BUDGET_MS = 6_000;
/** The refresh pass stops before a pick unless the Deezer gate has this many free slots (a read
 * takes one, its retry another, and the stub backfill that follows needs some). */
const CHART_REFRESH_MIN_SLOTS = 4;
/** One /changes call stops adding chart playlists after about this many bytes of new items
 * (the host refuses a response over 8 MiB); the next call continues. */
const CHART_REFRESH_BYTES = 3_500_000;
export const MAX_BACKFILL_TRIED = 400;
const BACKFILL_RETRY_MS = 3 * DAY_MS;
const BACKFILL_QUEUE_TTL_MS = 14 * DAY_MS;

export interface StubBackfillEntry {
  /** artistArt: a curated artist stored without a portrait; one Deezer read fetches it. */
  kind: "artist" | "album" | "artistArt";
  id: string;
  queuedAt: number;
}

function pruneAndCapTried(raw: unknown, nowMs: number): Record<string, number> {
  const out: Record<string, number> = {};
  if (!raw || typeof raw !== "object") return out;
  const entries: Array<[string, number]> = [];
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    const ts = Number(v);
    if (Number.isFinite(ts) && ts > 0 && nowMs - ts < BACKFILL_RETRY_MS) {
      entries.push([k, ts]);
    }
  }
  if (entries.length > MAX_BACKFILL_TRIED) {
    // Keep the most recently tried entries and evict the oldest to bound KV size.
    entries.sort((a, b) => b[1] - a[1]);
    entries.length = MAX_BACKFILL_TRIED;
  }
  for (const [k, ts] of entries) {
    out[k] = ts;
  }
  return out;
}

const DEEZER_GENRE_ID_TO_NAME: Record<number, string> = {};
for (const [name, id] of Object.entries(GENRE_TO_DEEZER_ID)) {
  DEEZER_GENRE_ID_TO_NAME[id] = name;
}

const RELEASE_TYPE_LABEL: Record<ReleaseType, string> = {
  album: "Album",
  ep: "EP",
  live: "Live album",
  compilation: "Compilation",
  single: "Single",
  soundtrack: "Soundtrack",
  remix: "Remix",
  other: "Other",
};

/** `{ released }` for a Deezer release date, or nothing when the date is unknown. */
function releasedOf(releaseDate?: string): { released?: number } {
  const { unixSec } = parseReleaseDate(releaseDate);
  return unixSec ? { released: unixSec } : {};
}

function discographyBaseKey(title: string): string {
  // Normalize title while stripping edition suffixes ("Expanded Edition", "Remastered", "(Live)")
  // so duplicate editions collapse cleanly while distinct Live Trax volumes remain distinct.
  const stripped = stripEditionSuffix(title).replace(/\s*\(\s*live\s*\)\s*$/i, "").trim();
  return normalizeText(stripped) || normalizeText(title);
}

/**
 * Deduplicate an artist's full Deezer discography while preserving ALL genuine studio albums,
 * EPs, live albums, compilations, and non-duplicate singles.
 */
export function deduplicateDiscographyAlbums(
  raw: DeezerAlbumSummary[],
  artistName: string,
  priorKeys?: Set<string>
): DeezerAlbumSummary[] {
  interface RankedSummary {
    album: DeezerAlbumSummary;
    baseKey: string;
    isAlbumLike: boolean;
    isStandard: boolean;
    fans: number;
  }

  const byKey = new Map<string, RankedSummary>();
  const order: string[] = [];

  for (const al of raw) {
    if (!al || !al.id || !al.title) continue;
    if (isTributeOrNoveltyRelease(artistName, al.title)) continue;
    if (isDerivativeAlbumEdition(al.title)) continue;

    const rt = classifyReleaseType(al.record_type, al.title);
    const baseKey = discographyBaseKey(al.title);
    if (!baseKey) continue;
    if (priorKeys && priorKeys.has(baseKey)) continue;

    const cand: RankedSummary = {
      album: al,
      baseKey,
      isAlbumLike: rt !== "single",
      isStandard: !isReissueEdition(al.title),
      fans: al.fans || 0,
    };

    const existing = byKey.get(baseKey);
    if (!existing) {
      byKey.set(baseKey, cand);
      order.push(baseKey);
      continue;
    }

    // 1. Album/EP/Live/Compilation always beats a same-title Single.
    if (cand.isAlbumLike !== existing.isAlbumLike) {
      if (cand.isAlbumLike) byKey.set(baseKey, cand);
      continue;
    }
    // 2. Standard original edition beats a reissue/expanded/deluxe edition unless the reissue
    //    overwhelmingly dominates a near-zero-fan entry.
    if (cand.isStandard !== existing.isStandard) {
      if (cand.isStandard) {
        if (!(existing.fans > cand.fans * 10 && cand.fans < 50)) {
          byKey.set(baseKey, cand);
        }
      } else if (cand.fans > existing.fans * 10 && existing.fans < 50) {
        byKey.set(baseKey, cand);
      }
      continue;
    }
    // 3. Same tier: keep the higher-fan edition.
    if (cand.fans > existing.fans) {
      byKey.set(baseKey, cand);
    }
  }

  return order.map((k) => byKey.get(k)!.album);
}

/** The 6-hour refresh re-emits stored albums whose "New Release" tag is out of date (see sweepNewReleaseDrift). */
const NEW_RELEASE_SWEEP_KEY = "newrel:sweep:v1";
const SWEEP_MAX_READS = 400;
const SWEEP_MAX_UPSERTS = 50;
const NEW_RELEASE_SWEEP_BUDGET_MS = 2_500;

export class MusicCatalog {
  private env: HostEnv;
  private cache: KVCache;
  private dz: DeezerClient;
  private mb: MusicBrainzClient;
  private settings: PluginSettings;
  private loggedUnknownCharts = "";
  private genreMemo: { lists: Record<string, number[]>; unknown: Set<string>; pending: boolean } | null = null;
  /** Playlists handed over in this /changes call, with their members (track and album ids), for the fill queue. */
  private fillIntake: Array<{ id: number; pri: number; pairs: Array<[number, number]> }> = [];
  /** This /changes call: its read deadline (ms), its host answers, and the rows this branch's senders staged. */
  private deadlineAt = Number.POSITIVE_INFINITY;
  private lookupMemo: HostLookup | null = null;
  private staged: KindItem[] = [];
  private stagedFill = new Map<string, string>();
  /** Where a staged row came from (the output check admits a row only for what its sender may send). */
  private fillArtistRows = new WeakSet<KindItem>();
  private fillNewAlbumRows = new WeakSet<KindItem>();
  private fillExpandRows = new WeakSet<KindItem>();
  private chartTagRows = new WeakSet<KindItem>();
  private chartNowMemo: ChartNowRec | null = null;
  /** Chart albums (and tracks) the host lacks, handed from the chart tags to the fill queue in this call. */
  private chartFill: Array<{ a: number; t: number[] }> = [];
  /** The response number the host sent back as `since`, and the one this /changes call returns. */
  private sinceSeq = 0;
  /** False for a plain cursor (the browse probe, an older version): it proves nothing either way. */
  private sinceNumbered = false;
  private callSeq = 0;

  constructor(env: HostEnv, cache: KVCache, dz: DeezerClient, mb: MusicBrainzClient, settings: PluginSettings) {
    this.env = env;
    this.cache = cache;
    this.dz = dz;
    this.mb = mb;
    this.settings = settings;
  }

  private currentBucket(): string {
    // 6-hour change bucket. sync.refresh polls every 15m; the work done once per bucket keeps its 6 h cadence.
    // v6: container expand on open (artist/album) + drop upstream nb_album childCount on artists.
    const sixHours = Math.floor(this.env.now() / (6 * HOUR_MS));
    return `v6-${sixHours}`;
  }

  private isRecentRelease(unixSec: number): boolean {
    if (!unixSec) return false;
    const nowSec = Math.floor(this.env.now() / 1000);
    // Releases within the last 365 days qualify for New Releases (with newest sorted first).
    // Not one that is still to come: Ether refuses to play a title before its release date,
    // and the shelf sorts newest first, so announced albums would fill its head unplayable.
    return nowSec - unixSec <= 365 * 86400 && !this.isUnreleased(unixSec);
  }

  /**
   * The one rule for "not out yet": a release date after now. An unknown date (0) is out. This is
   * Ether core's rule (core.Title.IsFutureRelease: released is non-zero and after now).
   */
  isUnreleased(unixSec: number | undefined): boolean {
    if (!unixSec || unixSec <= 0) return false;
    return unixSec > Math.floor(this.env.now() / 1000);
  }

  /** The held map (a copy: the cache hands out its stored object). */
  private heldMap(fresh = false): Record<string, HeldAlbum> {
    const raw = this.cache.get<Record<string, HeldAlbum>>(UNRELEASED_HELD_KEY, fresh ? { fresh: true } : undefined);
    const out: Record<string, HeldAlbum> = {};
    if (!raw || typeof raw !== "object") return out;
    for (const [id, h] of Object.entries(raw)) if (h && typeof h === "object") out[id] = { ...h };
    return out;
  }

  /** Stores the held map, bounded: nothing dated more than 2 years ahead, and at most HELD_MAX entries (the soonest to release stay). */
  private saveHeld(held: Record<string, HeldAlbum>): boolean {
    const nowSec = Math.floor(this.env.now() / 1000);
    let ids = Object.keys(held).filter((id) => !(held[id].releaseSec > nowSec + HELD_MAX_AHEAD_SEC));
    if (ids.length > HELD_MAX) {
      ids = ids.sort((a, b) => held[a].releaseSec - held[b].releaseSec).slice(0, HELD_MAX);
    }
    const keep = new Set(ids);
    const out: Record<string, HeldAlbum> = {};
    for (const id of Object.keys(held)) if (keep.has(id)) out[id] = held[id];
    return this.cache.set(UNRELEASED_HELD_KEY, out, 3650 * DAY_MS);
  }

  /**
   * Read-modify-write of the held map: re-reads the stored map (other requests write it too, and this
   * request's memory copy can be up to a call old), applies `fn`, stores it. Returns whether it was stored.
   */
  private mutateHeld(fn: (held: Record<string, HeldAlbum>) => void): boolean {
    const held = this.heldMap(true);
    fn(held);
    return this.saveHeld(held);
  }

  /**
   * The release date (unix seconds) the plugin already knows for an album without a network call: the
   * cached Deezer album record, else the stored `album_v2:` copy. 0 when neither exists.
   */
  private knownAlbumInfo(albumId: string): { sec: number; parentId: string; title: string } {
    const deezerId = parseNumericId(albumId, "al-");
    if (!deezerId) return { sec: 0, parentId: "", title: "" };
    const detail = this.dz.peek<DeezerAlbumDetail>(this.dz.albumSpec(deezerId));
    const copy = this.cache.get<CanonicalAlbum>(`album_v2:${albumId}`);
    const fromDetail = detail?.release_date ? parseReleaseDate(detail.release_date).unixSec : 0;
    const fromCopy = copy?.releaseDate ? parseReleaseDate(copy.releaseDate).unixSec : 0;
    return {
      sec: fromDetail || fromCopy,
      parentId: copy?.artistId || (detail?.artist?.id ? artistExternalId(detail.artist.id) : ""),
      title: copy?.title || detail?.title || "",
    };
  }

  /**
   * An unreleased album that is known to have no tracks (a stored copy without tracks, or recorded from a
   * summary record) and has a twin with tracks stored (same parent, same discographyBaseKey of the
   * title, same release date) is a duplicate stub: it is deleted but never brought back. Albums that
   * both have tracks (editions) and albums with no stored copy at all are never twins.
   */
  private markTwins(held: Record<string, HeldAlbum>): void {
    const groups = new Map<string, string[]>();
    for (const [id, h] of Object.entries(held)) {
      const key = h.title ? discographyBaseKey(h.title) : "";
      if (!key) continue;
      const gk = `${h.parentId}|${key}|${h.releaseSec}`;
      groups.set(gk, [...(groups.get(gk) || []), id]);
    }
    const copyOf = (id: string) => this.cache.get<CanonicalAlbum>(`album_v2:${id}`);
    const hasTracks = (id: string) => (copyOf(id)?.tracks?.length || 0) > 0;
    // Known track-less: a stored copy with no tracks, or recorded from a summary record.
    const trackless = (id: string) => Boolean(held[id].stub) || (copyOf(id) !== null && !hasTracks(id));
    for (const ids of groups.values()) {
      if (ids.length < 2 || !ids.some(hasTracks)) continue;
      for (const id of ids) {
        if (!hasTracks(id) && trackless(id) && held[id].readd !== false) held[id] = { ...held[id], readd: false, fixed: true };
      }
    }
  }

  /** Merge the production seed into the held map, once (versioned control key). */
  private mergeUnreleasedSeed(): void {
    if (this.cache.get<number>(UNRELEASED_SEEDED_KEY)) return;
    const stored = this.mutateHeld((held) => {
      for (const sd of UNRELEASED_SEED) {
        if (!this.isUnreleased(sd.releaseSec)) continue;
        const cur = held[sd.id];
        if (!cur) {
          held[sd.id] = { releaseSec: sd.releaseSec, parentId: sd.parentId, title: sd.title, ...(sd.readd === false ? { readd: false, fixed: true } : {}) };
          continue;
        }
        // Already held (seen before the first sync): the seed's knowledge still applies.
        if (!cur.title) cur.title = sd.title;
        if (sd.readd === false) {
          cur.readd = false;
          cur.fixed = true;
        }
      }
      this.markTwins(held);
    });
    // Flagged done only once the map is stored: a failed write retries on the next call.
    if (stored) this.cache.set(UNRELEASED_SEEDED_KEY, 1, 3650 * DAY_MS);
  }

  /**
   * The choke point: drops every album or track Ether must not see yet, from any list of items
   * this plugin returns. An album goes when its release date is in the future (or it is held and
   * its date has not come); a track goes with its own future date or with its album. Playlist
   * members lose the dropped tracks. Dropped albums are recorded in the held map (an entry already
   * there keeps its delete count). Nothing is stored when nothing changed.
   */
  hideUnreleased(items: KindItem[], readd = true): KindItem[] {
    return this.hideUnreleasedEx(items, readd).items;
  }

  /** `readd` false: the response is viewer-only (Ether does not store it in the library), so the album is deleted if need be but never brought back on release day. */
  private hideUnreleasedEx(items: KindItem[], readd = true): { items: KindItem[]; droppedTracks: Set<string> } {
    const droppedTracks = new Set<string>();
    if (!Array.isArray(items) || items.length === 0) return { items: items || [], droppedTracks };
    const heldAtStart = this.heldMap();
    // Known dates of albums (stored copy, cached Deezer record), looked up at most 300 times per call.
    const infoMemo = new Map<string, { sec: number; parentId: string; title: string }>();
    const infoOf = (albumId: string) => {
      let info = infoMemo.get(albumId);
      if (!info) {
        info = infoMemo.size < 300 ? this.knownAlbumInfo(albumId) : { sec: 0, parentId: "", title: "" };
        infoMemo.set(albumId, info);
      }
      return info;
    };
    // The date an item carries, else the one known for its album. 0: unknown (kept).
    const dateOf = (it: KindItem): number => {
      if (it.released && it.released > 0) return it.released;
      if (it.level === "album") return infoOf(it.id).sec;
      if (it.level === "track" && it.parentId) return infoOf(it.parentId).sec;
      return 0;
    };
    // The latest date wins: an album whose current item or record says it is out is not hidden,
    // whatever an older held entry says.
    const outNow = new Set<string>();
    const outDate = new Map<string, number>();
    for (const it of items) {
      if (!it || (it.level !== "album" && it.level !== "track")) continue;
      const d = dateOf(it);
      if (d > 0 && !this.isUnreleased(d)) {
        const aid = it.level === "album" ? it.id : it.parentId || "";
        outNow.add(aid);
        outDate.set(aid, d);
      }
    }
    const stillHeld = (id: string | undefined): boolean => {
      if (!id || outNow.has(id)) return false;
      const h = heldAtStart[id];
      return Boolean(h) && this.isUnreleased(h.releaseSec);
    };
    const droppedAlbums = new Set<string>();
    const sightings = new Map<string, { releaseSec: number; parentId: string; title: string; stub: boolean }>();
    const lift: string[] = [];
    for (const id of outNow) if (id && heldAtStart[id] && this.isUnreleased(heldAtStart[id].releaseSec)) lift.push(id);
    for (const it of items) {
      if (!it || it.level !== "album") continue;
      const d = dateOf(it);
      const future = this.isUnreleased(d);
      if (!future && !stillHeld(it.id)) continue;
      droppedAlbums.add(it.id);
      if (!future) continue;
      sightings.set(it.id, {
        releaseSec: d,
        parentId: it.parentId || "",
        title: it.title,
        stub: it.hints?.hydrated === false || it.leafCount === 0,
      });
    }
    const out: KindItem[] = [];
    for (const it of items) {
      if (!it) continue;
      if (it.level === "album" && droppedAlbums.has(it.id)) continue;
      if (it.level === "track") {
        const own = dateOf(it);
        const future = this.isUnreleased(own);
        if (future || (it.parentId && (droppedAlbums.has(it.parentId) || stillHeld(it.parentId)))) {
          droppedTracks.add(it.id);
          // A track whose album is not in the list but is known to be unreleased: hold the album too.
          if (future && it.parentId && !droppedAlbums.has(it.parentId) && !sightings.has(it.parentId)) {
            const info = infoOf(it.parentId);
            if (info.sec && this.isUnreleased(info.sec) && info.parentId) {
              sightings.set(it.parentId, { releaseSec: info.sec, parentId: info.parentId, title: info.title, stub: false });
            }
          }
          continue;
        }
      }
      out.push(it);
    }
    if (sightings.size > 0 || lift.length > 0) {
      this.mutateHeld((held) => {
        // A delete may already have gone out: then the entry is re-dated to the newer date, so the
        // release-day path brings the album back; with no delete sent it is simply dropped.
        for (const id of lift) {
          if (!held[id]) continue;
          if ((held[id].sent || 0) > 0) held[id].releaseSec = outDate.get(id) || Math.floor(this.env.now() / 1000);
          else delete held[id];
        }
        for (const [id, sg] of sightings) {
          const cur = held[id];
          if (!cur) {
            held[id] = {
              releaseSec: sg.releaseSec,
              parentId: sg.parentId,
              ...(sg.title ? { title: sg.title } : {}),
              ...(sg.stub ? { stub: true } : {}),
              ...(readd ? {} : { readd: false }),
            };
            continue;
          }
          if (readd && cur.readd === false && !cur.fixed) delete cur.readd;
          if (cur.releaseSec !== sg.releaseSec) cur.releaseSec = sg.releaseSec;
          if (!cur.parentId && sg.parentId) cur.parentId = sg.parentId;
          if (!cur.title && sg.title) cur.title = sg.title;
          if (sg.stub && !cur.stub) cur.stub = true;
        }
        this.markTwins(held);
      });
    }
    if (droppedTracks.size === 0) return { items: out, droppedTracks };
    return {
      items: out.map((it) => {
        if (!Array.isArray(it.members) || !it.members.some((m) => droppedTracks.has(m))) return it;
        const members = it.members.filter((m) => !droppedTracks.has(m));
        return { ...it, members, childCount: members.length, leafCount: members.length };
      }),
      droppedTracks,
    };
  }

  /**
   * Build (or read cached) curated seed plan across global charts, genre charts,
   * editorial picks, iconic classics, and curated video concert artists.
   */
  getCuratedSeed(forceRefresh = false): CuratedSeedPlan {
    const key = `curated:v3:seed:${this.settings.curatedSize}`;
    if (!forceRefresh) {
      const cached = this.cache.get<CuratedSeedPlan>(key);
      if (cached && cached.artists.length > 0) return cached;
    }

    const caps = sizeCaps(this.settings.curatedSize);
    const byId = new Map<number, ArtistSeedEntry>();

    const upsertArtist = (
      id: number,
      name: string,
      opts: Partial<ArtistSeedEntry> & {
        addGenres?: string[];
        addCuration?: string[];
        addChartAlbumId?: number;
        addNewReleaseAlbumId?: number;
      } = {}
    ) => {
      if (!id || !name) return;
      let entry = byId.get(id);
      if (!entry) {
        entry = {
          deezerId: id,
          name,
          pictureXL: opts.pictureXL || "",
          pictureBig: opts.pictureBig || "",
          fans: opts.fans || 0,
          nbAlbum: opts.nbAlbum || 0,
          genres: [],
          curation: [],
          chartAlbumIds: [],
          newReleaseAlbumIds: [],
          classic: Boolean(opts.classic),
          era: opts.era || "2020s",
          chartBonus: opts.chartBonus || 0,
          latestReleaseSec: opts.latestReleaseSec || 0,
          latestYear: opts.latestYear || 0,
        };
        byId.set(id, entry);
      }
      if (opts.pictureXL && !entry.pictureXL) entry.pictureXL = opts.pictureXL;
      if (opts.pictureBig && !entry.pictureBig) entry.pictureBig = opts.pictureBig;
      if ((opts.fans || 0) > entry.fans) entry.fans = opts.fans!;
      if ((opts.nbAlbum || 0) > entry.nbAlbum) entry.nbAlbum = opts.nbAlbum!;
      if (opts.classic) entry.classic = true;
      if (opts.hasConcert) entry.hasConcert = true;
      if (opts.era && entry.era === "2020s") entry.era = opts.era;
      if ((opts.chartBonus || 0) > entry.chartBonus) entry.chartBonus = opts.chartBonus!;
      if ((opts.latestReleaseSec || 0) > entry.latestReleaseSec) {
        entry.latestReleaseSec = opts.latestReleaseSec!;
        if (opts.latestYear) entry.latestYear = opts.latestYear;
      }
      if (opts.addGenres) {
        entry.genres = uniqueStrings([...entry.genres, ...opts.addGenres]);
      }
      if (opts.addCuration) {
        entry.curation = uniqueStrings([...entry.curation, ...opts.addCuration]);
      }
      if (opts.addChartAlbumId && !entry.chartAlbumIds.includes(opts.addChartAlbumId)) {
        entry.chartAlbumIds.push(opts.addChartAlbumId);
      }
      if (opts.addNewReleaseAlbumId && !entry.newReleaseAlbumIds.includes(opts.addNewReleaseAlbumId)) {
        entry.newReleaseAlbumIds.push(opts.addNewReleaseAlbumId);
      }
    };

    // 1. Global trending artists
    const topArtists = this.dz.getGlobalChartArtists(caps.chartArtistLimit);
    for (let i = 0; i < topArtists.length; i++) {
      const a = topArtists[i];
      const bonus = Math.max(0.2, 0.85 - i * 0.025);
      upsertArtist(a.id, a.name, {
        pictureXL: a.picture_xl || "",
        pictureBig: a.picture_big || a.picture_medium || "",
        fans: a.nb_fan || 0,
        nbAlbum: a.nb_album || 0,
        addCuration: ["Trending"],
        chartBonus: bonus,
      });
    }

    // 2. Global charting tracks -> extract artists & albums
    const globalTracks = this.dz.getGlobalChartTracks(20);
    for (let i = 0; i < globalTracks.length; i++) {
      const tr = globalTracks[i];
      if (!tr.artist?.id || !tr.artist?.name) continue;
      const bonus = Math.max(0.15, 0.75 - i * 0.03);
      upsertArtist(tr.artist.id, tr.artist.name, {
        addCuration: ["Trending", "New Release"],
        addChartAlbumId: tr.album?.id,
        addNewReleaseAlbumId: tr.album?.id,
        chartBonus: bonus,
      });
    }

    // 3. Per-genre charts so every core genre shelf has authentic charting artists & albums
    const genresToFetch = GENRE_CHARTS.slice(0, caps.genreChartCount);
    for (const gc of genresToFetch) {
      const tracks = this.dz.getGenreChartTracks(gc.deezerGenreId, 10);
      for (let i = 0; i < Math.min(tracks.length, 6); i++) {
        const tr = tracks[i];
        if (!tr.artist?.id || !tr.artist?.name) continue;
        upsertArtist(tr.artist.id, tr.artist.name, {
          addGenres: [gc.label],
          addCuration: [],
          addChartAlbumId: tr.album?.id,
          chartBonus: Math.max(0.1, 0.55 - i * 0.06),
        });
      }
    }

    // 4. Editorial picks (fresh highlights)
    const editorial = this.dz.getEditorialSelection(0, 10);
    for (const al of editorial.slice(0, 6)) {
      if (!al.artist?.id || !al.artist?.name) continue;
      upsertArtist(al.artist.id, al.artist.name, {
        pictureXL: al.artist.picture_xl || "",
        pictureBig: al.artist.picture_big || "",
        addCuration: ["New Release"],
        addChartAlbumId: al.id,
        addNewReleaseAlbumId: al.id,
        chartBonus: 0.4,
      });
    }

    // 5. Iconic cross-era artists (ensures Classic Albums, Jazz, Electronic, Rock, Hip-Hop, Eras look great)
    for (const ic of ICONIC_ARTISTS) {
      upsertArtist(ic.deezerId, ic.name, {
        addGenres: ic.genres,
        addCuration: ic.classic ? ["Classic"] : [],
        classic: Boolean(ic.classic),
        era: ic.era,
        chartBonus: ic.classic ? 0.35 : 0.25,
      });
    }

    // 5b. Curated video concert artists so every concert in the Concerts tab has its parent Artist synced.
    for (const ca of getCuratedConcertArtistSeeds()) {
      upsertArtist(ca.deezerId, ca.name, {
        addGenres: ca.genres,
        addCuration: ca.classic ? ["Classic"] : [],
        classic: ca.classic,
        hasConcert: true,
        era: ca.era,
        chartBonus: 0.3,
      });
    }

    // Rank & pick a balanced set up to artistLimit, ensuring concert artists + iconic + trending are included.
    const all = Array.from(byId.values());
    // Fill missing portraits / fan counts for top candidates from Deezer /artist/{id}
    all.sort((a, b) => {
      const scoreA = (a.hasConcert ? 55 : 0) + (a.classic ? 40 : 0) + a.chartBonus * 100 + Math.log10(a.fans + 10) * 5;
      const scoreB = (b.hasConcert ? 55 : 0) + (b.classic ? 40 : 0) + b.chartBonus * 100 + Math.log10(b.fans + 10) * 5;
      return scoreB - scoreA;
    });

    const selected = all.slice(0, caps.artistLimit);
    for (const entry of selected) {
      if (entry.genres.length === 0) {
        entry.genres = ["Pop"];
      }
    }

    const plan: CuratedSeedPlan = {
      builtAt: this.env.now(),
      bucket: this.currentBucket(),
      artists: selected,
    };
    this.cache.set(key, plan, 6 * HOUR_MS);
    return plan;
  }

  private enrichArtistSeedEntry(entry: ArtistSeedEntry): ArtistSeedEntry {
    if (entry.pictureXL && entry.fans > 0) return entry;
    const full = this.dz.getArtist(entry.deezerId);
    if (!full) return entry;
    return {
      ...entry,
      name: full.name || entry.name,
      pictureXL: full.picture_xl || full.picture_big || entry.pictureXL,
      pictureBig: full.picture_big || full.picture_medium || entry.pictureBig,
      fans: full.nb_fan || entry.fans,
      nbAlbum: full.nb_album || entry.nbAlbum,
    };
  }

  /** An artist's portrait: the seed's, else one an earlier backfill found. */
  private artistArt(seed: ArtistSeedEntry): KindArtRef[] {
    const own = makeArt(seed.pictureXL, seed.pictureBig);
    if (own.length > 0) return own;
    const found = this.cache.get<{ xl: string; big: string }>(`${ARTIST_ART_KEY}${seed.deezerId}`);
    return found ? makeArt(found.xl, found.big) : own;
  }

  /**
   * Queue curated artists emitted without a portrait for a bounded backfill in changes():
   * one Deezer artist read each, remembered so later refreshes keep the art.
   */
  recordArtlessArtists(items: KindItem[]): void {
    const artless = items.filter((it) => it && it.level === "artist" && (!it.art || it.art.length === 0)).map((it) => it.id);
    if (artless.length === 0) return;
    const nowMs = this.env.now();
    const tried = pruneAndCapTried(this.cache.get<Record<string, number>>(BACKFILL_TRIED_KEY), nowMs);
    const existingRaw = this.cache.get<StubBackfillEntry[]>(BACKFILL_QUEUE_KEY);
    const queue: StubBackfillEntry[] = Array.isArray(existingRaw) ? existingRaw.filter((e) => e && typeof e.id === "string") : [];
    const queued = new Set(queue.filter((e) => e.kind === "artistArt").map((e) => e.id));
    let added = 0;
    for (const id of artless) {
      if (queued.has(id) || tried[`art:${id}`]) continue;
      queued.add(id);
      queue.push({ kind: "artistArt", id, queuedAt: nowMs });
      added++;
    }
    if (added === 0) return;
    const bounded = queue.length > MAX_BACKFILL_QUEUE ? queue.slice(queue.length - MAX_BACKFILL_QUEUE) : queue;
    this.cache.set(BACKFILL_QUEUE_KEY, bounded, BACKFILL_QUEUE_TTL_MS);
  }

  /**
   * Build a canonical artist KindItem.
   */
  buildArtistItem(seed: ArtistSeedEntry): KindItem {
    const id = artistExternalId(seed.deezerId);
    const genres = seed.genres.length > 0 ? seed.genres : ["Pop"];
    const rating = popularityToRating(seed.fans, seed.chartBonus);
    const parts: string[] = [];
    if (genres.length > 0) parts.push(genres.slice(0, 2).join(" / "));
    if (seed.fans > 0) parts.push(`${formatCount(seed.fans)} fans`);

    const released = seed.latestReleaseSec || Math.floor(this.env.now() / 1000) - (seed.classic ? 15 * 365 * 86400 : 120 * 86400);
    const year = seed.latestYear || (seed.era === "2020s" ? 2025 : Number(seed.era.slice(0, 4)) || 2024);

    const fields: Record<string, unknown> = {
      genres,
      decade: seed.era || decadeOfYear(year),
      curation: uniqueStrings(seed.curation),
      artistName: seed.name,
    };
    if (seed.fans > 0) {
      fields.popularity = seed.fans;
    }

    return {
      id,
      level: "artist",
      title: seed.name,
      summary: parts.join(" · ") || "Music artist",
      year,
      released,
      rating,
      art: this.artistArt(seed),
      fields,
      hints: {
        deezerArtistId: seed.deezerId,
        artistName: seed.name,
        chartAlbumIds: seed.chartAlbumIds.slice(0, 6),
        newReleaseAlbumIds: seed.newReleaseAlbumIds.slice(0, 4),
        classic: seed.classic,
      },
      etag: `ar5-${seed.deezerId}-${seed.fans}-${seed.curation.length}`,
    };
  }

  /**
   * Fetch and canonicalize an album (with full tracklist) from Deezer + optional MusicBrainz,
   * caching CanonicalAlbum in KV so Wave 2 (/browse tracks) and /resolve hit KV instantly.
   */
  /** Official releases carrying a recording (MusicBrainz, by ISRC). */
  recordingReleases(isrc: string): ReturnType<MusicBrainzClient["lookupRecordingReleases"]> {
    // The setting switches off every MusicBrainz call. "failed" is no answer: the resolver remembers nothing from it.
    if (!this.settings.enrichMusicBrainz) return { status: "failed" };
    return this.mb.lookupRecordingReleases(isrc);
  }

  /**
   * The album for browse/hydrate callers: null unless a complete album (fresh, or a stale copy
   * served because the fetch failed) is available. Use loadCanonicalAlbumResult to tell "no such
   * album" from "could not be fetched".
   */
  loadCanonicalAlbum(deezerAlbumId: number, extra: AlbumLoadOptions = {}): CanonicalAlbum | null {
    const res = this.loadCanonicalAlbumResult(deezerAlbumId, extra);
    return res.album && !res.album.incomplete ? res.album : null;
  }

  /**
   * Load an album and say how it went. `status`:
   *  - "ok": complete album (cache hit or fresh fetch, now cached)
   *  - "stale": the fetch failed and an expired but complete cached copy is returned
   *  - "not_found": Deezer says there is no such album (or it has no tracks); safe to treat as negative
   *  - "failed": no answer (network error, timeout, 5xx, rate gate, quota answer). `album` is null,
   *    or a partial album with `incomplete: true` built from the embedded tracklist. A failure
   *    is never cached, and a resolver must treat its own outcome as inconclusive, not negative.
   */
  loadCanonicalAlbumResult(deezerAlbumId: number, extra: AlbumLoadOptions = {}): AlbumLoadResult {
    const albumId = albumExternalId(deezerAlbumId);
    const metaKey = `album_v2:${albumId}`;
    const existing = this.cache.get<CanonicalAlbum>(metaKey);
    if (existing && existing.tracks.length > 0 && (!extra.requireTrackDetails || existing.tracks.some((t) => Boolean(t.isrc)))) {
      // Merge any newly discovered curation tags without refetching upstream.
      if (extra.extraCuration && extra.extraCuration.length > 0) {
        const merged = uniqueStrings([...existing.curation, ...extra.extraCuration]);
        if (merged.length !== existing.curation.length) {
          existing.curation = merged;
          this.cache.set(metaKey, existing, 7 * DAY_MS);
        }
      }
      // A copy stored without MusicBrainz (browse and search never ask) gets it when a caller that may ask loads it.
      if (extra.allowMusicBrainz && this.settings.enrichMusicBrainz && !existing.incomplete && !existing.releaseGroupMbid && !existing.mbChecked) {
        // Written only when MusicBrainz answered: a busy or failed call changes nothing and must not extend the copy's life.
        if (this.addMusicBrainz(existing)) this.cache.set(metaKey, existing, 7 * DAY_MS);
      }
      return { album: existing, status: "ok" };
    }

    // A previously stored good copy (even expired, or lacking ISRCs) beats a stub when the fetch fails.
    const fallbackCopy = (): AlbumLoadResult | null => {
      const copy = existing && existing.tracks.length > 0
        ? existing
        : this.cache.getStale<CanonicalAlbum>(metaKey);
      return copy && Array.isArray(copy.tracks) && copy.tracks.length > 0
        ? { album: { ...copy, stale: true }, status: "stale" }
        : null;
    };

    const startMs = this.env.now();
    const albumTimeout = extra.timeoutMs && extra.timeoutMs > 0 ? extra.timeoutMs : 4000;
    const detailRes = this.dz.getAlbumEx(deezerAlbumId, albumTimeout);
    if (detailRes.outcome === "not_found") return { album: null, status: "not_found" };
    const detail = detailRes.value;
    if (!detail || !detail.title || !detail.artist?.id) {
      return fallbackCopy() || { album: null, status: "failed" };
    }

    // Embedded tracks.data avoids a 2nd API call for standard albums (Deezer embeds up to 25);
    // fetch /album/{id}/tracks for larger/multi-disc albums or when exact disc/ISRC is requested.
    const embedded = detail.tracks?.data || [];
    const needTrackEndpoint =
      Boolean(extra.requireTrackDetails) ||
      embedded.length === 0 ||
      (detail.nb_tracks || 0) > 25 ||
      ((detail.nb_tracks || 0) > embedded.length);
    const elapsed = this.env.now() - startMs;
    const trackTimeout = extra.timeoutMs && extra.timeoutMs > 0
      ? Math.max(350, extra.timeoutMs - elapsed)
      : 4000;
    const nbTracks = detail.nb_tracks || 0;
    const trackRes = needTrackEndpoint
      ? this.dz.getAlbumTracksEx(deezerAlbumId, 100, trackTimeout, nbTracks)
      : { tracks: [] as DeezerTrack[], outcome: "ok" as const, complete: true };
    const detailedTracks = trackRes.tracks;
    // The track list is not the whole album: it could not be fetched, or it came back empty
    // (HTTP 404, "no data"), cut short (a page missing, the time budget ended) or more than one
    // track short of the count Deezer states for the album. One track of slack: the stated count
    // can include a track unavailable in the listing. The embedded part (25 tracks) is then not
    // the album, and it is never cached as such.
    let incomplete = false;
    const finalCount = detailedTracks.length > 0 ? detailedTracks.length : embedded.length;
    const listShort =
      needTrackEndpoint &&
      (!trackRes.complete ||
        (nbTracks > embedded.length && (detailedTracks.length === 0 || finalCount < nbTracks - 1)));
    if (needTrackEndpoint && ((detailedTracks.length === 0 && trackRes.outcome === "failed") || listShort)) {
      const copy = fallbackCopy();
      if (copy) return copy;
      if (embedded.length === 0 && detailedTracks.length === 0) return { album: null, status: "failed" };
      incomplete = true;
    }
    const rawTracks: DeezerTrack[] = detailedTracks.length > 0 ? detailedTracks : embedded;
    if (rawTracks.length === 0) return { album: null, status: "not_found" };

    const artistId = artistExternalId(detail.artist.id);
    const artistName = detail.artist.name || "Unknown Artist";
    let releaseDate = detail.release_date || "";
    let { year, unixSec } = parseReleaseDate(releaseDate);

    // Optional non-blocking MusicBrainz enrichment (respects <= 1 req/s KV gate).
    let releaseGroupMbid: string | undefined;
    let artistMbid: string | undefined;
    let releaseMbid: string | undefined;
    let mbPrimary: string | undefined;
    let mbSecondary: string[] | undefined;
    let coverXL = detail.cover_xl || detail.cover_big || "";
    let coverBig = detail.cover_big || detail.cover_medium || coverXL;

    // MusicBrainz is best effort: it only adds to the Deezer data and never invalidates it.
    if (!incomplete && extra.allowMusicBrainz && this.settings.enrichMusicBrainz) {
      const mbInfo = this.mb.lookupReleaseGroup(artistName, detail.title);
      if (mbInfo) {
        releaseGroupMbid = mbInfo.releaseGroupMbid;
        artistMbid = mbInfo.artistMbid;
        releaseMbid = mbInfo.releaseMbid;
        mbPrimary = mbInfo.primaryType;
        mbSecondary = mbInfo.secondaryTypes;
        // Prefer MusicBrainz's original first-release-date when Deezer has a remaster reissue date.
        if (mbInfo.firstReleaseDate) {
          const mbParsed = parseReleaseDate(mbInfo.firstReleaseDate);
          if (mbParsed.year > 0 && (year === 0 || mbParsed.year < year)) {
            year = mbParsed.year;
            releaseDate = mbInfo.firstReleaseDate;
            unixSec = mbParsed.unixSec;
          }
        }
        if (!coverXL) {
          const caa = this.mb.getCoverArt(mbInfo.releaseGroupMbid);
          if (caa?.front1200) coverXL = caa.front1200;
          if (caa?.front500) coverBig = caa.front500;
        }
      }
    }

    const releaseType: ReleaseType = classifyReleaseType(
      detail.record_type,
      detail.title,
      mbPrimary,
      mbSecondary
    );

    // Derive canonical genres from Deezer album genres + artist seed genres.
    const rawGenres: Array<string | null> = [];
    for (const g of detail.genres?.data || []) {
      rawGenres.push(canonicalizeGenre(g.name));
    }
    for (const g of extra.artistGenres || []) {
      rawGenres.push(g);
    }
    const genres = uniqueStrings(rawGenres);
    if (genres.length === 0) genres.push("Pop");

    // Build canonical tracklist with accurate disc and track numbers.
    const tracks: CanonicalTrack[] = [];
    let maxDisc = 1;
    for (let i = 0; i < rawTracks.length; i++) {
      const t = rawTracks[i];
      if (!t || !t.id || !t.title) continue;
      const disc = t.disk_number && t.disk_number > 0 ? t.disk_number : 1;
      if (disc > maxDisc) maxDisc = disc;
      const trackNumber = t.track_position && t.track_position > 0 ? t.track_position : i + 1;
      const featured = uniqueStrings([
        ...extractFeaturedFromTitle(t.title),
        ...(t.contributors || [])
          .filter((c) => c.name && normalizeText(c.name) !== normalizeText(artistName))
          .map((c) => c.name),
      ]);
      tracks.push({
        id: trackExternalId(t.id),
        deezerTrackId: t.id,
        title: t.title,
        disc,
        trackNumber,
        durationSec: Math.max(0, Math.round(t.duration || 0)),
        explicit: Boolean(t.explicit_lyrics),
        isrc: t.isrc || undefined,
        rank: t.rank || undefined,
        artistName: t.artist?.name || artistName,
        featuredArtists: featured.length > 0 ? featured : undefined,
      });
    }

    // Sort tracks cleanly by (disc, trackNumber).
    tracks.sort((a, b) => (a.disc - b.disc) || (a.trackNumber - b.trackNumber));

    const curation: string[] = [...(extra.extraCuration || [])].filter((tag) => {
      // Never tag compilations as "New Release" (e.g. posthumous Legacy greatest-hits packages).
      if (tag === "New Release" && releaseType === "compilation") return false;
      // Nor an album that is not out yet, whatever chart or editorial list named it.
      if (tag === "New Release" && unixSec > Math.floor(this.env.now() / 1000)) return false;
      return true;
    });
    if (this.isRecentRelease(unixSec) && (releaseType === "album" || releaseType === "ep")) {
      curation.push("New Release");
    }
    if (
      releaseType === "album" &&
      year > 0 &&
      year <= 2016 &&
      (extra.isClassicArtist || (detail.fans || 0) >= 80_000)
    ) {
      curation.push("Classic");
    }

    const totalDuration =
      detail.duration && detail.duration > 0
        ? detail.duration
        : tracks.reduce((acc, t) => acc + t.durationSec, 0);

    const canonical: CanonicalAlbum = {
      id: albumId,
      deezerAlbumId,
      artistId,
      deezerArtistId: detail.artist.id,
      artistName,
      title: detail.title,
      releaseDate,
      year,
      releaseType,
      genres,
      label: detail.label || "",
      upc: detail.upc || undefined,
      fans: detail.fans || 0,
      durationSec: totalDuration,
      trackCount: tracks.length,
      discCount: maxDisc,
      coverXL,
      coverBig,
      releaseGroupMbid,
      ...(releaseMbid ? { releaseMbid } : {}),
      ...(artistMbid ? { artistMbid } : {}),
      curation: uniqueStrings(curation),
      tracks,
    };

    if (incomplete) {
      // Never store a partial album: it would be served as the real one for 7 days.
      return { album: { ...canonical, incomplete: true }, status: "failed" };
    }
    this.cache.set(metaKey, canonical, 7 * DAY_MS);
    return { album: canonical, status: "ok" };
  }

  /**
   * Adds MusicBrainz to a stored album that was saved without it, in place. A busy gate or pause and a failed
   * call are no answer (asked again by the next caller that may ask); "no such release group" is remembered
   * on the copy so it is not asked again while the copy lives. Deezer data stays; MusicBrainz only adds.
   */
  private addMusicBrainz(album: CanonicalAlbum): boolean {
    const res = this.mb.lookupReleaseGroupResult(album.artistName, album.title);
    if (res.status === "miss") {
      album.mbChecked = true;
      return true;
    }
    if (res.status !== "ok") return false;
    const info = res.info;
    album.releaseGroupMbid = info.releaseGroupMbid;
    if (info.artistMbid) album.artistMbid = info.artistMbid;
    if (info.releaseMbid) album.releaseMbid = info.releaseMbid;
    // Deezer's own "album" is the default bucket: a compilation, live album, EP or single stays as Deezer said.
    if (album.releaseType === "album") {
      album.releaseType = classifyReleaseType(undefined, album.title, info.primaryType, info.secondaryTypes);
    }
    if (info.firstReleaseDate) {
      const mbParsed = parseReleaseDate(info.firstReleaseDate);
      if (mbParsed.year > 0 && (album.year === 0 || mbParsed.year < album.year)) {
        album.year = mbParsed.year;
        album.releaseDate = info.firstReleaseDate;
      }
    }
    if (!album.coverXL) {
      const caa = this.mb.getCoverArt(info.releaseGroupMbid);
      if (caa?.front1200) album.coverXL = caa.front1200;
      if (caa?.front500) album.coverBig = caa.front500;
    }
    return true;
  }

  /**
   * The curation tags an album is emitted with. A stored copy can disagree with the release date:
   * it may carry "New Release" before the album is out (stored before the date was checked; only
   * ever added to by loadCanonicalAlbumResult), or lack it although the album has since come out.
   * "New Release" is therefore decided here from the date and the release type, on every emit:
   * never before the release date, never for a compilation, never for an unknown date.
   */
  private emittedCuration(album: CanonicalAlbum, unixSec: number): string[] {
    // "Charting" is decided from the current chart record (refreshChartNow), never from a stored copy or the seed.
    const curation = album.curation.filter((tag) => tag !== "Charting");
    if (this.chartNowRec().albums[album.id]) curation.push("Charting");
    if (this.isUnreleased(unixSec) || album.releaseType === "compilation") {
      return curation.filter((tag) => tag !== "New Release");
    }
    if (
      !curation.includes("New Release") &&
      this.isRecentRelease(unixSec) &&
      (album.releaseType === "album" || album.releaseType === "ep")
    ) {
      return [...curation, "New Release"];
    }
    return curation;
  }

  /**
   * Sweep the stored `album_v2:` copies for ones whose emitted "New Release" tag differs from the
   * stored one (an unreleased album that still carries it, an album that came out since it was
   * stored), and return their re-emitted items. Bounded, no network: ONE key listing (names only),
   * then at most SWEEP_MAX_READS reads (and a write of each corrected copy) from a persisted position (a pass over a full store takes a
   * few calls), at most SWEEP_MAX_UPSERTS items and `budgetMs` of wall time.
   */
  private sweepNewReleaseDrift(budgetMs: number, seedArtists: ArtistSeedEntry[]): KindItem[] {
    const out: KindItem[] = [];
    if (budgetMs < 500) return out;
    const startMs = this.env.now();
    let keys: string[];
    try {
      keys = this.env.kv.list("album_v2:al-").filter((k) => /^album_v2:al-\d+$/.test(k)).sort();
    } catch (err) {
      rethrowHostFault(err);
      return out;
    }
    if (keys.length === 0) return out;
    const after = this.cache.get<string>(NEW_RELEASE_SWEEP_KEY) || "";
    const first = keys.findIndex((k) => k > after);
    const ordered = first <= 0 ? keys : [...keys.slice(first), ...keys.slice(0, first)];
    const parentMap = this.cache.get<Record<string, number>>("exp:alb_parent:v1") || {};
    // Artists Ether is known to hold: the curated seed artists, which /browse emits.
    const knownArtists = new Set(seedArtists.map((a) => a.deezerId));
    const ownerOf = (album: CanonicalAlbum): string => {
      const preferred = parentMap[String(album.deezerAlbumId)];
      if (preferred && preferred > 0) return artistExternalId(preferred);
      const owner = seedArtists.find(
        (a) => a.chartAlbumIds.includes(album.deezerAlbumId) || a.newReleaseAlbumIds.includes(album.deezerAlbumId)
      );
      return owner ? artistExternalId(owner.deezerId) : "";
    };
    let held: Record<string, HeldAlbum> | null = null;
    let reads = 0;
    let last = after;
    for (const key of ordered) {
      if (reads >= SWEEP_MAX_READS || out.length >= SWEEP_MAX_UPSERTS || this.env.now() - startMs > budgetMs) break;
      reads++;
      last = key;
      const album = this.cache.get<CanonicalAlbum>(key);
      if (!album || album.incomplete || !Array.isArray(album.curation) || !album.releaseDate || !album.tracks?.length) continue;
      const { unixSec } = parseReleaseDate(album.releaseDate);
      if (this.isUnreleased(unixSec)) {
        // Not out yet: Ether must not hold it. Held (and so deleted, then brought back on its day);
        // never re-emitted here, and the stored copy is left as it is.
        held ||= this.heldMap();
        if (!held[album.id]) held[album.id] = { releaseSec: unixSec, parentId: ownerOf(album) || album.artistId || "", title: album.title };
        continue;
      }
      const emitted = this.emittedCuration(album, unixSec);
      if (emitted.includes("New Release") === album.curation.includes("New Release")) continue;
      // Emit under the parent the host most likely holds the album under: the override recorded by
      // browse/expand, else the seed artist that lists it as a chart/new-release album (where the
      // refresh above places it), else the album's own artist when that artist is a seed artist
      // (/browse emitted it). Any other parent is a guess that could move the album, so then
      // nothing is emitted and the stored copy is left unchanged, for a later pass to try again.
      let parentId = ownerOf(album);
      if (!parentId && album.deezerArtistId && knownArtists.has(album.deezerArtistId)) parentId = artistExternalId(album.deezerArtistId);
      if (!parentId) continue;
      // Store the corrected tags, so the copy is in step and not found (and re-emitted) again.
      this.cache.set(key, { ...album, curation: emitted }, 7 * DAY_MS);
      const item = this.buildAlbumItem({ ...album, curation: emitted });
      item.parentId = parentId;
      out.push(item);
    }
    if (held) {
      this.markTwins(held);
      this.saveHeld(held);
    }
    this.cache.set(NEW_RELEASE_SWEEP_KEY, last === ordered[ordered.length - 1] ? "" : last, 7 * DAY_MS);
    return out;
  }

  buildAlbumItem(album: CanonicalAlbum, chartBonus = 0): KindItem {
    const safeIndex = computeAlbumOrderIndex(album);
    const { year, unixSec } = parseReleaseDate(album.releaseDate);
    const effectiveYear = album.year || year;
    const decade = decadeOfYear(effectiveYear);
    const curation = this.emittedCuration(album, unixSec);
    const rating = popularityToRating(album.fans, chartBonus);

    const summaryParts: string[] = [];
    summaryParts.push(album.artistName);
    if (effectiveYear > 0) summaryParts.push(String(effectiveYear));
    if (album.genres[0]) summaryParts.push(album.genres[0]);
    summaryParts.push(`${album.trackCount} track${album.trackCount === 1 ? "" : "s"}`);
    if (album.durationSec > 0) summaryParts.push(formatDuration(album.durationSec));
    if (album.label) summaryParts.push(album.label);

    const fields: Record<string, unknown> = {
      genres: album.genres,
      decade,
      curation,
      releaseType: album.releaseType,
      popularity: album.fans,
      artistName: album.artistName,
      albumTitle: album.title,
      duration: album.durationSec,
      trackCount: album.trackCount,
      discCount: album.discCount,
    };
    if (album.label) fields.label = album.label;
    if (album.upc) fields.upc = album.upc;
    if (album.releaseGroupMbid) fields.releaseGroupMbid = album.releaseGroupMbid;
    if (album.releaseMbid) fields.releaseMbid = album.releaseMbid;
    if (album.artistMbid) fields.artistMbid = album.artistMbid;

    return {
      id: album.id,
      level: "album",
      parentId: album.artistId,
      index: safeIndex,
      title: album.title,
      summary: summaryParts.join(" · "),
      year: effectiveYear || undefined,
      released: unixSec || undefined,
      rating,
      childCount: album.trackCount,
      leafCount: album.trackCount,
      art: makeArt(album.coverXL, album.coverBig),
      fields,
      hints: {
        albumId: album.id,
        deezerAlbumId: album.deezerAlbumId,
        deezerArtistId: album.deezerArtistId,
        artistName: album.artistName,
        albumTitle: album.title,
        year: effectiveYear,
        releaseType: album.releaseType,
        trackCount: album.trackCount,
        discCount: album.discCount,
        upc: album.upc,
        releaseGroupMbid: album.releaseGroupMbid,
      },
      etag: `al4-${album.deezerAlbumId}-${album.trackCount}-${curation.length}-${safeIndex}`,
    };
  }

  buildTrackItems(album: CanonicalAlbum): KindItem[] {
    const { year, unixSec } = parseReleaseDate(album.releaseDate);
    const effectiveYear = album.year || year;
    const decade = decadeOfYear(effectiveYear);
    const art = makeArt(album.coverXL, album.coverBig);

    return album.tracks.map((tr, idx) => {
      const rankRating = tr.rank
        ? Math.min(9.9, Math.max(5.5, 5.5 + (Math.min(tr.rank, 1_000_000) / 1_000_000) * 4.2))
        : popularityToRating(album.fans, 0);

      const fields: Record<string, unknown> = {
        genres: album.genres,
        decade,
        releaseType: album.releaseType,
        artistName: tr.artistName || album.artistName,
        albumTitle: album.title,
        disc: tr.disc,
        duration: tr.durationSec,
        explicit: tr.explicit,
        popularity: tr.rank || album.fans,
      };
      if (tr.isrc) fields.isrc = tr.isrc;
      if (tr.featuredArtists && tr.featuredArtists.length > 0) {
        fields.featuredArtists = tr.featuredArtists;
      }
      // "Top songs": a track on the current chart (refreshChartNow) carries the tag; no other track has curation.
      if (this.chartNowRec().tracks[tr.id]) fields.curation = ["Charting"];

      return {
        id: tr.id,
        level: "track",
        parentId: album.id,
        index: idx + 1,
        title: tr.title,
        summary: `${tr.artistName || album.artistName} · ${album.title} · ${formatDuration(tr.durationSec)}`,
        year: effectiveYear || undefined,
        released: unixSec || undefined,
        rating: Math.round(rankRating * 10) / 10,
        playable: true,
        art,
        fields,
        recording: recordingOf(tr.isrc),
        hints: {
          albumId: album.id,
          deezerAlbumId: album.deezerAlbumId,
          deezerTrackId: tr.deezerTrackId,
          deezerArtistId: album.deezerArtistId,
          artistName: album.artistName,
          trackArtistName: tr.artistName || album.artistName,
          albumTitle: album.title,
          year: effectiveYear,
          releaseType: album.releaseType,
          disc: tr.disc,
          trackNumber: tr.trackNumber,
          trackCount: album.trackCount,
          discCount: album.discCount,
          durationSec: tr.durationSec,
          isrc: tr.isrc,
          upc: album.upc,
        },
        etag: `tr5-${tr.deezerTrackId}-${tr.disc}-${idx + 1}-${tr.durationSec}`,
      };
    });
  }

  /**
   * Choose the best non-duplicate albums for an artist (charting/new releases + highest-fan studio albums).
   */
  selectArtistAlbums(
    deezerArtistId: number,
    seedEntry?: ArtistSeedEntry,
    maxAlbums = 4
  ): Array<{ albumId: number; extraCuration: string[] }> {
    const rawAlbums = this.dz.getArtistAlbums(deezerArtistId, 30);
    const chosen: Array<{ albumId: number; extraCuration: string[] }> = [];
    const seenIds = new Set<number>();
    const seenTitleKeys = new Set<string>();

    const addAlbum = (albumId: number, title: string, extraCuration: string[]) => {
      if (!albumId || seenIds.has(albumId)) return false;
      const tKey = normalizeText(stripEditionSuffix(title));
      if (tKey && seenTitleKeys.has(tKey)) return false;
      seenIds.add(albumId);
      if (tKey) seenTitleKeys.add(tKey);
      chosen.push({ albumId, extraCuration: uniqueStrings(extraCuration) });
      return true;
    };

    const byId = new Map<number, DeezerAlbumSummary>();
    for (const a of rawAlbums) {
      if (a && a.id) byId.set(a.id, a);
    }

    // 1. Seed charting / new-release albums first
    if (seedEntry) {
      for (const cid of seedEntry.chartAlbumIds) {
        if (chosen.length >= maxAlbums) break;
        const known = byId.get(cid);
        const cur: string[] = [];
        if (seedEntry.newReleaseAlbumIds.includes(cid)) cur.push("New Release");
        addAlbum(cid, known?.title || String(cid), cur);
      }
    }

    // Filter artist's discography: prefer clean studio albums & EPs over remixes/B-sides/live/compilations/variants
    const studioAlbums = rawAlbums.filter((a) => {
      if (isDerivativeAlbumEdition(a.title) || isRemixOrBSideEdition(a.title)) return false;
      const rt = classifyReleaseType(a.record_type, a.title);
      return rt === "album" || rt === "ep";
    });
    const nonDerivative = rawAlbums.filter(
      (a) => !isDerivativeAlbumEdition(a.title) && !isRemixOrBSideEdition(a.title)
    );
    const pool = studioAlbums.length > 0 ? studioAlbums : nonDerivative.length > 0 ? nonDerivative : rawAlbums;

    // 2. For non-classic artists (or genuinely popular recent studio releases), include newest original album
    const originalByDate = pool
      .filter((a) => !isReissueEdition(a.title) && classifyReleaseType(a.record_type, a.title) === "album")
      .sort((a, b) => {
        const da = parseReleaseDate(a.release_date).unixSec;
        const db = parseReleaseDate(b.release_date).unixSec;
        return db - da;
      });
    const newest = originalByDate[0];
    if (newest && chosen.length < maxAlbums) {
      const { unixSec } = parseReleaseDate(newest.release_date);
      // Avoid putting low-fan vault/archival drops ahead of a classic artist's iconic studio albums.
      const isStrongRecent = this.isRecentRelease(unixSec) && (!seedEntry?.classic || (newest.fans || 0) >= 25_000);
      if (isStrongRecent || !seedEntry?.classic) {
        const cur = this.isRecentRelease(unixSec) ? ["New Release"] : [];
        addAlbum(newest.id, newest.title, cur);
      }
    }

    // 3. Highest-fan studio albums (the artist's essential / classic albums)
    const byFans = [...pool].sort((a, b) => {
      const aIsAlbum = classifyReleaseType(a.record_type, a.title) === "album" ? 1 : 0;
      const bIsAlbum = classifyReleaseType(b.record_type, b.title) === "album" ? 1 : 0;
      if (aIsAlbum !== bIsAlbum) return bIsAlbum - aIsAlbum;
      const aReissue = isReissueEdition(a.title) ? 1 : 0;
      const bReissue = isReissueEdition(b.title) ? 1 : 0;
      // Prefer canonical original release over an equally popular reissue
      const aScore = (a.fans || 0) * (aReissue ? 0.65 : 1);
      const bScore = (b.fans || 0) * (bReissue ? 0.65 : 1);
      return bScore - aScore;
    });
    for (const al of byFans) {
      if (chosen.length >= maxAlbums) break;
      const cur: string[] = [];
      if (seedEntry?.classic) cur.push("Classic");
      addAlbum(al.id, al.title, cur);
    }

    return chosen;
  }

  /**
   * POST /ether/v1/kinds/music/browse
   * Walks artist -> album -> track and artist -> concert cleanly with cursor pagination.
   */
  browse(req: KindBrowseRequest): KindPage {
    const page = this.browseRaw(req);
    return { ...page, items: this.hideUnreleased(page.items) };
  }

  private browseRaw(req: KindBrowseRequest): KindPage {
    if (req.level === "playlist") return this.browsePlaylists(String(req.cursor || ""));
    const level = (req.level || "artist") as "artist" | "album" | "track" | "concert";
    const limit = Math.max(1, Math.min(200, Number(req.limit || 200)));
    const offset = Math.max(0, Number(req.cursor || 0) || 0);
    const caps = sizeCaps(this.settings.curatedSize);

    if (level === "artist") {
      if (offset === 0) {
        this.cache.sweepLegacyBloat(120);
      }
      const seed = this.getCuratedSeed(false);
      // Paginate artist hydration in chunks of <= 18 per page so Wave 0 stays well under Deezer's 50/5s window.
      const pageSize = Math.min(limit, 18);
      const rawSlice = seed.artists.slice(offset, offset + pageSize);
      const enriched: KindItem[] = [];
      let consecutiveMisses = 0;
      for (const entry of rawSlice) {
        if (!entry.pictureXL && consecutiveMisses >= 3) {
          enriched.push(this.buildArtistItem(entry));
          continue;
        }
        const hydrated = this.enrichArtistSeedEntry(entry);
        if (!hydrated.pictureXL) consecutiveMisses++;
        else consecutiveMisses = 0;
        enriched.push(this.buildArtistItem(hydrated));
      }
      this.recordArtlessArtists(enriched);
      const nextCursor = offset + rawSlice.length < seed.artists.length ? String(offset + rawSlice.length) : undefined;
      return { items: enriched, nextCursor, total: seed.artists.length };
    }

    if (level === "album") {
      const deezerArtistId = parseNumericId(String(req.parentId || ""), "ar-");
      if (!deezerArtistId) return { items: [] };
      const seed = this.getCuratedSeed(false);
      const seedEntry = seed.artists.find((a) => a.deezerId === deezerArtistId);
      const chosen = this.selectArtistAlbums(deezerArtistId, seedEntry, caps.albumsPerArtist);

      const albums: KindItem[] = [];
      for (let i = 0; i < chosen.length; i++) {
        const canonical = this.loadCanonicalAlbum(chosen[i].albumId, {
          artistGenres: seedEntry?.genres,
          extraCuration: chosen[i].extraCuration,
          isClassicArtist: seedEntry?.classic,
          // Keep initial bulk sync fast; MusicBrainz enriches on /resolve, /items/:id, and /changes.
          allowMusicBrainz: false,
        });
        if (!canonical) continue;
        // Ensure parentId matches requested artist (for collab/featured albums that credit another primary artist)
        const item = this.buildAlbumItem(canonical, seedEntry?.chartBonus || 0);
        if (canonical.deezerArtistId && canonical.deezerArtistId !== deezerArtistId) {
          this.recordAlbumParentOverrides([[canonical.deezerAlbumId, deezerArtistId]]);
        }
        item.parentId = artistExternalId(deezerArtistId);
        albums.push(item);
      }

      const slice = albums.slice(offset, offset + limit);
      const nextCursor = offset + slice.length < albums.length ? String(offset + slice.length) : undefined;
      return { items: slice, nextCursor, total: albums.length };
    }

    if (level === "track") {
      const deezerAlbumId = parseNumericId(String(req.parentId || ""), "al-");
      if (!deezerAlbumId) return { items: [] };
      const canonical = this.loadCanonicalAlbum(deezerAlbumId, { allowMusicBrainz: false });
      if (!canonical) return { items: [] };
      const tracks = this.buildTrackItems(canonical);
      const slice = tracks.slice(offset, offset + limit);
      const nextCursor = offset + slice.length < tracks.length ? String(offset + slice.length) : undefined;
      return { items: slice, nextCursor, total: tracks.length };
    }

    if (level === "concert") {
      const parentRaw = String(req.parentId || "").trim();
      let list: CuratedConcert[];
      if (parentRaw) {
        const deezerArtistId = parseNumericId(parentRaw, "ar-");
        if (!deezerArtistId) return { items: [] };
        list = getCuratedConcertsForArtist(deezerArtistId);
      } else {
        list = CURATED_CONCERTS;
      }
      const items = list.map((c, idx) => buildConcertItem(c, idx + 1));
      const slice = items.slice(offset, offset + limit);
      const nextCursor = offset + slice.length < items.length ? String(offset + slice.length) : undefined;
      return { items: slice, nextCursor, total: items.length };
    }

    return { items: [] };
  }

  /**
   * Record any stub artists (0 albums in batch) and stub albums (0 tracks in batch)
   * created by live search() or expand() into a small bounded KV queue for later
   * draining in changes(), avoiding O(N) full-library scans.
   */
  recordStubsFromItems(items: KindItem[]): void {
    if (!items || items.length === 0) return;

    const artistsWithAlbums = new Set<string>();
    const albumsWithTracks = new Set<string>();
    const stubAlbums: string[] = [];
    const stubArtists: string[] = [];

    for (const it of items) {
      if (!it || !it.id) continue;
      if (it.level === "album" && it.parentId) artistsWithAlbums.add(it.parentId);
      if (it.level === "track" && it.parentId) albumsWithTracks.add(it.parentId);
    }
    for (const it of items) {
      if (!it || !it.id) continue;
      if (it.level === "album" && !albumsWithTracks.has(it.id)) {
        stubAlbums.push(it.id);
      } else if (it.level === "artist" && !artistsWithAlbums.has(it.id)) {
        stubArtists.push(it.id);
      }
    }
    if (stubAlbums.length === 0 && stubArtists.length === 0) return;

    const nowMs = this.env.now();
    const tried = pruneAndCapTried(this.cache.get<Record<string, number>>(BACKFILL_TRIED_KEY), nowMs);
    const existingRaw = this.cache.get<StubBackfillEntry[]>(BACKFILL_QUEUE_KEY);
    const queue: StubBackfillEntry[] = Array.isArray(existingRaw)
      ? existingRaw.filter((e) => e && (e.kind === "artist" || e.kind === "album" || e.kind === "artistArt") && typeof e.id === "string")
      : [];
    const queuedIds = new Set(queue.map((e) => e.id));

    let added = 0;
    // Queue stub albums ahead of stub artists (cheaper and immediately makes albums playable).
    for (const id of stubAlbums) {
      if (queuedIds.has(id) || tried[id]) continue;
      queuedIds.add(id);
      queue.push({ kind: "album", id, queuedAt: nowMs });
      added++;
    }
    for (const id of stubArtists) {
      if (queuedIds.has(id) || tried[id]) continue;
      queuedIds.add(id);
      queue.push({ kind: "artist", id, queuedAt: nowMs });
      added++;
    }
    if (added === 0) return;

    // Enforce bounded queue cap (drop oldest entries if over limit).
    const bounded = queue.length > MAX_BACKFILL_QUEUE ? queue.slice(queue.length - MAX_BACKFILL_QUEUE) : queue;
    this.cache.set(BACKFILL_QUEUE_KEY, bounded, BACKFILL_QUEUE_TTL_MS);
  }

  /**
   * Drain queued stub artists and stub albums within a strict time budget.
   * Zero-cost instant no-op when the queue is empty; never scans the whole library.
   * Propagates __ETHER_FAULT__ and abort errors instead of swallowing them.
   */
  drainStubBackfill(budgetMs: number): KindItem[] {
    if (!(budgetMs > 1500)) return [];

    const existingRaw = this.cache.get<StubBackfillEntry[]>(BACKFILL_QUEUE_KEY);
    const queue: StubBackfillEntry[] = Array.isArray(existingRaw)
      ? existingRaw.filter((e) => e && (e.kind === "artist" || e.kind === "album" || e.kind === "artistArt") && typeof e.id === "string")
      : [];
    if (queue.length === 0) return [];

    const startMs = this.env.now();
    const left = () => budgetMs - (this.env.now() - startMs);
    const nowMs = this.env.now();
    const tried = pruneAndCapTried(this.cache.get<Record<string, number>>(BACKFILL_TRIED_KEY), nowMs);

    const out: KindItem[] = [];
    const seenOut = new Set<string>();
    const pushOut = (it: KindItem) => {
      if (!it || !it.id || seenOut.has(it.id)) return;
      seenOut.add(it.id);
      out.push(it);
    };

    const remaining: StubBackfillEntry[] = [];
    const deferredAlbums: StubBackfillEntry[] = [];
    let completedAlbums = 0;
    let completedArtists = 0;
    let hitRateLimit = false;

    // Portraits first: one cheap read each, and they are what a viewer sees first.
    queue.sort((a, b) => Number(b.kind === "artistArt") - Number(a.kind === "artistArt"));
    const seedArtists = queue.some((e) => e.kind === "artistArt") ? this.getCuratedSeed(false).artists : [];
    for (let i = 0; i < queue.length; i++) {
      const entry = queue[i];
      if (entry.kind === "artistArt") {
        if (tried[`art:${entry.id}`]) continue;
        if (hitRateLimit || left() < 600) {
          remaining.push(entry);
          continue;
        }
        const deezerId = parseNumericId(entry.id, "ar-");
        const seedEntry = seedArtists.find((a) => a.deezerId === deezerId);
        tried[`art:${entry.id}`] = this.env.now();
        if (!deezerId || !seedEntry) continue;
        try {
          const hydrated = this.enrichArtistSeedEntry(seedEntry);
          const xl = cleanArtUrl(hydrated.pictureXL);
          const big = cleanArtUrl(hydrated.pictureBig);
          if (xl || big) {
            this.cache.set(`${ARTIST_ART_KEY}${deezerId}`, { xl, big }, 30 * DAY_MS);
            pushOut(this.buildArtistItem(hydrated));
            completedArtists++;
          }
        } catch (err) {
          rethrowHostFault(err);
          if (err instanceof RateLimitError) {
            hitRateLimit = true;
            delete tried[`art:${entry.id}`];
            remaining.push(entry);
          }
        }
        continue;
      }
      if (tried[entry.id]) continue;

      const minNeeded = entry.kind === "artist" ? 2500 : 1200;
      if (hitRateLimit || left() < minNeeded) {
        remaining.push(entry);
        continue;
      }

      if (entry.kind === "album") {
        try {
          const tracks = this.browse({ level: "track", parentId: entry.id, limit: 200 }).items || [];
          tried[entry.id] = this.env.now();
          if (tracks.length > 0) {
            const cachedCanonical = this.cache.get<CanonicalAlbum>(`album_v2:${entry.id}`);
            if (cachedCanonical) pushOut(this.buildAlbumItem(cachedCanonical));
            for (const tr of tracks) pushOut(tr);
            completedAlbums++;
          }
        } catch (err) {
          rethrowHostFault(err);
          if (err instanceof RateLimitError) {
            hitRateLimit = true;
            remaining.push(entry);
          } else {
            tried[entry.id] = this.env.now();
            this.env.log("warn", `backfill: failed album ${entry.id}: ${err instanceof Error ? err.message : String(err)}`);
          }
        }
        continue;
      }

      // entry.kind === "artist"
      try {
        const albums = this.browse({ level: "album", parentId: entry.id, limit: 50 }).items || [];
        const concerts = this.browse({ level: "concert", parentId: entry.id, limit: 20 }).items || [];
        tried[entry.id] = this.env.now();
        for (const co of concerts) pushOut(co);
        for (const alb of albums) {
          pushOut(alb);
          if (left() < 1200) {
            deferredAlbums.push({ kind: "album", id: alb.id, queuedAt: nowMs });
            continue;
          }
          try {
            const tracks = this.browse({ level: "track", parentId: alb.id, limit: 200 }).items || [];
            tried[alb.id] = this.env.now();
            for (const tr of tracks) pushOut(tr);
          } catch (trackErr) {
            rethrowHostFault(trackErr);
            if (trackErr instanceof RateLimitError) {
              hitRateLimit = true;
              deferredAlbums.push({ kind: "album", id: alb.id, queuedAt: nowMs });
            } else {
              tried[alb.id] = this.env.now();
              this.env.log("warn", `backfill: failed tracks for ${alb.id}: ${trackErr instanceof Error ? trackErr.message : String(trackErr)}`);
            }
          }
        }
        if (albums.length > 0 || concerts.length > 0) completedArtists++;
      } catch (err) {
        rethrowHostFault(err);
        if (err instanceof RateLimitError) {
          hitRateLimit = true;
          remaining.push(entry);
        } else {
          tried[entry.id] = this.env.now();
          this.env.log("warn", `backfill: failed artist ${entry.id}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    }

    const nextQueue = [...deferredAlbums, ...remaining].slice(0, MAX_BACKFILL_QUEUE);
    if (nextQueue.length > 0) {
      this.cache.set(BACKFILL_QUEUE_KEY, nextQueue, BACKFILL_QUEUE_TTL_MS);
    } else {
      this.cache.delete(BACKFILL_QUEUE_KEY);
    }
    this.cache.set(BACKFILL_TRIED_KEY, pruneAndCapTried(tried, this.env.now()), 7 * DAY_MS);

    if (out.length > 0) {
      this.env.log(
        "info",
        `backfill: completed ${completedArtists} artists and ${completedAlbums} albums (${out.length} items, ${nextQueue.length} queued)`
      );
    }
    return out;
  }

  /**
   * POST /ether/v1/kinds/music/changes
   * Incremental 6h chart/new-release refresh. Deletes are only country chart playlists the owner
   * dropped from the setting, so viewer-searched,
   * expanded, saved, and played items are NEVER wiped out by a full rewalk diff.
   */
  changes(since: string): KindChangePage {
    // The initial probe only records the baseline cursor: no work, no delete send.
    if (!since) return this.changesRaw(since);
    const callStartMs = this.env.now();
    this.genreMemo = null;
    this.fillIntake = [];
    this.lookupMemo = null;
    this.staged = [];
    this.stagedFill = new Map();
    this.chartFill = [];
    this.chartNowMemo = null;
    // One deadline for the whole call: no Deezer, MusicBrainz or host read starts after READ_DEADLINE_MS.
    this.deadlineAt = callStartMs + READ_DEADLINE_MS;
    this.cache.setDeadline(this.deadlineAt);
    try {
      this.mergeUnreleasedSeed();
      const page = this.changesRaw(since);
      const hidden = this.hideUnreleased(page.upserts || []);
      const upserts = [...hidden];
      const ids = new Set(upserts.map((u) => u.id));
      // The release-day loads get what is left before the read deadline, at most RELEASE_FETCH_BUDGET_MS.
      const fetchBudgetMs = Math.min(RELEASE_FETCH_BUDGET_MS, READ_DEADLINE_MS - (this.env.now() - callStartMs));
      for (const it of this.releaseHeldAlbums(ids, fetchBudgetMs)) {
        ids.add(it.id);
        upserts.push(it);
      }
      const deletes = [...(page.deletes || [])];
      for (const id of this.heldDeletes(ids)) if (!deletes.includes(id)) deletes.push(id);
      return { ...page, upserts, deletes };
    } finally {
      this.cache.setDeadline(0);
      this.deadlineAt = Number.POSITIVE_INFINITY;
    }
  }

  /**
   * Ids of held albums to delete from Ether on this call: still unreleased, not upserted on this
   * very page, sent fewer than HELD_DELETE_SENDS times (a lost response does not lose a delete;
   * deleting an id the host no longer holds is a no-op). At most CHANGES_MAX_DELETES per call, the
   * rest on later calls. The entry stays after its sends: release day needs it (releaseHeldAlbums).
   */
  private heldDeletes(upsertIds: Set<string>): string[] {
    if (Object.keys(this.heldMap()).length === 0) return [];
    let due: string[] = [];
    this.mutateHeld((held) => {
      const candidates = Object.keys(held)
        .filter((id) => this.isUnreleased(held[id].releaseSec) && (held[id].sent || 0) < HELD_DELETE_SENDS && !upsertIds.has(id))
        .sort((a, b) => (held[a].sent || 0) - (held[b].sent || 0) || held[a].releaseSec - held[b].releaseSec || (a < b ? -1 : 1))
        .slice(0, CHANGES_MAX_DELETES);
      due = [];
      for (const id of candidates) {
        // The latest date wins: a known current date that says the album is out cancels the delete
        // and drops the stale entry (a seed or sweep date Deezer has since moved earlier).
        const known = this.knownAlbumInfo(id).sec;
        if (known > 0 && !this.isUnreleased(known)) {
          if ((held[id].sent || 0) > 0) held[id].releaseSec = known;
          else delete held[id];
          continue;
        }
        held[id].sent = (held[id].sent || 0) + 1;
        due.push(id);
      }
    });
    return due;
  }

  /**
   * Release day: held albums whose date has come go back to Ether, with their tracks, under the
   * parent they were held with. A stored full copy is used; otherwise the album is loaded through
   * the canonical loader (at most RELEASE_MAX_FETCHES loads and RELEASE_FETCH_BUDGET_MS per call).
   * A failed or unfinished load keeps the entry for a later call; after RELEASE_GIVE_UP_MS of
   * failing it is dropped. At most RELEASE_MAX_PER_CALL albums per call.
   */
  private releaseHeldAlbums(upsertIds: Set<string>, fetchBudgetMs: number): KindItem[] {
    const held = this.heldMap();
    const nowSec = Math.floor(this.env.now() / 1000);
    const due = Object.keys(held)
      .filter((id) => !this.isUnreleased(held[id].releaseSec) && held[id].releaseSec <= nowSec)
      .sort((a, b) => held[a].releaseSec - held[b].releaseSec || (a < b ? -1 : 1));
    if (due.length === 0) return [];
    const out: KindItem[] = [];
    const startMs = this.env.now();
    let fetches = 0;
    let rateLimited = false;
    // Changes are applied to a fresh read of the map at the end (other requests write it meanwhile).
    const ops: Array<(h: Record<string, HeldAlbum>) => void> = [];
    let released = 0;
    for (const id of due) {
      if (released >= RELEASE_MAX_PER_CALL) break;
      const entry = held[id];
      if (entry.readd === false) {
        // Delete-only entry: nothing to bring back.
        ops.push((h) => { delete h[id]; });
        continue;
      }
      const deezerId = parseNumericId(id, "al-");
      if (!deezerId) {
        ops.push((h) => { delete h[id]; });
        continue;
      }
      let album: LoadedAlbum | null = this.cache.get<LoadedAlbum>(`album_v2:${id}`);
      if (!album || album.incomplete || !Array.isArray(album.tracks) || album.tracks.length === 0) {
        album = null;
        if (rateLimited || fetches >= RELEASE_MAX_FETCHES || this.env.now() - startMs >= fetchBudgetMs || fetchBudgetMs < 500) continue;
        // A load that failed in this 6 h bucket waits for the next one (the refresh may poll every 15 minutes).
        if (entry.failAt && Math.floor(entry.failAt / (6 * HOUR_MS)) === Math.floor(this.env.now() / (6 * HOUR_MS))) continue;
        fetches++;
        let failed = false;
        try {
          const res = this.loadCanonicalAlbumResult(deezerId, {
            allowMusicBrainz: false,
            timeoutMs: Math.max(500, Math.min(2_000, fetchBudgetMs - (this.env.now() - startMs))),
          });
          if (res.album && !res.album.incomplete && res.album.tracks.length > 0) album = res.album;
          else failed = true;
        } catch (err) {
          rethrowHostFault(err);
          failed = true;
          if (err instanceof RateLimitError) rateLimited = true;
        }
        if (failed || !album) {
          const nowMs = this.env.now();
          ops.push((h) => { if (h[id]) h[id].failAt = nowMs; });
          if (!entry.failSince) {
            ops.push((h) => { if (h[id] && !h[id].failSince) h[id].failSince = nowMs; });
          } else if (nowMs - entry.failSince > RELEASE_GIVE_UP_MS) {
            ops.push((h) => { delete h[id]; });
          }
          continue;
        }
      }
      const { unixSec } = parseReleaseDate(album.releaseDate);
      if (this.isUnreleased(unixSec)) {
        // The date moved: keep it hidden until the new one.
        ops.push((h) => {
          if (!h[id]) return;
          h[id].releaseSec = unixSec;
          delete h[id].sent;
        });
        continue;
      }
      // Sent on RELEASE_UPSERT_SENDS consecutive calls, then forgotten.
      const sends = (entry.relSent || 0) + 1;
      ops.push((h) => {
        if (!h[id]) return;
        if (sends >= RELEASE_UPSERT_SENDS) delete h[id];
        else h[id].relSent = sends;
      });
      released++;
      if (upsertIds.has(id)) continue;
      const item = this.buildAlbumItem(album);
      if (entry.parentId) item.parentId = entry.parentId;
      out.push(item);
      for (const tr of this.buildTrackItems(album)) out.push(tr);
    }
    if (ops.length > 0) this.mutateHeld((h) => { for (const op of ops) op(h); });
    return out;
  }

  private changesRaw(since: string): KindChangePage {
    this.cache.sweepLegacyBloat(120);
    const bucket = this.currentBucket();
    // Initial probe after /browse walk: record baseline cursor without duplicating work.
    if (!since) {
      return { upserts: [], deletes: [], nextCursor: bucket, complete: true };
    }
    // Each response carries a number in its cursor. The host stores the cursor of a response only
    // after it has stored that response's items (internal/pluginitems/sync.go: syncViaChanges
    // returns an error before res is used, and the cursor UPDATE at sync.go:432-434 runs only when
    // syncErr == nil), and sends it back as `since`. So `since` at or past the number of an earlier
    // response proves that response was stored; a `since` below it proves it was not (lost).
    const { base: sinceBase, seq: sinceSeq, numbered } = splitCursor(since);
    this.sinceSeq = sinceSeq;
    this.sinceNumbered = numbered;
    this.promoteCharts(sinceSeq);
    this.callSeq = Math.max(this.cache.get<number>(CHANGES_SEQ_KEY) || 0, sinceSeq) + 1;
    this.cache.set(CHANGES_SEQ_KEY, this.callSeq, 3650 * DAY_MS);
    const nextCursor = `${bucket}.${this.callSeq}`;
    if (sinceBase === bucket) {
      const sameStart = this.env.now();
      const upserts: KindItem[] = [];
      const seen = new Set<string>();
      const removed = this.removedCharts();
      const push = (it: KindItem) => {
        if (it?.id && !seen.has(it.id)) {
          seen.add(it.id);
          upserts.push(it);
        }
      };
      this.refreshPlaylists(bucket, Math.min(12_000, this.deadlineAt - this.env.now()), push);
      this.sendStaged(bucket, FILL_BUDGET_MS, push);
      for (const it of this.drainStubBackfill(18_000 - (this.env.now() - sameStart))) {
        if (!seen.has(it.id)) upserts.push(it);
      }
      return { upserts, deletes: removed, nextCursor, complete: true };
    }

    // Refresh curated artists, video concerts & top albums cleanly (broader refresh on v6 migration).
    const isMigration = !since.startsWith("v6-");
    const seed = this.getCuratedSeed(true);
    const upserts: KindItem[] = [];
    const seenIds = new Set<string>();
    const pushItem = (it: KindItem) => {
      if (!it || !it.id || seenIds.has(it.id)) return;
      seenIds.add(it.id);
      upserts.push(it);
    };
    const startMs = this.env.now();

    // On v5 migration, re-emit all curated video concert artists + all 82 concerts so an
    // incremental sync immediately refreshes concert artwork & metadata without fullWalk
    // (bounded Deezer artist hydrations so we never trip 429).
    if (isMigration) {
      const concertArtists = seed.artists.filter((a) => a.hasConcert);
      let hydratedCount = 0;
      for (const ar of concertArtists) {
        let current = ar;
        if (!current.pictureXL && hydratedCount < 14 && this.env.now() - startMs < 10000) {
          try {
            current = this.enrichArtistSeedEntry(ar);
            hydratedCount++;
          } catch (err) {
            rethrowHostFault(err);
            // Respect Deezer rate limit gracefully; artist portrait fills on next refresh/browse.
            hydratedCount = 14;
          }
        }
        pushItem(this.buildArtistItem(current));
        const concerts = getCuratedConcertsForArtist(current.deezerId);
        for (let ci = 0; ci < concerts.length; ci++) {
          pushItem(buildConcertItem(concerts[ci], ci + 1));
        }
      }
      // Guarantee every curated concert is emitted even if its artist wasn't in the capped slice.
      for (const c of CURATED_CONCERTS) {
        const cid = `co-${c.slug}`;
        if (!seenIds.has(cid)) {
          pushItem(buildConcertItem(c, 1));
        }
      }
    }

    const maxArtists = isMigration ? Math.min(seed.artists.length, 16) : 20;
    const albumsPerArtist = isMigration ? 1 : 2;
    const refreshedArtists = seed.artists.slice(0, maxArtists);
    for (const ar of refreshedArtists) {
      // Stops early enough to leave the chart refresh below its guaranteed slice.
      if (this.env.now() - startMs > 15000) break;
      pushItem(this.buildArtistItem(ar));
      const concerts = getCuratedConcertsForArtist(ar.deezerId);
      for (let ci = 0; ci < concerts.length; ci++) {
        pushItem(buildConcertItem(concerts[ci], ci + 1));
      }
      try {
        const topAlbs = this.selectArtistAlbums(ar.deezerId, ar, albumsPerArtist);
        for (let i = 0; i < topAlbs.length; i++) {
          const canonical = this.loadCanonicalAlbum(topAlbs[i].albumId, {
            artistGenres: ar.genres,
            extraCuration: topAlbs[i].extraCuration,
            isClassicArtist: ar.classic,
            allowMusicBrainz: !isMigration && i === 0,
          });
          if (!canonical) continue;
          const albItem = this.buildAlbumItem(canonical, ar.chartBonus);
          albItem.parentId = artistExternalId(ar.deezerId);
          pushItem(albItem);
          for (const tr of this.buildTrackItems(canonical)) {
            pushItem(tr);
          }
        }
      } catch (err) {
        rethrowHostFault(err);
        // If Deezer rate limit is reached mid-migration, keep all already-collected upserts cleanly.
        break;
      }
    }

    const removed = this.removedCharts();
    // Charts always get a slice of the call: without the floor a slow curated refresh (cold
    // caches expire together) would leave them no time, bucket after bucket.
    this.refreshPlaylists(bucket, Math.min(Math.max(20_000 - (this.env.now() - startMs), 6_000), this.deadlineAt - this.env.now()), pushItem);
    this.recordArtlessArtists(upserts);
    this.sendStaged(bucket, FILL_BUDGET_MS, pushItem);
    // Drain any queued stub artists/albums from prior search()/expand() calls within remaining budget (no read after the deadline).
    const remainingBudget = Math.min(26_000 - (this.env.now() - startMs), this.deadlineAt - this.env.now());
    for (const bf of this.drainStubBackfill(remainingBudget)) {
      pushItem(bf);
    }
    // Last, and only with time to spare: re-emit stored albums whose "New Release" tag is out of date.
    const sweepLeft = Math.min(NEW_RELEASE_SWEEP_BUDGET_MS, 24_000 - (this.env.now() - startMs));
    for (const it of this.sweepNewReleaseDrift(sweepLeft, seed.artists)) pushItem(it);

    return { upserts, deletes: removed, nextCursor, complete: true };
  }

  /** Called first in every /changes call with the response number the host sent back. A staged
   * chart record of a response up to that number was stored: it becomes the trusted record. A
   * staged record of a later response was lost (the host's cursor is behind it): dropped. */
  private promoteCharts(sinceSeq: number): void {
    const offered = this.cache.get<number[]>(CHARTS_OFFERED_KEY) || [];
    for (const id of offered) {
      const staged = this.cache.get<{ seq: number; members: string[] }>(chartStageKey(id));
      if (!staged) continue;
      if (Array.isArray(staged.members) && Number(staged.seq) <= sinceSeq) this.cache.set(chartMembersKey(id), staged.members, 30 * DAY_MS);
      this.cache.delete(chartStageKey(id));
    }
  }

  /** Whether Deezer's album record says the album's tracks come from the /tracks endpoint too. */
  private albumNeedsTrackEndpoint(detail: DeezerAlbumDetail): boolean {
    const embedded = detail.tracks?.data || [];
    return embedded.length === 0 || (detail.nb_tracks || 0) > 25 || (detail.nb_tracks || 0) > embedded.length;
  }

  /**
   * True when loadCanonicalAlbum can answer from the cache alone: the canonical album is stored,
   * or its Deezer record is cached together with the track page it needs. Used by search so a
   * slow or failed fetch is skipped instead of awaited a second time.
   */
  private albumIsWarm(deezerAlbumId: number): boolean {
    const existing = this.cache.get<CanonicalAlbum>(`album_v2:${albumExternalId(deezerAlbumId)}`);
    if (existing && existing.tracks.length > 0) return true;
    const detail = this.dz.peek<DeezerAlbumDetail>(this.dz.albumSpec(deezerAlbumId));
    if (!detail || !detail.title || !detail.artist?.id) return false;
    if (!this.albumNeedsTrackEndpoint(detail)) return true;
    // More than one page of tracks: reading page 2 would be a sequential fetch, so not warm.
    if ((detail.nb_tracks || 0) > SEARCH_MAX_ONE_PAGE_TRACKS) return false;
    const page = this.dz.peek<{ data?: DeezerTrack[]; total?: number; next?: string }>(this.dz.albumTracksSpec(deezerAlbumId, 100));
    if (page === null) return false;
    const got = Array.isArray(page.data) ? page.data.length : 0;
    if (page.next || (typeof page.total === "number" && page.total > got)) return false;
    return true;
  }

  /**
   * The album for the batch search path, never fetching: the stored canonical album, one built
   * from the warm cache, or (same rule as loadCanonicalAlbumResult) an expired stored copy when
   * the fresh fetch did not arrive (failed, rate gate, quota cooldown), marked stale.
   */
  private albumForSearch(deezerAlbumId: number, timeoutMs: number): LoadedAlbum | null {
    const metaKey = `album_v2:${albumExternalId(deezerAlbumId)}`;
    const fresh = this.cache.get<CanonicalAlbum>(metaKey);
    if (fresh && fresh.tracks.length > 0) return fresh;
    if (this.albumIsWarm(deezerAlbumId)) {
      const canonical = this.loadCanonicalAlbum(deezerAlbumId, { allowMusicBrainz: false, timeoutMs });
      if (canonical) return canonical;
    }
    const stale = this.cache.getStale<CanonicalAlbum>(metaKey);
    return stale && Array.isArray(stale.tracks) && stale.tracks.length > 0 ? { ...stale, stale: true } : null;
  }

  /**
   * POST /ether/v1/kinds/music/search
   * Live search across Deezer artists, albums, and tracks within interactive budget (~1.6s).
   * Always includes parent artists for matched albums and hydrates top album tracklists
   * so matched albums are immediately playable.
   */
  search(query: string, limit = 40): KindPage {
    const page = this.searchRaw(query, limit);
    const items = this.hideUnreleased(page.items, false);
    return items.length === page.items.length ? page : { ...page, items, total: items.length };
  }

  private searchRaw(query: string, limit = 40): KindPage {
    const q = String(query || "").trim();
    if (!q) return { items: [] };

    const startMs = this.env.now();
    // With concurrent HTTP the searches and the album details are fetched in two parallel rounds
    // and everything below reads the warm cache; without it the calls run one after another.
    const batch = typeof this.env.http.fetchMany === "function";
    // Per-request timeout for the next batch from the one deadline; 0 = too little time, skip it.
    const batchTimeout = (cap: number): number => {
      const left = startMs + SEARCH_DEADLINE_MS - this.env.now();
      return left < SEARCH_MIN_BATCH_MS ? 0 : Math.min(cap, left - SEARCH_BATCH_MARGIN_MS);
    };
    const wantsNovelty = /\b(?:tribute|karaoke|lullab(?:y|ies)|remix(?:es)?|tabata|8-?bit|salute|cover)\b/i.test(q);
    const out: KindItem[] = [];
    const emittedIds = new Set<string>();
    const artistIdxById = new Map<string, number>();
    const pushUnique = (item: KindItem) => {
      if (!item || !item.id || emittedIds.has(item.id)) return;
      emittedIds.add(item.id);
      if (item.level === "artist") {
        artistIdxById.set(item.id, out.length);
      }
      out.push(item);
    };

    const ensureArtist = (
      ar: { id: number; name: string; picture_xl?: string; picture_big?: string; nb_fan?: number; nb_album?: number },
      hydrateIfSparse = false
    ) => {
      const extId = artistExternalId(ar.id);
      const existingIdx = artistIdxById.get(extId);
      let data = ar;
      if (hydrateIfSparse && !(data.nb_fan && data.nb_fan > 0) && (batch || this.env.now() - startMs < 950)) {
        // With parallel fetching only an answer already in the cache is used; nothing waits again.
        const full = batch ? this.dz.getCachedArtist(ar.id) : this.dz.getArtist(ar.id);
        if (full) {
          data = {
            id: full.id || ar.id,
            name: full.name || ar.name,
            picture_xl: full.picture_xl || ar.picture_xl,
            picture_big: full.picture_big || ar.picture_big,
            nb_fan: full.nb_fan || ar.nb_fan,
            nb_album: full.nb_album || ar.nb_album,
          };
        }
      }
      const built = this.buildArtistItem({
        deezerId: data.id,
        name: data.name,
        pictureXL: data.picture_xl || "",
        pictureBig: data.picture_big || "",
        fans: data.nb_fan || 0,
        nbAlbum: data.nb_album || 0,
        genres: [],
        curation: [],
        chartAlbumIds: [],
        newReleaseAlbumIds: [],
        classic: false,
        era: "2020s",
        chartBonus: 0,
        latestReleaseSec: 0,
        latestYear: 0,
      });
      if (existingIdx !== undefined) {
        // Upgrade sparse artist stub if we now have fan count / artwork.
        if ((data.nb_fan || 0) > 0) {
          out[existingIdx] = built;
        }
        return;
      }
      pushUnique(built);
    };

    // 0. Instant curated concert matches (0ms, zero network calls)
    const matchedCuratedConcerts = searchCuratedConcerts(q, 6);
    for (let ci = 0; ci < matchedCuratedConcerts.length; ci++) {
      const c = matchedCuratedConcerts[ci];
      ensureArtist({ id: c.deezerArtistId, name: c.artistName }, ci === 0);
      pushUnique(buildConcertItem(c, ci + 1));
    }

    // 1. Live search artists and albums within Ether's 2.0s interactive liveSearch budget.
    //    Round 1 (parallel): artist, album and track search in one batch.
    let rawTrackHits: DeezerTrack[] = [];
    if (batch) {
      const specs = [this.dz.searchArtistsSpec(q, 6), this.dz.searchAlbumsSpec(q, 10), this.dz.searchTracksSpec(q, 15)];
      const t1 = batchTimeout(SEARCH_ROUND1_TIMEOUT_MS);
      if (t1 > 0) this.dz.prefetch(specs.filter((sp) => sp !== null).map((sp) => ({ ...sp!, timeoutMs: t1 })));
      const trs = this.dz.peek<{ data?: DeezerTrack[] }>(specs[2] || { cacheKey: "" });
      rawTrackHits = Array.isArray(trs?.data) ? trs!.data! : [];
    }
    const peekList = <T>(sp: { cacheKey: string; options?: { persist?: boolean } } | null): T[] => {
      const res = sp ? this.dz.peek<{ data?: T[] }>(sp) : null;
      return Array.isArray(res?.data) ? res!.data! : [];
    };
    const rawArtists = batch ? peekList<DeezerArtist>(this.dz.searchArtistsSpec(q, 6)) : this.dz.searchArtists(q, 6, 650);
    // Skip 0-album ghost duplicates and deduplicate by normalized name (keeping highest fan count).
    const artistsByName = new Map<string, (typeof rawArtists)[number]>();
    for (const a of rawArtists) {
      if (!a?.id || !a.name) continue;
      if (typeof a.nb_album === "number" && a.nb_album <= 0) continue;
      if (!wantsNovelty && isTributeOrNoveltyRelease(a.name)) continue;
      const key = normalizeText(a.name);
      const prev = artistsByName.get(key);
      if (!prev || (a.nb_fan || 0) > (prev.nb_fan || 0)) {
        artistsByName.set(key, a);
      }
    }
    let artists = Array.from(artistsByName.values())
      .sort((a, b) => (b.nb_fan || 0) - (a.nb_fan || 0))
      .slice(0, 4);

    const rawAlbums = batch ? peekList<DeezerAlbumSummary>(this.dz.searchAlbumsSpec(q, 10)) : this.dz.searchAlbums(q, 8, 650);
    // Prioritize canonical full albums over EPs/singles and drop derivative/tribute spam.
    const filteredAlbums = rawAlbums.filter((al) => {
      if (!al?.id || !al.artist?.id) return false;
      if (isDerivativeAlbumEdition(al.title)) return false;
      if (!wantsNovelty && isRemixOrBSideEdition(al.title)) return false;
      if (!wantsNovelty && isTributeOrNoveltyRelease(al.artist.name || "", al.title)) return false;
      return true;
    });
    const studioAlbumMatches = filteredAlbums.filter((al) => {
      const rt = classifyReleaseType(al.record_type, al.title);
      return rt === "album" || rt === "ep";
    });
    const candidateAlbums = studioAlbumMatches.length > 0 ? studioAlbumMatches : filteredAlbums;

    const albumsToHydrate: number[] = [];
    const maxChosenAlbums = batch ? 4 : 3;
    for (const al of candidateAlbums) {
      if (albumsToHydrate.length < maxChosenAlbums && !albumsToHydrate.includes(al.id)) {
        albumsToHydrate.push(al.id);
      }
    }
    const normQuery = normalizeText(q);
    // Track hits that may be shown (same filters for the parallel path and the sequential step 4).
    const trackHitOk = (tr: DeezerTrack): boolean => {
      if (!tr?.id || !tr.album?.id || !tr.artist?.id) return false;
      if (!wantsNovelty && isTributeOrNoveltyRelease(tr.artist.name || "", tr.album.title || tr.title)) return false;
      if (!wantsNovelty && (isDerivativeAlbumEdition(tr.album.title || "") || isRemixOrBSideEdition(tr.album.title || ""))) return false;
      return true;
    };
    // Deezer's order is relevance-ranked; among equal titles the more popular recording goes first.
    const trackHits: DeezerTrack[] = [];
    if (batch) {
      const firstPos = new Map<string, number>();
      const ok = rawTrackHits.filter(trackHitOk);
      ok.forEach((tr, i) => { const k = normalizeText(tr.title); if (!firstPos.has(k)) firstPos.set(k, i); });
      const order = new Map(ok.map((tr, i) => [tr, i] as const));
      trackHits.push(...ok.sort((a, b) =>
        (firstPos.get(normalizeText(a.title))! - firstPos.get(normalizeText(b.title))!) ||
        ((b.rank || 0) - (a.rank || 0)) ||
        (order.get(a)! - order.get(b)!)));
    }

    // Albums of the top track hits (distinct) join the album-search picks, so a matched song
    // becomes a real library track with its full album. The round-2 order is fixed below by
    // interleaving; the album of the #1 track hit always comes first (a famous song with cover
    // singles named after it must not lose its own album to them).
    const trackAlbumIds: number[] = [];
    if (batch) {
      for (const tr of trackHits) {
        if (trackAlbumIds.length < 6 && !trackAlbumIds.includes(tr.album!.id)) trackAlbumIds.push(tr.album!.id);
      }
    }
    const distinctWanted = (): number => new Set([...albumsToHydrate, ...trackAlbumIds]).size;

    // 2. If album search had fewer than 2 hits, pull top studio albums for the #1 matched artist
    if (artists[0] && distinctWanted() < 2 && (batch ? batchTimeout(SEARCH_FALLBACK_TIMEOUT_MS) > 0 : this.env.now() - startMs < 750)) {
      let topArtistAlbums: DeezerAlbumSummary[];
      if (batch) {
        // One more parallel batch (a single request); the answer is read from the cache only.
        const sp = this.dz.artistAlbumsSpec(artists[0].id, 8);
        this.dz.prefetch([{ ...sp, timeoutMs: batchTimeout(SEARCH_FALLBACK_TIMEOUT_MS) }]);
        topArtistAlbums = peekList<DeezerAlbumSummary>(sp);
      } else {
        topArtistAlbums = this.dz.getArtistAlbums(artists[0].id, 8);
      }
      for (const al of topArtistAlbums) {
        if (
          al.id &&
          !isDerivativeAlbumEdition(al.title) &&
          !isRemixOrBSideEdition(al.title) &&
          !albumsToHydrate.includes(al.id) &&
          !trackAlbumIds.includes(al.id) &&
          distinctWanted() < 2
        ) {
          albumsToHydrate.push(al.id);
        }
      }
    }

    // Round 2 (parallel, at most PREFETCH_MAX_BATCH = 6 requests, in priority order). Albums:
    // the #1 track hit's album always first, then album-search pick 1, track-hit album 2,
    // album-search pick 2, track-hit album 3 ... (distinct). Artist records: only the #1 track
    // hit's artist (fan count for ranking), and only when the artist search did not return it
    // with fans; it sits after the first two albums so it can never displace them. A failed item
    // is just not cached.
    if (batch) {
      const ordered: number[] = [];
      const addAlbum = (id: number | undefined) => { if (id && !ordered.includes(id)) ordered.push(id); };
      addAlbum(trackAlbumIds[0]);
      for (let i = 0; i < Math.max(albumsToHydrate.length, trackAlbumIds.length); i++) {
        addAlbum(albumsToHydrate[i]);
        addAlbum(trackAlbumIds[i + 1]);
      }
      albumsToHydrate.length = 0;
      albumsToHydrate.push(...ordered.slice(0, 8));
      const known = new Set(artists.filter((a) => (a.nb_fan || 0) > 0).map((a) => a.id));
      const topArtist = trackHits[0]?.artist?.id;
      const wantArtists: number[] = [];
      if (topArtist && !known.has(topArtist) && !this.dz.getCachedArtist(topArtist)) wantArtists.push(topArtist);
      // The #1 hit's album must be able to get its track page in the next batch: unless it is
      // warm already, round 2 leaves SEARCH_MIN_BATCH_MS + margin of the deadline for that batch
      // (only when round 2 still gets a usable timeout that way).
      const topAlbumId = albumsToHydrate[0];
      const needTopPage = trackHits.length > 0 && topAlbumId !== undefined && !this.albumIsWarm(topAlbumId);
      let t2 = batchTimeout(SEARCH_ROUND2_TIMEOUT_MS);
      if (needTopPage) {
        const left = startMs + SEARCH_DEADLINE_MS - this.env.now();
        const reserved = Math.min(SEARCH_ROUND2_TIMEOUT_MS, left - SEARCH_BATCH_MARGIN_MS - (SEARCH_MIN_BATCH_MS + SEARCH_BATCH_MARGIN_MS));
        // Only when round 2 keeps a timeout Deezer usually meets (~450 ms a call): a shorter one
        // would time out every album and leave nothing hydrated.
        if (reserved >= SEARCH_ROUND2_MIN_USEFUL_MS) t2 = reserved;
      }
      if (t2 > 0) {
        const albumSpecs = albumsToHydrate.map((id) => ({ ...this.dz.albumSpec(id), timeoutMs: t2 }));
        const artistSpecs = wantArtists.map((id) => ({ ...this.dz.artistSpec(id), timeoutMs: t2 }));
        this.dz.prefetch([...albumSpecs.slice(0, 2), ...artistSpecs, ...albumSpecs.slice(2)]);
      }
      // Longer albums list their tracks on a second endpoint; warm its first page too (one more
      // parallel batch) when the time allows, so loadCanonicalAlbum never fetches on its own.
      // The #1 hit's album comes first in the batch. An album with more than one page of tracks
      // is left out (it would need a sequential fetch).
      const t3 = batchTimeout(SEARCH_ROUND2_TIMEOUT_MS);
      if (t3 > 0) {
        const more: DeezerSpec[] = [];
        for (const id of albumsToHydrate) {
          if (this.cache.get(`album_v2:${albumExternalId(id)}`)) continue;
          const d = this.dz.peek<DeezerAlbumDetail>(this.dz.albumSpec(id));
          if (d && this.albumNeedsTrackEndpoint(d) && (d.nb_tracks || 0) <= SEARCH_MAX_ONE_PAGE_TRACKS) {
            more.push({ ...this.dz.albumTracksSpec(id, 100), timeoutMs: t3 });
          }
        }
        if (more.length > 0) this.dz.prefetch(more);
      }
      // Artist order: exact-name matches first (unless dwarfed, see below), then by fans; the
      // artists of the top track hits and the top album hit join the list so a namesake with few
      // fans cannot sit above the real artist.
      const byName = new Map<string, DeezerArtist>();
      const consider = (a: DeezerArtist | null | undefined) => {
        if (!a?.id || !a.name) return;
        if (!wantsNovelty && isTributeOrNoveltyRelease(a.name)) return;
        const key = normalizeText(a.name);
        const prev = byName.get(key);
        if (!prev || (a.nb_fan || 0) > (prev.nb_fan || 0)) byName.set(key, a);
      };
      for (const a of artists) consider(a);
      const withRecord = (ar: { id: number; name: string }): DeezerArtist => {
        const cached = this.dz.getCachedArtist(ar.id);
        return { id: ar.id, name: ar.name, ...(cached ? { nb_fan: cached.nb_fan, nb_album: cached.nb_album, picture_xl: cached.picture_xl, picture_big: cached.picture_big } : {}) };
      };
      const trackRank = new Map<number, number>();
      for (const tr of trackHits.slice(0, 6)) {
        consider(withRecord(tr.artist!));
        trackRank.set(tr.artist!.id, Math.max(trackRank.get(tr.artist!.id) || 0, tr.rank || 0));
      }
      const topTrackArtistId = trackHits[0]?.artist?.id ?? 0;
      const topAlbum = candidateAlbums[0];
      const topAlbumArtistId = topAlbum?.artist?.id ?? 0;
      if (topAlbum?.artist?.id) consider(withRecord({ id: topAlbum.artist.id, name: topAlbum.artist.name }));
      // Fan count to rank by. Unknown (not fetched) is not 0 for the artist of the top track or
      // top album hit: it is estimated from that evidence (the track's Deezer rank; for an album
      // hit at least the namesake floor), so it stays ahead of artists with tiny fan counts.
      const fansOf = (a: DeezerArtist): number => {
        if (typeof a.nb_fan === "number") return a.nb_fan;
        let est = 0;
        if (a.id === topTrackArtistId) est = Math.max(est, trackRank.get(a.id) || 0);
        if (a.id === topAlbumArtistId) est = Math.max(est, NAMESAKE_FAN_FLOOR, topAlbum?.fans || 0);
        return est;
      };
      const all = Array.from(byName.values());
      const refFans = all
        .filter((a) => a.id === topTrackArtistId || a.id === topAlbumArtistId)
        .reduce((m, a) => Math.max(m, fansOf(a)), 0);
      // Exact-name first, but not for a namesake dwarfed by the artist of the top hit (same
      // thresholds as exactTitleCollision in emitMatchedArtists).
      const exactFirst = (a: DeezerArtist): boolean => {
        if (normalizeText(a.name) !== normQuery) return false;
        if (a.id === topTrackArtistId || a.id === topAlbumArtistId) return true;
        const f = fansOf(a);
        return !(f < NAMESAKE_FAN_FLOOR && f < refFans * NAMESAKE_FAN_RATIO);
      };
      artists = all
        .sort((a, b) => (Number(exactFirst(b)) - Number(exactFirst(a))) || (fansOf(b) - fansOf(a)))
        .slice(0, 4);
    }

    // 3. Hydrate top albums + their primary artists & tracks FIRST so real studio releases
    //    (e.g. AC/DC - Back In Black) always have full metadata, rating, and tracks before
    //    any minor artist matches or cover singles.
    const artistGenresSeen = new Map<string, string[]>();
    const hydratedAlbums: CanonicalAlbum[] = [];
    const noteAlbumGenres = (canonical: CanonicalAlbum) => {
      if (canonical.genres.length > 0) {
        const prev = artistGenresSeen.get(canonical.artistId) || [];
        artistGenresSeen.set(canonical.artistId, uniqueStrings([...prev, ...canonical.genres]));
      }
    };
    // Emit matched artists (skipping tiny namesake tribute acts when a famous album dominated the query).
    const emitMatchedArtists = () => {
      const maxHydratedAlbumFans = hydratedAlbums.reduce((m, a) => Math.max(m, a.fans || 0), 0);
      for (const a of artists) {
        const exactTitleCollision =
          !wantsNovelty &&
          maxHydratedAlbumFans >= 50_000 &&
          (a.nb_fan || 0) < 25_000 &&
          hydratedAlbums.some((ha) => normalizeText(ha.title) === normQuery && normalizeText(a.name) === normQuery);
        if (exactTitleCollision) continue;
        ensureArtist(a);
      }
    };
    if (batch) {
      // Everything is in the warm cache now: read the albums, then list the ranked artists
      // first and the albums after them. Album tracks follow the direct track hits (below).
      for (const id of albumsToHydrate) {
        if (this.env.now() - startMs > SEARCH_BUDGET_MS) break;
        const canonical = this.albumForSearch(id, 400);
        if (canonical) hydratedAlbums.push(canonical);
      }
      emitMatchedArtists();
      for (let i = 0; i < hydratedAlbums.length; i++) {
        const canonical = hydratedAlbums[i];
        ensureArtist({ id: canonical.deezerArtistId, name: canonical.artistName }, i === 0);
        noteAlbumGenres(canonical);
        pushUnique(this.buildAlbumItem(canonical));
      }
    } else {
      for (let i = 0; i < albumsToHydrate.length; i++) {
        if (this.env.now() - startMs > 1200) break;
        const canonical = this.loadCanonicalAlbum(albumsToHydrate[i], { allowMusicBrainz: false });
        if (!canonical) continue;
        hydratedAlbums.push(canonical);
        // Hydrate the #1 album's artist with real fan count & portrait so e.g. AC/DC ranks authentically.
        ensureArtist({ id: canonical.deezerArtistId, name: canonical.artistName }, i === 0);
        noteAlbumGenres(canonical);
        pushUnique(this.buildAlbumItem(canonical));
        for (const trItem of this.buildTrackItems(canonical)) {
          pushUnique(trItem);
        }
      }
      emitMatchedArtists();
    }

    // Backfill real genres onto searched artists whose genre list defaulted to ["Pop"]
    // and attach any curated video concerts for matched artists.
    const matchedArtistIdsForConcerts: Array<{ deezerArtistId: number; artistName: string; genres: string[] }> = [];
    for (const item of out) {
      if (item.level === "artist") {
        const inferred = artistGenresSeen.get(item.id);
        if (inferred && inferred.length > 0 && item.fields) {
          item.fields.genres = inferred;
          if (typeof item.summary === "string" && item.summary.startsWith("Pop · ")) {
            item.summary = `${inferred.slice(0, 2).join(" / ")} · ${item.summary.slice("Pop · ".length)}`;
          }
        }
        const dzId = parseNumericId(item.id, "ar-");
        if (dzId > 0) {
          const genres = Array.isArray(item.fields?.genres) ? (item.fields!.genres as string[]) : [];
          matchedArtistIdsForConcerts.push({ deezerArtistId: dzId, artistName: item.title, genres });
        }
      }
    }
    for (const ma of matchedArtistIdsForConcerts) {
      const artistConcerts = getCuratedConcertsForArtist(ma.deezerArtistId);
      for (let ci = 0; ci < artistConcerts.length; ci++) {
        pushUnique(buildConcertItem(artistConcerts[ci], ci + 1));
      }
    }

    // Dynamic zero-auth concert film discovery when the query explicitly asks for live/concert
    // footage and curated matches were sparse.
    const looksConcertQuery = /\b(?:concert|live|unplugged|tour|stadium|wembley|pompeii|festival|montreux|basement|show|film)\b/i.test(q);
    if (looksConcertQuery && matchedCuratedConcerts.length < 2 && this.env.now() - startMs < (batch ? SEARCH_CONCERT_LOOKUP_BEFORE_MS : 1300)) {
      const topArtist = matchedArtistIdsForConcerts[0];
      if (topArtist) {
        const liveHits = searchLiveConcerts(this.env, this.cache, q, topArtist, 550);
        for (let li = 0; li < liveHits.length; li++) {
          pushUnique(buildConcertItem(liveHits[li], li + 1));
        }
      }
    }

    // 4. Direct track search results (when searching by song title and budget remains)
    if (batch || this.env.now() - startMs < 1200) {
      const tracks = batch ? trackHits : this.dz.searchTracks(q, 6, 550);
      for (let trIdx = 0; trIdx < tracks.length; trIdx++) {
        const tr = tracks[trIdx];
        if (!tr.id || !tr.album?.id || !tr.artist?.id) continue;
        if (!wantsNovelty && isTributeOrNoveltyRelease(tr.artist.name || "", tr.album.title || tr.title)) continue;
        if (!wantsNovelty && (isDerivativeAlbumEdition(tr.album.title || "") || isRemixOrBSideEdition(tr.album.title || ""))) continue;
        const extTrId = trackExternalId(tr.id);
        if (emittedIds.has(extTrId)) continue;
        const extAlbId = albumExternalId(tr.album.id);

        // Prefer cached or freshly hydrated canonical album so bare search stubs NEVER
        // clobber an existing full album record (summary, duration, childCount, year) or
        // pollute the library with 0-track / idx=0 cover singles.
        let canonical = this.cache.get<CanonicalAlbum>(`album_v2:${extAlbId}`);
        if (!canonical && batch) {
          canonical = this.albumForSearch(tr.album.id, 450);
        } else if (!canonical && this.env.now() - startMs < 1350) {
          canonical = this.loadCanonicalAlbum(tr.album.id, { allowMusicBrainz: false, timeoutMs: 450 });
        }
        if (canonical) {
          ensureArtist({ id: canonical.deezerArtistId, name: canonical.artistName });
          if (!emittedIds.has(extAlbId)) {
            pushUnique(this.buildAlbumItem(canonical));
          }
          const builtTracks = this.buildTrackItems(canonical);
          const matched = builtTracks.find((t) => t.id === extTrId);
          if (matched) {
            pushUnique(matched);
            continue;
          }
          // Skip emitting an orphaned/duplicate track ID that isn't part of the canonical album tracklist.
          if (builtTracks.some((t) => t.title.toLowerCase() === String(tr.title || "").toLowerCase())) {
            continue;
          }
        } else if (hydratedAlbums.length > 0 && (!batch || trIdx >= 3)) {
          // Already returned hydrated canonical albums for this query; don't inject bare cover stubs.
          continue;
        } else {
          // Stub from the track search data, so Deezer's best hits are not lost when their album
          // did not arrive in time (same shape and hints as playlistTrackItems: the track plays,
          // the album fills in when opened). Safe: this branch runs only when no canonical album
          // exists here (not stored fresh, not stored stale, not hydrated this search), the album
          // item is skipped when its id is already in the response, and tracks of an album that
          // is in the response hydrated took the canonical branch above; so a stub never
          // overwrites a fuller record. Only the top 3 hits get a stub next to hydrated albums.
          ensureArtist({ id: tr.artist.id, name: tr.artist.name });
          if (!emittedIds.has(extAlbId)) {
            const rt = classifyReleaseType(undefined, tr.album.title);
            const fallbackIndex = computeAlbumOrderIndex({ releaseType: rt, title: tr.album.title, fans: 0 });
            pushUnique({
              id: extAlbId,
              level: "album",
              parentId: artistExternalId(tr.artist.id),
              index: fallbackIndex,
              ...releasedOf(tr.album.release_date),
              title: tr.album.title,
              summary: tr.artist.name,
              rating: popularityToRating(tr.rank || 0),
              art: makeArt(tr.album.cover_xl, tr.album.cover_big),
              fields: {
                genres: ["Pop"],
                artistName: tr.artist.name,
                albumTitle: tr.album.title,
                releaseType: rt,
              },
              hints: {
                albumId: extAlbId,
                deezerAlbumId: tr.album.id,
                deezerArtistId: tr.artist.id,
                artistName: tr.artist.name,
                albumTitle: tr.album.title,
              },
            });
          }
          pushUnique({
            id: extTrId,
            level: "track",
            parentId: extAlbId,
            // The track search carries no album position: no index rather than a false 1.
            ...(tr.track_position ? { index: tr.track_position } : {}),
            ...releasedOf(tr.album.release_date),
            title: tr.title,
            summary: `${tr.artist.name} · ${tr.album.title} · ${formatDuration(tr.duration)}`,
            rating: tr.rank ? Math.round(Math.min(9.9, Math.max(5.5, 5.5 + (Math.min(tr.rank, 1_000_000) / 1_000_000) * 4.2)) * 10) / 10 : 5.5,
            playable: true,
            art: makeArt(tr.album.cover_xl, tr.album.cover_big),
            recording: recordingOf(tr.isrc),
            fields: {
              genres: ["Pop"],
              artistName: tr.artist.name,
              albumTitle: tr.album.title,
              duration: tr.duration,
              explicit: Boolean(tr.explicit_lyrics),
              disc: tr.disk_number || 1,
            },
            hints: {
              trackArtistName: tr.artist.name,
              isrc: tr.isrc,
              albumId: extAlbId,
              deezerAlbumId: tr.album.id,
              deezerTrackId: tr.id,
              deezerArtistId: tr.artist.id,
              artistName: tr.artist.name,
              albumTitle: tr.album.title,
              durationSec: tr.duration,
              disc: tr.disk_number || 1,
              ...(tr.track_position ? { trackNumber: tr.track_position } : {}),
            },
          });
        }
      }
    }

    // The other tracks of the hydrated albums come after the direct track hits (they make the
    // albums playable). Their index stays the position on the album.
    if (batch) {
      for (const canonical of hydratedAlbums) {
        for (const trItem of this.buildTrackItems(canonical)) {
          pushUnique(trItem);
        }
      }
    }

    const capped = limit > 0 ? out.slice(0, Math.max(limit, 80)) : out;
    this.recordStubsFromItems(capped);
    return { items: capped, total: capped.length };
  }

  /**
   * Build a lightweight album KindItem directly from a Deezer /artist/{id}/albums summary
   * (zero extra HTTP calls). Tracks & full metadata hydrate on demand when the viewer opens the album.
   */
  buildAlbumSummaryItem(
    al: DeezerAlbumSummary,
    artist: { deezerId: number; name: string; genres: string[]; classic?: boolean; chartBonus?: number }
  ): KindItem {
    const albumId = albumExternalId(al.id);
    const releaseType = classifyReleaseType(al.record_type, al.title);
    const { year, unixSec } = parseReleaseDate(al.release_date);
    const decade = decadeOfYear(year);
    const safeIndex = computeAlbumOrderIndex({ releaseType, title: al.title, fans: al.fans || 0 });
    const rating = popularityToRating(al.fans || 0, artist.chartBonus || 0);

    const mappedGenre = al.genre_id ? DEEZER_GENRE_ID_TO_NAME[al.genre_id] : undefined;
    const genres = uniqueStrings([mappedGenre, ...artist.genres]);
    if (genres.length === 0) genres.push("Pop");

    const curation: string[] = [];
    if (this.isRecentRelease(unixSec) && (releaseType === "album" || releaseType === "ep")) {
      curation.push("New Release");
    }
    if (releaseType === "album" && year > 0 && year <= 2016 && (artist.classic || (al.fans || 0) >= 80_000)) {
      curation.push("Classic");
    }

    const summaryParts: string[] = [artist.name];
    if (year > 0) summaryParts.push(String(year));
    if (releaseType !== "album") {
      summaryParts.push(RELEASE_TYPE_LABEL[releaseType]);
    } else if (genres[0]) {
      summaryParts.push(genres[0]);
    }

    const coverXL = al.cover_xl || al.cover_big || "";
    const coverBig = al.cover_big || al.cover_medium || coverXL;

    const fields: Record<string, unknown> = {
      genres,
      decade,
      curation,
      releaseType,
      popularity: al.fans || 0,
      artistName: artist.name,
      albumTitle: al.title,
    };
    if (al.explicit_lyrics) fields.explicit = true;

    return {
      id: albumId,
      level: "album",
      parentId: artistExternalId(artist.deezerId),
      index: safeIndex,
      title: al.title,
      summary: summaryParts.join(" · "),
      year: year || undefined,
      released: unixSec || undefined,
      rating,
      art: makeArt(coverXL, coverBig),
      fields,
      hints: {
        albumId,
        deezerAlbumId: al.id,
        deezerArtistId: artist.deezerId,
        artistName: artist.name,
        albumTitle: al.title,
        year,
        releaseType,
        hydrated: false,
      },
      etag: `al4s-${al.id}-${al.fans || 0}-${safeIndex}`,
    };
  }

  /**
   * On-demand Artist container expansion: fetches the artist's full discography
   * (1 Deezer call for up to 100 releases on page 1, well inside Ether's 1.8s firstOpenWait)
   * plus curated concerts, paginating mega-discographies (>100 releases) via cursor.
   */
  private expandArtist(parentId: string, cursor?: string): KindExpandResponse {
    const startMs = this.env.now();
    const deezerArtistId = parseNumericId(parentId, "ar-");
    if (!deezerArtistId) return { items: [], cursor: "" };

    const offset = Math.max(0, Number(cursor || 0) || 0);
    if (offset >= 400) return { items: [], cursor: "" };

    const page = this.dz.getArtistAlbumsPage(deezerArtistId, offset, 100, offset === 0 ? 3500 : 4000);
    if (page.failed) {
      // A discography Deezer did not answer must not be stored as complete: Ether records the
      // expansion as failed and tries again after its cooldown instead of keeping a partial list.
      throw new Error(`artist ${deezerArtistId} discography unavailable`);
    }
    const seed = this.cache.get<CuratedSeedPlan>("curated:seed:v2");
    const seedEntry = seed?.artists.find((a) => a.deezerId === deezerArtistId);

    // Resolve artist metadata from KV cache first; only make an extra HTTP call on page 1 if budget allows.
    let dzArtist = this.dz.getCachedArtist(deezerArtistId);
    if (!dzArtist && !seedEntry && offset === 0 && this.env.now() - startMs < 750) {
      dzArtist = this.dz.getArtist(deezerArtistId, 450);
    }

    // Only a real name refreshes the stored artist: a placeholder would overwrite the name a
    // playlist, search or chart already stored when Deezer's artist lookup misses its budget.
    // Albums already stored for this artist by other paths (the new-release seed, charts, parent
    // overrides): no network, at most STORED_ARTIST_ALBUMS_MAX reads.
    const storedAlbums = this.storedAlbumsOfArtist(deezerArtistId, seedEntry);
    const knownName =
      dzArtist?.name ||
      seedEntry?.name ||
      page.data.find((a) => a.artist?.name)?.artist?.name ||
      storedAlbums.find((a) => a.artistName)?.artistName ||
      "";
    // Never a made-up name ("Artist 123"): without a real one, no summary album is written below
    // (a later expansion has the name), and nothing here carries a placeholder.
    const artistName = knownName;

    // Infer canonical genres from seed + discography genre_ids.
    const inferredGenres: string[] = [...(seedEntry?.genres || [])];
    for (const al of page.data) {
      if (al.genre_id && DEEZER_GENRE_ID_TO_NAME[al.genre_id]) {
        inferredGenres.push(DEEZER_GENRE_ID_TO_NAME[al.genre_id]);
      }
    }
    const genres = uniqueStrings(inferredGenres);
    if (genres.length === 0) genres.push("Pop");

    // Track base keys across pages for mega-discography artists (>100 releases).
    const seenKeysCacheKey = `exp:artist:keys:${deezerArtistId}`;
    const priorList = offset > 0 ? this.cache.get<string[]>(seenKeysCacheKey) || [] : [];
    const priorKeys = new Set<string>(priorList);
    const deduped = deduplicateDiscographyAlbums(page.data, artistName, priorKeys);

    const items: KindItem[] = [];
    const seenIds = new Set<string>();
    const add = (it: KindItem) => {
      if (it && it.id && !seenIds.has(it.id)) {
        seenIds.add(it.id);
        items.push(it);
      }
    };

    // On page 1, include the refreshed artist container metadata + curated video concerts.
    if (offset === 0) {
      let latestSec = seedEntry?.latestReleaseSec || 0;
      let latestYear = seedEntry?.latestYear || 0;
      for (const al of deduped) {
        const parsed = parseReleaseDate(al.release_date);
        if (parsed.unixSec > latestSec) {
          latestSec = parsed.unixSec;
          latestYear = parsed.year;
        }
      }
      if (seedEntry) {
        add(
          this.buildArtistItem({
            ...seedEntry,
            name: dzArtist?.name || seedEntry.name,
            pictureXL: dzArtist?.picture_xl || seedEntry.pictureXL,
            pictureBig: dzArtist?.picture_big || seedEntry.pictureBig,
            fans: dzArtist?.nb_fan || seedEntry.fans,
            genres,
            latestReleaseSec: latestSec || seedEntry.latestReleaseSec,
            latestYear: latestYear || seedEntry.latestYear,
          })
        );
      } else if (knownName) {
        add(
          this.buildArtistItem({
            deezerId: deezerArtistId,
            name: artistName,
            pictureXL: dzArtist?.picture_xl || "",
            pictureBig: dzArtist?.picture_big || dzArtist?.picture_medium || "",
            fans: dzArtist?.nb_fan || 0,
            nbAlbum: 0,
            genres,
            curation: [],
            chartAlbumIds: [],
            newReleaseAlbumIds: [],
            classic: false,
            era: decadeOfYear(latestYear || 2024),
            chartBonus: 0,
            latestReleaseSec: latestSec,
            latestYear,
          })
        );
      }

      const concerts = getCuratedConcertsForArtist(deezerArtistId);
      for (let ci = 0; ci < concerts.length; ci++) {
        add(buildConcertItem(concerts[ci], ci + 1));
      }
    }

    for (const al of deduped) {
      // Preserve full hydrated metadata if this album was already expanded earlier.
      const cachedFull = this.cache.get<CanonicalAlbum>(`album_v2:${albumExternalId(al.id)}`);
      if (cachedFull && cachedFull.tracks.length > 0) {
        priorKeys.add(discographyBaseKey(al.title));
        const fullItem = this.buildAlbumItem(cachedFull, seedEntry?.chartBonus || 0);
        fullItem.parentId = artistExternalId(deezerArtistId);
        add(fullItem);
      } else {
        if (!artistName) continue;
        // The same album already stored with its tracks under another id (same title, same date):
        // a track-less twin would only duplicate it.
        const baseKey = discographyBaseKey(al.title);
        const date = parseReleaseDate(al.release_date).unixSec;
        if (storedAlbums.some((st) => st.id !== albumExternalId(al.id) && st.tracks.length > 0 && discographyBaseKey(st.title) === baseKey && parseReleaseDate(st.releaseDate).unixSec === date)) {
          continue;
        }
        priorKeys.add(baseKey);
        add(
          this.buildAlbumSummaryItem(al, {
            deezerId: deezerArtistId,
            name: artistName,
            genres,
            classic: seedEntry?.classic,
            chartBonus: seedEntry?.chartBonus,
          })
        );
      }
    }

    // Record expanded album -> artist parent overrides in one bounded KV map so clicking
    // a collab/split album from an artist page never re-parents it away from that artist.
    if (deduped.length > 0) {
      const overrides: Array<[number, number]> = [];
      for (const al of deduped) {
        if (al.artist?.id && al.artist.id === deezerArtistId) continue;
        overrides.push([al.id, deezerArtistId]);
      }
      this.recordAlbumParentOverrides(overrides);
    }

    const nextOffset = offset + 100;
    const hasMore = page.hasNext && nextOffset < 400 && page.data.length > 0;
    if (hasMore) {
      this.cache.set(seenKeysCacheKey, Array.from(priorKeys), 10 * 60 * 1000);
    } else if (offset > 0) {
      this.cache.delete(seenKeysCacheKey);
    }

    return {
      items,
      cursor: hasMore ? String(nextOffset) : "",
    };
  }

  /**
   * The stored albums (`album_v2:` copies) of one artist that the plugin can name without a scan:
   * the albums the curated seed lists for it and the albums parent overrides place under it, whose
   * own artist is this one. At most STORED_ARTIST_ALBUMS_MAX reads.
   */
  private storedAlbumsOfArtist(deezerArtistId: number, seedEntry?: ArtistSeedEntry): CanonicalAlbum[] {
    const ids = new Set<number>([...(seedEntry?.chartAlbumIds || []), ...(seedEntry?.newReleaseAlbumIds || [])]);
    const parentMap = this.cache.get<Record<string, number>>("exp:alb_parent:v1") || {};
    for (const [albumId, artistId] of Object.entries(parentMap)) if (artistId === deezerArtistId) ids.add(Number(albumId));
    const out: CanonicalAlbum[] = [];
    let reads = 0;
    for (const id of ids) {
      if (reads++ >= STORED_ARTIST_ALBUMS_MAX) break;
      const album = this.cache.get<CanonicalAlbum>(`album_v2:${albumExternalId(id)}`);
      if (album && Array.isArray(album.tracks) && album.title && album.deezerArtistId === deezerArtistId) out.push(album);
    }
    return out;
  }

  private recordAlbumParentOverrides(pairs: Array<[number, number]>): void {
    if (!pairs.length) return;
    const parentMap = this.cache.get<Record<string, number>>("exp:alb_parent:v1") || {};
    let changed = false;
    for (const [albumId, artistId] of pairs) {
      if (!albumId || !artistId) continue;
      const key = String(albumId);
      if (parentMap[key] !== artistId) {
        parentMap[key] = artistId;
        changed = true;
      }
    }
    if (!changed) return;
    const keys = Object.keys(parentMap);
    if (keys.length > 500) {
      for (const oldKey of keys.slice(0, keys.length - 500)) {
        delete parentMap[oldKey];
      }
    }
    this.cache.set("exp:alb_parent:v1", parentMap, 7 * DAY_MS);
  }

  /**
   * On-demand Album container expansion: fetches the album's full metadata and complete
   * tracklist in 1 Deezer call (2 for 26+ track / multi-disc albums), well inside 1.8s.
   */
  private expandAlbum(parentId: string, cursor?: string): KindExpandResponse {
    if (cursor) return { items: [], cursor: "" };
    const deezerAlbumId = parseNumericId(parentId, "al-");
    if (!deezerAlbumId) return { items: [], cursor: "" };

    const canonical = this.loadCanonicalAlbum(deezerAlbumId, {
      allowMusicBrainz: false,
      requireTrackDetails: false,
      timeoutMs: 1150,
    });
    if (!canonical) return { items: [], cursor: "" };

    const albumItem = this.buildAlbumItem(canonical);
    const parentMap = this.cache.get<Record<string, number>>("exp:alb_parent:v1");
    const preferredArtistId = parentMap?.[String(deezerAlbumId)];
    if (preferredArtistId && preferredArtistId > 0) {
      albumItem.parentId = artistExternalId(preferredArtistId);
    }
    const trackItems = this.buildTrackItems(canonical);
    return {
      items: [albumItem, ...trackItems],
      cursor: "",
    };
  }

  /**
   * POST /ether/v1/kinds/music/expand
   * On-demand expansion for:
   * 1. Containers (artist -> full discography + concerts, album -> full metadata + tracks)
   * 2. Facets (Genre, Era/Decade, Featured Artist)
   */
  expand(req: KindExpandRequest): KindExpandResponse {
    const res = this.expandRaw(req);
    return Array.isArray(res.items) ? { ...res, items: this.hideUnreleased(res.items) } : res;
  }

  private expandRaw(req: KindExpandRequest): KindExpandResponse {
    const parentId = String(req.parentId || "").trim();
    const level = String(req.level || "").trim();
    const cursor = req.cursor ? String(req.cursor).trim() : "";

    if (parentId) {
      if (level === "artist" || (!level && parentId.startsWith("ar-"))) {
        return this.expandArtist(parentId, cursor);
      }
      if (level === "album" || (!level && parentId.startsWith("al-"))) {
        return this.expandAlbum(parentId, cursor);
      }
      return { items: [], cursor: "" };
    }

    const facet = String(req.facet || "").trim();
    const value = String(req.value || "").trim();
    const pageIdx = Math.max(0, Number(cursor || 0) || 0);
    if (!facet || !value) return { items: [] };
    if (pageIdx > 0) return { items: [] };

    const items: KindItem[] = [];
    const seen = new Set<string>();
    const add = (it: KindItem) => {
      if (!seen.has(it.id)) {
        seen.add(it.id);
        items.push(it);
      }
    };

    if (facet === "genres") {
      const genreId = GENRE_TO_DEEZER_ID[value];
      const tracks = genreId ? this.dz.getGenreChartTracks(genreId, 20) : this.dz.searchTracks(value, 15, 2500);
      const artistAlbums = new Map<number, { name: string; albumIds: number[] }>();
      for (const tr of tracks) {
        if (!tr.artist?.id || !tr.album?.id) continue;
        let rec = artistAlbums.get(tr.artist.id);
        if (!rec) {
          rec = { name: tr.artist.name, albumIds: [] };
          artistAlbums.set(tr.artist.id, rec);
        }
        if (!rec.albumIds.includes(tr.album.id) && rec.albumIds.length < 2) {
          rec.albumIds.push(tr.album.id);
        }
      }
      let count = 0;
      for (const [aid, info] of artistAlbums.entries()) {
        if (count >= 12) break;
        const fullArtist = this.dz.getArtist(aid);
        add(
          this.buildArtistItem({
            deezerId: aid,
            name: fullArtist?.name || info.name,
            pictureXL: fullArtist?.picture_xl || "",
            pictureBig: fullArtist?.picture_big || "",
            fans: fullArtist?.nb_fan || 0,
            nbAlbum: fullArtist?.nb_album || 0,
            genres: [value],
            curation: [],
            chartAlbumIds: info.albumIds,
            newReleaseAlbumIds: [],
            classic: false,
            era: "2020s",
            chartBonus: 0.3,
            latestReleaseSec: 0,
            latestYear: 0,
          })
        );
        for (const alId of info.albumIds) {
          const canonical = this.loadCanonicalAlbum(alId, { artistGenres: [value], allowMusicBrainz: false });
          if (!canonical) continue;
          const albItem = this.buildAlbumItem(canonical);
          albItem.parentId = artistExternalId(aid);
          add(albItem);
          for (const trItem of this.buildTrackItems(canonical)) add(trItem);
        }
        count++;
      }
      this.recordStubsFromItems(items);
      return { items };
    }

    if (facet === "decade") {
      const queries = DECADE_QUERIES[value] || [value];
      for (const q of queries.slice(0, 4)) {
        const found = this.search(q, 25);
        for (const it of found.items) add(it);
      }
      this.recordStubsFromItems(items);
      return { items };
    }

    if (facet === "featuredArtists") {
      const found = this.search(value, 30);
      for (const it of found.items) add(it);
      this.recordStubsFromItems(items);
      return { items };
    }

    return { items };
  }

  /** The Deezer artist a stored item belongs to (an artist, an album or a track). */
  private seedArtistId(item: { id?: string; level?: string; hints?: Record<string, unknown> }): number {
    const id = String(item?.id || "");
    if (id.startsWith("ar-")) return parseNumericId(id, "ar-");
    const hinted = Number(item?.hints?.deezerArtistId || 0);
    return Number.isInteger(hinted) && hinted > 0 ? hinted : 0;
  }

  /** A minimal artist item, or the curated one when the artist is curated. */
  private artistItemFor(deezerId: number, name: string): KindItem {
    const curated = this.getCuratedSeed(false).artists.find((a) => a.deezerId === deezerId);
    if (curated) return this.buildArtistItem(curated);
    const cached = this.dz.getCachedArtist(deezerId);
    return this.buildArtistItem({
      deezerId,
      name: cached?.name || name,
      pictureXL: cached?.picture_xl || "",
      pictureBig: cached?.picture_big || cached?.picture_medium || "",
      fans: cached?.nb_fan || 0,
      nbAlbum: 0,
      genres: [],
      curation: [],
      chartAlbumIds: [],
      newReleaseAlbumIds: [],
      classic: false,
      era: "2020s",
      chartBonus: 0,
      latestReleaseSec: 0,
      latestYear: 0,
    });
  }

  /** The country charts the owner selected, in the order written; unknown entries are logged once. */
  private selectedCharts(): ChartCountry[] {
    const setting = this.settings.chartCountries ?? DEFAULT_CHART_COUNTRIES;
    const { countries, unknown } = parseChartCountriesEx(setting);
    if (unknown.length > 0 && unknown.join("|") !== this.loggedUnknownCharts) {
      this.loggedUnknownCharts = unknown.join("|");
      this.env.log("warn", `music: ignoring unknown country chart entries: ${unknown.join(", ")}`);
    }
    return countries;
  }

  /** The playlists the library offers: the selected country charts first (the owner's order),
   * then Deezer's worldwide chart playlists, each playlist once. The country charts do not depend
   * on the editorial list: when it cannot be read they are still returned. */
  private playlistPicks(): PlaylistPick[] {
    return this.playlistPicksEx().picks;
  }

  /** playlistPicks, and whether the editorial (worldwide) list was actually read in this call
   * (fresh, cached or an older copy). When it was not, `picks` holds the selected charts only. */
  private playlistPicksEx(): { picks: PlaylistPick[]; editorialRead: boolean; rateLimit?: RateLimitError } {
    const out: PlaylistPick[] = [];
    const byId = new Map<number, PlaylistPick>();
    for (const chart of this.selectedCharts()) {
      if (byId.has(chart.playlistId)) continue;
      const pick: PlaylistPick = { id: chart.playlistId, chart, chartPos: out.length + 1 };
      byId.set(chart.playlistId, pick);
      out.push(pick);
    }
    const editorial = this.dz.getChartPlaylistsEx(0, PLAYLIST_PICKS);
    for (const p of editorial.playlists) {
      if (!p || !p.id || byId.has(p.id)) continue;
      const pick: PlaylistPick = { id: p.id, editorial: true };
      byId.set(p.id, pick);
      out.push(pick);
    }
    // Genre lists (Metal first): a playlist already offered (chart, worldwide pick, another genre) is one pick with every tag.
    const { lists, unknown } = this.genreLists();
    for (const g of GENRE_WORK_ORDER) {
      (lists[g.label] || []).forEach((id, i) => {
        let pick = byId.get(id);
        if (!pick) {
          pick = { id };
          byId.set(id, pick);
          out.push(pick);
        }
        (pick.genres ||= []).push({ label: g.label, pos: i + 1 });
      });
    }
    // Offered with the tag before and in no (readable) list now: re-sent without the tag, never deleted.
    const offered = this.cache.get<Record<string, { g: string[] }>>(GENRE_OFFERED_KEY) || {};
    for (const [key, rec] of Object.entries(offered)) {
      const id = Number(key);
      if (!id || byId.has(id) || !rec || !Array.isArray(rec.g) || rec.g.some((l) => unknown.has(l))) continue;
      out.push({ id, orphan: true });
    }
    return { picks: out, editorialRead: editorial.read, rateLimit: editorial.rateLimit };
  }

  /**
   * Deezer's playlist ids per genre, in Deezer's order (top GENRE_PLAYLIST_PICKS). Read once per request,
   * within GENRE_READ_BUDGET_MS and only while the rate gate has room; a genre that was not read (failed,
   * empty, no time, gate low) keeps its last good list, so nothing is lost on a bad call. Each list is a
   * stored Deezer answer for 6 h, so a call in the same change bucket costs no read.
   * `unknown`: genres never read at all (no list is known, so nothing may be concluded from them).
   * `pending`: genres left unread for want of this call's fetch cap or time (the pass is not closed).
   */
  private genreLists(): { lists: Record<string, number[]>; unknown: Set<string>; pending: boolean } {
    if (this.genreMemo) return this.genreMemo;
    const last = this.cache.get<Record<string, number[]>>(GENRE_LISTS_KEY, { fresh: true }) || {};
    const reads = this.cache.get<Record<string, number>>(GENRE_READS_KEY, { fresh: true }) || {};
    let readsChanged = false;
    // Never read first, then the longest ago (ties in work order): with GENRE_MAX_FETCHES per call every genre is reached.
    const order = GENRE_WORK_ORDER.map((g, i) => ({ g, i })).sort((a, b) => (reads[a.g.label] || 0) - (reads[b.g.label] || 0) || a.i - b.i).map((x) => x.g);
    const lists: Record<string, number[]> = {};
    const unknown = new Set<string>();
    const startMs = this.env.now();
    let changed = false;
    let misses = 0;
    let fetched = 0;
    let pending = false;
    const idsOf = (pls: Array<{ id?: number }>) => {
      const ids = Array.from(new Set(pls.map((p) => Number(p?.id)).filter((n) => Number.isInteger(n) && n > 0))).slice(0, GENRE_PLAYLIST_PICKS);
      return ids.length > 0 ? ids : null;
    };
    for (const g of order) {
      let got: number[] | null = null;
      const free = this.dz.freeRateSlots();
      // Two reads in a row that failed (Deezer down or refusing): no more reads this call.
      const room = misses < 2 && fetched < GENRE_MAX_FETCHES && this.env.now() - startMs < GENRE_READ_BUDGET_MS;
      const stored = this.dz.peekChartPlaylists(g.id, GENRE_PLAYLIST_PICKS);
      const hasLast = Array.isArray(last[g.label]) && last[g.label].length > 0;
      if (stored) {
        got = idsOf(stored);
      } else if (!room || free < CHART_REFRESH_MIN_SLOTS) {
        // Not tried (cap, time or rate gate): only a genre with no list at all holds the pass open; a last good list serves it.
        if (misses < 2 && !hasLast) pending = true;
      } else {
        const r = this.dz.getChartPlaylistsEx(g.id, GENRE_PLAYLIST_PICKS);
        // A read that took a rate slot went to Deezer (a stored answer costs none).
        if (this.dz.freeRateSlots() < free) {
          fetched++;
          if (r.read) {
            reads[g.label] = this.env.now();
            readsChanged = true;
          }
        }
        if (!r.read) misses++;
        else misses = 0;
        if (r.read) got = idsOf(r.playlists);
      }
      if (got) {
        lists[g.label] = got;
        if (JSON.stringify(last[g.label]) !== JSON.stringify(got)) {
          last[g.label] = got;
          changed = true;
        }
      } else if (hasLast) {
        lists[g.label] = last[g.label];
      } else {
        lists[g.label] = [];
        unknown.add(g.label);
      }
    }
    if (changed) this.cache.set(GENRE_LISTS_KEY, last, 3650 * DAY_MS);
    if (readsChanged) this.cache.set(GENRE_READS_KEY, reads, 3650 * DAY_MS);
    this.genreMemo = { lists, unknown, pending };
    return this.genreMemo;
  }

  /** A playlist's tracks as stored items: the canonical album and its tracks when cached, else
   * the album and track as the playlist describes them (the album is filled in when opened). */
  private playlistTrackItems(tr: DeezerTrack, artists: Set<number>, albums: Set<number>, out: KindItem[]): string | null {
    const albumId = tr.album?.id;
    const artistId = tr.artist?.id;
    if (!tr.id || !albumId || !artistId) return null;
    const canonical = this.cache.get<CanonicalAlbum>(`album_v2:${albumExternalId(albumId)}`);
    const parentArtist = canonical?.deezerArtistId || artistId;
    if (!artists.has(parentArtist)) {
      artists.add(parentArtist);
      out.push(this.artistItemFor(parentArtist, canonical?.artistName || tr.artist?.name || ""));
    }
    if (canonical && canonical.tracks.some((t) => t.id === trackExternalId(tr.id))) {
      if (!albums.has(albumId)) {
        albums.add(albumId);
        out.push(this.buildAlbumItem(canonical), ...this.buildTrackItems(canonical));
      }
      return trackExternalId(tr.id);
    }
    if (!albums.has(albumId)) {
      albums.add(albumId);
      const art = makeArt(tr.album?.cover_xl, tr.album?.cover_big);
      out.push({
        id: albumExternalId(albumId),
        level: "album",
        parentId: artistExternalId(parentArtist),
        ...releasedOf(tr.album?.release_date),
        title: tr.album?.title || tr.title,
        art,
        fields: { artistName: tr.artist?.name || "", albumTitle: tr.album?.title || "" },
        hints: { albumId: albumExternalId(albumId), deezerAlbumId: albumId, deezerArtistId: parentArtist, artistName: tr.artist?.name || "", albumTitle: tr.album?.title || "" },
      });
    }
    out.push({
      id: trackExternalId(tr.id),
      level: "track",
      parentId: albumExternalId(albumId),
      ...releasedOf(tr.album?.release_date),
      title: tr.title,
      playable: true,
      art: makeArt(tr.album?.cover_xl, tr.album?.cover_big),
      fields: { artistName: tr.artist?.name || "", albumTitle: tr.album?.title || "", duration: tr.duration, explicit: Boolean(tr.explicit_lyrics) },
      recording: recordingOf(tr.isrc),
      hints: {
        albumId: albumExternalId(albumId), deezerAlbumId: albumId, deezerTrackId: tr.id, deezerArtistId: parentArtist,
        artistName: tr.album ? tr.artist?.name || "" : "", trackArtistName: tr.artist?.name || "", albumTitle: tr.album?.title || "",
        durationSec: tr.duration, isrc: tr.isrc,
      },
    });
    return trackExternalId(tr.id);
  }

  /**
   * Browse the playlist level: one playlist per page, its tracks first (with the albums and
   * artists they need) and the playlist with its members last. Cursor: the playlist's place.
   *
   * A playlist that cannot be read is passed over, because an empty page ends the host's walk
   * (it stops on `next == "" || len(items) == 0`). The search for a readable one has a time budget
   * (an unreadable playlist can cost a 4 s timeout plus its retry). When the budget is used up:
   * with a page in hand it is returned with `nextCursor` at the next pick; with none, the playlist
   * walk ends for this run, because an empty page with a cursor would end it anyway and a page
   * built past the deadline could overrun the host's call limit. The /changes refresh walks every
   * pick from its own saved cursor, so what the walk left out arrives there. A rate-limit throw of
   * the strict client is not caught: the host retries the same cursor after the pause, so the
   * walk position is kept; the editorial list failing that way is the same.
   */
  private browsePlaylists(cursor: string): KindPage {
    this.genreMemo = null;
    const startMs = this.env.now();
    const { picks, editorialRead, rateLimit } = this.playlistPicksEx();
    if (!editorialRead && rateLimit) throw rateLimit;
    let at = Math.max(0, Number(cursor || 0) || 0);
    for (; at < picks.length; at++) {
      if (this.env.now() - startMs > BROWSE_PLAYLIST_BUDGET_MS) return { items: [] };
      const items = this.playlistItems(picks[at], false);
      if (items.length === 0) continue;
      this.noteOffered(picks[at]);
      const next = at + 1 < picks.length ? String(at + 1) : undefined;
      return { items, nextCursor: next };
    }
    return { items: [] };
  }

  /**
   * One playlist as a stored item listing its members: every track Deezer lists, in order, as an id only.
   * No member item (track, album or artist) is ever sent with it: the host replaces whole rows, so a member
   * described from the playlist would overwrite a fuller stored row. The host skips members it does not hold
   * when it reads the list (pluginitems/members.go), so the list never shrinks and grows as the fill queue
   * (fillQueue) creates the missing albums. A track of an album known not to be out yet is not listed.
   *
   * `incremental` (the /changes refresh): the members are handed to the fill queue as well.
   */
  private playlistItems(pick: PlaylistPick, incremental: boolean): KindItem[] {
    const chart = pick.chart;
    const playlist = this.dz.getPlaylistFresh(pick.id, 4000);
    if (!playlist || playlist.tracks.length === 0) return [];
    const out: KindItem[] = [];
    const members: string[] = [];
    const pairs: Array<[number, number]> = [];
    for (const tr of playlist.tracks.slice(0, chart ? CHART_MEMBERS : PLAYLIST_MEMBERS)) {
      if (!tr?.id || !tr.album?.id || !tr.artist?.id) continue;
      const tid = trackExternalId(tr.id);
      if (members.includes(tid)) continue;
      const own = releasedOf(tr.album.release_date).released || 0;
      if (this.isUnreleased(own || this.knownAlbumInfo(albumExternalId(tr.album.id)).sec)) continue;
      members.push(tid);
      pairs.push([tr.id, tr.album.id]);
    }
    if (incremental && !pick.orphan) this.fillIntake.push({ id: pick.id, pri: this.fillPriority(pick), pairs });
    const by = playlist.user?.name ? `by ${playlist.user.name}` : "";
    out.push({
      id: `pl-${playlist.id}`,
      level: "playlist",
      title: chart ? `Top 100: ${chart.name}` : playlist.title,
      summary: chart
        ? `Daily chart · ${members.length} songs`
        : [playlist.description, by].filter(Boolean).join(" · ") || `${members.length} songs`,
      rating: popularityToRating(playlist.fans || 0, 0),
      art: makeArt(playlist.picture_xl, playlist.picture_big),
      childCount: members.length,
      leafCount: members.length,
      fields: {
        curation: this.playlistCuration(pick),
        ...(chart ? { country: chart.name } : {}),
        ...(pick.genres?.length ? { genres: pick.genres.map((g) => g.label) } : {}),
        popularity: playlist.fans || 0,
      },
      ...this.playlistIndex(pick),
      members,
    } as KindItem);
    return out;
  }

  /** Fill order of a playlist's members: country charts, then worldwide editorial picks, then Metal, then the other genres in Home order. */
  private fillPriority(pick: PlaylistPick): number {
    if (pick.chart) return 0;
    if (pick.editorial) return 1;
    const places = (pick.genres || []).map((g) => GENRE_WORK_ORDER.findIndex((w) => w.label === g.label)).filter((i) => i >= 0);
    return places.length > 0 ? 2 + Math.min(...places) : 2 + GENRE_WORK_ORDER.length;
  }

  /** The curation tags of a playlist: everything it qualifies for. A country chart is not also an editorial pick. */
  private playlistCuration(pick: PlaylistPick): string[] {
    const out: string[] = [];
    if (pick.chart) out.push("Chart");
    else if (pick.editorial) out.push("Editorial Playlist");
    if (pick.genres?.length) out.push("Genre Playlist");
    return out;
  }

  /** The item `index` shelves sort by (a shelf sort cannot name a plugin field): a chart's place among the
   * owner's charts, else the best place in a genre list (Deezer's own order). */
  private playlistIndex(pick: PlaylistPick): { index?: number } {
    if (pick.chart && pick.chartPos) return { index: pick.chartPos };
    if (pick.genres?.length) return { index: Math.min(...pick.genres.map((g) => g.pos)) };
    return {};
  }

  /** Which playlists carry the genre tag on the host, so one that left every list is re-sent without it. */
  private noteGenreOffered(pick: PlaylistPick): void {
    const rec = this.cache.get<Record<string, { g: string[]; sent?: number }>>(GENRE_OFFERED_KEY, { fresh: true }) || {};
    const key = String(pick.id);
    const cur = rec[key];
    if (pick.genres?.length) {
      const g = pick.genres.map((x) => x.label);
      if (cur && !cur.sent && JSON.stringify(cur.g) === JSON.stringify(g)) return;
      rec[key] = { g };
    } else {
      if (!cur) return;
      const sent = (cur.sent || 0) + 1;
      if (sent >= GENRE_CLEAR_SENDS) delete rec[key];
      else rec[key] = { g: cur.g, sent };
    }
    this.cache.set(GENRE_OFFERED_KEY, rec, 3650 * DAY_MS);
  }

  /** Remember which country charts were handed to the host, so a removed one can be deleted. */
  private noteOffered(pick: PlaylistPick): void {
    this.noteGenreOffered(pick);
    if (!pick.chart) return;
    const gone = this.cache.get<Array<{ id: number; sent: number }>>(CHARTS_GONE_KEY) || [];
    if (gone.some((g) => g.id === pick.id)) {
      this.cache.set(CHARTS_GONE_KEY, gone.filter((g) => g.id !== pick.id), 3650 * DAY_MS);
    }
    const offered = this.cache.get<number[]>(CHARTS_OFFERED_KEY) || [];
    if (offered.includes(pick.id)) return;
    this.cache.set(CHARTS_OFFERED_KEY, [...offered, pick.id], 3650 * DAY_MS);
  }

  /**
   * Playlist items to delete: country charts handed over earlier that the owner no longer selects
   * (and that are not a worldwide pick either). Only the playlist item goes; its tracks, albums
   * and artists stay, as other items and viewers may use them. A full browse walk reconciles the
   * same way, so a missed delete is corrected by the next walk.
   *
   * Nothing is decided unless the editorial list was read in this call (a failed read would make a
   * still-offered worldwide playlist look removed); the decision waits for a later call. A decided
   * delete is sent on CHART_DELETE_SENDS /changes calls before it is forgotten, so one lost
   * response does not lose it (the host's DeleteItems selects by item ref: an id it no longer has
   * is a no-op). If the offered record is lost, removals are simply not sent.
   */
  private removedCharts(): string[] {
    const offered = this.cache.get<number[]>(CHARTS_OFFERED_KEY) || [];
    let pending = this.cache.get<Array<{ id: number; sent: number }>>(CHARTS_GONE_KEY) || [];
    if (offered.length === 0 && pending.length === 0) return [];
    let read: { picks: Array<{ id: number }>; editorialRead: boolean };
    try {
      read = this.playlistPicksEx();
    } catch (err) {
      rethrowHostFault(err);
      return [];
    }
    if (!read.editorialRead) return [];
    const keep = new Set(read.picks.map((p) => p.id));
    const gone = offered.filter((id) => !keep.has(id));
    if (gone.length > 0) {
      // A later re-add must emit every track again: the host may have pruned them meanwhile.
      for (const id of gone) {
        this.cache.delete(chartMembersKey(id));
        this.cache.delete(chartStageKey(id));
      }
      this.cache.set(CHARTS_OFFERED_KEY, offered.filter((id) => keep.has(id)), 3650 * DAY_MS);
    }
    pending = pending.filter((g) => !keep.has(g.id));
    for (const id of gone) if (!pending.some((g) => g.id === id)) pending.push({ id, sent: 0 });
    if (pending.length === 0) return [];
    const out = pending.map((g) => `pl-${g.id}`);
    const rest = pending.map((g) => ({ id: g.id, sent: g.sent + 1 })).filter((g) => g.sent < CHART_DELETE_SENDS);
    this.cache.set(CHARTS_GONE_KEY, rest, 3650 * DAY_MS);
    return out;
  }

  /**
   * Playlists once per pass, within the time left of this /changes call. The pass is resumable:
   * where it stopped is kept (PLAYLISTS_CURSOR_KEY), so the next call continues there instead of
   * starting over; the bucket is marked done only once every pick was handed over, and a later
   * bucket starts a new pass. A change of the selection starts the pass over.
   *
   * Faults: a pick that cannot be read is skipped (logged) and blocks nothing; any other exception
   * on one pick is logged once, that pick skipped, and the pass goes on. The background client
   * throws RateLimitError when the Deezer gate is spent; the pass does not run into it (it stops
   * before a pick unless CHART_REFRESH_MIN_SLOTS are free; that general stop is not held against the
   * pick) and, if it is thrown anyway, the pass stops with the cursor at the pick that failed and a
   * failure count for it in the cursor; after CHART_PICK_MAX_FAILS failures on that pick in
   * different calls it is skipped for the pass (one warning), so one playlist that always answers
   * 403 cannot hold the pass up. The country charts have fixed ids and are refreshed first and
   * whether or not Deezer's editorial list can be read. At most one log line per call says why the
   * call ended early or what was skipped.
   *
   * Delivery: items of a chart and the "bucket done" marker are only trusted once a later call's
   * `since` proves the response was stored (see changes, promoteCharts); an unproven marker is
   * dropped and the pass redone.
   *
   * Cost: a chart that was handed over before is re-read and only its new tracks are emitted
   * (see playlistItems), so a re-read is one Deezer call (~0.4 s) and a few KB. Worst case with
   * `all` (70 playlists): a /changes call has 12 s (same bucket) or about 20 s minus the other
   * refresh work (new bucket), i.e. about 30 to 45 picks, so a steady-state pass takes 2 calls,
   * at most about 12 h at the 6 h pull. The first pass emits everything (~300 items, ~150 KB per
   * chart against the 3.5 MB cap, about 20 charts per call): about 4 calls, up to 24 h.
   */
  private refreshPlaylists(bucket: string, budgetMs: number, push: (it: KindItem) => void): void {
    // "Done" counts only once the response that marked it is proven stored (sinceSeq reached it).
    const marker = this.cache.get<{ bucket: string; seq: number }>(PLAYLISTS_BUCKET_KEY);
    if (marker && typeof marker === "object" && marker.bucket === bucket) {
      // A plain cursor cannot say whether the marking response was stored; it only occurs between
      // the browse probe and the first stored /changes response, and the marker is trusted as
      // before (a lost response then costs this bucket's pass; chart records are not promoted).
      if (Number(marker.seq) <= this.sinceSeq || !this.sinceNumbered) return;
      this.cache.delete(PLAYLISTS_BUCKET_KEY);
    }
    if (budgetMs <= 0) {
      this.env.log("warn", "music: charts: not started, no time left in this call");
      return;
    }
    const startMs = this.env.now();
    let at = 0;
    let total = 0;
    let sig = "";
    let fail: { id: number; n: number } | undefined;
    let bytes = 0;
    const notes: string[] = [];
    const skipped: string[] = [];
    let firstError = "";
    const nameOf = (p: PlaylistPick) => `${p.chart ? p.chart.name : "playlist"} (${p.id})`;
    let picks: PlaylistPick[] = [];
    const save = () => {
      const keep = fail && picks[at] && fail.id === picks[at].id ? fail : undefined;
      this.cache.set(PLAYLISTS_CURSOR_KEY, { sig, next: at, ...(keep ? { fail: keep } : {}) }, 2 * DAY_MS);
    };
    let complete = false;
    try {
      const read = this.playlistPicksEx();
      picks = read.picks;
      total = picks.length;
      const countries = picks.filter((p) => p.chart);
      // The signature is the selected country charts only: a reordering of Deezer's editorial list
      // does not restart a pass. Country charts come first, so their positions are stable.
      sig = countries.length > 0 ? countries.map((p) => p.id).join(",") : "none";
      if (!read.editorialRead) notes.push("worldwide list unreadable, country charts only");
      const saved = this.cache.get<{ sig: string; next: number; fail?: { id: number; n: number } }>(PLAYLISTS_CURSOR_KEY);
      if (saved && saved.sig === sig) {
        at = Math.max(0, Math.floor(saved.next) || 0);
        fail = saved.fail && Number.isFinite(saved.fail.n) ? saved.fail : undefined;
      }
      if (!read.editorialRead && at >= countries.length && countries.length > 0 && at > 0) {
        // The saved pass was into the worldwide part: keep it for when that list can be read.
        notes.push(`waiting at ${at}`);
        return;
      }
      for (; at < picks.length; at++) {
        const pick = picks[at];
        if (this.env.now() - startMs > budgetMs) { notes.push(`stopped at ${at}/${total}: time budget`); return save(); }
        if (bytes > CHART_REFRESH_BYTES) { notes.push(`stopped at ${at}/${total}: byte cap`); return save(); }
        const free = this.dz.freeRateSlots();
        // A general stop: the gate is low before trying; the pick is not blamed.
        if (free < CHART_REFRESH_MIN_SLOTS) { notes.push(`stopped at ${at}/${total}: gate low (${free} free)`); return save(); }
        let items: KindItem[];
        try {
          items = this.playlistItems(pick, true);
        } catch (err) {
          rethrowHostFault(err);
          const msg = err instanceof Error ? err.message : String(err);
          if (err instanceof RateLimitError) {
            const n = fail && fail.id === pick.id ? fail.n + 1 : 1;
            if (n >= CHART_PICK_MAX_FAILS) {
              notes.push(`${nameOf(pick)} refused ${n} times (${msg}), skipped for this pass`);
              fail = undefined;
              continue;
            }
            fail = { id: pick.id, n };
            notes.push(`stopped at ${at}/${total}: rate limited at ${nameOf(pick)} (${msg})`);
            return save();
          }
          skipped.push(nameOf(pick));
          firstError ||= msg;
          continue;
        }
        if (items.length === 0) {
          skipped.push(nameOf(pick));
          continue;
        }
        if (fail && fail.id === pick.id) fail = undefined;
        this.noteOffered(pick);
        for (const it of items) {
          bytes += JSON.stringify(it).length;
          push(it);
        }
      }
      this.cache.delete(PLAYLISTS_CURSOR_KEY);
      complete = true;
    } catch (err) {
      rethrowHostFault(err);
      const msg = err instanceof Error ? err.message : String(err);
      if (err instanceof RateLimitError) {
        notes.push(`stopped at ${at}/${total}: rate limited (${msg})`);
        if (sig) save();
      } else {
        notes.push(`error at ${at}/${total}: ${msg}`);
      }
    } finally {
      // One line per call, however many picks were unreadable.
      if (skipped.length > 0) {
        notes.push(`${skipped.length} unreadable, skipped until the next pass: ${skipped.slice(0, 3).join(", ")}${skipped.length > 3 ? ", ..." : ""}${firstError ? ` (first error: ${firstError})` : ""}`);
      }
      if (notes.length > 0) this.env.log("warn", `music: charts: ${notes.join("; ")}`);
    }
    // A pass with unreadable picks is retried after 3 h instead of 12 h (a Deezer timeout now reads as an unreadable pick).
    // A pass that left a genre with no list unread does not close the bucket: the next call reads it.
    if (complete && !this.genreMemo?.pending) this.cache.set(PLAYLISTS_BUCKET_KEY, { bucket, seq: this.callSeq }, skipped.length > 0 ? CHART_PARTIAL_RETRY_MS : 12 * HOUR_MS);
  }

  // ---------------------------------------------------------------------------------------------
  // Chart tags: "Popular albums right now" and "Top songs" follow Deezer's worldwide track chart.

  /** The record the chart tags follow (see ChartNowRec). Memoised per request; `fresh` re-reads it. */
  private chartNowRec(fresh = false): ChartNowRec {
    if (this.chartNowMemo && !fresh) return this.chartNowMemo;
    const raw = this.cache.get<Partial<ChartNowRec>>(CHART_NOW_KEY, fresh ? { fresh: true } : undefined);
    const rec: ChartNowRec = {
      bucket: typeof raw?.bucket === "string" ? raw.bucket : "",
      albums: raw?.albums && typeof raw.albums === "object" ? { ...raw.albums } : {},
      tracks: raw?.tracks && typeof raw.tracks === "object" ? { ...raw.tracks } : {},
      clear: Array.isArray(raw?.clear) ? raw!.clear!.map((c) => ({ ...c })) : [],
      ...(raw?.failed && typeof raw.failed === "object" ? { failed: raw.failed } : {}),
    };
    this.chartNowMemo = rec;
    return rec;
  }

  private saveChartNow(rec: ChartNowRec): boolean {
    const ok = this.cache.set(CHART_NOW_KEY, rec, 3650 * DAY_MS);
    if (ok) this.chartNowMemo = rec;
    return ok;
  }

  /**
   * Membership only: the chart's tracks and their albums carry "Charting" (emittedCuration and buildTrackItems
   * read the record, so every builder agrees); what left the chart loses it. Nothing else changes: no rating,
   * no other tag. The chart is read once per change bucket. Then, on every call until the host shows the wanted
   * state, the entries are asked of the host:
   * - an album or track the host holds, whose stored row has the wrong tag state, is re-sent from the plugin's
   *   full copy (expired or not) through the same builders, under the parent the host row has, its album along
   *   (a track never travels alone); at most CHART_NOW_SENDS times per bucket. No copy: nothing is loaded here.
   * - a chart album or track the host does not hold goes to the fill queue, which creates it (tagged).
   * Never a delete. A failed or short chart read changes nothing. The albums earlier builds tagged and no record
   * names (charting-stale-seed.ts) are cleared the same way, once, unless they are on the chart.
   */
  private refreshChartNow(bucket: string): void {
    const lookup = this.hostLookup();
    let rec = this.chartNowRec(true);
    if (!this.cache.get(CHARTING_CLEANED_KEY)) {
      const queued = new Set(rec.clear.map((c) => `${c.kind}:${c.id}`));
      const add = STALE_CHARTING_ALBUMS.filter(([id]) => !rec.albums[id] && !queued.has(`album:${id}`)).map(([id]) => ({ id, kind: "album" as const }));
      const seeded = { ...rec, clear: [...rec.clear, ...add] };
      if (this.saveChartNow(seeded)) {
        rec = seeded;
        this.cache.set(CHARTING_CLEANED_KEY, true, 3650 * DAY_MS);
      }
    }
    if (rec.bucket !== bucket && !(rec.failed?.bucket === bucket && rec.failed.n >= 2) && !this.cache.pastDeadline() && this.dz.freeRateSlots() >= CHART_REFRESH_MIN_SLOTS) {
      let chart: DeezerTrack[] = [];
      try {
        chart = this.dz.getGlobalChartTracks(CHART_NOW_TRACKS);
      } catch (err) {
        rethrowHostFault(err);
        this.env.log("warn", `music: chart tags: read failed (${err instanceof Error ? err.message : String(err)})`);
      }
      chart = chart.filter((t) => t && t.id && t.album?.id).slice(0, CHART_NOW_TRACKS);
      if (chart.length < 10) {
        // A short list is a failed read, not a chart: nothing changes (only the failure is counted).
        this.saveChartNow({ ...rec, failed: { bucket, n: rec.failed?.bucket === bucket ? rec.failed.n + 1 : 1 } });
      } else {
        const albums: ChartNowRec["albums"] = {};
        const tracks: ChartNowRec["tracks"] = {};
        for (const tr of chart) {
          const albumId = albumExternalId(tr.album!.id);
          tracks[trackExternalId(tr.id)] = { a: albumId };
          albums[albumId] ||= {};
        }
        // What left the chart is cleared (sent or not: another path or an earlier build may have tagged it).
        const clear = rec.clear.filter((c) => !(c.kind === "album" ? albums[c.id] : tracks[c.id])).map((c) => ({ id: c.id, kind: c.kind, ...(c.a ? { a: c.a } : {}) }));
        const queued = new Set(clear.map((c) => `${c.kind}:${c.id}`));
        for (const id of Object.keys(rec.albums)) if (!albums[id] && !queued.has(`album:${id}`)) clear.push({ id, kind: "album" });
        for (const [id, v] of Object.entries(rec.tracks)) if (!tracks[id] && !queued.has(`track:${id}`)) clear.push({ id, kind: "track", a: v.a });
        rec = { bucket, albums, tracks, clear };
        // Nothing is sent unless the record that makes every builder agree was stored.
        if (!this.saveChartNow(rec)) return;
      }
    }
    // Clearing waits for a first chart read (a stale album may be on today's chart).
    if (!rec.bucket || !lookup.usable) return;
    type Group = { on: string[]; off: string[]; clearAlbum: boolean };
    const groups = new Map<string, Group>();
    const g = (albumId: string) => {
      let x = groups.get(albumId);
      if (!x) groups.set(albumId, (x = { on: [], off: [], clearAlbum: false }));
      return x;
    };
    for (const [id, v] of Object.entries(rec.albums)) if (!v.done) g(id);
    for (const [id, v] of Object.entries(rec.tracks)) if (!v.done && v.a) g(v.a).on.push(id);
    for (const c of rec.clear) {
      if (c.kind === "album") g(c.id).clearAlbum = true;
      else if (c.a) g(c.a).off.push(c.id);
    }
    if (groups.size === 0) return;
    lookup.ask([...groups.keys(), ...Array.from(groups.values()).flatMap((x) => [...x.on, ...x.off])]);
    const parents = Array.from(groups.keys()).map((id) => lookup.row(id)?.parentId || "").filter(Boolean);
    lookup.ask(parents);
    if (lookup.failed) return;
    const tagged = (r: HeldRow | null | undefined) => Array.isArray(r?.fields?.curation) && (r!.fields!.curation as unknown[]).includes("Charting");
    const doneClear = new Set<string>();
    const sends = new Map<string, number>();
    for (const c of rec.clear) sends.set(`${c.kind}:${c.id}`, c.n || 0);
    const markDone = (albumId: string, x: Group) => {
      if (rec.albums[albumId]) rec.albums[albumId].done = true;
      for (const id of x.on) rec.tracks[id].done = true;
      if (x.clearAlbum) doneClear.add(`album:${albumId}`);
      for (const id of x.off) doneClear.add(`track:${id}`);
    };
    for (const [albumId, x] of groups) {
      const row = lookup.row(albumId);
      if (row === undefined) continue;
      const albumNum = parseNumericId(albumId, "al-");
      const want = Boolean(rec.albums[albumId]);
      if (row === null || MusicCatalog.tracklessRow(row)) {
        // Not held, or a held summary (a re-send from the copy would make it look full without its tracks): the fill
        // queue creates or completes it with all its tracks, built from the record, so tagged. Handed over on every
        // call until the host shows it (the fill skips what it cannot fill). Nothing to clear on either.
        if (want && albumNum) this.chartFill.push({ a: albumNum, t: x.on.map((id) => parseNumericId(id, "tr-")).filter((n): n is number => Boolean(n)) });
        else markDone(albumId, x);
        continue;
      }
      const missingOn = x.on.filter((id) => lookup.row(id) === null);
      if (missingOn.length > 0 && albumNum) this.chartFill.push({ a: albumNum, t: missingOn.map((id) => parseNumericId(id, "tr-")).filter((n): n is number => Boolean(n)) });
      const albumWrong = tagged(row) !== want;
      const tracksWrong = [...x.on, ...x.off].filter((id) => {
        const tr = lookup.row(id);
        return Boolean(tr) && tr!.parentId === albumId && tagged(tr) !== Boolean(rec.tracks[id]);
      });
      const unknown = [...x.on, ...x.off].some((id) => lookup.row(id) === undefined);
      if (!albumWrong && tracksWrong.length === 0) {
        if (!unknown) markDone(albumId, x);
        continue;
      }
      const n = Math.max(rec.albums[albumId]?.n || 0, sends.get(`album:${albumId}`) || 0, ...tracksWrong.map((id) => rec.tracks[id]?.n || sends.get(`track:${id}`) || 0));
      const copy = this.storedAlbum(albumId);
      if (!copy || n >= CHART_NOW_SENDS || !row.parentId) {
        // No full copy (nothing is loaded here) or the host keeps refusing: left for the next bucket.
        markDone(albumId, x);
        continue;
      }
      const item = this.buildAlbumItem(copy);
      item.parentId = row.parentId;
      this.chartTagRows.add(item);
      this.staged.push(item);
      const wanted = new Set(tracksWrong);
      for (const t of this.buildTrackItems(copy)) {
        if (!wanted.has(t.id)) continue;
        this.chartTagRows.add(t);
        this.staged.push(t);
      }
      if (rec.albums[albumId]) rec.albums[albumId].n = n + 1;
      for (const id of tracksWrong) if (rec.tracks[id]) rec.tracks[id].n = n + 1;
      for (const c of rec.clear) if ((c.kind === "album" && c.id === albumId) || (c.kind === "track" && wanted.has(c.id))) c.n = n + 1;
    }
    rec.clear = rec.clear.filter((c) => !doneClear.has(`${c.kind}:${c.id}`));
    this.saveChartNow(rec);
  }

  /** A stored album copy with its tracks, expired or not (never loads). */
  private storedAlbum(albumId: string): LoadedAlbum | null {
    const key = `album_v2:${albumId}`;
    const a = this.cache.get<LoadedAlbum>(key) || this.cache.getStale<LoadedAlbum>(key);
    return a && !a.incomplete && Array.isArray(a.tracks) && a.tracks.length > 0 ? a : null;
  }

  // ---------------------------------------------------------------------------------------------
  // Fill queue: the albums playlist members need, created from full Deezer reads, asking the host first.

  /** The host lookup of this /changes call (created on first use; see src/host-holds.ts). */
  private hostLookup(): HostLookup {
    if (!this.lookupMemo) {
      this.lookupMemo = new HostLookup(this.env, {
        canStart: () => !this.cache.pastDeadline(),
        maxCalls: HOST_LOOKUP_MAX_CALLS,
        log: (msg) => this.env.log("warn", `music: fill: host read-back failed (${msg}); fill and chart tags send nothing this call`),
      });
    }
    return this.lookupMemo;
  }

  /** A held album row that is a track-less summary (an artist expansion's, or a member stub of an older build). */
  private static tracklessRow(r: HeldRow | null | undefined): boolean {
    if (!r || r.level !== "album") return false;
    return r.hints?.hydrated === false || !(Number(r.leafCount) > 0);
  }

  private fillState(): FillState {
    const raw = this.cache.get<Partial<FillState>>(FILL_KEY, { fresh: true });
    return {
      pl: raw?.pl && typeof raw.pl === "object" ? raw.pl : {},
      al: raw?.al && typeof raw.al === "object" ? raw.al : {},
      skip: raw?.skip && typeof raw.skip === "object" ? raw.skip : {},
    };
  }

  /**
   * One /changes call of the fill queue. Rows are staged (this.staged), never pushed here: changesRaw checks
   * them (checkStaged) and adds them to the page after the pre-existing senders.
   *
   * 1. Intake: the playlists handed over in this call record their members; positive host answers are kept
   *    per playlist (re-checked after FILL_HELD_RECHECK_MS), so a held member is not asked again.
   * 2. Ask: members not known held are asked (HostLookup, at most FILL_ASK_MAX per call, best playlist
   *    first: charts, editorial picks, Metal, the other genres). Not held: its album becomes a candidate.
   * 3. Work, best first: the candidate's tracks and album are asked again at send time; tracks now held end
   *    the entry. Then one full Deezer album load:
   *    - album not held: album + all its tracks, under its own artist;
   *    - album held as a track-less summary: the rows the album /expand sends, under the parent the host row has;
   *    - album held in full: nothing (the entry ends).
   *    The parent artist is asked: held, no artist row; not held, one Deezer artist read and a new artist row
   *    (or the curated seed entry). A failed read keeps the entry; it is dropped after FILL_GIVE_UP_MS.
   *    A sent entry stays until the host shows the tracks; it is re-sent at most FILL_MAX_SENDS times.
   * Unknown answers (host unavailable, no time) send nothing.
   */
  private fillQueue(budgetMs: number): void {
    const lookup = this.hostLookup();
    const nowMs = this.env.now();
    const startMs = nowMs;
    const state = this.fillState();
    const before = JSON.stringify(state);
    // 1. Intake.
    for (const pl of this.fillIntake) {
      const key = String(pl.id);
      const prev = state.pl[key];
      const tracks = new Set(pl.pairs.map(([t]) => t));
      const keepHeld = prev && nowMs - (prev.ha || 0) < FILL_HELD_RECHECK_MS;
      state.pl[key] = { p: pl.pri, m: pl.pairs, h: keepHeld ? (prev.h || []).filter((t) => tracks.has(t)) : [], ha: keepHeld ? prev.ha : nowMs, at: nowMs };
    }
    for (const [key, pl] of Object.entries(state.pl)) if (!pl || nowMs - (pl.at || 0) > FILL_PLAYLIST_TTL_MS) delete state.pl[key];
    // Chart albums the host lacks (from the chart tags): first in line, with their chart tracks.
    for (const c of this.chartFill) {
      const t = c.t.filter((n) => !state.skip[String(n)]);
      if (t.length === 0) continue;
      const e = (state.al[String(c.a)] ||= { p: 0, t: [], since: nowMs });
      e.p = 0;
      for (const n of t) if (!e.t.includes(n)) e.t.push(n);
    }
    for (const [t, at] of Object.entries(state.skip)) if (nowMs - at > FILL_GIVE_UP_MS) delete state.skip[t];
    const save = () => {
      const next = JSON.stringify(state);
      if (next !== before) this.cache.set(FILL_KEY, state, 3650 * DAY_MS);
    };
    if (!lookup.usable || budgetMs < 500) {
      save();
      return;
    }
    // 2. Ask about members no answer is known for.
    const queued = new Set<number>();
    for (const e of Object.values(state.al)) for (const t of e.t || []) queued.add(t);
    const playlists = Object.entries(state.pl).sort((a, b) => a[1].p - b[1].p || a[1].at - b[1].at);
    const ask: Array<{ t: number; a: number; p: number }> = [];
    for (const [, pl] of playlists) {
      const held = new Set(pl.h || []);
      for (const [t, a] of pl.m) {
        if (ask.length >= FILL_ASK_MAX) break;
        if (held.has(t) || queued.has(t) || state.skip[String(t)]) continue;
        ask.push({ t, a, p: pl.p });
        queued.add(t);
      }
    }
    if (ask.length > 0) lookup.ask(ask.map((x) => trackExternalId(x.t)));
    const confirmed = new Set<number>();
    for (const x of ask) {
      const h = lookup.holds(trackExternalId(x.t));
      if (h === true) confirmed.add(x.t);
      else if (h === false) {
        const e = (state.al[String(x.a)] ||= { p: x.p, t: [], since: nowMs });
        e.p = Math.min(e.p, x.p);
        if (!e.t.includes(x.t)) e.t.push(x.t);
      }
    }
    // 3. Work.
    const order = Object.entries(state.al).sort((a, b) => a[1].p - b[1].p || a[1].since - b[1].since);
    let loads = 0;
    let artistReads = 0;
    let sentAlbums = 0;
    let newArtists = 0;
    let rateLimited = false;
    const drop = (key: string, tracks: number[]) => {
      delete state.al[key];
      for (const t of tracks) state.skip[String(t)] = nowMs;
    };
    const timeLeft = () => Math.min(budgetMs - (this.env.now() - startMs), this.deadlineAt - this.env.now());
    const pageArtists = new Set<string>();
    let bytes = 0;
    for (let i = 0; i < order.length; i++) {
      if (rateLimited || sentAlbums >= FILL_MAX_SENDS_PER_CALL || bytes > FILL_BYTES_MAX || lookup.failed || timeLeft() < FILL_READ_ROOM_MS) break;
      // Ask the host about the next few entries at once (their tracks and albums).
      if (i % FILL_BATCH === 0) {
        const next = order.slice(i, i + FILL_BATCH);
        lookup.ask(next.flatMap(([k, e]) => [albumExternalId(Number(k)), ...e.t.map((t) => trackExternalId(t))]));
        if (lookup.failed) break;
        // Warm the album reads of the batch in one concurrent request (hosts with fetchMany).
        const loadsLeft = FILL_MAX_LOADS - loads;
        const specs = next
          .filter(([k, e]) => lookup.holds(albumExternalId(Number(k))) !== undefined && e.t.some((t) => lookup.holds(trackExternalId(t)) === false))
          .slice(0, Math.max(0, loadsLeft))
          .map(([k]) => ({ ...this.dz.albumSpec(Number(k)), timeoutMs: FILL_READ_TIMEOUT_MS }));
        if (specs.length > 1 && this.dz.freeRateSlots() >= specs.length + CHART_REFRESH_MIN_SLOTS) {
          this.dz.prefetch(specs);
          // And the artist reads those albums will need: parents the host lacks, from the warmed album records.
          const parents = next.map(([k]) => {
            const held = lookup.row(albumExternalId(Number(k)));
            const detail = this.dz.peek<DeezerAlbumDetail>(this.dz.albumSpec(Number(k)));
            return held?.parentId || (detail?.artist?.id ? artistExternalId(detail.artist.id) : "");
          }).filter(Boolean);
          lookup.ask(parents);
          const artistSpecs = parents
            .filter((id) => lookup.holds(id) === false)
            .map((id) => ({ ...this.dz.artistSpec(parseNumericId(id, "ar-") || 0), timeoutMs: FILL_READ_TIMEOUT_MS }))
            .filter((sp) => !/\/artist\/0$/.test(sp.path));
          if (artistSpecs.length > 1 && this.dz.freeRateSlots() >= artistSpecs.length + CHART_REFRESH_MIN_SLOTS) this.dz.prefetch(artistSpecs);
        }
      }
      const [key, e] = order[i];
      const albumNum = Number(key);
      const albumId = albumExternalId(albumNum);
      const answers = e.t.map((t) => lookup.holds(trackExternalId(t)));
      if (answers.some((h) => h === undefined)) continue;
      for (let k = 0; k < e.t.length; k++) if (answers[k]) confirmed.add(e.t[k]);
      const missing = e.t.filter((_, k) => !answers[k]);
      if (missing.length === 0) {
        delete state.al[key];
        continue;
      }
      if ((e.sent || 0) >= FILL_MAX_SENDS) {
        drop(key, missing);
        continue;
      }
      const hostAlbum = lookup.row(albumId);
      if (hostAlbum === undefined) continue;
      if (hostAlbum && !MusicCatalog.tracklessRow(hostAlbum)) {
        // Held in full: its rows are the host's, not this queue's to replace.
        drop(key, missing);
        continue;
      }
      if (loads >= FILL_MAX_LOADS || this.dz.freeRateSlots() < CHART_REFRESH_MIN_SLOTS) continue;
      loads++;
      let res: AlbumLoadResult;
      try {
        res = this.loadCanonicalAlbumResult(albumNum, { allowMusicBrainz: false, timeoutMs: Math.max(500, Math.min(FILL_READ_TIMEOUT_MS, timeLeft() - 500)) });
      } catch (err) {
        rethrowHostFault(err);
        if (err instanceof RateLimitError) {
          rateLimited = true;
          continue;
        }
        res = { album: null, status: "failed" };
      }
      if (res.status === "not_found") {
        drop(key, missing);
        continue;
      }
      const album = res.album;
      if (!album || album.incomplete || !Array.isArray(album.tracks) || album.tracks.length === 0) {
        e.failSince ||= nowMs;
        if (nowMs - e.failSince > FILL_GIVE_UP_MS) drop(key, missing);
        continue;
      }
      if (this.isUnreleased(parseReleaseDate(album.releaseDate).unixSec)) {
        drop(key, missing);
        continue;
      }
      const have = new Set(album.tracks.map((t) => t.id));
      const fillable = missing.filter((t) => have.has(trackExternalId(t)));
      for (const t of missing) if (!have.has(trackExternalId(t))) state.skip[String(t)] = nowMs;
      e.t = e.t.filter((t) => have.has(trackExternalId(t)));
      if (fillable.length === 0) {
        delete state.al[key];
        continue;
      }
      const albumItem = this.buildAlbumItem(album);
      // A held summary keeps the parent the host gave it; a new album goes under its own artist.
      if (hostAlbum && hostAlbum.parentId) albumItem.parentId = hostAlbum.parentId;
      const parentId = albumItem.parentId || "";
      lookup.ask([parentId]);
      const parentHeld = lookup.holds(parentId);
      if (parentHeld === undefined) continue;
      const rows: KindItem[] = [];
      if (!parentHeld && !pageArtists.has(parentId)) {
        const artistNum = parseNumericId(parentId, "ar-");
        if (!artistNum) {
          drop(key, fillable);
          continue;
        }
        const curated = this.getCuratedSeed(false).artists.find((a) => a.deezerId === artistNum);
        let artistItem: KindItem | null = curated ? this.buildArtistItem(curated) : null;
        if (!artistItem) {
          if (artistReads >= FILL_MAX_LOADS || timeLeft() < FILL_READ_ROOM_MS || this.dz.freeRateSlots() < CHART_REFRESH_MIN_SLOTS) continue;
          artistReads++;
          let a: DeezerArtist | null = null;
          try {
            a = this.dz.getArtist(artistNum, Math.max(500, Math.min(FILL_READ_TIMEOUT_MS, timeLeft() - 500)));
          } catch (err) {
            rethrowHostFault(err);
            if (err instanceof RateLimitError) {
              rateLimited = true;
              continue;
            }
          }
          if (a && a.name) artistItem = this.artistFromRead(a, album);
        }
        if (!artistItem) {
          // Kept queued without its artist; dropped unsent after FILL_GIVE_UP_MS.
          e.failSince ||= nowMs;
          if (nowMs - e.failSince > FILL_GIVE_UP_MS) drop(key, fillable);
          continue;
        }
        this.fillArtistRows.add(artistItem);
        rows.push(artistItem);
        pageArtists.add(parentId);
        newArtists++;
      }
      (hostAlbum ? this.fillExpandRows : this.fillNewAlbumRows).add(albumItem);
      rows.push(albumItem, ...this.buildTrackItems(album));
      for (const r of rows) {
        bytes += JSON.stringify(r).length;
        this.staged.push(r);
      }
      this.stagedFill.set(albumId, key);
      delete e.failSince;
      sentAlbums++;
    }
    // Every playlist that lists a member the host now shows remembers it.
    if (confirmed.size > 0) {
      for (const pl of Object.values(state.pl)) {
        const held = new Set(pl.h || []);
        for (const [t] of pl.m) if (confirmed.has(t)) held.add(t);
        pl.h = Array.from(held);
      }
    }
    // Bound the queue: the worst entries go first.
    const keys = Object.keys(state.al);
    if (keys.length > FILL_QUEUE_MAX) {
      keys.sort((a, b) => state.al[a].p - state.al[b].p || state.al[a].since - state.al[b].since);
      for (const k of keys.slice(FILL_QUEUE_MAX)) delete state.al[k];
    }
    save();
    if (ask.length > 0 || sentAlbums > 0) {
      this.env.log("info", `music: fill: asked ${ask.length} members, staged ${sentAlbums} albums (${newArtists} new artists, ${loads} album reads), ${Object.keys(state.al).length} albums waiting`);
    }
  }

  /** After the output check: entries whose rows went out count a send; the rest stay as they were. */
  private fillSent(passed: Set<string>): void {
    if (this.stagedFill.size === 0) return;
    const state = this.fillState();
    for (const [albumId, key] of this.stagedFill) {
      const e = state.al[key];
      if (!e) continue;
      if (passed.has(albumId)) e.sent = (e.sent || 0) + 1;
    }
    this.cache.set(FILL_KEY, state, 3650 * DAY_MS);
  }

  /** A new artist row from a Deezer artist read, with the album's genres (as an artist expansion fills them). */
  private artistFromRead(a: DeezerArtist, album: CanonicalAlbum): KindItem {
    const { year, unixSec } = parseReleaseDate(album.releaseDate);
    return this.buildArtistItem({
      deezerId: a.id, name: a.name, pictureXL: a.picture_xl || "", pictureBig: a.picture_big || a.picture_medium || "",
      fans: a.nb_fan || 0, nbAlbum: a.nb_album || 0, genres: album.genres.slice(0, 3), curation: [], chartAlbumIds: [], newReleaseAlbumIds: [],
      classic: false, era: decadeOfYear(album.year || year), chartBonus: 0, latestReleaseSec: unixSec, latestYear: album.year || year,
    });
  }

  /**
   * The output check for the rows this branch's senders stage (fill queue, chart tags), against the host answers
   * of this call. Pre-existing senders never pass through it. Returns the rows that may go out:
   * - artist: only a row built here from a Deezer read or the curated seed, for an id the host provably lacks;
   * - album, new: only one built here from a full load, for an id the host provably lacks, with all its tracks
   *   in the staged rows, and its parent held by the host or a passing artist row;
   * - album, held: only a fill re-send of a track-less summary under the parent the host row has, or a chart-tag
   *   re-send under that parent;
   * - track: only with its album passing (a chart-tag track also needs the host to hold it under that album).
   * Everything else is dropped; a dropped fill album stays queued (its send is not counted).
   */
  private checkStaged(rows: KindItem[]): KindItem[] {
    const lookup = this.hostLookup();
    if (rows.length === 0) return [];
    if (lookup.failed || !lookup.usable) return [];
    const artists = new Set<string>();
    for (const r of rows) {
      if (r.level === "artist" && this.fillArtistRows.has(r) && lookup.holds(r.id) === false) artists.add(r.id);
    }
    const tracksOf = new Map<string, number>();
    for (const r of rows) if (r.level === "track" && r.parentId) tracksOf.set(r.parentId, (tracksOf.get(r.parentId) || 0) + 1);
    const albums = new Set<string>();
    for (const r of rows) {
      if (r.level !== "album") continue;
      const held = lookup.row(r.id);
      const parent = r.parentId || "";
      const parentOk = lookup.holds(parent) === true || artists.has(parent);
      if (held === undefined || !parentOk) continue;
      if (held === null) {
        const all = Number(r.leafCount) || 0;
        if (this.fillNewAlbumRows.has(r) && all > 0 && tracksOf.get(r.id) === all) albums.add(r.id);
        continue;
      }
      if (held.parentId !== parent) continue;
      if (this.fillExpandRows.has(r) && MusicCatalog.tracklessRow(held) && tracksOf.get(r.id) === (Number(r.leafCount) || 0)) albums.add(r.id);
      else if (this.chartTagRows.has(r)) albums.add(r.id);
    }
    const out: KindItem[] = [];
    for (const r of rows) {
      if (r.level === "artist") {
        if (artists.has(r.id)) out.push(r);
      } else if (r.level === "album") {
        if (albums.has(r.id)) out.push(r);
      } else if (r.level === "track") {
        if (!r.parentId || !albums.has(r.parentId)) continue;
        if (this.chartTagRows.has(r) && lookup.row(r.id)?.parentId !== r.parentId) continue;
        out.push(r);
      }
    }
    const dropped = rows.filter((r) => r.level === "album" && !albums.has(r.id)).length;
    if (dropped > 0) this.env.log("warn", `music: fill: output check held back ${dropped} album rows`);
    return out;
  }

  /** Runs this branch's senders (chart tags, then the fill queue) and adds what passes the output check to the page. */
  private sendStaged(bucket: string, budgetMs: number, push: (it: KindItem) => void): void {
    this.refreshChartNow(bucket);
    this.fillQueue(budgetMs);
    const passed = this.checkStaged(this.staged);
    if (this.hostLookup().failed) {
      this.staged = [];
      return;
    }
    for (const it of passed) push(it);
    this.fillSent(new Set(passed.filter((r) => r.level === "album").map((r) => r.id)));
    this.staged = [];
  }

  /**
   * POST /ether/v1/kinds/music/import
   * A Deezer playlist or album link (keyless API, with ISRCs) as a track list. 404 for anything else.
   */
  importLink(url: string): { status: number; body?: unknown } {
    const link = String(url || "").trim();
    const dz = link.match(/^https?:\/\/(?:www\.)?deezer\.com\/(?:[a-z]{2}(?:-[a-z]{2})?\/)?(playlist|album)\/(\d+)/i);
    if (dz) {
      const id = Number(dz[2]);
      return dz[1].toLowerCase() === "playlist" ? this.importDeezerPlaylist(id) : this.importDeezerAlbum(id);
    }
    return { status: 404 };
  }

  private importDeezerPlaylist(id: number): { status: number; body?: unknown } {
    const pl = this.dz.getPlaylist(id, 4000);
    if (!pl) return { status: 404 };
    const tracks: ImportTrack[] = [];
    const startMs = this.env.now();
    for (let index = 0; tracks.length < IMPORT_MAX_TRACKS && this.env.now() - startMs < 7000; index += 100) {
      const page = this.dz.getPlaylistTracksPage(id, index, 100, 3000);
      for (const t of page.tracks) tracks.push(importTrackOf(t));
      if (page.tracks.length < 100 || index + 100 >= page.total) break;
    }
    const kept = tracks.slice(0, IMPORT_MAX_TRACKS);
    const total = Number(pl.nb_tracks) || 0;
    return { status: 200, body: { name: pl.title, description: pl.description || undefined, tracks: kept, total: total || undefined, truncated: total > kept.length || undefined } };
  }

  private importDeezerAlbum(id: number): { status: number; body?: unknown } {
    const album = this.dz.getAlbum(id, 4000);
    if (!album) return { status: 404 };
    const tracks = this.dz.getAlbumTracks(id, 200, 4000).map((t) => importTrackOf({ ...t, album: { id, title: album.title } as DeezerTrack["album"] }));
    return { status: 200, body: { name: album.title, tracks } };
  }

  /**
   * POST /ether/v1/kinds/music/identify
   * Finds the stored-to-be items for imported tracks: by ISRC first (Deezer /track/isrc:), then by
   * artist and title with a duration check. Several releases fitting equally come back as
   * candidates. Tracks not reached within the time budget are left out (Ether asks again).
   */
  identify(req: { tracks?: ImportTrack[] }): { items: KindItem[]; matches: Array<{ index: number; id?: string; by?: string; candidates?: string[] }> } {
    const res = this.identifyRaw(req);
    const { items, droppedTracks } = this.hideUnreleasedEx(res.items, false);
    if (droppedTracks.size === 0 && items.length === res.items.length) return res;
    const matches = res.matches.map((m) => {
      if (m.id && droppedTracks.has(m.id)) return { index: m.index };
      if (m.candidates) {
        const candidates = m.candidates.filter((c) => !droppedTracks.has(c));
        return candidates.length === m.candidates.length ? m : candidates.length > 0 ? { ...m, candidates } : { index: m.index };
      }
      return m;
    });
    return { items, matches };
  }

  private identifyRaw(req: { tracks?: ImportTrack[] }): { items: KindItem[]; matches: Array<{ index: number; id?: string; by?: string; candidates?: string[] }> } {
    const tracks = Array.isArray(req.tracks) ? req.tracks.slice(0, 50) : [];
    const items: KindItem[] = [];
    const artists = new Set<number>();
    const albums = new Set<number>();
    const matches: Array<{ index: number; id?: string; by?: string; candidates?: string[] }> = [];
    const startMs = this.env.now();
    for (let index = 0; index < tracks.length; index++) {
      if (this.env.now() - startMs > IDENTIFY_BUDGET_MS) break;
      const t = tracks[index];
      try {
        if (t.isrc) {
          const hit = this.dz.getTrackByIsrc(t.isrc);
          if (hit) {
            const id = this.playlistTrackItems(hit, artists, albums, items);
            if (id) {
              matches.push({ index, id, by: "isrc" });
              continue;
            }
          }
        }
        const found = this.findTrackByTitle(t);
        if (found.length === 1) {
          const id = this.playlistTrackItems(found[0], artists, albums, items);
          matches.push(id ? { index, id, by: "title" } : { index });
        } else if (found.length > 1) {
          const candidates = found.map((f) => this.playlistTrackItems(f, artists, albums, items)).filter((x): x is string => Boolean(x));
          matches.push({ index, candidates });
        } else {
          matches.push({ index });
        }
      } catch (err) {
        rethrowHostFault(err);
        break; // rate-limited: leave the rest for the next ask
      }
    }
    return { items, matches };
  }

  /**
   * Deezer tracks matching an imported track's artist and title (duration within 3 s when known),
   * best first. One when a single release clearly fits; several when distinct releases fit equally.
   * Deezer's fielded search misses some plain titles ("Yellow" by Coldplay), so a plain query
   * follows when it finds nothing.
   */
  private findTrackByTitle(t: ImportTrack): DeezerTrack[] {
    const title = baseTitle(stripFeaturing(String(t.title || "")).trim());
    if (!title) return [];
    const artist = String(t.artist || "").trim();
    const queries = artist
      ? [`artist:"${artist.replace(/"/g, "")}" track:"${title.replace(/"/g, "")}"`, `${artist} ${title}`]
      : [title];
    for (const q of queries) {
      const picked = pickImportTrack(t, title, artist, this.dz.searchTracks(q, 15, 2500));
      if (picked.length) return picked;
    }
    return [];
  }

  /**
   * POST /ether/v1/kinds/music/related
   * similar: artists fans of this one also like (Deezer related artists).
   * continuation: a radio of tracks by and like the seed's artist (Deezer artist radio),
   * with the albums and artists they need, in radio order.
   */
  related(req: { item?: any; purpose?: string; limit?: number }): { label?: string; items: KindItem[]; order?: string[] } {
    const res = this.relatedRaw(req);
    const { items, droppedTracks } = this.hideUnreleasedEx(res.items, false);
    return droppedTracks.size === 0 && items.length === res.items.length
      ? res
      : { ...res, items, ...(res.order ? { order: res.order.filter((id) => !droppedTracks.has(id)) } : {}) };
  }

  private relatedRaw(req: { item?: any; purpose?: string; limit?: number }): { label?: string; items: KindItem[]; order?: string[] } {
    const item = req.item || {};
    const artistId = this.seedArtistId(item);
    if (!artistId) return { items: [] };
    const limit = Math.max(1, Math.min(50, Number(req.limit) || 20));
    if (req.purpose === "similar") {
      const related = this.dz.getArtistRelated(artistId, Math.min(limit, 20));
      const items = related
        .filter((a) => a && a.id && a.name)
        .map((a) => {
          const built = this.artistItemFor(a.id, a.name);
          if ((!built.art || built.art.length === 0) && (a.picture_xl || a.picture_big)) {
            built.art = makeArt(a.picture_xl, a.picture_big);
          }
          return built;
        });
      return { label: "Fans also like", items };
    }
    if (req.purpose !== "continuation") return { items: [] };

    const startMs = this.env.now();
    const radio = this.dz.getArtistRadio(artistId, 40, 3500);
    const seedTrack = String(item.id || "");
    const out: KindItem[] = [];
    const order: string[] = [];
    const albums = new Map<number, ReturnType<MusicCatalog["loadCanonicalAlbum"]>>();
    const artists = new Set<number>();
    for (const tr of radio) {
      if (order.length >= limit || this.env.now() - startMs > 6500) break;
      const albumId = tr?.album?.id;
      if (!tr?.id || !albumId || trackExternalId(tr.id) === seedTrack) continue;
      if (!albums.has(albumId)) {
        if (albums.size >= 12) continue;
        let canonical = null;
        try {
          canonical = this.loadCanonicalAlbum(albumId, { allowMusicBrainz: false, timeoutMs: 1500 });
        } catch (err) {
          rethrowHostFault(err);
          if (err instanceof RateLimitError) break;
        }
        albums.set(albumId, canonical);
        if (canonical) {
          if (!artists.has(canonical.deezerArtistId)) {
            artists.add(canonical.deezerArtistId);
            out.push(this.artistItemFor(canonical.deezerArtistId, canonical.artistName));
          }
          out.push(this.buildAlbumItem(canonical));
          out.push(...this.buildTrackItems(canonical));
        }
      }
      const canonical = albums.get(albumId);
      const id = trackExternalId(tr.id);
      if (canonical && canonical.tracks.some((t) => t.id === id)) order.push(id);
    }
    return { items: out, order };
  }

  /**
   * GET /ether/v1/kinds/music/items/:id
   * Directly fetches any artist, album, or track item by external ID.
   */
  getItem(externalId: string): KindItem | null {
    const item = this.getItemRaw(externalId);
    if (!item) return null;
    return this.hideUnreleased([item])[0] || null;
  }

  private getItemRaw(externalId: string): KindItem | null {
    const arId = parseNumericId(externalId, "ar-");
    if (arId) {
      const ar = this.dz.getArtist(arId);
      if (!ar) return null;
      return this.buildArtistItem({
        deezerId: ar.id,
        name: ar.name,
        pictureXL: ar.picture_xl || "",
        pictureBig: ar.picture_big || ar.picture_medium || "",
        fans: ar.nb_fan || 0,
        nbAlbum: ar.nb_album || 0,
        genres: [],
        curation: [],
        chartAlbumIds: [],
        newReleaseAlbumIds: [],
        classic: false,
        era: "2020s",
        chartBonus: 0,
        latestReleaseSec: 0,
        latestYear: 0,
      });
    }

    const alId = parseNumericId(externalId, "al-");
    if (alId) {
      const canonical = this.loadCanonicalAlbum(alId, { allowMusicBrainz: true });
      return canonical ? this.buildAlbumItem(canonical) : null;
    }

    if (externalId.startsWith("co-")) {
      const curated = getCuratedConcertById(externalId) || this.cache.get<CuratedConcert>(`concert_meta_v1:${externalId}`);
      if (curated) {
        return buildConcertItem(curated);
      }
    }

    return null;
  }
}

/** A version tag naming another recording than the studio original. */
const OTHER_TAKE = /\b(live|demo|sessions?|rough|outtakes?|remix|mix|edit|instrumental|acoustic|karaoke|commentary|rehearsal|unplugged|a ?cappella|sped up|slowed)\b/i;
/** Album titles of compilations, which reissue songs from their original albums. */
const COMPILATION = /\b(greatest hits|best of|the best|hits|collection|essentials?|anthology|gold|singles|definitive)\b/i;
/** Edition suffixes on an album title: "Rumours (Super Deluxe)" is Rumours. */
const EDITION = /\s*[([][^)\]]*(deluxe|edition|remaster|anniversary|expanded|bonus|version)[^)\]]*[)\]]\s*$/i;

/** A trailing version tag on a source title: "Landslide (Live)", "Dreams - 2004 Remaster". */
const SOURCE_VERSION = /\s*(?:[([]([^)\]]*)[)\]]|\s-\s(.*))$/;

/** The song title without trailing version tags; the tags still choose the take. */
export function baseTitle(title: string): string {
  let out = title.trim();
  for (let m = SOURCE_VERSION.exec(out); m; m = SOURCE_VERSION.exec(out)) {
    const tag = m[1] ?? m[2] ?? "";
    if (!OTHER_TAKE.test(tag) && !/remaster|version|edition|mono|stereo/i.test(tag)) break;
    const next = out.slice(0, m.index).trim();
    if (!next) break;
    out = next;
  }
  return out;
}

function versionOf(tr: DeezerTrack): string {
  if (tr.title_version) return tr.title_version;
  const short = tr.title_short || "";
  return short && tr.title.startsWith(short) ? tr.title.slice(short.length) : "";
}

/**
 * The Deezer releases fitting an imported track, best first: one when it clearly fits, several
 * when distinct releases fit equally. The source's album picks among versions (an exact album beats
 * a deluxe edition of it); a live take, demo, remix or edit loses unless the source names one;
 * compilations give way to original albums; then the release most listeners play, when it leads.
 */
export function pickImportTrack(t: ImportTrack, title: string, artist: string, results: DeezerTrack[]): DeezerTrack[] {
  const album = String(t.album || "").trim();
  const full = stripFeaturing(String(t.title || "")).trim();
  const sourceTake = OTHER_TAKE.exec(full.slice(baseTitle(full).length))?.[1]?.toLowerCase();
  const scored = results
    .map((tr) => {
      const tSim = textSimilarity(title, stripFeaturing(tr.title_short || tr.title || ""));
      const aSim = artist ? textSimilarity(artist, tr.artist?.name || "") : 1;
      const durOk = !t.durationSec || !tr.duration || Math.abs(tr.duration - t.durationSec) <= 3;
      let score = tSim * 0.6 + aSim * 0.4;
      const albumTitle = tr.album?.title || "";
      if (album && albumTitle) {
        if (normalizeText(album) === normalizeText(albumTitle)) score += 0.3;
        else if (textSimilarity(album.replace(EDITION, ""), albumTitle.replace(EDITION, "")) >= 0.9) score += 0.25;
      }
      const take = OTHER_TAKE.exec(versionOf(tr))?.[1]?.toLowerCase();
      if (take && take !== sourceTake) score -= 0.3;
      if (COMPILATION.test(albumTitle) && !(album && COMPILATION.test(album))) score -= 0.05;
      return { tr, score, ok: tSim >= 0.85 && aSim >= 0.75 && durOk };
    })
    .filter((x) => x.ok)
    .sort((a, b) => b.score - a.score || (b.tr.rank || 0) - (a.tr.rank || 0));
  if (scored.length === 0) return [];
  const best = scored[0].score;
  const tied = scored.filter((x) => best - x.score < 0.02);
  // The same recording on several albums: one when they share an ISRC (it is one song).
  const isrcs = new Set(tied.map((x) => x.tr.isrc || `id:${x.tr.id}`));
  if (tied.length === 1 || isrcs.size === 1) return [tied[0].tr];
  const lead = tied[0].tr.rank || 0;
  if (lead > 0 && lead >= (tied[1].tr.rank || 0) * 1.2) return [tied[0].tr];
  return tied.slice(0, 8).map((x) => x.tr);
}
