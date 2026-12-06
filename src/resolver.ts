import type {
  CachedAlbumResolution,
  CachedConcertResolution,
  CanonicalAlbum,
  CanonicalTrack,
  HostEnv,
  KindItem,
  KindMatchRequest,
  KindMatchScore,
  KindResolveRequest,
  KindResolveResponse,
  PlayableSource,
  PluginSettings,
  QualityPreference,
  ReleaseFile,
  ReleaseType,
  SourceCandidate,
  TrackFileMapping,
  TrackHint,
  VerifiedAlbumRelease,
  VerifiedConcertRelease,
  VideoQualityPreference,
} from "./types.ts";
import { KVCache, HOUR_MS, parseDeadlineMs, rethrowHostFault } from "./kv.ts";
import { KV_KEYS } from "./kvkeys.ts";
import { MusicCatalog, parseNumericId, albumExternalId, recordingOf } from "./catalog.ts";
import type { MBRecordingRelease } from "./musicbrainz.ts";
import { getCuratedConcertById, type CuratedConcert } from "./concerts.ts";
import {
  audioFormatOfPath,
  coreReleaseTitle,
  coreTrackTitle,
  extractFeaturedFromTitle,
  fileTitleCandidates,
  classifyLead,
  hasVersionWord,
  isBenignTitleNote,
  isEditionOrBareLiveNote,
  isGenericTrackTitle,
  isTitlelessFileName,
  type ExpectedLead,
  indexerQueryText,
  isArchivePath,
  isConcertExtraOrSamplePath,
  isRejectedConcertVideoRelease,
  isRejectedReleaseForRequest,
  coversRequestedArtist,
  isVariousArtistsName,
  isWrongVersionRelease,
  fileLeadCollaboration,
  leadCollaboration,
  LIVE_TYPE_VERSION_WORDS,
  collaborationNamesOthers,
  prepareCollaboration,
  prepareLeadArtists,
  noteVersionWords,
  joinedArtistSpelling,
  normalizeText,
  normalizeTitleKey,
  parseTrackFilename,
  similarityOfNormalized,
  stripEditionSuffix,
  stripFeaturing,
  stripPartTail,
  textSimilarity,
  titleSignature,
  tokenSetOfNormalized,
  trackQueryVariants,
  versionWordsOf,
  versionWordFamily,
  videoFormatOfPath,
} from "./normalize.ts";

const ALBUM_CACHE_TTL_MS = 24 * HOUR_MS;
const NEGATIVE_EMPTY_CACHE_TTL_MS = 30 * 60 * 1000;
const NEGATIVE_UNMATCHED_CACHE_TTL_MS = 60 * 60 * 1000;
const NEGATIVE_RESPONSE_EMPTY_TTL_SEC = 600;
/** How long an empty answer stands when the search behind it was not finished: the host asks again soon. */
const INCOMPLETE_EMPTY_TTL_SEC = 30;
const NEGATIVE_RESPONSE_UNMATCHED_TTL_SEC = 900;
const STAGE_CACHE_TTL_MS = 2 * 60 * 1000;
/** A copy a play's stage accepted (listed, matched, checked) outlives the stage by this long: the next press starts from it. */
const ACCEPTED_KEEP_MS = 30 * 60 * 1000;
/** What a stage keeps of its accepted copies when a slice ends unfinished (see saveStage). */
interface AcceptedCopies {
  verified: VerifiedAlbumRelease[];
  probedRefs: string[];
  startedAt: number;
  usenetChecksUsed: number;
  excludedSig?: string;
}
const SEARCH_DEDUP_WINDOW_MS = 5 * 60 * 1000;
/**
 * A query whose first answer is still empty and unfinished is asked of the host again after this
 * long (the host already holds what the slow sources delivered; asking is cheap), and a second
 * call that arrives sooner does not send the same search twice.
 */
const SEARCH_INFLIGHT_WAIT_MS = 800;
/**
 * The cadence of everything that is not a track play (the album job, concerts): the host answers a
 * repeated identical query from the running search only during a play; elsewhere every ask is a new
 * fan-out to all indexers, counted against a host-wide cap of detached searches. These keep the
 * values the plugin had before the cold-start change.
 */
const SEARCH_INFLIGHT_WAIT_LEGACY_MS = 6_000;
const INCOMPLETE_MEMO_REUSE_LEGACY_MS = 2500;
const INCONCLUSIVE_RETRY_LEGACY_MS = 1500;
const MAX_INCONCLUSIVE_SEARCHES_LEGACY = 8;
/**
 * No blocking step of a play's /resolve call (a search with a wait, a MusicBrainz fetch, an NZB
 * listing, a usenet_check) starts unless its worst case ends before this many ms from the start
 * of the call: the host kills a call at 5 s.
 */
const CALL_HARD_BUDGET_MS = 4300; // the legacy budget (host deadline unknown or under 10 s, or resolverBudget=legacy)
const MB_LOOKUP_WORST_MS = 3500;
const NZB_LISTING_WORST_MS = 3000;
const USENET_CHECK_WORST_MS = 3000;
const SLOW_LISTING_WORST_MS = 1500;
const METADATA_FETCH_WORST_MS = 4000;
/** A play call's provider album fetch (the album and its track list) takes this long at most in all. */
const METADATA_PLAY_TIMEOUT_MS = 3000;
const DEBRID_CHECK_WORST_MS = 3000;
/**
 * Blocking host operations of a play's /resolve call. SHORT: a search that waits at most
 * FAST_SEARCH_WAIT_MS, or a re-read of one already sent. LONG: a file listing, a usenet_check, an NZB
 * or other HTTP fetch (MusicBrainz), a provider metadata fetch, a debrid_check. A call starts at most
 * two operations, at most one of them long, and no long one once LONG_OP_CUTOFF_MS of its blocking time
 * is used: with a 0.9 s search the worst case is about 0.9 s + one 3 s operation, inside the host's 5 s.
 * (The clock a guest reads does not see all the time a call spends, so the time checks above are not
 * enough alone; calls with two blocking steps, one of them long, were killed at 5 s on the live server.)
 */
const MAX_BLOCKING_OPS_PER_CALL = 2;
const MAX_LONG_OPS_PER_CALL = 1;
const LONG_OP_CUTOFF_MS = 1500;
/** Worst case assumed for listing and matching one more plugin (Soulseek) copy as a fallback: a cheap host call (~5-15 ms listing, 10-370 ms matching), gated on time only. */
const PLUGIN_FALLBACK_WORST_MS = 1000;
/** A plugin listing that took longer than this in the call was not cheap: no further fallback copies are listed. */
const PLUGIN_FALLBACK_CHEAP_MS = 500;
/**
 * The limits of one play call. The numbers above assume a 5 s kill. With the host's real /resolve deadline
 * (12 s since v0.3.25) of 10 s or more: hard budget = deadline - 3 s, `probes` long operations (the setting
 * resolverProbesPerCall) plus one short, and no long operation once deadline - 7 s of blocking time is used.
 * Without a deadline (old host, test fake) or with resolverBudget=legacy: today's numbers.
 */
const DEADLINE_MARGIN_MS = 3000;
const DEADLINE_CUTOFF_MARGIN_MS = 7000;
const MIN_DEADLINE_BUDGET_MS = 10_000;
const DEFAULT_CALL_DEADLINE_MS = 5000;
export function callBudgetFor(deadlineMs: number, probes: number): { hardMs: number; total: number; long: number; cutoffMs: number } {
  if (deadlineMs >= MIN_DEADLINE_BUDGET_MS) {
    const long = Math.min(4, Math.max(1, Math.round(probes) || 2));
    return { hardMs: deadlineMs - DEADLINE_MARGIN_MS, total: long + 1, long, cutoffMs: deadlineMs - DEADLINE_CUTOFF_MARGIN_MS };
  }
  return { hardMs: CALL_HARD_BUDGET_MS, total: MAX_BLOCKING_OPS_PER_CALL, long: MAX_LONG_OPS_PER_CALL, cutoffMs: LONG_OP_CUTOFF_MS };
}
/**
 * A real host deadline under MIN_DEADLINE_BUDGET_MS (build 8 tells the guest min(slice, remaining chain)):
 * margin = min(3000, max(300, 25% of the deadline)), hardMs = max(0, deadline - margin). One long operation
 * while at least SHORT_DEADLINE_LISTING_MS remain (cutoff = hardMs - SHORT_DEADLINE_LISTING_MS), none when hardMs
 * is below it: the call then answers pending with what it has. Listings get timeoutMs = hardMs - elapsed.
 */
const SHORT_DEADLINE_LISTING_MS = 1500;
export function shortDeadlineBudgetFor(deadlineMs: number): { hardMs: number; total: number; long: number; cutoffMs: number } {
  const margin = Math.min(DEADLINE_MARGIN_MS, Math.max(300, Math.round(deadlineMs * 0.25)));
  const hardMs = Math.max(0, deadlineMs - margin);
  const long = hardMs >= SHORT_DEADLINE_LISTING_MS ? 1 : 0;
  return { hardMs, total: long + 1, long, cutoffMs: hardMs - SHORT_DEADLINE_LISTING_MS };
}
/** The first album search of a play waits this long at most: Usenet indexers answer in under 1 s, the rest is read again later. */
const FAST_SEARCH_WAIT_MS = 900;
/** A play's first call may not start a Usenet wait that ends later than this much into the call (a listing must still be able to start: canStart allows one up to 4000 ms in) minus FIRST_WAIT_LISTING_ROOM_MS. */
const FIRST_WAIT_CALL_LIMIT_MS = 4000;
const FIRST_WAIT_LISTING_ROOM_MS = 500;
/**
 * Until the album stage has a verdict (its search complete and every candidate that passed ranking
 * probed), the song's own search and its other releases may not answer a play, unless the album stage
 * has been running this long: a single file from one peer must not win over a whole album that is
 * seconds from being verified.
 */
const ALBUM_VERDICT_WAIT_MS = 6000;
let blockingLimits = { total: MAX_BLOCKING_OPS_PER_CALL, long: MAX_LONG_OPS_PER_CALL, cutoffMs: LONG_OP_CUTOFF_MS, afterFetch: false };
/** For tests whose fake host has no latency: they check what is accepted, not how a play is split into calls. */
export function setMaxBlockingOpsPerCall(n: number): number {
  const before = blockingLimits.total;
  blockingLimits = n >= 1000 ? { total: n, long: n, cutoffMs: Number.POSITIVE_INFINITY, afterFetch: true } : { total: n, long: MAX_LONG_OPS_PER_CALL, cutoffMs: LONG_OP_CUTOFF_MS, afterFetch: false };
  return before;
}
const SEARCH_MEMO_MAX_CANDIDATES = 25;
const RESOLVE_STEP_BUDGET_MS = 1400;
/**
 * Latest point in a /resolve slice at which a usenet_check may start. Ether kills a /resolve
 * call at 5 s; a usenet_check of a multi-volume release takes up to ~3 s, so a later check is
 * deferred to the next slice (with the release_files answer kept) instead of being killed.
 */
const USENET_CHECK_START_CUTOFF_MS = 1800;
/**
 * Releases kept per album (each lists the tracks it serves). A play of one track is answered
 * with at most MAX_SOURCES_PER_TRACK of them, best first: before this change 3 were kept and all 3
 * were returned, but only when each was the whole album.
 */
const MAX_CACHED_RELEASES = 8;
/** Sources returned for one track: the host opens them in order and moves on when one fails. */
const MAX_SOURCES_PER_TRACK = 5;
/** Probing stops once this many verified releases serve the track and one is lossless. */
const MAX_VERIFIED_TO_STOP = 3;
/** How often an album's search goes on for a track the cached releases do not serve. */
const MAX_ALBUM_RESUMES = 3;
/** A candidate's usenet_check is put off to the next slice at most this often; then it is verified with health unknown. */
const MAX_CHECK_DEFERRALS = 2;
/** A usenet_check the host answers "still running" (started, no verdict) is given up by time (PENDING_CHECK_GIVE_UP_MS); this count is only a safety net should the clock misbehave. Counted apart from MAX_CHECK_DEFERRALS. */
const MAX_PENDING_CHECK_POLLS = 20;
/** The host may answer "still running" after only its ~250 ms wait floor: a pending listing or check is not asked again sooner than this after the last such answer. */
const PENDING_REASK_MIN_MS = 2000;
/** U3.1: a pending listing answered "still running" less than PENDING_REASK_MIN_MS ago is asked once more with this short wait (the host's floor is LISTING_MIN_TIMEOUT_MS) before the call gives up for the slice. */
const PENDING_REASK_WAIT_MS = 500;
/** A check still running this long after the host's first "still running" answer is verified unchecked (the host's check timeout is 15 s). */
const PENDING_CHECK_GIVE_UP_MS = 20_000;
/** An upgrade press (it answers the known copy) works on the search for no longer than this in its own call. */
const UPGRADE_STEP_BUDGET_MS = 600;
/** The listing of a deferred candidate is kept on the record only up to this many files. */
const MAX_KEPT_LISTING_FILES = 80;
/** A stage with nothing verified this many slices old may serve a plugin (peer) copy ahead of the Usenet ones. */
const STALL_SLICES = 2;
/** A record whose releases hold no lossless copy while the search was not finished: a press this long after it resumes the search for FLAC (the record, and the copy it plays, stay). */
const LOSSY_UPGRADE_AFTER_MS = 90_000;
/** An album with more audio files than this in one release is not listed track by track. */
const MAX_AUDIO_FILES_PER_RELEASE = 400;
const MAX_USENET_PROBES = 10;
const MAX_PLUGIN_PROBES = 4;
// Room for every kind the shortlist can hold: 6 Debrid, the Usenet ones, 4 unconfirmed, the plugin ones.
const MAX_MAYBE_PROBES = 4;
/** Releases refused for another volume that are still listed, last: the request names no volume and the file list decides. */
const MAX_VOLUME_PROBES = 2;
const MAX_FILE_LIST_PROBES = 6 + MAX_USENET_PROBES + 4 + MAX_PLUGIN_PROBES + MAX_MAYBE_PROBES + MAX_VOLUME_PROBES;
const MAX_USENET_CHECKS_PER_ALBUM = 4;
/** checkBesideListing: how long a beside-check asks the host to wait (the host answers "started" and the check goes on), the most host asks for one candidate, and the time reserved for one ask. */
const BESIDE_WAIT_MS = 250;
const MAX_BESIDE_ASKS = 4;
const BESIDE_CHECK_WORST_MS = 400;
/** earlyCheckMs: how long the early usenet_check asks the host to wait, and the least call time that must remain for it. */
const EARLY_CHECK_WAIT_MS = 1000;
const EARLY_CHECK_MIN_LEFT_MS = 300;
/**
 * U3.2: early checks are counted apart from the album's MAX_USENET_CHECKS_PER_ALBUM (the after-match and beside checks keep their allowance).
 * The host limits a plugin's usenet_check to 20 a minute on a play call (host_kinds.go DefaultUsenetCheckPerMin, one token per ask whatever the
 * answer): at most this many early checks go out in one call and in one stage (a press), so a press with an album and a song stage stays well under it.
 * See orchestration/artifacts/flawless/rerunfix-u3-u4.md.
 */
/** U3.3: a release whose first early check was answered "still running" (its NZB was not in yet) gets one more at this time after its listing began. */
const EARLY_RECHECK_AT_MS = 4500;
const MAX_EARLY_CHECKS_PER_CALL = 4;
const MAX_EARLY_CHECKS_PER_STAGE = 6;
/** What an unset checkBesideListing means (on). Only tests that pin the earlier behaviour change it. */
let checkBesideDefault = true;
export function setCheckBesideDefault(on: boolean): void {
  checkBesideDefault = on;
}
/** Probing for a second source beside a lone partial or archive-member one stops after this long. */
const MORE_PROBING_MAX_MS = 20_000;
/** A copy accepted for a play (a verified one, or an archive/debrid fallback) is not held for a second one past this play age: Ether gives up on the press at 45 s (rerun 2026-12-06, press 3). */
const PLAY_HOLD_MAX_MS = 30_000;
/** A request for a track this soon after the last answer for it is the host asking again (not at once, not much later). */
const REPEAT_MIN_GAP_MS = 5000;
const REPEAT_WINDOW_MS = 60_000;
const SERVED_TTL_MS = 5 * 60 * 1000;
/** lossyUpgrade: an album's upgrade tries (KV key `upg:<albumId>`), kept this long. */
const UPGRADE_TRIES_PREFIX = "upg:";
const UPGRADE_TRIES_TTL_MS = 2 * 60 * 60 * 1000;
/** An upgrade ask (client.upgrade on a track /resolve, lossyUpgrade on) ends its work inside this (the host caps the call at 9 s). */
export const UPGRADE_ASK_BUDGET_MS = 7000;
/** An upgrade ask starts another step only when this much time is left for it: one listing and (half of) a check. */
const UPGRADE_ASK_NEXT_STEP_MS = 5000;
/** The most steps (one host operation each) one ask runs. */
const UPGRADE_ASK_MAX_STEPS = 6;
/** The most usenet_check calls one ask makes. */
const UPGRADE_ASK_MAX_CHECKS = 4;
/** A play's stage written this recently is live: an ask yields to it. */
const UPGRADE_YIELD_MS = 10_000;
/** A host listing or check is not started inside an ask with less than this left of its budget; other calls get at least this timeout. */
const UPGRADE_ASK_MIN_LEFT_MS = 800;
/** A copy the host came back from with nothing else to play is offered last for this long (short, so a copy lost to a transient error returns soon). */
const REJECTED_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_REJECTED_PER_TRACK = 8;
interface TrackQueryState {
  tried: string[];
  attempts: Record<string, number>;
  /** When each query was first sent. */
  sentAt?: Record<string, number>;
  /** How many candidates each query had listed when it was last looked at. */
  seen?: Record<string, number>;
  /** Queries whose answer was complete: nothing more will arrive for them. */
  done?: Record<string, boolean>;
  /** Candidates of the song's queries already listed (not looked at again when a query grows). */
  probed?: string[];
}
const TRACK_QUERY_TTL_MS = 5 * 60 * 1000;
function trackQueryKey(albumId: string, itemId: string): string {
  return `${KV_KEYS.trackQuery}${albumId}:${itemId}`;
}
/** A song query that is still unfinished and empty this long after it was sent lets the next one start. */
const SONG_QUERY_NEXT_AFTER_MS = 3000;
/** A song query is read again for what slow sources add until it is this old (the host drops it at 30 s). */
const SEARCH_WATCH_MS = 12_000;
/** The "kick-off" send: the shortest wait the host supports; every indexer is started, nothing is waited for. */
const KICKOFF_TIMEOUT_MS = 1;
/** A first send of a song or other-release query waits this long at most (a fast source answers inside it). */
const FIRST_SEND_TIMEOUT_MS = 600;
/** A query already sent is asked again with this wait at most (the host answers from what it holds). */
const READ_TIMEOUT_MS = 500;
/** The other releases of the recording are looked at from this long after the first call, song queries still open or not. */
const RECORDING_START_AFTER_MS = 1500;
/** One other release is waited for this long when its search stays unfinished, then the next is tried. */
const RECORDING_RELEASE_WAIT_MS = 8000;
/** While the album's own search has no verdict it is refreshed at most this often. */
const ALBUM_REFRESH_MS = 1000;
/** The host allows 24 distinct indexer searches per play (kindresolver_indexer_lookup.go). */
const MAX_SEARCHES_PER_PLAY = 24;
/** Calls for one track this far apart are one play; a play older than the max is a new one. */
const PLAY_GAP_MS = 30_000;
const PLAY_MAX_MS = 60_000;
/** A wait of the accepted copy shorter than this is not named in the summary line (wait=none). */
const WAIT_NOTE_MS = 2000;
/** Answer "pending" with this retry while a search runs (the host clamps to at least 250 ms). */
const PENDING_RETRY_MS = 400;
/** No further search step starts in a call that has used this long (the host kills a call at 5 s). */
const CALL_SOFT_BUDGET_MS = 2500;
/** The album's own search is not refreshed in passing in a call that has used this long. */
const CALL_REFRESH_CUTOFF_MS = 2000;
function playKey(itemId: string): string {
  return `${KV_KEYS.play}${itemId}`;
}
interface PlayQuery {
  at: number;
  done: boolean;
}
/** What one play of a track (all its /resolve calls) has done so far. */
interface PlayRecord {
  /** A listing of the play came back with the host's probe skipped. */
  ps?: boolean;
  first: number;
  last: number;
  /** Distinct host searches of this play by "query|category": when first sent, whether the host finished it. */
  queries: Record<string, PlayQuery>;
  via?: string;
  served?: boolean;
  /** The album search came back without a verdict (unfinished). */
  unsettled?: boolean;
  albumAt?: number;
  kicked?: boolean;
  /** pluginCopyFirstCall fired in this play: refs of the plugin copies it listed (the first-press rescue leaves them out). */
  pcfRefs?: string[];
  /** Terminal answer of the recording stage, once it ended. */
  recEmptyTtlSec?: number;
  /** The other releases were looked at in an earlier call of this play. */
  recStarted?: boolean;
  /** Timing counters accumulated across the play's calls (see finishCall); ms from the plugin's own clock. */
  calls?: number;
  /** Total start-to-end ms of the calls, and when the last one ended (for the wait between calls). */
  cMs?: number;
  end?: number;
  /** Blocking searches: count, ms. File listings and checks: count, ms. Metadata and MusicBrainz fetches: ms. Wait between calls: ms. */
  sN?: number;
  sMs?: number;
  pN?: number;
  pMs?: number;
  /** Usenet checks started beside a listing (checkBesideListing). */
  cb?: number;
  /** Usenet checks started after a listing ran earlyCheckMs. */
  ce?: number;
  fMs?: number;
  wMs?: number;
  /** How the play started: "cache" (a cached album record on the first call) or "cold". */
  path?: string;
  /** The "still pending" and "gave up" summary lines have been logged. */
  sp?: boolean;
  gu?: boolean;
  /** The first-press rescue has started for this play (it runs once per play). */
  rr?: boolean;
  /** This call reset rr after a refused rescue search; the merge must not restore the stored true. */
  rrReset?: boolean;
  /** Per copy of the wanted track (by release ref): play age in ms when it passed listing and matching (a) and when its availability check passed (c). */
  cp?: Record<string, { a: number; c?: number }>;
  /** Play age in ms when the last listing of a candidate started, and when a verified song copy was last held back by the album gate. */
  ls?: number;
  sg?: number;
}
/** A play this old that is still answered "pending" gets one summary line (Plexamp hangs up at about 15 s). */
const PLAY_LATE_LOG_MS = 15_000;
/** The first-press rescue: the most call time it may spend, and how many song queries it asks. */
const RESCUE_CAP_MS = 4500;
const RESCUE_MAX_QUERIES = 2;
/** A search that starts afresh for an album the host keeps asking about: at most once per this long. */
const FRESH_SEARCH_TTL_MS = 10 * 60 * 1000;
function freshSearchKey(albumId: string): string {
  return `${KV_KEYS.freshSearch}${albumId}`;
}
/**
 * Fast answer after the host's own refusal. Ether sends `client.host_refused` (the ids it refused, a subset of
 * `client.exclude`) on its same-press re-ask and on later presses from its memory, at any deadline. When such a call
 * has every copy of the album's record excluded, the record and its stage are kept, nothing is searched inline: the
 * other copies already listed answer, else the answer is empty at once and the song's search is started without
 * waiting (once per track and EXCLUDE_FAST_MARK_TTL_MS); a call with room first runs the plugin's own recovery (otherCopiesFor). An exclude without host_refused is the user's own failover
 * and keeps the usual path (the album is resolved afresh).
 */
const EXCLUDE_FAST_MARK_TTL_MS = 10 * 60 * 1000;
/** A host deadline of at most this is the host's short re-ask (its cap is 3 s): no inline search. */
const EXCLUDE_FAST_DEADLINE_MS = 3500;
function excludeFastKey(albumId: string, itemId: string): string {
  return `exclfast:${albumId}:${itemId}`;
}
function unscoredKey(albumId: string): string {
  return `${KV_KEYS.unscored}${albumId}`;
}
function servedKey(itemId: string): string {
  return `${KV_KEYS.served}${itemId}`;
}
/** Days a release found unplayable for good is remembered, and the most entries kept (oldest out). */
const UNPLAYABLE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_UNPLAYABLE_ENTRIES = 2000;
const UNPLAYABLE_KEY = `${KV_KEYS.unplayable}all`;
/** usenet_check reasons that say the release's articles are gone for good (not a busy host or a timeout). */
const CONCLUSIVE_DEAD_REASON_RE = /archive_compressed|segment_absent_from_nzb|articles_missing/;

/**
 * Why a Usenet post's name says it is not an album, or null: the title is one file's name (`... [Flac].par2`,
 * `.sfv`, `.nfo`, `.nzb`, `.jpg`, `.m3u`), bare or quoted as in a Usenet subject (`[01/29] "Name.par2" yEnc`),
 * or it carries a par2 volume name (`.vol01+02`). The extension must end the name, so "par2" inside a word
 * is not matched.
 */
export function nonAlbumPostName(title: string | undefined): string | null {
  const t = String(title || "").trim();
  if (!t) return null;
  const EXT = "(par2|sfv|nfo|nzb|jpg|m3u)";
  // The bare file name, or the file name in quotes as a Usenet subject carries it: `[01/29] "Name.par2" yEnc (1/9)`.
  const ext = new RegExp(`\\.${EXT}["']?(?:\\s*(?:yEnc)?\\s*(?:\\(\\d+/\\d+\\))?)?$`, "i").exec(t) || new RegExp(`"[^"]*\\.${EXT}"`, "i").exec(t);
  if (ext) return `.${ext[1].toLowerCase()}`;
  if (/\.vol\d+\+\d+(?![a-z0-9])/i.test(t)) return ".vol+";
  return null;
}

/** U4: a Usenet subject that is one part of a larger post: `[3/37] - "16 Some Track.flac" yEnc`. */
export function partOfLargerPost(title: string | undefined): boolean {
  return /\[\d+\/\d+\]\s*-\s*"/.test(String(title || ""));
}

/** U4: smaller than ~1.5 MB per track for an album of 4 or more tracks (size 0 or unknown: not judged). */
export function tooSmallForAlbum(size: number | undefined, trackCount: number): boolean {
  return trackCount >= 4 && typeof size === "number" && size > 0 && size < 1_500_000 * trackCount;
}

/** A short stable id of a candidate ref (the store keeps no NZB URLs): two 32-bit FNV-1a hashes. */
function unplayableIdOf(ref: string): string {
  let a = 0x811c9dc5;
  let b = 0x01000193 ^ 0x9e3779b9;
  for (let i = 0; i < ref.length; i++) {
    const c = ref.charCodeAt(i);
    a = Math.imul(a ^ c, 0x01000193) >>> 0;
    b = Math.imul(b ^ c, 0x85ebca6b) >>> 0;
  }
  return a.toString(16).padStart(8, "0") + b.toString(16).padStart(8, "0");
}

function refusedFallbackKey(albumId: string): string {
  return `${KV_KEYS.refusedFallback}${albumId}`;
}
function hostRefusedKey(itemId: string): string {
  return `${KV_KEYS.trackHostRefused}${itemId}`;
}
function rejectedKey(itemId: string): string {
  return `${KV_KEYS.trackRejected}${itemId}`;
}
interface RejectedRecord {
  /** Source ids, oldest first. */
  ids: string[];
  /** File keys (see fileKeyOf) of the refused copies: a sibling release that serves the same file was refused with it. */
  files?: string[];
  at: number;
}
/** A served copy's file as the host sees it: base name and size, lower case; "" when the source names no file. */
function fileKeyOf(s: PlayableSource | undefined): string {
  const rel = s?.release;
  const name = String(rel?.fileHint || rel?.file || "").replace(/\\/g, "/").split("/").pop() || "";
  return name === "" ? "" : `${name.toLowerCase()}|${s?.size || 0}`;
}
interface ServedRecord {
  at: number;
  /** Source ids of the last answer. */
  offered: string[];
  /** Source ids the host came back from. */
  refused: string[];
}

export interface DroppedCandidate {
  name: string;
  indexer?: string;
  reason: string;
}

/**
 * One debug line saying what name ranking dropped and why, or null when nothing was dropped.
 * Reasons are grouped by count (4 most frequent, ties in first-seen order), 3 example names each,
 * names cut to 70 characters, the whole line capped near 900 characters.
 */
export function formatDroppedAtNameRanking(
  albumId: string,
  dropped: DroppedCandidate[],
  total: number
): string | null {
  if (dropped.length === 0) return null;
  const groups = new Map<string, { count: number; examples: string[] }>();
  for (const d of dropped) {
    const reason = d.reason || "no reason";
    let g = groups.get(reason);
    if (!g) {
      g = { count: 0, examples: [] };
      groups.set(reason, g);
    }
    g.count++;
    if (g.examples.length < 3) {
      const name = d.name.length > 70 ? `${d.name.slice(0, 70)}...` : d.name;
      g.examples.push(`"${name}"${d.indexer ? ` (${d.indexer})` : ""}`);
    }
  }
  const top = [...groups.entries()].sort((a, b) => b[1].count - a[1].count).slice(0, 4);
  const body = top.map(([reason, g]) => `${reason} x${g.count} [${g.examples.join(", ")}]`).join("; ");
  const line = `resolve-album: ${albumId} dropped ${dropped.length} of ${total} at name ranking: ${body}`;
  return line.length > 900 ? `${line.slice(0, 897)}...` : line;
}

export interface RankedCandidateLog {
  title?: string;
  indexer?: string;
  size?: number;
  score: number;
  /** Ranked last for a name that is one file (par2, sfv, ...). */
  demoted?: boolean;
}

/**
 * One debug line for a ranked candidate list: up to 8 candidates in rank order, each as
 * `name(40 chars)|source|size in MB|rank score`. Null when the list is empty.
 */
export function formatRankedCandidates(albumId: string, query: "album" | "song", ranked: RankedCandidateLog[]): string | null {
  if (ranked.length === 0) return null;
  const rows = ranked.slice(0, 8).map((r, i) => {
    const name = String(r.title || "").replace(/\s+/g, " ").slice(0, 40);
    const mb = r.size && r.size > 0 ? Math.round(r.size / 1048576) : 0;
    return `${i + 1}. "${name}"|${r.indexer || "?"}|${mb}MB|${Math.round(r.score)}${r.demoted ? "|non-album name, demoted" : ""}`;
  });
  const more = ranked.length > 8 ? ` (+${ranked.length - 8} more)` : "";
  return `resolve-album: ${albumId} ${query} candidates ranked: ${rows.join("; ")}${more}`;
}

export function albumCacheKey(albumId: string): string {
  return `${KV_KEYS.albumRelease}${albumId}`;
}

const TITLE_VERSION_WORDS_RE = /\b(?:live|remix(?:ed)?|acoustic|demo|edit|instrumental|remaster(?:ed)?|version|mix|session|radio|mono|stereo|unplugged|cover|karaoke|a cappella|acapella)\b/g;
/** The version words a title carries, sorted (a title without any gives ""). */
function titleVersionWords(title: string): string {
  return Array.from(new Set(normalizeText(title).match(TITLE_VERSION_WORDS_RE) || [])).sort().join(",");
}

/**
 * The releases kept for an album: the best up to MAX_SOURCES_PER_TRACK of those serving the
 * wanted track, then others up to MAX_CACHED_RELEASES while they add a track nothing kept serves
 * (or while fewer than MAX_SOURCES_PER_TRACK are kept), in the ranking order they came in.
 */
function selectReleasesToKeep(ranked: VerifiedAlbumRelease[], wantedId?: string): VerifiedAlbumRelease[] {
  const keep = new Set<VerifiedAlbumRelease>();
  const covered = new Set<string>();
  const take = (v: VerifiedAlbumRelease) => {
    keep.add(v);
    for (const id of Object.keys(v.tracks)) covered.add(id);
  };
  if (wantedId) {
    for (const v of ranked) {
      if (keep.size >= MAX_SOURCES_PER_TRACK) break;
      if (v.tracks[wantedId]) take(v);
    }
  }
  for (const v of ranked) {
    if (keep.size >= MAX_CACHED_RELEASES) break;
    if (keep.has(v)) continue;
    const adds = Object.keys(v.tracks).some((id) => !covered.has(id));
    if (keep.size < MAX_SOURCES_PER_TRACK || adds) take(v);
  }
  return ranked.filter((v) => keep.has(v));
}

/** The exclude set as one comparable string. */
function excludedSigOf(excluded: Set<string>): string {
  return Array.from(excluded).sort().join("|");
}

function recordingPlanKey(isrc: string): string {
  return `${KV_KEYS.recordingPlan}${isrc}`;
}

/**
 * Seconds the host may find a file's real running time off from the one the library lists before
 * it refuses the source as wrong content (it checks only when both durationSec and a positive
 * tolerance are sent). From 60 s: 3 %, at least 7 s: a remaster or a trimmed silence stays
 * inside, a radio edit, a live take or an extended mix does not. Under 60 s: 10 %, at least 3 s
 * (a 20 s intro may be off by 3 s, not by 10). Tune here.
 */
export function durationToleranceFor(durationSec: number, context?: { title?: string; albumTitle?: string }): number {
  if (durationSec < 60) return Math.max(3, Math.round(0.1 * durationSec));
  // A live, concert, session or demo recording: the catalogue's length is one performance of
  // several, so the check allows max(15 s, 10 %).
  if (context && (isSoftLengthTrackTitle(context.title || "") || isSoftLengthAlbumTitle(context.albumTitle || ""))) {
    return Math.max(15, Math.round(0.1 * durationSec));
  }
  return Math.max(7, Math.round(0.03 * durationSec));
}
/**
 * Whether a served file's name carries the requested track's number and title: the number leads the name
 * (with or without zero padding, or as "disc-track" / "disc.track" on a multi-disc album) and the title's words
 * stand in it. A name with the title only, or another number, is not this match.
 */
export function fileNamesTrack(fileName: string, trackNumber: number, title: string, disc = 1): boolean {
  const base = String(fileName || "").split(/[\\/]/).pop() || "";
  const stem = base.replace(/\.[A-Za-z0-9]{2,5}$/, "");
  const n = Math.round(trackNumber);
  if (!(n > 0) || !title.trim()) return false;
  const lead = stem.match(/^\s*(\d{1,3})(?:\s*[-._]\s*(\d{1,3}))?(?=[^\d]|$)/);
  if (!lead) return false;
  const first = Number(lead[1]);
  const second = lead[2] !== undefined ? Number(lead[2]) : undefined;
  const numberOk = second !== undefined ? first === disc && second === n : first === n;
  if (!numberOk) return false;
  const key = normalizeTitleKey(title);
  if (key.length < 2) return false;
  return ` ${normalizeTitleKey(stem)} `.includes(` ${key} `);
}
const SOFT_WORDS = "live|concert|demo|sessions?|acoustic|unplugged|rehearsal|alternate|alternative";
/** A track title marked as another take at its END: "(Live at ...)", "[Demo]", "- Live", "(Concert Version)". A bare word does not count. */
const SOFT_TRACK_RES = [
  new RegExp(`[\\(\\[]\\s*(?:${SOFT_WORDS})\\b[^\\)\\]]*[\\)\\]]\\s*$`, "i"),
  new RegExp(`[\\(\\[][^\\)\\]]*\\b(?:live|concert|demo|session|acoustic|unplugged|rehearsal|alternate|alternative)\\s+version\\s*[\\)\\]]\\s*$`, "i"),
  new RegExp(`\\s[-\\u2013\\u2014]\\s*(?:${SOFT_WORDS})\\b[^-\\u2013\\u2014]*$`, "i"),
];
function isSoftLengthTrackTitle(title: string): boolean {
  const t = String(title || "");
  // A "(feat. X)" credit after the note does not hide it.
  const bare = t.replace(/\s*[\(\[]\s*(?:feat\.?|ft\.?|featuring|with)\s+[^\)\]]+[\)\]]\s*$/i, "");
  return SOFT_TRACK_RES.some((re) => re.test(t) || re.test(bare));
}
/** An album title that says it is a live, concert or session recording. Not "anniversary", "remaster", "mtv" alone, a bare "sessions" or "alternative". */
function isSoftLengthAlbumTitle(title: string): boolean {
  const t = String(title || "");
  return (
    /\blive\s+(?:at|in|from)\b/i.test(t) ||
    /[\(\[]\s*live\b[^\)\]]*[\)\]]/i.test(t) ||
    /\s[-\u2013\u2014]\s*live\s*$/i.test(t) ||
    /\bin\s+concert\b/i.test(t) ||
    /\bunplugged\b/i.test(t) ||
    /\b(?:bbc|peel|radio)\s+sessions?\b/i.test(t) ||
    /[\(\[][^\)\]]*\bsessions?\b[^\)\]]*[\)\]]/i.test(t) ||
    /[\(\[][^\)\]]*\b(?:live|concert|demo|acoustic|unplugged)\s+version\b[^\)\]]*[\)\]]/i.test(t)
  );
}
/** Below this a running time says too little about the version to be checked. */
const MIN_VERIFIED_DURATION_SEC = 10;
/** A candidate whose listing was started detached is not started again for this long. */
const DETACH_MEMORY_MS = 60_000;
/** A listing the host answered "still running" is given up by time after this long since its first such answer (the host's flight has 30 s), then it counts as failed. */
const PENDING_LISTING_GIVE_UP_MS = 30_000;
/** Count safety net for the same, should the clock misbehave. */
const MAX_PENDING_LISTING_POLLS = 20;
/** The least wait sent to the host as a listing's timeoutMs. */
const LISTING_MIN_TIMEOUT_MS = 500;
/** A pending listing or check whose last "still running" answer is older than this starts its give-up clock again. */
const PENDING_STALE_GAP_MS = 10_000;
/** After the host refuses a detached listing (rate limit), listings are one at a time for this long. */
const DETACH_BACKOFF_MS = 30_000;
/** A detached ask answered without `started` after this long waited for the listing: an old host. */
const DETACH_OLD_HOST_MS = 1500;

/**
 * A single file that holds the whole album (an image + cue rip): named so, or far larger than
 * the track would be even as uncompressed audio.
 */
function isWholeAlbumImage(rel: VerifiedAlbumRelease, map: TrackFileMapping, durationSec: number): boolean {
  if (/\bimage\s*\+?\s*\.?\s*cue\b/i.test(String(rel.candidate.title || ""))) return true;
  return map.size > 0 && map.size > (durationSec * 1411 * 1000 * 5) / 8;
}

/**
 * The release ids Ether forms for a candidate: "kind:" + info hash, NZB URL, magnet or
 * "plugin:<plugin>:lazy:<id>", with ":file:<sha256 of the selected file>" appended when a file is
 * chosen (ether-src internal/plugins/adapters/kindresolver.go releaseFromHint, releaseIDWithTarget).
 * `client.exclude` carries ids of that form, not the plugin's own ih:/nzb:/plg: refs.
 */
export function hostReleaseBases(c: SourceCandidate): string[] {
  const out: string[] = [];
  if (isPluginCandidate(c)) {
    out.push(`kind:plugin:${c.pluginRelease!.plugin}:lazy:${c.pluginRelease!.id}`);
    return out;
  }
  const hash = String(c.infoHash || "").trim().toLowerCase();
  const magnet = String(c.magnet || "").trim();
  if (hash) out.push(`kind:${hash}`);
  if (magnet) {
    const fromMagnet = magnet.match(/xt=urn:btih:([0-9a-fA-F]{40})(?![0-9a-zA-Z])/);
    if (fromMagnet) out.push(`kind:${fromMagnet[1].toLowerCase()}`);
    out.push(`kind:${magnet}`);
  }
  if (!hash && !magnet && c.nzbUrl) out.push(`kind:${String(c.nzbUrl).trim()}`);
  return out;
}

/**
 * Whether `exclude` names this release: by the id Ether forms (with or without the selected-file
 * suffix) or by the plugin's own ref (kept for older callers and tests).
 */
export function isReleaseExcluded(excluded: Set<string>, releaseId: string, candidate?: SourceCandidate, index = -1): boolean {
  if (excluded.size === 0) return false;
  if (excluded.has(releaseId) || (index >= 0 && excluded.has(`src-${index}-${releaseId}`))) return true;
  if (!candidate) return false;
  const bases = hostReleaseBases(candidate).map(normalizeExcludeId);
  if (bases.length === 0) return false;
  for (const raw of excluded) {
    if (!raw.startsWith("kind:")) continue;
    const e = normalizeExcludeId(raw);
    for (const b of bases) {
      if (e === b || e.startsWith(`${b}:file:`)) return true;
    }
  }
  return false;
}

/**
 * An exclude id in comparable form: "kind:" + a hash is hex in any case (lower-cased); a URL keeps
 * its path and query as they are (they are case-sensitive) and only its scheme and host lose case.
 */
function normalizeExcludeId(id: string): string {
  const rest = id.slice("kind:".length);
  if (/^[0-9a-f]{32,64}(?::file:[0-9a-f]+)?$/i.test(rest)) return `kind:${rest.toLowerCase()}`;
  const url = rest.match(/^(https?:\/\/)([^\/?#]*)(.*)$/i);
  if (url) return `kind:${url[1].toLowerCase()}${url[2].toLowerCase()}${url[3]}`;
  return id;
}

/** At most this many other releases of a song are searched for it. */
const MAX_RECORDING_RELEASES = 4;

interface RecordingPlan {
  candidates: Array<{ title: string; artistName: string; year: number; releaseType: ReleaseType; trackCount: number }>;
  idx: number;
  /** When the release at idx was first looked at. */
  startedAt?: number;
  /** A release's search stayed unfinished: the end of the plan is then no "nothing found" to remember. */
  unfinished?: boolean;
}

/**
 * The other releases worth searching for one song, best first: singles and EPs (small, fast to
 * verify), other albums and editions, soundtracks, then compilations. The song's own album and
 * repeats of one title are left out.
 */
/** A recording's verified releases, mapped onto the song asking (any album's copy of it). */
function releasesForItem(releases: VerifiedAlbumRelease[], itemId: string): VerifiedAlbumRelease[] {
  return releases.map((rel) => {
    const mapping = rel.tracks[itemId] || Object.values(rel.tracks)[0];
    return mapping ? { ...rel, tracks: { [itemId]: mapping } } : rel;
  });
}

export function pickRecordingReleases(releases: MBRecordingRelease[], ownAlbumTitle: string): RecordingPlan["candidates"] {
  const own = normalizeText(stripEditionSuffix(ownAlbumTitle || ""));
  const ownExact = normalizeText(ownAlbumTitle || "");
  const seen = new Set<string>();
  // The library album's own title comes last: its other editions are tried, but only once and
  // after every other release that holds the song.
  const rank = (r: MBRecordingRelease): number => {
    if (own && normalizeText(stripEditionSuffix(r.title)) === own) return 5;
    const sec = r.secondaryTypes.map((t) => t.toLowerCase());
    if (sec.includes("compilation")) return 4;
    if (sec.length > 0) return 3;
    const p = r.primaryType.toLowerCase();
    return p === "single" ? 0 : p === "ep" ? 1 : 2;
  };
  const typeOf = (r: MBRecordingRelease): ReleaseType => {
    const sec = r.secondaryTypes.map((t) => t.toLowerCase());
    if (sec.includes("compilation")) return "compilation";
    if (sec.includes("live")) return "live";
    const p = r.primaryType.toLowerCase();
    return p === "single" ? "single" : p === "ep" ? "ep" : "album";
  };
  const out: RecordingPlan["candidates"] = [];
  for (const r of [...releases].sort((a, b) => rank(a) - rank(b))) {
    const key = normalizeText(stripEditionSuffix(r.title));
    if (!key || seen.has(key)) continue;
    // The very album the listener plays from is searched already.
    if (ownExact && normalizeText(r.title) === ownExact) continue;
    seen.add(key);
    out.push({ title: r.title, artistName: r.artistName, year: r.year, releaseType: typeOf(r), trackCount: r.trackCount });
    if (out.length >= MAX_RECORDING_RELEASES) break;
  }
  return out;
}

export function albumStageKey(albumId: string): string {
  return `${KV_KEYS.albumStage}${albumId}`;
}

export function concertCacheKey(concertId: string): string {
  return `${KV_KEYS.concertRelease}${concertId}`;
}

function concertStageKey(concertId: string): string {
  return `${KV_KEYS.concertStage}${concertId}`;
}

export function searchMemoKey(entityId: string, query: string): string {
  const norm = normalizeText(query).slice(0, 96) || query.trim().toLowerCase().slice(0, 96);
  return `${KV_KEYS.searchMemo}${entityId}:${norm}`;
}

interface SearchQueryMemo {
  status: "inflight" | "done";
  at: number;
  rawCount: number;
  candidates?: SourceCandidate[];
  errored?: boolean;
  /** Some indexers were still running, timed out or failed: the answer may grow. */
  incomplete?: boolean;
  /** When the query was first sent (`at` is the last time the host was asked). */
  since?: number;
  /** A host call for it is running until then: another call does not send the same search. */
  busyUntil?: number;
}

/** Which sources answered a search lately (id -> time): one of them reporting an error now is down. */
const SOURCE_HEALTH_KEY = "src_health_v1";
const SOURCE_HEALTH_WINDOW_MS = 6 * HOUR_MS;
const SOURCE_HEALTH_REFRESH_MS = 5 * 60 * 1000;
/** Set while a source that normally answers reports errors; a miss found meanwhile lives this long. */
const SOURCE_DOWN_KEY = "src_down_v1";
const SOURCE_DOWN_MEMO_MS = 3 * 60 * 1000;
const MISS_TTL_WHILE_DOWN_MS = 2 * 60 * 1000;
/** How long one album's or concert's unfinished search is tried again (within a few minutes' memory). */
const UNFINISHED_SEARCH_MAX_MS = 12_000;
const INCONCLUSIVE_WINDOW_MS = 3 * 60 * 1000;
/** An answer some indexers did not finish is kept only briefly as a fallback. */
const INCOMPLETE_MEMO_TTL_MS = 30 * 1000;
/**
 * An incomplete answer is reused as is only this long (so concurrent polls never duplicate a
 * host search); after that the next call asks the host again, which by then holds what the
 * slow sources delivered.
 */
const INCOMPLETE_MEMO_REUSE_MS = 800;
/** Delay before an inconclusive album/concert is retried; the tries span UNFINISHED_SEARCH_MAX_MS, enough for a 7 s source. */
const INCONCLUSIVE_RETRY_MS = 500;

/**
 * A refused answer pends this long: Ether 0.3.25 refuses most sources of an unattended (queue-time)
 * search, and only the listener's own play searches them. The host does not poll an unattended call
 * and bounds a play's wait itself (18 s), so the plugin stores nothing and simply says "not yet".
 */
const REFUSED_RETRY_MS = 1000;
/**
 * Sources that answered a music (or concert) search with category_unsupported, per category string:
 * how often, first and last time, name. Kept briefly: the host gives the same error for an add-on it
 * cannot reach for a moment (a restart, an update, a re-enable), so one answer teaches nothing.
 */
const NO_CATEGORY_KEY = "src_nocat_v2:";
const NO_CATEGORY_TTL_MS = 30 * 60 * 1000;
/** A source is learned as unable to answer only after this many such answers, this far apart, none answered in between. */
const NO_CATEGORY_MIN_ANSWERS = 2;
const NO_CATEGORY_MIN_SPAN_MS = 60 * 1000;
type NoCategoryEntry = { n: number; first: number; last: number; name?: string };

/** Soulseek sources: the one source many albums have; never learned away, whatever it answers. */
export function isSoulseekSourceName(name: string | undefined): boolean {
  return /slsk|soulseek/i.test(String(name || ""));
}
/** Sources that answered a search in a category string: never left out for it on a category_unsupported. */
const CATEGORY_OK_KEY = "src_catok_v1:";
const CATEGORY_OK_TTL_MS = 30 * 24 * HOUR_MS;
/** The host's indexer listing (ids, names, kinds), kept briefly: a play does not ask for it on every call. */
const INDEXER_LISTING_KEY = "idx_list_v1";
const INDEXER_LISTING_TTL_MS = 5 * 60 * 1000;

/** The host's own anime-only rule (newznab/category_routing.go namedAnimeSource): it never searches one for music. */
export function isAnimeOnlySourceName(name: string | undefined): boolean {
  const n = String(name || "").toLowerCase().replace(/[\s\-_.]/g, "");
  return n.replace(/^prowlarr\//, "").startsWith("animetosho");
}

/**
 * Whether the host refused part of an indexer_search: a source reported "skipped" that this plugin
 * did not leave out itself (skipIndexers ids or names) and that is not paused by its circuit breaker.
 * Ether 0.3.25 answers an unattended search from cache only ("background check cannot decide this
 * source") for all but two sources, and for every source after a recent miss on any one. What a
 * refused source would have found is unknown: the answer is never "nothing exists".
 */
export function searchRefused(
  res: { indexers?: Array<{ indexerId?: string; indexer?: string; status?: string; reason?: string }> } | null | undefined,
  skipped: string[] = []
): boolean {
  if (!res || !Array.isArray(res.indexers)) return false;
  const ours = new Set(skipped.map((x) => String(x).trim().toLowerCase()).filter(Boolean));
  return res.indexers.some((st) => {
    if (st.status !== "skipped" || st.reason === "paused_backoff") return false;
    const id = String(st.indexerId || "").trim().toLowerCase();
    const name = String(st.indexer || "").trim().toLowerCase();
    return !(id && ours.has(id)) && !(name && ours.has(name));
  });
}

/** Negative records written without proof of a completed search are reused only once they are this old (a host that sends no `done` and no purpose). */
const UNCONFIRMED_NEGATIVE_GRACE_MS = 2 * 60 * 1000;

/**
 * Whether an indexer_search answer is final: every indexer answered or was skipped. The host's own
 * `done: false` says it is not. Indexers that cannot search by category (an error answer, such as
 * `category_unsupported`) do not keep a search open once another indexer has answered.
 */
export function searchIncomplete(res: { done?: boolean; pending?: unknown[]; indexers?: Array<{ status?: string }> } | null | undefined): boolean {
  if (!res) return true;
  if (res.done === false) return true;
  if (Array.isArray(res.pending) && res.pending.length > 0) return true;
  const statuses = res.indexers || [];
  // The host reported that it asked no indexer at all: nothing was searched.
  if (Array.isArray(res.indexers) && statuses.length === 0) return true;
  if (statuses.some((s) => s.status === "pending" || s.status === "timed_out")) return true;
  // A status this plugin does not know (not_attempted ...) is no answer either.
  if (statuses.some((s) => s.status && !["answered", "error", "skipped"].includes(s.status))) return true;
  // An indexer that answers every music search with an error (one with no audio category, a
  // source that only knows films) would otherwise keep each search open for good: when the
  // others have answered, the search is as complete as it will get.
  const answered = statuses.some((s) => s.status === "answered");
  return !answered && statuses.some((s) => s.status === "error");
}

function compactCandidateForMemo(c: SourceCandidate): SourceCandidate {
  const out: SourceCandidate = {};
  if (c.infoHash) out.infoHash = c.infoHash;
  if (c.magnet) out.magnet = c.magnet;
  if (c.nzbUrl) out.nzbUrl = c.nzbUrl;
  if (c.title) out.title = c.title;
  if (typeof c.size === "number") out.size = c.size;
  if (typeof c.seeders === "number") out.seeders = c.seeders;
  if (typeof c.cached === "boolean") out.cached = c.cached;
  if (c.indexer) out.indexer = c.indexer;
  if (c.indexerId) out.indexerId = c.indexerId;
  if (typeof c.score === "number") out.score = c.score;
  if (typeof c.resolution === "number") out.resolution = c.resolution;
  if (c.source) out.source = c.source;
  if (c.codec) out.codec = c.codec;
  if (c.pluginRelease) out.pluginRelease = { plugin: c.pluginRelease.plugin, id: c.pluginRelease.id };
  return out;
}

/**
 * Returns true when `narrower` contains every normalized token of `broader` (plus extra
 * terms such as a release year). On Newznab/Torznab AND-searches, a strictly narrower query
 * cannot match anything when the broader query already returned 0 results.
 */
export function isStrictlyNarrowerQuery(broader: string, narrower: string): boolean {
  const bToks = normalizeText(broader).split(/\s+/).filter(Boolean);
  const nToks = new Set(normalizeText(narrower).split(/\s+/).filter(Boolean));
  if (bToks.length === 0 || nToks.size <= bToks.length) return false;
  return bToks.every((t) => nToks.has(t));
}

interface ConcertResolveTarget {
  id: string;
  artistName: string;
  title: string;
  year: number;
  filmedYear: number;
  durationSec: number;
  imdbId?: string;
  standaloneTitle?: boolean;
}

interface ListedCandidate {
  ref: string;
  files: ReleaseFile[];
  cached: boolean;
  /** The listing was made without the host's content probe (sizes approximate). */
  probeSkipped?: boolean;
  /** The mapping onto the album, kept with the listing: the slice that resumes the deferred check does not match again (it is slow in the plugin runtime). */
  match?: AlbumFileMatchResult;
}

interface ConcertResolveStage {
  concert: ConcertResolveTarget;
  preRanked: Array<{ cand: SourceCandidate; score: number }>;
  nextIdx: number;
  verified: VerifiedConcertRelease[];
  archiveFallbacks: VerifiedConcertRelease[];
  debridFallbacks: VerifiedConcertRelease[];
  excludedSig: string;
  rawCandidateCount?: number;
  usenetChecksUsed?: number;
  usenetCheckDisabled?: boolean;
  /** release_files of the candidate at nextIdx whose usenet_check was deferred to this slice. */
  listed?: ListedCandidate;
  /** The search or file verification did not run to completion. */
  searchIncomplete?: boolean;
}

interface ResolveStage {
  /** The stage began from copies an earlier stage accepted (see saveStage). */
  restoredAccepted?: boolean;
  album: CanonicalAlbum;
  /** The track whose play started this search: a release counts as found when it serves it. */
  wantedId?: string;
  /** Title of the wanted track, for a track whose id the album's list does not carry. */
  wantedTitle?: string;
  /** Candidates an earlier search for this album already listed (left out of the shortlist). */
  skipRefs?: string[];
  /** Searches already continued for tracks the cached releases did not serve. */
  resumes?: number;
  preRanked: Array<{ cand: SourceCandidate; score: number; volume?: boolean }>;
  nextIdx: number;
  verified: VerifiedAlbumRelease[];
  archiveFallbacks: VerifiedAlbumRelease[];
  debridFallbacks: VerifiedAlbumRelease[];
  excludedSig: string;
  rawCandidateCount?: number;
  usenetChecksUsed?: number;
  /** U6: the second listing was considered for this stage (once). */
  secondListingDone?: boolean;
  /** U3.2: early checks (earlyCheckMs) this stage started; not part of usenetChecksUsed. */
  earlyChecksUsed?: number;
  usenetCheckDisabled?: boolean;
  /** release_files of the candidate at nextIdx whose usenet_check was deferred to this slice. */
  listed?: ListedCandidate;
  /** The search or file verification did not run to completion. */
  searchIncomplete?: boolean;
  /** The search behind this stage left some indexers out (a background job): no verdict a play trusts. */
  filtered?: boolean;
  /** When the stage's probing began: lone partial sources are only waited past for so long. */
  startedAt?: number;
  /** The releases the record had when this search began: the new record never lacks one of them. */
  earlierReleases?: VerifiedAlbumRelease[];
  /** Candidates were left unscored for want of time: the album is not exhausted. */
  hadUnscored?: boolean;
  /** A song-query stage: it adds to the album's record without ending the album's own search. */
  trackPhase?: boolean;
  /** A resume of a record holding no lossless release: the stage goes on (the known copy answers meanwhile) until a lossless one is verified or MORE_PROBING_MAX_MS has passed. */
  upgrading?: boolean;
  /** lossyUpgrade on: when a play (not an upgrade ask) last wrote this stage; an ask yields to a young one. */
  touchedAt?: number;
  /** The plugin copy was promoted ahead of the queued candidates once: not again for this stage. */
  promoted?: boolean;
  /** pluginCopyFirstCall: the plugin copies were moved ahead of the pending Usenet listing (once per stage). */
  pcfDone?: boolean;
  /** The "listing more plugin copies as fallbacks" line was logged for this stage. */
  pluginFallbackLogged?: boolean;
  /** The host answered "still running" for the listing of the candidate at nextIdx: its flight goes on, the next call joins it. */
  pendingListing?: { ref: string; since: number; polls: number; /** Time of the last "still running" answer (absent on a stage cached before it existed). */ last?: number };
  /** Slices this stage has run (a play call continuing it each time). */
  slices?: number;
  /** How often each candidate's usenet_check was deferred to the next slice: after MAX_CHECK_DEFERRALS it is verified unchecked. */
  deferrals?: Record<string, number>;
  /** How often the host answered each candidate's usenet_check "still running" (started, no verdict). Separate from deferrals. */
  checkPolls?: Record<string, { n: number; since: number; last: number } | number>;
  /** checkBesideListing: the usenet_check started beside each candidate's listing (by release ref): still running on the host, ok, or dead. n: host asks, last: when the latest was sent. */
  beside?: Record<string, { s: "started" | "ok" | "dead"; n: number; last: number }>;
  /** The host refused or could not take a beside-check: none more in this stage. */
  besideOff?: boolean;
  /** The album record's `exhausted` as the song query found it (that search says nothing of the album's shortlist). */
  priorExhausted?: boolean;
}

/** A release a source plugin answered the search with: Ether lists and opens it through that plugin. */
export function isPluginCandidate(c: SourceCandidate): boolean {
  return Boolean(c.pluginRelease?.plugin && c.pluginRelease?.id) && !c.infoHash && !c.magnet && !c.nzbUrl;
}

export function candidateRefOf(c: SourceCandidate): string {
  if (isPluginCandidate(c)) return `plg:${c.pluginRelease!.plugin}:${c.pluginRelease!.id}`;
  if (c.infoHash) return `ih:${c.infoHash.toLowerCase()}`;
  if (c.nzbUrl) return `nzb:${c.nzbUrl}`;
  if (c.magnet) return `mag:${c.magnet.slice(0, 80)}`;
  return `title:${normalizeText(c.title || "")}`;
}

/**
 * Identify true Usenet NZB candidates while rejecting Cardigann torrent-site URLs
 * (e.g., LimeTorrents HTML/.torrent links placed in nzbUrl when infoHash is absent).
 */
export function isUsenetCandidate(c: SourceCandidate): boolean {
  if (!c.nzbUrl || c.infoHash || c.magnet) return false;
  if (typeof c.seeders === "number" && c.seeders > 0) return false;
  const idx = String(c.indexer || "").toLowerCase();
  if (/torrent|pirate|1337x|nyaa|rarbg|yts|eztv|rutracker|kickass|magnet/i.test(idx)) {
    return false;
  }
  const url = String(c.nzbUrl).toLowerCase();
  if (/(?:^|\/|-)torrent(?:\b|\/|\.|$)|limetorrents|1337x|thepiratebay/i.test(url)) {
    return false;
  }
  return true;
}

export interface QualityClassification {
  tier: VerifiedAlbumRelease["qualityTier"];
  codec: string;
  mime: string;
  label: string;
  /** Preference score where higher is better. */
  points: number;
  lossless: boolean;
}

/** A release name that says its audio is 24-bit / hi-res. */
const HI_RES_TITLE_RE = /\b(?:24\s*-?\s*bit|24bit|24[-_/ ]?(?:44|48|88|96|176|192)|(?:44|48|88|96|176|192)[-_/ ]24|hi-?res)\b/i;

/**
 * Classify release quality from candidate title (and verified audio file extensions when known).
 * Enforces owner priority: FLAC > ALAC/WAV > MP3 320 / V0 / AAC 256+ / Opus > lower lossy.
 */
export function classifyReleaseQuality(
  title: string,
  files?: ReleaseFile[],
  pref: QualityPreference = "flac_preferred"
): QualityClassification {
  const t = String(title || "");
  const audioExts = (files || [])
    .map((f) => audioFormatOfPath(f.path))
    .filter((info): info is NonNullable<typeof info> => info !== null);

  const hasFlacFile = audioExts.some((a) => a.ext === "flac");
  const hasLosslessFile = audioExts.some((a) => a.lossless);
  const firstFile = audioExts[0];

  const is24Bit = HI_RES_TITLE_RE.test(t);
  // A 24-bit tag with no lossy format beside it ("96-24", "24-96") is a lossless rip whose name
  // leaves the format out; the files decide once they are listed.
  const isLossyTitle = /\b(?:mp3|aac|m4a|ogg|opus|wma|320|256|192\s*k(?:bps)?|v0|v2)\b/i.test(t);
  const isFlacTitle = /\bflac\b/i.test(t) || (is24Bit && !isLossyTitle);
  const isVinyl = /\b(?:vinyl|lp\s*rip|pbthal)\b/i.test(t);
  const isWebOrCd = /\b(?:web|cd|qobuz|tidal|bandcamp|cdrip|eac)\b/i.test(t);

  if (hasFlacFile || (!firstFile && isFlacTitle)) {
    const tier: VerifiedAlbumRelease["qualityTier"] = is24Bit ? "flac24" : "flac";
    const sourceDetail = is24Bit ? "24-bit Lossless" : isWebOrCd ? "WEB/CD Lossless" : isVinyl ? "Vinyl Lossless" : "Lossless";
    // Slightly prefer clean WEB/CD FLAC over noisy vinyl rips unless 24-bit.
    let points = is24Bit ? 105 : 100;
    if (isVinyl && !is24Bit) points -= 6;
    if (pref === "high_bitrate") points = 92;
    return {
      tier,
      codec: "FLAC",
      mime: "audio/flac",
      label: `FLAC · ${sourceDetail}`,
      points,
      lossless: true,
    };
  }

  if (hasLosslessFile || (!firstFile && /\b(?:alac|wav|aiff|wavpack|lossless)\b/i.test(t))) {
    const codec = firstFile?.codec || (/\balac\b/i.test(t) ? "ALAC" : "WAV");
    const mime = firstFile?.mime || (codec === "ALAC" ? "audio/mp4" : "audio/wav");
    return {
      tier: "lossless",
      codec,
      mime,
      label: `${codec} · Lossless`,
      points: pref === "high_bitrate" ? 88 : 92,
      lossless: true,
    };
  }

  const is320OrHigh =
    /\b(?:320|cbr\s*320|v0|aac\s*256|m4a\s*256|itunes\s*plus|opus)\b/i.test(t) ||
    firstFile?.ext === "opus" ||
    firstFile?.ext === "m4a" ||
    firstFile?.ext === "aac";

  if (is320OrHigh) {
    const codec = firstFile?.codec || (/\baac|m4a\b/i.test(t) ? "AAC" : /\bopus\b/i.test(t) ? "Opus" : "MP3");
    const mime = firstFile?.mime || (codec === "AAC" ? "audio/mp4" : codec === "Opus" ? "audio/opus" : "audio/mpeg");
    const bitTag = codec === "MP3" ? (/\bv0\b/i.test(t) ? "V0" : "320") : "High";
    return {
      tier: "lossy_high",
      codec,
      mime,
      label: `${codec} ${bitTag}`,
      points: pref === "lossless_only" ? -1000 : pref === "high_bitrate" ? 96 : 70,
      lossless: false,
    };
  }

  const codec = firstFile?.codec || "MP3";
  const mime = firstFile?.mime || "audio/mpeg";
  return {
    tier: "lossy",
    codec,
    mime,
    label: codec,
    points: pref === "lossless_only" ? -1000 : 45,
    lossless: false,
  };
}

/**
 * Album titles that name a kind of release, not one release ("Greatest Hits", "Live", "The
 * Collection"): a folder with such a title and no artist could be anyone's.
 */
const GENERIC_ALBUM_TITLE_RE =
  /^(?:the |a )?(?:(?:very )?best(?: of)?|greatest hits|hits|live|unplugged|acoustic|(?:original )?(?:motion picture )?soundtrack|ost|score|(?:the )?collection|(?:the )?essentials?|(?:the )?essential collection|singles|(?:the )?singles collection|anthology|gold|platinum|icon|remixes|rarities|b sides|demos|sessions|studio sessions|originals|complete|the complete collection|greatest|classics|favou?rites|party|christmas|holiday|love songs|ballads|instrumentals?|the album|album|ep|the ep|demo|selected|selections?|retrospective|compilation|hit singles|number ones|no ?1s)(?: (?:vol(?:ume)?|part|pt|no)? ?\d+| [ivx]{1,4})?$/;

export function isGenericAlbumTitle(title: string): boolean {
  const key = normalizeTitleKey(title).replace(/\b(?:19|20)\d\d\b/g, " ").replace(/\s{2,}/g, " ").trim();
  return GENERIC_ALBUM_TITLE_RE.test(key);
}

/**
 * Score how well an indexer candidate title matches the canonical album BEFORE fetching file lists.
 */
/** Words in a release name that describe the release, not its title. */
const RELEASE_DESCRIPTION_WORDS = new Set(
  (
    "flac mp3 wav alac aac ogg opus ape wma dsd sacd mqa web cd cds cdm cdr vinyl lp rip remaster remastered " +
    "deluxe edition expanded anniversary special limited reissue lossless album self titled the and " +
    "retail proper repack real read nfo scene digital stereo mono hdtracks qobuz tidal bit khz kbps " +
    "vbr cbr disc discs box set bonus tracks track japan japanese usa germany europe import version"
  ).split(" ")
);

/**
 * A self-titled album ("Metallica" by Metallica) matches every release of the artist by name
 * alone. Tells apart the ones that name another title: the album's name appears once only, and
 * the rest of the release name carries title words (or one such word without the album's year).
 */
export function isOtherTitleForSelfTitledAlbum(
  relTitle: string,
  _normRel: string,
  normArtist: string,
  normAlbum: string,
  albumYear: number
): boolean {
  if (!normAlbum || normAlbum !== normArtist) return false;
  // A post named after a file ('[2/6] "Folder/Artist - Title.flac"') repeats the artist in its
  // path: judge the first part of the path that names the artist.
  let folder = relTitle.trim();
  if (folder.includes("/")) {
    const segments = folder
      .replace(/^\[\d+\/\d+\]\s*/, "")
      .replace(/^["']/, "")
      .split("/");
    folder = segments.find((seg) => normalizeText(seg).includes(normArtist)) ?? folder;
  }
  // A scene name ends in "-GROUP": the group is not a title word.
  const named = /^[^\s]+-[^\s]+-[^\s]+$/.test(folder) ? folder.replace(/-[A-Za-z0-9]{2,14}$/, "") : folder;
  const own = new Set(normArtist.split(/\s+/));
  const isTitleWord = (w: string) => /^[a-z]{3,}$/.test(w) && !own.has(w) && !RELEASE_DESCRIPTION_WORDS.has(w);
  const norm = normalizeText(named);
  const parts = norm.split(normAlbum);
  if (parts.length - 1 >= 2) {
    // "Artist - Artist" and "Artist - 1991 - Artist" name the album; "Artist - Mandatory Artist" does not.
    const between = parts[1].split(/\s+/).filter(Boolean);
    if (!between.some(isTitleWord)) return false;
  }
  const extra = norm.split(/\s+/).filter(isTitleWord);
  if (extra.length >= 2) return true;
  const years = Array.from(named.matchAll(/\b(19\d{2}|20\d{2})\b/g)).map((m) => Number(m[1]));
  const yearNamed = albumYear > 0 && years.includes(albumYear);
  // One other word beside the album's year is a label or a pressing, unless the release is a single.
  if (extra.length === 1) return !yearNamed || /\b(?:cds|cdm|cd\s*single|single|maxi)\b/i.test(named);
  // No other title word: still another release when it is dated to another year and is not a remaster.
  return years.length > 0 && albumYear > 0 && !yearNamed && !/remaster|reissue|anniversary/i.test(named);
}

/** Words after a small number that make it a bit depth, a rate, a disc or track count, an age: not a sequel number. */
const SEQUEL_NOT_NUMBER_NEXT = new Set([
  "bit", "bits", "khz", "hz", "cd", "cds", "cdm", "cdr", "lp", "lps", "disc", "discs", "dvd", "tracks", "track",
  "years", "year", "anniversary", "1",
  // Count words: "2 Bonus Tracks", "2 Disk Set", "2 x CD", "3 SACD", "2 Vinyl", "2 Edition".
  "bonus", "disk", "disks", "sacd", "x", "set", "vinyl", "bluray", "edition", "editions", "box", "singles", "cassette", "cassettes", "tape", "tapes",
]);
const SEQUEL_ROMAN: Record<string, number> = { i: 1, ii: 2, iii: 3, iv: 4, v: 5, vi: 6, vii: 7, viii: 8, ix: 9, x: 10 };

/** The number a token names (digits 2-20 without a leading zero, or a roman numeral), else 0. */
function sequelNumberOf(token: string): number {
  if (/^(?:[2-9]|1\d|20)$/.test(token)) return Number(token);
  // One letter ("V", "X") is too often something else after a title.
  return token.length >= 2 ? SEQUEL_ROMAN[token] || 0 : 0;
}

/**
 * A release name whose album title is followed directly by a small number ("NEU!.2", "Led
 * Zeppelin II") names the album's sequel, another album, unless the requested album carries that
 * number itself ("Led Zeppelin II" wants "II", not "IV"). Not a sequel number: a year, a bit depth
 * or rate ("16BIT", "24 bit", "44 kHz"), a disc or track count, a zero-padded track number ("01") or "5.1".
 */
export function namesSequelOfAlbum(normRel: string, normAlbum: string, rawRel = ""): boolean {
  if (!normAlbum) return false;
  // A post named after a file ("Discovery - 12 - Veridis Quo.flac"): the number is a track number.
  // A real file name ends in its extension (or a quote, a bracket, a path separator or "yEnc" after it); ".FLAC-GROUP" is a scene tag.
  if (/\.(?:flac|mp3|m4a|wav|ogg|opus|ape|wv|aac|wma|aiff?)(?:["'\])}\/]|\s+yenc\b|\s*$)/i.test(rawRel)) return false;
  let album = normAlbum.split(/\s+/);
  const lastWord = album[album.length - 1];
  const own = album.length > 1 ? (/^\d+$/.test(lastWord) ? Number(lastWord) : SEQUEL_ROMAN[lastWord] || 0) : 0;
  if (own > 0) album = album.slice(0, -1);
  else if (/^\d+$/.test(lastWord) || SEQUEL_ROMAN[lastWord]) return false;
  const rel = normRel.split(/\s+/);
  for (let i = 0; i + album.length < rel.length; i++) {
    if (!album.every((w, k) => rel[i + k] === w)) continue;
    const n = sequelNumberOf(rel[i + album.length]);
    if (n === 0 || n === own) continue;
    const after = rel[i + album.length + 1] || "";
    if (SEQUEL_NOT_NUMBER_NEXT.has(after)) continue;
    // "[2/14]", "16-44.1": another number follows (a year does not count: "NEU! 2 (1973)").
    if (/^\d+$/.test(after) && !/^(?:19|20)\d\d$/.test(after)) continue;
    return true;
  }
  return false;
}

/**
 * Whether the audio members listed inside a release's archives show it is not this album, so a
 * track picked from it by name would be the wrong file or ambiguous: a title the album has once
 * is there more than once (a single packed as WAV and MP3), or most members name no album track.
 */
export function archiveMembersContradictAlbum(
  album: { tracks: Array<{ title: string }> },
  members: Array<{ path: string }>,
  // duplicatesOnly: judge only a title listed more often than the album has it (a release of
  // another edition may hold many files that name no track of this one).
  opts?: { duplicatesOnly?: boolean }
): boolean {
  if (members.length === 0) return false;
  const titles = new Map<string, number>();
  for (const tr of album.tracks) {
    const k = normalizeText(coreReleaseTitle(tr.title));
    if (k) titles.set(k, (titles.get(k) || 0) + 1);
  }
  // A member names a track when its file name carries the track's title, whatever else is in
  // it ("01-artist-track_title", "Artist - Track Title (Live)").
  const copies = new Map<string, number>();
  let named = 0;
  for (const m of members) {
    const base = (m.path.replace(/\\/g, "/").split("/").pop() || m.path).replace(/\.[^.]+$/, "");
    const name = ` ${normalizeText(base)} `;
    let title = "";
    for (const k of titles.keys()) {
      if (k.length > title.length && name.includes(` ${k} `)) title = k;
    }
    if (!title) continue;
    named++;
    // The same file name in two formats or folders is the same recording twice.
    const key = `${title}|${name}`;
    copies.set(key, (copies.get(key) || 0) + 1);
  }
  for (const [key, n] of copies) {
    if (n > (titles.get(key.split("|")[0]) || 0)) return true;
  }
  return !opts?.duplicatesOnly && members.length >= 3 && named * 2 < members.length;
}

/** A release name that is a compilation, a various-artists pack or somebody's "presents": it may hold many artists' songs. */
const COMPILATION_NAME_RE = /\b(?:various|presents?|compilation|va|tribute|soundtrack|ost|sampler|mixtape)\b/i;

export function preScoreAlbumCandidate(
  candidate: SourceCandidate,
  album: {
    artistName: string;
    title: string;
    year: number;
    releaseType: ReleaseType;
    durationSec: number;
    /** The artist the listener sees when it differs from the album's credited artist. */
    altArtistName?: string;
    /** One song is wanted from this release (the single-track fallback): any release holding it will do. */
    recording?: boolean;
    /** The wanted song's title: a single is named after it, whatever album is searched. */
    altTitle?: string;
    /** Tracks the library lists on the album. */
    trackCount?: number;
    /**
     * A single or a 1-3 track release, or a song query: a release that names the artist (or a
     * credited or featured one, or is a compilation) but not this title is not dropped by its
     * name ("maybe"): its file list decides.
     */
    lenient?: boolean;
    /** Other artists credited on the wanted song (featured, track artist). */
    otherArtists?: string[];
  },
  pref: QualityPreference,
  options?: { allowUnconfirmedTorrent?: boolean; allowVolume?: boolean }
): { accepted: boolean; score: number; reasons: string[]; maybe?: boolean; artistRatio?: number; volumeOnly?: boolean } {
  const relTitle = String(candidate.title || "").trim();
  if (!relTitle) return { accepted: false, score: 0, reasons: ["empty candidate title"] };

  const variousArtists = isVariousArtistsName(album.artistName);
  const normRelEarly = normalizeText(relTitle);
  const sameAlbumEdition =
    !variousArtists && normalizeText(album.artistName) !== "" && normalizeText(coreReleaseTitle(album.title)).length >= 3 &&
    normRelEarly.includes(`${normalizeText(album.artistName)} ${normalizeText(coreReleaseTitle(album.title))}`);
  const rej = isRejectedReleaseForRequest(relTitle, album.title, album.releaseType, {
    allowCompilations: Boolean(album.recording) || Boolean(album.lenient) || variousArtists,
    sameAlbumEdition,
    artistName: album.artistName,
  });
  if (rej.rejected) {
    return { accepted: false, score: 0, reasons: [rej.reason || "rejected release type"] };
  }

  const ver = isWrongVersionRelease(relTitle, album.title, album.artistName);
  // "Volume 1" of a series when the request names no volume: refused by name, unless asked to let
  // it through (the last-resort probe: its file list must hold the track by an exact title).
  if (ver.rejected && !(ver.softVolume && options?.allowVolume)) {
    return { accepted: false, score: 0, reasons: [ver.reason || "different version"], ...(ver.softVolume ? { volumeOnly: true } : {}) };
  }

  const qual = classifyReleaseQuality(relTitle, undefined, pref);
  if (qual.points < 0) {
    return { accepted: false, score: 0, reasons: ["lossy release rejected by lossless_only setting"] };
  }

  const normRel = normalizeText(relTitle);
  const normArtist = normalizeText(album.artistName);
  const cleanAlbum = coreReleaseTitle(album.title);
  const normAlbum = normalizeText(cleanAlbum);

  const reasons: string[] = [];

  if (isOtherTitleForSelfTitledAlbum(relTitle, normRel, normArtist, normAlbum, album.year)) {
    return { accepted: false, score: 0.2, reasons: ["self-titled album: release names another title"] };
  }

  if (namesSequelOfAlbum(normRel, normAlbum, relTitle)) {
    return { accepted: false, score: 0.2, reasons: ["release names the album's sequel (a number after the title)"] };
  }

  // Artist match check (all significant artist tokens or strong similarity)
  const artistTokens = normArtist.split(/\s+/).filter((t) => t.length >= 2 && t !== "the");
  const relWords = new Set(normRel.split(/\s+/));
  let artistHits = 0;
  for (const tok of artistTokens) {
    if (relWords.has(tok) || normRel.includes(tok)) artistHits++;
  }
  let artistRatio = artistTokens.length > 0 ? artistHits / artistTokens.length : 1;
  if (album.altArtistName && artistRatio < 0.6) {
    const altTokens = normalizeText(album.altArtistName).split(/\s+/).filter((t) => t.length >= 2 && t !== "the");
    if (altTokens.length > 0) {
      let altHits = 0;
      for (const tok of altTokens) if (relWords.has(tok) || normRel.includes(tok)) altHits++;
      artistRatio = Math.max(artistRatio, altHits / altTokens.length);
    }
  }
  // A various-artists album's release names carry no one artist.
  if (variousArtists) artistRatio = Math.max(artistRatio, 1);

  // Album title match check
  const albumTokens = normAlbum.split(/\s+/).filter((t) => t.length >= 2 && t !== "the" && t !== "and");
  let albumHits = 0;
  for (const tok of albumTokens) {
    if (relWords.has(tok) || normRel.includes(tok)) albumHits++;
  }
  let albumRatio = albumTokens.length > 0 ? albumHits / albumTokens.length : (normRel.includes(normAlbum) ? 1 : 0);
  // Titles in other scripts normalize to nothing above: compare them letter for letter too.
  const keyRel = normalizeTitleKey(relTitle);
  const keyWords = new Set(keyRel.split(" "));
  const tokenRatioOf = (title: string): { ratio: number; tokens: number; length: number } => {
    const key = normalizeTitleKey(title);
    const toks = key.split(" ").filter((t) => t.length >= 2 && t !== "the" && t !== "and");
    if (toks.length === 0) return { ratio: 0, tokens: 0, length: key.length };
    let hits = 0;
    for (const t of toks) if (keyWords.has(t) || keyRel.includes(t)) hits++;
    return { ratio: hits / toks.length, tokens: toks.length, length: key.length };
  };
  const own = tokenRatioOf(cleanAlbum);
  albumRatio = Math.max(albumRatio, own.ratio);
  if (album.altTitle) {
    // The recording path: a single is named after the song, not after the album being tried.
    albumRatio = Math.max(albumRatio, tokenRatioOf(coreReleaseTitle(album.altTitle)).ratio, tokenRatioOf(coreTrackTitle(album.altTitle)).ratio);
  }
  // A box set lists the albums it holds: a release of one of them cannot carry its title.
  const isCollection =
    /\b(?:collection|box|complete|anthology|studio albums?|discography|singles|essentials?|greatest hits|best of)\b/i.test(album.title) ||
    (album.trackCount || 0) >= 60;
  let namePenalty = 0;

  // "maybe": the name alone does not tie the release to the song, but a release of this kind may
  // still hold it; the file listing decides (a few such releases only are listed: see MAX_MAYBE_PROBES).
  let maybe = false;
  if (artistRatio < 0.6) {
    // A source plugin's folder is often named after the album alone ("Discovery [FLAC]",
    // a soundtrack's own title): with the whole title in it that is name enough.
    const strongTitle = own.ratio >= 1 && (own.tokens >= 3 || own.length >= 12) && !isGenericAlbumTitle(cleanAlbum);
    // One distinctive word of the artist's name in the release's ("SaD - Fade To Black" for "SaD - Symphony and Metallica").
    const artistWordInName = artistTokens.some((t) => t.length >= 3 && !["and", "the", "der", "die", "das", "les", "los", "feat"].includes(t) && relWords.has(t));
    const namesOtherArtist = (album.otherArtists || []).some((a) => {
      const toks = normalizeText(a).split(/\s+/).filter((t) => t.length >= 2 && t !== "the");
      return toks.length > 0 && toks.every((t) => normRel.includes(t));
    });
    if (isPluginCandidate(candidate) && strongTitle) {
      namePenalty += 8;
      reasons.push("no artist in name");
    } else if (album.lenient && (namesOtherArtist || artistWordInName || COMPILATION_NAME_RE.test(relTitle))) {
      maybe = true;
      namePenalty += 30;
      reasons.push(namesOtherArtist ? "names a credited artist" : artistWordInName ? "names part of the artist" : "compilation or presents: file listing decides");
    } else {
      return { accepted: false, score: 0.1, reasons: ["artist name mismatch"] };
    }
  }
  if (albumRatio < 0.65) {
    if (isCollection && artistRatio >= 0.6) {
      namePenalty += 25;
      reasons.push("release of one album of a collection");
    } else if (album.lenient && (artistRatio >= 0.6 || maybe)) {
      maybe = true;
      namePenalty += 30;
      reasons.push("title not in name: file listing decides");
    } else {
      return { accepted: false, score: 0.2, reasons: ["album title mismatch"] };
    }
  }

  // A box set of the album's own edition: listed, after the plain editions.
  const boxEdition = sameAlbumEdition && /box\s*set|\b\d+\s*-?\s*cd\b/i.test(relTitle);
  if (boxEdition) {
    namePenalty += 10;
    reasons.push("box-set edition of this album");
  }
  let score = qual.points * 0.45 + (artistRatio < 0.6 ? 0 : artistRatio * 20) + Math.min(1, albumRatio) * 25 - namePenalty;
  reasons.push(qual.label);

  // Exact contiguous album phrase boost
  if (normAlbum.length >= 3 && normRel.includes(normAlbum)) {
    score += 8;
    reasons.push("exact album title");
  }

  // Year match bonus/penalty
  if (album.year > 0) {
    const years = Array.from(relTitle.matchAll(/\b(19\d{2}|20\d{2})\b/g)).map((m) => Number(m[1]));
    if (years.includes(album.year)) {
      score += 8;
      reasons.push(`year ${album.year}`);
    } else if (years.length > 0) {
      const closest = Math.min(...years.map((y) => Math.abs(y - album.year)));
      if (closest <= 1) score += 4;
      else if (closest > 15 && !/\bremaster|reissue|anniversary\b/i.test(relTitle)) score -= 6;
    }
  }

  // Availability / source signals:
  // Strongly prefer cached Debrid releases because release_files returns exact inner audio paths
  // in ~150ms (unlike RAR-packed Usenet posts whose inner members cannot be inspected before download).
  const isUsenet = isUsenetCandidate(candidate);
  if (isPluginCandidate(candidate)) {
    // A source plugin's release lists its real files and opens on demand.
    score += 4;
    reasons.push("Source plugin");
  } else if (candidate.cached && !isUsenet) {
    score += 22;
    reasons.push("Debrid cached");
  } else if (isUsenet) {
    score += 6;
    reasons.push("Usenet");
    // On Usenet, classic scene releases (e.g. "Artist-Album-WEB-FLAC-2023-GROUP") are almost
    // always multi-part RAR archives (often DMCA'd or with scene-renamed inner files), whereas
    // P2P/unpacked posts ("[PMEDIA]", "(flac)", "[FLAC]") usually contain direct .flac/.mp3 files.
    const candTitle = String(candidate.title || "");
    const looksSceneRar = /(?:^|[\s._-])(?:WEB|CD|VINYL|24BIT|16BIT|FLAC)[\s._-]+(?:19\d\d|20\d\d)-[A-Za-z0-9]{2,14}$/i.test(candTitle.trim());
    const looksUnpackedP2P = /\[PMEDIA\]|\(flac\)|\[FLAC\]|\(24bit[- ]?\d+khz\)|\[24Bit-\d+kHz\]/i.test(candTitle);
    if (looksUnpackedP2P && !looksSceneRar) {
      score += 8;
      reasons.push("P2P unpacked likely");
    } else if (looksSceneRar) {
      score -= 14;
      reasons.push("scene RAR likely");
    }
    // A numbered part of a post ("[3/17] ...") is one piece of something: probed after whole-album
    // names. (A bonus for a clean "Artist - Album" name was tried and left out: it overturns
    // the order the quality ranking gives, which a test pins.)
    if (/^\s*[\[(]\d+\s*\/\s*\d+[\])]|\bpart\s*\d+\s*of\s*\d+\b/i.test(candTitle)) {
      score -= 8;
      reasons.push("numbered part of a post");
    }
  } else if (options?.allowUnconfirmedTorrent && (candidate.infoHash || candidate.magnet)) {
    // Providers without a bulk cache-check API (Real-Debrid, AllDebrid, Debrid-Link)
    // return cached=false on debrid_check and verify cache at acquire time.
    const seeders = typeof candidate.seeders === "number" ? candidate.seeders : 0;
    if (seeders >= 20) {
      score += 10;
      reasons.push("Debrid fallback (well-seeded)");
    } else if (seeders >= 5) {
      score += 6;
      reasons.push("Debrid fallback (seeded)");
    } else if (seeders >= 1) {
      score += 3;
      reasons.push("Debrid fallback");
    } else {
      score -= 8;
      reasons.push("Debrid fallback (unconfirmed seeders)");
    }
  } else {
    // Uncached torrents cannot have release_files inspected and won't play instantly.
    score -= 40;
  }

  // Single-file image+.cue rips cannot serve individual tracks via fileIndex.
  if (/\bimage\s*\+?\s*\.?\s*cue\b/i.test(String(candidate.title || ""))) {
    score -= 35;
    reasons.push("single-file cue image");
  }

  // Size sanity check against album duration. A release may hold more than this album (a
  // soundtrack with the single's song, a box set's constituent albums) and less of it, so the
  // bounds are wide: the file stage decides what the release serves.
  if (candidate.size && candidate.size > 0 && album.durationSec > 60) {
    const expectedBytes = (album.durationSec * (qual.lossless ? 950 : 280) * 1000) / 8;
    const ratio = candidate.size / expectedBytes;
    // Reject absurdly tiny or gigantic (likely discography/video); a one-song or few-song
    // request takes releases of any size above the lower bound.
    const fewTracks = Boolean(album.recording) || (album.trackCount || 0) > 0 && (album.trackCount || 0) <= 3;
    if (ratio < 0.03 || (!fewTracks && !boxEdition && ratio > 9.0)) {
      return { accepted: false, score: 0.1, reasons: ["size outside plausible album range"] };
    }
    // Accepted but far larger than a normal copy of the album (a 24-bit LP rip in 99 RAR volumes): its
    // listing is slow and it is usually refused afterwards, so a normal-size copy goes first.
    // No hi-res preference exists in QualityPreference, so there is no halved penalty.
    if (!fewTracks && !boxEdition && ratio > 3) {
      score -= Math.min(20, Math.round((ratio - 3) * 4));
      reasons.push("oversized for the album (slow to list)");
    }
  }

  return { accepted: true, score, reasons, ...(maybe ? { maybe: true } : {}), artistRatio };
}

export interface ExpandedReleaseFile {
  index: number;
  path: string;
  size: number;
  isArchiveMember: boolean;
  archivePath?: string;
  stored?: boolean;
  /** The size is an estimate (a listing made without the host's probe). */
  sizeApproximate?: boolean;
}

/**
 * Expand archive inner members returned by Ether's release_files (f.members) into
 * selectable file entries while preserving each member's exact inner path verbatim.
 */
export function expandReleaseFiles(files: ReleaseFile[]): ExpandedReleaseFile[] {
  const out: ExpandedReleaseFile[] = [];
  for (const f of files) {
    if (Array.isArray(f.members) && f.members.length > 0) {
      for (const m of f.members) {
        if (!m || typeof m.path !== "string" || !m.path.trim()) continue;
        out.push({
          index: typeof m.index === "number" ? m.index : 0,
          path: m.path,
          size: typeof m.size === "number" ? m.size : 0,
          isArchiveMember: true,
          archivePath: f.path,
          stored: m.stored,
        });
      }
    } else {
      out.push({
        index: f.index,
        path: f.path,
        size: f.size,
        isArchiveMember: false,
        ...(f.sizeApproximate ? { sizeApproximate: true } : {}),
      });
    }
  }
  return out;
}

export interface AlbumFileMatchResult {
  matched: boolean;
  partial?: boolean;
  isArchive?: boolean;
  reason?: string;
  averageConfidence: number;
  audioFileCount: number;
  tracks: Record<string, TrackFileMapping>;
  quality: QualityClassification;
}

/**
 * Verify a candidate release's file list against the canonical album tracklist.
 * - Expands archive inner members (f.members) when returned by release_files.
 * - Filters to audio files (ignoring .jpg/.cue/.log/.nfo/.par2).
 * - Enforces strict track-count guard (rejects missing tracks & multi-album packs).
 * - Maps every canonical track 1-to-1 to its exact file/member by disc/track number, title, and duration/size.
 */
export function matchAlbumReleaseFiles(
  album: CanonicalAlbum,
  releaseTitle: string,
  files: ReleaseFile[],
  pref: QualityPreference,
  // allowPartial: a folder that holds only some of the album's tracks still serves those tracks,
  // provided its own files are the album's. For a last-resort source, where what one person
  // shares is all there is.
  opts?: { allowPartial?: boolean }
): AlbumFileMatchResult {
  const expanded = expandReleaseFiles(files);
  const emptyFail = (reason: string): AlbumFileMatchResult => ({
    matched: false,
    reason,
    averageConfidence: 0,
    audioFileCount: 0,
    tracks: {},
    quality: classifyReleaseQuality(releaseTitle, expanded, pref),
  });

  const audioFiles = expanded
    .map((f) => ({ file: f, fmt: audioFormatOfPath(f.path) }))
    .filter((x): x is { file: ExpandedReleaseFile; fmt: NonNullable<ReturnType<typeof audioFormatOfPath>> } => {
      if (!x.fmt) return false;
      // Ignore tiny sample/preview/macOS resource-fork files like "._01.flac"
      const base = x.file.path.replace(/\\/g, "/").split("/").pop() || "";
      if (base.startsWith("._")) return false;
      if (x.file.size > 0 && x.file.size < 40_000) return false;
      return true;
    });

  const quality = classifyReleaseQuality(
    releaseTitle,
    audioFiles.map((a) => a.file),
    pref
  );

  if (quality.points < 0) {
    return emptyFail("lossy files rejected by lossless_only setting");
  }

  const canonicalCount = album.tracks.length;
  if (canonicalCount === 0) return emptyFail("canonical album has no tracks");
  if (audioFiles.length === 0) return emptyFail("release contains no audio files");

  // Track-count guard:
  // - Reject multi-album packs / discographies (too many tracks).
  // - Reject tiny/broken releases with far fewer audio files than the album.
  // - Allow standard studio editions (e.g. 10-12 tracks) to serve core tracks of Deluxe /
  //   Anniversary / Expanded editions (e.g. 16-30 tracks) when >=80% of the release's OWN audio
  //   files map cleanly to canonical tracks with strong confidence (full editions still outrank them).
  const isExpandedCanonical =
    stripEditionSuffix(album.title).toLowerCase() !== album.title.trim().toLowerCase() ||
    /\b(?:deluxe|anniversary|expanded|complete|special|super|bonus|encore|remaster|legacy|ultimate|edition)\b/i.test(album.title);
  const minRequiredFiles = opts?.allowPartial ? 1 : isExpandedCanonical ? Math.min(canonicalCount, 5) : canonicalCount;
  if (audioFiles.length < minRequiredFiles) {
    return emptyFail(`incomplete release: ${audioFiles.length} audio files < ${minRequiredFiles} tracks`);
  }
  // One song on another release: the release's own size bounds the files, not the target's.
  const sizeBasis = album.recordingTarget ? Math.max(album.recordingTarget.releaseTrackCount, canonicalCount) : canonicalCount;
  const maxAllowedFiles = sizeBasis + Math.min(4, Math.max(2, Math.floor(sizeBasis * 0.25)));
  if (audioFiles.length > maxAllowedFiles) {
    return emptyFail(`mismatched track count: ${audioFiles.length} audio files vs ${canonicalCount} expected`);
  }

  const slashArtists = Array.from(
    new Set([album.artistName, ...album.tracks.map((t) => t.artistName)].map((a) => String(a || "").trim()).filter((a) => a.includes("/")))
  );

  // What a name says besides its title, read from one parse: version notes, a joined lead, and the
  // ways it can be read as "segments in front of a title" (empty when none has a lead).
  const readingOf = (r: ReturnType<typeof parseTrackFilename>) => ({
    noteWords: noteVersionWords(r.titleGuess, (q) => CATALOGUE_LABEL_RE.test(q)),
    leadCollab: ((c) => (c ? prepareCollaboration(c) : null))(fileLeadCollaboration(r.rest, r.baseName)),
    leadRuns: ((cands) => (cands.some((c) => c.lead.length > 0) ? cands : []))(fileTitleCandidates(r.rest, r.baseName)).map((c0) => {
      // Numbering and format tags in front of a title name nobody: "D1T01", "A1", "WEB".
      const c = { ...c0, lead: c0.lead.filter((seg) => !isNonLeadSegment(seg)) };
      const clean = normalizeText(stripFeaturing(stripEditionSuffix(c.run)));
      const norm = normalizeText(c.run);
      return {
        lead: c.lead,
        norm,
        words: tokenSetOfNormalized(norm),
        cleanNorm: clean,
        cleanWords: tokenSetOfNormalized(clean),
        notes: noteVersionWords(c.run, (q) => CATALOGUE_LABEL_RE.test(q)),
        fullWords: normalizeTitleKey(c.run).split(" ").filter(Boolean).length,
        full: normalizeTitleKey(c.run),
      };
    }),
  });

  // Precompute normalized title forms ONCE per file & track (critical for 40-80 track box sets in WASM).
  const parsedFiles = audioFiles.map((af) => {
    const parsed = parseTrackFilename(af.file.path, album.discCount);
    // If an archive member has no disc directory/prefix of its own (e.g. "01 - Track.flac" inside "CD2.rar"),
    // infer the disc number from the parent archive volume filename for scoring only — never mutate af.file.path.
    if (af.file.isArchiveMember && parsed.disc === null && af.file.archivePath) {
      const archDisc = af.file.archivePath.match(
        /(?:^|[\s._\-\/])(?:cd|disc|disk|d)\s*[._\-]?\s*0?([1-9])(?=$|[\s._\-\/])/i
      );
      if (archDisc) {
        parsed.disc = Number(archDisc[1]);
      }
    }
    // The name as the lead and version-note rules read it: an artist's own slash is no folder, and (for a track
    // whose title is what stands before it) a dashed standard label after the title is no title.
    const neutral = neutralizeSlashArtists(af.file.path, slashArtists);
    const read = readingOf(parseTrackFilename(neutral, album.discCount));
    const labelPath = withoutDashedLabel(neutral);
    const labelParsed = labelPath === neutral ? null : parseTrackFilename(labelPath, album.discCount);
    const cleanGuess = stripFeaturing(stripEditionSuffix(parsed.titleGuess));
    const cleanBase = stripFeaturing(parsed.baseName);
    const guessNorm = normalizeText(parsed.titleGuess);
    const cleanGuessNorm = normalizeText(cleanGuess);
    const cleanBaseNorm = normalizeText(cleanBase);
    return {
      ...af,
      parsed,
      // Another version of the song, or another artist's: what the name says besides the title.
      ...read,
      // The same name without its dashed standard label, and the title that is left: it serves a track of that title only.
      labelRead: labelParsed ? { ...readingOf(labelParsed), titleKey: normalizeTitleKey(labelParsed.titleGuess) } : null,
      guessKey: normalizeTitleKey(parsed.titleGuess),
      // The guess key as liveNoteAfterTitle reads it (normalised again, then split), once per file.
      guessKeyWords: keyWordsOf(normalizeTitleKey(normalizeTitleKey(parsed.titleGuess))),
      guessNorm,
      guessWords: tokenSetOfNormalized(guessNorm),
      cleanGuess,
      cleanGuessNorm,
      cleanGuessWords: tokenSetOfNormalized(cleanGuessNorm),
      cleanBase,
      cleanBaseNorm,
      cleanBaseWords: tokenSetOfNormalized(cleanBaseNorm),
    };
  });

  const albumTitles = [album.title, coreReleaseTitle(album.title)];
  const releaseSegments = releaseAlbumParts(releaseTitle);
  const preparedTracks = album.tracks.map((tr) => {
    const cleanTitle = stripFeaturing(stripEditionSuffix(tr.title));
    const titleNorm = normalizeText(tr.title);
    const cleanTitleNorm = normalizeText(cleanTitle);
    const leadArtists = prepareLeadArtists(creditedArtistsOf(album, tr));
    return {
      tr,
      // The version words this track may carry in a file's notes: its own and its album's (live-type words count as one family).
      haveVersionWords: haveVersionWordsOf(tr.title, album.title),
      leadArtists,
      expected: expectedLeadOf(album, tr, albumTitles, releaseSegments),
      titleKey: normalizeTitleKey(tr.title),
      cleanTitleKey: normalizeTitleKey(cleanTitle),
      titleKeyWords: keyWordsOf(normalizeTitleKey(tr.title)),
      cleanTitleKeyWords: keyWordsOf(normalizeTitleKey(cleanTitle)),
      fullKey: normalizeTitleKey(tr.title),
      titleNorm,
      titleWords: tokenSetOfNormalized(titleNorm),
      cleanTitle,
      cleanTitleNorm,
      cleanTitleWords: tokenSetOfNormalized(cleanTitleNorm),
    };
  });

  // Compute pairwise match scores between every canonical track and every audio file.
  type Pair = { trackIdx: number; fileIdx: number; score: number };
  const pairs: Pair[] = [];

  for (let ti = 0; ti < preparedTracks.length; ti++) {
    const { tr, titleNorm, titleWords, cleanTitleNorm, cleanTitleWords, haveVersionWords, leadArtists, expected, fullKey, titleKey, cleanTitleKey, titleKeyWords, cleanTitleKeyWords } = preparedTracks[ti];

    for (let fi = 0; fi < parsedFiles.length; fi++) {
      const pf = parsedFiles[fi];
      let score = 0;

      // A file whose title notes carry a version word the track and its album do not ("(Wedding
      // Version)", "(JENNIE Remix)") is another version of the song, whatever its number and size
      // say; so is a file led by a collaboration of which the track's artist is only one name, when
      // the catalogue credits no such collaboration. The title matcher applies the same two rules.
      const rd = pf.labelRead && (pf.labelRead.titleKey === titleKey || pf.labelRead.titleKey === cleanTitleKey) ? pf.labelRead : pf;
      if (rd.noteWords.length > 0 && rd.noteWords.some((w) => !haveVersionWords.has(versionWordFamily(w)))) continue;
      if (rd.leadCollab && collaborationNamesOthers(rd.leadCollab, leadArtists)) continue;
      // "Song Live at Wembley 1986" for "Song": a live note with no brackets after the whole title.
      if (!haveVersionWords.has("live") && (liveNoteAfterTitle(pf.guessKeyWords, titleKeyWords) || liveNoteAfterTitle(pf.guessKeyWords, cleanTitleKeyWords))) continue;
      // Another artist's recording: the title matcher's own lead rule (classifyLead, same expected
      // lead), on the reading of the name whose title is the one nearest this track's.
      if (rd.leadRuns.length > 0 && readingIsAnother(rd.leadRuns, titleNorm, titleWords, cleanTitleNorm, cleanTitleWords, fullKey, expected, haveVersionWords)) continue;

      // 1. Title similarity (primary signal, 0..0.55) with O(1) exact-match fast path.
      let titleSim: number;
      if (
        (titleNorm && (titleNorm === pf.guessNorm || titleNorm === pf.cleanGuessNorm)) ||
        (cleanTitleNorm && (cleanTitleNorm === pf.cleanGuessNorm || cleanTitleNorm === pf.guessNorm))
      ) {
        titleSim = 1.0;
      } else if (opts?.allowPartial) {
        // A partial folder is taken on trust for the tracks it names, so a near miss is not
        // enough: "Song (Holiday Ver.)" is not "Song (JUNGWON Ver.)", whatever their numbers say.
        continue;
      } else {
        // Same result as textSimilarity on the raw strings, without normalizing them again per pair:
        // a 100-track box set against its 100 files is 10,000 pairs.
        const simDirect = similarityOfNormalized(titleNorm, titleWords, pf.guessNorm, pf.guessWords);
        const simClean = similarityOfNormalized(cleanTitleNorm, cleanTitleWords, pf.cleanGuessNorm, pf.cleanGuessWords);
        const simBase =
          pf.cleanBaseNorm === pf.cleanGuessNorm
            ? simClean
            : similarityOfNormalized(cleanTitleNorm, cleanTitleWords, pf.cleanBaseNorm, pf.cleanBaseWords);
        titleSim = Math.max(simDirect, simClean, simBase * 0.9);
      }
      score += titleSim * 0.55;

      // 2. Disc + track number alignment (0..0.35)
      const fileDisc = pf.parsed.disc ?? 1;
      const discMatches = album.discCount <= 1 || pf.parsed.disc === null || fileDisc === tr.disc;
      const trackNumMatches = pf.parsed.track !== null && pf.parsed.track === tr.trackNumber;
      const flatIndexMatches = pf.parsed.track !== null && pf.parsed.track === ti + 1;

      if (discMatches && trackNumMatches) {
        score += 0.35;
      } else if (album.discCount > 1 && pf.parsed.disc === null && flatIndexMatches) {
        // Multi-disc release numbered sequentially 01..24 in one folder.
        score += 0.30;
      } else if (pf.parsed.track !== null && !trackNumMatches && !flatIndexMatches) {
        // Track number actively disagrees -> penalize unless title is nearly identical.
        score -= titleSim >= 0.9 ? 0.05 : 0.22;
      }
      if (album.discCount > 1 && pf.parsed.disc !== null && fileDisc !== tr.disc) {
        score -= 0.25;
      }

      // 3. Duration vs file byte size sanity (0..0.10)
      if (tr.durationSec > 15 && pf.file.size > 0) {
        const approxBytes = (tr.durationSec * pf.fmt.typicalKbps * 1000) / 8;
        const sizeRatio = pf.file.size / approxBytes;
        if (sizeRatio >= 0.25 && sizeRatio <= 3.5) {
          score += 0.10;
        } else if (sizeRatio < 0.08 || sizeRatio > 8.0) {
          score -= 0.18;
        }
      } else {
        score += 0.05;
      }

      // A pair below the assignment floor is never used: leaving it out keeps the sort short.
      if (score >= 0.42) pairs.push({ trackIdx: ti, fileIdx: fi, score });
    }
  }

  // Unique 1-to-1 greedy optimal assignment by highest confidence pair.
  pairs.sort((a, b) => b.score - a.score);
  const usedTracks = new Set<number>();
  const usedFiles = new Set<number>();
  const mapping: Record<string, TrackFileMapping> = {};
  let confidenceSum = 0;
  let usedArchiveMember = false;

  for (const p of pairs) {
    if (usedTracks.has(p.trackIdx) || usedFiles.has(p.fileIdx)) continue;
    if (p.score < 0.42) continue;

    usedTracks.add(p.trackIdx);
    usedFiles.add(p.fileIdx);
    const tr = album.tracks[p.trackIdx];
    const pf = parsedFiles[p.fileIdx];
    const clamped = Math.max(0, Math.min(1, Math.round(p.score * 100) / 100));
    confidenceSum += clamped;

    if (pf.file.isArchiveMember) {
      usedArchiveMember = true;
      mapping[tr.id] = {
        fileHint: pf.file.path,
        isArchiveMember: true,
        size: pf.file.size,
        mime: pf.fmt.mime,
        confidence: clamped,
      };
    } else {
      mapping[tr.id] = {
        fileIndex: pf.file.index,
        file: pf.file.path,
        fileHint: pf.file.path,
        isArchiveMember: false,
        size: pf.file.size,
        ...(pf.file.sizeApproximate ? { sizeApproximate: true } : {}),
        mime: pf.fmt.mime,
        confidence: clamped,
      };
    }
  }

  const fullCoverage = usedTracks.size >= canonicalCount;
  const partialEditionAllowed =
    (isExpandedCanonical || Boolean(opts?.allowPartial)) &&
    usedTracks.size >= minRequiredFiles &&
    usedTracks.size >= Math.ceil(audioFiles.length * 0.8);

  if (!fullCoverage && !partialEditionAllowed) {
    return emptyFail(`only mapped ${usedTracks.size}/${canonicalCount} tracks cleanly`);
  }

  const averageConfidence = Math.round((confidenceSum / usedTracks.size) * 100) / 100;
  const minConf = fullCoverage ? 0.58 : 0.7;
  if (averageConfidence < minConf) {
    return emptyFail(`low average track mapping confidence (${averageConfidence})`);
  }

  return {
    matched: true,
    partial: !fullCoverage,
    isArchive: usedArchiveMember,
    averageConfidence,
    audioFileCount: audioFiles.length,
    tracks: mapping,
    quality,
  };
}

/**
 * Bounds for a file's bytes against the track's running time at the file's format, as a share of
 * the typical bytes: lossless 0.25x-3x (24-bit / hi-res releases up to 6x), lossy 0.35x-2.5x. A
 * track under 45 s gets 1.5 MB more on top of the upper bound (cover art, tags), not a wider
 * ratio.
 */
// Lossless up to 4.5x: a 24-bit/96 kHz FLAC is about 3.4x of CD-quality FLAC and is often not labelled.
/** An album title that starts with a generic phrase names no one album: no label forgiveness. */
const GENERIC_START_RE = /^(?:the )?(?:very )?(?:best of|best|greatest hits|essentials?|essential|collection|hits|anthology|gold|platinum|icon|classics|favou?rites|ultimate|complete)\b/;
const ALBUM_SUFFIX_WORD_RE = /^(?:\d+(?:st|nd|rd|th)?|cd|disc|disk|deluxe|edition|expanded|remaster(?:ed)?|anniversary|special|bonus|tracks?|flac|mp3|lossless|web|version|standard|limited|collectors?|and|the|of)$/;
/** Whether a release's album part is this album: equal to its core title, or that title followed by an edition, disc, year or format suffix only. */
function isAlbumPartOf(partKey: string, coreKey: string): boolean {
  if (partKey === coreKey) return true;
  if (!partKey.startsWith(`${coreKey} `)) return false;
  return partKey.slice(coreKey.length + 1).split(" ").every((w) => ALBUM_SUFFIX_WORD_RE.test(w));
}
/**
 * The version words a track may carry in a file's notes: its own title's and its album's, each at
 * its family stem; live-type words count as one family.
 */
function haveVersionWordsOf(trackTitle: string, albumTitle: string): Set<string> {
  const have = new Set([...versionWordsOf(trackTitle), ...versionWordsOf(albumTitle)].map(versionWordFamily));
  const unplugged = have.has("unplugged");
  // "Live", "Unplugged", "Concert" and "Tour" name one kind of recording: "MTV Unplugged in New York"
  // carries files tagged "(Live)", and a studio title carries none of them.
  if (Array.from(LIVE_TYPE_VERSION_WORDS).some((w) => have.has(w))) for (const w of LIVE_TYPE_VERSION_WORDS) have.add(w);
  // An album of remixes licenses a "mix"; an unplugged one licenses "acoustic".
  if (have.has("remix")) have.add("mix");
  if (unplugged) have.add("acoustic");
  return have;
}

/**
 * The artists a track is credited to: its own, the featured ones (in the catalogue and in the title
 * text, "Titanium (feat. Sia)") and the album's. Empty when the track's artist is unknown or
 * "Various Artists": no lead is judged then.
 */
function creditedArtistsOf(album: CanonicalAlbum, tr: CanonicalAlbum["tracks"][number]): string[] {
  const trackArtist = String(tr.artistName || "").trim();
  if (trackArtist === "" || isVariousArtistsName(trackArtist)) return [];
  return [trackArtist, ...(tr.featuredArtists || []), ...extractFeaturedFromTitle(tr.title), String(album.artistName || "").trim()].filter(
    (a) => a && !isVariousArtistsName(a)
  );
}

/**
 * The lead a file may carry for a track: the artists classifyLead compares the segments in front
 * of a title with (the track's own, its catalogue guests and the album's; none when unknown), the
 * album's titles and the release's own segments. One rule for both matchers.
 */
function expectedLeadOf(
  album: CanonicalAlbum,
  tr: CanonicalAlbum["tracks"][number],
  albumTitles: string[],
  releaseSegments: string[]
): ExpectedLead {
  const trackArtist = String(tr.artistName || "").trim();
  const known = trackArtist !== "" && !isVariousArtistsName(trackArtist);
  const artists = known
    ? [trackArtist, ...(tr.featuredArtists || []), String(album.artistName || "").trim()].filter((a) => a && !isVariousArtistsName(a))
    : [];
  return { artists, albums: albumTitles, releaseSegments, variousArtists: isVariousArtistsName(album.artistName) };
}

/**
 * A path with the slash of an artist's own name ("AC/DC") written as "_" where a file name stands that begins with
 * the rest of that name: "01 - AC/DC feat. Guest - Song.flac" reached the code as folder "01 - AC" and file
 * "DC feat. Guest - Song.flac". Only the last separator, and only where the artist's first part ends the folder
 * after a track number alone (or the path starts with it): "Rock/AC/DC Talk - Song.flac" has a real folder "AC".
 */
function neutralizeSlashArtists(path: string, artists: string[]): string {
  const norm = path.replace(/\\/g, "/");
  const cut = norm.lastIndexOf("/");
  if (cut <= 0) return path;
  const dirs = norm.slice(0, cut);
  const file = norm.slice(cut + 1);
  const alnum = /[\p{L}\p{N}]/u;
  for (const a of artists) {
    const parts = a.split("/");
    for (let j = 0; j < parts.length - 1; j++) {
      const left = parts.slice(0, j + 1).join("/");
      const right = parts.slice(j + 1).join("/");
      if (!left || !right || !file.toLowerCase().startsWith(right.toLowerCase()) || alnum.test(file.charAt(right.length))) continue;
      const at = dirs.length - left.length;
      if (at < 0 || dirs.slice(at).toLowerCase() !== left.toLowerCase()) continue;
      // Only a track number may stand in front of the artist's part in its folder ("01 - AC"); other words
      // ("Best of AC", "Rock & AC", "[AC") make it a folder of its own.
      if (at > 0 && !/^[\(\[]?\d{1,3}[\)\]]?\s*[-._]*\s*$/.test(dirs.slice(dirs.lastIndexOf("/", at - 1) + 1, at))) continue;
      const head = dirs.slice(0, at);
      const folders = head.lastIndexOf("/");
      return `${head.slice(0, folders + 1)}${head.slice(folders + 1)}${left.replace(/\//g, "_")}_${file}`;
    }
  }
  return path;
}

// A dashed note after the title that only says which standard cut of the song the file is.
const DASHED_STANDARD_LABEL_RE = /\s+[-\u2013\u2014]\s+(?:single version|album version|lp version|stereo mix|mono)\s*(?=\.[^.\/]*$|$)/i;
/** A path without a dashed standard label after the title ("01 - Song - Single Version.flac" -> "01 - Song.flac"). */
function withoutDashedLabel(path: string): string {
  const base = path.replace(/\\/g, "/").split("/").pop() || "";
  const stripped = base.replace(DASHED_STANDARD_LABEL_RE, "");
  if (stripped === base) return path;
  // Only a name with no artist in front of its title ("01 - Song - Single Version"): after an artist the
  // label stays a note on the title, as before.
  const left = parseTrackFilename(stripped).rest;
  if (!/[\p{L}\p{N}]/u.test(left) || /\s[-\u2013\u2014]\s/.test(left)) return path;
  return path.slice(0, path.length - base.length) + stripped;
}

// Vocabulary of segments that say how a file is numbered or where it comes from, not who made it.
const TAG_WORDS = new Set(
  (
    "web flac mp3 aac alac wav ogg opus cd cds vinyl lp ep sacd dsd dvd digital bonus deluxe studio single album stereo mono " +
    "explicit clean official audio video lyrics lyric hq hi res hires lossless rip remaster remastered remastering " +
    "itunes qobuz tidal bandcamp deezer spotify amazon apple youtube v0 v2 cbr vbr kbps khz hz bit " +
    "disc disk track tr trk side vol volume part pt no cd " +
    "pbthal hdtracks"
  ).split(" ")
);
const NUMBERING_WORD_RE = /^(?:\d+(?:\.\d+)?(?:bit|khz|hz|kbps|k|mhz)?|d\d{1,2}(?:t\d{1,3})?|[a-h]{1,2}\d{1,2}|(?:19|20)\d\d|\d{1,3}")$/;
const UNIT_WORDS = new Set("disc disk cd track tr trk side vol volume part pt no d".split(" "));
/**
 * A segment in front of a title that is numbering or a source/format tag, not an artist or album:
 * every word is a number, a number with a unit (24bit, 96khz, 320kbps), a disc/track/vinyl code, a
 * unit word with a number or single letter after it ("Side B", "Vol. 1"), or a tag word.
 */
function isNonLeadSegment(seg: string): boolean {
  const t = String(seg || "").trim().toLowerCase();
  if (!t) return true;
  const words = t.split(/[\s,_\-\/]+/).map((w) => w.replace(/^\.+|\.+$/g, "")).filter(Boolean);
  if (words.length === 0) return true;
  return words.every((w, i) => {
    if (NUMBERING_WORD_RE.test(w) || TAG_WORDS.has(w)) return true;
    // "12 inch", "45 RPM": a size or speed, never the bare word (RPM and Inch are bands).
    if ((w === "inch" || w === "rpm") && i > 0 && /^\d+$/.test(words[i - 1])) return true;
    // A single letter naming a side, disc or part ("Side B", "Part A"), or a vinyl side letter alone ("B - Title").
    return /^[a-z]$/.test(w) && ((words.length === 1 && /^[a-d]$/.test(w)) || (i > 0 && UNIT_WORDS.has(words[i - 1])));
  });
}

/** A name folded for comparison: letters and digits only, "!" as i and "$" as s ("P!nk" = "Pink"). */
function foldName(text: string): string {
  return String(text || "").toLowerCase().replace(/!/g, "i").replace(/\$/g, "s").replace(/[^\p{L}\p{N}]+/gu, "");
}

/**
 * Whether a lead segment names one of the expected artists once spelling is folded: the whole segment,
 * or a part of it split at a guest marker ("AC/DC feat. Guest", "The 1975 & Guest", "!!! (with Guest)").
 */
function foldedNamesExpected(seg: string, expected: ExpectedLead): boolean {
  const artists = expected.artists.map(foldName).filter(Boolean);
  if (artists.length === 0) return false;
  const parts = [seg, ...seg.split(/\s*\(?\s*\b(?:feat|ft|featuring|with)\b\.?\s+|\s+(?:&|and)\s+|\s*,\s*/i)];
  return parts.some((x) => {
    const f = foldName(x);
    return f !== "" && artists.includes(f);
  });
}

/** classifyLead's "foreign", segment by segment, with the fallback's spelling and guest tolerance. */
function leadIsForeign(lead: string[], expected: ExpectedLead): boolean {
  return lead.some((seg) => classifyLead([seg], expected) === "foreign" && !foldedNamesExpected(seg, expected));
}

/** The words of a title key (what liveNoteAfterTitle compares); a file's title is normalised again first. */
function keyWordsOf(key: string): string[] {
  return key.split(" ").filter(Boolean);
}

/** Whether a file's title is the wanted title followed by a live note: "Song Live at Wembley 1986". */
function liveNoteAfterTitle(f: string[], t: string[]): boolean {
  if (t.length === 0 || f.length < t.length + 2) return false;
  // "Song Concert Version" is a catalogue label, not a live note.
  if (f.length === t.length + 2 && f[t.length + 1] === "version") return false;
  return t.every((w, i) => f[i] === w) && LIVE_TYPE_VERSION_WORDS.has(f[t.length]);
}

/**
 * Whether a file's name is another artist's or another version of the song, for one track. The
 * name is read as each "lead - title" split; the split whose title is nearest the track's counts
 * (all the nearest must be refused, as the title matcher accepts a file on any reading). A reading
 * is refused for a foreign lead (forgiven only for a long exact title, as in the title matcher) or
 * for version notes the track does not carry ("Ordinary - Cover").
 */
function readingIsAnother(
  runs: Array<{ lead: string[]; notes: string[]; norm: string; words: Set<string>; cleanNorm: string; cleanWords: Set<string>; full: string; fullWords: number }>,
  titleNorm: string,
  titleWords: Set<string>,
  cleanTitleNorm: string,
  cleanTitleWords: Set<string>,
  fullKey: string,
  expected: ExpectedLead,
  have: Set<string>
): boolean {
  let best = -1;
  let nearest: typeof runs = [];
  for (const r of runs) {
    const sim = Math.max(
      similarityOfNormalized(titleNorm, titleWords, r.norm, r.words),
      similarityOfNormalized(cleanTitleNorm, cleanTitleWords, r.cleanNorm, r.cleanWords)
    );
    if (sim > best + 1e-9) {
      best = sim;
      nearest = [r];
    } else if (Math.abs(sim - best) <= 1e-9) nearest.push(r);
  }
  return nearest.every(
    (r) =>
      (leadIsForeign(r.lead, expected) && !(r.full === fullKey && r.fullWords >= LONG_TITLE_WORDS)) ||
      r.notes.some((w) => !have.has(versionWordFamily(w)))
  );
}

/** Notes of a catalogue title that name where the song comes from, not which recording it is. */
const CATALOGUE_LABEL_RE = /^(?:concert|album|single|studio|original|standard|lp) version$/;
const SIZE_RATIO_LOSSLESS = { min: 0.25, max: 4.5 };
/** A title of this many words or more is taken as specific enough to tolerate an unknown lead. */
const LONG_TITLE_WORDS = 6;
const SIZE_RATIO_HIRES = { min: 0.25, max: 6 };
// Lossy down to 0.2x: a 64 kbps file against a 320 kbps yardstick is still that recording.
const SIZE_RATIO_LOSSY = { min: 0.2, max: 2.5 };
const SHORT_TRACK_SEC = 45;
const SHORT_TRACK_EXTRA_BYTES = 1_500_000;

/** Whether a file's size is possible for a track of this length (unknown size or length pass). */
export function isPlausibleTrackSize(
  sizeBytes: number,
  durationSec: number,
  typicalKbps: number,
  kind: { lossless?: boolean; hiRes?: boolean; approximate?: boolean } = {}
): boolean {
  if (!(durationSec > 15) || !(sizeBytes > 0)) return true;
  const lossless = kind.lossless ?? typicalKbps >= 800;
  const r = lossless ? (kind.hiRes ? SIZE_RATIO_HIRES : SIZE_RATIO_LOSSLESS) : SIZE_RATIO_LOSSY;
  const typical = (durationSec * typicalKbps * 1000) / 8;
  // A size the probe-less listing estimated (segment total less yEnc overhead) is within a few percent: the bounds give 5%.
  const slack = kind.approximate ? 0.05 : 0;
  const upper = r.max * typical * (1 + slack) + (durationSec < SHORT_TRACK_SEC ? SHORT_TRACK_EXTRA_BYTES : 0);
  return sizeBytes >= r.min * typical * (1 - slack) && sizeBytes <= upper;
}

/**
 * A release name as the title a lone file may stand for: format, edition and year tags dropped,
 * a note that names a version ("(Radio Edit)", "(Demo)") kept so it counts like one on a file.
 * Edition notes and a bare "(Live)" are ignored the way isWrongVersionRelease ignores them.
 */
function releaseNameAsTitle(releaseTitle: string): string {
  return String(releaseTitle || "")
    .replace(/[\(\[\{][^()\[\]{}]*[\)\]\}]/g, (g) => {
      const inner = g.slice(1, -1);
      if (isEditionOrBareLiveNote(g) || isBenignTitleNote(inner) || !hasVersionWord(inner)) return " ";
      return g;
    })
    .replace(/\b(?:19|20)\d\d\b/g, " ")
    .replace(/\s{2,}/g, " ")
    .trim();
}

/** The release name with every bracket and year dropped. */
function releaseBareName(releaseTitle: string): string {
  return String(releaseTitle || "")
    .replace(/[\(\[\{][^()\[\]{}]*[\)\]\}]/g, " ")
    .replace(/\b(?:19|20)\d\d\b/g, " ")
    .replace(/\s{2,}/g, " ")
    .trim();
}

/**
 * What of a release name may stand in front of a title in a file name as the release itself: the
 * name with the artist part ("Artist - ") left off, as the album's part of "Artist - Album", or
 * the whole of a name that has no such part.
 */
function releaseAlbumParts(releaseTitle: string): string[] {
  const bare = releaseBareName(releaseTitle);
  const segs = bare.split(/\s+[-–—]\s+/).filter(Boolean);
  return segs.length > 1 ? segs.slice(1) : segs;
}

/**
 * Which of the album's tracks a release verifiably holds, whatever else it holds. A file serves a
 * track when ALL of these hold:
 *  1. Its title is the track's: the same text after normalisation (confidence 0.95), or the same
 *     once harmless trailing notes are dropped on both sides - "(feat. X)", "(with X)",
 *     "(From ...)", "(Album Version)", "(Remastered 2011)", "- Remastered" (0.85). A note that
 *     names another version ("Live", "Remix", "Demo", "Early Version", "Radio Edit", "Mono",
 *     "Instrumental"...) on one side only is no match: the notes must be equal. File names are read
 *     as "[disc-]number title"; text before the title must name the artist or the album, a year
 *     or a number ("Artist - Title", "01-artist-title", "Artist - Album - 03 - Title"): another
 *     artist's name there is no match. A version note that every track of the album carries
 *     ("Live" on a live album), or the release name and the album title both carry, is
 *     album-level: ignored. A lone file in a release named for the song takes the release name
 *     as its title only when its own name has none ("01.flac", "track01.flac").
 *  2. When the file has a track number and the release has as many audio files as the album has
 *     tracks (the same edition), the number (and disc) agrees with the track's.
 *  3. Its size is possible for the track's length at the file's format (see isPlausibleTrackSize);
 *     an unknown size or length passes. The host then checks the real length on open.
 *  4. A generic title ("Intro", "Interlude", "Track 5") found in a PARTIAL release also needs the
 *     track number to agree or the file name to name the artist or album.
 * A file serves one track and a track takes one file: the best title match first, then the lowest
 * disc, then the earliest file. There is no album-wide average. A release that serves every track
 * is a whole-album match; any other count is a partial release.
 */
export function matchTracksInRelease(
  album: CanonicalAlbum,
  releaseTitle: string,
  files: ReleaseFile[],
  pref: QualityPreference
): AlbumFileMatchResult {
  const expanded = expandReleaseFiles(files);
  const audioFiles = expanded
    .map((f) => ({ file: f, fmt: audioFormatOfPath(f.path) }))
    .filter((x): x is { file: ExpandedReleaseFile; fmt: NonNullable<ReturnType<typeof audioFormatOfPath>> } => {
      if (!x.fmt) return false;
      const base = x.file.path.replace(/\\/g, "/").split("/").pop() || "";
      if (base.startsWith("._")) return false;
      if (x.file.size > 0 && x.file.size < 40_000) return false;
      return true;
    });
  const quality = classifyReleaseQuality(releaseTitle, audioFiles.map((a) => a.file), pref);
  const fail = (reason: string): AlbumFileMatchResult => ({
    matched: false,
    reason,
    averageConfidence: 0,
    audioFileCount: audioFiles.length,
    tracks: {},
    quality,
  });
  if (quality.points < 0) return fail("lossy files rejected by lossless_only setting");
  const canonicalCount = album.tracks.length;
  if (canonicalCount === 0) return fail("canonical album has no tracks");
  if (audioFiles.length === 0) return fail("release contains no audio files");
  if (audioFiles.length > MAX_AUDIO_FILES_PER_RELEASE) return fail(`too many audio files (${audioFiles.length})`);

  // Version notes that hold for the whole album are no mark of one track: the notes at least 80 %
  // of the tracks carry (4 tracks or more), and the ones the release name and the album title
  // both carry ("Live at Wembley"). For one song looked for on a release (the recording path), a
  // note of the song's title that the release name carries counts as satisfied when the file
  // omits it.
  const albumLevel = new Set<string>();
  if (canonicalCount >= 4) {
    const counts = new Map<string, number>();
    for (const tr of album.tracks) {
      const sig = titleSignature(tr.title);
      if (sig) for (const q of new Set(sig.quals)) counts.set(q, (counts.get(q) || 0) + 1);
    }
    for (const [q, n] of counts) if (n >= canonicalCount * 0.8) albumLevel.add(q);
  }
  const relPhrases = ` ${normalizeTitleKey(releaseTitle)} `;
  const albumPhrases = ` ${normalizeTitleKey(album.title)} `;
  // For one song looked for on a release, a label of the catalogue ("Concert Version", "Album
  // Version", "Single Version") is no mark the file must carry: the catalogue names the song's
  // source, files and releases rarely repeat it. Real differences (live, remix, acoustic, demo,
  // instrumental...) stay.
  // The same holds on the album path for a release that is this album (its name carries the
  // album's core title, any edition): "Caravan.flac" serves "Caravan (Concert Version)".
  const coreAlbumKey = normalizeTitleKey(coreReleaseTitle(album.title));
  const releaseIsThisAlbum =
    !album.recordingTarget && coreAlbumKey.length >= 4 && !isGenericAlbumTitle(coreAlbumKey) && !GENERIC_START_RE.test(coreAlbumKey) &&
    releaseAlbumParts(releaseTitle).some((part) => isAlbumPartOf(normalizeTitleKey(part), coreAlbumKey));
  // The wanted title's label is optional only on a file with none or the same one.
  const labelOf = (title: string): string => {
    const m = String(title || "").match(/[\(\[]\s*((?:concert|album|single|studio|original|standard|lp)\s+version)\s*[\)\]]|\s[-\u2013\u2014]\s*((?:concert|album|single|studio|original|standard|lp)\s+version)\s*$/i);
    return m ? normalizeTitleKey(m[1] || m[2]) : "";
  };
  const forgiving = Boolean(album.recordingTarget) || releaseIsThisAlbum;
  const catalogueLabel = (q: string): boolean => (Boolean(album.recordingTarget) || releaseIsThisAlbum) && CATALOGUE_LABEL_RE.test(q);
  const ignoreQual = (q: string): boolean =>
    albumLevel.has(q) || catalogueLabel(q) || (relPhrases.includes(` ${q} `) && (Boolean(album.recordingTarget) || albumPhrases.includes(` ${q} `)));

  // Titles of the album's tracks, indexed by exact text and by signature: a lookup per file title.
  const byFull = new Map<string, number[]>();
  const bySig = new Map<string, number[]>();
  const genericTrack = new Set<number>();
  const push = (m: Map<string, number[]>, k: string, i: number) => {
    const l = m.get(k);
    if (l) {
      if (!l.includes(i)) l.push(i);
    } else m.set(k, [i]);
  };
  // A track is indexed twice: as its title stands, and with the album-level notes left out. A
  // file is looked up as ITS name stands, so an album-level note is only ever forgiven on the
  // track's side: "Caravan.flac" serves "Caravan (Concert Version)" on a concert album, while
  // "Violet (Live).flac" does not serve the studio "Violet" just because the album is called
  // "Live Through This".
  album.tracks.forEach((tr, ti) => {
    const sig = titleSignature(tr.title, ignoreQual);
    if (!sig) return;
    push(byFull, sig.full, ti);
    push(bySig, sig.sig, ti);
    const asIs = titleSignature(tr.title);
    if (asIs && asIs.sig !== sig.sig) push(bySig, asIs.sig, ti);
    // A "Concert Version" is a live recording: a file that says "(Live)" is it too.
    if (album.recordingTarget && asIs?.quals.some((q) => /^concert version$/.test(q))) push(bySig, `${sig.base}|live`, ti);
    if (isGenericTrackTitle(sig.base)) genericTrack.add(ti);
  });

  // Who the file names must be who the track is by: the segments in front of a title.
  const releaseSegments = releaseAlbumParts(releaseTitle);
  const albumTitles = [album.title, coreReleaseTitle(album.title)];
  const leadExpect = new Map<number, ExpectedLead>();
  const expectedFor = (ti: number): ExpectedLead => {
    let e = leadExpect.get(ti);
    if (!e) {
      e = expectedLeadOf(album, album.tracks[ti], albumTitles, releaseSegments);
      leadExpect.set(ti, e);
    }
    return e;
  };
  const knownCache = new Map<number, ReturnType<typeof prepareLeadArtists>>();
  const knownArtists = (ti: number) => {
    let k = knownCache.get(ti);
    if (!k) {
      k = prepareLeadArtists(creditedArtistsOf(album, album.tracks[ti]));
      knownCache.set(ti, k);
    }
    return k;
  };
  const releaseTitleRuns = (): ReturnType<typeof fileTitleCandidates> => fileTitleCandidates(releaseNameAsTitle(releaseTitle));
  const hiRes = HI_RES_TITLE_RE.test(releaseTitle) || quality.tier === "flac24";

  const sameEdition = audioFiles.length === canonicalCount;
  const releaseNamesAlbum = (() => {
    const core = normalizeTitleKey(coreReleaseTitle(album.title));
    return core.length >= 3 && releaseAlbumParts(releaseTitle).some((part) => isAlbumPartOf(normalizeTitleKey(part), core));
  })();
  const numberDecides = canonicalCount > 3 && !album.recordingTarget && releaseNamesAlbum;
  type Hit = { ti: number; fi: number; exact: boolean; numberAgrees: boolean; named: boolean; disc: number; lr: number };
  const hits: Hit[] = [];
  const single = audioFiles.length === 1;
  for (let fi = 0; fi < audioFiles.length; fi++) {
    const af = audioFiles[fi];
    const parsed = parseTrackFilename(af.file.path, album.discCount);
    if (af.file.isArchiveMember && parsed.disc === null && af.file.archivePath) {
      const archDisc = af.file.archivePath.match(/(?:^|[\s._\-\/])(?:cd|disc|disk|d)\s*[._\-]?\s*0?([1-9])(?=$|[\s._\-\/])/i);
      if (archDisc) parsed.disc = Number(archDisc[1]);
    }
    const cands = fileTitleCandidates(parsed.rest, parsed.baseName);
    // One file alone in a release named for the song ("Artist - Title (2013) [FLAC]"): the
    // release's name says what the file is only when the file's own name says nothing - no
    // title ("01.flac", "track01.flac") or the release's name itself. A name with a title of its
    // own decides, version notes and all.
    if (single && (album.recordingTarget || canonicalCount <= 3)) {
      const ownBare = normalizeTitleKey(releaseBareName(parsed.baseName));
      const ownNameIsRelease = ownBare !== "" && ownBare === normalizeTitleKey(releaseBareName(releaseTitle));
      if (isTitlelessFileName(parsed.baseName) || ownNameIsRelease) {
        for (const c of releaseTitleRuns()) cands.push(c);
      }
    }
    const found = new Map<number, { exact: boolean; named: boolean; lr: number }>();
    for (const c of cands) {
      const sig = titleSignature(c.run);
      if (!sig) continue;
      const fileLabel = labelOf(c.run);
      const collabNames = leadCollaboration(c.lead);
      const leadCollab = collabNames ? prepareCollaboration(collabNames) : null;
      const take = (ti: number, exact: boolean) => {
        // The wanted title's catalogue label, forgiven: a file with another label is another version.
        const wanted = forgiving ? labelOf(album.tracks[ti].title) : "";
        if (wanted && fileLabel && fileLabel !== wanted) return;
        const lr = wanted && !fileLabel ? 1 : 0;
        const verdict = classifyLead(c.lead, expectedFor(ti));
        // A lead that joins the artist to someone the catalogue does not credit ("Chappell Roan x
        // Olivia Rodrigo - expectations") is another act's recording, whatever the title says.
        if (leadCollab && collaborationNamesOthers(leadCollab, knownArtists(ti))) return;
        // Text in front of the title that is neither the artist nor the album means another
        // artist's song, unless the title is long enough to be nobody else's: classical files
        // lead with the composer ("Beethoven - Symphony No. 5 in C minor, Op. 67 - I. Allegro").
        if (verdict === "foreign" && !(exact && sig.full.split(" ").length >= LONG_TITLE_WORDS)) return;
        const cur = found.get(ti);
        found.set(ti, { exact: exact || Boolean(cur?.exact), named: verdict === "named" || Boolean(cur?.named), lr: Math.min(lr, cur?.lr ?? 9) });
      };
      const exactTracks = byFull.get(sig.full);
      if (exactTracks) for (const ti of exactTracks) take(ti, true);
      const sigTracks = bySig.get(sig.sig);
      if (sigTracks) for (const ti of sigTracks) take(ti, false);
    }
    if (found.size === 0) continue;
    const fileDisc = parsed.disc ?? 1;
    for (const [ti, f] of found) {
      const tr = album.tracks[ti];
      let numberAgrees = false;
      if (parsed.track !== null && tr.trackNumber > 0) {
        const discOk = album.discCount <= 1 || parsed.disc === null || parsed.disc === tr.disc;
        const flat = album.discCount > 1 && parsed.disc === null && parsed.track === ti + 1;
        numberAgrees = (discOk && parsed.track === tr.trackNumber) || flat;
        // A number that disagrees refuses a file only where the release is this album's own edition
        // of 4 tracks or more: on a single, a short release, or a release named for another album (the
        // parent album, a compilation, a soundtrack) it is that release's own numbering.
        if (sameEdition && numberDecides && !numberAgrees) continue;
      }
      if (!isPlausibleTrackSize(af.file.size, tr.durationSec, af.fmt.typicalKbps, { lossless: af.fmt.lossless, hiRes, approximate: af.file.sizeApproximate === true })) continue;
      hits.push({ ti, fi, exact: f.exact, numberAgrees, named: f.named, disc: fileDisc, lr: f.lr });
    }
  }

  hits.sort(
    (a, b) =>
      Number(b.exact) - Number(a.exact) ||
      a.lr - b.lr ||
      a.disc - b.disc ||
      a.fi - b.fi ||
      Number(b.numberAgrees) - Number(a.numberAgrees) ||
      a.ti - b.ti
  );
  const sizeBasis = album.recordingTarget ? Math.max(album.recordingTarget.releaseTrackCount, canonicalCount) : canonicalCount;
  const wholeSizeLimit = sizeBasis + Math.min(4, Math.max(2, Math.floor(sizeBasis * 0.25)));
  const assign = (list: Hit[]) => {
    const usedTracks = new Set<number>();
    const usedFiles = new Set<number>();
    const chosen: Hit[] = [];
    for (const h of list) {
      if (usedTracks.has(h.ti) || usedFiles.has(h.fi)) continue;
      usedTracks.add(h.ti);
      usedFiles.add(h.fi);
      chosen.push(h);
    }
    return { usedTracks, chosen };
  };
  let assigned = assign(hits);
  // Found among many more files than the album has (a box set, a collection), a file inside a
  // folder or archive named for another version ("CD4 - Remixes", "Demos & B-Sides", "Live") is
  // that version's: such a member may be another mix of the song, and the host cannot always
  // measure an archive member, so the version words of its folders must be the track's own too.
  if (audioFiles.length > wholeSizeLimit) {
    const allowed = new Set([
      ...versionWordsOf(album.title),
      ...versionWordsOf(releaseTitle),
    ]);
    const folderWords = (fi: number): string[] => {
      const f = audioFiles[fi].file;
      const dirs = f.path.replace(/\\/g, "/").split("/").slice(0, -1);
      return versionWordsOf([...dirs, f.archivePath || ""].join(" / "));
    };
    assigned = assign(hits.filter((h) => {
      const own = new Set(versionWordsOf(album.tracks[h.ti].title));
      return folderWords(h.fi).every((w) => own.has(w) || allowed.has(w));
    }));
  }
  // A generic title ("Intro") is in a partial release only on a file whose number agrees or whose
  // name says whose it is: a whole-album match leaves it as it is.
  const partialNow = assigned.usedTracks.size < canonicalCount || audioFiles.length > wholeSizeLimit;
  if (partialNow && assigned.chosen.some((h) => genericTrack.has(h.ti))) {
    assigned = assign(hits.filter((h) => !genericTrack.has(h.ti) || h.numberAgrees || h.named));
  }
  const usedTracks = assigned.usedTracks;
  const mapping: Record<string, TrackFileMapping> = {};
  let confidenceSum = 0;
  let usedArchiveMember = false;
  for (const h of assigned.chosen) {
    const tr = album.tracks[h.ti];
    const af = audioFiles[h.fi];
    const confidence = Math.min(1, (h.exact ? 0.95 : 0.85) + (h.numberAgrees ? 0.05 : 0));
    confidenceSum += confidence;
    if (af.file.isArchiveMember) {
      usedArchiveMember = true;
      mapping[tr.id] = { fileHint: af.file.path, isArchiveMember: true, size: af.file.size, mime: af.fmt.mime, confidence };
    } else {
      mapping[tr.id] = {
        fileIndex: af.file.index,
        file: af.file.path,
        fileHint: af.file.path,
        isArchiveMember: false,
        size: af.file.size,
        ...(af.file.sizeApproximate ? { sizeApproximate: true } : {}),
        mime: af.fmt.mime,
        confidence,
      };
    }
  }
  if (usedTracks.size === 0) {
    return fail(`no track of the album found by title in ${audioFiles.length} audio files`);
  }
  // Every track found in a release of about the album's size is the album; found among many more
  // files (a discography, several editions) it is a release that merely holds the tracks.
  return {
    matched: true,
    partial: usedTracks.size < canonicalCount || audioFiles.length > wholeSizeLimit,
    isArchive: usedArchiveMember,
    averageConfidence: Math.round((confidenceSum / usedTracks.size) * 100) / 100,
    audioFileCount: audioFiles.length,
    tracks: mapping,
    quality,
  };
}

/**
 * Build a structured TrackHint ({disc, number, title}) for archive-packed Usenet fallback
 * releases when release_files does not include expanded inner members (Issue #753).
 * Ether's archive engine uses release.track for fuzzy scene-track matching (nzb.MatchTrackIndex),
 * whereas release.fileHint requires an exact inner member path or basename.
 */
export function buildArchiveTrackHint(tr: CanonicalTrack): TrackHint {
  const cleaned = stripFeaturing(stripEditionSuffix(stripFeaturing(tr.title)))
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .trim();
  return {
    disc: tr.disc > 0 ? tr.disc : 1,
    number: tr.trackNumber,
    title: cleaned || tr.title.trim(),
  };
}

function buildTrackHintFromItem(item: KindItem): TrackHint | undefined {
  const fields = (item.fields || {}) as Record<string, unknown>;
  const hints = (item.hints || {}) as Record<string, unknown>;
  const disc = Number(fields.discNumber || hints.disc || 1) || 1;
  const number = Number(item.index || fields.trackNumber || hints.trackNumber || 0) || undefined;
  const rawTitle = String(item.title || "").trim();
  const cleaned = stripFeaturing(stripEditionSuffix(stripFeaturing(rawTitle)))
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .trim();
  const title = cleaned || rawTitle;
  if (!number && !title) return undefined;
  return { disc, number, title };
}

function normalizeConcertText(input: string): string {
  // Collapse dotted acronyms like "P.U.L.S.E." or "P. U. L. S. E." -> "PULSE" and "AC/DC" -> "ACDC"
  const collapsed = String(input || "")
    .replace(/\b(?:[A-Za-z]\.\s*){2,}[A-Za-z]\.?/g, (m) => m.replace(/[.\s]+/g, ""))
    .replace(/\bAC\s*\/\s*DC\b/gi, "ACDC")
    .replace(/\bS\s*&\s*M\b/gi, "SM");
  return normalizeText(collapsed);
}

export interface VideoQualityClassification {
  tier: VerifiedConcertRelease["qualityTier"];
  codec: string;
  mime: string;
  label: string;
  points: number;
}

/**
 * Classify video concert release quality from release title and verified video file extension.
 */
export function classifyVideoQuality(
  title: string,
  file?: ReleaseFile,
  pref: VideoQualityPreference = "uhd_preferred"
): VideoQualityClassification {
  const t = String(title || "");
  const fmt = file ? videoFormatOfPath(file.path) : null;
  const mime = fmt?.mime || (/\bmp4\b/i.test(t) ? "video/mp4" : "video/x-matroska");
  const codec =
    /\b(?:x265|h\.?265|hevc)\b/i.test(t)
      ? "HEVC"
      : /\bav1\b/i.test(t)
      ? "AV1"
      : /\b(?:x264|h\.?264|avc)\b/i.test(t)
      ? "H.264"
      : fmt?.container || "Video";

  const isUhd = /\b(?:2160p|4k|uhd)\b/i.test(t);
  const is1080 = /\b(?:1080p|1080i)\b/i.test(t);
  const is720 = /\b720p\b/i.test(t);
  const isRemux = /\b(?:bd)?remux\b/i.test(t);
  const isBluRay = /\b(?:blu-?ray|bdrip|brrip|bdmv)\b/i.test(t);
  const isWeb = /\b(?:web-?dl|webrip)\b/i.test(t);
  const isHdr = /\b(?:hdr10\+?|hdr|dolby\s*vision|\bdv\b)\b/i.test(t);
  const hasPremiumAudio = /\b(?:atmos|truehd|dts-?hd|ma\.?5\.1|lpcm|pcm|flac|5\.1)\b/i.test(t);

  let tier: VerifiedConcertRelease["qualityTier"];
  let resLabel: string;
  let points: number;

  if (isUhd) {
    tier = "uhd";
    resLabel = isHdr ? "4K HDR" : "4K";
    points = pref === "uhd_preferred" ? 108 : pref === "1080p_preferred" ? 96 : 94;
  } else if (is1080) {
    tier = "1080p";
    resLabel = "1080p";
    points = pref === "1080p_preferred" ? 104 : pref === "balanced" ? 102 : 96;
  } else if (is720) {
    tier = "720p";
    resLabel = "720p";
    points = pref === "balanced" ? 80 : 74;
  } else {
    tier = "sd";
    resLabel = /\bdvd\b/i.test(t) ? "DVD" : "SD";
    points = 52;
  }

  let srcLabel = "";
  if (isRemux) {
    srcLabel = "Remux";
    points += pref === "balanced" ? 2 : 7;
  } else if (isBluRay) {
    srcLabel = "BluRay";
    points += 5;
  } else if (isWeb) {
    srcLabel = "WEB-DL";
    points += pref === "balanced" ? 5 : 3;
  } else if (/\bhdtv\b/i.test(t)) {
    srcLabel = "HDTV";
  }

  if (isHdr && isUhd) points += 4;
  if (hasPremiumAudio) points += 4;

  const audioTag = /\batmos\b/i.test(t)
    ? "Atmos"
    : /\btruehd\b/i.test(t)
    ? "TrueHD"
    : /\bdts-?hd\b/i.test(t)
    ? "DTS-HD"
    : /\blpcm\b/i.test(t)
    ? "LPCM"
    : "";

  const labelParts = [resLabel, srcLabel, audioTag].filter(Boolean);
  return {
    tier,
    codec,
    mime,
    label: labelParts.join(" · ") || resLabel,
    points,
  };
}

const CONCERT_STOP_WORDS = new Set([
  "the",
  "and",
  "at",
  "in",
  "on",
  "of",
  "to",
  "a",
  "an",
  "by",
  "for",
  "film",
  "movie",
  "concert",
  "world",
  "extended",
  "cut",
  "edition",
]);

/**
 * Score how well a video indexer candidate matches a canonical concert film BEFORE probing file lists.
 */
export function preScoreConcertCandidate(
  candidate: SourceCandidate,
  concert: {
    artistName: string;
    title: string;
    year: number;
    filmedYear?: number;
    durationSec?: number;
    standaloneTitle?: boolean;
  },
  pref: VideoQualityPreference = "uhd_preferred",
  options?: { allowUnconfirmedTorrent?: boolean }
): { accepted: boolean; score: number; reasons: string[] } {
  const relTitle = String(candidate.title || "").trim();
  if (!relTitle) return { accepted: false, score: 0, reasons: ["empty candidate title"] };

  const rej = isRejectedConcertVideoRelease(relTitle);
  if (rej.rejected) {
    return { accepted: false, score: 0, reasons: [rej.reason || "rejected release"] };
  }

  const qual = classifyVideoQuality(relTitle, undefined, pref);
  const normRel = normalizeConcertText(relTitle);
  const relWords = new Set(normRel.split(/\s+/));

  const normArtist = normalizeConcertText(concert.artistName);
  const artistTokens = normArtist.split(/\s+/).filter((t) => t.length >= 2 && t !== "the" && t !== "and");
  let artistHits = 0;
  for (const tok of artistTokens) {
    if (relWords.has(tok) || normRel.includes(tok)) artistHits++;
  }
  const artistRatio = artistTokens.length > 0 ? artistHits / artistTokens.length : 1;

  // Build title variants: full title, primary clause before ":"/"-", prefix before "Live at/in/from",
  // and venue-suffix stripped form (e.g. "Live at Wembley Stadium" -> "live at wembley",
  // "P.U.L.S.E. Live at Earls Court" -> "pulse", "MTV Unplugged in New York" -> "mtv unplugged").
  const strippedTitle = stripEditionSuffix(concert.title);
  const titleCandidateSet = new Set<string>();
  const addVariant = (s: string) => {
    const n = normalizeConcertText(s);
    if (n.length >= 3) titleCandidateSet.add(n);
  };
  addVariant(strippedTitle);
  addVariant(strippedTitle.split(/[:\-–—]/)[0]);
  const beforeLive = strippedTitle.replace(/\s+\blive\s+(?:at|in|from)\b.*$/i, "").trim();
  if (beforeLive && beforeLive !== strippedTitle) addVariant(beforeLive);
  const beforeInCity = strippedTitle.replace(/\s+\bin\s+(?:new\s+york|london|paris|berlin|los\s+angeles|cinemas)\b.*$/i, "").trim();
  if (beforeInCity && beforeInCity !== strippedTitle) addVariant(beforeInCity);
  const noVenueType = strippedTitle.replace(/\s+\b(?:stadium|arena|theatre|theater|hall|ballroom|amphitheatre|park|festival|tour)\b$/i, "").trim();
  if (noVenueType && noVenueType !== strippedTitle) addVariant(noVenueType);
  const titleCandidates = Array.from(titleCandidateSet);

  let bestTitleRatio = 0;
  let exactPhraseHit = false;
  for (const candNorm of titleCandidates) {
    const rawToks = candNorm.split(/\s+/).filter((t) => t.length >= 2);
    const sigToks = rawToks.filter((t) => !CONCERT_STOP_WORDS.has(t));
    const toks = sigToks.length > 0 ? sigToks : rawToks;
    if (toks.length === 0) continue;
    let hits = 0;
    for (const tok of toks) {
      if (relWords.has(tok) || normRel.includes(tok)) hits++;
    }
    const r = hits / toks.length;
    if (r > bestTitleRatio) bestTitleRatio = r;
    if (candNorm.length >= 4 && normRel.includes(candNorm)) exactPhraseHit = true;
  }

  const reasons: string[] = [qual.label];

  // Distinctive standalone films (e.g. "Stop Making Sense 1984 2160p", "The Last Waltz 1978 1080p")
  // are frequently indexed without repeating the artist name in the release title.
  const standaloneMatched = Boolean(concert.standaloneTitle) && bestTitleRatio >= 0.85 && exactPhraseHit;
  if (!standaloneMatched) {
    if (artistRatio < 0.6) {
      return { accepted: false, score: 0.1, reasons: ["artist name mismatch"] };
    }
    if (bestTitleRatio < 0.55) {
      return { accepted: false, score: 0.2, reasons: ["concert title mismatch"] };
    }
  }

  let score = qual.points * 0.48 + (standaloneMatched ? 18 : artistRatio * 20) + bestTitleRatio * 26;
  if (exactPhraseHit) {
    score += 10;
    reasons.push("exact concert title");
  }

  // Year check against both release year and filmed year (±1 year tolerance).
  const targetYears = [concert.year, concert.filmedYear || 0].filter((y) => y > 1950);
  if (targetYears.length > 0) {
    const relYears = Array.from(relTitle.matchAll(/\b(19\d{2}|20\d{2})\b/g)).map((m) => Number(m[1]));
    if (relYears.length > 0) {
      let minDiff = 999;
      for (const ry of relYears) {
        for (const ty of targetYears) {
          minDiff = Math.min(minDiff, Math.abs(ry - ty));
        }
      }
      if (minDiff === 0) {
        score += 10;
        reasons.push("exact year");
      } else if (minDiff === 1) {
        score += 6;
      } else if (minDiff > 10 && !/\b(?:remaster|restored|imax|4k|uhd|anniversary|reissue)\b/i.test(relTitle)) {
        score -= 14;
      }
    }
  }

  // Size sanity check for full-length video concerts (120 MB .. 100 GB).
  if (candidate.size && candidate.size > 0) {
    const minBytes = 120 * 1024 * 1024;
    const maxBytes = 100 * 1024 * 1024 * 1024;
    if (candidate.size < minBytes || candidate.size > maxBytes) {
      return { accepted: false, score: 0.1, reasons: ["file size outside concert film range"] };
    }
  }

  const isUsenet = isUsenetCandidate(candidate);
  if (candidate.cached && !isUsenet) {
    score += 24;
    reasons.push("Debrid cached");
  } else if (isUsenet) {
    score += 6;
    reasons.push("Usenet");
  } else if (options?.allowUnconfirmedTorrent && (candidate.infoHash || candidate.magnet)) {
    const seeders = typeof candidate.seeders === "number" ? candidate.seeders : 0;
    if (seeders >= 20) {
      score += 10;
      reasons.push("Debrid fallback (well-seeded)");
    } else if (seeders >= 5) {
      score += 6;
      reasons.push("Debrid fallback (seeded)");
    } else if (seeders >= 1) {
      score += 3;
      reasons.push("Debrid fallback");
    } else {
      score -= 8;
      reasons.push("Debrid fallback (unconfirmed seeders)");
    }
  } else {
    score -= 40;
  }

  // Deprioritize raw disc ISO images when MKV/MP4 releases are available.
  if (/\b(?:iso|dvd-?r|bd-?r)\b/i.test(relTitle) && !/\b(?:mkv|mp4|x264|x265|hevc|remux)\b/i.test(relTitle)) {
    score -= 18;
  }

  return { accepted: true, score, reasons };
}

export interface ConcertFileMatchResult {
  matched: boolean;
  reason?: string;
  file?: ExpandedReleaseFile;
  quality: VideoQualityClassification;
}

/**
 * Pick the main playable video feature file from a candidate concert release's file list.
 * Expands archive inner members (f.members) when returned by release_files.
 * Rejects audio-only packs, ISO-only images, samples/extras, and multi-film anthologies.
 */
export function matchConcertReleaseFiles(
  releaseTitle: string,
  files: ReleaseFile[],
  pref: VideoQualityPreference = "uhd_preferred"
): ConcertFileMatchResult {
  const expanded = expandReleaseFiles(files);
  const baseQuality = classifyVideoQuality(releaseTitle, undefined, pref);
  const videoFiles = expanded
    .map((f) => ({ file: f, fmt: videoFormatOfPath(f.path) }))
    .filter((x): x is { file: ExpandedReleaseFile; fmt: NonNullable<ReturnType<typeof videoFormatOfPath>> } => {
      if (!x.fmt) return false;
      if (isConcertExtraOrSamplePath(x.file.path)) return false;
      if (x.file.size > 0 && x.file.size < 50 * 1024 * 1024) return false;
      return true;
    });

  if (videoFiles.length === 0) {
    return { matched: false, reason: "no playable video files in release", quality: baseQuality };
  }

  videoFiles.sort((a, b) => (b.file.size || 0) - (a.file.size || 0));
  const main = videoFiles[0];
  const totalBytes = videoFiles.reduce((acc, v) => acc + (v.file.size || 0), 0);
  const largeVideos = videoFiles.filter((v) => (v.file.size || 0) >= 250 * 1024 * 1024);

  // Reject multi-concert / TV season packs where no single main feature dominates.
  if (largeVideos.length >= 5 && totalBytes > 0 && (main.file.size || 0) / totalBytes < 0.45) {
    return { matched: false, reason: "multi-video pack with no single concert feature", quality: baseQuality };
  }

  const quality = classifyVideoQuality(releaseTitle, main.file, pref);
  return {
    matched: true,
    file: main.file,
    quality,
  };
}

export class AlbumResolver {
  private env: HostEnv;
  private cache: KVCache;
  private catalog: MusicCatalog;
  private settings: PluginSettings;

  /** The play (all /resolve calls for one track) this call belongs to; null for jobs and items without an album. */
  private play: PlayRecord | null = null;
  private playItemId = "";
  /** The clock at the start of this call: play bookkeeping uses it instead of reading the clock again. */
  private callAt = 0;
  /** A track play's /resolve call: the fast cadence applies (see SEARCH_INFLIGHT_WAIT_LEGACY_MS for the rest). */
  private fast = false;
  /** The queue-time album job (/ether/job/resolve-album): the host runs its searches as background (unattended) ones. */
  private backgroundJob = false;
  /** Full listings that detached asks returned at once (cached, or an old host): used by the normal listing. */
  private earlyListings = new Map<string, ListedCandidate>();
  /** When a candidate's detached listing was started (ref -> ms). */
  private detachedAt = new Map<string, number>();
  /** U6: album id -> time of its last second-listing start (one extra per album within DETACH_MEMORY_MS, across the album and song stages). */
  private secondListingAt = new Map<string, number>();
  /** The host answered a detached ask with the full listing: not asked again by this resolver. */
  private detachOff = false;
  /** A listing of this call came back with probeSkipped (the host really skipped the probe). */
  private skippedSeen = false;
  private detachBlockedUntil = 0;
  /** Indexer ids a search leaves out, per category string, worked out once per call. */
  private skipByCategory: Record<string, string[]> = {};
  /** Set by resolve(): the last call ended in the refused branch (read by resolveHttp). */
  private lastCallRefused = false;
  /** The host refused a search of this call (an unattended search): no answer of it is "nothing exists". */
  private searchRefused = false;
  /** What this call's kick-off song query wrote, put back when the call ends refused. */
  private kickUndo: { memoKey: string; trackKey: string; prior: TrackQueryState | null } | null = null;
  /** A search of this call went out with indexers left out: what it finds is no verdict a play may trust. */
  private filteredSearch = false;
  /** A search was refused because the play used its 24: what it would have found is unknown, never a miss. */
  private searchCapped = false;
  /** The play record has been written (a call that never needed it, such as a cache hit, writes nothing). */
  private playStored = false;
  private playDirty = false;
  /** Blocking host operations this call has started, how many of them were long, and the time they took (see MAX_BLOCKING_OPS_PER_CALL). */
  private blockingOps = 0;
  /** A plugin fallback copy is being listed: its listing counts as a short operation, not the call's long one. */
  private fallbackListing = false;
  /** How long this call's last plugin file listing took: fallbacks are only added while listings are cheap. */
  private lastPluginListMs = 0;
  private longOps = 0;
  /** A metadata or MusicBrainz fetch (3.5-4 s real) has started in this call: nothing blocking starts after it. */
  private heavyStarted = false;
  /** Until this time (ms clock) the album's first search is only late: 0 results, Usenet indexers still running, inside the firstSearchWaitMs wait. Set in a play's first call. */
  private albumSearchLateUntil = 0;
  /** This call's limits (see callBudgetFor), set where callAt is. */
  private budget = { hardMs: CALL_HARD_BUDGET_MS, total: MAX_BLOCKING_OPS_PER_CALL, long: MAX_LONG_OPS_PER_CALL, cutoffMs: LONG_OP_CUTOFF_MS };
  private probeWorstMs = 5000;
  /** True when this call's budget comes from a host deadline of 10 s or more (and resolverBudget is not legacy). */
  private deadlineMode = false;
  /** A real host deadline under MIN_DEADLINE_BUDGET_MS (see shortDeadlineBudgetFor). */
  private shortDeadline = false;
  private blockingMs = 0;
  /** U3.1: this call already made its one short re-ask of a pending listing. */
  private pendingReasked = false;
  /** This call's blocking time by kind (added to the play record in finishCall) and the kind of the operation in flight. */
  private callStats = { sN: 0, sMs: 0, pN: 0, pMs: 0, fMs: 0, cb: 0, ce: 0 };
  private openKind: "search" | "probe" | "fetch" = "probe";
  /** Label of the blocking step in flight (only one is open at a time); printed by the op start/end log lines. */
  private openLabel = "";
  /** The host deadline in ms that setCallBudget used for this call (diagnostic log only). */
  private callDeadlineMs = DEFAULT_CALL_DEADLINE_MS;
  /**
   * "" normally. While the song's own query is processed ahead of the album's verdict it is "~held:<item>":
   * that stage and its record are kept under their own keys (stageKeyOf / recordKeyOf) and only promoted
   * to the album's record when the play may answer from them (see missOnAlbum).
   */
  private holdKey = "";
  /** An upgrade ask is running: its stage writes are not a play's. */
  private askActive = false;
  private askItemId = "";
  /** A press touched the album's stage or play since the running ask began: the ask writes nothing more. */
  private askAborted = false;
  /** The running ask has nothing left to look for: its answer marks nothing provisional (the host's loop ends). */
  private askNoMarks = false;
  /** usenet_check calls the running ask may still make; null outside an ask. */
  private askChecksLeft: number | null = null;
  /** The first-press rescue is running: its candidates are listed plugin copies first (cheap). */
  private rescueActive = false;
  /** pluginCopyFirstCall: this call stopped waiting for a slow Usenet listing so a plugin copy can be listed. */
  private pcfYield = false;
  private pcfLogged = false;
  /** pluginCopyFirstCall: the memo key of the song query kicked off in this call. */
  private songKickKey = "";
  /** pluginCopyFirstCall (U8): the kicked song query's entity and text, and whether its one re-ask of this call was made. */
  private songKickAlbum = "";
  private songKickQuery = "";
  private songReasked = false;
  /** The key of the held song record of the missOnAlbum call in progress (holdSongCopy=fast reads it). */
  private heldRecordKey = "";
  /** The album has no verdict yet in this call: the song's results are held until songMayAnswer(). */
  private songHoldActive = false;
  /** The play record could not be stored (a full store): the first-call time is unknown, so nothing is held back for it. */
  private playUnpersisted = false;
  /** Set while the other-release stage runs ahead of the album's verdict: what it finds is kept, not offered yet. */
  private holdSources = false;
  /** "short": the first send of a song or other-release query waits briefly, and its variants are not all started at once. */
  private sendMode: "block" | "short" = "block";

  constructor(env: HostEnv, cache: KVCache, catalog: MusicCatalog, settings: PluginSettings) {
    this.env = env;
    this.cache = cache;
    this.catalog = catalog;
    this.settings = settings;
  }

  /**
   * Starts or continues the record of this play. Not written until something is recorded in it,
   * so a track served from the cache costs no extra write. A play that was served, or went quiet
   * for PLAY_GAP_MS, or is older than PLAY_MAX_MS is over: the next call starts a new one.
   */
  private beginPlay(itemId: string): void {
    const now = this.callAt;
    const rec = this.cache.get<PlayRecord>(playKey(itemId), { fresh: true });
    this.playItemId = itemId;
    this.playStored = false;
    this.playDirty = false;
    this.play =
      rec && !rec.served && now - rec.last <= PLAY_GAP_MS && now - rec.first <= PLAY_MAX_MS
        ? { ...rec, last: now, wMs: (rec.wMs || 0) + (rec.end ? Math.max(0, now - rec.end) : 0) }
        : { first: now, last: now, queries: {} };
  }

  /**
   * Changes the play record in memory; it is written once, at the end of the call (flushPlay), not
   * once per change: every write of a new key costs the store a slot and the call a host round trip.
   */
  private mutatePlay(fn: (p: PlayRecord) => void): void {
    if (!this.play || !this.playItemId) return;
    fn(this.play);
    this.play.last = this.callAt;
    this.playStored = true;
    this.playDirty = true;
  }

  /**
   * Writes the play record: once per call, merged with what an overlapping call wrote meanwhile
   * (searches seen by either, the finished ones finished, flags set by either).
   */
  private flushPlay(): boolean {
    if (!this.play || !this.playItemId || !this.playDirty) return true;
    this.playDirty = false;
    const storedRec = this.cache.get<PlayRecord>(playKey(this.playItemId), { fresh: true });
    const rec = this.play;
    if (storedRec && storedRec.first === rec.first) {
      const stored = storedRec;
      for (const [k, q] of Object.entries(stored.queries || {})) {
        const mine = rec.queries[k];
        if (!mine) rec.queries[k] = q;
        else {
          mine.done = mine.done || q.done;
          mine.at = Math.min(mine.at, q.at);
        }
      }
      rec.kicked = rec.kicked || stored.kicked;
      rec.rr = rec.rrReset ? false : rec.rr || stored.rr;
      delete rec.rrReset;
      rec.served = rec.served || stored.served;
      rec.via = rec.via ?? stored.via;
      rec.recEmptyTtlSec = rec.recEmptyTtlSec ?? stored.recEmptyTtlSec;
      if (stored.cp) {
        rec.cp = rec.cp || {};
        for (const [k, v] of Object.entries(stored.cp)) if (!rec.cp[k]) rec.cp[k] = v;
      }
      rec.ls = Math.max(rec.ls ?? 0, stored.ls ?? 0) || undefined;
      rec.sg = Math.max(rec.sg ?? 0, stored.sg ?? 0) || undefined;
    }
    const stored = this.cache.set(playKey(this.playItemId), rec, PLAY_MAX_MS);
    // A store that cannot take the record (full, nothing to free): the play's first-call time is lost between
    // calls, so nothing may be held back waiting for it (songMayAnswer).
    this.playUnpersisted = !stored;
    return stored;
  }

  /** Whether a blocking step of at most `worstMs` would not end before the call's hard budget (play calls only). */
  private tooLateFor(worstMs: number): boolean {
    return this.fast && this.env.now() - this.callAt + worstMs > this.limits().hardMs;
  }

  /**
   * The numbers {hardMs, total, long, cutoffMs} canStart and tooLateFor use. A test that set its own ceiling
   * (setMaxBlockingOpsPerCall) keeps it; otherwise they come from this call's budget.
   */
  private limits(): { hardMs: number; total: number; long: number; cutoffMs: number } {
    const b = this.budget;
    const real = blockingLimits.total === MAX_BLOCKING_OPS_PER_CALL && !blockingLimits.afterFetch;
    if (real) return b;
    return { hardMs: b.hardMs, total: blockingLimits.total, long: blockingLimits.long, cutoffMs: blockingLimits.cutoffMs };
  }

  /** Reads the call's deadline and settings into this.budget; today's limits when no deadline is known. */
  private setCallBudget(): void {
    const s = this.settings;
    this.probeWorstMs = s.resolverProbeWorstMs ?? 5000;
    let deadlineMs = DEFAULT_CALL_DEADLINE_MS;
    let real = false;
    if (s.resolverBudget !== "legacy" && typeof this.env.runtime?.limits === "function") {
      try {
        const parsed = parseDeadlineMs(this.env.runtime.limits()?.deadline);
        if (parsed != null) { deadlineMs = parsed; real = true; }
      } catch { /* a host without runtime.limits: today's limits */ }
    }
    this.callDeadlineMs = deadlineMs;
    this.shortDeadline = real && deadlineMs < MIN_DEADLINE_BUDGET_MS;
    this.budget = this.shortDeadline ? shortDeadlineBudgetFor(deadlineMs) : callBudgetFor(deadlineMs, s.resolverProbesPerCall ?? 2);
    // A file listing takes 2-7 s on the live server: with the deadline-based budget it is assumed to take resolverProbeWorstMs.
    this.deadlineMode = real;
  }

  /** Worst case assumed for one file listing: resolverProbeWorstMs with a deadline-based budget, else the fixed constant. */
  private listingWorstMs(fixedMs: number): number {
    if (this.shortDeadline) return SHORT_DEADLINE_LISTING_MS;
    return this.deadlineMode ? this.probeWorstMs : fixedMs;
  }

  /**
   * Whether this play call may start a blocking operation of this kind whose worst case lasts `worstMs`:
   * within the call's operation quota, not too late in the call, and (for a long one) only one per
   * call and none once the call's blocking time has used up LONG_OP_CUTOFF_MS. Not a play call: always.
   */
  private canStart(kind: "short" | "long", worstMs: number, checkOfAccepted = false): boolean {
    if (!this.fast) return true;
    // A metadata or MusicBrainz fetch can take 3.5-4 s real whatever the clock says: nothing else blocking starts after one.
    if (this.heavyStarted && !blockingLimits.afterFetch) return false;
    const lim = this.limits();
    // The check of an accepted copy (checkInSameCall=fast) is not counted against the call's operations when the call
    // has a real deadline: its time test (tooLateFor) still holds.
    if (this.blockingOps >= lim.total && !(checkOfAccepted && this.deadlineMode)) return false;
    if (kind === "long" && !checkOfAccepted && (this.longOps >= lim.long || this.blockingMs >= lim.cutoffMs)) return false;
    return !this.tooLateFor(worstMs);
  }

  /** Whether one more plugin fallback copy may be listed and matched now: time only (no operation quota), and not after a metadata fetch. */
  private fallbackCanStart(): boolean {
    if (!this.fast) return true;
    if (this.heavyStarted && !blockingLimits.afterFetch) return false;
    if (this.lastPluginListMs > PLUGIN_FALLBACK_CHEAP_MS) return false;
    return !this.tooLateFor(PLUGIN_FALLBACK_WORST_MS);
  }

  /** The play may answer from the song's query or other releases: the album has a verdict, or its stage has run ALBUM_VERDICT_WAIT_MS. */
  private songMayAnswer(): boolean {
    if (!this.songHoldActive || this.playUnpersisted) return true;
    if (this.fastSongCopy()) return true;
    if (this.pcfYield) return true;
    return this.env.now() - (this.play?.first ?? this.callAt) >= ALBUM_VERDICT_WAIT_MS;
  }

  /** holdSongCopy=fast: a verified copy held from the song's query answers without waiting for the album's verdict. */
  private fastSongCopy(stage?: ResolveStage, serving?: number): boolean {
    if (this.settings.holdSongCopy !== "fast") return false;
    if (stage) return Boolean(stage.trackPhase) && (serving ?? 0) > 0;
    if (!this.heldRecordKey) return false;
    const held = this.cache.get<CachedAlbumResolution>(this.heldRecordKey);
    return Boolean(held && !held.negative && held.releases.length > 0);
  }

  /**
   * A slice that ends with nothing verified once the play has waited ALBUM_VERDICT_WAIT_MS: the play's
   * song query (started beside the album's search) may answer meanwhile (resolveAlbumItem sends an
   * unsettled cold slice to missOnAlbum). Sooner than that the album's verdict is waited for.
   */
  private stalledForSong(stage: ResolveStage, serving: number): boolean {
    // pluginCopyFirstCall: the call stopped waiting for a slow Usenet listing, the song's plugin copies are looked at now.
    if (this.pcfYield && !stage.trackPhase && serving === 0) return true;
    return !stage.trackPhase && serving === 0 && this.env.now() - (this.play?.first ?? this.callAt) >= ALBUM_VERDICT_WAIT_MS;
  }

  /**
   * A resume press that answers the known copy ends its slice with the stage unfinished, and the next press may
   * come after the stage has expired (STAGE_CACHE_TTL_MS): what the slice did is written to the album's record, so
   * that press goes on with the next candidate instead of starting over. Resumes count once per press, the probed
   * candidates are skipped, a release verified meanwhile is kept, a deferred candidate's listing and match with it.
   */
  private persistUpgradeProgress(albumId: string): void {
    if (this.askActive && this.askPressTouched(albumId)) { this.askAborted = true; return; }
    const stage = this.cache.get<ResolveStage>(this.stageKeyOf(albumId));
    const rec = this.cache.get<CachedAlbumResolution>(this.recordKeyOf(albumId));
    if (!stage || !stage.upgrading || !rec || rec.negative) return;
    const probed = new Set([...(rec.probedRefs || []), ...(stage.skipRefs || []), ...stage.preRanked.slice(0, stage.nextIdx).map((x) => candidateRefOf(x.cand))]);
    const releases = [...rec.releases];
    for (const v of stage.verified) if (!releases.some((r) => r.releaseId === v.releaseId)) releases.push(v);
    releases.sort((a, b) => Number(Boolean(a.partial)) - Number(Boolean(b.partial)) || b.score - a.score);
    // A slice that only searched did no probe work: it neither counts as a resume nor ends the search.
    const worked = stage.nextIdx > 0 || Boolean(stage.listed);
    const resumes = worked ? Math.max(rec.resumes || 0, stage.resumes || 0) : rec.resumes || 0;
    const kept = stage.listed;
    const lossless = stage.verified.some((v) => (v.qualityTier === "flac" || v.qualityTier === "flac24") && !v.isArchiveFallback && !v.isUnconfirmedDebridFallback);
    const queue = stage.preRanked.slice(stage.nextIdx).map((x) => ({ cand: compactCandidateForMemo(x.cand), score: x.score, ...(x.volume ? { volume: true } : {}) }));
    const { upgradeAt, ...rest } = rec;
    const next: CachedAlbumResolution = {
      ...rest,
      ...(lossless || !upgradeAt ? {} : { upgradeAt }),
      releases: releases.slice(0, MAX_CACHED_RELEASES),
      probedRefs: [...probed].slice(-80),
      resumes,
      ...(worked && resumes >= MAX_ALBUM_RESUMES ? { exhausted: true } : {}),
      upgradeListed: kept && kept.files.length <= MAX_KEPT_LISTING_FILES ? (kept as unknown as CachedAlbumResolution["upgradeListed"]) : undefined,
      upgradeQueue: queue.length > 0 && !lossless ? queue.slice(0, MAX_FILE_LIST_PROBES) : undefined,
    };
    this.cache.set(this.recordKeyOf(albumId), next, Math.max(60_000, rec.expiresAt - this.env.now()));
  }

  private stageKeyOf(albumId: string): string {
    return albumStageKey(albumId) + this.holdKey;
  }

  private recordKeyOf(albumId: string): string {
    return albumCacheKey(albumId) + this.holdKey;
  }

  /** Counts the operation about to start; give the result to endBlocking when it is over. */
  private beginBlocking(kind: "short" | "long", label: string, heavy = false): number {
    this.blockingOps++;
    if (kind === "long") this.longOps++;
    if (heavy) this.heavyStarted = true;
    this.openKind = heavy ? "fetch" : kind === "long" ? "probe" : "search";
    this.openLabel = label;
    const now = this.env.now();
    // A start line with no matching end line names the step that was still running when the host killed the call.
    if (this.fast) this.env.log("info", `op start ${label} at=${now - this.callAt}ms blk=${this.blockingMs}ms ops=${this.blockingOps}/${this.longOps} hard=${this.limits().hardMs} dl=${this.callDeadlineMs}`);
    return now;
  }

  private endBlocking(startedAt: number): void {
    const now = this.env.now();
    const took = Math.max(0, now - startedAt);
    this.blockingMs += took;
    if (this.fast) this.env.log(took < 1000 ? "debug" : "info", `op end ${this.openLabel} took=${took}ms at=${now - this.callAt}ms`);
    const st = this.callStats;
    if (this.openKind === "fetch") st.fMs += took;
    else if (this.openKind === "probe") { st.pN++; st.pMs += took; }
    else { st.sN++; st.sMs += took; }
  }

  /** Counts one more distinct search for this play; false when the host's cap would be passed. */
  private registerPlaySearch(query: string, category: string): boolean {
    if (!this.play) return true;
    const key = `${query}|${category}`;
    let ok = true;
    this.mutatePlay((p) => {
      if (p.queries[key]) return;
      if (Object.keys(p.queries).length >= MAX_SEARCHES_PER_PLAY) {
        ok = false;
        return;
      }
      p.queries[key] = { at: this.callAt, done: false };
    });
    return ok;
  }

  private notePlaySearch(query: string, category: string, done: boolean): void {
    if (!this.play) return;
    const key = `${query}|${category}`;
    this.mutatePlay((p) => {
      const q = p.queries[key];
      if (q && done) q.done = true;
    });
  }

  /** Searches of this play the host has not finished and that are younger than SEARCH_WATCH_MS. */
  private openPlaySearches(): number {
    if (!this.play || !this.playItemId) return 0;
    const now = this.env.now();
    return Object.values(this.play.queries).filter((q) => !q.done && now - q.at < SEARCH_WATCH_MS).length;
  }

  /**
   * POST /ether/v1/kinds/music/resolve
   * Fast path: read cached verified album release from KV and emit this track's exact file (<2ms).
   * Cold path: run KV-checkpointed album resolution in bounded <=2.4s slices within Ether's 5s
   * interactive route budget (emitting { pending: true, retryInMs: 250 } only if additional file
   * probes are still needed). Never blocks on background WaitBackground gates.
   * The slow searches run side by side from the first call: the album's query, the track's first
   * song query (a kick-off that is not waited for) and, from about 1.5 s, the song's other releases.
   * Each later call only reads them (the host answers from what it holds); see missOnAlbum.
   */
  resolve(req: KindResolveRequest): KindResolveResponse {
    this.lastCallRefused = false;
    const res = this.resolveCall(req);
    if (!this.searchRefused || res.sources.length > 0) return res;
    this.lastCallRefused = true;
    // The host refused a search of this call (Ether 0.3.25 refuses most sources of an unattended,
    // queue-time search): whatever this call concluded is no verdict. "Preparing" keeps the host from
    // remembering "not available"; the listener's own play searches every source. A play record this
    // call began is dropped, so that play starts afresh.
    const itemId = String(req.item?.id || "");
    if (itemId && this.play && this.play.first === this.callAt && !this.play.served) this.cache.delete(playKey(itemId));
    // The kick-off song query sent in this call (its own answer may have been "pending", not refused) is
    // forgotten too: the play sends it afresh instead of waiting on a memo of a search the host refused.
    const undo = this.kickUndo;
    if (undo) {
      this.cache.delete(undo.memoKey);
      if (undo.prior) this.cache.set(undo.trackKey, undo.prior, TRACK_QUERY_TTL_MS);
      else this.cache.delete(undo.trackKey);
    }
    this.env.log("debug", `resolve: ${itemId} a search was refused by the host (unattended); answering preparing, nothing remembered`);
    return { pending: true, retryInMs: Math.max(res.pending ? res.retryInMs ?? 0 : 0, REFUSED_RETRY_MS), sources: [] };
  }

  /**
   * The HTTP answer of /resolve. A call whose search the host refused answers 404 with the pending
   * body: Ether's Manager.Call returns a status >= 400 at once (a 200 "pending" is polled for its whole
   * 25 s budget, which a playlist's queue render waits on), callPluginResolve turns a 404 with
   * pending:true into a "preparing" error, and the host stores nothing for it. Everything else is 200.
   */
  resolveHttp(req: KindResolveRequest): { status: number; body: KindResolveResponse } {
    const body = this.resolve(req);
    if (this.lastCallRefused && body.pending) return { status: 404, body };
    return { status: 200, body };
  }

  private resolveCall(req: KindResolveRequest): KindResolveResponse {
    const item = req.item;
    this.play = null;
    this.playItemId = "";
    this.sendMode = "block";
    this.fast = false;
    this.backgroundJob = false;
    this.skipByCategory = {};
    this.searchRefused = false;
    this.kickUndo = null;
    this.filteredSearch = false;
    this.searchCapped = false;
    this.blockingOps = 0;
    this.lastPluginListMs = 0;
    this.longOps = 0;
    this.blockingMs = 0;
    this.pendingReasked = false;
    this.callStats = { sN: 0, sMs: 0, pN: 0, pMs: 0, fMs: 0, cb: 0, ce: 0 };
    this.heavyStarted = false;
    this.albumSearchLateUntil = 0;
    this.playUnpersisted = false;
    this.holdSources = false;
    this.pcfYield = false;
    this.pcfLogged = false;
    this.songKickKey = "";
    this.songKickAlbum = "";
    this.songKickQuery = "";
    this.songReasked = false;
    this.playDirty = false;
    this.callAt = this.env.now();
    this.setCallBudget();
    if (!item || !item.id) return { sources: [] };

    if (item.level === "concert" || item.id.startsWith("co-")) {
      return this.resolveConcert(req);
    }
    const hints = (item.hints || {}) as Record<string, unknown>;
    if (!String(item.parentId || hints.albumId || "")) return this.resolveAlbumItem(req);

    // lossyUpgrade on and the host's upgrade ask: not a play (no play record, no holds). Off: the flag is never read.
    if (this.settings.lossyUpgrade === "on" && req.client?.upgrade === true) {
      const answered = this.resolveUpgradeAsk(req);
      if (answered) return answered;
    }

    this.fast = true;
    this.beginPlay(item.id);
    try {
      const rescued = this.firstPressRescue(req);
      if (rescued) return this.finishCall(item.id, rescued);
      return this.finishCall(item.id, this.resolveAlbumItem(req));
    } finally {
      this.flushPlay();
    }
  }

  /**
   * First-press rescue (firstPressRescueMs). A play with no accepted copy that is old enough gets, once, a fresh
   * pass over the song's own queries: they are asked again on every source (under a memo of their own, so the
   * album's are left alone) and judged by the track-match gate (a one-track stand-in album, as the recording path
   * does; no album completeness test), plugin copies listed first. The first copy that matches the track is
   * served at once, with no holds. The album's stage and record are never replaced: its work carries on for the
   * next tracks.
   */
  private firstPressRescue(req: KindResolveRequest): KindResolveResponse | null {
    const play = this.play;
    const item = req.item;
    const after = Number(this.settings.firstPressRescueMs ?? 15000);
    if (!play || !this.fast || !(after > 0) || play.rr || play.served) return null;
    const age = this.env.now() - play.first;
    if (age < after || (play.cp && Object.keys(play.cp).length > 0)) return null;
    const hints = (item.hints || {}) as Record<string, unknown>;
    const albumId = String(item.parentId || hints.albumId || "");
    if (!albumId || !item.title) return null;
    const excluded = new Set((Array.isArray(req.client?.exclude) ? req.client!.exclude : []).map((x) => String(x)));
    // Only a first press: a repeat after a failed copy (exclusions, host refusals) has its own path.
    if (excluded.size > 0 || (Array.isArray(req.client?.host_refused) && req.client!.host_refused.length > 0)) return null;
    // A record that already serves the track answers through the normal path.
    const rec = this.cachedAlbum(albumId);
    if (rec && !rec.negative && this.buildTrackSources(item, rec.releases, excluded, rec.usenetExtra).length > 0) return null;
    // Marked and written before any host call, so an overlapping call does not run it twice.
    this.mutatePlay((p) => { p.rr = true; p.rrReset = false; });
    this.flushPlay();
    const startedAt = this.env.now();
    const synthId = `${albumId}~rescue`;
    const wasRefused = this.searchRefused;
    this.searchRefused = false;
    for (const k of [albumStageKey(synthId), albumCacheKey(synthId), trackQueryKey(synthId, item.id), `album_v2:${synthId}`]) this.cache.delete(k);
    const trackArtist = String(hints.trackArtistName || item.fields?.artistName || hints.artistName || "").trim();
    const albumArtist = String(hints.artistName || item.fields?.artistName || trackArtist).trim();
    const realAlbum = this.cache.get<CanonicalAlbum>(`album_v2:${albumId}`);
    const standIn: CanonicalAlbum = {
      id: synthId, deezerAlbumId: 0, artistId: `ar-${Number(hints.deezerArtistId) || 0}`, deezerArtistId: Number(hints.deezerArtistId) || 0,
      artistName: albumArtist, title: String(hints.albumTitle || item.fields?.albumTitle || item.title), releaseDate: "", year: Number(hints.year || item.year) || 0,
      releaseType: "single", genres: [], label: "", fans: 0, durationSec: Number(hints.durationSec || item.fields?.duration || 0),
      trackCount: 1, discCount: 1, coverXL: "", coverBig: "", curation: [],
      tracks: [{
        id: item.id, deezerTrackId: Number(hints.deezerTrackId) || 0, title: item.title, disc: 1, trackNumber: 0,
        durationSec: Number(hints.durationSec || item.fields?.duration || 0), explicit: false, isrc: String(hints.isrc || "") || undefined,
        artistName: trackArtist || albumArtist,
      }],
      recordingTarget: { releaseTrackCount: Math.max(1, realAlbum?.tracks.length || 12) },
    };
    this.cache.set(`album_v2:${synthId}`, standIn, STAGE_CACHE_TTL_MS);
    const queries = this.pendingTrackQueries(item, synthId).slice(0, RESCUE_MAX_QUERIES);
    let served: PlayableSource[] = [];
    let releases: VerifiedAlbumRelease[] = [];
    const prevMode = this.sendMode;
    this.sendMode = "short";
    this.rescueActive = true;
    try {
      for (const q of queries) {
        for (let i = 0; i < 3 && served.length === 0; i++) {
          if (this.env.now() - startedAt >= RESCUE_CAP_MS) break;
          const step = this.stepResolveAlbum(synthId, item, excluded, RESOLVE_STEP_BUDGET_MS, false, q);
          const got = this.cache.get<CachedAlbumResolution>(albumCacheKey(synthId));
          if (got && !got.negative && got.releases.length > 0) {
            served = this.buildTrackSources(item, got.releases, excluded);
            releases = got.releases;
          }
          if (step.done || step.deferred || this.searchRefused || this.searchCapped) break;
        }
        if (served.length > 0 || this.env.now() - startedAt >= RESCUE_CAP_MS) break;
      }
    } finally {
      this.rescueActive = false;
      this.sendMode = prevMode;
    }
    const at = this.env.now() - play.first;
    this.cache.delete(albumStageKey(synthId));
    if (served.length === 0) {
      // The host refused the search (an unattended one): nothing was asked, the rescue may run on a later call.
      if (this.searchRefused) this.mutatePlay((p) => { p.rr = false; p.rrReset = true; });
      else this.env.log("info", `first-press rescue at ${at}ms: none`);
      this.searchRefused = this.searchRefused || wasRefused;
      return null;
    }
    this.searchRefused = wasRefused;
    const first = served[0].release?.candidate;
    this.env.log("info", `first-press rescue at ${at}ms: served ${String(first?.indexer || first?.pluginRelease?.plugin || "source")}`);
    this.mutatePlay((p) => { p.via = "first-press"; });
    // Kept in the album's record for the next press of this track, beside what the album's own search found.
    const real = this.cache.get<CachedAlbumResolution>(albumCacheKey(albumId));
    if (real && !real.negative) {
      const merged = [...real.releases];
      for (const r of releases) if (!merged.some((x) => x.releaseId === r.releaseId)) merged.push(r);
      this.cache.set(albumCacheKey(albumId), { ...real, releases: merged.slice(0, MAX_CACHED_RELEASES) }, Math.max(60_000, real.expiresAt - this.env.now()));
    }
    return this.offerSources(item, served, releases, this.repeatOf(item, excluded), albumId);
  }

  /**
   * What goes out of a call. The first source of a play is logged with the time it took. A call
   * never answers "nothing" (which the host remembers for 60 s) while a search of this play is
   * still running on the host and young: it answers pending. While a search runs the host is
   * asked to come back soon.
   */
  private finishCall(itemId: string, res: KindResolveResponse): KindResolveResponse {
    const play = this.play;
    if (!play) return res;
    const endAt = this.env.now();
    // Counters of the play: the call's own, added to what earlier calls recorded. Nothing is written for a
    // play that has no record (a cached answer in its first call): the counters then only feed this call's line.
    const st = this.callStats;
    play.calls = (play.calls || 0) + 1;
    play.cMs = (play.cMs || 0) + Math.max(0, endAt - this.callAt);
    play.sN = (play.sN || 0) + st.sN;
    play.sMs = (play.sMs || 0) + st.sMs;
    play.pN = (play.pN || 0) + st.pN;
    play.pMs = (play.pMs || 0) + st.pMs;
    play.cb = (play.cb || 0) + st.cb;
    if (st.ce > 0) play.ce = (play.ce || 0) + st.ce;
    play.fMs = (play.fMs || 0) + st.fMs;
    if (this.skippedSeen) play.ps = true;
    play.end = endAt;
    const known = this.playStored || play.first < this.callAt;
    if (known) this.playDirty = true;
    const summary = (what: string): void => {
      this.env.log("info", `resolve: ${itemId} ${what} after ${Math.max(0, endAt - play.first)}ms via ${play.via || "album"} path=${play.path || "cold"} calls=${play.calls} call=${play.cMs} search=${play.sN}/${play.sMs} probe=${play.pN}/${play.pMs} fetch=${play.fMs} pending=${play.wMs || 0} budget=${this.limits().hardMs}/${this.limits().long} hold=${this.holdLetters()} ${this.copyTimes(play, res)} lprobe=${play.ps ? "s" : "a"} chkBeside=${play.cb || 0}${play.ce ? ` chkEarly=${play.ce}` : ""}`);
    };
    if (res.sources.length > 0) {
      // Said only for a play that had something to wait for (not for an answer from a cached record
      // in its first call): the plugin's log keeps few lines.
      if (!play.served && known) {
        summary("served");
        this.mutatePlay((p) => { p.served = true; });
      }
      return res;
    }
    const open = this.openPlaySearches();
    if (!res.pending) {
      if (open === 0) {
        if (known && !play.gu) {
          summary("gave up");
          play.gu = true;
        }
        return res;
      }
      this.env.log("debug", `resolve: ${itemId} nothing yet, ${open} search(es) still running on the host; answering pending instead of empty`);
      this.noteLatePending(play, summary, endAt);
      return { pending: true, retryInMs: PENDING_RETRY_MS, sources: [] };
    }
    this.noteLatePending(play, summary, endAt);
    if (open > 0) return { ...res, retryInMs: Math.min(500, Math.max(250, res.retryInMs ?? 250)) };
    return res;
  }

  /** One letter per hold setting (s strict, f fast): holdSongCopy, holdWeakCopy, checkInSameCall. */
  private holdLetters(): string {
    const f = (v: unknown) => (v === "fast" ? "f" : "s");
    return f(this.settings.holdSongCopy) + f(this.settings.holdWeakCopy) + f(this.settings.checkInSameCall);
  }

  /** A copy of the wanted track passed listing and matching (acc=): its play age, noted once per copy. */
  private noteAccepted(ref: string): void {
    if (!this.play || this.play.cp?.[ref]) return;
    const age = Math.max(0, this.env.now() - this.play.first);
    this.mutatePlay((p) => { p.cp = p.cp || {}; if (Object.keys(p.cp).length < 8) p.cp[ref] = { a: age }; });
  }

  /** That copy's availability check passed, or it needed none (chk=). */
  private noteChecked(ref: string): void {
    const e = this.play?.cp?.[ref];
    if (!this.play || !e || e.c !== undefined) return;
    const age = Math.max(0, this.env.now() - this.play.first);
    this.mutatePlay((p) => { if (p.cp?.[ref]) p.cp[ref].c = age; });
  }

  /** A candidate's listing starts: a copy verified before it that is not served yet is waiting for it (wait=second). */
  private noteListing(): void {
    // Not for a play record this call has not stored yet (a cached answer's first call writes nothing).
    if (!this.play || !this.fast || (!this.playStored && this.play.first === this.callAt)) return;
    const age = Math.max(0, this.env.now() - this.play.first);
    this.mutatePlay((p) => { p.ls = age; });
  }

  /**
   * "acc=<ms> chk=<ms> wait=<cause>" of the summary line, for the copy that is served (the first source), else the
   * first copy accepted. acc: play age when that copy passed listing and matching; chk: when its availability check
   * passed. wait is the longer of acc to chk (check) and chk to serve, when it is 2 s or more: second (another
   * candidate was listed after chk), song (the album's gate held the copy back), else other; none when both are short.
   */
  private copyTimes(play: PlayRecord, res: KindResolveResponse): string {
    const cp = play.cp || {};
    const served = res.sources[0]?.release?.candidate ? candidateRefOf(res.sources[0].release.candidate) : "";
    const ref = cp[served] ? served : Object.keys(cp).sort((x, y) => cp[x].a - cp[y].a)[0];
    const e = ref ? cp[ref] : undefined;
    if (!e) return "acc=0 chk=0 wait=none";
    const chk = e.c ?? 0;
    let wait = "none";
    if (res.sources.length > 0) {
      const age = Math.max(0, this.env.now() - play.first);
      const checkGap = e.c !== undefined ? e.c - e.a : age - e.a;
      const serveGap = e.c !== undefined ? age - e.c : 0;
      if (Math.max(checkGap, serveGap) >= WAIT_NOTE_MS) {
        if (checkGap >= serveGap) wait = "check";
        else if ((play.ls ?? 0) > e.c!) wait = "second";
        else if ((play.sg ?? 0) >= e.c!) wait = "song";
        else wait = "other";
      }
    }
    return `acc=${e.a} chk=${chk} wait=${wait}`;
  }

  /** The first pending answer of a play that is PLAY_LATE_LOG_MS old logs its summary line, once. */
  private noteLatePending(play: PlayRecord, summary: (what: string) => void, endAt: number): void {
    if (play.sp || endAt - play.first < PLAY_LATE_LOG_MS) return;
    summary("still pending");
    play.sp = true;
  }

  private resolveAlbumItem(req: KindResolveRequest): KindResolveResponse {
    const item = req.item;

    const hints = (item.hints || {}) as Record<string, unknown>;
    const albumId = String(item.parentId || hints.albumId || "");
    if (!albumId) {
      this.env.log("debug", `resolve: ${item.id} no album id on the item; nothing to search`);
      return { sources: [] };
    }

    const excluded = new Set(
      (Array.isArray(req.client?.exclude) ? req.client!.exclude : []).map((s) => String(s))
    );

    const hostRefused = new Set(
      (Array.isArray(req.client?.host_refused) ? (req.client!.host_refused as unknown[]) : []).map((x) => String(x))
    );

    // Sources already known when a repeat makes the search go on: they are the answer whenever
    // that search is still running, stays unfinished or finds nothing. Looking for more never
    // costs the listener a source that plays.
    let known: { sources: PlayableSource[]; releases: VerifiedAlbumRelease[]; again: { refused: Set<string>; offered: string[] } | null } | null = null;
    let cached = this.cachedAlbum(albumId);
    // A release the host refused for contradicting the answer is never served to this track again (any match type).
    if (hostRefused.size > 0) this.noteHostRefused(item, hostRefused, cached && !cached.negative ? cached : null);
    const cold = !cached;
    // How the play started, noted on its first call only (not written by itself: it rides along with the next write).
    if (this.play && this.play.first === this.callAt && !this.play.path) this.play.path = cold ? "cold" : "cache";
    /** This press is an upgrade press: it answers the known lossy copy and does at most one host operation looking for FLAC. */
    let upgradeMode = false;
    if (cached) {
      if (cached.negative) {
        return this.missOnAlbum(item, excluded, albumId, this.negativeResponseTtlSec(cached), false);
      }
      // An archive fallback the host refused is a guess that failed: it leaves the record (see dropRefusedFallbacks).
      const dropped = this.dropRefusedFallbacks(item, albumId, cached, excluded, hostRefused);
      if (dropped) {
        if (dropped.releases.length === 0) {
          // The host's re-ask (host_refused) is answered as exclude-fast does: nothing listed or checked in the call, the search started.
          if (hostRefused.size > 0) return this.excludeFastAnswer(item, excluded, albumId);
          return this.missOnAlbum(item, excluded, albumId, INCOMPLETE_EMPTY_TTL_SEC, true);
        }
        cached = dropped;
      }
      // A copy the host refused leaves the record for this track at once (see forgetRefusedRecordCopies).
      if (hostRefused.size > 0 && this.settings.secondCopyFromOtherSource !== false) {
        const forgotten = this.forgetRefusedRecordCopies(item, albumId, cached, hostRefused);
        if (forgotten) cached = forgotten;
      }
      const sources = this.buildTrackSources(item, cached.releases, excluded, cached.usenetExtra);
      if (sources.length > 0) {
        // The host asks again with no exclusion when it refused every source it was given (it
        // reports a failed source only on a failover inside a stream): then more is looked for
        // while the search can go on, else the sources are offered again (see offerSources).
        let resumable = excluded.size === 0 && !cached.exhausted && cached.releases.length > 0 && (cached.resumes || 0) < MAX_ALBUM_RESUMES;
        const again = this.repeatOf(item, excluded);
        // Only a lossy copy kept so far: after upgradeAt a press goes on looking for FLAC (the known copy answers meanwhile).
        const upgradeDue = resumable && cached.upgradeAt !== undefined && this.env.now() >= cached.upgradeAt;
        if (upgradeDue) upgradeMode = true;
        if (upgradeDue) this.env.log("debug", `resolve: ${item.id} the record holds no lossless copy; searching on for one (resume ${(cached.resumes || 0) + 1})`);
        if (!upgradeDue && (!again || sources.some((s) => !again.refused.has(s.id)))) {
          return this.offerSources(item, again ? sources : this.withSecondSource(sources, cached.releases), cached.releases, again, albumId, excluded);
        }
        // Asked again and nothing new to offer. If the search cannot go on, it starts afresh, once
        // per album per FRESH_SEARCH_TTL_MS: the record keeps its releases (they are listed already)
        // and forgets what else it had looked at.
        if (!resumable && !this.cache.get<number>(freshSearchKey(albumId))) {
          this.cache.set(freshSearchKey(albumId), 1, FRESH_SEARCH_TTL_MS);
          cached = { ...cached, exhausted: false, resumes: 0, searchIncomplete: undefined, probedRefs: cached.releases.map((r) => r.releaseId) };
          this.cache.set(albumCacheKey(albumId), cached, Math.max(60_000, cached.expiresAt - this.env.now()));
          this.cache.delete(albumStageKey(albumId));
          resumable = true;
          this.env.log("debug", `resolve: ${item.id} asked again, nothing new and the search was used up; searching afresh`);
        }
        if (!resumable) {
          // The album's search is done; the song's own queries get their turn, the known sources answer meanwhile.
          return this.songPhaseKeepingKnown(item, excluded, albumId, { sources, releases: cached.releases, again });
        }
        this.env.log("debug", `resolve: ${item.id} asked again for sources already offered; searching on (resume ${(cached.resumes || 0) + 1})`);
        known = { sources, releases: cached.releases, again };
      }
      // Every cached release was excluded on failover: the album is resolved again, once per
      // distinct exclude set (the record keeps the set it was resolved under; polls of the
      // song's fallback search with the same set must not start the album over each time).
      // The host refused the copy it was given: the record and its stage stay whatever the deadline (see EXCLUDE_FAST_MARK_TTL_MS).
      // Unless the user's own ids (those the host did not refuse) already empty the record: then it is an explicit failover and keeps the cold path.
      if (sources.length === 0 && excluded.size > 0 && hostRefused.size > 0) {
        const userIds = new Set(Array.from(excluded).filter((e) => !hostRefused.has(e)));
        const userEmptied = userIds.size > 0 && this.buildTrackSources(item, cached.releases, userIds, cached.usenetExtra).length === 0;
        if (!userEmptied) return this.excludeFastAnswer(item, excluded, albumId);
      }
      if (sources.length === 0 && excluded.size > 0 && cached.excludedSig !== excludedSigOf(excluded)) {
        this.cache.delete(albumCacheKey(albumId));
        this.cache.delete(albumStageKey(albumId));
      } else if (excluded.size === 0 && !cached.exhausted && cached.releases.length > 0 && (cached.resumes || 0) < MAX_ALBUM_RESUMES) {
        // The releases listed so far hold other tracks of the album but not this one, and the
        // shortlist was not finished: the search goes on from where it stopped (below).
      } else {
        // The album was found but not this song on it: look for the song on its other releases.
        // A search that never finished is no verdict: a short answer, and nothing remembered.
        // The same where the host's refusals took the track's copies: a later press searches again.
        const noVerdict = Boolean(cached.searchIncomplete) || this.hostRefusedIds(item).ids.size > 0;
        return this.missOnAlbum(item, excluded, albumId, noVerdict ? INCOMPLETE_EMPTY_TTL_SEC : NEGATIVE_RESPONSE_EMPTY_TTL_SEC, noVerdict);
      }
    }

    // A cold album (no record to go on): the track's first song query is started now, beside the
    // album's own search, so a slow source (Soulseek answers 4-7 s after it is asked) works
    // meanwhile and its answer is read from the memo when the song phase gets to it.
    if (cold && !known) this.kickOffSongQuery(item, albumId);
    // checkInSameCall=fast: the song copy a call accepted but could not check comes first in the next call, ahead of
    // the album's own candidates (their listings took 5 to 9 s each before it ran).
    if (cold && !known && this.fast && this.settings.checkInSameCall === "fast") {
      const r = this.checkHeldSongCopy(item, excluded, albumId);
      if (r) return r;
    }

    // The album's own search came back without a verdict on an earlier call. The album stage goes first
    // (refreshed at most every ALBUM_REFRESH_MS, and not in a call that has used much of its 5 s); in the
    // calls where it is not due, the song's search is read and the other releases are started, but
    // neither may answer until the album has its verdict (see missOnAlbum).
    if (cold && !known && this.play?.unsettled && !this.cache.get<ResolveStage>(albumStageKey(albumId))) {
      if (this.env.now() - (this.play.albumAt || 0) < ALBUM_REFRESH_MS || this.env.now() - this.callAt >= CALL_REFRESH_CUTOFF_MS) {
        return this.missOnAlbum(item, excluded, albumId, INCOMPLETE_EMPTY_TTL_SEC, true);
      }
    }
    if (cold) this.mutatePlay((p) => { p.albumAt = this.env.now(); });

    // A press that answers a known copy: the upgrade work is skipped when the call has no time to spare, and is one
    // host operation otherwise (the next press carries on from the persisted progress).
    if (known && upgradeMode && this.env.now() - this.callAt >= UPGRADE_STEP_BUDGET_MS) {
      return this.offerSources(item, known.sources, known.releases, known.again, albumId, excluded);
    }
    const runStep = () => this.stepResolveAlbum(albumId, item, excluded, known ? UPGRADE_STEP_BUDGET_MS : RESOLVE_STEP_BUDGET_MS, true, undefined, upgradeMode);
    // The song phase goes first only for the first ALBUM_VERDICT_WAIT_MS of the play: a pending or refused song query
    // must not hold the album's own search back.
    this.songFirstArmed = cold && !known && this.env.now() - (this.play?.first ?? this.callAt) < ALBUM_VERDICT_WAIT_MS;
    let step: ReturnType<typeof runStep>;
    try {
      step = runStep();
      if (step.songFirst) {
        // A track the album does not list: its song query's candidates are probed first. Only when that
        // yields nothing playable (and no longer pending) does the album's own search run.
        const r = this.missOnAlbum(item, excluded, albumId, INCOMPLETE_EMPTY_TTL_SEC, false);
        if (r.pending || r.sources.length > 0) return r;
        this.songFirstArmed = false;
        step = runStep();
      }
    } finally {
      this.songFirstArmed = false;
    }
    if (!step.done) {
      if (known) this.persistUpgradeProgress(albumId);
      if (known) return this.offerSources(item, known.sources, known.releases, known.again, albumId, excluded);
      if (step.unsettled && cold) {
        this.mutatePlay((p) => { p.unsettled = true; });
        return this.missOnAlbum(item, excluded, albumId, INCOMPLETE_EMPTY_TTL_SEC, true);
      }
      return {
        pending: true,
        retryInMs: step.retryInMs ?? 250,
        sources: [],
      };
    }
    if (cold) this.mutatePlay((p) => { p.unsettled = Boolean(step.inconclusive); });
    if (step.inconclusive) {
      if (known) return this.offerSources(item, known.sources, known.releases, known.again, albumId, excluded);
      // The search stayed unfinished through its tries. Releases found earlier hold other tracks
      // but not this one: the song is looked for by its own queries and on its other releases,
      // briefly and without remembering a miss.
      if (excluded.size === 0) {
        return this.missOnAlbum(item, excluded, albumId, INCOMPLETE_EMPTY_TTL_SEC, true);
      }
      this.env.log("debug", `resolve: ${item.id} album search stayed unfinished; answering nothing for now`);
      return { sources: [], ttlSec: INCOMPLETE_EMPTY_TTL_SEC };
    }

    const fresh = this.cache.get<CachedAlbumResolution>(albumCacheKey(albumId));
    if (!fresh || fresh.releases.length === 0) {
      if (known) return this.offerSources(item, known.sources, known.releases, known.again, albumId, excluded);
      return this.missOnAlbum(item, excluded, albumId, fresh ? this.negativeResponseTtlSec(fresh) : NEGATIVE_RESPONSE_EMPTY_TTL_SEC, false, true);
    }
    const built = this.buildTrackSources(item, fresh.releases, excluded, fresh.usenetExtra);
    // The sources known before stay, even when this search did not find them again.
    const sources = known ? [...built, ...known.sources.filter((k) => !built.some((b) => b.id === k.id))] : built;
    if (sources.length === 0) {
      if (known) return this.offerSources(item, known.sources, known.releases, known.again, albumId, excluded);
      // A fresh album search ran in this call (and a resumed one has more to list): the song's
      // own search follows on the next call.
      const noVerdict = Boolean(fresh.searchIncomplete) || this.hostRefusedIds(item).ids.size > 0;
      return this.missOnAlbum(item, excluded, albumId, noVerdict ? INCOMPLETE_EMPTY_TTL_SEC : NEGATIVE_RESPONSE_EMPTY_TTL_SEC, noVerdict, true);
    }
    return this.offerSources(item, sources, fresh.releases, this.repeatOf(item, excluded), albumId, excluded);
  }

  /** The hashed ids of the Usenet releases remembered unplayable (7 days; one record, oldest out). */
  private unplayableIds(): Set<string> {
    const rec = this.cache.get<{ e?: unknown }>(UNPLAYABLE_KEY);
    const now = this.env.now();
    const out = new Set<string>();
    if (rec && Array.isArray(rec.e)) {
      for (const x of rec.e) {
        if (Array.isArray(x) && typeof x[0] === "string" && typeof x[1] === "number" && now - x[1] < UNPLAYABLE_TTL_MS) out.add(x[0]);
      }
    }
    return out;
  }

  /** Remembers a Usenet release as unplayable for 7 days, for every track and album. Only conclusive verdicts come here. */
  private rememberUnplayable(cand: SourceCandidate, why: string): void {
    if (this.settings.skipNonAlbumPosts === false || !isUsenetCandidate(cand)) return;
    const id = unplayableIdOf(candidateRefOf(cand));
    const now = this.env.now();
    const rec = this.cache.get<{ e?: unknown }>(UNPLAYABLE_KEY);
    const kept: Array<[string, number]> = [];
    if (rec && Array.isArray(rec.e)) {
      for (const x of rec.e) {
        if (Array.isArray(x) && typeof x[0] === "string" && typeof x[1] === "number" && x[0] !== id && now - x[1] < UNPLAYABLE_TTL_MS) kept.push([x[0], x[1]]);
      }
    }
    kept.push([id, now]);
    this.cache.set(UNPLAYABLE_KEY, { e: kept.slice(-MAX_UNPLAYABLE_ENTRIES) }, UNPLAYABLE_TTL_MS);
    this.env.log("info", `resolve-album: remembered unplayable usenet "${(cand.title || "").slice(0, 60)}" (${why}) for 7 days`);
  }

  /** The source a record copy comes from: the plugin that answered it, "usenet" or "debrid". Two copies of one source fail the same way. */
  private sourceKeyOf(rel: VerifiedAlbumRelease): string {
    if (rel.sourceKind === "plugin") return `plg:${rel.candidate?.pluginRelease?.plugin || rel.candidate?.indexer || "?"}`;
    return rel.sourceKind;
  }

  /**
   * secondCopyFromOtherSource: an answer from the album's record is the best copy and, when the record holds a verified copy
   * of the track from another source, the best of those moves up to second place; the other copies follow in order (up to MAX_SOURCES_PER_TRACK). A single
   * source answers as before. Archive and unconfirmed Debrid guesses are not verified copies and never fill the second place.
   */
  private withSecondSource(sources: PlayableSource[], releases: VerifiedAlbumRelease[]): PlayableSource[] {
    if (this.settings.secondCopyFromOtherSource === false || sources.length < 2) return sources;
    const relOf = (s: PlayableSource) => releases.find((r) => r.releaseId === s.id);
    const first = relOf(sources[0]);
    if (!first) return sources;
    const firstKey = this.sourceKeyOf(first);
    const second = sources.slice(1).find((s) => {
      const r = relOf(s);
      return r && !r.isArchiveFallback && !r.isUnconfirmedDebridFallback && this.sourceKeyOf(r) !== firstKey;
    });
    if (!second) return sources;
    this.env.log("debug", `resolve: second copy from another source: ${sources[0].id} then ${second.id}`);
    // Move the other-source copy up to second place; every other copy keeps its place after it (no fallback is dropped).
    return [sources[0], second, ...sources.slice(1).filter((s) => s !== second)].slice(0, MAX_SOURCES_PER_TRACK);
  }

  /**
   * secondCopyFromOtherSource: a copy of the record the host refused (client.host_refused) no longer serves that track in the
   * record (it stayed 24 h before). The release stays in the record, with its other tracks, so the album's search can go on
   * from the candidates not listed yet (listNextAfterRefusal) and nothing answers empty while one remains. Returns the changed
   * record, or null when nothing was dropped. Archive and unconfirmed Debrid guesses have their own rule (dropRefusedFallbacks).
   */
  private forgetRefusedRecordCopies(item: KindItem, albumId: string, cached: CachedAlbumResolution, hostRefused: Set<string>): CachedAlbumResolution | null {
    let changed = false;
    const releases = cached.releases.map((r, i) => {
      if (r.isArchiveFallback || r.isUnconfirmedDebridFallback || !r.tracks[item.id]) return r;
      if (!isReleaseExcluded(hostRefused, r.releaseId, r.candidate, i)) return r;
      changed = true;
      const { [item.id]: _gone, ...tracks } = r.tracks;
      return { ...r, tracks };
    });
    if (!changed) return null;
    this.env.log("debug", `resolve: ${item.id} the host refused a copy of the album's record; forgotten for this track`);
    const next: CachedAlbumResolution = { ...cached, releases };
    this.cache.set(albumCacheKey(albumId), next, Math.max(60_000, cached.expiresAt - this.env.now()));
    return next;
  }

  /** The refs of the archive fallbacks the host refused for this album (24 h). */
  private refusedFallbackRefs(albumId: string): Set<string> {
    const rec = this.cache.get<{ refs?: unknown }>(refusedFallbackKey(albumId));
    return new Set(rec && Array.isArray(rec.refs) ? rec.refs.filter((x): x is string => typeof x === "string") : []);
  }

  /**
   * An archive fallback (the host picks the file out of volumes with no member listing) is a guess, not a verified
   * match. When the host refused it (its id is in client.exclude or client.host_refused) it leaves the album's record, its stage and the usenetExtra, and its
   * ref is remembered so a search for the album does not take it back. A verified release is never dropped: its refusal
   * may be transient, and answering it alone is deliberate. Returns the changed record (releases may be empty: the caller
   * answers briefly and writes no negative), or null when nothing was dropped.
   */
  private dropRefusedFallbacks(item: KindItem, albumId: string, cached: CachedAlbumResolution, excluded: Set<string>, hostRefused: Set<string>): CachedAlbumResolution | null {
    const guesses = [...cached.releases, ...(cached.usenetExtra ? [cached.usenetExtra] : [])].filter((r) => r.isArchiveFallback);
    if (guesses.length === 0) return null;
    const refused = new Set([...excluded, ...hostRefused]);
    if (refused.size === 0) return null;
    const gone = guesses.filter((r) => isReleaseExcluded(refused, r.releaseId, r.candidate, r === cached.usenetExtra ? cached.releases.length : cached.releases.indexOf(r)));
    if (gone.length === 0) return null;
    const goneIds = new Set(gone.map((r) => r.releaseId));
    const keep = (r: VerifiedAlbumRelease) => !goneIds.has(r.releaseId);
    const refs = [...this.refusedFallbackRefs(albumId), ...gone.map((r) => r.releaseId)].slice(-MAX_REJECTED_PER_TRACK * 2);
    this.cache.set(refusedFallbackKey(albumId), { refs }, REJECTED_TTL_MS);
    const releases = cached.releases.filter(keep);
    const usenetExtra = cached.usenetExtra && keep(cached.usenetExtra) ? cached.usenetExtra : undefined;
    const stage = this.cache.get<ResolveStage>(this.stageKeyOf(albumId));
    if (stage) {
      this.cache.set(
        this.stageKeyOf(albumId),
        { ...stage, archiveFallbacks: (stage.archiveFallbacks || []).filter(keep), earlierReleases: stage.earlierReleases?.filter(keep) },
        STAGE_CACHE_TTL_MS
      );
    }
    this.env.log("debug", `resolve: ${item.id} the host refused an archive fallback guess (${gone.map((r) => String(r.candidate?.title || r.releaseId).slice(0, 50)).join(", ")}); dropped from the album record (${releases.length} releases left)`);
    if (releases.length === 0) {
      // No verdict: nothing is written, a later press searches again (without the refused guess).
      this.cache.delete(albumCacheKey(albumId));
      this.cache.delete(this.stageKeyOf(albumId));
      this.cache.delete(this.stageKeyOf(albumId) + "~accepted");
      return { ...cached, releases: [], usenetExtra: undefined };
    }
    const next: CachedAlbumResolution = { ...cached, releases, usenetExtra };
    this.cache.set(albumCacheKey(albumId), next, Math.max(60_000, cached.expiresAt - this.env.now()));
    return next;
  }

  /**
   * The host refused a copy and the exclusion removed every copy of the album's record (see EXCLUDE_FAST_MARK_TTL_MS):
   * answer the other copies already listed, else nothing at once and start the song's search without waiting. The
   * record and its stage are never deleted here, and nothing is resolved inline.
   */
  private excludeFastAnswer(item: KindItem, excluded: Set<string>, albumId: string): KindResolveResponse {
    const others = this.listedOtherCopies(item, excluded, albumId);
    if (others.sources.length > 0) {
      this.env.log("debug", `exclude-fast ${item.id}: ${others.sources.length} other listed copies`);
      this.mutatePlay((p) => { p.via = "other-release"; });
      return this.offerSources(item, others.sources, others.releases, null, albumId);
    }
    // More ranked candidates of the album remain: the listing goes on down the list (the album path's own rules and budgets).
    const next = this.listNextAfterRefusal(item, excluded, albumId);
    if (next) return next;
    // The plugin's own recovery for a refused item (the song's other releases, searched), as a repeat press runs it today,
    // when the call has room: not in a short call (the host's re-ask), whose answer is empty and which starts the search below.
    if (!(this.deadlineMode && this.callDeadlineMs <= EXCLUDE_FAST_DEADLINE_MS)) {
      const other = this.otherCopiesFor(item, excluded);
      if (other.pending) return other.pending;
      if (other.sources.length > 0) {
        this.env.log("debug", `exclude-fast ${item.id}: ${other.sources.length} other copies found by the recovery search`);
        return this.offerSources(item, other.sources, [], null, albumId);
      }
    }
    const markKey = excludeFastKey(albumId, item.id);
    if (typeof this.cache.get<number>(markKey) !== "number") {
      this.cache.set(markKey, this.env.now(), EXCLUDE_FAST_MARK_TTL_MS);
      this.env.log("debug", `exclude-fast ${item.id}: none listed, answering empty, background search started`);
      this.kickOffExcludeSearch(item, albumId, markKey);
    }
    return { sources: [], ttlSec: INCOMPLETE_EMPTY_TTL_SEC };
  }

  /**
   * After a host refusal, with no other copy listed: while the album's record says the shortlist was not used up, the
   * album's search goes on from the candidates not listed yet (a stage built from the record, the refused release held
   * out of the copies counted). A copy found answers; a step that is not finished answers pending; nothing found, a
   * search that gave no verdict or no candidates left returns null (the caller answers as before).
   */
  private listNextAfterRefusal(item: KindItem, excluded: Set<string>, albumId: string): KindResolveResponse | null {
    if (this.settings.listNextAfterRefusal === false || this.backgroundJob) return null;
    const rec = this.cache.get<CachedAlbumResolution>(albumCacheKey(albumId));
    if (!rec || rec.negative || rec.releases.length === 0 || rec.exhausted || rec.searchIncomplete || (rec.resumes || 0) >= MAX_ALBUM_RESUMES) return null;
    const refused = new Set([...excluded, ...this.hostRefusedIds(item).ids]);
    this.refusalResume = refused;
    let step: ReturnType<AlbumResolver["stepResolveAlbum"]>;
    try {
      step = this.stepResolveAlbum(albumId, item, excluded, RESOLVE_STEP_BUDGET_MS, true);
    } finally {
      this.refusalResume = null;
    }
    if (!step.done) {
      this.env.log("debug", `exclude-fast ${item.id}: the host refused a copy; listing the album's next candidate (pending)`);
      return { pending: true, retryInMs: step.retryInMs ?? 250, sources: [] };
    }
    if (step.inconclusive) return null;
    const fresh = this.cache.get<CachedAlbumResolution>(albumCacheKey(albumId));
    if (!fresh || fresh.negative) return null;
    const sources = this.buildTrackSources(item, fresh.releases, excluded, fresh.usenetExtra);
    if (sources.length === 0) return null;
    this.env.log("debug", `exclude-fast ${item.id}: ${sources.length} copies from the album's next candidates`);
    this.mutatePlay((p) => { p.via = "other-release"; });
    return this.offerSources(item, sources, fresh.releases, null, albumId);
  }

  /**
   * Copies of the track already listed beyond the album's record, from the cache only (no search, no key listing):
   * the recording's memo (other releases with the same ISRC), and for a track without an ISRC too the copies the song's
   * own query and the album's stage have verified but not committed (the held record, the stage's verified list, the
   * accepted copies), each by this track's id. Title and duration were matched when those were verified.
   */
  private listedOtherCopies(item: KindItem, excluded: Set<string>, albumId: string): { sources: PlayableSource[]; releases: VerifiedAlbumRelease[] } {
    const hints = (item.hints || {}) as Record<string, unknown>;
    const releases: VerifiedAlbumRelease[] = [];
    const add = (list: VerifiedAlbumRelease[] | undefined) => {
      for (const r of list || []) if (r.tracks?.[item.id] && !releases.some((x) => x.releaseId === r.releaseId)) releases.push(r);
    };
    const recording = recordingOf(String(hints.isrc || ""));
    if (recording) {
      const done = this.cache.get<CachedAlbumResolution>(albumCacheKey(`rec-${recording.slice("isrc:".length)}`));
      if (done && !done.negative) add(releasesForItem(done.releases, item.id));
    }
    const heldKey = `~held:${item.id}`;
    const held = this.cache.get<CachedAlbumResolution>(albumCacheKey(albumId) + heldKey);
    if (held && !held.negative) add(held.releases);
    add(this.cache.get<ResolveStage>(albumStageKey(albumId))?.verified);
    add(this.cache.get<ResolveStage>(albumStageKey(albumId) + heldKey)?.verified);
    add(this.cache.get<AcceptedCopies>(albumStageKey(albumId) + "~accepted")?.verified);
    return { sources: releases.length > 0 ? this.buildTrackSources(item, releases, excluded) : [], releases };
  }

  /** Starts the song's first query on the host without waiting (as kickOffSongQuery); its answer is read from the memo by the next call that searches. */
  private kickOffExcludeSearch(item: KindItem, albumId: string, markKey: string): void {
    const query = this.pendingTrackQueries(item, albumId)[0];
    if (!query) return;
    if (this.cache.get<SearchQueryMemo>(searchMemoKey(albumId, query), { fresh: true })) return;
    const res = this.runMemoizedIndexerSearch(albumId, query, this.settings.newznabCategories, KICKOFF_TIMEOUT_MS, true, undefined, "kick");
    // Refused (an unattended search): not started; the next call starts it.
    if (res.refused) {
      this.cache.delete(markKey);
      return;
    }
    if (res.capped || res.fromCache) return;
    const key = trackQueryKey(albumId, item.id);
    const state = this.cache.get<TrackQueryState>(key) || { tried: [], attempts: {} };
    state.sentAt = { ...(state.sentAt || {}), [query]: this.env.now() - res.ageMs };
    this.cache.set(key, state, TRACK_QUERY_TTL_MS);
  }

  /**
   * The first song query of a cold track is sent in the first call, beside the album search:
   * every indexer is started and nothing is waited for (Soulseek answers seconds after it is
   * asked). The answer is read later from the same memo the song phase uses.
   */
  private kickOffSongQuery(item: KindItem, albumId: string): void {
    if (!this.play || this.play.kicked) return;
    this.mutatePlay((p) => { p.kicked = true; });
    // Written now (the first write of a play): it tells whether the store can keep the play's first-call time at all.
    this.flushPlay();
    const query = this.pendingTrackQueries(item, albumId)[0];
    if (!query) return;
    if (this.cache.get<SearchQueryMemo>(searchMemoKey(albumId, query), { fresh: true })) return;
    const res = this.runMemoizedIndexerSearch(albumId, query, this.settings.newznabCategories, KICKOFF_TIMEOUT_MS, true, undefined, "kick");
    // Refused (an unattended search): not sent as far as the play is concerned; the next call kicks it off again.
    if (res.refused) {
      this.mutatePlay((p) => { p.kicked = false; });
      return;
    }
    // Said only when it was really sent (not when an answer already in the memo was reused).
    if (res.capped || res.fromCache) return;
    const key = trackQueryKey(albumId, item.id);
    const prior = this.cache.get<TrackQueryState>(key);
    // What to put back if a later search of this call is refused (resolve(): nothing of the call stays).
    this.kickUndo = { memoKey: searchMemoKey(albumId, query), trackKey: key, prior: prior ? { ...prior } : null };
    this.songKickKey = searchMemoKey(albumId, query);
    this.songKickAlbum = albumId;
    this.songKickQuery = query;
    const state = prior || { tried: [], attempts: {} };
    state.sentAt = { ...(state.sentAt || {}), [query]: this.env.now() - res.ageMs };
    this.cache.set(key, state, TRACK_QUERY_TTL_MS);
    this.env.log("debug", `resolve: ${item.id} kick-off song query "${query}" sent beside the album search (not waited for)`);
  }

  /**
   * The sources of a search answer that report an error although they answered a search within
   * SOURCE_HEALTH_WINDOW_MS. Sources that answer are remembered as healthy as a side effect.
   */
  private sourcesDown(statuses: Array<{ indexerId?: string; status?: string }>): string[] {
    const stored = this.cache.get<Record<string, number>>(SOURCE_HEALTH_KEY);
    const seen: Record<string, number> = typeof stored === "object" && stored !== null && !Array.isArray(stored) ? stored : {};
    const now = this.env.now();
    let changed = false;
    const down: string[] = [];
    for (const st of statuses) {
      const id = String(st.indexerId || "");
      if (!id) continue;
      if (st.status === "answered") {
        if (!(now - (seen[id] || 0) < SOURCE_HEALTH_REFRESH_MS)) {
          seen[id] = now;
          changed = true;
        }
      } else if (st.status === "error" && now - (seen[id] || 0) < SOURCE_HEALTH_WINDOW_MS) {
        down.push(id);
      }
    }
    if (changed) {
      for (const id of Object.keys(seen)) if (now - seen[id] > SOURCE_HEALTH_WINDOW_MS) delete seen[id];
      this.cache.set(SOURCE_HEALTH_KEY, seen, SOURCE_HEALTH_WINDOW_MS);
    }
    if (down.length > 0) this.cache.set(SOURCE_DOWN_KEY, now, SOURCE_DOWN_MEMO_MS);
    return down;
  }

  /**
   * How long a miss is remembered: as asked, unless a source that normally answers was down in
   * the last minutes; then briefly, because the miss may be the outage's and not the world's.
   */
  private missTtlMs(ttlMs: number): number {
    return this.cache.get<number>(SOURCE_DOWN_KEY) ? Math.min(ttlMs, MISS_TTL_WHILE_DOWN_MS) : ttlMs;
  }

  /**
   * The song queries of a track not yet tried, in order: "artist title" with the catalogue's labels
   * dropped, a short form for a long title, the form without a "part N" tail (see
   * trackQueryVariants), the album's credit beside the track's. What the album search sent is left out.
   */
  private pendingTrackQueries(item: KindItem, albumId: string): string[] {
    const hints = (item.hints || {}) as Record<string, unknown>;
    const trackArtist = String(hints.trackArtistName || item.fields?.artistName || hints.artistName || "").trim();
    const albumArtist = String(hints.artistName || item.fields?.artistName || "").trim();
    const all: string[] = [];
    for (const q of [
      ...trackQueryVariants(trackArtist, item.title),
      ...(albumArtist && normalizeText(albumArtist) !== normalizeText(trackArtist) ? trackQueryVariants(albumArtist, item.title).slice(0, 1) : []),
    ]) {
      if (!all.some((a) => normalizeText(a) === normalizeText(q))) all.push(q);
    }
    const albumTitle = String(hints.albumTitle || item.fields?.albumTitle || "");
    const sentByAlbum = new Set(
      [trackArtist, albumArtist].filter(Boolean).map((a) => normalizeText(`${indexerQueryText(a)} ${indexerQueryText(coreReleaseTitle(albumTitle))}`))
    );
    const state = this.cache.get<TrackQueryState>(trackQueryKey(albumId, item.id));
    return all
      .filter((q) => !sentByAlbum.has(normalizeText(q)) && !(state?.tried || []).includes(q))
      .slice(0, 4);
  }

  /**
   * Notes what a song query's answer was. A query is "tried" (the next one may start) when its
   * answer is complete or lists something, or when it is still empty and unfinished after
   * SONG_QUERY_NEXT_AFTER_MS; it is read again for what slow sources add until SEARCH_WATCH_MS.
   */
  private markTrackQuery(
    albumId: string,
    itemId: string,
    query: string,
    o: { rawCount: number; incomplete: boolean; ageMs: number; refs: string[] }
  ): void {
    const key = trackQueryKey(albumId, itemId);
    const state = this.cache.get<TrackQueryState>(key) || { tried: [], attempts: {} };
    const now = this.env.now();
    state.attempts[query] = (state.attempts[query] || 0) + 1;
    state.sentAt = state.sentAt || {};
    if (!state.sentAt[query]) state.sentAt[query] = now - o.ageMs;
    state.seen = state.seen || {};
    state.seen[query] = Math.max(state.seen[query] || 0, o.rawCount);
    state.done = state.done || {};
    if (!o.incomplete) state.done[query] = true;
    const final = !o.incomplete || o.rawCount > 0 || now - state.sentAt[query] >= SONG_QUERY_NEXT_AFTER_MS;
    if (final && !state.tried.includes(query)) state.tried.push(query);
    if (o.refs.length > 0) state.probed = [...(state.probed || []), ...o.refs.filter((r) => !(state.probed || []).includes(r))].slice(-60);
    this.cache.set(key, state, TRACK_QUERY_TTL_MS);
  }

  /** Song queries already tried whose search the host has not finished: read again while they are young. */
  private watchedTrackQueries(itemId: string, albumId: string): string[] {
    const state = this.cache.get<TrackQueryState>(trackQueryKey(albumId, itemId));
    if (!state?.sentAt) return [];
    const now = this.env.now();
    return state.tried.filter((q) => !state.done?.[q] && state.sentAt![q] !== undefined && now - state.sentAt![q] < SEARCH_WATCH_MS);
  }

  /** Folder words and disc of the wanted track's file in a release already verified (box sets), when known. */
  private placeHintOf(item: KindItem, rec: CachedAlbumResolution | null): { folderWords: string[]; disc: number } | undefined {
    if (!rec || rec.negative) return undefined;
    for (const r of rec.releases) {
      const path = r.tracks[item.id]?.file || r.tracks[item.id]?.fileHint;
      if (!path) continue;
      const parts = path.replace(/\\/g, "/").split("/");
      if (parts.length < 2) continue;
      const folder = parts[parts.length - 2].replace(/^\s*(?:19|20)\d\d\s*[-.]?\s*/, "");
      const words = normalizeTitleKey(folder).split(" ").filter((w) => w.length >= 2 && !/^(?:cd|disc|disk)\d*$/.test(w) && !/^\d+$/.test(w));
      const disc = parseTrackFilename(path).disc ?? 0;
      if (words.length >= 2 || disc > 0) return { folderWords: words, disc };
    }
    return undefined;
  }

  /**
   * A repeat with nothing new and the album's search used up: the song's queries run (one per call,
   * see missOnAlbum) and what they list joins the album's record; the sources known before are in
   * the answer whatever happens, new ones first.
   */
  private songPhaseKeepingKnown(
    item: KindItem,
    excluded: Set<string>,
    albumId: string,
    known: { sources: PlayableSource[]; releases: VerifiedAlbumRelease[]; again: { refused: Set<string>; offered: string[] } | null }
  ): KindResolveResponse {
    const answer = (sources: PlayableSource[], releases: VerifiedAlbumRelease[]) => {
      const all = [...sources, ...known.sources.filter((k) => !sources.some((b) => b.id === k.id))];
      return this.offerSources(item, all, releases, known.again, albumId, excluded);
    };
    const inFlight = this.cache.get<ResolveStage>(albumStageKey(albumId));
    const next = inFlight?.trackPhase ? "" : this.pendingTrackQueries(item, albumId)[0];
    if (!inFlight?.trackPhase && !next) return answer([], known.releases);
    const step = this.stepResolveAlbum(albumId, item, excluded, RESOLVE_STEP_BUDGET_MS, true, next || undefined);
    if (!step.done) return answer([], known.releases);
    const fresh = this.cache.get<CachedAlbumResolution>(albumCacheKey(albumId));
    if (!fresh || fresh.negative) return answer([], known.releases);
    return answer(this.buildTrackSources(item, fresh.releases, excluded, fresh.usenetExtra), fresh.releases);
  }

  /** The held song stage has an accepted copy whose usenet_check was put off: run it now. An answer when the play may serve it. */
  private checkHeldSongCopy(item: KindItem, excluded: Set<string>, albumId: string): KindResolveResponse | null {
    const heldKey = `~held:${item.id}`;
    const heldStage = this.cache.get<ResolveStage>(albumStageKey(albumId) + heldKey);
    if (!heldStage?.listed || heldStage.nextIdx >= heldStage.preRanked.length) return null;
    const prevKey = this.holdKey;
    const prevHold = this.songHoldActive;
    this.holdKey = heldKey;
    this.songHoldActive = true;
    this.heldRecordKey = albumCacheKey(albumId) + heldKey;
    let step: ReturnType<AlbumResolver["stepResolveAlbum"]>;
    try {
      step = this.stepResolveAlbum(albumId, item, excluded, RESOLVE_STEP_BUDGET_MS, true);
    } finally {
      this.holdKey = prevKey;
      this.songHoldActive = prevHold;
      this.heldRecordKey = "";
    }
    // Finished or not, missOnAlbum promotes and serves what the play may answer from (the song gate is its own setting).
    if (!step.done) return null;
    const r = this.missOnAlbum(item, excluded, albumId, INCOMPLETE_EMPTY_TTL_SEC, true);
    return r.sources.length > 0 ? r : null;
  }

  /**
   * The album's own search gave nothing that serves this song (or has no verdict yet): the song
   * itself is searched for ("artist title"). The searches run side by side on the host: a song
   * query is sent once the one before it has answered or is SONG_QUERY_NEXT_AFTER_MS old, one
   * already sent is read again on every call (a slow source adds to it), and from
   * RECORDING_START_AFTER_MS on the song's other releases are looked at too. What is found is
   * listed like any release and added to the album's record. The answer is pending while any of it
   * runs; "nothing" only when every query is tried and the other releases are done.
   */
  /** How long a play's first album search may wait for its first answer: the firstSearchWaitMs setting, never past the point a listing can still start in this call, never under FAST_SEARCH_WAIT_MS. */
  private firstSearchWaitMs(): number {
    const set = this.settings.firstSearchWaitMs ?? 3000;
    return Math.max(FAST_SEARCH_WAIT_MS, Math.min(set, FIRST_WAIT_CALL_LIMIT_MS - (this.env.now() - this.callAt) - FIRST_WAIT_LISTING_ROOM_MS));
  }

  private missOnAlbum(item: KindItem, excluded: Set<string>, albumId: string, emptyTtlSec: number, noMemory: boolean, ranSearchThisCall = false): KindResolveResponse {
    const pending = (retryInMs = PENDING_RETRY_MS): KindResolveResponse => ({ pending: true, retryInMs, sources: [] });
    // Measured from the start of the whole call (the album search before this may have used most of it).
    const budgetLeft = () => (this.pcfYield && !this.tooLateFor(PLUGIN_FALLBACK_WORST_MS)) || this.env.now() - this.callAt < CALL_SOFT_BUDGET_MS;
    // The album has no verdict yet (`noMemory`: its search is unfinished): the song's own query and the
    // song's other releases are worked on at once (their candidates are listed meanwhile), but may not
    // answer until it has one, or until the album stage has run ALBUM_VERDICT_WAIT_MS (songMayAnswer).
    // What the song's query verifies meanwhile is kept under its own keys ("~held"), never in the album's
    // record, and is promoted into it when the play may answer. This keeps a single file from one peer
    // from winning over a whole album that is seconds from being verified, and has the work done by the
    // time the gate opens.
    const heldKey = `~held:${item.id}`;
    const heldStage = this.cache.get<ResolveStage>(albumStageKey(albumId) + heldKey);
    const useHold = noMemory || Boolean(heldStage) || Boolean(this.cache.get<CachedAlbumResolution>(albumCacheKey(albumId) + heldKey));
    const withHold = <T,>(fn: () => T): T => {
      const prev = this.holdKey;
      this.holdKey = useHold ? heldKey : "";
      try {
        return fn();
      } finally {
        this.holdKey = prev;
      }
    };
    /** The held record into the album's, when the play may answer from it. */
    const promote = (): boolean => {
      if (!useHold || !this.songMayAnswer()) return false;
      const held = this.cache.get<CachedAlbumResolution>(albumCacheKey(albumId) + heldKey);
      if (!held) return false;
      if (!held.negative && held.releases.length > 0) {
        const real = this.cache.get<CachedAlbumResolution>(albumCacheKey(albumId));
        const base = real && !real.negative ? real : held;
        const releases = [...(real && !real.negative ? real.releases : [])];
        for (const r of held.releases) if (!releases.some((x) => x.releaseId === r.releaseId)) releases.push(r);
        const merged: CachedAlbumResolution = { ...base, releases: releases.slice(0, MAX_CACHED_RELEASES), negative: false, expiresAt: Math.max(held.expiresAt, base.expiresAt) };
        this.cache.set(albumCacheKey(albumId), merged, Math.max(60_000, merged.expiresAt - this.env.now()));
      }
      this.cache.delete(albumCacheKey(albumId) + heldKey);
      return true;
    };
    const answered = (): KindResolveResponse | null => {
      promote();
      if (useHold && !this.songMayAnswer()) {
        const held = this.cache.get<CachedAlbumResolution>(albumCacheKey(albumId) + heldKey);
        if (held && !held.negative && held.releases.length > 0) this.mutatePlay((p) => { p.sg = Math.max(0, this.env.now() - p.first); });
        return null;
      }
      const fresh = this.cache.get<CachedAlbumResolution>(albumCacheKey(albumId));
      const sources = fresh && !fresh.negative ? this.buildTrackSources(item, fresh.releases, excluded, fresh.usenetExtra) : [];
      if (!fresh || sources.length === 0) return null;
      this.mutatePlay((p) => { p.via = "song-query"; });
      return this.offerSources(item, sources, fresh.releases, this.repeatOf(item, excluded), albumId);
    };
    const stateOf = () => this.cache.get<TrackQueryState>(trackQueryKey(albumId, item.id));
    const prevMode = this.sendMode;
    this.sendMode = "short";
    this.songHoldActive = noMemory;
    this.heldRecordKey = albumCacheKey(albumId) + heldKey;
    try {
      // A song query whose candidates are being probed (held, or not): finish that first.
      const realStage = this.cache.get<ResolveStage>(albumStageKey(albumId));
      if (heldStage || realStage?.trackPhase) {
        const step = heldStage ? withHold(() => this.stepResolveAlbum(albumId, item, excluded, RESOLVE_STEP_BUDGET_MS, true)) : this.stepResolveAlbum(albumId, item, excluded, RESOLVE_STEP_BUDGET_MS, true);
        if (!step.done) return pending(step.retryInMs ?? 250);
        const r = answered();
        if (r) return r;
      } else if (useHold) {
        // A record held earlier, the gate open now.
        if (promote()) {
          const r = answered();
          if (r) return r;
        }
      }
      let waiting = false;
      // The other releases are looked at once, in the call that first has time for them, before the song
      // query is read again (that read can wait): their first query is sent about 3 s into the play.
      let recResult: KindResolveResponse | null = null;
      const runRecording = (): KindResolveResponse => {
        if (recResult) return recResult;
        // Ahead of the album's verdict the other releases are searched but what they find is held back.
        this.holdSources = useHold && !this.songMayAnswer();
        try {
          recResult = this.resolveRecording(item, excluded, emptyTtlSec, noMemory);
        } finally {
          this.holdSources = false;
        }
        return recResult;
      };
      // The album's first search is only late (see albumSearchLateUntil): the recording stage waits for its answer.
      const searchLate = this.env.now() < this.albumSearchLateUntil;
      if (!searchLate && !this.play?.recEmptyTtlSec && this.env.now() - (this.play?.first ?? this.callAt) >= RECORDING_START_AFTER_MS && budgetLeft() && !this.play?.recStarted) {
        this.mutatePlay((p) => { p.recStarted = true; });
        const rec = runRecording();
        if (rec.sources.length > 0) return rec;
      }
      // The album search ran in this very call: its song query was only just sent, it is read on the next call.
      if (!ranSearchThisCall) {
        // Queries already tried that are still unfinished on the host: read for what slow sources add.
        for (const q of this.watchedTrackQueries(item.id, albumId)) {
          if (!budgetLeft()) break;
          const step = withHold(() => this.stepResolveAlbum(albumId, item, excluded, RESOLVE_STEP_BUDGET_MS, true, q));
          if (!step.done && !step.deferred) return pending(step.retryInMs ?? 250);
          const r = answered();
          if (r) return r;
        }
        for (const q of this.pendingTrackQueries(item, albumId)) {
          if (!budgetLeft()) {
            waiting = true;
            break;
          }
          const step = withHold(() => this.stepResolveAlbum(albumId, item, excluded, RESOLVE_STEP_BUDGET_MS, true, q));
          if (!step.done) {
            if (!step.deferred) return pending(step.retryInMs ?? 250);
            waiting = true;
            break;
          }
          const r = answered();
          if (r) return r;
          if (!stateOf()?.tried.includes(q)) {
            waiting = true;
            break;
          }
        }
      } else {
        waiting = this.pendingTrackQueries(item, albumId).length > 0;
      }

      // The host refused a search (unattended): no verdict; resolve() answers preparing.
      if (this.searchRefused) return pending(REFUSED_RETRY_MS);
      // The play used its 24 searches: what was refused is unknown, not a miss. Nothing is remembered.
      if (this.searchCapped) return { sources: [], ttlSec: INCOMPLETE_EMPTY_TTL_SEC };

      // The song's other releases: from the moment every song query is tried, or early (the slow
      // source answers seconds after it is asked, so waiting for the song queries first costs the play).
      const songsOver = !waiting && this.pendingTrackQueries(item, albumId).length === 0;
      const ended = this.play?.recEmptyTtlSec;
      if (ended !== undefined) return waiting ? pending() : { sources: [], ttlSec: ended };
      const playAge = this.env.now() - (this.play?.first ?? this.env.now());
      if (!searchLate && (songsOver || (playAge >= RECORDING_START_AFTER_MS && budgetLeft()))) {
        const rec = runRecording();
        if (rec.sources.length > 0 || rec.pending) return rec;
        if (!waiting && !(useHold && !this.songMayAnswer())) {
          this.env.log("debug", `resolve: ${item.id} "${item.title}" not on the album's releases and every song query was tried; the song's other releases were looked at`);
          return rec;
        }
      }
      return pending();
    } finally {
      this.sendMode = prevMode;
      this.songHoldActive = false;
      this.heldRecordKey = "";
    }
  }

  /**
   * The host opens every source of an answer in order within one call and saves the resolution only
   * when all of them succeed; when one is refused (length off) and a later one plays, it asks again
   * on the next play with nothing excluded. So a request that follows within
   * REPEAT_MIN_GAP_MS..REPEAT_WINDOW_MS of the last answer is a "repeat": it changes only the order
   * (sources not offered before first) and lets the search go on for more. It never removes a source
   * (only `client.exclude` does) and never touches a tolerance.
   */
  private repeatOf(item: KindItem, excluded: Set<string>): { refused: Set<string>; offered: string[] } | null {
    if (excluded.size > 0) return null;
    const rec = this.cache.get<ServedRecord>(servedKey(item.id));
    if (!rec || typeof rec.at !== "number" || !Array.isArray(rec.offered) || !Array.isArray(rec.refused)) return null;
    const age = this.env.now() - rec.at;
    if (age < REPEAT_MIN_GAP_MS || age > REPEAT_WINDOW_MS) return null;
    return { refused: new Set([...rec.refused, ...rec.offered]), offered: rec.offered };
  }

  /** What the host refused for this track as contradicting the answer (24 h): release ids as the host names them and as the plugin forms them. */
  private hostRefusedIds(item: KindItem): { ids: Set<string> } {
    const rec = this.cache.get<RejectedRecord>(hostRefusedKey(item.id));
    if (!rec || typeof rec.at !== "number" || !Array.isArray(rec.ids) || this.env.now() - rec.at > REJECTED_TTL_MS) return { ids: new Set() };
    return { ids: new Set(rec.ids.filter((x) => typeof x === "string")) };
  }

  /**
   * client.host_refused only ever names sources the host refused with ErrPluginAnswer (the content contradicts the answer), so
   * they are remembered per track for 24 h whatever kind of match they were: the ids as sent, the plugin's own ids of the
   * sources they name in the album's record. buildTrackSources then leaves them out.
   */
  private noteHostRefused(item: KindItem, hostRefused: Set<string>, cached: CachedAlbumResolution | null): void {
    const known = this.hostRefusedIds(item);
    const ids = new Set(known.ids);
    for (const id of hostRefused) ids.add(id);
    if (cached) {
      const all = this.buildTrackSources(item, cached.releases, new Set(), cached.usenetExtra, true);
      const kept = new Set(this.buildTrackSources(item, cached.releases, hostRefused, cached.usenetExtra, true).map((s) => s.id));
      for (const s of all) {
        if (kept.has(s.id)) continue;
        ids.add(s.id);
      }
    }
    if (ids.size === known.ids.size) return;
    this.cache.set<RejectedRecord>(
      hostRefusedKey(item.id),
      { ids: [...ids].slice(-MAX_REJECTED_PER_TRACK * 4), at: this.env.now() },
      REJECTED_TTL_MS
    );
  }

  /** The copies of this track the host refused (24 h), as source ids. */
  private rejectedIds(item: KindItem): Set<string> {
    const rec = this.cache.get<RejectedRecord>(rejectedKey(item.id));
    if (!rec || typeof rec.at !== "number" || !Array.isArray(rec.ids)) return new Set();
    if (this.env.now() - rec.at > REJECTED_TTL_MS) return new Set();
    return new Set(rec.ids.filter((x) => typeof x === "string"));
  }

  private isRejected(rejected: Set<string>, s: PlayableSource, item?: KindItem): boolean {
    if (rejected.size === 0) return false;
    if (isReleaseExcluded(rejected, s.id, s.release?.candidate)) return true;
    // Another release serving the very file the host refused is the same wrong audio again.
    const key = item ? fileKeyOf(s) : "";
    return key !== "" && this.rejectedFiles(item as KindItem).has(key);
  }

  /** The files (name and size) of the copies the host refused for this track. */
  private rejectedFiles(item: KindItem): Set<string> {
    const rec = this.cache.get<RejectedRecord>(rejectedKey(item.id));
    if (!rec || typeof rec.at !== "number" || this.env.now() - rec.at > REJECTED_TTL_MS || !Array.isArray(rec.files)) return new Set();
    return new Set(rec.files.filter((x) => typeof x === "string"));
  }

  /** Rejected copies after the others, each group in its order; never drops one. */
  private demoteRejected(item: KindItem, sources: PlayableSource[]): PlayableSource[] {
    if (sources.length < 2) return sources;
    const rej = this.rejectedIds(item);
    if (rej.size === 0) return sources;
    const good = sources.filter((s) => !this.isRejected(rej, s, item));
    if (good.length === 0 || good.length === sources.length) return sources;
    return [...good, ...sources.filter((s) => this.isRejected(rej, s, item))];
  }

  /**
   * The host saves a resolution only when what it opened plays, and a plain press asks the plugin
   * again only after it refused (length off and the like). So a repeat of an answer that offered
   * one source, with that source still on offer, means that copy was refused: it is remembered per
   * track and offered last (see demoteRejected). An answer of several sources says nothing about
   * which one failed.
   */
  private noteRejected(item: KindItem, again: { refused: Set<string>; offered: string[] } | null, sources: PlayableSource[]): void {
    if (!again || again.offered.length !== 1) return;
    const id = again.offered[0];
    if (!sources.some((s) => s.id === id)) return;
    const known = [...this.rejectedIds(item)];
    // Already the newest: no rewrite on every poll of the same play.
    if (known[known.length - 1] === id) return;
    const ids = known.filter((x) => x !== id);
    ids.push(id);
    const fileKey = fileKeyOf(sources.find((s) => s.id === id));
    const files = [...this.rejectedFiles(item)].filter((x) => x !== fileKey);
    if (fileKey) files.push(fileKey);
    this.cache.set<RejectedRecord>(
      rejectedKey(item.id),
      { ids: ids.slice(-MAX_REJECTED_PER_TRACK), files: files.slice(-MAX_REJECTED_PER_TRACK), at: this.env.now() },
      REJECTED_TTL_MS
    );
  }

  /**
   * The song's other releases, searched for a copy to put before the refused ones. A pending answer
   * only while that search runs; a search that ends without a copy is not started again for
   * FRESH_SEARCH_TTL_MS (the refused copy is answered alone meanwhile).
   */
  private otherCopiesFor(item: KindItem, alsoExcluded?: Set<string>): { sources: PlayableSource[]; pending?: KindResolveResponse } {
    const guard = freshSearchKey(`rej:${item.id}`);
    if (this.cache.get<number>(guard)) return { sources: [] };
    if (this.env.now() - this.callAt >= CALL_SOFT_BUDGET_MS) return { sources: [] };
    // The refused copies are excluded: the recording's memo may hold the very release the host refused.
    const res = this.resolveRecording(item, alsoExcluded && alsoExcluded.size > 0 ? new Set([...this.rejectedIds(item), ...alsoExcluded]) : this.rejectedIds(item), NEGATIVE_RESPONSE_EMPTY_TTL_SEC);
    if (res.pending) return { sources: [], pending: res };
    if (res.sources.length > 0) return { sources: res.sources };
    // No verdict (MusicBrainz gave no answer, the play's searches used up, a search refused): asked again on a later press.
    if (this.searchRefused || this.searchCapped || (res.ttlSec ?? 0) <= INCOMPLETE_EMPTY_TTL_SEC) return { sources: [] };
    this.cache.set(guard, 1, FRESH_SEARCH_TTL_MS);
    this.env.log("debug", `rejected-copy ${item.id} "${item.title}": no other copy found; ${this.hostRefusedIds(item).ids.size > 0 ? "the host refused it for contradicting the answer, so nothing is answered" : "the refused one is answered alone"}`);
    return { sources: [] };
  }

  /**
   * The answer for a track that has sources: all of them, always with their tolerance. On a repeat
   * the ones not offered before come first, then the earlier ones in the order they were offered in.
   * One debug line per source says what was offered.
   */
  private offerSources(
    item: KindItem,
    sources: PlayableSource[],
    releases: VerifiedAlbumRelease[],
    again: { refused: Set<string>; offered: string[] } | null,
    albumId: string,
    /** The exclusions of the request; given only where the answer may go looking for another copy (see otherCopiesFor). */
    excluded?: Set<string>
  ): KindResolveResponse {
    // Noted before the order is made: this very answer must already put the copy last.
    this.noteRejected(item, again, sources);
    let out = sources;
    let refused: string[] = [];
    if (again) {
      refused = [...again.refused];
      const rank = (id: string) => again.offered.indexOf(id);
      const fresh = sources.filter((s) => !again.refused.has(s.id));
      const before = sources.filter((s) => again.refused.has(s.id)).sort((x, y) => (rank(x.id) < 0 ? 1e9 : rank(x.id)) - (rank(y.id) < 0 ? 1e9 : rank(y.id)));
      out = [...fresh, ...before];
    }
    out = this.demoteRejected(item, out);
    // Every copy there is was refused by the host: the song's other releases are looked at, and a copy found there leads.
    const rej = this.rejectedIds(item);
    if (excluded && excluded.size === 0 && out.length > 0 && out.every((s) => this.isRejected(rej, s, item))) {
      const other = this.otherCopiesFor(item);
      if (other.pending) return other.pending;
      if (other.sources.length > 0) out = [...other.sources, ...out.filter((o) => !other.sources.some((a) => a.id === o.id))];
    }
    // lossyUpgrade on: a verified whole lossless copy of this track leads ahead of the lossy ones (the host swaps a provisional winner
    // only when the lead is not provisional); the lossy copy stays next for failover. Off: the order is untouched.
    if (this.settings.lossyUpgrade === "on" && this.settings.qualityPreference !== "high_bitrate" && out.length > 1) {
      const promotable = (src: PlayableSource): boolean => {
        const r = releases.find((x) => x.releaseId === src.id);
        if (!r || (r.qualityTier !== "flac" && r.qualityTier !== "flac24")) return false;
        if (r.sourceKind === "usenet" && !r.checkedOk) return false;
        if (r.partial || r.isArchiveFallback || r.isUnconfirmedDebridFallback || !r.tracks?.[item.id] || r.tracks[item.id].isArchiveMember) return false;
        if (again?.refused.has(src.id) || this.isRejected(rej, src, item)) return false;
        return true;
      };
      const up = out.filter(promotable);
      if (up.length > 0 && up.length < out.length) out = [...up, ...out.filter((x) => !up.includes(x))];
    }
    // The same cut on every call: what was not offered before first, then the earlier answer in its order.
    out = out.slice(0, MAX_SOURCES_PER_TRACK);
    // lossyUpgrade on: each lossy source says so (copies, so a record's own objects stay as they were). Off: not one key is added.
    const mark = this.provisionalMarks(item, out, releases, albumId);
    if (mark) out = out.map((s, i) => (mark.flags[i] ? { ...s, provisional: true } : s));
    this.cache.set<ServedRecord>(servedKey(item.id), {
      at: this.env.now(),
      offered: out.map((s) => s.id),
      refused,
    }, SERVED_TTL_MS);
    if (rej.size > 0 && out.length > 1) {
      for (const s of out) {
        if (this.isRejected(rej, s, item)) this.env.log("debug", `rejected-copy ${item.id} "${String(s.release?.candidate?.title || s.id).slice(0, 50)}" demoted (n=${rej.size})`);
      }
    }
    const tag = again ? "repeat" : "first";
    out.forEach((s, i) => {
      const rel = s.release;
      this.env.log(
        "debug",
        `serve ${item.id} #${i + 1} (${tag}) "${String(rel?.candidate?.title || s.id).slice(0, 50)}" file="${String(rel?.fileHint || rel?.file || rel?.track?.title || "").slice(-50)}" dur=${s.durationSec ?? "?"}s tol=${s.durationToleranceSec ?? "none"}`
      );
    });
    if (mark && mark.flags.some(Boolean)) this.env.log("debug", `provisional ${item.id} lead=${mark.leadTier} tries=${mark.tries}/${this.settings.lossyUpgradeTries ?? 4}`);
    // Evidence for the next occurrence: why a record holds only plugin copies, why a re-ask answered one source. Debug only; no secrets.
    // Only for a one-source answer: it reads the album's record, which an answer of several sources does not (pinned by a P1 test).
    if (out.length <= 1) {
      const rec = this.cache.get<CachedAlbumResolution>(this.recordKeyOf(albumId));
      const kinds = out.map((s) => releases.find((r) => r.releaseId === s.id)?.sourceKind ?? "?").join(",");
      this.env.log(
        "debug",
        `offer ${item.id} (${tag}): answer carries ${out.length} source(s) kinds=[${kinds}] record copies=${releases.length} usenet copies=${releases.filter((r) => r.sourceKind === "usenet").length} usenetExtra=${Boolean(rec?.usenetExtra)} upgradeQueue=${rec?.upgradeQueue?.length ?? 0} exhausted=${rec ? Boolean(rec.exhausted) : "?"} resumes=${rec?.resumes ?? 0}/${MAX_ALBUM_RESUMES} upgradeAt=${rec?.upgradeAt ? (rec.upgradeAt <= this.env.now() ? "due" : "later") : "none"} refused=${refused.length} rejected=${rej.size}`
      );
    }
    return { sources: out, ttlSec: 3600 };
  }

  /** The album's upgrade tries (KV `upg:<albumId>`): how many upgrade tries it has had and when the last one was noted. */
  upgradeState(albumId: string): { tries: number; at: number } {
    const st = this.cache.get<{ tries: number; at: number }>(UPGRADE_TRIES_PREFIX + albumId);
    const tries = Number(st?.tries);
    return { tries: Number.isFinite(tries) && tries > 0 ? Math.floor(tries) : 0, at: Number(st?.at) || 0 };
  }

  /** One more upgrade try for the album, kept for 2 hours from now. Returns the count. */
  noteUpgradeTry(albumId: string): number {
    const tries = this.upgradeState(albumId).tries + 1;
    this.cache.set(UPGRADE_TRIES_PREFIX + albumId, { tries, at: this.env.now() }, UPGRADE_TRIES_TTL_MS);
    return tries;
  }

  /**
   * lossyUpgrade: which of the answer's sources are provisional. A source is when its own tier (the release it came from;
   * its mime when no release is known) is not flac/flac24 and all of these hold: the setting is on, qualityPreference is not
   * lossless_only, the album has tries left, and its record is not exhausted without a queue left. A lossless source never is.
   * Null with the setting off: nothing is read or written.
   */
  private provisionalMarks(item: KindItem, out: PlayableSource[], releases: VerifiedAlbumRelease[], albumId: string): { flags: boolean[]; leadTier: string; tries: number } | null {
    if (this.settings.lossyUpgrade !== "on" || out.length === 0 || this.askNoMarks) return null;
    const tierOf = (s: PlayableSource): string => releases.find((r) => r.releaseId === s.id)?.qualityTier ?? (/flac/i.test(s.mime || "") ? "flac" : "lossy");
    // ALAC/WAV (tier "lossless") are final copies, not provisional; only truly lossy tiers are.
    const lossless = (t: string) => t === "flac" || t === "flac24" || t === "lossless";
    const tiers = out.map(tierOf);
    const tries = this.upgradeState(albumId).tries;
    const rec = this.cache.get<CachedAlbumResolution>(albumCacheKey(albumId));
    const done = !!rec?.exhausted && !(rec.upgradeQueue && rec.upgradeQueue.length > 0);
    const qp = this.settings.qualityPreference;
    const on = qp !== "lossless_only" && qp !== "high_bitrate" && tries < (this.settings.lossyUpgradeTries ?? 4) && !done;
    return { flags: tiers.map((t) => on && !lossless(t)), leadTier: tiers[0], tries };
  }

  /**
   * One song whose album gave no playable copy of it: find it on another release that carries
   * the same recording (by ISRC: a single, an EP, another edition, a compilation), one release per
   * slice through the same staged album resolver, and remember the answer per recording so every
   * album holding that song plays it. Without an ISRC the album's answer stands. `noMemory`: the
   * album's own search was not finished, so no "nothing for this recording" is written.
   */
  private resolveRecording(item: KindItem, excluded: Set<string>, emptyTtlSec: number, noMemory = false): KindResolveResponse {
    const hints = (item.hints || {}) as Record<string, unknown>;
    // The recording stage is over for this play: the rest of the play does not go through it again.
    const ended = (ttlSec: number): KindResolveResponse => {
      this.mutatePlay((p) => { p.recEmptyTtlSec = ttlSec; });
      return { sources: [], ttlSec };
    };
    const recording = recordingOf(String(hints.isrc || ""));
    if (!recording) {
      this.env.log("debug", `resolve-recording: ${item.id} "${item.title}" stops: no valid ISRC (${String(hints.isrc || "none").slice(0, 16)})`);
      return ended(emptyTtlSec);
    }
    const isrc = recording.slice("isrc:".length);
    const recId = `rec-${isrc}`;
    const done = this.cachedAlbum(recId);
    if (done) {
      if (done.negative) {
        this.env.log("debug", `resolve-recording: ${recording} stops: remembered as having no other release with a copy`);
        return ended(Math.min(emptyTtlSec, this.negativeResponseTtlSec(done)));
      }
      const doneReleases = releasesForItem(done.releases, item.id);
      const sources = this.buildTrackSources(item, doneReleases, excluded);
      if (sources.length > 0 && this.holdSources) return { pending: true, retryInMs: PENDING_RETRY_MS, sources: [] };
      if (sources.length > 0) this.mutatePlay((p) => { p.via = "other-release"; });
      if (sources.length > 0) return this.offerSources(item, sources, doneReleases, this.repeatOf(item, excluded), String(item.parentId || ""));
      if (excluded.size === 0 || done.excludedSig === excludedSigOf(excluded)) {
        this.env.log("debug", `resolve-recording: ${recording} stops: the releases found do not serve ${item.id}${excluded.size > 0 ? " outside the exclusions" : ""}`);
        return ended(emptyTtlSec);
      }
      this.cache.delete(albumCacheKey(recId));
    }
    let plan = this.cache.get<RecordingPlan>(recordingPlanKey(isrc));
    if (!plan) {
      // The setting is off: no lookup is made, so no slot is spent on one and nothing is waited for.
      if (!this.settings.enrichMusicBrainz) {
        this.env.log("debug", `resolve-recording: ${recording} stops: MusicBrainz is switched off`);
        return ended(emptyTtlSec);
      }
      // The MusicBrainz fetch may take 3.5 s: it starts only in a call that has time for it.
      const mbCached = this.cache.get(`mb:isrc:${isrc.toUpperCase()}`) !== null;
      if (!mbCached && !this.canStart("long", MB_LOOKUP_WORST_MS)) {
        this.logOnce(`rec_late:${isrc}`, `resolve-recording: ${recording} MusicBrainz lookup left for the next call (this one has used ${this.env.now() - this.callAt}ms)`);
        return { pending: true, retryInMs: 250, sources: [] };
      }
      const mbAt = mbCached ? 0 : this.beginBlocking("long", `mb ${isrc}`, true);
      let looked: ReturnType<MusicCatalog["recordingReleases"]>;
      try {
        looked = this.catalog.recordingReleases(isrc);
      } finally {
        if (!mbCached) this.endBlocking(mbAt);
      }
      if (looked.status === "busy") {
        this.logOnce(`rec_busy:${isrc}`, `resolve-recording: ${recording} waits: MusicBrainz is busy`);
        return { pending: true, retryInMs: 1200, sources: [] };
      }
      // MusicBrainz gave no answer (5xx, network, timeout, bad body): without its releases there
      // is nothing to search, but that is not "no such recording": nothing is remembered.
      if (looked.status === "failed") {
        this.env.log("debug", `resolve-recording: ${recording} stops: MusicBrainz gave no answer (nothing remembered)`);
        return { sources: [], ttlSec: 30 };
      }
      const candidates = looked.status === "ok" ? pickRecordingReleases(looked.releases, String(hints.albumTitle || "")) : [];
      if (candidates.length === 0) {
        this.env.log("debug", `resolve-recording: ${recording} stops: no other release of the recording to search (${looked.status === "ok" ? `${looked.releases.length} known, own title and duplicates left out` : looked.status})${noMemory ? "" : "; remembered"}`);
        if (!noMemory) this.rememberRecordingMiss(recId);
        return ended(emptyTtlSec);
      }
      plan = { candidates, idx: 0, startedAt: this.env.now() };
      this.cache.set(recordingPlanKey(isrc), plan, ALBUM_CACHE_TTL_MS);
    } else if (plan.startedAt === undefined) {
      plan.startedAt = this.env.now();
      this.cache.set(recordingPlanKey(isrc), plan, ALBUM_CACHE_TTL_MS);
    }
    const cand = plan.candidates[plan.idx];
    const synthId = `${recId}-${plan.idx}`;
    if (!this.cache.get<CanonicalAlbum>(`album_v2:${synthId}`)) {
      this.cache.set(`album_v2:${synthId}`, this.recordingAlbum(synthId, item, cand), ALBUM_CACHE_TTL_MS);
      // Said once per release tried, not on every poll: Ether keeps a plugin's last 200 lines,
      // and a waiting app polls several times a second.
      this.env.log("info", `resolve-recording: ${recording} "${item.title}" try ${plan.idx + 1}/${plan.candidates.length} "${cand.artistName} - ${cand.title}" (${cand.releaseType})`);
    }
    const prevMode = this.sendMode;
    this.sendMode = "short";
    let step: ReturnType<AlbumResolver["stepResolveAlbum"]>;
    try {
      step = this.stepResolveAlbum(synthId, item, excluded, RESOLVE_STEP_BUDGET_MS, true);
    } finally {
      this.sendMode = prevMode;
    }
    if (this.searchCapped) return { sources: [], ttlSec: INCOMPLETE_EMPTY_TTL_SEC };
    let unfinished = false;
    if (!step.done) {
      // A release whose search is still unfinished is waited for a while (a slow source answers
      // seconds after it is asked), then the next release is tried; this one is not remembered as a miss.
      // Only after a read that has just found it unfinished (a call that merely waited out the dedup guard has not looked).
      if (step.unsettled && this.env.now() - (plan.startedAt ?? this.env.now()) >= RECORDING_RELEASE_WAIT_MS) {
        unfinished = true;
        this.env.log("debug", `resolve-recording: ${recording} release ${plan.idx + 1} still unfinished after ${RECORDING_RELEASE_WAIT_MS}ms; trying the next`);
      } else {
        return { pending: true, retryInMs: step.retryInMs ?? 250, sources: [] };
      }
    } else if (step.inconclusive) {
      unfinished = true;
      this.env.log("debug", `resolve-recording: ${recording} release ${plan.idx + 1}: the search stayed unfinished; trying the next`);
    }
    const fresh = this.cache.get<CachedAlbumResolution>(albumCacheKey(synthId));
    if (fresh && !fresh.negative && fresh.releases.length > 0) {
      this.cache.set(albumCacheKey(recId), fresh, ALBUM_CACHE_TTL_MS);
      this.cache.delete(recordingPlanKey(isrc));
      const freshReleases = releasesForItem(fresh.releases, item.id);
      const sources = this.buildTrackSources(item, freshReleases, excluded);
      if (sources.length > 0 && this.holdSources) return { pending: true, retryInMs: PENDING_RETRY_MS, sources: [] };
      if (sources.length > 0) {
        this.mutatePlay((p) => { p.via = "other-release"; });
        return this.offerSources(item, sources, freshReleases, this.repeatOf(item, excluded), String(item.parentId || ""));
      }
    }
    plan.idx++;
    plan.startedAt = this.env.now();
    if (unfinished) {
      plan.unfinished = true;
      noMemory = true;
    }
    if (plan.idx >= plan.candidates.length) {
      this.env.log("debug", `resolve-recording: ${recording} stops: none of ${plan.candidates.length} releases serves "${item.title}"${noMemory || plan.unfinished ? "" : "; remembered"}`);
      this.cache.delete(recordingPlanKey(isrc));
      if (!noMemory && !plan.unfinished) this.rememberRecordingMiss(recId);
      return ended(emptyTtlSec);
    }
    this.cache.set(recordingPlanKey(isrc), plan, ALBUM_CACHE_TTL_MS);
    return { pending: true, retryInMs: 250, sources: [] };
  }

  /** A debug line said once within a short while (a waiting app polls several times a second). */
  private logOnce(key: string, message: string, ttlMs = 15_000): void {
    const k = `logged:${key}`;
    if (this.cache.get<number>(k)) return;
    this.cache.set(k, 1, ttlMs);
    this.env.log("debug", message);
  }

  private rememberRecordingMiss(recId: string): void {
    const now = this.env.now();
    const ttlMs = this.missTtlMs(NEGATIVE_UNMATCHED_CACHE_TTL_MS);
    const record: CachedAlbumResolution = { albumId: recId, resolvedAt: now, expiresAt: now + ttlMs, releases: [], negative: true, completedSearch: true };
    this.cache.set(albumCacheKey(recId), record, ttlMs);
  }

  /** The one-song "album" searched for on another release of its recording. */
  private recordingAlbum(id: string, item: KindItem, cand: RecordingPlan["candidates"][number]): CanonicalAlbum {
    const hints = (item.hints || {}) as Record<string, unknown>;
    const artistName = cand.artistName || String(hints.trackArtistName || hints.artistName || "");
    const fieldFeatured = item.fields?.featuredArtists;
    const featured = Array.from(new Set([
      ...(Array.isArray(fieldFeatured) ? fieldFeatured.map((a) => String(a).trim()) : []),
      ...extractFeaturedFromTitle(item.title),
    ].filter(Boolean)));
    return {
      id,
      deezerAlbumId: 0,
      artistId: `ar-${Number(hints.deezerArtistId) || 0}`,
      deezerArtistId: Number(hints.deezerArtistId) || 0,
      artistName,
      title: cand.title,
      releaseDate: "",
      year: cand.year,
      releaseType: cand.releaseType,
      genres: [],
      label: "",
      fans: 0,
      durationSec: Number(hints.durationSec || 0),
      trackCount: 1,
      discCount: 1,
      coverXL: "",
      coverBig: "",
      curation: [],
      tracks: [{
        id: item.id,
        deezerTrackId: Number(hints.deezerTrackId) || 0,
        title: item.title,
        disc: 1,
        trackNumber: 0,
        durationSec: Number(hints.durationSec || item.fields?.duration || 0),
        explicit: false,
        isrc: String(hints.isrc || "") || undefined,
        // The song's own artist (the library's), not the compilation's or the single's credit.
        artistName: String(hints.trackArtistName || hints.artistName || artistName),
        // A file credited to a featured artist ("Van Morrison - Caravan") is the song's too.
        ...(featured.length > 0 ? { featuredArtists: featured } : {}),
      }],
      recordingTarget: { releaseTrackCount: cand.trackCount },
    };
  }

  /**
   * POST /ether/job/resolve-album
   * Completes album resolution in one pass when invoked as a job.
   */
  runAlbumResolveJob(req: KindResolveRequest): { done: boolean; albumId?: string; verifiedCount: number } {
    const item = req.item;
    this.play = null;
    this.playItemId = "";
    this.sendMode = "block";
    this.fast = false;
    this.backgroundJob = true;
    this.skipByCategory = {};
    this.searchRefused = false;
    this.kickUndo = null;
    this.filteredSearch = false;
    this.searchCapped = false;
    this.blockingOps = 0;
    this.lastPluginListMs = 0;
    this.longOps = 0;
    this.blockingMs = 0;
    this.callAt = this.env.now();
    if (!item) return { done: true, verifiedCount: 0 };
    // The host's album-open call (a /resolve-shaped body with a libraryKey and no client map) is a prewarm:
    // nothing happens unless prewarmOnOpen is on. The job's other callers send no libraryKey.
    if (typeof req.libraryKey === "string" && !req.client && this.settings.prewarmOnOpen !== "on") return { done: true, verifiedCount: 0 };

    const hints = (item.hints || {}) as Record<string, unknown>;
    const albumId = String(item.parentId || hints.albumId || "");
    if (!albumId) return { done: true, verifiedCount: 0 };

    const excluded = new Set(
      (Array.isArray(req.client?.exclude) ? req.client!.exclude : []).map((s) => String(s))
    );

    const existing = this.cachedAlbum(albumId);
    if (existing && (existing.negative || excluded.size === 0)) {
      // lossyUpgrade on: a record that still holds no lossless copy and can go on gets one list-only step (below), so the next upgrade ask starts with listings done.
      if (!(this.settings.lossyUpgrade === "on" && excluded.size === 0 && !existing.negative && this.upgradeCanGoOn(albumId, existing, item.id))) {
        return { done: true, albumId, verifiedCount: existing.releases.length };
      }
      this.stepResolveAlbum(albumId, item, excluded, UPGRADE_STEP_BUDGET_MS, false, undefined, true);
      this.persistUpgradeProgress(albumId);
      return { done: true, albumId, verifiedCount: existing.releases.length };
    }

    // Never run usenet_check during background/scheduled jobs (Ether enforces on-demand only).
    const step = this.stepResolveAlbum(albumId, item, excluded, 60_000, false);
    return { done: step.done, albumId, verifiedCount: step.verifiedCount };
  }

  /**
   * Whether the releases hold a real lossless copy (not an archive or unconfirmed Debrid fallback). With a track id, a partial
   * release that does not serve that track does not count; without one, any such release counts.
   */
  private holdsLossless(releases: VerifiedAlbumRelease[], trackId?: string): boolean {
    return releases.some(
      (r) =>
        (r.qualityTier === "flac" || r.qualityTier === "flac24" || r.qualityTier === "lossless") &&
        !r.isArchiveFallback &&
        !r.isUnconfirmedDebridFallback &&
        !(trackId && r.partial && !r.tracks[trackId])
    );
  }

  /** Whether the album's record is one the upgrade work can still go on with: no lossless copy (for the track, when known), search not at its end (or a queue left), tries left. */
  private upgradeCanGoOn(albumId: string, rec: CachedAlbumResolution, trackId?: string): boolean {
    if (this.settings.qualityPreference === "high_bitrate" || this.settings.qualityPreference === "lossless_only") return false;
    if (rec.negative || rec.releases.length === 0) return false;
    if (this.holdsLossless(rec.releases, trackId)) return false;
    if (rec.exhausted && !(rec.upgradeQueue && rec.upgradeQueue.length > 0)) return false;
    return this.upgradeState(albumId).tries < (this.settings.lossyUpgradeTries ?? 4);
  }

  /** One usenet_check of an upgrade ask: false when the ask has used its allowance. Always true outside an ask. */
  private takeAskCheck(): boolean {
    if (this.askChecksLeft === null) return true;
    if (this.askChecksLeft <= 0) return false;
    this.askChecksLeft--;
    return true;
  }

  /** A play of this track or a young stage of the album is live: the upgrade ask must not touch the album now. */
  private playLiveFor(item: KindItem, albumId: string): boolean {
    const now = this.env.now();
    const rec = this.cache.get<PlayRecord>(playKey(item.id), { fresh: true });
    if (rec && !rec.served && now - rec.last <= PLAY_GAP_MS) return true;
    for (const key of [albumStageKey(albumId), albumStageKey(albumId) + `~held:${item.id}`]) {
      const st = this.cache.get<ResolveStage>(key);
      if (st && typeof st.touchedAt === "number" && now - st.touchedAt < UPGRADE_YIELD_MS) return true;
    }
    return false;
  }

  /** The record's answer for the track with nothing looked up; nothing known: an empty answer (never pending). The served memo is left as it was. */
  private askAnswer(item: KindItem, albumId: string, settled = false): KindResolveResponse {
    this.askNoMarks = settled;
    try {
      return this.askAnswerInner(item, albumId);
    } finally {
      this.askNoMarks = false;
    }
  }

  /** A press wrote the album's stage, or a play of the item, after this call began. */
  private askPressTouched(albumId: string): boolean {
    for (const key of [albumStageKey(albumId), albumStageKey(albumId) + `~held:${this.askItemId}`]) {
      const st = this.cache.get<ResolveStage>(key, { fresh: true });
      if (st && typeof st.touchedAt === "number" && st.touchedAt > this.callAt) return true;
    }
    const pr = this.askItemId ? this.cache.get<PlayRecord>(playKey(this.askItemId), { fresh: true }) : null;
    return !!pr && pr.last > this.callAt;
  }

  private askAnswerInner(item: KindItem, albumId: string): KindResolveResponse {
    const rec = this.cachedAlbum(albumId);
    const sources = rec && !rec.negative ? this.buildTrackSources(item, rec.releases, new Set(), rec.usenetExtra) : [];
    if (!rec || sources.length === 0) return { sources: [], ttlSec: INCOMPLETE_EMPTY_TTL_SEC };
    const prior = this.cache.get<ServedRecord>(servedKey(item.id));
    const res = this.offerSources(item, this.withSecondSource(sources, rec.releases), rec.releases, null, albumId);
    if (prior) this.cache.set<ServedRecord>(servedKey(item.id), prior, Math.max(1000, SERVED_TTL_MS - Math.max(0, this.env.now() - prior.at)));
    else this.cache.delete(servedKey(item.id));
    return res.pending ? { sources: [], ttlSec: INCOMPLETE_EMPTY_TTL_SEC } : res;
  }

  /**
   * lossyUpgrade on, client.upgrade true: the host's background ask for a better copy of a track whose answer was provisional.
   * Answers at once from the record (no host call, no try counted) while a play is live, the tries are used up or the record
   * cannot go on or already holds a lossless copy. Otherwise runs steps of the upgrade machinery (one host operation each,
   * forced upgrade mode whether or not upgradeAt is due, no holds) while UPGRADE_ASK_BUDGET_MS allows, makes at most
   * UPGRADE_ASK_MAX_CHECKS usenet_check calls, counts one try when it did host work, and answers the record: never pending.
   * Null: the request carries exclusions, so it is an ordinary resolve.
   */
  private resolveUpgradeAsk(req: KindResolveRequest): KindResolveResponse | null {
    const item = req.item;
    const hints = (item.hints || {}) as Record<string, unknown>;
    const albumId = String(item.parentId || hints.albumId || "");
    const exclude = Array.isArray(req.client?.exclude) ? req.client!.exclude : [];
    const refused = Array.isArray(req.client?.host_refused) ? req.client!.host_refused : [];
    if (!albumId || exclude.length > 0 || refused.length > 0) return null;
    if (this.playLiveFor(item, albumId)) {
      this.env.log("debug", `upgrade-ask ${item.id}: a play is live; answering the record, nothing looked up, no try counted`);
      return this.askAnswer(item, albumId);
    }
    const rec = this.cachedAlbum(albumId);
    // Nothing left to look for (no record to go on with, lossless held, search at its end, tries used up): the answer marks nothing, so the host's loop ends.
    if (rec && rec.negative) return this.askAnswer(item, albumId, true);
    const hasRecord = !!rec && rec.releases.length > 0;
    if (hasRecord ? !this.upgradeCanGoOn(albumId, rec!, item.id) : this.upgradeState(albumId).tries >= (this.settings.lossyUpgradeTries ?? 4) || this.settings.qualityPreference === "high_bitrate" || this.settings.qualityPreference === "lossless_only") {
      return this.askAnswer(item, albumId, true);
    }
    // The try is counted before any work: an ask the host kills at its cap still counts.
    const tries = this.noteUpgradeTry(albumId);
    const none = new Set<string>();
    this.askActive = true;
    this.askAborted = false;
    this.askItemId = item.id;
    this.askChecksLeft = UPGRADE_ASK_MAX_CHECKS;
    // Every host call of the ask carries a timeout of what is left of its budget (the host answers "started" when it stops waiting,
    // as for a play's calls); a listing or check is not started with less than UPGRADE_ASK_MIN_LEFT_MS left. Also counts the calls.
    const realSources = this.env.sources;
    let hostCalls = 0;
    const left = () => UPGRADE_ASK_BUDGET_MS - (this.env.now() - this.callAt);
    (this.env as { sources: HostEnv["sources"] }).sources = {
      ...realSources,
      resolve: (q: SourceQuery) => {
        if (left() < UPGRADE_ASK_MIN_LEFT_MS && (q.kind === "release_files" || q.kind === "usenet_check")) return { candidates: [], started: true };
        hostCalls++;
        const own = (q as { timeoutMs?: number }).timeoutMs;
        return realSources.resolve({ ...q, timeoutMs: Math.max(UPGRADE_ASK_MIN_LEFT_MS, Math.min(own ?? Infinity, left())) } as SourceQuery);
      },
    };
    let step: { done: boolean; deferred?: boolean; inconclusive?: boolean; retryInMs?: number } | null = null;
    let checksUsed = 0;
    try {
      for (let i = 0; i < UPGRADE_ASK_MAX_STEPS; i++) {
        if (i > 0 && left() < UPGRADE_ASK_NEXT_STEP_MS) break;
        // A press that began meanwhile is never worked against: stop before the next step.
        if (this.askAborted || this.playLiveFor(item, albumId)) { this.askAborted = true; break; }
        step = this.stepResolveAlbum(albumId, item, none, UPGRADE_ASK_BUDGET_MS, true, undefined, hasRecord);
        if (this.askAborted || step.done || step.deferred || step.inconclusive || step.retryInMs !== undefined) break;
      }
      if (hasRecord && step && !step.done && !this.askAborted && !this.playLiveFor(item, albumId)) this.persistUpgradeProgress(albumId);
    } finally {
      (this.env as { sources: HostEnv["sources"] }).sources = realSources;
      checksUsed = UPGRADE_ASK_MAX_CHECKS - (this.askChecksLeft ?? UPGRADE_ASK_MAX_CHECKS);
      this.askActive = false;
      this.askChecksLeft = null;
    }
    // A refused search is no verdict and this answer is not a "preparing": the record's answer stands.
    this.searchRefused = false;
    this.env.log("debug", `upgrade-ask ${item.id}: ${hostCalls > 0 ? "worked" : "no host work"}${this.askAborted ? " (a press began; stopped)" : ""} tries=${tries}/${this.settings.lossyUpgradeTries ?? 4} checks=${checksUsed} took=${this.env.now() - this.callAt}ms`);
    return this.askAnswer(item, albumId);
  }

  private cachedAlbum(albumId: string): CachedAlbumResolution | null {
    const current = this.cache.get<CachedAlbumResolution>(albumCacheKey(albumId));
    return current && this.canReuseResolution(current) ? current : null;
  }

  private canReuseResolution(cached: { negative?: boolean; completedSearch?: boolean; resolvedAt: number }): boolean {
    // Released hosts do not include the caller's purpose in the resolve payload.
    // Treat a fresh negative without search provenance as an advisory miss.
    return !cached.negative || Boolean(cached.completedSearch) ||
      this.env.now() - cached.resolvedAt >= UNCONFIRMED_NEGATIVE_GRACE_MS;
  }

  private negativeResponseTtlSec(cached: { expiresAt: number }): number {
    const remainingSec = Math.floor((cached.expiresAt - this.env.now()) / 1000);
    if (remainingSec <= 0) return NEGATIVE_RESPONSE_EMPTY_TTL_SEC;
    return Math.max(60, Math.min(NEGATIVE_RESPONSE_UNMATCHED_TTL_SEC, remainingSec));
  }

  /**
   * The sources a search in `category` leaves out: those that cannot answer a category search. Ether
   * 0.3.25 lets an unattended search reach at most two sources and refuses every source after a recent
   * miss on any one; a source that can only refuse must not take one of those places or record a miss.
   * Left out: Stremio add-ons (the host never sends them a category search), anime-only add-ons (the
   * host's own name rule: it never searches one for anything else) and, on every route, add-ons learned to answer category_unsupported (twice or more, a minute
   * apart, nothing answered in between, never one that has answered; see noteCategorySupport). Newznab
   * and Torznab indexers and Soulseek sources always stay. A failed or empty listing gives the
   * learned add-ons only; a list that would leave out every listed source is not used.
   */
  skipIndexersFor(category: string): string[] {
    const cat = String(category || "");
    const memoKey = cat;
    const memo = this.skipByCategory[memoKey];
    if (memo) return memo;
    let listing = this.cache.get<Array<{ indexerId: string; indexer: string; kind: string }>>(INDEXER_LISTING_KEY);
    if (!Array.isArray(listing)) {
      listing = [];
      try {
        const res = this.env.sources.resolve({ kind: "indexers" });
        const list = Array.isArray(res?.indexers) ? res.indexers : [];
        listing = list
          .filter((x) => x && x.indexerId)
          .slice(0, 256)
          .map((x) => ({ indexerId: String(x.indexerId), indexer: String(x.indexer || ""), kind: String(x.kind || "") }));
        if (listing.length > 0) this.cache.set(INDEXER_LISTING_KEY, listing, INDEXER_LISTING_TTL_MS);
      } catch (err) {
        rethrowHostFault(err);
        this.env.log("debug", `indexers listing failed, searching without the listing's filter: ${String(err).slice(0, 120)}`);
      }
    }
    // Learned skips apply on every route, plays included: the host refuses a category search before it calls
    // an add-on that cannot answer one, so sending it only fills the log. Newznab, Torznab and Soulseek stay
    // (below) and an add-on that has ever answered a search in the category is never learned away.
    const noCategory = new Set<string>();
    {
      const okRaw = this.cache.get<Record<string, number>>(CATEGORY_OK_KEY + cat);
      // A source that has answered a search in these categories is never left out on the error alone.
      const answeredBefore = okRaw && typeof okRaw === "object" && !Array.isArray(okRaw) ? okRaw : {};
      for (const [id, e] of Object.entries(this.noCategoryMap(cat))) {
        if (answeredBefore[id] || isSoulseekSourceName(e.name) || isSoulseekSourceName(id)) continue;
        if (e.n >= NO_CATEGORY_MIN_ANSWERS && e.last - e.first >= NO_CATEGORY_MIN_SPAN_MS) noCategory.add(id);
      }
    }
    const keepAlways = (k: string) => k === "newznab" || k === "torznab";
    const skip: string[] = [];
    for (const x of listing) {
      if (keepAlways(x.kind) || isSoulseekSourceName(x.indexer)) continue;
      if (x.kind === "stremio" || isAnimeOnlySourceName(x.indexer) || noCategory.has(x.indexerId)) skip.push(x.indexerId);
    }
    // Learned add-ons the listing did not name (no listing): left out by id.
    for (const id of noCategory) if (!listing.some((x) => x.indexerId === id)) skip.push(id);
    const usable = listing.length === 0 || skip.filter((id) => listing!.some((x) => x.indexerId === id)).length < listing.length;
    const out = usable ? skip.slice(0, 256) : [];
    // Worked out once per call; once the call is seen refused, again with the learned ones.
    this.skipByCategory[memoKey] = out;
    return out;
  }

  private noCategoryMap(cat: string): Record<string, NoCategoryEntry> {
    const v = this.cache.get<Record<string, NoCategoryEntry>>(NO_CATEGORY_KEY + cat);
    if (!v || typeof v !== "object" || Array.isArray(v)) return {};
    const out: Record<string, NoCategoryEntry> = {};
    for (const [id, e] of Object.entries(v)) {
      if (e && typeof e === "object" && typeof e.n === "number" && typeof e.first === "number" && typeof e.last === "number") out[id] = e;
    }
    return out;
  }

  /**
   * Learns from an answer which sources cannot answer a search in `category`: one answering
   * category_unsupported is counted (the count is kept NO_CATEGORY_TTL_MS from its last such answer);
   * any answer from it wipes the count. A source that has answered a search in the category is
   * remembered for good (CATEGORY_OK_KEY), and a Soulseek source or a Newznab/Torznab indexer is never
   * counted, whatever it answers. See skipIndexersFor for when a count leaves a source out.
   */
  private noteCategorySupport(category: string, statuses: Array<{ indexerId?: string; indexer?: string; status?: string; error?: string }>): void {
    const cat = String(category || "");
    const now = this.env.now();
    const listing = this.cache.get<Array<{ indexerId: string; kind: string }>>(INDEXER_LISTING_KEY);
    const kindOf = (id: string) => (Array.isArray(listing) ? listing.find((x) => x.indexerId === id)?.kind || "" : "");
    const no = { ...this.noCategoryMap(cat) };
    const okRaw = this.cache.get<Record<string, number>>(CATEGORY_OK_KEY + cat);
    const ok: Record<string, number> = okRaw && typeof okRaw === "object" && !Array.isArray(okRaw) ? { ...okRaw } : {};
    let noChanged = false;
    let okChanged = false;
    for (const st of statuses) {
      const id = String(st.indexerId || "");
      if (!id) continue;
      if (st.status === "answered") {
        if (no[id]) {
          delete no[id];
          noChanged = true;
        }
        if (!(now - (ok[id] || 0) < HOUR_MS)) {
          ok[id] = now;
          okChanged = true;
        }
      } else if (st.error === "category_unsupported") {
        const kind = kindOf(id);
        if (ok[id] || kind === "newznab" || kind === "torznab" || isSoulseekSourceName(st.indexer) || isSoulseekSourceName(id)) continue;
        const e = no[id];
        // Answers of one moment (the same search read again) count once.
        if (e && now - e.last < 5_000) continue;
        no[id] = e ? { ...e, n: e.n + 1, last: now } : { n: 1, first: now, last: now, ...(st.indexer ? { name: String(st.indexer).slice(0, 60) } : {}) };
        noChanged = true;
      }
    }
    if (noChanged) {
      for (const id of Object.keys(no)) if (now - no[id].last > NO_CATEGORY_TTL_MS) delete no[id];
      if (Object.keys(no).length === 0) this.cache.delete(NO_CATEGORY_KEY + cat);
      else this.cache.set(NO_CATEGORY_KEY + cat, no, NO_CATEGORY_TTL_MS);
    }
    if (okChanged) {
      for (const id of Object.keys(ok)) if (now - ok[id] > CATEGORY_OK_TTL_MS) delete ok[id];
      this.cache.set(CATEGORY_OK_KEY + cat, ok, CATEGORY_OK_TTL_MS);
    }
  }

  private runMemoizedIndexerSearch(
    entityId: string,
    query: string,
    category: string,
    timeoutMs: number,
    interactive: boolean,
    prioritize?: (cands: SourceCandidate[]) => SourceCandidate[],
    /** "kick": start it and do not wait; "short": the first send of a song or other-release query waits briefly. */
    mode?: "kick" | "short"
  ): {
    candidates: SourceCandidate[];
    rawCount: number;
    fromCache: boolean;
    errored: boolean;
    deferredInFlight: boolean;
    elapsedMs: number;
    incomplete: boolean;
    /** Milliseconds since the query was first sent. */
    ageMs: number;
    /** The play already used its distinct searches: nothing was sent. */
    capped?: boolean;
    /** The host refused the search (an unattended one) and nothing came back: no answer at all, nothing was kept. */
    refused?: boolean;
    /** Nothing came back and Usenet (Newznab/Torznab) indexers were still running. */
    usenetPending?: boolean;
  } {
    // Sources that cannot answer a category search are left out on every route (see skipIndexersFor).
    const skipIndexers = this.skipIndexersFor(category);
    // The queue-time job's search has its own memo: a foreground play never reads or dedups on it.
    const jobMemo = this.backgroundJob && skipIndexers.length > 0;
    if (jobMemo) this.filteredSearch = true;
    const memoKey = searchMemoKey(entityId, query) + (jobMemo ? ":bg" : "");
    const memo = this.cache.get<SearchQueryMemo>(memoKey, { fresh: true });
    const nowMs = this.env.now();
    const answerOf = (m: SearchQueryMemo) => ({
      candidates: (m.candidates || []).map((c) => ({ ...c })),
      rawCount: m.rawCount,
      fromCache: true,
      errored: Boolean(m.errored),
      deferredInFlight: false,
      elapsedMs: 0,
      incomplete: Boolean(m.incomplete || m.errored),
      ageMs: Math.max(0, nowMs - (m.since ?? m.at)),
    });
    // An incomplete answer past its reuse window is searched again; it stays the fallback.
    const fast = this.fast;
    const reuseMs = fast ? INCOMPLETE_MEMO_REUSE_MS : INCOMPLETE_MEMO_REUSE_LEGACY_MS;
    const inflightMs = fast ? SEARCH_INFLIGHT_WAIT_MS : SEARCH_INFLIGHT_WAIT_LEGACY_MS;
    let staleIncomplete: SearchQueryMemo | null = null;
    let since = nowMs;
    let reAsk = false;
    if (memo) {
      const age = nowMs - memo.at;
      const busy = fast && typeof memo.busyUntil === "number" && nowMs < memo.busyUntil;
      if (memo.status === "done") {
        if (!memo.incomplete || age < reuseMs || busy) return answerOf(memo);
        staleIncomplete = memo;
        since = memo.since ?? memo.at;
        reAsk = fast;
      } else if (age < inflightMs || busy) {
        // Another call asked the host a moment ago: no second identical search.
        return { ...answerOf(memo), candidates: [], rawCount: 0, deferredInFlight: true, incomplete: true };
      } else if (fast) {
        // An unfinished one is asked again: the host holds what the slow sources delivered meanwhile.
        since = memo.since ?? memo.at;
        reAsk = true;
      } else {
        // The previous attempt never finished (a host timeout cut it off): search afresh.
        this.cache.delete(memoKey);
      }
    }
    // How long this ask may block: a query already sent is only read (the host answers from what it holds).
    let askTimeout = timeoutMs;
    if (fast) {
      if (mode === "kick") askTimeout = KICKOFF_TIMEOUT_MS;
      else if (reAsk) askTimeout = Math.min(timeoutMs, READ_TIMEOUT_MS);
      else if (mode === "short") askTimeout = Math.min(timeoutMs, FIRST_SEND_TIMEOUT_MS);
      // A wait that would not end before the call's hard budget is not started: the next call does it.
      if (askTimeout > KICKOFF_TIMEOUT_MS && !this.canStart("short", askTimeout)) {
        if (staleIncomplete && staleIncomplete.rawCount > 0) return answerOf(staleIncomplete);
        return { ...(memo ? answerOf(memo) : { candidates: [], rawCount: 0, fromCache: true, errored: false, elapsedMs: 0, ageMs: 0 }), candidates: [], rawCount: 0, deferredInFlight: true, incomplete: true };
      }
    }
    // The host allows only so many distinct searches per play: one more would fail the whole resolve.
    // Nothing was searched: the answer is "unfinished" (never "found nothing"), so no miss is remembered from it.
    if (!this.registerPlaySearch(query, category)) {
      this.searchCapped = true;
      this.env.log("debug", `indexer_search ${entityId} "${query}" not sent: ${MAX_SEARCHES_PER_PLAY} distinct searches already made for this play`);
      return { candidates: [], rawCount: 0, fromCache: true, errored: false, deferredInFlight: false, elapsedMs: 0, incomplete: true, ageMs: 0, capped: true };
    }
    const settleMs = fast && (mode === "short" || reAsk) ? 100 : interactive ? 300 : 500;

    const blockAt = askTimeout > KICKOFF_TIMEOUT_MS && fast ? this.beginBlocking("short", `search "${query}"`) : -1;
    const reqAt = this.env.now();
    const busyUntil = fast ? reqAt + askTimeout + 400 : undefined;
    if (staleIncomplete) {
      // Restart the reuse window before asking: a poll that arrives while this search runs
      // reuses the earlier answer instead of starting its own search.
      this.cache.set<SearchQueryMemo>(memoKey, { ...staleIncomplete, at: reqAt, busyUntil }, INCOMPLETE_MEMO_TTL_MS);
    } else {
      this.cache.set<SearchQueryMemo>(
        memoKey,
        { status: "inflight", at: reqAt, since, rawCount: 0, busyUntil },
        SEARCH_DEDUP_WINDOW_MS
      );
    }
    const keepFallback = (m: SearchQueryMemo): SearchQueryMemo => ({ status: m.status, at: this.env.now(), since: m.since ?? m.at, rawCount: m.rawCount, candidates: m.candidates, errored: m.errored, incomplete: m.incomplete });

    try {
      let res: ReturnType<HostEnv["sources"]["resolve"]>;
      try {
        res = this.env.sources.resolve({
          kind: "indexer_search",
          query,
          category,
          ...(mode === "kick" ? {} : { firstResults: true, settleMs }),
          ...(skipIndexers.length > 0 ? { skipIndexers } : {}),
          timeoutMs: askTimeout,
        });
      } finally {
        if (blockAt >= 0) this.endBlocking(blockAt);
      }
      const list = Array.isArray(res?.candidates) ? res.candidates : [];
      const elapsedMs = Math.max(0, this.env.now() - reqAt);
      // A source that answered within the last hours and now reports an error is down, not
      // empty (Soulseek offline, an indexer paused). The search goes on as usual with what the
      // others answered; only a miss found meanwhile is remembered briefly (see missTtlMs).
      const degraded = this.sourcesDown((res as { indexers?: Array<{ indexerId?: string; status?: string }> } | null)?.indexers || []);
      this.noteCategorySupport(category, res?.indexers || []);
      // Sources the host refused (an unattended search) are not a miss: the answer is unfinished.
      const refused = searchRefused(res, skipIndexers);
      if (refused) this.searchRefused = true;
      const incomplete = refused || searchIncomplete(res);
      this.notePlaySearch(query, category, !incomplete);
      if (degraded.length > 0) this.env.log("debug", `indexer_search ${entityId} sources down that normally answer: ${degraded.join(", ").slice(0, 120)}`);
      const statusCounts: Record<string, number> = {};
      for (const st of ((res as { indexers?: Array<{ status?: string }> } | null)?.indexers || [])) {
        const k = st.status || "unknown";
        statusCounts[k] = (statusCounts[k] || 0) + 1;
      }
      const statusText = Object.keys(statusCounts).map((k) => `${k}:${statusCounts[k]}`).join(",") || "none";
      // Names of the sources still running and of those that failed (the host answer carries them per indexer).
      const namesWith = (st: string): string =>
        ((res as { indexers?: Array<{ indexerId?: string; indexer?: string; status?: string }> } | null)?.indexers || [])
          .filter((x) => x.status === st)
          .map((x) => x.indexer || x.indexerId || "?")
          .join(",")
          .slice(0, 120);
      const pendingNames = namesWith("pending");
      const errorNames = namesWith("error");
      const namesText = `${pendingNames ? ` pending=[${pendingNames}]` : ""}${errorNames ? ` error=[${errorNames}]` : ""}`;
      this.env.log(
        "debug",
        `indexer_search ${entityId} "${query}" returned=${list.length} in ${elapsedMs}ms (timeout ${askTimeout}ms) indexers=${statusText}${namesText}`
      );
      const ageMs = Math.max(0, this.env.now() - since);
      if (refused && list.length === 0 && !(staleIncomplete && staleIncomplete.rawCount > 0)) {
        // Nothing searched, nothing learned: no memo a later (foreground) call would trust or wait on.
        this.cache.delete(memoKey);
        this.env.log("debug", `indexer_search ${entityId} "${query}" refused by the host (unattended search): no answer, nothing remembered`);
        return { candidates: [], rawCount: 0, fromCache: false, errored: false, deferredInFlight: false, elapsedMs, incomplete: true, ageMs, refused: true };
      }
      if (staleIncomplete && incomplete && list.length <= staleIncomplete.rawCount) {
        // Still incomplete and no richer than before: keep the earlier answer, restart its window.
        this.cache.set<SearchQueryMemo>(memoKey, keepFallback(staleIncomplete), INCOMPLETE_MEMO_TTL_MS);
        return {
          candidates: (staleIncomplete.candidates || []).map((c) => ({ ...c })),
          rawCount: staleIncomplete.rawCount,
          fromCache: false,
          errored: false,
          deferredInFlight: false,
          elapsedMs,
          incomplete: true,
          ageMs,
        };
      }
      if (incomplete && list.length === 0) {
        // Indexers still running (or cut off) and nothing yet: not an answer. Keep it marked in
        // flight so concurrent tracks wait, and ask again after a short while.
        this.cache.set<SearchQueryMemo>(memoKey, { status: "inflight", at: this.env.now(), since, rawCount: 0 }, SEARCH_DEDUP_WINDOW_MS);
        const kinds = this.cache.get<Array<{ indexerId: string; kind: string }>>(INDEXER_LISTING_KEY);
        const usenetPending = ((res as { indexers?: Array<{ indexerId?: string; status?: string }> } | null)?.indexers || []).some((x) => {
          if (x.status !== "pending") return false;
          const k = Array.isArray(kinds) ? kinds.find((y) => y.indexerId === x.indexerId)?.kind : "";
          return !k || k === "newznab" || k === "torznab";
        });
        return { candidates: [], rawCount: 0, fromCache: false, errored: false, deferredInFlight: false, elapsedMs, incomplete: true, ageMs, ...(usenetPending ? { usenetPending } : {}) };
      }
      const rankAt = this.env.now();
      const ordered = prioritize ? prioritize(list) : list;
      const compacted = ordered.slice(0, SEARCH_MEMO_MAX_CANDIDATES).map(compactCandidateForMemo);
      this.env.log("debug", `indexer_search ${entityId} ranked ${list.length} in ${this.env.now() - rankAt}ms`);
      this.cache.set<SearchQueryMemo>(
        memoKey,
        { status: "done", at: this.env.now(), since, rawCount: list.length, candidates: compacted, incomplete: incomplete || undefined },
        incomplete
          ? INCOMPLETE_MEMO_TTL_MS
          : list.length === 0
            ? Math.min(SEARCH_DEDUP_WINDOW_MS, (this.settings.emptyMemorySec ?? 1800) * 1000)
            : SEARCH_DEDUP_WINDOW_MS
      );
      return {
        candidates: list,
        rawCount: list.length,
        fromCache: false,
        errored: false,
        deferredInFlight: false,
        elapsedMs,
        incomplete,
        ageMs,
      };
    } catch (err) {
      rethrowHostFault(err);
      const elapsedMs = Math.max(0, this.env.now() - reqAt);
      if (staleIncomplete) {
        // The refresh failed: the earlier answer still stands.
        this.cache.set<SearchQueryMemo>(memoKey, keepFallback(staleIncomplete), INCOMPLETE_MEMO_TTL_MS);
        this.env.log("debug", `indexer_search refresh failed ${entityId} "${query}": ${String(err).slice(0, 120)}`);
        return {
          candidates: (staleIncomplete.candidates || []).map((c) => ({ ...c })),
          rawCount: staleIncomplete.rawCount,
          fromCache: false,
          errored: false,
          deferredInFlight: false,
          elapsedMs,
          incomplete: true,
          ageMs: Math.max(0, this.env.now() - since),
        };
      }
      // A failed search says nothing about the album: keep it in flight for the wait window
      // (concurrent tracks wait), then search again.
      this.cache.set<SearchQueryMemo>(memoKey, { status: "inflight", at: this.env.now(), since, rawCount: 0 }, SEARCH_DEDUP_WINDOW_MS);
      this.env.log("debug", `indexer_search failed ${entityId} "${query}": ${String(err).slice(0, 120)}`);
      return {
        candidates: [],
        rawCount: 0,
        fromCache: false,
        errored: true,
        deferredInFlight: false,
        elapsedMs,
        incomplete: true,
        ageMs: Math.max(0, this.env.now() - since),
      };
    }
  }

  private isSatisfiedAlbumRelease(v: VerifiedAlbumRelease, trackCount: number): boolean {
    if (v.isArchiveFallback || v.isUnconfirmedDebridFallback || v.partial) return false;
    if (Object.keys(v.tracks).length < trackCount) return false;
    if (this.settings.qualityPreference === "high_bitrate") {
      return (
        v.qualityTier === "flac" ||
        v.qualityTier === "flac24" ||
        v.qualityTier === "lossless" ||
        v.qualityTier === "lossy_high"
      );
    }
    return v.qualityTier === "flac" || v.qualityTier === "flac24";
  }

  private stepResolveAlbum(
    albumId: string,
    item: KindItem,
    excluded: Set<string>,
    budgetMs: number,
    allowUsenetCheck: boolean,
    /** The song query phase: only this query is sent; releases found are added to the album's. */
    trackQuery?: string,
    /** A press that answers a known copy and looks for a better one meanwhile: at most one host operation (the search, or one probe). */
    upgradePress = false
  ): { done: boolean; verifiedCount: number; retryInMs?: number; inconclusive?: boolean; unsettled?: boolean; deferred?: boolean; songFirst?: boolean } {
    const startMs = this.env.now();
    // With a deadline-based call budget a play's step is not cut at the 5 s-era marks (the step budget, 900 ms and
    // 1500 ms before a listing): canStart enforces the call's count, cutoff and hard budget at every listing.
    const wide = this.fast && this.deadlineMode && budgetMs === RESOLVE_STEP_BUDGET_MS;
    const excludedSig = excludedSigOf(excluded);
    let stage = this.cache.get<ResolveStage>(this.stageKeyOf(albumId));
    if (stage && stage.excludedSig !== excludedSig) {
      stage = null;
    }
    // A stage a background job left after a filtered search is not resumed by a play: it searches unfiltered.
    if (stage && stage.filtered && !this.backgroundJob) {
      this.cache.delete(this.stageKeyOf(albumId));
      stage = null;
    }
    if (stage) {
      stage.wantedId = item.id;
      stage.wantedTitle = item.title;
    }

    if (!stage) {
      // Self-heal legacy KV bloat from <=0.2.4 installs before persisting stage/release entries.
      // Listing the legacy prefixes is for the background routes (the catalogue sync runs it too), not for a call a player waits for.
      if (!this.fast) this.cache.sweepLegacyBloat(64);
      // The provider fetch for an album not known yet may take 4 s: a call that has used time already leaves it to the next.
      const metaCached = Boolean(this.cache.get<CanonicalAlbum>(`album_v2:${albumId}`));
      if (!metaCached && !this.canStart("long", METADATA_FETCH_WORST_MS)) {
        return { done: false, verifiedCount: 0, retryInMs: 250, deferred: true };
      }
      const metaAt = metaCached ? 0 : this.beginBlocking("long", `meta ${albumId}`, true);
      let album: CanonicalAlbum | null;
      try {
        album = this.loadAlbumForResolve(albumId, item);
      } finally {
        if (!metaCached) this.endBlocking(metaAt);
      }
      if (this.albumLoadFailed) {
        // The provider did not answer: that says nothing about the album. Try again shortly
        // instead of resolving a one-track stand-in and remembering "nothing found".
        this.env.log("debug", `resolve-album: metadata for ${albumId} could not be fetched; retrying`);
        return this.inconclusive(albumId, false);
      }
      if (!album) {
        this.env.log("warn", `resolve-album: could not load metadata for ${albumId}`);
        return { done: true, verifiedCount: 0, inconclusive: true };
      }
      // The played track is not in the album's list: no album copy can ever be judged to serve it, so the song's
      // own query goes first (the caller runs it and comes back with songFirstArmed off if it found nothing).
      if (
        this.songFirstArmed && !trackQuery && !upgradePress && item.title &&
        album.tracks.length > 0 && !album.tracks.some((t) => t.id === item.id)
      ) {
        this.env.log("debug", `resolve-album: ${item.id} is not on ${album.id}'s track list; the song query goes before the album's copies`);
        return { done: false, verifiedCount: 0, songFirst: true };
      }

      // A search that goes on for another track of an album already listed starts from what the
      // earlier one found and leaves out the candidates it listed.
      const priorRec = this.cache.get<CachedAlbumResolution>(albumCacheKey(albumId));
      const prior = excluded.size === 0 || trackQuery || this.refusalResume ? priorRec : null;
      const earlier = prior && !prior.negative && prior.releases.length > 0 ? prior : null;
      const queryState = trackQuery ? this.cache.get<TrackQueryState>(trackQueryKey(albumId, item.id)) : null;
      // Copies an earlier stage of this album accepted before it expired: the new stage starts from them.
      const acceptedKept = upgradePress || this.backgroundJob || earlier ? null : this.cache.get<AcceptedCopies>(this.stageKeyOf(albumId) + "~accepted");
      const restored = acceptedKept && (acceptedKept.excludedSig ?? "") === excludedSig && acceptedKept.verified.some((v) => v.tracks[item.id]) ? acceptedKept : null;
      const skipRefs0 = trackQuery ? [...(priorRec?.probedRefs || []), ...(queryState?.probed || [])] : earlier?.probedRefs || [];
      const skipRefs = restored ? [...new Set([...skipRefs0, ...restored.probedRefs])] : skipRefs0;
      // An upgrade press goes on with the shortlist the last one kept (no search): one probe is its one operation.
      const queued = upgradePress && !trackQuery && earlier?.upgradeQueue
        ? earlier.upgradeQueue.filter((q) => !skipRefs.includes(candidateRefOf(q.cand)))
        : [];
      const searched = queued.length > 0
        ? {
            ordered: queued.map((q) => ({ ...q })),
            rawCount: queued.length,
            deferredInFlight: false,
            incomplete: false,
            ageMs: 0,
            unscored: 0,
            refused: false,
          }
        : this.searchAndRankCandidates(album, excluded, startMs, budgetMs, new Set(skipRefs), item.id, trackQuery, this.placeHintOf(item, priorRec), item.title);
      const searchedNow = queued.length === 0;
      if (searched.deferredInFlight) {
        // Another worker is currently running the same album search; yield briefly without
        // firing a duplicate parallel search or caching a premature negative result.
        return { done: false, verifiedCount: 0, retryInMs: 350, deferred: true };
      }
      if (searched.refused && searched.ordered.length === 0) {
        // The host refused the search (an unattended one reaches few sources): no answer. Nothing is
        // stored, no query counts as tried and no retry is counted; the listener's play searches for real.
        return { done: false, verifiedCount: 0, retryInMs: REFUSED_RETRY_MS };
      }
      if (trackQuery && this.searchCapped && searched.rawCount === 0) {
        // The query was never sent (the play's searches are used up): not tried, not a miss.
        return { done: true, verifiedCount: 0 };
      }
      if (trackQuery) {
        // The song query found nothing new to list: the album's record stands as it was. One that
        // came back unfinished and empty counts as tried once it is old enough for the next to start
        // (it is read again for what slow sources add); one that grew is looked at again for the new ones.
        if (searched.ordered.length > 0 || !queryState?.attempts?.[trackQuery]) {
          this.env.log("info", `resolve-album: song query ${album.id} "${trackQuery}" listed ${searched.ordered.length} of ${searched.rawCount}`);
        }
        this.markTrackQuery(albumId, item.id, trackQuery, {
          rawCount: searched.rawCount,
          incomplete: Boolean(searched.incomplete),
          ageMs: searched.ageMs ?? 0,
          refs: searched.ordered.map((x) => candidateRefOf(x.cand)),
        });
        if (searched.ordered.length === 0) return { done: true, verifiedCount: 0 };
      } else {
      // Logged for a search that ran, not for each poll that waited on one.
      this.env.log(
        "info",
        `resolve-album: search ${album.id} "${album.artistName} - ${album.title}" (${album.year}, ${album.tracks.length} tracks)`
      );
      // Nothing to go on with from an unfinished search: no verdict, with or without releases
      // found earlier (those hold other tracks; whether more exist is not known yet).
      if (searched.incomplete && searched.ordered.length === 0 && !restored) {
        return this.inconclusive(albumId);
      }
      }
      stage = {
        album,
        wantedId: item.id,
        wantedTitle: item.title,
        skipRefs,
        resumes: trackQuery ? (priorRec?.resumes || 0) : earlier ? (earlier.resumes || 0) + 1 : 0,
        ...(trackQuery ? { trackPhase: true, priorExhausted: Boolean(priorRec?.exhausted) } : {}),
        preRanked: (this.rescueActive ? [...searched.ordered.filter((x) => isPluginCandidate(x.cand)), ...searched.ordered.filter((x) => !isPluginCandidate(x.cand))].filter((x) => !(this.play?.pcfRefs || []).includes(candidateRefOf(x.cand))) : searched.ordered).slice(0, MAX_FILE_LIST_PROBES),
        nextIdx: 0,
        verified: [
          // A release the host refused stays in the record (earlierReleases) but does not count as a copy found: the listing goes on past it.
          ...(earlier ? earlier.releases.filter((r) => !r.isArchiveFallback && !r.isUnconfirmedDebridFallback && !(this.refusalResume && isReleaseExcluded(this.refusalResume, r.releaseId, r.candidate))).map((r) => ({ ...r })) : []),
          ...(restored ? restored.verified.filter((r) => !earlier?.releases.some((e) => e.releaseId === r.releaseId)).map((r) => ({ ...r })) : []),
        ],
        archiveFallbacks: [],
        debridFallbacks: [],
        excludedSig,
        rawCandidateCount: searched.rawCount,
        searchIncomplete: searched.incomplete || !allowUsenetCheck || undefined,
        ...(this.filteredSearch ? { filtered: true } : {}),
        ...(searched.unscored ? { hadUnscored: true } : {}),
        ...(earlier ? { earlierReleases: earlier.releases.map((r) => ({ ...r })) } : {}),
        ...(earlier && !trackQuery && !this.refusalResume && !earlier.releases.some((r) => r.qualityTier === "flac" || r.qualityTier === "flac24") ? { upgrading: true } : {}),
        usenetChecksUsed: restored?.usenetChecksUsed ?? 0,
        usenetCheckDisabled: false,
        startedAt: restored ? Math.min(restored.startedAt, this.env.now()) : this.env.now(),
      };
      if (restored) stage.restoredAccepted = true;
      if (restored) this.env.log("debug", `resolve-album: ${albumId} starts from ${restored.verified.length} copy(ies) an earlier stage accepted; ${restored.probedRefs.length} candidates are not listed again`);
      // The listing and match a deferred candidate of the last upgrade press left: its check starts first.
      const keptListing = earlier?.upgradeListed as ListedCandidate | undefined;
      if (stage.upgrading && keptListing && stage.preRanked[0] && candidateRefOf(stage.preRanked[0].cand) === keptListing.ref) stage.listed = keptListing;
      this.saveStage(albumId, stage);

      if (stage.preRanked.length === 0) {
        return this.finalizeAlbumResolution(albumId, stage);
      }
      // The search was this upgrade press's one host operation: the shortlist is kept for the next press.
      if (upgradePress && stage.upgrading && searchedNow) return { done: false, verifiedCount: 0 };
      // If search + debrid_check already spent most of the 5s route budget, pause cleanly
      // and probe release_files on the very next 250ms poll with a fresh 5s deadline.
      if (!wide && this.env.now() - startMs >= budgetMs) {
        return { done: false, verifiedCount: 0 };
      }
    }

    stage.slices = (stage.slices || 0) + 1;
    // Probe candidate file lists within remaining step budget.
    while (stage.nextIdx < stage.preRanked.length) {
      let serving = stage.verified.filter((v) => !stage.wantedId || v.tracks[stage.wantedId]);
      const hasLossless = serving.some((v) => v.qualityTier === "flac" || v.qualityTier === "flac24");
      if (serving.length >= MAX_VERIFIED_TO_STOP && hasLossless) {
        break;
      }
      // A stage that began from a copy accepted earlier asks first whether that copy is enough now (its wait began with the old stage).
      if (stage.restoredAccepted && stage.nextIdx === 0 && serving.length > 0 && this.enoughServing(stage, serving)) break;
      // holdWeakCopy=fast: a copy that is servable under the fast rules goes out before the next listing starts
      // (the yield points below are not reached while the call has time left).
      // Exception: only plugin (Soulseek) copies serve and the next candidate is one too: it is listed first (cheap), so Ether is offered a fallback.
      const pluginFallbacks = this.pluginFallbackCount(stage, serving);
      if (pluginFallbacks > 0 && !stage.pluginFallbackLogged) {
        stage.pluginFallbackLogged = true;
        this.env.log("debug", `resolve-album: ${albumId} one plugin copy verified, listing ${pluginFallbacks} more as fallbacks`);
      }
      // pluginCopyFirstCall, song stage: the album stage stopped waiting for its slow Usenet listing in this call; the song query's
      // plugin copies (up to 2) are listed ahead of its own Usenet candidates (those would wait for the host as well).
      if (this.pcfYield && stage.trackPhase && !stage.pcfDone && serving.length === 0 && stage.nextIdx < stage.preRanked.length && !isPluginCandidate(stage.preRanked[stage.nextIdx].cand)) {
        stage.pcfDone = true;
        const picks: number[] = [];
        for (let i = stage.nextIdx + 1; i < stage.preRanked.length && picks.length < 2; i++) if (this.pcfEligible(stage.preRanked[i].cand)) picks.push(i);
        if (picks.length > 0) {
          const moved = picks.map((i) => stage.preRanked[i]);
          for (let k = picks.length - 1; k >= 0; k--) stage.preRanked.splice(picks[k], 1);
          stage.preRanked.splice(stage.nextIdx, 0, ...moved);
        }
      }
      // pluginCopyFirstCall: the plugin copies were moved ahead of the slow Usenet listing; once they serve the track, the call answers
      // (the Usenet listing stays pending on the host and in this stage for the next call or the upgrade work).
      if (stage.pcfDone && pluginFallbacks === 0 && serving.length > 0 && serving.every((v) => v.sourceKind === "plugin")) {
        this.pcfLog(stage, serving);
        break;
      }
      // U5: past PLAY_HOLD_MAX_MS of the play, what is accepted (a verified copy, else an archive or debrid fallback) goes out now instead of waiting for a second one.
      if (this.playHoldExpired() && (serving.length > 0 || (stage.archiveFallbacks?.length ?? 0) > 0 || (stage.debridFallbacks?.length ?? 0) > 0)) {
        this.env.log("debug", `resolve-album: ${albumId} holding for a second copy stops at play age ${this.env.now() - (this.play?.first ?? this.callAt)}ms (verified=${serving.length} fallbacks=${(stage.archiveFallbacks?.length ?? 0) + (stage.debridFallbacks?.length ?? 0)})`);
        break;
      }
      if (pluginFallbacks === 0 && this.fast && this.settings.holdWeakCopy === "fast" && serving.length > 0 && stage.nextIdx > 0 && this.enoughServing(stage, serving)) break;
      // The song's query, the play may answer from it now: what is verified goes out, no further listing.
      if (pluginFallbacks === 0 && stage.trackPhase && serving.length > 0 && (this.songMayAnswer() || this.fastSongCopy(stage, serving.length))) {
        this.pcfLog(stage, serving);
        break;
      }
      // Always allow at least 1 probe on a fresh continuation call; stop before blowing budget.
      if (!wide && stage.nextIdx > 0 && this.env.now() - startMs >= budgetMs) {
        if (this.enoughServing(stage, serving)) {
          // We already have a verified match — return it immediately rather than waiting!
          break;
        }
        this.saveStage(albumId, stage);
        return { done: false, verifiedCount: 0, unsettled: this.stalledForSong(stage, serving.length) };
      }

      // Nothing verified for a while: a peer (Soulseek) copy of any quality is tried next, ahead of the
      // Usenet candidates still queued, so the first press plays something. Ordering elsewhere stays
      // quality first, a lossless copy found later still sorts ahead of it.
      if (
        serving.length === 0 &&
        !stage.promoted &&
        !isPluginCandidate(stage.preRanked[stage.nextIdx].cand) &&
        (this.env.now() - (stage.startedAt ?? this.env.now()) >= ALBUM_VERDICT_WAIT_MS ||
          // Two slices without a verdict (one when a plugin copy of this play passed listing and matching: it is the answer in waiting), but not while a deferred usenet_check is about to run first thing in this one.
          ((stage.slices || 0) >= (this.playHasPluginCopy() ? 1 : STALL_SLICES) && stage.listed?.ref !== candidateRefOf(stage.preRanked[stage.nextIdx].cand)) ||
          // A listing the host is still running counts as a slice with nothing verified (as a killed call does): the plugin copy goes first.
          stage.pendingListing?.ref === candidateRefOf(stage.preRanked[stage.nextIdx].cand))
      ) {
        const at = stage.preRanked.findIndex((x, i) => i > stage.nextIdx && isPluginCandidate(x.cand));
        if (at > 0) {
          const [moved] = stage.preRanked.splice(at, 1);
          stage.preRanked.splice(stage.nextIdx, 0, moved);
          stage.promoted = true;
          this.env.log("debug", `resolve-album: stalled ${albumId} nothing verified after ${stage.slices} slice(s), trying the plugin copy "${(moved.cand.title || "").slice(0, 60)}" first`);
        }
      }

      const { cand, score: preScore, volume } = stage.preRanked[stage.nextIdx];
      // A listing (not one kept from an earlier slice) is a long blocking operation: this call's quota
      // of them used up, or too late in the call for it, the next call continues.
      const listingKept = stage.listed?.ref === candidateRefOf(cand);
      const usenetCand = isUsenetCandidate(cand);
      if (!listingKept && !(pluginFallbacks > 0 ? this.fallbackCanStart() : this.canStart("long", this.listingWorstMs(usenetCand ? NZB_LISTING_WORST_MS : SLOW_LISTING_WORST_MS)))) {
        if (this.enoughServing(stage, serving)) break;
        this.saveStage(albumId, stage);
        return { done: false, verifiedCount: 0, unsettled: this.stalledForSong(stage, serving.length) };
      }
      // Usenet release_files fetches an NZB over HTTP (1-3s), and unconfirmed Debrid probes
      // (Real-Debrid / AllDebrid / Debrid-Link) may invoke acquireOn (~0.5-1.5s); yield
      // cleanly if we already consumed part of the 5s route budget.
      if (!wide && usenetCand && this.env.now() - startMs >= 900) {
        if (this.enoughServing(stage, serving)) break;
        this.saveStage(albumId, stage);
        return { done: false, verifiedCount: 0, unsettled: this.stalledForSong(stage, serving.length) };
      }
      if (!wide && !usenetCand && !cand.cached && this.env.now() - startMs >= 1500) {
        if (this.enoughServing(stage, serving)) break;
        this.saveStage(albumId, stage);
        return { done: false, verifiedCount: 0, unsettled: this.stalledForSong(stage, serving.length) };
      }
      // One Usenet listing at a time while the host still runs one of this stage's (parallel listings contend).
      if (!listingKept && !stage.pendingListing) this.startDetachedListings(stage, stage.nextIdx);
      stage.nextIdx++;
      const verifiedBefore = stage.verified.length;
      this.fallbackListing = pluginFallbacks > 0;
      let probeDeferred: boolean;
      try {
        probeDeferred = this.probeSingleCandidate(stage, cand, preScore, allowUsenetCheck, startMs, Boolean(volume));
      } finally {
        this.fallbackListing = false;
      }
      // A fallback copy is offered only when it is a full match for the track (not partial, not an archive member).
      if (pluginFallbacks > 0) {
        for (let i = stage.verified.length - 1; i >= verifiedBefore; i--) {
          const v = stage.verified[i];
          // A copy that does not hold the wanted track is not an answer for it either way: it stays (other tracks of the album use it).
          if (stage.wantedId && !v.tracks[stage.wantedId]) continue;
          const weak = Boolean(stage.wantedId && v.tracks[stage.wantedId]?.isArchiveMember) || (v.partial && !stage.trackPhase);
          if (weak) stage.verified.splice(i, 1);
        }
      }
      if (this.pcfYield && isPluginCandidate(cand)) {
        const ref = candidateRefOf(cand);
        this.mutatePlay((p) => { if (!(p.pcfRefs || []).includes(ref)) p.pcfRefs = [...(p.pcfRefs || []), ref].slice(-8); });
      }
      // pluginCopyFirstCall: the leading Usenet listing is still running (the call stopped waiting for it): up to 2 fast plugin copies are listed ahead of it, best ranked first.
      if (probeDeferred && this.pcfYield && !stage.pcfDone && !stage.trackPhase && stage.pendingListing) {
        stage.pcfDone = true;
        const picks: number[] = [];
        for (let i = stage.nextIdx + 1; i < stage.preRanked.length && picks.length < 2; i++) if (this.pcfEligible(stage.preRanked[i].cand)) picks.push(i);
        if (picks.length > 0) {
          const moved = picks.map((i) => stage.preRanked[i]);
          for (let k = picks.length - 1; k >= 0; k--) stage.preRanked.splice(picks[k], 1);
          stage.preRanked.splice(stage.nextIdx, 0, ...moved);
          continue;
        }
      }
      if (probeDeferred) {
        // Its usenet_check did not fit this slice: it runs first in the next one.
        serving = stage.verified.filter((v) => !stage.wantedId || v.tracks[stage.wantedId]);
        if (this.enoughServing(stage, serving)) break;
        this.saveStage(albumId, stage);
        return { done: false, verifiedCount: 0, unsettled: this.stalledForSong(stage, serving.length) };
      }

      // An upgrade press does one probe: a lossless release verified by it ends the stage, else the next press goes on.
      if (upgradePress) {
        if (stage.verified.some((v) => (v.qualityTier === "flac" || v.qualityTier === "flac24") && !v.isArchiveFallback && !v.isUnconfirmedDebridFallback && (!stage.wantedId || v.tracks[stage.wantedId]))) break;
        this.saveStage(albumId, stage);
        return { done: false, verifiedCount: 0 };
      }

      // Fast-finish as soon as we have a FULL-coverage verified release matching quality preference
      // (or any full-coverage verified release when no lossless candidates remain to probe).
      // Debrid is always probed first; for Usenet-only setups this avoids redundant FetchNZB hits.
      const hasFullVerified = stage.verified.some(
        (v) =>
          !v.isArchiveFallback &&
          !v.isUnconfirmedDebridFallback &&
          !v.partial &&
          Object.keys(v.tracks).length >= stage.album.tracks.length
      );
      const hasRemainingLossless =
        hasFullVerified &&
        stage.preRanked
          .slice(stage.nextIdx)
          .some((x) =>
            classifyReleaseQuality(x.cand.title || "", undefined, this.settings.qualityPreference).lossless
          );
      if (
        (stage.verified.some((v) => this.isSatisfiedAlbumRelease(v, stage.album.tracks.length)) ||
          (hasFullVerified && !hasRemainingLossless)) &&
        this.pluginFallbackCount(stage, stage.verified.filter((v) => !stage.wantedId || v.tracks[stage.wantedId])) === 0
      ) {
        break;
      }
    }

    this.pcfLog(stage, stage.verified.filter((v) => !stage.wantedId || v.tracks[stage.wantedId]));
    return this.finalizeAlbumResolution(albumId, stage);
  }

  /**
   * The stage is kept for STAGE_CACHE_TTL_MS; a press that comes later (the host gave up on the play and the
   * listener pressed again) would list, match and check the copy it accepted all over, and wait for a second
   * source from its own start. So a stage that ends a slice with a copy of the wanted track verified keeps that
   * copy, what was listed and when the stage began beside it for ACCEPTED_KEEP_MS (restoreAccepted).
   */
  private saveStage(albumId: string, stage: ResolveStage): void {
    if (this.settings.lossyUpgrade === "on" && !this.askActive) stage.touchedAt = this.env.now();
    // An ask never overwrites a stage a press wrote since the ask began (the press's state is the fresher one).
    if (this.askActive && this.askPressTouched(albumId)) { this.askAborted = true; return; }
    this.cache.set(this.stageKeyOf(albumId), stage, STAGE_CACHE_TTL_MS);
    if (this.backgroundJob || !stage.wantedId || !stage.verified.some((v) => v.tracks[stage.wantedId!])) return;
    const kept: AcceptedCopies = {
      verified: stage.verified,
      probedRefs: [...(stage.skipRefs || []), ...stage.preRanked.slice(0, stage.nextIdx).map((x) => candidateRefOf(x.cand))].slice(-80),
      startedAt: stage.startedAt ?? this.env.now(),
      usenetChecksUsed: stage.usenetChecksUsed || 0,
      excludedSig: stage.excludedSig,
    };
    this.cache.set(this.stageKeyOf(albumId) + "~accepted", kept, ACCEPTED_KEEP_MS);
  }

  /**
   * How many more plugin (Soulseek) copies are listed as fallbacks before the play answers: 0 unless every
   * copy serving the track is a plugin copy, fewer than MAX_VERIFIED_TO_STOP are verified, and the next
   * candidate in rank order is a plugin copy that can be listed now (a Usenet or debrid candidate is never
   * listed for this; a listing that does not fit the call's budget ends the wait as before).
   */
  private pluginFallbackCount(stage: ResolveStage, serving: VerifiedAlbumRelease[]): number {
    if (serving.length === 0 || serving.length >= MAX_VERIFIED_TO_STOP) return 0;
    if (!serving.every((v) => v.sourceKind === "plugin")) return 0;
    const next = stage.preRanked[stage.nextIdx];
    if (!next || !isPluginCandidate(next.cand)) return 0;
    if (stage.listed?.ref !== candidateRefOf(next.cand) && !this.fallbackCanStart()) return 0;
    let n = 0;
    for (let i = stage.nextIdx; i < stage.preRanked.length && n < MAX_VERIFIED_TO_STOP - serving.length; i++) {
      if (!isPluginCandidate(stage.preRanked[i].cand)) break;
      n++;
    }
    return n;
  }

  /**
   * Whether the sources found for the wanted track are enough to stop probing for more. A whole
   * album as a plain file is: the repeat logic finds another when the host refuses it. A lone
   * partial release or archive member is not (the host measures an archive member badly and a
   * box set's member may be another mix), so probing goes on until a second source is found, the
   * candidates run out, or MORE_PROBING_MAX_MS has passed.
   */
  private enoughServing(stage: ResolveStage, serving: VerifiedAlbumRelease[]): boolean {
    if (serving.length === 0) return false;
    // Looking for a lossless copy beside a lossy one already known: not enough until one is verified or the time is up.
    if (
      stage.upgrading &&
      !serving.some((v) => v.qualityTier === "flac" || v.qualityTier === "flac24") &&
      this.env.now() - (stage.startedAt ?? this.env.now()) < MORE_PROBING_MAX_MS
    ) return false;
    const wanted = stage.wantedId;
    const trackCount = stage.album.tracks.length;
    // Solid: a whole album as plain files, or a plain-file partial release holding most of the album
    // (another edition of it). Weak: a member of an archive, or a partial that holds a few tracks
    // of a larger set (a box set, a collection, a loose file).
    const solid = (v: VerifiedAlbumRelease) =>
      !(wanted && v.tracks[wanted]?.isArchiveMember) && (!v.partial || Object.keys(v.tracks).length >= trackCount * 0.6);
    if (serving.some(solid)) return true;
    // holdWeakCopy=fast: a verified weak copy answers at once (the refused-copy path finds another if the host refuses it).
    if (this.settings.holdWeakCopy === "fast") return true;
    // The song's own query: ahead of the album's verdict its candidates are listed meanwhile (held), once
    // the play may answer from it whatever is verified goes out at once (more fallbacks are best effort:
    // only those already listed). Not worth a call each.
    if (stage.trackPhase) return this.songMayAnswer() || this.fastSongCopy(stage, serving.length) ? serving.length > 0 : serving.length >= MAX_SOURCES_PER_TRACK;
    if (serving.length >= 2) return true;
    return this.env.now() - (stage.startedAt ?? this.env.now()) >= MORE_PROBING_MAX_MS;
  }

  /**
   * A search whose indexers had not all answered (still running, timed out or failed) gave no
   * verdict. Ask again shortly while the budget lasts; after that answer nothing for now, still
   * without remembering a negative, so the next play searches afresh.
   */
  private inconclusive(entityId: string, unsettled = true): { done: boolean; verifiedCount: number; retryInMs?: number; inconclusive?: boolean; unsettled?: boolean } {
    if (!this.fast) {
      // Not a play: the plugin's earlier cadence, a try every 1.5 s, 8 of them.
      const legacyKey = `${KV_KEYS.searchRetryLegacy}${entityId}`;
      const tries = (this.cache.get<number>(legacyKey) || 0) + 1;
      if (tries <= MAX_INCONCLUSIVE_SEARCHES_LEGACY) {
        this.cache.set(legacyKey, tries, INCONCLUSIVE_WINDOW_MS);
        return { done: false, verifiedCount: 0, retryInMs: INCONCLUSIVE_RETRY_LEGACY_MS };
      }
      this.env.log("info", `resolve: ${entityId} search still inconclusive after ${MAX_INCONCLUSIVE_SEARCHES_LEGACY} tries; not caching a negative`);
      return { done: true, verifiedCount: 0, inconclusive: true };
    }
    const key = `${KV_KEYS.searchRetry}${entityId}`;
    const now = this.env.now();
    const rec = this.cache.get<{ n: number; first: number }>(key);
    // Only counted tries keep the window open: a host asking every 30 s must not keep the
    // budget spent for good, the search runs afresh once the window has passed.
    if (!rec || now - rec.first < UNFINISHED_SEARCH_MAX_MS) {
      this.cache.set(key, { n: (rec?.n || 0) + 1, first: rec?.first ?? now }, INCONCLUSIVE_WINDOW_MS);
      return { done: false, verifiedCount: 0, retryInMs: INCONCLUSIVE_RETRY_MS, ...(unsettled ? { unsettled: true } : {}) };
    }
    this.env.log("info", `resolve: ${entityId} search still unfinished after ${Math.round(UNFINISHED_SEARCH_MAX_MS / 1000)}s; not caching a negative`);
    return { done: true, verifiedCount: 0, inconclusive: true };
  }

  private finalizeAlbumResolution(albumId: string, stage: ResolveStage): { done: boolean; verifiedCount: number; retryInMs?: number; inconclusive?: boolean; unsettled?: boolean } {
    // Whole-album matches first, then partial releases; each by score (quality, source, mapping).
    stage.verified.sort((a, b) => Number(Boolean(a.partial)) - Number(Boolean(b.partial)) || b.score - a.score);
    const wanted = stage.wantedId;
    const servesWanted = (v: VerifiedAlbumRelease) => !wanted || Boolean(v.tracks[wanted]);
    let finalReleases: VerifiedAlbumRelease[];
    /** A Usenet archive kept beside a peer-to-peer release: offered after every release of the record, never ahead of one. */
    let usenetExtra: VerifiedAlbumRelease | undefined;
    const fallbacks = () => {
      const archiveFallbacks = [...(stage.archiveFallbacks || [])].sort((a, b) => b.score - a.score);
      const debridFallbacks = [...(stage.debridFallbacks || [])].sort((a, b) => b.score - a.score);
      return [...archiveFallbacks.slice(0, 2), ...debridFallbacks.slice(0, 2)].slice(0, 3);
    };
    if (stage.verified.length > 0) {
      finalReleases = selectReleasesToKeep(stage.verified, wanted);
      // Nothing verified holds the wanted track: the unverified archive/debrid ones may.
      if (!stage.verified.some(servesWanted)) finalReleases = [...finalReleases, ...fallbacks()];
      else if (finalReleases.some((v) => v.sourceKind === "plugin") && !finalReleases.some((v) => v.sourceKind === "usenet")) {
        // A peer-to-peer release alone ends the play when its one peer fails. A Usenet archive the host
        // may pick the file out of (unverified) is kept beside them (CachedAlbumResolution.usenetExtra): it
        // is offered after them and takes no part in deciding whether the record serves a track.
        usenetExtra = [...(stage.archiveFallbacks || [])].sort((a, b) => b.score - a.score).find((v) => v.sourceKind === "usenet");
      }
    } else {
      finalReleases = fallbacks();
    }
    // A search that began from a record never writes one that lacks a release the record had
    // (fallback releases are not carried by the stage's own lists).
    for (const r of stage.earlierReleases || []) {
      if (!finalReleases.some((f) => f.releaseId === r.releaseId)) finalReleases = [...finalReleases, r];
    }
    if (stage.trackPhase && finalReleases.length === 0) {
      // The song query led to nothing playable: the album's record stands as it was.
      this.cache.delete(this.stageKeyOf(albumId));
      return { done: true, verifiedCount: 0 };
    }
    if (finalReleases.length === 0 && stage.filtered) {
      // Nothing found by a search that left sources out (Soulseek, add-ons): that is not "nothing exists".
      // No negative record; a play searches everything.
      this.cache.delete(this.stageKeyOf(albumId));
      return this.inconclusive(albumId);
    }
    if (finalReleases.length === 0 && (stage.searchIncomplete || stage.hadUnscored || this.refusedFallbackRefs(albumId).size > 0)) {
      // (A refused archive fallback left out of the search is no "nothing exists" either: see dropRefusedFallbacks.)
      // Nothing playable among what the indexers had answered so far: no verdict yet.
      this.cache.delete(this.stageKeyOf(albumId));
      return this.inconclusive(albumId);
    }

    const now = this.env.now();
    const negTtlMs = this.missTtlMs(
      (stage.rawCandidateCount || 0) > 0
        ? NEGATIVE_UNMATCHED_CACHE_TTL_MS
        : Math.min(NEGATIVE_EMPTY_CACHE_TTL_MS, (this.settings.emptyMemorySec ?? 1800) * 1000)
    );
    const ttlMs = finalReleases.length > 0 ? ALBUM_CACHE_TTL_MS : negTtlMs;
    // Which candidates were listed, and whether that was all of the shortlist: a later play of
    // a track none of the releases serves goes on from here instead of starting over.
    const listedRefs = stage.preRanked.slice(0, stage.nextIdx).map((x) => candidateRefOf(x.cand));
    const probedRefs = [...(stage.skipRefs || []), ...listedRefs].slice(-80);
    // An unfinished search says nothing about what else exists: never "exhausted".
    const exhausted = stage.trackPhase
      ? Boolean(stage.priorExhausted)
      : !stage.searchIncomplete && ((stage.nextIdx >= stage.preRanked.length && !stage.hadUnscored) || (stage.resumes || 0) >= MAX_ALBUM_RESUMES);
    // Only a lossy copy so far and the search not at its end: the record stands (it plays at once), and a press
    // after `upgradeAt` resumes the search for a lossless one (served first once verified, this copy after it).
    // A record with a lossless release, or an exhausted search, carries no upgradeAt: no more searching.
    const lossyOnly =
      !stage.trackPhase &&
      finalReleases.length > 0 &&
      !(stage.filtered ? false : exhausted) &&
      !this.holdsLossless(finalReleases, stage.wantedId);
    const record: CachedAlbumResolution = {
      albumId,
      resolvedAt: now,
      expiresAt: now + ttlMs,
      ...(lossyOnly ? { upgradeAt: now + LOSSY_UPGRADE_AFTER_MS } : {}),
      releases: finalReleases,
      negative: finalReleases.length === 0,
      // A negative reaches here only past the incomplete and filtered guards above: the search ran to its end.
      completedSearch: finalReleases.length === 0 || undefined,
      exhausted,
      probedRefs,
      resumes: stage.resumes || 0,
      searchIncomplete: stage.searchIncomplete || undefined,
      excludedSig: stage.excludedSig || undefined,
      ...(usenetExtra ? { usenetExtra } : {}),
      // A filtered search never ends a search: the first play that needs more goes on, unfiltered.
      ...(stage.filtered ? { filtered: true, exhausted: false } : {}),
    };
    if (this.askActive && this.askPressTouched(albumId)) { this.askAborted = true; return { done: false, verifiedCount: 0 }; }
    this.cache.set(this.recordKeyOf(albumId), record, ttlMs);
    this.cache.delete(this.stageKeyOf(albumId));
    this.cache.delete(this.stageKeyOf(albumId) + "~accepted");

    if (finalReleases.some((v) => v.sourceKind === "plugin") && !finalReleases.some((v) => v.sourceKind === "usenet")) {
      const left = stage.preRanked.slice(stage.nextIdx).filter((x) => isUsenetCandidate(x.cand)).length;
      this.env.log(
        "debug",
        `resolve-album: thin record ${albumId}: plugin copies only (${finalReleases.length}) usenetExtra=${Boolean(usenetExtra)} archiveFallbacks=${stage.archiveFallbacks?.length ?? 0} usenet candidates left=${left} exhausted=${exhausted} searchIncomplete=${Boolean(stage.searchIncomplete)} trackPhase=${Boolean(stage.trackPhase)}`
      );
    }
    this.env.log(
      "info",
      `resolve-album: done ${albumId} verified=${finalReleases.length} labels=${finalReleases.map((v) => v.label).join(", ")}`
    );
    return { done: true, verifiedCount: finalReleases.length };
  }

  /** Set by loadAlbumForResolve when the provider failed to answer (as opposed to "no such album"). */
  private albumLoadFailed = false;
  /** Set by resolveAlbumItem around its album step: a track missing from the album's list may go to the song phase first. */
  private songFirstArmed = false;
  /** Set while listNextAfterRefusal runs the album step: the ids the host refused (they are held out of the copies the stage counts). */
  private refusalResume: Set<string> | null = null;

  private loadAlbumForResolve(albumId: string, item: KindItem): CanonicalAlbum | null {
    this.albumLoadFailed = false;
    const cachedMeta = this.cache.get<CanonicalAlbum>(`album_v2:${albumId}`);
    if (cachedMeta && cachedMeta.tracks.length > 0) return cachedMeta;

    const hints = (item.hints || {}) as Record<string, unknown>;
    const dzAlbId = Number(hints.deezerAlbumId) || parseNumericId(albumId, "al-");
    if (dzAlbId > 0) {
      // A play call: the provider fetch is bounded to METADATA_PLAY_TIMEOUT_MS in all, and the MusicBrainz
      // enrichment (best effort, it only adds to Deezer's data) is not chained after it in the same call.
      const res = this.catalog.loadCanonicalAlbumResult(dzAlbId, {
        allowMusicBrainz: !this.fast,
        requireTrackDetails: true,
        ...(this.fast ? { timeoutMs: METADATA_PLAY_TIMEOUT_MS } : {}),
      });
      if (res.album && !res.album.incomplete) return res.album;
      if (res.status === "failed") {
        this.albumLoadFailed = true;
        return null;
      }
    }

    // Minimal fallback when resolving a synthetic/single item without Deezer album ID.
    const artistName = String(hints.artistName || item.fields?.artistName || "").trim();
    const albumTitle = String(hints.albumTitle || item.fields?.albumTitle || "").trim();
    if (!artistName || !albumTitle) return null;

    return {
      id: albumId || albumExternalId(dzAlbId || 1),
      deezerAlbumId: dzAlbId,
      artistId: `ar-${Number(hints.deezerArtistId) || 0}`,
      deezerArtistId: Number(hints.deezerArtistId) || 0,
      artistName,
      title: albumTitle,
      releaseDate: "",
      year: Number(hints.year || item.year || 0),
      releaseType: (String(hints.releaseType || "album") as ReleaseType),
      genres: [],
      label: "",
      fans: 0,
      durationSec: Number(hints.durationSec || 0),
      trackCount: 1,
      discCount: 1,
      coverXL: "",
      coverBig: "",
      curation: [],
      tracks: [
        {
          id: item.id,
          deezerTrackId: Number(hints.deezerTrackId) || 0,
          title: item.title,
          disc: Number(hints.disc || 1),
          trackNumber: Number(hints.trackNumber || item.index || 1),
          durationSec: Number(hints.durationSec || item.fields?.duration || 0),
          explicit: false,
          artistName,
        },
      ],
    };
  }

  private searchAndRankCandidates(
    album: CanonicalAlbum,
    excluded: Set<string>,
    startMs: number,
    budgetMs: number,
    skipRefs: Set<string> = new Set(),
    wantedId?: string,
    /** The song query phase: only this query is sent, and names are judged leniently. */
    trackQuery?: string,
    /** Where an already verified release holds the wanted track: its folder and disc point to the right part of a box set. */
    placeHint?: { folderWords: string[]; disc: number },
    /** The title of the song asked for (the song query is built from it): used when the album's track list does not carry the track's id. */
    wantedTitle?: string
  ): {
    ordered: Array<{ cand: SourceCandidate; score: number; volume?: boolean }>;
    rawCount: number;
    deferredInFlight: boolean;
    incomplete?: boolean;
    /** Milliseconds since the last query it read was first sent. */
    ageMs?: number;
    /** Candidates the call ran out of time to score: carried to the next search of this album. */
    unscored?: number;
    /** A query was refused by the host (an unattended search) and nothing was found: no answer. */
    refused?: boolean;
  } {
    // Indexers match words: punctuation and accents in a name ("AC/DC", "Beyoncé") and tags a
    // release name never carries ("(feat. ...)", "[From ...]") make a query match little or nothing.
    const cleanArtist = indexerQueryText(album.artistName) || album.artistName.trim();
    const cleanAlbum = indexerQueryText(coreReleaseTitle(album.title)) || stripEditionSuffix(album.title).trim();
    // Primary query without year captures both "(2001)" and undated album packs in ONE search;
    // only fall back sequentially to the other variants when the primary returned noisy
    // non-matching results and no well-matched release has been found yet.
    const queries: string[] = [`${cleanArtist} ${cleanAlbum}`];
    // "ACDC" beside "AC DC": some indexers only match the spelling a release name uses.
    const joinedArtist = joinedArtistSpelling(album.artistName);
    if (joinedArtist) {
      queries.push(`${joinedArtist} ${cleanAlbum}`);
    }
    if (album.year > 0) {
      queries.push(`${cleanArtist} ${cleanAlbum} ${album.year}`);
    }
    // The library may list a track under another artist than the album's credit ("k.d. lang" on a
    // "case/lang/veirs" album). Placed right after the primary query; the list stays at 4 or fewer.
    // A various-artists album's releases rarely carry that credit: the title alone is asked too.
    if (isVariousArtistsName(album.artistName) && cleanAlbum) {
      queries.splice(1, 0, cleanAlbum);
      queries.length = Math.min(queries.length, 4);
    }
    const trackArtists = new Set(album.tracks.map((t) => (t.artistName || "").trim()).filter(Boolean));
    let altArtistName: string | undefined;
    if (trackArtists.size === 1) {
      const trackArtist = [...trackArtists][0];
      const cleanTrackArtist = indexerQueryText(trackArtist);
      if (cleanTrackArtist && cleanTrackArtist !== cleanArtist) {
        const altQuery = `${cleanTrackArtist} ${cleanAlbum}`;
        if (!queries.includes(altQuery)) {
          queries.splice(1, 0, altQuery);
          queries.length = Math.min(queries.length, 4);
          altArtistName = trackArtist;
        }
      }
    }
    // The wanted song's own query. A box set's releases and a song's other releases are not
    // named after the album listed, so the song is what an indexer or Soulseek can find.
    const wantedTrack = wantedId ? album.tracks.find((t) => t.id === wantedId) : undefined;
    const recording = Boolean(album.recordingTarget);
    const looksLikeCollection =
      /\b(?:collection|box|complete|anthology|studio albums?|discography)\b/i.test(album.title) || album.tracks.length >= 60;
    if (wantedTrack && (recording || looksLikeCollection)) {
      const trackQuery0 = trackQueryVariants(wantedTrack.artistName || album.artistName, wantedTrack.title)[0] || "";
      if (trackQuery0 && !queries.some((q) => normalizeText(q) === normalizeText(trackQuery0))) {
        queries.splice(1, 0, trackQuery0);
        queries.length = Math.min(queries.length, 4);
      }
    }
    // A title with a "part 2" / "часть 1" tail is also asked without it.
    const albumNoTail = indexerQueryText(coreReleaseTitle(stripPartTail(album.title)));
    if (albumNoTail && albumNoTail !== cleanAlbum) {
      queries.splice(1, 0, `${cleanArtist} ${albumNoTail}`);
      queries.length = Math.min(queries.length, 4);
    }
    if (trackQuery) {
      queries.length = 0;
      queries.push(trackQuery);
    }
    // A single, a short release or a song query: a name that carries the artist, or is a
    // compilation, but not this title is looked into, not dropped (a few of them: MAX_MAYBE_PROBES).
    const lenient = Boolean(trackQuery) || album.tracks.length <= 3;
    // A song query is named after the song asked for: when the album's list does not carry the track's id,
    // the first track's title must not stand in for it (no release would be tied to the song by name).
    const songTitle = wantedTrack?.title || (trackQuery ? wantedTitle : undefined);
    const otherArtists = wantedTrack || songTitle
      ? Array.from(new Set([...(wantedTrack?.featuredArtists || []), ...extractFeaturedFromTitle(songTitle || ""), wantedTrack?.artistName || ""].map((a) => a.trim()).filter((a) => a && normalizeText(a) !== normalizeText(album.artistName))))
      : [];
    const scoredAlbum = {
      ...album,
      ...(altArtistName ? { altArtistName } : {}),
      trackCount: album.tracks.length,
      ...(recording || trackQuery ? { recording: true, altTitle: songTitle || album.tracks[0]?.title } : {}),
      ...(lenient ? { lenient: true, otherArtists } : {}),
    };

    const interactive = budgetMs <= RESOLVE_STEP_BUDGET_MS;
    const byRef = new Map<string, SourceCandidate>();
    const rawCandidates: SourceCandidate[] = [];
    const emptyQueries: string[] = [];
    let hasWellMatched = false;
    let totalRawFromIndexer = 0;
    let incomplete = false;
    let refused = false;
    let lastAgeMs = 0;

    // A candidate is scored once per search, however often ranking asks: scoring a hundred
    // release names inside a sort is most of the 5 s a /resolve call is given.
    const scored = new Map<string, { accepted: boolean; score: number; reasons: string[]; maybe?: boolean; artistRatio?: number; volumeOnly?: boolean }>();
    // Scoring stops when the slice has used its time: a /resolve call cut off at 5 s keeps
    // nothing, so the names not reached are left out of this search rather than losing them all.
    const SCORING_DEADLINE_MS = 2600;
    let scoringStopped = false;
    let unscored = 0;
    const scoreOf = (cand: SourceCandidate, allowUnconfirmedTorrent: boolean) => {
      const usenet = isUsenetCandidate(cand);
      // The torrent option changes nothing for a Usenet release: one entry serves both askers.
      const key = usenet
        ? `u:${cand.title || ""}`
        : isPluginCandidate(cand)
        ? `p:${cand.title || ""}`
        : `${allowUnconfirmedTorrent ? 1 : 0}${cand.cached ? 1 : 0}${cand.infoHash || cand.magnet ? 1 : 0}:${cand.seeders ?? ""}:${cand.title || ""}`;
      let pre = scored.get(key);
      if (!pre) {
        if (!scoringStopped && scored.size % 8 === 0 && this.env.now() - startMs >= SCORING_DEADLINE_MS) {
          scoringStopped = true;
        }
        if (scoringStopped) {
          unscored++;
          return { accepted: false, score: 0, reasons: ["not scored: out of time"] };
        }
        pre = preScoreAlbumCandidate(
          cand,
          scoredAlbum,
          this.settings.qualityPreference,
          allowUnconfirmedTorrent ? { allowUnconfirmedTorrent: true } : undefined
        );
        scored.set(key, pre);
      }
      return pre;
    };

    const isWellMatched = (cand: SourceCandidate): boolean => {
      if (!isUsenetCandidate(cand) && !isPluginCandidate(cand) && !cand.cached && !cand.infoHash && !cand.magnet) return false;
      const pre = scoreOf(cand, true);
      return pre.accepted && !pre.maybe && pre.score >= 55;
    };

    const prioritizeForMemo = (cands: SourceCandidate[]): SourceCandidate[] => {
      if (cands.length <= SEARCH_MEMO_MAX_CANDIDATES) return cands;
      return cands
        .map((cand) => ({ cand, pre: scoreOf(cand, true) }))
        .sort((a, b) => {
          if (a.pre.accepted !== b.pre.accepted) return a.pre.accepted ? -1 : 1;
          return b.pre.score - a.pre.score;
        })
        .map((x) => x.cand);
    };

    // Always run query variants strictly sequentially; stop at the first query that yields
    // a well-matched release, and skip strictly narrower variants after a 0-result broader query.
    for (let qi = 0; qi < queries.length; qi++) {
      const q = queries[qi];
      if (emptyQueries.some((prev) => isStrictlyNarrowerQuery(prev, q))) {
        continue;
      }
      const elapsed = this.env.now() - startMs;
      if (qi > 0 && interactive) {
        // A /resolve call is killed at 5 s and nothing it found is kept: a second search starts
        // only while there is clearly room for it and for ranking what it returns.
        if (elapsed >= 900) {
          incomplete = true;
          break;
        }
      }
      // A play: no search waits more than FAST_SEARCH_WAIT_MS (Usenet answers in under 1 s; the slow
      // sources are read again on the next calls, from the running search). Not a play: as before.
      const firstWait = this.fast && qi === 0 && !trackQuery && this.sendMode !== "short" && this.play?.first === this.callAt ? this.firstSearchWaitMs() : 0;
      const timeoutMs = this.fast
        ? Math.max(FAST_SEARCH_WAIT_MS, firstWait)
        : interactive
        ? (qi === 0 ? 2500 : Math.max(800, Math.min(1500, 2400 - elapsed)))
        : 5000;
      const res = this.runMemoizedIndexerSearch(
        album.id,
        q,
        this.settings.newznabCategories,
        timeoutMs,
        interactive,
        prioritizeForMemo,
        this.sendMode === "short" ? "short" : undefined
      );
      if (res.deferredInFlight) {
        if (rawCandidates.length === 0) {
          return { ordered: [], rawCount: 0, deferredInFlight: true };
        }
        incomplete = true;
        break;
      }
      if (res.capped || res.refused) {
        // Never sent, or refused by the host: not "found nothing". The answer stays unfinished, nothing negative is stored from it.
        incomplete = true;
        if (res.refused) refused = true;
        break;
      }
      lastAgeMs = res.ageMs;
      totalRawFromIndexer += res.rawCount;
      if (firstWait > FAST_SEARCH_WAIT_MS && !res.deferredInFlight) {
        const now = this.env.now();
        const asked = now - res.elapsedMs;
        this.env.log("debug", `album search first answer after ${res.elapsedMs}ms results=${res.rawCount} waited=${firstWait}ms`);
        // Back with nothing, Usenet still running, before the wait was over: the answer is late, not missing.
        if (res.rawCount === 0 && res.incomplete && res.usenetPending && !res.fromCache && now < asked + firstWait - 50) this.albumSearchLateUntil = asked + firstWait;
      }
      this.env.log(
        "debug",
        `resolve-album: query ${album.id} "${q}" results=${res.rawCount} cached=${res.fromCache} incomplete=${res.incomplete} took=${res.elapsedMs}ms at=${this.env.now() - startMs}ms`
      );
      if (res.incomplete) incomplete = true;
      if (res.rawCount === 0) {
        emptyQueries.push(q);
      }
      for (const c of res.candidates) {
        const ref = candidateRefOf(c);
        if (isReleaseExcluded(excluded, ref, c)) continue;
        if (!byRef.has(ref)) {
          byRef.set(ref, c);
          rawCandidates.push(c);
          if (!hasWellMatched && isWellMatched(c)) {
            hasWellMatched = true;
          }
        }
      }
      if (hasWellMatched) break;
      if (res.errored) break;
      if (!res.fromCache && interactive && res.elapsedMs >= 1400) break;
      // Other releases and song queries: a variant starts once the one before it has answered or is
      // old enough (not all of them in one call). The one before is read again on the next call.
      if (this.sendMode === "short" && res.incomplete && res.rawCount === 0 && res.ageMs < SONG_QUERY_NEXT_AFTER_MS && qi < queries.length - 1) {
        if (rawCandidates.length === 0) return { ordered: [], rawCount: 0, deferredInFlight: true };
        break;
      }
    }

    // Candidates an earlier call ran out of time to score join this one's.
    const carried = trackQuery ? null : this.cache.get<SourceCandidate[]>(unscoredKey(album.id));
    if (carried && carried.length > 0) {
      this.cache.delete(unscoredKey(album.id));
      for (const c of carried) {
        const ref = candidateRefOf(c);
        if (isReleaseExcluded(excluded, ref, c) || byRef.has(ref)) continue;
        byRef.set(ref, c);
        rawCandidates.push(c);
      }
    }
    if (rawCandidates.length === 0) {
      return { ordered: [], rawCount: totalRawFromIndexer, deferredInFlight: false, incomplete, ageMs: lastAgeMs, ...(refused ? { refused } : {}) };
    }
    // The likeliest names are scored first: the album's title words, then the artist's.
    const wordsOf = (t: string) => normalizeTitleKey(t).split(" ").filter((w) => w.length >= 3 && w !== "the" && w !== "and");
    const albumWords = wordsOf(coreReleaseTitle(album.title));
    const artistWords = wordsOf(album.artistName);
    const promise = (c: SourceCandidate): number => {
      const key = ` ${normalizeTitleKey(c.title || "")} `;
      const hit = (ws: string[]) => (ws.length === 0 ? 0 : ws.filter((w) => key.includes(` ${w} `)).length / ws.length);
      return hit(albumWords) * 2 + hit(artistWords);
    };
    rawCandidates.sort((a, b) => promise(b) - promise(a));

    // Batch debrid_check for top torrent infoHashes (capped at 25, prioritizing lossless + seeders)
    // so popular albums never burn the 5s route budget checking 80+ obscure torrents.
    const torrentCands = rawCandidates
      .filter((c) => Boolean(c.infoHash) && !c.cached)
      .sort((a, b) => {
        const qa = classifyReleaseQuality(a.title || "").points;
        const qb = classifyReleaseQuality(b.title || "").points;
        if (qb !== qa) return qb - qa;
        return (b.seeders || 0) - (a.seeders || 0);
      });
    const hashesToCheck: string[] = [];
    const seenHash = new Set<string>();
    for (const c of torrentCands) {
      const h = c.infoHash!.toLowerCase();
      if (seenHash.has(h)) continue;
      seenHash.add(h);
      hashesToCheck.push(h);
      if (hashesToCheck.length >= 25) break;
    }
    if (hashesToCheck.length > 0) {
      // The check is never skipped (what is accepted depends on it): a call that cannot start it leaves
      // this step to the next call, as a usenet_check that does not fit is.
      if (!this.canStart("long", DEBRID_CHECK_WORST_MS)) {
        return { ordered: [], rawCount: totalRawFromIndexer, deferredInFlight: true };
      }
      const debridAt = this.beginBlocking("long", `debrid_check n=${hashesToCheck.length}`);
      let checkRes: ReturnType<HostEnv["sources"]["resolve"]>;
      try {
        checkRes = this.env.sources.resolve({
          kind: "debrid_check",
          infoHashes: hashesToCheck,
        });
      } finally {
        this.endBlocking(debridAt);
      }
      const cachedSet = new Set<string>();
      for (const hit of checkRes?.candidates || []) {
        if (hit.infoHash && hit.cached) cachedSet.add(hit.infoHash.toLowerCase());
      }
      for (const c of rawCandidates) {
        if (c.infoHash && cachedSet.has(c.infoHash.toLowerCase())) {
          c.cached = true;
        }
      }
    }

    // Pre-rank candidates (rejecting compilations, discographies, live bootlegs, lossy if lossless_only).
    const preRanked: Array<{ cand: SourceCandidate; score: number }> = [];
    const maybes: Array<{ cand: SourceCandidate; score: number; shareArtist: boolean }> = [];
    const volumeRanked: Array<{ cand: SourceCandidate; score: number; volume: true }> = [];
    const droppedAtNames: DroppedCandidate[] = [];
    const leftover: SourceCandidate[] = [];
    const skipNonAlbum = this.settings.skipNonAlbumPosts !== false;
    const unplayableSet = skipNonAlbum ? this.unplayableIds() : new Set<string>();
    for (const cand of rawCandidates) {
      if (skipRefs.size > 0 && skipRefs.has(candidateRefOf(cand))) continue;
      const isUsenet = isUsenetCandidate(cand);
      if (isUsenet && unplayableSet.size > 0 && unplayableSet.has(unplayableIdOf(candidateRefOf(cand)))) {
        droppedAtNames.push({ name: cand.title || "", indexer: cand.indexer, reason: "remembered unplayable (7 days)" });
        continue;
      }
      if (!isUsenet && !cand.cached && !isPluginCandidate(cand)) {
        droppedAtNames.push({ name: cand.title || "", indexer: cand.indexer, reason: "uncached torrent" });
        continue;
      }

      const pre = scoreOf(cand, false);
      if (!pre.accepted && pre.reasons[0] === "not scored: out of time") {
        leftover.push(cand);
        continue;
      }
      if (!pre.accepted) {
        if (pre.volumeOnly) {
          // Another volume of a series, and the request names none: listed last, if it is the
          // right artist and title otherwise (see MAX_VOLUME_PROBES).
          const soft = preScoreAlbumCandidate(cand, scoredAlbum, this.settings.qualityPreference, { allowVolume: true });
          if (soft.accepted) {
            volumeRanked.push({ cand, score: soft.score, volume: true });
            continue;
          }
        }
        droppedAtNames.push({ name: cand.title || "", indexer: cand.indexer, reason: pre.reasons[0] || "no reason" });
        continue;
      }
      if (pre.maybe) {
        maybes.push({ cand, score: pre.score, shareArtist: (pre.artistRatio ?? 0) >= 0.6 });
        continue;
      }
      preRanked.push({ cand, score: pre.score });
    }
    // The few "maybe" releases that are listed: those whose name shares the artist first, then the
    // largest (the likeliest to be a compilation or an edition holding the song).
    maybes.sort((a, b) => Number(b.shareArtist) - Number(a.shareArtist) || (b.cand.size || 0) - (a.cand.size || 0) || b.score - a.score);
    volumeRanked.sort((a, b) => b.score - a.score);
    for (const v of volumeRanked.slice(MAX_VOLUME_PROBES)) {
      droppedAtNames.push({ name: v.cand.title || "", indexer: v.cand.indexer, reason: "different volume" });
    }
    const maybeRanked = maybes.slice(0, MAX_MAYBE_PROBES).map(({ cand, score }) => ({ cand, score }));
    for (const m of maybes.slice(MAX_MAYBE_PROBES)) {
      droppedAtNames.push({ name: m.cand.title || "", indexer: m.cand.indexer, reason: "name does not tie it to the song (beyond the few listed)" });
    }

    if (skipRefs.size > 0 && !trackQuery) {
      // A search that goes on (the host came back, or the track was not served): the names that carry
      // the album's artist and title, not looked at yet, come before the rest.
      const coreKey = ` ${normalizeTitleKey(coreReleaseTitle(album.title))} `;
      const artKey = normalizeTitleKey(album.artistName).split(" ").filter((w) => w.length >= 2 && w !== "the");
      for (const r of preRanked) {
        const key = ` ${normalizeTitleKey(r.cand.title || "")} `;
        if (coreKey.trim().length >= 3 && key.includes(coreKey) && artKey.every((w) => key.includes(` ${w} `))) r.score += 15;
      }
    }
    if (placeHint) {
      // A requested box set: the folder of the sub-album (or the disc) the track is known to sit on is probed first.
      const discRe = placeHint.disc > 0 ? new RegExp(`(?:^|[^a-z0-9])(?:cd|disc|disk|d)\\s*0?${placeHint.disc}(?![0-9])`, "i") : null;
      for (const r of preRanked) {
        const key = ` ${normalizeTitleKey(r.cand.title || "")} `;
        const folderHit = placeHint.folderWords.length >= 2 && placeHint.folderWords.every((w) => key.includes(` ${w} `));
        if (folderHit || (discRe && discRe.test(r.cand.title || ""))) r.score += 40;
      }
    }
    if (trackQuery && !wantedTrack && songTitle) {
      // The track is not on the album's list, so an album edition cannot be judged to hold it: the releases
      // whose name carries the song (a single, the song's own folder) are probed before the album-like names.
      const songKey = normalizeTitleKey(coreTrackTitle(songTitle));
      if (songKey.split(" ").length >= 2) {
        // The whole song title as a phrase in the name, not followed by more title words ("Love Story Again").
        const phraseRe = new RegExp(`(?:^|[\\s\\-_.\\[(])${songKey.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?=$|\\s*[-_\\[(]|\\s+(?:feat|ft|featuring|with|cds|cdm|cds|single|flac|mp3|web|\\d{4})\\b)`);
        for (const r of preRanked) {
          const raw = String(r.cand.title || "").toLowerCase().replace(/['’`´]/g, "").replace(/[._]+/g, " ").replace(/\s+/g, " ");
          if (phraseRe.test(raw)) r.score += 100;
        }
      }
    }
    preRanked.sort((a, b) => b.score - a.score);
    // Guarantee cached Debrid candidates are probed first (up to 6) before Usenet NZB fetches,
    // and deduplicate Usenet candidates by normalized release title so 4 identical scene RAR reposts
    // never burn all probe slots ahead of unpacked P2P releases.
    const debridRanked = preRanked.filter((x) => !isUsenetCandidate(x.cand) && !isPluginCandidate(x.cand));
    // Source-plugin releases (a peer-to-peer network behind a plugin) are the last resort:
    // they are asked only after everything Usenet and Debrid offered.
    const pluginRanked = preRanked.filter((x) => isPluginCandidate(x.cand));
    const usenetAll = preRanked.filter((x) => isUsenetCandidate(x.cand));
    const usenetDedup: Array<{ cand: SourceCandidate; score: number }> = [];
    const seenUsenetTitle = new Set<string>();
    for (const u of usenetAll) {
      const tk = normalizeText(u.cand.title || "");
      if (tk && seenUsenetTitle.has(tk)) continue;
      if (tk) seenUsenetTitle.add(tk);
      usenetDedup.push(u);
    }

    // Real-Debrid, AllDebrid, and Debrid-Link return ErrUnsupported from bulk debrid_check,
    // so debrid_check reports cached=false for every hash even when torrents are cached.
    // When bulk debrid_check confirmed 0 cached torrents, pass the top 4 well-matched torrents
    // to release_files so Ether's ListReleaseFiles can probe cache & file lists on demand.
    const unconfirmedDebrid: Array<{ cand: SourceCandidate; score: number }> = [];
    if (debridRanked.length === 0) {
      for (const cand of rawCandidates) {
        if (isUsenetCandidate(cand) || cand.cached) continue;
        if (!cand.infoHash && !cand.magnet) continue;
        if (skipRefs.size > 0 && skipRefs.has(candidateRefOf(cand))) continue;
        const pre = scoreOf(cand, true);
        if (!pre.accepted || pre.maybe || pre.score < 45) continue;
        unconfirmedDebrid.push({ cand, score: pre.score });
      }
      unconfirmedDebrid.sort((a, b) => {
        if (b.score !== a.score) return b.score - a.score;
        return (b.cand.seeders || 0) - (a.cand.seeders || 0);
      });
    }

    // Posts named like one file (.par2, .sfv, .vol01+02 ...) go after every other candidate: kept, not dropped,
    // because an indexer sometimes names a whole release after its first file.
    const nonAlbumNamed: Array<{ cand: SourceCandidate; score: number }> = [];
    // U4 (demoteTrackPosts, album query only: in a song query a small single-track post can be the answer): the same for a post that is one
    // part of a larger post (`[3/37] - "..."`) or too small for the album, plugin sources excluded. Applied after the name ranking, so these
    // posts never take one of the MAX_USENET_PROBES slots from a real release.
    const demoteTrackPosts = this.settings.demoteTrackPosts !== "off" && !trackQuery;
    if (skipNonAlbum || demoteTrackPosts) {
      for (let i = usenetDedup.length - 1; i >= 0; i--) {
        const c = usenetDedup[i].cand;
        if (
          (skipNonAlbum && nonAlbumPostName(c.title)) ||
          (demoteTrackPosts && !isPluginCandidate(c) && (partOfLargerPost(c.title) || tooSmallForAlbum(c.size, album.tracks.length)))
        ) nonAlbumNamed.unshift(...usenetDedup.splice(i, 1));
      }
    }
    const demotedSet = new Set(nonAlbumNamed);
    const ordered = [
      ...debridRanked.slice(0, 6),
      ...usenetDedup.slice(0, MAX_USENET_PROBES),
      ...unconfirmedDebrid.slice(0, 4),
      ...pluginRanked.slice(0, MAX_PLUGIN_PROBES),
      ...maybeRanked,
      ...volumeRanked.slice(0, MAX_VOLUME_PROBES),
      ...nonAlbumNamed,
    ];
    this.env.log(
      "info",
      `resolve-album: ${album.id} raw=${rawCandidates.length} debridChecked=${hashesToCheck.length} preRanked=${preRanked.length} debrid=${debridRanked.length} usenet=${usenetDedup.length} unconfirmedDebrid=${Math.min(4, unconfirmedDebrid.length)} plugin=${pluginRanked.length} maybe=${maybeRanked.length}/${maybes.length} volume=${Math.min(volumeRanked.length, MAX_VOLUME_PROBES)}${nonAlbumNamed.length > 0 ? ` nonAlbumDemoted=${nonAlbumNamed.length}` : ""}${unscored > 0 ? ` unscored=${unscored}` : ""} took=${this.env.now() - startMs}ms`
    );
    {
      const rankedLine = formatRankedCandidates(
        album.id,
        trackQuery ? "song" : "album",
        ordered.map((r) => ({ title: r.cand.title, indexer: r.cand.indexer, size: r.cand.size, score: r.score, ...(demotedSet.has(r) ? { demoted: true } : {}) }))
      );
      if (rankedLine) this.env.log("debug", rankedLine);
    }
    const droppedLine = formatDroppedAtNameRanking(album.id, droppedAtNames, rawCandidates.length);
    if (droppedLine) this.env.log("debug", droppedLine);
    // Only the album's own search carries leftovers (a song query's candidates are another list).
    if (leftover.length > 0 && !trackQuery) this.cache.set(unscoredKey(album.id), leftover.slice(0, 60).map(compactCandidateForMemo), STAGE_CACHE_TTL_MS);
    return { ordered, rawCount: totalRawFromIndexer, deferredInFlight: false, incomplete, ageMs: lastAgeMs, unscored: leftover.length };
  }

  /**
   * On-demand sampled NNTP availability check (#665) for a matched Usenet NZB candidate.
   * Respects the 20/min/plugin rate limit (capped per album), refuses background execution,
   * and gracefully degrades to "unknown" on older hosts or transient/429 errors.
   */
  private checkUsenetAvailability(
    albumId: string,
    cand: SourceCandidate,
    stage: ResolveStage,
    allowUsenetCheck: boolean,
    startMs: number,
    wantedFile?: { index: number; name: string }
  ): "available" | "dead" | "deadFile" | "unknown" | "defer" {
    if (!allowUsenetCheck || stage.usenetCheckDisabled || !cand.nzbUrl) return "unknown";
    // The check started beside this candidate's listing already answered ok: no second check after the match.
    // checkWantedFile: that check sampled the whole release (on a loose-file release, maybe only cover art), so for a loose file of the
    // wanted track it does not stand in for the check of that file; it is the answer only when no further check can be made.
    const besideOk = stage.beside?.[candidateRefOf(cand)]?.s === "ok";
    const rehint = besideOk && Boolean(wantedFile) && this.settings.checkWantedFile !== "off";
    if (besideOk && !rehint) {
      this.env.log("debug", `resolve-album: usenet_check of ${albumId} "${(cand.title || "").slice(0, 60)}" reused from the one started beside the listing`);
      return "available";
    }
    const noMore = (): "available" | "unknown" => {
      if (!rehint) return "unknown";
      this.env.log("debug", `resolve-album: usenet_check of ${albumId} "${(cand.title || "").slice(0, 60)}" no check left for the wanted file; the one beside the listing stands`);
      return "available";
    };
    const used = stage.usenetChecksUsed || 0;
    if (used >= MAX_USENET_CHECKS_PER_ALBUM) return noMore();
    // The host answered this check "still running" a moment ago: not asked again before PENDING_REASK_MIN_MS (no host call,
    // no token of the host's check limit, no allowance or deferral used).
    {
      const prev = stage.checkPolls?.[candidateRefOf(cand)];
      const sinceLast = typeof prev === "object" && prev ? this.env.now() - prev.last : Infinity;
      if (sinceLast >= 0 && sinceLast < PENDING_REASK_MIN_MS) return "defer";
    }
    // Too late in this slice to fit inside Ether's 5 s deadline: check first thing next slice.
    // checkInSameCall=fast: a play call's check ignores the slice cutoff and the long-operation quota (the hard budget still applies).
    const sameCall = this.fast && this.settings.checkInSameCall === "fast";
    if (sameCall ? !this.canStart("long", USENET_CHECK_WORST_MS, true) : this.env.now() - startMs >= USENET_CHECK_START_CUTOFF_MS || !this.canStart("long", USENET_CHECK_WORST_MS)) {
      // A real deadline too short for a check: put off without counting, so short late-chain slices never turn into "verified unchecked".
      if (this.shortDeadline) return "defer";
      // A candidate is put off at most MAX_CHECK_DEFERRALS times: then it is verified unchecked (no health bonus).
      const ref = candidateRefOf(cand);
      const deferrals = stage.deferrals || (stage.deferrals = {});
      if ((deferrals[ref] || 0) >= MAX_CHECK_DEFERRALS) {
        this.env.log("debug", `resolve-album: usenet_check for ${albumId} "${(cand.title || "").slice(0, 60)}" put off ${deferrals[ref]} times, verified unchecked`);
        return noMore();
      }
      deferrals[ref] = (deferrals[ref] || 0) + 1;
      return "defer";
    }
    if (!this.takeAskCheck()) return noMore();
    const checkAt = this.beginBlocking("long", `usenet_check "${cand.title}"`);
    const checkStartedAt = this.env.now();

    stage.usenetChecksUsed = used + 1;
    // checkWantedFile: the check names the wanted track's file, as the host's own listing gave it (fileIndex = the NZB document index,
    // file = its path; the host matches the basename and answers wrong content when the pair does not fit).
    let hinted = Boolean(wantedFile) && this.settings.checkWantedFile !== "off";
    try {
      let res: ReturnType<HostEnv["sources"]["resolve"]>;
      try {
        const ask = (withHint: boolean) =>
          this.env.sources.resolve({
            kind: "usenet_check",
            candidate: withHint && wantedFile ? { ...cand, fileIndex: wantedFile.index, file: wantedFile.name } : cand,
            nzbUrl: cand.nzbUrl,
            // A play call with a real deadline: the host stops waiting for the check in time and answers "started" (a host that does not know the field ignores it).
            ...(this.fast && this.deadlineMode ? { timeoutMs: Math.max(LISTING_MIN_TIMEOUT_MS, this.limits().hardMs - (this.env.now() - this.callAt)) } : {}),
          });
        try {
          res = ask(hinted);
        } catch (err) {
          rethrowHostFault(err);
          // The extra check of a release whose beside/early check was ok: any failure leaves things as if it had not been asked.
          if (rehint) {
            this.env.log("debug", `resolve-album: usenet_check of the wanted file failed (${String(err).slice(0, 100)}); the one beside the listing stands`);
            return "available";
          }
          if (!hinted || /rate_limited|429|timeout|timed out/i.test(String(err))) throw err;
          // A host error (wrong content, no file checker) to a hinted check is not a dead release: ask as before, whole release.
          stage.usenetChecksUsed = (stage.usenetChecksUsed || 0) + 1;
          hinted = false;
          this.env.log("debug", `resolve-album: usenet_check of the wanted file refused by the host (${String(err).slice(0, 100)}); asking for the whole release`);
          res = ask(false);
        }
      } finally {
        this.endBlocking(checkAt);
      }
      const verdict = res?.candidates?.[0]?.usenetCheck;
      if (rehint && (!verdict || typeof verdict.available !== "boolean")) {
        // No verdict from the extra check (still running, timeout, odd answer): the check beside the listing stands.
        this.env.log("debug", `resolve-album: usenet_check of the wanted file gave no verdict; the one beside the listing stands`);
        return "available";
      }
      if (!verdict || typeof verdict.available !== "boolean") {
        // The host stopped waiting at the timeoutMs this call sent: the check goes on there. Keep the listing, check first
        // next slice (it joins the host's flight). Counted apart from the normal deferrals, so a slow check is not
        // turned into "verified unchecked" after two polls. A host without `started` answered for good: unknown, as before.
        if (res?.started === true) {
          const ref = candidateRefOf(cand);
          const polls = stage.checkPolls || (stage.checkPolls = {});
          const now = this.env.now();
          const old = polls[ref];
          // A number is a stage cached before the time was kept: its first answer counts as now.
          let prev = typeof old === "object" && old ? old : { n: typeof old === "number" ? old : 0, since: now, last: now };
          // A gap this long since the last "still running" answer means a new press: the host's flight is a new one.
          if (now - prev.last > PENDING_STALE_GAP_MS) prev = { n: 0, since: now, last: now };
          const n = prev.n + 1;
          polls[ref] = { n, since: prev.since, last: now };
          const waited = now - prev.since;
          const title = (cand.title || "").slice(0, 60);
          if (n > MAX_PENDING_CHECK_POLLS || waited >= PENDING_CHECK_GIVE_UP_MS) {
            this.env.log("info", `resolve-album: usenet_check still running on host "${title}" after ${n} polls waited=${waited}ms; verified unchecked`);
            return "unknown";
          }
          this.env.log("info", `resolve-album: usenet_check still running on host "${title}" polls=${n} waited=${waited}ms`);
          // Each poll is a host call that takes a token from the host's 20/min usenet_check limit, so it stays counted
          // against the album's MAX_USENET_CHECKS_PER_ALBUM (once that is used up, later copies are verified unchecked).
          return "defer";
        }
        return "unknown";
      }
      if (!verdict.available && hinted) {
        // The wanted track's file is incomplete: the release is dropped for this track only (not remembered as unplayable).
        this.env.log(
          "info",
          `resolve-album: drop usenet ${albumId} "${(cand.title || "").slice(0, 60)}" for this track: wanted file incomplete file="${wantedFile?.name}" reason=${verdict.reason || "unavailable"} missing=${verdict.missing}/${verdict.checked} cached=${Boolean(verdict.cached)} in ${this.env.now() - checkStartedAt}ms`
        );
        return "deadFile";
      }
      if (!verdict.available) {
        this.env.log(
          "info",
          `resolve-album: drop dead usenet ${albumId} "${(cand.title || "").slice(0, 60)}" reason=${verdict.reason || "unavailable"} missing=${verdict.missing}/${verdict.checked} cached=${Boolean(verdict.cached)} playbackFailed=${Boolean(verdict.playbackFailed)} in ${this.env.now() - checkStartedAt}ms`
        );
        if (CONCLUSIVE_DEAD_REASON_RE.test(String(verdict.reason || ""))) this.rememberUnplayable(cand, String(verdict.reason));
        return "dead";
      }
      this.env.log(
        "info",
        `resolve-album: usenet_check ok ${albumId} "${(cand.title || "").slice(0, 60)}" checked=${verdict.checked} missing=${verdict.missing} cached=${Boolean(verdict.cached)} in ${this.env.now() - checkStartedAt}ms`
      );
      return "available";
    } catch (err) {
      rethrowHostFault(err);
      // Older Ether versions without usenet_check or rate_limited (429): disable for the
      // remainder of this resolve and keep the candidate rather than failing playback.
      stage.usenetCheckDisabled = true;
      this.env.log("debug", `resolve-album: usenet_check skipped (${String(err).slice(0, 120)})`);
      return "unknown";
    }
  }

  /**
   * checkBesideListing: a usenet_check for the candidate whose listing the host is still running (asked on the poll after the
   * listing started, never with it, so the NZB is fetched once). The host keeps a check that
   * outlasts the short wait running (it answers "started"); the next poll of the candidate asks again. "dead" when
   * the check says so: the candidate is dropped without waiting for its listing. An "ok" is kept for after the match.
   * At least one of the album's checks is left for that final check.
   */
  private checkBeside(stage: ResolveStage, cand: SourceCandidate, allowUsenetCheck: boolean): "dead" | "none" {
    if ((this.settings.checkBesideListing ?? checkBesideDefault) === false || !allowUsenetCheck || stage.usenetCheckDisabled || stage.besideOff) return "none";
    if (!cand.nzbUrl || !isUsenetCandidate(cand)) return "none";
    // A metered indexer (NinjaCentral: 300 grabs a day): no check beside the listing. Its files are not known here, and a check that
    // starts before the listing's NZB is in the vault fetches it a second time. The check after the match covers it.
    if (/ninjacentral/i.test(`${cand.indexer || ""} ${cand.indexerId || ""}`)) return "none";
    const ref = candidateRefOf(cand);
    // Only once the host's listing of this candidate is running ("listing still running on host"): its NZB fetch is then done or
    // under way and the check finds the NZB in the vault. Never before or together with the listing's start.
    const held = stage.pendingListing;
    if (held?.ref !== ref || (held.last !== undefined && this.env.now() - held.last > PENDING_STALE_GAP_MS)) return "none";
    const map = stage.beside || (stage.beside = {});
    const rec = map[ref];
    if (rec?.s === "dead") return "dead";
    if (rec?.s === "ok") return "none";
    const startedAt = this.env.now();
    if (!this.takeAskCheck()) return "none";
    if (rec) {
      if (rec.n >= MAX_BESIDE_ASKS || startedAt - rec.last < PENDING_REASK_MIN_MS) return "none";
    } else {
      const used = stage.usenetChecksUsed || 0;
      if (used > MAX_USENET_CHECKS_PER_ALBUM - 2) return "none";
      if (!this.canStart("short", BESIDE_CHECK_WORST_MS)) return "none";
      stage.usenetChecksUsed = used + 1;
      this.callStats.cb++;
    }
    const title = (cand.title || "").slice(0, 60);
    let res: ReturnType<HostEnv["sources"]["resolve"]>;
    try {
      res = this.env.sources.resolve({ kind: "usenet_check", candidate: cand, nzbUrl: cand.nzbUrl, timeoutMs: BESIDE_WAIT_MS });
    } catch (err) {
      rethrowHostFault(err);
      stage.besideOff = true;
      this.env.log("debug", `resolve-album: usenet_check beside the listing skipped (${String(err).slice(0, 120)})`);
      return "none";
    } finally {
      this.blockingMs += Math.max(0, this.env.now() - startedAt);
    }
    const now = this.env.now();
    const n = (rec?.n ?? 0) + 1;
    const verdict = res?.candidates?.[0]?.usenetCheck;
    if (!verdict || typeof verdict.available !== "boolean") {
      if (res?.started === true) {
        map[ref] = { s: "started", n, last: now };
        this.env.log("debug", `resolve-album: usenet_check beside the listing of "${title}" still running on host asks=${n}`);
      } else {
        stage.besideOff = true;
      }
      return "none";
    }
    if (!verdict.available) {
      map[ref] = { s: "dead", n, last: now };
      this.env.log(
        "info",
        `resolve-album: drop dead usenet ${stage.album.id} "${title}" reason=${verdict.reason || "unavailable"} missing=${verdict.missing}/${verdict.checked} cached=${Boolean(verdict.cached)} playbackFailed=${Boolean(verdict.playbackFailed)} beside the listing in ${now - startedAt}ms`
      );
      if (CONCLUSIVE_DEAD_REASON_RE.test(String(verdict.reason || ""))) this.rememberUnplayable(cand, String(verdict.reason));
      return "dead";
    }
    map[ref] = { s: "ok", n, last: now };
    this.env.log("info", `resolve-album: usenet_check ok ${stage.album.id} "${title}" beside the listing checked=${verdict.checked} missing=${verdict.missing} cached=${Boolean(verdict.cached)}`);
    return "none";
  }

  /** Logs once per call that pluginCopyFirstCall answered: a plugin copy of a fast-opening source serves the wanted track and no other kind is verified. */
  private pcfLog(stage: ResolveStage, serving: VerifiedAlbumRelease[]): void {
    if (!this.pcfYield || this.pcfLogged || serving.length === 0 || !serving.every((v) => v.sourceKind === "plugin")) return;
    const v = serving[0];
    this.pcfLogged = true;
    this.env.log("info", `plugin-copy-first-call ${stage.wantedTitle || stage.wantedId || stage.album.id} source=${v.candidate?.pluginRelease?.plugin || "?"} at=${this.env.now() - (this.play?.first ?? this.callAt)}`);
  }

  /** U5: the play is older than PLAY_HOLD_MAX_MS (a play call, not a background job or an upgrade ask). */
  private playHoldExpired(): boolean {
    if (!this.fast || this.backgroundJob || this.askActive || !this.play) return false;
    return this.env.now() - this.play.first >= PLAY_HOLD_MAX_MS;
  }

  /** A plugin copy of this play passed listing and matching for the wanted track (play.cp holds its ref): "stalled" needs 1 slice, not STALL_SLICES. */
  private playHasPluginCopy(): boolean {
    return Object.keys(this.play?.cp || {}).some((k) => k.startsWith("plg:"));
  }

  /** pluginCopyFirstCall: the plugin ids (settings list) whose copies may answer the first call. */
  private pcfSources(): Set<string> {
    const raw = typeof this.settings.pluginCopyFirstCallSources === "string" ? this.settings.pluginCopyFirstCallSources : "community.slsksource,community.easynews-music";
    return new Set(raw.split(",").map((x) => x.trim()).filter(Boolean));
  }

  private pcfEligible(c: SourceCandidate): boolean {
    return isPluginCandidate(c) && this.pcfSources().has(String(c.pluginRelease!.plugin));
  }

  /**
   * pluginCopyFirstCall: in the first call of a play (no background job, no upgrade ask), once the early check of the leading
   * Usenet listing has said "still running", is there a plugin copy of a fast-opening source (pluginCopyFirstCallSources) not listed
   * yet, in this stage's shortlist or in the song query kicked off beside the album search? Then the call stops waiting for the
   * Usenet listing (it stays pending on the host) and the plugin copy is listed first. Sets pcfYield.
   */
  private pluginCopyYield(stage: ResolveStage): boolean {
    if (this.pcfYield) return true;
    if (this.settings.pluginCopyFirstCall === "off" || !this.fast || !this.deadlineMode || this.backgroundJob || this.askActive || this.rescueActive) return false;
    const play = this.play;
    if (!play || this.callAt - play.first > 1000 || stage.pcfDone) return false;
    const listedRefs = new Set([...(stage.skipRefs || []), ...stage.preRanked.slice(0, stage.nextIdx).map((x) => candidateRefOf(x.cand))]);
    const inShortlist = stage.preRanked.some((x, i) => i >= stage.nextIdx && this.pcfEligible(x.cand) && !listedRefs.has(candidateRefOf(x.cand)));
    let inSong = false;
    if (!inShortlist && !stage.trackPhase && this.songKickKey) {
      let memo = this.cache.get<SearchQueryMemo>(this.songKickKey, { fresh: true });
      // U8: the kicked query's memo is "inflight" with no candidates (the host holds the answer, the plugin reads it only when it asks
      // again). Ask once, 500 ms at most, so the memo fills; nothing back in time = as before.
      if (!memo?.candidates?.length && !this.songReasked && this.songKickAlbum && this.songKickQuery) {
        this.songReasked = true;
        const at = this.env.now();
        const opsBefore = this.blockingOps;
        const res = this.runMemoizedIndexerSearch(this.songKickAlbum, this.songKickQuery, this.settings.newznabCategories, PENDING_REASK_WAIT_MS, true, undefined, "short");
        // The re-ask only reads what the host holds (about 35 ms live, 500 ms at most, its time still counts in blockingMs and tooLateFor):
        // it does not use up an operation of the quota, or the plugin listing it is meant to allow would have none left.
        if (this.blockingOps > opsBefore) this.blockingOps = opsBefore;
        this.env.log("debug", `plugin-copy-first-call: song query re-asked at the yield, returned=${res.candidates.length} in ${this.env.now() - at}ms`);
        memo = this.cache.get<SearchQueryMemo>(this.songKickKey, { fresh: true });
      }
      inSong = Boolean(memo?.candidates?.some((c) => this.pcfEligible(c)));
    }
    if (!inShortlist && !inSong) return false;
    this.pcfYield = true;
    return true;
  }

  /**
   * earlyCheckMs: how long the first release_files ask of this candidate may wait (0 = no early check: the ask waits for the
   * call's whole budget as before). Decided with no side effects, before the ask, and only when a check can follow it:
   * a play call with a real deadline, a Usenet candidate with an nzbUrl, checks allowed, this candidate's first listing,
   * allowance left (the one reserved for the check after the match stays), operation quota and time for the ask plus the check.
   */
  private earlyCheckWait(stage: ResolveStage, cand: SourceCandidate, allowUsenetCheck: boolean): number {
    const ms = this.settings.earlyCheckMs ?? 0;
    if (!(ms > 0) || !this.fast || !this.deadlineMode) return 0;
    if ((this.settings.checkBesideListing ?? checkBesideDefault) === false || !allowUsenetCheck || stage.usenetCheckDisabled || stage.besideOff) return 0;
    if (!cand.nzbUrl || !isUsenetCandidate(cand)) return 0;
    // A metered indexer (NinjaCentral) is allowed here, unlike beside the listing (checkBeside): this check starts only after the
    // listing has run earlyCheckMs, and the host joins a running NZB fetch or reads the vault (orchestration/artifacts/check-first/vault.md).
    const ref = candidateRefOf(cand);
    if (stage.beside?.[ref] || stage.pendingListing?.ref === ref) return 0;
    // U3.2: own caps (per call, per stage) instead of the album's check allowance, so the third and later listing of a press are checked too.
    if ((this.callStats.ce ?? 0) >= MAX_EARLY_CHECKS_PER_CALL || (stage.earlyChecksUsed || 0) >= MAX_EARLY_CHECKS_PER_STAGE) return 0;
    // Inside an upgrade ask the last check stays for the check after the match.
    if (this.askChecksLeft !== null && this.askChecksLeft <= 1) return 0;
    const lim = this.limits();
    // The listing is one operation; the early check is a short one beside it, so a quota of at least two is needed.
    if (this.blockingOps + 1 >= lim.total) return 0;
    const elapsed = this.env.now() - this.callAt;
    const wait = Math.min(ms, lim.hardMs - elapsed);
    // After the wait the check must still fit in the call.
    if (elapsed + wait + EARLY_CHECK_MIN_LEFT_MS > lim.hardMs) return 0;
    return wait;
  }

  /**
   * earlyCheckMs: the usenet_check for a candidate whose listing is still running after earlyCheckMs, asked in the same call.
   * "dead": the release is dropped (a conclusive reason is remembered as unplayable); "ok": kept in stage.beside for after the
   * match; "none": no verdict (still running, refused, no time): the caller takes the pending path and checkBeside carries on.
   */
  private earlyCheck(stage: ResolveStage, cand: SourceCandidate, listedForMs: number): "dead" | "ok" | "none" | "running" {
    const ref = candidateRefOf(cand);
    const left = this.limits().hardMs - (this.env.now() - this.callAt);
    const wait = Math.min(EARLY_CHECK_WAIT_MS, left);
    if (wait < EARLY_CHECK_MIN_LEFT_MS || !this.canStart("short", wait)) return "none";
    if (!this.takeAskCheck()) return "none";
    stage.earlyChecksUsed = (stage.earlyChecksUsed || 0) + 1;
    this.callStats.cb++;
    this.callStats.ce++;
    const map = stage.beside || (stage.beside = {});
    const title = (cand.title || "").slice(0, 60);
    const startedAt = this.env.now();
    let res: ReturnType<HostEnv["sources"]["resolve"]>;
    try {
      res = this.env.sources.resolve({ kind: "usenet_check", candidate: cand, nzbUrl: cand.nzbUrl, timeoutMs: wait });
    } catch (err) {
      rethrowHostFault(err);
      stage.besideOff = true;
      this.env.log("debug", `resolve-album: early usenet_check skipped (${String(err).slice(0, 120)})`);
      return "none";
    } finally {
      this.blockingMs += Math.max(0, this.env.now() - startedAt);
    }
    const now = this.env.now();
    const verdict = res?.candidates?.[0]?.usenetCheck;
    if (!verdict || typeof verdict.available !== "boolean") {
      if (res?.started === true) {
        // Not recorded in stage.beside: the check after the match joins the host's running check in this same call.
        this.env.log("debug", `resolve-album: early usenet_check of "${title}" still running on host after its listing ran ${listedForMs}ms`);
        return "running";
      }
      stage.besideOff = true;
      return "none";
    }
    if (!verdict.available) {
      map[ref] = { s: "dead", n: 1, last: now };
      this.env.log(
        "info",
        `resolve-album: drop dead usenet ${stage.album.id} "${title}" reason=${verdict.reason || "unavailable"} missing=${verdict.missing}/${verdict.checked} cached=${Boolean(verdict.cached)} playbackFailed=${Boolean(verdict.playbackFailed)} early check after its listing ran ${listedForMs}ms, in ${now - startedAt}ms`
      );
      if (CONCLUSIVE_DEAD_REASON_RE.test(String(verdict.reason || ""))) this.rememberUnplayable(cand, String(verdict.reason));
      return "dead";
    }
    map[ref] = { s: "ok", n: 1, last: now };
    this.env.log("info", `resolve-album: usenet_check ok ${stage.album.id} "${title}" early check after its listing ran ${listedForMs}ms checked=${verdict.checked} missing=${verdict.missing} cached=${Boolean(verdict.cached)}`);
    return "ok";
  }

  /** A candidate's release_files: the answer kept from the slice that deferred its usenet_check,
   * else asked now. Null when listing failed; "pending" when the host is still listing it (its flight goes on). */
  private listReleaseFiles(
    stage: { listed?: ListedCandidate },
    cand: SourceCandidate,
    capWait = true,
    /** earlyCheckMs: the album's stage and whether checks are allowed; set only by probeSingleCandidate. */
    earlyCtx?: { stage: ResolveStage; allowUsenetCheck: boolean },
    /** U3.1: a short re-ask of a pending listing: the ask waits at most this long and counts as a short operation. */
    shortWaitMs = 0
  ): ListedCandidate | null | "pending" | "dead" {
    const ref = candidateRefOf(cand);
    const kept = stage.listed;
    if (kept && kept.ref === ref) {
      stage.listed = undefined;
      return kept;
    }
    let files: ReleaseFile[] = [];
    let cached = Boolean(cand.cached);
    let probeSkipped = false;
    // A full listing a detached start already returned (an old host answers a detached ask with the listing).
    const early = this.earlyListings.get(ref);
    if (early) {
      this.earlyListings.delete(ref);
      return early;
    }
    // earlyCheckMs: the first ask waits only that long when a check can follow it (decided before the ask, no side effects).
    const earlyWait = earlyCtx && capWait ? this.earlyCheckWait(earlyCtx.stage, cand, earlyCtx.allowUsenetCheck) : 0;
    const listAt = this.fast ? this.beginBlocking(this.fallbackListing || shortWaitMs > 0 ? "short" : "long", `release_files "${String(cand.title).slice(0, 50)}"`) : 0;
    this.noteListing();
    try {
      let res: ReturnType<HostEnv["sources"]["resolve"]>;
      try {
        res = this.env.sources.resolve(this.releaseFilesQuery(cand, false, capWait, earlyWait, shortWaitMs));
      } finally {
        if (this.fast) this.endBlocking(listAt);
        if (isPluginCandidate(cand)) this.lastPluginListMs = Math.max(0, this.env.now() - listAt);
      }
      if (earlyWait > 0 && earlyCtx && res?.started === true && !(res?.candidates?.[0]?.files && Array.isArray(res.candidates[0].files) && res.candidates[0].files.length > 0)) {
        const verdict = this.earlyCheck(earlyCtx.stage, cand, this.env.now() - listAt);
        if (verdict === "dead") return "dead";
        // pluginCopyFirstCall: the Usenet listing is still running and a fast plugin copy is waiting to be listed: stop waiting here.
        if ((verdict === "none" || verdict === "running") && this.pluginCopyYield(earlyCtx.stage)) return "pending";
        // U6 (secondListingAfterMs > 0): the leading listing is still running, so the next ranked Usenet candidate starts detached now.
        // Any verdict but "dead" (a dead release returned above): the listing is still running either way.
        if ((this.settings.secondListingAfterMs ?? 0) > 0) this.startSecondListing(earlyCtx.stage, this.env.now() - listAt);
        // U3.3: the check had no verdict because it was still running (a slow NZB fetch): join the listing until EARLY_RECHECK_AT_MS after its
        // start, then check once more. Only a "dead" answer drops the release, as with the first check.
        let rejoined = false;
        if (verdict === "running" && (this.callStats.ce ?? 0) < MAX_EARLY_CHECKS_PER_CALL && (earlyCtx.stage.earlyChecksUsed || 0) < MAX_EARLY_CHECKS_PER_STAGE && !earlyCtx.stage.besideOff) {
          const until = EARLY_RECHECK_AT_MS - (this.env.now() - listAt);
          const room = this.limits().hardMs - (this.env.now() - this.callAt);
          if (until >= LISTING_MIN_TIMEOUT_MS && room >= until + EARLY_CHECK_MIN_LEFT_MS + EARLY_CHECK_WAIT_MS) {
            const waitAt = this.env.now();
            try {
              res = this.env.sources.resolve(this.releaseFilesQuery(cand, false, capWait, 0, until));
            } finally {
              const took = Math.max(0, this.env.now() - waitAt);
              this.blockingMs += took;
              this.callStats.pMs += took;
            }
            rejoined = true;
            const f = res?.candidates?.[0]?.files;
            if (res?.started === true && !(Array.isArray(f) && f.length > 0)) {
              if (this.earlyCheck(earlyCtx.stage, cand, this.env.now() - listAt) === "dead") return "dead";
              rejoined = false;
            }
          }
        }
        // Any other outcome (ok, still running, error, unknown, no allowance) is no verdict of death: join the host's listing again for what is left of the call. Not a second listing operation
        // (blockingOps/longOps stay as the first ask counted them); its time counts as blocking time.
        if (!rejoined) {
          const left = this.limits().hardMs - (this.env.now() - this.callAt);
          if (left < LISTING_MIN_TIMEOUT_MS) return "pending";
          const rejoinAt = this.env.now();
          try {
            res = this.env.sources.resolve(this.releaseFilesQuery(cand, false, capWait));
          } finally {
            const took = Math.max(0, this.env.now() - rejoinAt);
            this.blockingMs += took;
            this.callStats.pMs += took;
          }
        }
      }
      probeSkipped = res?.probeSkipped === true;
      if (probeSkipped) this.skippedSeen = true;
      const first = res?.candidates?.[0];
      // The host stopped waiting at the timeoutMs this call sent: the listing goes on there, a later call joins it.
      if (res?.started === true && !(first?.files && Array.isArray(first.files) && first.files.length > 0)) return "pending";
      if (first?.files && Array.isArray(first.files)) {
        files = first.files;
      }
      if (typeof first?.cached === "boolean") {
        cached = first.cached;
      } else if (files.length > 0) {
        cached = true;
      }
    } catch (err) {
      rethrowHostFault(err);
      return null;
    }
    return { ref, files, cached, ...(probeSkipped ? { probeSkipped } : {}) };
  }

  /** The release_files ask for a candidate; skipProbe only when the setting says skip (never otherwise). */
  private releaseFilesQuery(cand: SourceCandidate, detach = false, capWait = true, earlyWaitMs = 0, shortWaitMs = 0): SourceQuery {
    return {
      kind: "release_files",
      candidate: cand,
      infoHash: cand.infoHash,
      magnet: cand.magnet,
      ...(this.settings.listingProbe === "skip" && isUsenetCandidate(cand) ? { skipProbe: true } : {}),
      ...(detach ? { detach: true } : {}),
      // A play call with a real deadline: the host stops waiting for the listing in time and answers "started" (a host that does not know the field ignores it).
      ...(capWait && !detach && this.fast && this.deadlineMode && isUsenetCandidate(cand) ? { timeoutMs: Math.max(LISTING_MIN_TIMEOUT_MS, shortWaitMs > 0 ? Math.min(shortWaitMs, this.limits().hardMs - (this.env.now() - this.callAt)) : earlyWaitMs > 0 ? Math.min(earlyWaitMs, this.limits().hardMs - (this.env.now() - this.callAt)) : this.limits().hardMs - (this.env.now() - this.callAt)) } : {}),
    };
  }

  /**
   * resolverParallelListings > 1: starts the listings of the next ranked Usenet candidates on the host without waiting
   * (detach), so the normal listing of each, in rank order, joins a flight already running. An answer without `started`
   * is a full listing (a cached one, or an old host that waited): it is kept and the feature is off for this process.
   * A rate-limit or any error: serial from then on for a minute.
   */
  private startDetachedListings(stage: ResolveStage, fromIdx: number, second = false): boolean {
    const n = second ? 3 : Math.min(3, Math.max(1, Math.round(Number(this.settings.resolverParallelListings) || 1)));
    if (n <= 1 || this.detachOff || this.env.now() < this.detachBlockedUntil) return false;
    for (let i = fromIdx + 1; i < stage.preRanked.length && i < fromIdx + n; i++) {
      const cand = stage.preRanked[i].cand;
      const ref = candidateRefOf(cand);
      if (!isUsenetCandidate(cand) || !cand.nzbUrl) continue;
      // U6: a metered indexer (NinjaCentral, 300 grabs a day) is never started ahead of its turn.
      if (second && /ninjacentral/i.test(`${cand.indexer || ""} ${cand.indexerId || ""}`)) return false;
      if (stage.listed?.ref === ref || this.earlyListings.has(ref)) continue;
      const at = this.detachedAt.get(ref);
      if (at !== undefined && this.env.now() - at < DETACH_MEMORY_MS) continue;
      if (this.detachedAt.size > 200) this.detachedAt.clear();
      if (this.earlyListings.size > 20) this.earlyListings.clear();
      this.detachedAt.set(ref, this.env.now());
      try {
        const askedAt = this.env.now();
        const res = this.env.sources.resolve(this.releaseFilesQuery(cand, true));
        if (res?.started === true) {
          this.env.log("debug", `resolve-album: listing of "${(cand.title || "").slice(0, 60)}" started detached`);
          if (second) return true;
          continue;
        }
        const first = res?.candidates?.[0];
        if (first?.files && Array.isArray(first.files)) {
          this.earlyListings.set(ref, { ref, files: first.files, cached: typeof first.cached === "boolean" ? first.cached : true, ...(res?.probeSkipped === true ? { probeSkipped: true } : {}) });
        }
        // A cached listing answers at once without `started`; an old host (detach ignored) waited for the whole listing.
        // Only a slow answer switches detaching off.
        if (this.env.now() - askedAt >= DETACH_OLD_HOST_MS) {
          this.detachOff = true;
          this.env.log("debug", "resolve-album: the host answered a detached listing slowly with the listing itself; started listings are off");
          return false;
        }
        if (second) return true;
        continue;
      } catch (err) {
        rethrowHostFault(err);
        this.detachedAt.delete(ref);
        this.detachBlockedUntil = this.env.now() + DETACH_BACKOFF_MS;
        this.env.log("debug", `resolve-album: detached listing refused (${String(err).slice(0, 100)}); listing one at a time`);
        return false;
      }
    }
    return false;
  }

  /**
   * U6 secondListingAfterMs: once per stage, after the leading Usenet listing was still running at its early check (and has run at least
   * secondListingAfterMs), the next ranked Usenet candidate (within the next 3 shortlist places, never NinjaCentral) starts detached.
   * At most one extra listing is in flight: inert when resolverParallelListings > 1 (that setting already starts them at t0) and when the
   * stage holds a pending listing other than the leading one. The normal rank-order loop joins the started flight when it reaches it.
   */
  private startSecondListing(stage: ResolveStage, listedForMs: number): void {
    if (stage.secondListingDone || listedForMs < (this.settings.secondListingAfterMs ?? 0)) return;
    if ((Number(this.settings.resolverParallelListings) || 1) > 1) return;
    if (!this.fast || !this.deadlineMode || this.backgroundJob || this.askActive || this.pcfYield) return;
    stage.secondListingDone = true;
    const albumKey = String(stage.album.id);
    const prev = this.secondListingAt.get(albumKey);
    if (prev !== undefined && this.env.now() - prev < DETACH_MEMORY_MS) return;
    if (this.secondListingAt.size > 100) this.secondListingAt.clear();
    if (!this.startDetachedListings(stage, stage.nextIdx - 1, true)) return;
    this.secondListingAt.set(albumKey, this.env.now());
    this.env.log("info", `resolve-album: second listing started after the first ran ${listedForMs}ms (secondListingAfterMs=${this.settings.secondListingAfterMs})`);
  }

  /** Keeps a candidate's listing and rewinds to it: its usenet_check runs first next slice. */
  private deferProbe(stage: { listed?: ListedCandidate; nextIdx: number }, listed: ListedCandidate, match: AlbumFileMatchResult): true {
    stage.listed = { ...listed, match };
    stage.nextIdx--;
    return true;
  }

  private probeSingleCandidate(
    stage: ResolveStage,
    cand: SourceCandidate,
    preScore: number,
    allowUsenetCheck: boolean,
    startMs: number,
    /** Refused by name as another volume: only an exact title of the wanted track makes it a source. */
    volumeLast = false
  ): boolean {
    const album = stage.album;
    const verified = stage.verified;
    const archiveFallbacks = stage.archiveFallbacks;
    const debridFallbacks = stage.debridFallbacks || (stage.debridFallbacks = []);

    const listAt = this.env.now();
    const listingKept = stage.listed?.ref === candidateRefOf(cand);
    let reasked: ListedCandidate | undefined;
    // The host answered this listing "still running" a moment ago: not asked again before PENDING_REASK_MIN_MS. Handled as
    // the pending answer below, without a host call (the stalled rule still runs on the next call).
    {
      const held = stage.pendingListing;
      const sinceLast = held?.ref === candidateRefOf(cand) && typeof held.last === "number" ? this.env.now() - held.last : Infinity;
      if (!listingKept && !this.earlyListings.has(candidateRefOf(cand)) && sinceLast >= 0 && sinceLast < PENDING_REASK_MIN_MS) {
        // U3.1: collect before moving on: one short re-ask of the pending listing per call (the host may have finished it meanwhile).
        const left = this.limits().hardMs - (this.env.now() - this.callAt);
        if (!this.pendingReasked && this.fast && this.deadlineMode && isUsenetCandidate(cand) && left >= PENDING_REASK_WAIT_MS + EARLY_CHECK_MIN_LEFT_MS && this.canStart("short", PENDING_REASK_WAIT_MS)) {
          this.pendingReasked = true;
          const again = this.listReleaseFiles(stage, cand, true, undefined, PENDING_REASK_WAIT_MS);
          if (again && again !== "pending" && again !== "dead") {
            this.env.log("debug", `resolve-album: pending listing of "${(cand.title || "").slice(0, 60)}" collected by a ${PENDING_REASK_WAIT_MS}ms re-ask`);
            reasked = again;
          }
          // Still pending: held.last stays, so the normal poll (and its give-up clock) keeps its 2 s cadence.
        }
        if (!reasked) {
          stage.nextIdx--;
          return true;
        }
      }
    }
    let listed: ListedCandidate | null | "pending" | "dead";
    if (reasked) {
      listed = reasked;
    } else {
      if (!listingKept && !this.earlyListings.has(candidateRefOf(cand)) && this.checkBeside(stage, cand, allowUsenetCheck) === "dead") {
        // Dead by the check: the listing the host may still run is not waited for.
        if (stage.pendingListing?.ref === candidateRefOf(cand)) stage.pendingListing = undefined;
        return false;
      }
      listed = this.listReleaseFiles(stage, cand, true, { stage, allowUsenetCheck });
    }
    if (listed === "dead") {
      // Dead by the early check: the listing the host may still run is not waited for; the next candidate is listed.
      if (stage.pendingListing?.ref === candidateRefOf(cand)) stage.pendingListing = undefined;
      return false;
    }
    if (listed === "pending") {
      // The host is still listing this release. Not waited on again at once: the next call runs the stalled rule
      // (a ready plugin copy first) and then comes back to it, joining the host's flight.
      const ref = candidateRefOf(cand);
      const now = this.env.now();
      const held = stage.pendingListing?.ref === ref ? stage.pendingListing : undefined;
      // A gap this long since the last "still running" answer means a new press: the host's flight is a new one.
      const before = held && !(held.last !== undefined && now - held.last > PENDING_STALE_GAP_MS) ? held : undefined;
      const polls = (before?.polls ?? 0) + 1;
      const waited = now - (before?.since ?? now);
      if (polls > MAX_PENDING_LISTING_POLLS || waited >= PENDING_LISTING_GIVE_UP_MS) {
        this.env.log("info", `resolve-album: listing still running on host "${(cand.title || "").slice(0, 60)}" after ${polls} polls waited=${waited}ms; given up`);
        stage.pendingListing = undefined;
        stage.searchIncomplete = true;
        return false;
      }
      this.env.log("info", `resolve-album: listing still running on host "${(cand.title || "").slice(0, 60)}" polls=${polls} waited=${waited}ms`);
      stage.pendingListing = { ref, since: before?.since ?? now, polls, last: now };
      stage.nextIdx--;
      return true;
    }
    // Listed or failed: either way this candidate is no longer pending on the host.
    if (stage.pendingListing?.ref === candidateRefOf(cand)) stage.pendingListing = undefined;
    if (!listed) {
      stage.searchIncomplete = true;
      return false;
    }
    const files = listed.files;
    const isCached = listed.cached;
    const listedMs = this.env.now() - listAt;

    const isUsenet = isUsenetCandidate(cand);
    if (!isUsenet && !isCached) return false;
    if (files.length === 0) {
      // Cached Debrid torrent whose provider did not return a file list: keep a structured
      // release.track fallback so Ether's debrid.ChooseFile can select the track at acquire time.
      if (!isUsenet && isCached && preScore >= 55) {
        const qual = classifyReleaseQuality(cand.title || "", undefined, this.settings.qualityPreference);
        if (qual.points >= 0) {
          const trackMap: Record<string, TrackFileMapping> = {};
          for (const tr of album.tracks) {
            trackMap[tr.id] = {
              track: buildArchiveTrackHint(tr),
              size: 0,
              mime: qual.mime,
              confidence: 0.65,
            };
          }
          debridFallbacks.push({
            releaseId: candidateRefOf(cand),
            sourceKind: "debrid",
            qualityTier: qual.tier,
            codec: qual.codec,
            mime: qual.mime,
            label: `${qual.label} · Debrid`,
            score: Math.round(preScore * 0.65 * 10) / 10,
            candidate: { ...cand, cached: true },
            isUnconfirmedDebridFallback: true,
            tracks: trackMap,
          });
        }
      }
      return false;
    }

    const matchAt = this.env.now();
    const rawMatch = listed.match ?? this.matchRelease(album, cand.title || "", files);
    let match = rawMatch;
    if (stage.wantedId && stage.wantedTitle && !match.tracks[stage.wantedId] && !album.tracks.some((t) => t.id === stage.wantedId)) {
      // The played track's id is not on the album's list: the file that holds the song by its title is the one
      // the album lists under that same title (a relinked copy of the song). Version words are kept: "(Live)" or a
      // remix is not the studio song, and two tracks with the title leave it undecided (no alias).
      const wantKey = normalizeTitleKey(stage.wantedTitle);
      const held = album.tracks.filter((t) => match.tracks[t.id]);
      let twins = held.filter((t) => normalizeTitleKey(t.title) === wantKey);
      if (twins.length === 0) {
        const wantCore = normalizeText(coreTrackTitle(stage.wantedTitle));
        const wantVer = titleVersionWords(stage.wantedTitle);
        twins = wantCore
          ? held.filter((t) => normalizeText(coreTrackTitle(t.title)) === wantCore && titleVersionWords(t.title) === wantVer)
          : [];
      }
      if (twins.length === 1) match = { ...match, tracks: { ...match.tracks, [stage.wantedId]: match.tracks[twins[0].id] } };
    }
    this.env.log(
      "debug",
      `resolve-album: probe ${album.id} "${(cand.title || "").slice(0, 60)}" files=${files.length} listed in ${listedMs}ms matched in ${this.env.now() - matchAt}ms at=${this.env.now() - startMs}ms`
    );
    if (volumeLast) {
      const wanted = stage.wantedId ? match.tracks[stage.wantedId] : undefined;
      match = match.matched && wanted && wanted.confidence >= 0.95
        ? { ...match, partial: true, tracks: { [stage.wantedId!]: wanted } }
        : { ...match, matched: false, partial: false, tracks: {}, reason: "another volume: the wanted track is not there by an exact title" };
    }
    // A kept listing's slice does not charge the (kept) listing and the match to the check's start cutoff:
    // the check was put off for time already, it starts now.
    const checkStartMs = listingKept ? matchAt : startMs;
    const archiveFiles = files.filter((f) => isArchivePath(f.path));
    const expandedAudioFiles = files.flatMap((f) =>
      Array.isArray(f.members)
        ? f.members.filter((m) => Boolean(m?.path && audioFormatOfPath(m.path)))
        : []
    );
    const totalMembers = files.reduce((n, f) => n + (Array.isArray(f.members) ? f.members.length : 0), 0);
    if (archiveFiles.length > 0) {
      const archExts = Array.from(
        new Set(archiveFiles.map((f) => f.path.split(".").pop()?.toLowerCase() || ""))
      ).join(",");
      this.env.log(
        "debug",
        `resolve-album: archive ${album.id} "${(cand.title || "").slice(0, 60)}" exts=${archExts} vols=${archiveFiles.length} members=${totalMembers} audioMembers=${expandedAudioFiles.length} matched=${match.matched} reason=${match.reason || "ok"}`
      );
      if (totalMembers > 0 && expandedAudioFiles.length === 0) {
        const names = files.flatMap((f) => (Array.isArray(f.members) ? f.members.map((m) => String(m?.path || "")) : [])).filter(Boolean).slice(0, 10);
        this.env.log("debug", `resolve-album: archive ${album.id} "${(cand.title || "").slice(0, 60)}" has no audio members; first ${names.length} of ${totalMembers}: ${names.map((n) => `"${n.slice(0, 80)}"`).join(", ")}`);
      }
    }

    // Complete expanded member listing (single-volume archive — including inspected archives
    // with zero audio members — or multi-volume listing covering >= canonical track count)
    // already revealed the real members and failed album matching. Multi-volume RARs where only
    // volume 1 was peeked still qualify for the structured release.track fallback unless quality
    // itself was rejected.
    const expandedCompleteListing =
      (expandedAudioFiles.length > 0 &&
        (archiveFiles.length <= 1 || expandedAudioFiles.length >= album.tracks.length)) ||
      (archiveFiles.length <= 1 && totalMembers > 0 && expandedAudioFiles.length === 0);
    const expandedQualityRejected =
      expandedAudioFiles.length > 0 &&
      classifyReleaseQuality(cand.title || "", expandedAudioFiles, this.settings.qualityPreference).points < 0;

    // Titles listed twice (a single packed as WAV and as MP3) are not an album's tracks, whatever
    // the title match says: a track picked by name would be ambiguous.
    if (match.matched && match.partial && expandedAudioFiles.length > 0 && archiveMembersContradictAlbum(album, expandedAudioFiles, { duplicatesOnly: true })) {
      match = { ...match, matched: false, partial: false, tracks: {}, reason: "archive members are not this album" };
    }

    if (match.matched) {
      const servesWanted = !stage.wantedId || Boolean(match.tracks[stage.wantedId]);
      const kindTag = isUsenet ? "usenet" : isPluginCandidate(cand) ? "plugin" : "debrid";
      if (match.partial) {
        this.env.log(
          "debug",
          `resolve-album: partial ${album.id} [${kindTag}] "${(cand.title || "").slice(0, 60)}" serves=${Object.keys(match.tracks).length}/${album.tracks.length} tracks requested=${servesWanted ? "yes" : "no"}`
        );
      }
      let healthBonus = 0;
      let droppedForTrack = false;
      if (servesWanted) this.noteAccepted(candidateRefOf(cand));
      // A release that does not hold the wanted track is kept for the album's other tracks
      // without spending one of the few availability checks on it.
      if (isUsenet && servesWanted) {
        // checkWantedFile: a loose file of the wanted track (not an archive member) is named in the check.
        const wm = stage.wantedId ? match.tracks[stage.wantedId] : undefined;
        const wantedFile = wm && !wm.isArchiveMember && typeof wm.fileIndex === "number" && typeof wm.file === "string" && wm.file ? { index: wm.fileIndex, name: wm.file } : undefined;
        const health = this.checkUsenetAvailability(album.id, cand, stage, allowUsenetCheck, checkStartMs, wantedFile);
        if (health === "defer") return this.deferProbe(stage, listed, rawMatch);
        if (health === "dead") {
          return false;
        }
        if (health === "deadFile" && stage.wantedId) {
          droppedForTrack = true;
          // Kept for the album's other tracks: the wanted track's mapping goes, so it no longer serves this track.
          const { [stage.wantedId]: _gone, ...others } = match.tracks;
          if (Object.keys(others).length === 0) return false;
          match = { ...match, partial: true, tracks: others };
        }
        if (health === "available") {
          healthBonus = 8;
        }
      }
      const isPlugin = isPluginCandidate(cand);
      const srcTag = isUsenet ? (match.isArchive ? "Usenet Archive" : "Usenet") : isPlugin ? (cand.indexer || "Source plugin") : "Debrid";
      const coverageBonus = match.partial ? 0 : 35;
      const archivePenalty = match.isArchive ? -3 : 0;
      verified.push({
        releaseId: candidateRefOf(cand),
        sourceKind: isUsenet ? "usenet" : isPlugin ? "plugin" : "debrid",
        qualityTier: match.quality.tier,
        codec: match.quality.codec,
        mime: match.quality.mime,
        label: `${match.quality.label} · ${srcTag}`,
        score: Math.round((preScore + coverageBonus + healthBonus + archivePenalty + match.averageConfidence * 40 + match.quality.points * 0.5) * 10) / 10,
        candidate: isUsenet || isPlugin ? cand : { ...cand, cached: true },
        ...(match.partial ? { partial: true } : {}),
        ...(stage.trackPhase ? { viaSong: true } : {}),
        // lossyUpgrade on: a Usenet release whose usenet_check passed says so (only a checked one may lead over a lossy copy).
        ...(this.settings.lossyUpgrade === "on" && healthBonus > 0 ? { checkedOk: true } : {}),
        tracks: match.tracks,
      });
      if (servesWanted && !droppedForTrack) this.noteChecked(candidateRefOf(cand));
      // Volumes whose members were listed only in part: the release's other tracks may still be
      // picked by the host at open time (the archive fallback below, used if no verified release
      // serves the wanted track).
      if (!(match.partial && isUsenet && archiveFiles.length > 0 && !expandedCompleteListing)) return false;
    }

    if (
      !match.matched && isUsenet && files.length > 0 && (archiveFiles.length === 0 || expandedCompleteListing) &&
      String(match.reason || "").includes("release contains no audio files") &&
      !expandReleaseFiles(files).some((f) => audioFormatOfPath(f.path))
    ) {
      // A plain-file listing or a complete archive listing with no audio: nothing in this release can play, for any track.
      // (A multi-volume archive listing is never complete here: the host may return only a prefix of its members.)
      this.rememberUnplayable(cand, "no audio files in a complete listing");
    }
    if (!match.matched && (!isUsenet || archiveFiles.length === 0 || expandedCompleteListing)) {
      this.env.log(
        "debug",
        `resolve-album: reject ${album.id} [${isUsenet ? "usenet" : isPluginCandidate(cand) ? "plugin" : "debrid"}] "${(cand.title || "").slice(0, 60)}" files=${files.length} reason=${match.reason || "unmatched"}`
      );
    }

    // Archive-packed Usenet fallback when NZB lists .rar/.zip/.7z volumes without a complete
    // expanded audio listing (e.g. uninspected archive or partial multi-volume RAR peek).
    // A partial listing can still show the release is something else (a single packed twice,
    // another album): a track picked from it by name would be wrong or ambiguous.
    // What the listing shows of the audio: archive members and files beside the archives. A release whose visible
    // audio names no track of the album is another album, not one that hides its audio in volumes.
    // Files whose names hold no title word ("01.flac", "Track 01.flac") can not contradict the album by title, and a
    // set of files listed twice (a FLAC folder and an MP3 folder of the same names) is one set.
    const seenNames = new Set<string>();
    const visibleAudioFiles = expandReleaseFiles(files).filter((f) => {
      if (!audioFormatOfPath(f.path)) return false;
      const base = normalizeText((f.path.replace(/\\/g, "/").split("/").pop() || f.path).replace(/\.[^.]+$/, ""));
      if (base.split(" ").every((w) => w === "" || /^\d+$/.test(w) || w === "track" || w === "tr" || w === "disc" || w === "cd")) return false;
      if (f.isArchiveMember) return true;
      if (seenNames.has(base)) return false;
      seenNames.add(base);
      return true;
    });
    const expandedContradictsAlbum = archiveMembersContradictAlbum(album, visibleAudioFiles);
    if (expandedContradictsAlbum && isUsenet && archiveFiles.length > 0 && !expandedCompleteListing) {
      this.env.log(
        "debug",
        `resolve-album: reject ${album.id} [usenet] "${(cand.title || "").slice(0, 60)}" files=${files.length} reason=archive members are not this album`
      );
    }
    // A guess the host refused is not taken again (a search that finds nothing else is no verdict: see finalizeAlbumResolution).
    const guessRefused = isUsenet && archiveFiles.length > 0 && this.refusedFallbackRefs(album.id).has(candidateRefOf(cand));
    if (
      !verified.some((v) => !stage.wantedId || v.tracks[stage.wantedId]) &&
      !expandedCompleteListing &&
      !expandedQualityRejected &&
      !expandedContradictsAlbum &&
      isUsenet &&
      archiveFiles.length > 0 &&
      !volumeLast &&
      preScore >= 60 &&
      !guessRefused
    ) {
      const qual = classifyReleaseQuality(cand.title || "", undefined, this.settings.qualityPreference);
      if (qual.points >= 0) {
        this.noteAccepted(candidateRefOf(cand));
        const health = this.checkUsenetAvailability(album.id, cand, stage, allowUsenetCheck, checkStartMs);
        if (health === "defer") return this.deferProbe(stage, listed, rawMatch);
        if (health === "dead") {
          return false;
        }
        this.noteChecked(candidateRefOf(cand));
        const healthBonus = health === "available" ? 8 : 0;
        const trackMap: Record<string, TrackFileMapping> = {};
        for (const tr of album.tracks) {
          trackMap[tr.id] = {
            track: buildArchiveTrackHint(tr),
            size: 0,
            mime: qual.mime,
            confidence: 0.65,
          };
        }
        archiveFallbacks.push({
          releaseId: candidateRefOf(cand),
          sourceKind: "usenet",
          qualityTier: qual.tier,
          codec: qual.codec,
          mime: qual.mime,
          label: `${qual.label} · Usenet Archive`,
          score: Math.round((preScore * 0.65 + healthBonus) * 10) / 10,
          candidate: cand,
          isArchiveFallback: true,
          tracks: trackMap,
        });
        this.env.log(
          "debug",
          `resolve-album: archive-fallback ${album.id} [usenet] "${(cand.title || "").slice(0, 60)}" files=${files.length} reason=${match.reason || "unmatched"} (volumes without a member listing: the host picks the file)`
        );
        return false;
      }
    }
    if (!match.matched && isUsenet && archiveFiles.length > 0 && !expandedCompleteListing && !expandedContradictsAlbum) {
      // The branch above said nothing for a listing it could not judge: say why it was not used.
      this.env.log(
        "debug",
        `resolve-album: reject ${album.id} [usenet] "${(cand.title || "").slice(0, 60)}" files=${files.length} reason=${match.reason || "unmatched"} (archive volumes without a usable member listing)`
      );
    }
    return false;
  }

  /**
   * The mapping of a listed release onto the album. Tracks found by title decide (see
   * matchTracksInRelease): all of them is a whole-album match, some a partial release. For an
   * album of several tracks the older whole-album mapping, which also takes near-miss titles, is
   * tried when the titles do not find every track. One song wanted from a release (the recording
   * path) is decided by the per-track rule alone.
   */
  private matchRelease(album: CanonicalAlbum, releaseTitle: string, files: ReleaseFile[]): AlbumFileMatchResult {
    const pref = this.settings.qualityPreference;
    const byTitle = matchTracksInRelease(album, releaseTitle, files, pref);
    if (byTitle.matched && !byTitle.partial) return byTitle;
    if (album.recordingTarget) return byTitle;
    const whole = matchAlbumReleaseFiles(album, releaseTitle, files, pref);
    if (whole.matched && !whole.partial) return whole;
    if (byTitle.matched) return byTitle;
    return { ...whole, reason: `${whole.reason || "unmatched"}; ${byTitle.reason || "no track found"}` };
  }

  /**
   * The sources for one track out of the cached releases: every release that serves it (the whole
   * album matches first, then partial releases; within each the order the releases were ranked
   * in: quality, then source), up to MAX_SOURCES_PER_TRACK. The host opens them in this order and
   * moves on when one fails to open or its real running time is off.
   */
  private buildTrackSources(
    item: KindItem,
    releases: VerifiedAlbumRelease[],
    excluded: Set<string>,
    /** The record's extra Usenet fallback: added last, only when plugin sources are offered and no Usenet one is. */
    usenetExtra?: VerifiedAlbumRelease,
    /** Without the track's host refusals (only noteHostRefused reads it so). */
    ignoreHostRefused = false
  ): PlayableSource[] {
    const hints = (item.hints || {}) as Record<string, unknown>;
    const durationSec = Number(hints.durationSec || item.fields?.duration || 0) || undefined;
    const sources: PlayableSource[] = [];
    const hostRef = ignoreHostRefused ? null : this.hostRefusedIds(item);
    // A record saved before the cover check (or by a path that skipped it) may hold "X Sings <this artist>": never served.
    const coverOf = String(hints.artistName || item.fields?.artistName || "").trim();

    // Whole albums first; then partial releases, a plain file before a member of an archive (a
    // box set's member is the likeliest to be another mix, and the host cannot always measure it).
    const memberOf = (r: VerifiedAlbumRelease) => Number(Boolean(r.partial && r.tracks[item.id]?.isArchiveMember));
    const order = releases
      .map((rel, i) => ({ rel, i }))
      // Among partial releases those the album's own search verified come before a single found by the song's query.
      .sort((a, b) => Number(Boolean(a.rel.partial)) - Number(Boolean(b.rel.partial)) || Number(Boolean(a.rel.viaSong)) - Number(Boolean(b.rel.viaSong)) || memberOf(a.rel) - memberOf(b.rel) || a.i - b.i);
    let offeredPlugin = false;
    let offeredUsenet = false;
    const withExtra: Array<{ rel: VerifiedAlbumRelease; i: number; extra?: boolean }> = [...order];
    if (usenetExtra) withExtra.push({ rel: usenetExtra, i: releases.length, extra: true });
    for (const { rel, i, extra } of withExtra) {
      // The extra fallback comes after every release, and only when it adds the Usenet source that is missing.
      if (extra && (!offeredPlugin || offeredUsenet)) continue;
      if (isReleaseExcluded(excluded, rel.releaseId, rel.candidate, i)) continue;
      // The host refused this release for this track as contradicting the answer: removed, not demoted.
      if (hostRef && hostRef.ids.size > 0 && isReleaseExcluded(hostRef.ids, rel.releaseId, rel.candidate, i)) continue;
      if (coverOf && coversRequestedArtist(String(rel.candidate?.title || ""), coverOf)) continue;
      const trackMap = rel.tracks[item.id];
      if (!trackMap) continue;

      const releaseHint: PlayableSource["release"] = {
        candidate: rel.candidate,
      };
      if (rel.isArchiveFallback || rel.isUnconfirmedDebridFallback) {
        // Archive or file-list-less Debrid fallback: send structured release.track
        // for fuzzy scene-track matching instead of a synthetic fileHint (Issue #753).
        const trackHint = trackMap.track || buildTrackHintFromItem(item);
        if (trackHint) {
          releaseHint.track = trackHint;
        }
      } else if (trackMap.isArchiveMember) {
        // Expanded archive member from release_files[].members: pass exact inner member
        // path as release.fileHint only (never fileIndex/file, which select outer NZB files).
        releaseHint.fileHint = trackMap.fileHint || trackMap.file;
      } else {
        if (typeof trackMap.fileIndex === "number") {
          releaseHint.fileIndex = trackMap.fileIndex;
        }
        if (trackMap.file) {
          releaseHint.file = trackMap.file;
        }
        releaseHint.fileHint = trackMap.fileHint || trackMap.file;
      }

      const source: PlayableSource = {
        id: rel.releaseId,
        label: rel.partial ? `${rel.label} · partial` : rel.label,
        pattern: "release",
        mime: trackMap.mime || rel.mime,
        // NZB release_files sizes are yEnc-encoded article sums (~2-3% larger than decoded
        // payload bytes), which would trip kindstream's exact-size digest check on Usenet.
        // An approximate size is never offered as exact (the refused-file key then reads name|0 whatever the listing).
        size: rel.sourceKind === "usenet" || trackMap.sizeApproximate ? undefined : (trackMap.size > 0 ? trackMap.size : undefined),
        durationSec,
        release: releaseHint,
      };
      // The host reads the file's real running time on open and moves on to the next source when
      // it is off: the one defence against a right-named file of another version. Not for a
      // single-file image of the whole album, whose running time is the album's.
      if (durationSec && durationSec >= MIN_VERIFIED_DURATION_SEC && !isWholeAlbumImage(rel, trackMap, durationSec)) {
        source.durationToleranceSec = durationToleranceFor(durationSec, {
          title: item.title,
          albumTitle: String(hints.albumTitle || item.fields?.albumTitle || ""),
        });
        // The file is in the matched album release and its name carries the requested number and title: the catalogue's
        // length may be another master's by a few percent, and the number+title match is what makes it the right song.
        const pct = this.settings.exactMatchTolPct;
        if (typeof pct === "number" && pct > 0 && !rel.partial && !rel.isArchiveFallback && !rel.isUnconfirmedDebridFallback) {
          const name = String(releaseHint.fileHint || releaseHint.file || "");
          const number = Number(hints.trackNumber ?? item.index ?? 0);
          const disc = Number(item.fields?.discNumber || hints.disc || 1) || 1;
          if (name && fileNamesTrack(name, number, String(item.title || ""), disc)) {
            source.durationToleranceSec = Math.max(source.durationToleranceSec, Math.round((durationSec * pct) / 100));
          }
        }
      }
      sources.push(source);
      if (rel.sourceKind === "plugin") offeredPlugin = true;
      if (rel.sourceKind === "usenet") offeredUsenet = true;
    }

    return this.demoteRejected(item, sources);
  }

  /**
   * Resolve a playable video concert (level: "concert", id: "co-*") across video/music-video
   * Newznab categories (2000,2040,2045,3020,5000), Debrid cache check, release_files main-video
   * verification, and on-demand usenet_check — bounded per step like resolveAlbum().
   */
  private resolveConcert(req: KindResolveRequest): KindResolveResponse {
    const item = req.item;
    const concertId = item.id;
    const excluded = new Set(
      (Array.isArray(req.client?.exclude) ? req.client!.exclude : []).map((s) => String(s))
    );

    const current = this.cache.get<CachedConcertResolution>(concertCacheKey(concertId));
    let cached = current && this.canReuseResolution(current) ? current : null;
    if (!cached) {
      const legacy = this.cache.get<CachedConcertResolution>(`concert_rel_v2:${concertId}`);
      if (legacy && !legacy.negative && legacy.releases.length > 0) cached = legacy;
    }
    if (cached) {
      if (cached.negative) {
        return { sources: [], ttlSec: this.negativeResponseTtlSec(cached) };
      }
      const sources = this.buildConcertSources(item, cached.releases, excluded);
      if (sources.length > 0) {
        return { sources, ttlSec: 3600 };
      }
      if (excluded.size > 0) {
        this.cache.delete(concertCacheKey(concertId));
        this.cache.delete(`concert_rel_v2:${concertId}`);
        this.cache.delete(concertStageKey(concertId));
      } else {
        return { sources: [], ttlSec: NEGATIVE_RESPONSE_EMPTY_TTL_SEC };
      }
    }

    const step = this.stepResolveConcert(concertId, item, excluded, RESOLVE_STEP_BUDGET_MS, true);
    if (!step.done) {
      return {
        pending: true,
        retryInMs: step.retryInMs ?? 250,
        sources: [],
      };
    }
    if (step.inconclusive) return { sources: [], ttlSec: 30 };

    const fresh = this.cache.get<CachedConcertResolution>(concertCacheKey(concertId));
    if (!fresh || fresh.releases.length === 0) {
      return {
        sources: [],
        ttlSec: fresh ? this.negativeResponseTtlSec(fresh) : NEGATIVE_RESPONSE_EMPTY_TTL_SEC,
      };
    }
    return { sources: this.buildConcertSources(item, fresh.releases, excluded), ttlSec: 3600 };
  }

  private loadConcertTarget(concertId: string, item: KindItem): ConcertResolveTarget | null {
    const curated =
      getCuratedConcertById(concertId) ||
      this.cache.get<CuratedConcert>(`concert_meta_v1:${concertId}`);
    if (curated) {
      return {
        id: concertId,
        artistName: curated.artistName,
        title: curated.title,
        year: curated.year,
        filmedYear: curated.filmedYear,
        durationSec: curated.durationSec,
        imdbId: curated.imdbId,
        standaloneTitle: curated.standaloneTitle,
      };
    }
    const hints = (item.hints || {}) as Record<string, unknown>;
    const artistName = String(hints.artistName || item.fields?.artistName || "").trim();
    const title = String(hints.concertTitle || item.title || "").trim();
    if (!title) return null;
    return {
      id: concertId,
      artistName,
      title,
      year: Number(hints.year || item.year || 0),
      filmedYear: Number(hints.filmedYear || hints.year || item.year || 0),
      durationSec: Number(hints.durationSec || item.fields?.duration || 0),
      imdbId: hints.imdbId ? String(hints.imdbId) : undefined,
      standaloneTitle: Boolean(hints.standaloneTitle),
    };
  }

  private searchAndRankConcertCandidates(
    concert: ConcertResolveTarget,
    excluded: Set<string>,
    startMs: number,
    budgetMs: number
  ): {
    ordered: Array<{ cand: SourceCandidate; score: number }>;
    rawCount: number;
    deferredInFlight: boolean;
    incomplete?: boolean;
    /** A query was refused by the host (an unattended search) and nothing was found: no answer. */
    refused?: boolean;
  } {
    const cleanArtist = concert.artistName.trim();
    const cleanTitle = stripEditionSuffix(concert.title).trim();
    const shortTitle = cleanTitle.split(/[:\-–—]/)[0].trim() || cleanTitle;

    const queries: string[] = [];
    const addQuery = (q: string) => {
      const cleaned = q.replace(/\s+/g, " ").trim();
      if (cleaned && !queries.includes(cleaned)) queries.push(cleaned);
    };

    if (concert.standaloneTitle) {
      // Standalone theatrical concert films (e.g. "Stop Making Sense 1984", "The Last Waltz 1978")
      addQuery(concert.year > 0 ? `${shortTitle} ${concert.year}` : shortTitle);
      if (cleanArtist) addQuery(`${cleanArtist} ${shortTitle}`);
    } else {
      if (cleanArtist) {
        addQuery(`${cleanArtist} ${shortTitle}`);
        if (cleanTitle !== shortTitle) addQuery(`${cleanArtist} ${cleanTitle}`);
        if (concert.year > 0) addQuery(`${cleanArtist} ${shortTitle} ${concert.year}`);
      } else {
        addQuery(concert.year > 0 ? `${cleanTitle} ${concert.year}` : cleanTitle);
      }
    }

    const interactive = budgetMs <= RESOLVE_STEP_BUDGET_MS;
    const byRef = new Map<string, SourceCandidate>();
    const rawCandidates: SourceCandidate[] = [];
    const emptyQueries: string[] = [];
    let hasWellMatched = false;
    let totalRawFromIndexer = 0;
    let incomplete = false;
    let refused = false;

    const isWellMatched = (cand: SourceCandidate): boolean => {
      if (!isUsenetCandidate(cand) && !cand.cached && !cand.infoHash && !cand.magnet) return false;
      const pre = preScoreConcertCandidate(cand, concert, this.settings.videoQualityPreference, {
        allowUnconfirmedTorrent: true,
      });
      return pre.accepted && pre.score >= 55;
    };

    const prioritizeForMemo = (cands: SourceCandidate[]): SourceCandidate[] => {
      if (cands.length <= SEARCH_MEMO_MAX_CANDIDATES) return cands;
      return [...cands].sort((a, b) => {
        const pa = preScoreConcertCandidate(a, concert, this.settings.videoQualityPreference, { allowUnconfirmedTorrent: true });
        const pb = preScoreConcertCandidate(b, concert, this.settings.videoQualityPreference, { allowUnconfirmedTorrent: true });
        if (pa.accepted !== pb.accepted) return pa.accepted ? -1 : 1;
        return pb.score - pa.score;
      });
    };

    for (let qi = 0; qi < queries.length; qi++) {
      const q = queries[qi];
      if (emptyQueries.some((prev) => isStrictlyNarrowerQuery(prev, q))) {
        continue;
      }
      const elapsed = this.env.now() - startMs;
      if (qi > 0 && interactive) {
        if (elapsed >= 1400) {
          incomplete = true;
          break;
        }
      }
      const timeoutMs = interactive
        ? (qi === 0 ? 2500 : Math.max(800, Math.min(1800, 3200 - elapsed)))
        : 5000;
      const res = this.runMemoizedIndexerSearch(
        concert.id,
        q,
        this.settings.concertNewznabCategories,
        timeoutMs,
        interactive,
        prioritizeForMemo
      );
      if (res.deferredInFlight) {
        if (rawCandidates.length === 0) {
          return { ordered: [], rawCount: 0, deferredInFlight: true };
        }
        incomplete = true;
        break;
      }
      if (res.refused) {
        // Refused by the host: not "found nothing"; the answer stays unfinished.
        incomplete = true;
        refused = true;
        break;
      }
      totalRawFromIndexer += res.rawCount;
      if (res.incomplete) incomplete = true;
      if (res.rawCount === 0) {
        emptyQueries.push(q);
      }
      for (const c of res.candidates) {
        const ref = candidateRefOf(c);
        if (excluded.has(ref)) continue;
        if (!byRef.has(ref)) {
          byRef.set(ref, c);
          rawCandidates.push(c);
          if (!hasWellMatched && isWellMatched(c)) {
            hasWellMatched = true;
          }
        }
      }
      if (hasWellMatched) break;
      if (res.errored) break;
      if (!res.fromCache && interactive && res.elapsedMs >= 1400) break;
      // Other releases and song queries: a variant starts once the one before it has answered or is
      // old enough (not all of them in one call). The one before is read again on the next call.
      if (this.sendMode === "short" && res.incomplete && res.rawCount === 0 && res.ageMs < SONG_QUERY_NEXT_AFTER_MS && qi < queries.length - 1) {
        if (rawCandidates.length === 0) return { ordered: [], rawCount: 0, deferredInFlight: true };
        break;
      }
    }

    if (rawCandidates.length === 0) {
      return { ordered: [], rawCount: totalRawFromIndexer, deferredInFlight: false, incomplete, ...(refused ? { refused } : {}) };
    }

    // Batch debrid_check for top 25 video torrent infoHashes sorted by video quality + seeders.
    const torrentCands = rawCandidates
      .filter((c) => Boolean(c.infoHash) && !c.cached)
      .sort((a, b) => {
        const qa = classifyVideoQuality(a.title || "", undefined, this.settings.videoQualityPreference).points;
        const qb = classifyVideoQuality(b.title || "", undefined, this.settings.videoQualityPreference).points;
        if (qb !== qa) return qb - qa;
        return (b.seeders || 0) - (a.seeders || 0);
      });
    const hashesToCheck: string[] = [];
    const seenHash = new Set<string>();
    for (const c of torrentCands) {
      const h = c.infoHash!.toLowerCase();
      if (seenHash.has(h)) continue;
      seenHash.add(h);
      hashesToCheck.push(h);
      if (hashesToCheck.length >= 25) break;
    }
    if (hashesToCheck.length > 0) {
      const checkRes = this.env.sources.resolve({
        kind: "debrid_check",
        infoHashes: hashesToCheck,
      });
      const cachedSet = new Set<string>();
      for (const hit of checkRes?.candidates || []) {
        if (hit.infoHash && hit.cached) cachedSet.add(hit.infoHash.toLowerCase());
      }
      for (const c of rawCandidates) {
        if (c.infoHash && cachedSet.has(c.infoHash.toLowerCase())) {
          c.cached = true;
        }
      }
    }

    const preRanked: Array<{ cand: SourceCandidate; score: number }> = [];
    for (const cand of rawCandidates) {
      const isUsenet = isUsenetCandidate(cand);
      if (!isUsenet && !cand.cached) continue;
      const pre = preScoreConcertCandidate(cand, concert, this.settings.videoQualityPreference);
      if (!pre.accepted) continue;
      preRanked.push({ cand, score: pre.score });
    }

    preRanked.sort((a, b) => b.score - a.score);
    const debridRanked = preRanked.filter((x) => !isUsenetCandidate(x.cand));
    const usenetAll = preRanked.filter((x) => isUsenetCandidate(x.cand));
    const usenetDedup: Array<{ cand: SourceCandidate; score: number }> = [];
    const seenTitle = new Set<string>();
    for (const u of usenetAll) {
      const tk = normalizeText(u.cand.title || "");
      if (tk && seenTitle.has(tk)) continue;
      if (tk) seenTitle.add(tk);
      usenetDedup.push(u);
    }

    const orderedDebrid = debridRanked.slice(0, 6);
    const unconfirmedDebrid: Array<{ cand: SourceCandidate; score: number }> = [];
    if (orderedDebrid.length === 0) {
      for (const cand of rawCandidates) {
        if (isUsenetCandidate(cand) || cand.cached) continue;
        if (!cand.infoHash && !cand.magnet) continue;
        const pre = preScoreConcertCandidate(cand, concert, this.settings.videoQualityPreference, {
          allowUnconfirmedTorrent: true,
        });
        if (!pre.accepted || pre.score < 55) continue;
        unconfirmedDebrid.push({ cand, score: pre.score });
      }
      unconfirmedDebrid.sort((a, b) => {
        if (b.score !== a.score) return b.score - a.score;
        return (b.cand.seeders || 0) - (a.cand.seeders || 0);
      });
    }

    const ordered = [
      ...orderedDebrid,
      ...usenetDedup.slice(0, MAX_USENET_PROBES),
      ...unconfirmedDebrid.slice(0, 4),
    ];
    this.env.log(
      "info",
      `resolve-concert: ${concert.id} raw=${rawCandidates.length} debridChecked=${hashesToCheck.length} preRanked=${preRanked.length} debrid=${debridRanked.length} usenet=${usenetDedup.length} unconfirmedDebrid=${Math.min(4, unconfirmedDebrid.length)}`
    );
    return { ordered, rawCount: totalRawFromIndexer, deferredInFlight: false, incomplete };
  }

  private stepResolveConcert(
    concertId: string,
    item: KindItem,
    excluded: Set<string>,
    budgetMs: number,
    allowUsenetCheck: boolean
  ): { done: boolean; verifiedCount: number; retryInMs?: number; inconclusive?: boolean } {
    const startMs = this.env.now();
    const excludedSig = Array.from(excluded).sort().join("|");
    let stage = this.cache.get<ConcertResolveStage>(concertStageKey(concertId));
    if (stage && stage.excludedSig !== excludedSig) {
      stage = null;
    }

    if (!stage) {
      this.cache.sweepLegacyBloat(64);
      const concert = this.loadConcertTarget(concertId, item);
      if (!concert) {
        this.env.log("warn", `resolve-concert: could not load metadata for ${concertId}`);
        return { done: true, verifiedCount: 0, inconclusive: true };
      }

      this.env.log(
        "info",
        `resolve-concert: search ${concert.id} "${concert.artistName} - ${concert.title}" (${concert.year})`
      );
      const searched = this.searchAndRankConcertCandidates(concert, excluded, startMs, budgetMs);
      if (searched.deferredInFlight) {
        return { done: false, verifiedCount: 0, retryInMs: 350 };
      }
      if (searched.refused && searched.ordered.length === 0) {
        // Refused by the host (an unattended search): no answer, nothing stored, no retry counted.
        return { done: false, verifiedCount: 0, retryInMs: REFUSED_RETRY_MS };
      }
      if (searched.incomplete && searched.ordered.length === 0) {
        return this.inconclusive(concertId);
      }
      stage = {
        concert,
        preRanked: searched.ordered.slice(0, MAX_FILE_LIST_PROBES),
        nextIdx: 0,
        verified: [],
        archiveFallbacks: [],
        debridFallbacks: [],
        excludedSig,
        rawCandidateCount: searched.rawCount,
        searchIncomplete: searched.incomplete || undefined,
        usenetChecksUsed: 0,
        usenetCheckDisabled: false,
      };
      this.cache.set(concertStageKey(concertId), stage, STAGE_CACHE_TTL_MS);

      if (stage.preRanked.length === 0) {
        return this.finalizeConcertResolution(concertId, stage);
      }
      if (this.env.now() - startMs >= budgetMs) {
        return { done: false, verifiedCount: 0 };
      }
    }

    while (stage.nextIdx < stage.preRanked.length) {
      const hasHd = stage.verified.some((v) => v.qualityTier === "uhd" || v.qualityTier === "1080p");
      if (stage.verified.length >= MAX_CACHED_RELEASES && hasHd) {
        break;
      }
      if (stage.nextIdx > 0 && this.env.now() - startMs >= budgetMs) {
        if (stage.verified.length > 0) break;
        this.cache.set(concertStageKey(concertId), stage, STAGE_CACHE_TTL_MS);
        return { done: false, verifiedCount: 0 };
      }

      const { cand, score: preScore } = stage.preRanked[stage.nextIdx];
      if (isUsenetCandidate(cand) && this.env.now() - startMs >= 900) {
        if (stage.verified.length > 0) break;
        this.cache.set(concertStageKey(concertId), stage, STAGE_CACHE_TTL_MS);
        return { done: false, verifiedCount: 0 };
      }
      if (!isUsenetCandidate(cand) && !cand.cached && this.env.now() - startMs >= 1500) {
        if (stage.verified.length > 0) break;
        this.cache.set(concertStageKey(concertId), stage, STAGE_CACHE_TTL_MS);
        return { done: false, verifiedCount: 0 };
      }
      stage.nextIdx++;
      if (this.probeSingleConcertCandidate(stage, cand, preScore, allowUsenetCheck, startMs)) {
        if (stage.verified.length > 0) break;
        this.cache.set(concertStageKey(concertId), stage, STAGE_CACHE_TTL_MS);
        return { done: false, verifiedCount: 0 };
      }

      // Fast-finish on first verified HD/4K concert film (Debrid or Usenet).
      if (
        stage.verified.some(
          (v) =>
            !v.isArchiveFallback &&
            !v.isUnconfirmedDebridFallback &&
            (v.qualityTier === "uhd" || v.qualityTier === "1080p")
        )
      ) {
        break;
      }
    }

    return this.finalizeConcertResolution(concertId, stage);
  }

  private probeSingleConcertCandidate(
    stage: ConcertResolveStage,
    cand: SourceCandidate,
    preScore: number,
    allowUsenetCheck: boolean,
    startMs: number
  ): boolean {
    // Concerts keep today's behaviour: no timeoutMs, so the host waits for the listing as before.
    const listed = this.listReleaseFiles(stage, cand, false);
    if (!listed || listed === "pending" || listed === "dead") {
      stage.searchIncomplete = true;
      return false;
    }
    const files = listed.files;
    const isCached = listed.cached;

    const isUsenet = isUsenetCandidate(cand);
    if (!isUsenet && !isCached) return false;
    if (files.length === 0) {
      if (!isUsenet && isCached && preScore >= 60) {
        const qual = classifyVideoQuality(cand.title || "", undefined, this.settings.videoQualityPreference);
        const debridFallbacks = stage.debridFallbacks || (stage.debridFallbacks = []);
        debridFallbacks.push({
          releaseId: candidateRefOf(cand),
          sourceKind: "debrid",
          qualityTier: qual.tier,
          codec: qual.codec,
          mime: qual.mime,
          label: `${qual.label} · Debrid`,
          score: Math.round(preScore * 0.65 * 10) / 10,
          candidate: { ...cand, cached: true },
          isUnconfirmedDebridFallback: true,
          size: 0,
        });
      }
      return false;
    }

    const match = matchConcertReleaseFiles(cand.title || "", files, this.settings.videoQualityPreference);
    if (match.matched && match.file) {
      let healthBonus = 0;
      if (isUsenet) {
        const health = this.checkUsenetAvailability(
          stage.concert.id,
          cand,
          stage as unknown as ResolveStage,
          allowUsenetCheck,
          startMs
        );
        if (health === "defer") return this.deferProbe(stage, listed);
        if (health === "dead") return false;
        if (health === "available") healthBonus = 8;
      }
      const srcTag = isUsenet ? (match.file.isArchiveMember ? "Usenet Archive" : "Usenet") : "Debrid";
      const archivePenalty = match.file.isArchiveMember ? -3 : 0;
      stage.verified.push({
        releaseId: candidateRefOf(cand),
        sourceKind: isUsenet ? "usenet" : "debrid",
        qualityTier: match.quality.tier,
        codec: match.quality.codec,
        mime: match.quality.mime,
        label: `${match.quality.label} · ${srcTag}`,
        score: Math.round((preScore + healthBonus + archivePenalty + match.quality.points * 0.5) * 10) / 10,
        candidate: isUsenet ? cand : { ...cand, cached: true },
        isArchiveMember: match.file.isArchiveMember,
        fileIndex: match.file.isArchiveMember ? undefined : match.file.index,
        file: match.file.isArchiveMember ? undefined : match.file.path,
        fileHint: match.file.path,
        size: match.file.size,
      });
      return false;
    }

    const expandedHasVideo = files.some(
      (f) =>
        Array.isArray(f.members) &&
        f.members.some((m) => Boolean(m?.path && videoFormatOfPath(m.path)))
    );
    // Archive-packed Usenet fallback when NZB lists RAR volumes without expanded video members.
    if (
      stage.verified.length === 0 &&
      !expandedHasVideo &&
      isUsenet &&
      files.some((f) => isArchivePath(f.path)) &&
      preScore >= 65
    ) {
      const health = this.checkUsenetAvailability(
        stage.concert.id,
        cand,
        stage as unknown as ResolveStage,
        allowUsenetCheck,
        startMs
      );
      if (health === "defer") return this.deferProbe(stage, listed);
        if (health === "dead") return false;
      const healthBonus = health === "available" ? 8 : 0;
      const qual = classifyVideoQuality(cand.title || "", undefined, this.settings.videoQualityPreference);
      stage.archiveFallbacks.push({
        releaseId: candidateRefOf(cand),
        sourceKind: "usenet",
        qualityTier: qual.tier,
        codec: qual.codec,
        mime: qual.mime,
        label: `${qual.label} · Usenet Archive`,
        score: Math.round((preScore * 0.65 + healthBonus) * 10) / 10,
        candidate: cand,
        isArchiveFallback: true,
        size: 0,
      });
    }
    return false;
  }

  private finalizeConcertResolution(
    concertId: string,
    stage: ConcertResolveStage
  ): { done: boolean; verifiedCount: number; retryInMs?: number; inconclusive?: boolean } {
    stage.verified.sort((a, b) => b.score - a.score);
    let finalReleases: VerifiedConcertRelease[];
    if (stage.verified.length > 0) {
      finalReleases = stage.verified.slice(0, MAX_CACHED_RELEASES);
    } else {
      const archiveFallbacks = [...(stage.archiveFallbacks || [])].sort((a, b) => b.score - a.score);
      const debridFallbacks = [...(stage.debridFallbacks || [])].sort((a, b) => b.score - a.score);
      finalReleases = [...archiveFallbacks.slice(0, 2), ...debridFallbacks.slice(0, 2)].slice(0, 3);
    }
    if (finalReleases.length === 0 && stage.searchIncomplete) {
      // Nothing playable among what the indexers had answered so far: no verdict yet.
      this.cache.delete(concertStageKey(concertId));
      return this.inconclusive(concertId);
    }

    const now = this.env.now();
    const negTtlMs = this.missTtlMs(
      (stage.rawCandidateCount || 0) > 0
        ? NEGATIVE_UNMATCHED_CACHE_TTL_MS
        : NEGATIVE_EMPTY_CACHE_TTL_MS
    );
    const ttlMs = finalReleases.length > 0 ? ALBUM_CACHE_TTL_MS : negTtlMs;
    const record: CachedConcertResolution = {
      concertId,
      resolvedAt: now,
      expiresAt: now + ttlMs,
      releases: finalReleases,
      negative: finalReleases.length === 0,
      // A negative reaches here only past the incomplete guard above.
      completedSearch: finalReleases.length === 0 || undefined,
    };
    this.cache.set(concertCacheKey(concertId), record, ttlMs);
    this.cache.delete(concertStageKey(concertId));

    this.env.log(
      "info",
      `resolve-concert: done ${concertId} verified=${finalReleases.length} labels=${finalReleases.map((v) => v.label).join(", ")}`
    );
    return { done: true, verifiedCount: finalReleases.length };
  }

  private buildConcertSources(
    item: KindItem,
    releases: VerifiedConcertRelease[],
    excluded: Set<string>
  ): PlayableSource[] {
    const hints = (item.hints || {}) as Record<string, unknown>;
    const durationSec = Number(hints.durationSec || item.fields?.duration || 0) || undefined;
    const sources: PlayableSource[] = [];

    for (let i = 0; i < releases.length; i++) {
      const rel = releases[i];
      if (excluded.has(rel.releaseId) || excluded.has(`src-${i}-${rel.releaseId}`)) continue;
      const releaseHint: PlayableSource["release"] = {
        candidate: rel.candidate,
      };
      if (rel.isArchiveFallback || rel.isUnconfirmedDebridFallback) {
        // Video archive or file-list-less Debrid fallback: omit synthetic fileHint so Ether's
        // video selection engine picks the main concert video file automatically.
      } else if (rel.isArchiveMember) {
        releaseHint.fileHint = rel.fileHint || rel.file;
      } else {
        if (typeof rel.fileIndex === "number") {
          releaseHint.fileIndex = rel.fileIndex;
        }
        if (rel.file) {
          releaseHint.file = rel.file;
        }
        releaseHint.fileHint = rel.fileHint || rel.file;
      }

      sources.push({
        id: rel.releaseId,
        label: rel.label,
        pattern: "release",
        mime: rel.mime || "video/x-matroska",
        size: rel.sourceKind === "usenet" ? undefined : (rel.size > 0 ? rel.size : undefined),
        durationSec,
        release: releaseHint,
      });
    }

    return sources;
  }

  /**
   * POST /ether/v1/kinds/music/match
   * Scores candidate releases against an album, track, or video concert item (matcher capability).
   */
  matchCandidates(req: KindMatchRequest): { matches: KindMatchScore[] } {
    const item = req.item;
    const hints = (item?.hints || {}) as Record<string, unknown>;

    if (item?.level === "concert" || String(item?.id || "").startsWith("co-")) {
      const target = this.loadConcertTarget(item.id, item) || {
        id: item.id,
        artistName: String(hints.artistName || item.fields?.artistName || "").trim(),
        title: String(hints.concertTitle || item.title || "").trim(),
        year: Number(hints.year || item.year || 0),
        filmedYear: Number(hints.filmedYear || hints.year || item.year || 0),
        durationSec: Number(hints.durationSec || item.fields?.duration || 0),
        standaloneTitle: Boolean(hints.standaloneTitle),
      };
      const matches: KindMatchScore[] = [];
      for (const cand of req.candidates || []) {
        const pre = preScoreConcertCandidate(cand, target, this.settings.videoQualityPreference);
        const normScore = pre.accepted ? Math.max(0.05, Math.min(1, pre.score / 120)) : 0.05;
        matches.push({
          candidateRef: candidateRefOf(cand),
          score: Math.round(normScore * 100) / 100,
          reasons: pre.reasons,
        });
      }
      matches.sort((a, b) => b.score - a.score);
      return { matches };
    }

    const artistName = String(hints.artistName || item?.fields?.artistName || "").trim();
    const albumTitle = String(hints.albumTitle || item?.fields?.albumTitle || item?.title || "").trim();
    const year = Number(hints.year || item?.year || 0);
    const releaseType = String(hints.releaseType || item?.fields?.releaseType || "album") as ReleaseType;
    const durationSec = Number(hints.durationSec || item?.fields?.duration || 0);

    const matches: KindMatchScore[] = [];
    for (const cand of req.candidates || []) {
      const pre = preScoreAlbumCandidate(
        cand,
        { artistName, title: albumTitle, year, releaseType, durationSec },
        this.settings.qualityPreference
      );
      const normScore = pre.accepted ? Math.max(0.05, Math.min(1, pre.score / 115)) : 0.05;
      matches.push({
        candidateRef: candidateRefOf(cand),
        score: Math.round(normScore * 100) / 100,
        reasons: pre.reasons,
      });
    }
    matches.sort((a, b) => b.score - a.score);
    return { matches };
  }
}
