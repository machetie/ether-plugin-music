/**
 * The KV key prefixes of the resolver's records, in one place so the store's eviction can tell a
 * CURRENT record from a dead version: bump a version here and every record under the old prefix
 * is dead (class 0, removed first and without being read, see kv.ts `kvKeyClass`).
 */
export const KV_KEYS = {
  /** Verified releases of an album (24 h). */
  albumRelease: "alb_rel_v20:",
  /** An album resolve in progress (2 min). */
  albumStage: "alb_stage_v13:",
  /** Which song queries were tried for a track. */
  trackQuery: "trk_q_v2:",
  /** The other releases of a recording being searched. */
  recordingPlan: "rec_plan_v2:",
  /** One host search's answer, shared by the calls of a play. */
  searchMemo: "sq_v2:",
  /** One play of a track: the searches it made, where it stands. */
  play: "play_v1:",
  /** Unfinished-search retry state: the play cadence, and the earlier one the job and concerts keep. */
  searchRetry: "search_retry_v2:",
  searchRetryLegacy: "search_retry:",
  served: "served_v1:",
  freshSearch: "fresh_search_v1:",
  /** Copies of a track the host came back from with nothing else to play (24 h): offered last. */
  trackRejected: "trk_rej_v1:",
  /** Archive-fallback releases the host refused for an album (24 h): a search for the album does not take them back. */
  refusedFallback: "fb_refused_v1:",
  /** Releases (ids and files) the host refused for contradicting the answer, per track (24 h): never served to that track again. */
  trackHostRefused: "trk_hostref_v1:",
  /** Usenet releases found unplayable for good (dead articles, no audio in a complete listing), one record of hashed ids (7 days). */
  unplayable: "unplayable_v1:",
  unscored: "unscored_v1:",
  concertRelease: "concert_rel_v3:",
  concertStage: "concert_stage_v3:",
} as const;

const familyOf = (prefix: string): string => prefix.replace(/(?:_v\d+)?:$/, "");

const LIVE_BY_FAMILY: Map<string, string[]> = (() => {
  const m = new Map<string, string[]>();
  for (const prefix of Object.values(KV_KEYS)) {
    const f = familyOf(prefix);
    m.set(f, [...(m.get(f) || []), prefix]);
  }
  return m;
})();

/** Prefixes (not versioned families) that no code reads any more. */
const DEAD_PLAIN_PREFIXES = ["album_meta:", "dz:plfresh:"];

/** Stems whose listing finds every version of a resolver family (one narrow list call each). */
export const VERSIONED_STEMS: string[] = [...LIVE_BY_FAMILY.keys()];

/**
 * A key of a resolver family under a version that is not the current one (`alb_rel_v12:`,
 * `trk_q_v1:`, `alb_stage:` ...), or under a prefix no code reads any more.
 */
export function isDeadVersionKey(key: string): boolean {
  for (const p of DEAD_PLAIN_PREFIXES) if (key.startsWith(p)) return true;
  const m = /^([a-z_]+?)(?:_v\d+)?:/.exec(key);
  if (!m) return false;
  const live = LIVE_BY_FAMILY.get(m[1]);
  if (!live) return false;
  return !live.some((p) => key.startsWith(p));
}

/** The current resolver records: state of plays in progress and verified results. */
export function isCurrentResolverKey(key: string): boolean {
  for (const prefixes of LIVE_BY_FAMILY.values()) if (prefixes.some((p) => key.startsWith(p))) return true;
  return false;
}
