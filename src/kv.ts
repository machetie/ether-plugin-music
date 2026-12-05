import type {
  HostEnv,
  HttpFetchRequest,
  PluginSettings,
  QualityPreference,
  VideoQualityPreference,
  CuratedSize,
} from "./types.ts";
import { DEFAULT_CHART_COUNTRIES } from "./charts.ts";
import { isCurrentResolverKey, isDeadVersionKey, VERSIONED_STEMS, KV_KEYS } from "./kvkeys.ts";

const FATAL_FAULT_CODES = new Set([
  "aborted",
  "cancelled",
  "canceled",
  "deadline_exceeded",
  "timeout",
  "governance",
]);

function extractFaultCode(err: unknown, msg: string): string {
  const rec = err as { code?: unknown; Code?: unknown };
  const direct = String(rec?.code || rec?.Code || "").trim().toLowerCase();
  if (direct) return direct;
  const at = msg.indexOf("__ETHER_FAULT__");
  if (at >= 0) {
    try {
      const parsed = JSON.parse(msg.slice(at + "__ETHER_FAULT__".length));
      const c = String(parsed?.code || parsed?.Code || "").trim().toLowerCase();
      if (c) return c;
    } catch {
      // Bare __ETHER_FAULT__ string without JSON payload.
    }
  }
  return "";
}

/**
 * Returns true only for fatal host lifecycle faults (timeout, deadline_exceeded,
 * governance, aborted/cancelled) so callers propagate them immediately instead of
 * swallowing them. Non-fatal structured host faults (invalid_input, rate_limited,
 * host_error, upstream, unavailable, check_dependency) remain catchable so optional
 * features (e.g. usenet_check on older Ether builds, optional enrichment) degrade cleanly.
 */
export function isHostFaultOrAbort(err: unknown): boolean {
  if (!err) return false;
  const msg = typeof err === "string" ? err : String((err as { message?: unknown }).message || err);
  const code = extractFaultCode(err, msg);
  if (code) {
    return FATAL_FAULT_CODES.has(code);
  }
  if (msg.includes("__ETHER_FAULT__")) return true;
  const rec = err as { name?: unknown };
  return String(rec?.name || "") === "AbortError";
}

/**
 * True when the fault is a plain host call timeout (code "timeout", which the host raises when a request's own timeoutMs expires; "deadline_exceeded" stays fatal). Callers that pass
 * their own timeoutMs to http.fetch use it to treat that timeout as a failed fetch; governance,
 * aborted and cancelled faults still count as fatal for them.
 */
export function isHostTimeoutFault(err: unknown): boolean {
  if (!err) return false;
  const msg = typeof err === "string" ? err : String((err as { message?: unknown }).message || err);
  const code = extractFaultCode(err, msg);
  return code === "timeout";
}

export function rethrowHostFault(err: unknown): void {
  if (isHostFaultOrAbort(err)) {
    throw err;
  }
}

export function defaultHostEnv(): HostEnv {
  const g = (globalThis as any).ether;
  if (!g) {
    throw new Error("ether host global is unavailable");
  }
  return {
    now: () => Date.now(),
    log: (...args: unknown[]) => {
      try { g.log(...args); } catch { /* ignore */ }
    },
    kv: {
      get: (k: string) => {
        const v = g.kv.get(k);
        return typeof v === "string" ? v : null;
      },
      put: (k: string, v: string) => { g.kv.put(k, v); },
      delete: (k: string) => { g.kv.delete(k); },
      list: (prefix = "") => {
        const res = g.kv.list(prefix);
        return Array.isArray(res) ? res : [];
      },
      // A running tally on the host (one row read): the store's size without listing it.
      ...(typeof g.kv.usage === "function"
        ? { usage: () => {
            const u = g.kv.usage();
            return { bytes: Number(u?.bytes) || 0, keys: Number(u?.keys) || 0, quotaBytes: Number(u?.quotaBytes) || 0, quotaKeys: Number(u?.quotaKeys) || 0 };
          } }
        : {}),
    },
    http: {
      fetch: (req) => g.http.fetch(req),
      ...(typeof g.http.fetchMany === "function"
        ? { fetchMany: (reqs: HttpFetchRequest[], opts?: { concurrency?: number }) => g.http.fetchMany(reqs, opts) }
        : {}),
    },
    settings: {
      get: () => {
        try { return g.settings.get() || {}; } catch { return {}; }
      },
    },
    sources: {
      resolve: (q) => g.sources.resolve(q) || { candidates: [] },
    },
    // The call's effective limits (deadline); absent on hosts without runtime.limits.
    ...(typeof g.runtime?.limits === "function" ? { runtime: { limits: () => g.runtime.limits() || {} } } : {}),
    // What the host stores for this plugin, read back by external id (src/host-holds.ts).
    ...(typeof g.kinds?.items === "function"
      ? { kinds: { items: (kind: string, cursor: string, limit: number) => g.kinds.items(kind, cursor, limit) } }
      : {}),
  };
}

/** The ms of a host deadline: a number of ms, or a Go duration string ("12s", "1m0s", "500ms", "1.5s"); null when unreadable. */
export function parseDeadlineMs(v: unknown): number | null {
  if (typeof v === "number") return Number.isFinite(v) && v > 0 ? v : null;
  if (typeof v !== "string" || !v.trim()) return null;
  const re = /(\d+(?:\.\d+)?)(ms|us|µs|ns|h|m|s)/g;
  const unit: Record<string, number> = { h: 3_600_000, m: 60_000, s: 1000, ms: 1, us: 0.001, "µs": 0.001, ns: 0.000001 };
  let total = 0;
  let used = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(v.trim()))) { total += Number(m[1]) * unit[m[2]]; used += m[0].length; }
  return used === v.trim().length && total > 0 ? Math.round(total) : null;
}

export function readSettings(env: HostEnv, reqSettings?: Record<string, unknown>): PluginSettings {
  const base = reqSettings && Object.keys(reqSettings).length > 0
    ? reqSettings
    : env.settings.get();
  const qp = String(base?.qualityPreference || "flac_preferred");
  const qualityPreference: QualityPreference =
    qp === "lossless_only" || qp === "high_bitrate" ? qp : "flac_preferred";
  const vqp = String(base?.videoQualityPreference || "uhd_preferred");
  const videoQualityPreference: VideoQualityPreference =
    vqp === "1080p_preferred" || vqp === "balanced" ? vqp : "uhd_preferred";
  const cs = String(base?.curatedSize || "standard");
  const curatedSize: CuratedSize =
    cs === "compact" || cs === "large" ? cs : "standard";
  const cats = String(base?.newznabCategories || "3000,3010,3040").trim() || "3000,3010,3040";
  const concertCats =
    String(base?.concertNewznabCategories || "2000,2040,2045,3020,5000").trim() ||
    "2000,2040,2045,3020,5000";
  const enrichMusicBrainz = base?.enrichMusicBrainz !== false;
  const chartCountries = typeof base?.chartCountries === "string" ? base.chartCountries : DEFAULT_CHART_COUNTRIES;
  const resolverBudget = base?.resolverBudget === "legacy" ? "legacy" : "deadline";
  const probesRaw = Math.round(Number(base?.resolverProbesPerCall));
  const resolverProbesPerCall = Number.isFinite(probesRaw) ? Math.min(4, Math.max(1, probesRaw)) : 2;
  const worstRaw = Math.round(Number(base?.resolverProbeWorstMs));
  const resolverProbeWorstMs = Number.isFinite(worstRaw) && worstRaw > 0 ? Math.min(12_000, Math.max(500, worstRaw)) : 5000;
  const emptyRaw = Math.round(Number(base?.emptyMemorySec));
  const emptyMemorySec = Number.isFinite(emptyRaw) && emptyRaw > 0 ? Math.min(1800, Math.max(30, emptyRaw)) : 1800;
  const parRaw = Math.round(Number(base?.resolverParallelListings));
  const hold = (v: unknown): "strict" | "fast" => (v === "fast" ? "fast" : "strict");
  return {
    holdSongCopy: hold(base?.holdSongCopy),
    holdWeakCopy: hold(base?.holdWeakCopy),
    checkInSameCall: hold(base?.checkInSameCall),
    listingProbe: base?.listingProbe === "skip" ? "skip" : "auto",
    resolverParallelListings: Number.isFinite(parRaw) ? Math.min(3, Math.max(1, parRaw)) : 1,
    skipNonAlbumPosts: base?.skipNonAlbumPosts !== false,
    demoteTrackPosts: base?.demoteTrackPosts === "off" ? "off" : "on",
    exactMatchTolPct: Number.isFinite(Number(base?.exactMatchTolPct)) && base?.exactMatchTolPct !== null && base?.exactMatchTolPct !== "" ? Math.min(10, Math.max(0, Number(base?.exactMatchTolPct))) : 5,
    secondCopyFromOtherSource: base?.secondCopyFromOtherSource !== false,
    firstSearchWaitMs: Number.isFinite(Number(base?.firstSearchWaitMs)) && base?.firstSearchWaitMs !== null && base?.firstSearchWaitMs !== "" ? Math.min(4000, Math.max(900, Math.round(Number(base?.firstSearchWaitMs)))) : 3000,
    firstPressRescueMs: Number.isFinite(Number(base?.firstPressRescueMs)) && base?.firstPressRescueMs !== null && base?.firstPressRescueMs !== "" ? (Number(base?.firstPressRescueMs) <= 0 ? 0 : Math.min(25000, Math.max(5000, Math.round(Number(base?.firstPressRescueMs))))) : 15000,
    listNextAfterRefusal: base?.listNextAfterRefusal !== false,
    checkBesideListing: base?.checkBesideListing !== false,
    earlyCheckMs: Number.isFinite(Number(base?.earlyCheckMs)) && base?.earlyCheckMs !== null && base?.earlyCheckMs !== "" ? (Number(base?.earlyCheckMs) <= 0 ? 0 : Math.min(5000, Math.max(500, Math.round(Number(base?.earlyCheckMs))))) : 2500,
    checkWantedFile: base?.checkWantedFile === "off" ? "off" : "on",
    secondListingAfterMs: Number.isFinite(Number(base?.secondListingAfterMs)) && base?.secondListingAfterMs !== null && base?.secondListingAfterMs !== "" && Number(base?.secondListingAfterMs) > 0 ? Math.min(10000, Math.max(500, Math.round(Number(base?.secondListingAfterMs)))) : 0,
    prewarmOnOpen: base?.prewarmOnOpen === "on" ? "on" : "off",
    pluginCopyFirstCall: base?.pluginCopyFirstCall === "off" ? "off" : "on",
    pluginCopyFirstCallSources: typeof base?.pluginCopyFirstCallSources === "string" ? base.pluginCopyFirstCallSources.trim() : "community.slsksource,community.easynews-music",
    lossyUpgrade: base?.lossyUpgrade === "on" ? "on" : "off",
    lossyUpgradeTries: Number.isFinite(Number(base?.lossyUpgradeTries)) && base?.lossyUpgradeTries !== null && base?.lossyUpgradeTries !== "" ? Math.min(6, Math.max(1, Math.round(Number(base?.lossyUpgradeTries)))) : 4,
    resolverBudget,
    resolverProbesPerCall,
    resolverProbeWorstMs,
    emptyMemorySec,
    qualityPreference,
    newznabCategories: cats,
    videoQualityPreference,
    concertNewznabCategories: concertCats,
    curatedSize,
    enrichMusicBrainz,
    chartCountries,
  };
}

interface CacheEnvelope<T> {
  v: T;
  exp: number;
}

const LEGACY_BLOAT_PREFIXES = [
  "album_meta:",
  "alb_rel:",
  "alb_rel_v2:",
  "alb_rel_v3:",
  "alb_rel_v4:",
  "alb_rel_v5:",
  "alb_stage:",
  "alb_stage_v4:",
  "alb_stage_v6:",
  "concert_stage_v2:",
  "sq_v1:",
  "concert_rel_v1:",
];

const BULKY_RAW_DEEZER_PREFIXES = [
  "dz:album:",
  "dz:search:",
  "dz:artist:",
];

const BLOAT_SWEPT_KEY = "kv:bloat_swept:v1";

function isQuotaError(err: unknown): boolean {
  if (!err) return false;
  const msg = typeof err === "string" ? err : String((err as { message?: unknown }).message || err);
  const code = extractFaultCode(err, msg);
  return code === "quota_exceeded" || /quota/i.test(msg);
}

function isBulkyArtistAlbumsPageKey(k: string): boolean {
  return k.startsWith("dz:artist:") && k.includes(":albums:p:");
}

/**
 * Host limits (ether-src internal/plugins/store.go): 10 000 keys and 50 MiB per plugin, where each
 * key is charged its value bytes plus 256. A put that would cross either limit fails with
 * quota_exceeded; nothing is evicted by the host and expired entries are never reaped.
 */
const KEY_CHARGE_BYTES = 256;
/**
 * One full reclaim pass (a background route, or a write that hit the quota there) brings the store
 * down to this many keys: 1,500 slots of headroom, so the next hundreds of new keys need no
 * eviction at all. (Before, every new key at the cap paid a listing of all 10,000 keys.)
 */
export const KV_LOW_WATER_KEYS = 8500;
/** A background route starts a reclaim pass when the host's key tally is this high (the host refuses at 10,000). */
export const KV_HIGH_WATER_KEYS = 9500;
const KV_HOST_QUOTA_KEYS = 10000;
/** A write that hits the quota inside a /resolve call frees only this many keys, found without listing the store. */
const EVICT_MINIMAL_BATCH = 40;
/** Victims a reclaim pass leaves for the /resolve path to delete, chosen then so no listing is needed there (plus the sweep tag). */
const EVICT_POOL_KEY = "kv:evict_pool:v1";
const EVICT_POOL_SIZE = 600;
/** Changes whenever a resolver key version is bumped: the dead-version sweep then runs again. */
const DEAD_SWEEP_TAG = Object.values(KV_KEYS).join("|");
const WRITE_FAIL_LOG_INTERVAL_MS = 60_000;

/**
 * Eviction class of a key, derived from its prefix. Lower classes are given up first.
 *   -1 never evicted: rate gates and small control keys (rl:, ss:, kv:)
 *    0 dead: legacy prefixes and every resolver key under a version that is not the current one
 *      (kvkeys.ts derives "current" from the constants the resolver uses); removed first, unread
 *    1 ephemeral caches (exp:artist:keys:, imdb_concert_v1:, dz:search:, playlists_bucket, playlists_cursor)
 *    2 rebuildable provider data (dz:*, mb:, caa:, lrc:, artist_art_v1:, curated:)
 *    3 catalogue data (album_v2:, concert_meta_v1:, backfill:, exp:alb_parent:) and unknown prefixes
 *    4 the resolver's current records: plays in progress (alb_stage_, sq_v2:, play_v1:, trk_q_, search_retry*,
 *      rec_plan_, served_v1:, ...) and verified results (alb_rel_v<current>:, concert_rel_v3:); last resort only
 */
export function kvKeyClass(key: string): number {
  if (key.startsWith("rl:") || key.startsWith("ss:") || key.startsWith("kv:")) return -1;
  for (const p of LEGACY_BLOAT_PREFIXES) if (key.startsWith(p)) return 0;
  if (isDeadVersionKey(key)) return 0;
  if (isCurrentResolverKey(key)) return 4;
  if (
    key.startsWith("exp:artist:keys:") ||
    key.startsWith("imdb_concert_v1:") || key.startsWith("dz:search:") || key === "playlists_bucket" || key === "playlists_cursor"
  ) return 1;
  if (
    key.startsWith("dz:") || key.startsWith("mb:") || key.startsWith("caa:") || key.startsWith("lrc:") ||
    key.startsWith("artist_art_v1:") || key.startsWith("curated:")
  ) return 2;
  return 3;
}

/** The `v` part of two stored envelopes (`{"v":...,"exp":N}`) is the same text. */
function sameValueJson(a: string, b: string): boolean {
  const ai = a.lastIndexOf(',"exp":');
  const bi = b.lastIndexOf(',"exp":');
  return ai > 0 && ai === bi && a.slice(0, ai) === b.slice(0, bi);
}

function keyPrefixForLog(key: string): string {
  const at = key.indexOf(":");
  return at > 0 ? key.slice(0, at + 1) : key.slice(0, 12);
}

/** Last "write failed" log time per host kv object, so the limit holds across KVCache instances. */
const lastWriteFailLog = new WeakMap<object, number>();

export class KVCache {
  private env: HostEnv;
  /** `raw` is the envelope as stored on the host, when this copy is known to be there. */
  private mem = new Map<string, { v: unknown; exp: number; raw?: string }>();
  /** Whether a quota failure may run the full reclaim pass (background routes) or only the cheap minimum (anything a player waits for). */
  private bulkAllowed = true;
  private bulkRan = false;
  private minimalExhausted = false;
  private deadScanned = false;
  private lastResortRan = false;
  private deferredPool: string | null = null;

  constructor(env: HostEnv) {
    this.env = env;
  }

  get<T>(key: string, options?: { memOnly?: boolean; fresh?: boolean }): T | null {
    const now = this.env.now();
    if (!options?.fresh) {
      const hit = this.mem.get(key);
      if (hit) {
        if (hit.exp > now) return hit.v as T;
        this.mem.delete(key);
      }
    }
    if (options?.memOnly) return null;
    try {
      const raw = this.env.kv.get(key);
      if (!raw) return null;
      const parsed = JSON.parse(raw) as CacheEnvelope<T>;
      if (!parsed || typeof parsed.exp !== "number") return null;
      if (parsed.exp <= now) return null;
      if (!options?.fresh) {
        this.mem.set(key, { v: parsed.v, exp: parsed.exp, raw });
      }
      return parsed.v;
    } catch (err) {
      rethrowHostFault(err);
      return null;
    }
  }

  getStale<T>(key: string, options?: { memOnly?: boolean }): T | null {
    const hit = this.mem.get(key);
    if (hit) return hit.v as T;
    if (options?.memOnly) return null;
    try {
      const raw = this.env.kv.get(key);
      if (!raw) return null;
      const parsed = JSON.parse(raw) as CacheEnvelope<T>;
      return parsed && "v" in parsed ? parsed.v : null;
    } catch (err) {
      rethrowHostFault(err);
      return null;
    }
  }

  /** Returns false when the value could not be stored on the host (it stays in memory for this call). */
  set<T>(key: string, value: T, ttlMs: number, options?: { persist?: boolean }): boolean {
    const now = this.env.now();
    const exp = now + ttlMs;
    const envObj: CacheEnvelope<T> = { v: value, exp };
    if (options?.persist === false) {
      this.mem.set(key, envObj);
      return true;
    }
    const payload = JSON.stringify(envObj);
    // The same value that this instance read from or wrote to the host, with most of its life left:
    // nothing to write (a new key costs the store a slot, a rewrite costs a host call).
    const prev = this.mem.get(key);
    // (A copy with less than three quarters of its life left is written again, so a record rewritten
    // unchanged never ends much sooner than its TTL says.)
    if (prev?.raw && prev.exp > now && prev.exp - now >= ttlMs * 0.75 && sameValueJson(prev.raw, payload)) {
      prev.v = value;
      return true;
    }
    const stored = this.putPersisted(key, payload);
    this.mem.set(key, stored ? { v: value, exp, raw: payload } : envObj);
    return stored;
  }

  /**
   * Write to the host store. On quota_exceeded, evict (expired first, then low-value classes by
   * oldest expiry) and retry; a write that still fails is logged at most once a minute with the
   * key prefix and size (never the value). The in-memory copy stays for this call either way.
   */
  private putPersisted(key: string, payload: string): boolean {
    let lastErr: unknown;
    try {
      this.env.kv.put(key, payload);
      return true;
    } catch (err) {
      rethrowHostFault(err);
      lastErr = err;
    }
    if (isQuotaError(lastErr)) {
      const evicted = this.evictForWrite(key, payload.length);
      if (evicted > 0) {
        try {
          this.env.kv.put(key, payload);
          this.env.log("info", `kv: evicted ${evicted} entries to store ${keyPrefixForLog(key)} (${payload.length} bytes)`);
          this.flushPool();
          return true;
        } catch (retryErr) {
          rethrowHostFault(retryErr);
          lastErr = retryErr;
        }
      }
      // Nothing was freed, or what was "freed" was not there (a stale pool): once per call, the last resort.
      const freed = this.evictLastResort(key);
      if (freed > 0) {
        try {
          this.env.kv.put(key, payload);
          this.env.log("info", `kv: evicted ${freed} catalogue copies to store ${keyPrefixForLog(key)} (${payload.length} bytes)`);
          return true;
        } catch (retryErr) {
          rethrowHostFault(retryErr);
          lastErr = retryErr;
        }
      }
    }
    this.logWriteFailure(key, payload.length, lastErr);
    return false;
  }

  private logWriteFailure(key: string, size: number, err: unknown): void {
    const now = this.env.now();
    const last = lastWriteFailLog.get(this.env.kv);
    if (last !== undefined && now - last < WRITE_FAIL_LOG_INTERVAL_MS) return;
    lastWriteFailLog.set(this.env.kv, now);
    const msg = typeof err === "string" ? err : String((err as { message?: unknown })?.message || err);
    const code = extractFaultCode(err, msg) || "error";
    try {
      this.env.log("warn", `kv: write failed prefix=${keyPrefixForLog(key)} bytes=${size} code=${code}`);
    } catch { /* logging must never fail a write */ }
  }

  private flushPool(): void {
    const pool = this.deferredPool;
    if (!pool) return;
    this.deferredPool = null;
    try {
      this.env.kv.put(EVICT_POOL_KEY, pool);
    } catch (err) {
      rethrowHostFault(err);
    }
  }

  /** Background routes (browse, changes, the album job) may run the full reclaim pass; everything else only the cheap minimum. */
  setBulkEviction(allowed: boolean): void {
    this.bulkAllowed = allowed;
  }

  /**
   * Called at the start of a background route: when the host's tally says the store is near its
   * key or byte limit, one full reclaim pass runs now, before any write fails. The tally is a
   * single row read on the host (kv.usage), so asking costs nothing like a listing.
   * Returns the number of keys removed.
   */
  reclaimIfNeeded(): number {
    if (this.bulkRan || !this.env.kv.usage) return 0;
    let usage: { bytes: number; keys: number; quotaBytes: number; quotaKeys: number };
    try {
      usage = this.env.kv.usage();
    } catch (err) {
      rethrowHostFault(err);
      return 0;
    }
    const quotaKeys = usage.quotaKeys || KV_HOST_QUOTA_KEYS;
    const highKeys = Math.min(KV_HIGH_WATER_KEYS, Math.floor(quotaKeys * 0.95));
    const nearBytes = usage.quotaBytes > 0 && usage.bytes >= usage.quotaBytes * 0.9;
    if (usage.keys < highKeys && !nearBytes) return 0;
    this.bulkRan = true;
    const n = this.evictBulk("", 0, usage.keys, nearBytes);
    this.flushPool();
    return n;
  }

  /**
   * Make room after the host refused a put. `needBytes` is the value size of that write.
   * - Where the full pass is allowed (background routes) and has not run yet in this call: ONE pass
   *   down to KV_LOW_WATER_KEYS (evictBulk), so the next hundreds of writes need nothing.
   * - Anywhere else (a call a player waits for): the cheap minimum (evictMinimal), no listing of the
   *   store and no per-key reads. The full pass is left to a background route.
   * Returns how many keys were removed.
   */
  evictForWrite(keepKey: string, needBytes: number): number {
    if (this.bulkAllowed && !this.bulkRan) {
      this.bulkRan = true;
      return this.evictBulk(keepKey, needBytes);
    }
    return this.evictMinimal(keepKey);
  }

  private deleteQuietly(k: string): boolean {
    try {
      this.env.kv.delete(k);
      this.mem.delete(k);
      return true;
    } catch (err) {
      rethrowHostFault(err);
      return false;
    }
  }

  /** `n` of `arr` spread evenly over it, from an offset that moves with the clock (no reads: key order is all there is). */
  private strideTake(arr: string[], n: number): string[] {
    if (n <= 0 || arr.length === 0) return [];
    if (n >= arr.length) return arr.slice();
    const stride = arr.length / n;
    const offset = Math.floor(this.env.now() / 1000) % Math.max(1, Math.floor(stride));
    const out: string[] = [];
    const seen = new Set<number>();
    for (let i = 0; i < n; i++) {
      const idx = Math.min(arr.length - 1, Math.floor(i * stride) + offset);
      if (seen.has(idx)) continue;
      seen.add(idx);
      out.push(arr[idx]);
    }
    return out;
  }

  /**
   * The full reclaim pass: ONE listing of the store, no per-key reads. Down to KV_LOW_WATER_KEYS keys:
   *  (a) every dead key (old version prefixes, legacy prefixes), unread;
   *  (b) then, only as far as still needed, by class: 1 ephemeral caches, 2 provider copies,
   *      `album_v2:` catalogue copies, other class 3, and last of all the resolver's current records (class 4).
   *      Within a class the victims are spread evenly over the key order from an offset that moves with the
   *      clock: a key list carries no ages and reading thousands of entries to find the oldest is what made
   *      every new key at the cap slow. The catalogue copies are re-fetchable, so an arbitrary 1,500
   *      of 9,469 is cheap to lose.
   * Never the key being written, nor class -1 (rate gates, control keys). Leaves a pool of further
   * victims in EVICT_POOL_KEY for the /resolve path.
   */
  private evictBulk(keepKey: string, needBytes: number, knownKeys?: number, byteBound = false): number {
    let keys: string[];
    try {
      keys = this.env.kv.list("");
    } catch (err) {
      rethrowHostFault(err);
      return 0;
    }
    const groups: Record<string, string[]> = { dead: [], c1: [], c2: [], album: [], mb: [], c3: [], c4: [] };
    for (const k of keys) {
      if (!k || k === keepKey) continue;
      const c = kvKeyClass(k);
      if (c < 0) continue;
      if (c === 0) groups.dead.push(k);
      else if (c === 3 && k.startsWith("album_v2:")) groups.album.push(k);
      // A MusicBrainz copy costs a 3.5 s fetch in a later play: it goes after the catalogue copies.
      else if (c === 2 && k.startsWith("mb:")) groups.mb.push(k);
      else groups["c" + c].push(k);
    }
    const total = knownKeys ?? keys.length;
    // Down to the low-water mark, one slot more for the write that failed; a store near its byte limit gives a further 1,000 slots.
    let need = Math.max(0, total - KV_LOW_WATER_KEYS) + (keepKey ? 1 : 0) + (byteBound ? 1000 : 0);
    need = Math.max(need, Math.ceil(needBytes / KEY_CHARGE_BYTES));
    const victims: string[] = [...groups.dead];
    let remaining = Math.max(0, need - victims.length);
    for (const g of ["c1", "c2", "album", "mb", "c3", "c4"]) {
      if (remaining <= 0) break;
      const take = this.strideTake(groups[g], remaining);
      victims.push(...take);
      remaining -= take.length;
    }
    let deleted = 0;
    const gone = new Set<string>();
    for (const k of victims) {
      if (this.deleteQuietly(k)) {
        deleted++;
        gone.add(k);
      }
    }
    // The pool for the /resolve path: further catalogue copies, so no listing is needed there.
    const pool = this.strideTake(groups.album.filter((k) => !gone.has(k)), EVICT_POOL_SIZE);
    // Written after the write that triggered this pass (a new key must not take its slot).
    this.deferredPool = JSON.stringify({ tag: DEAD_SWEEP_TAG, keys: pool });
    this.env.log(
      "info",
      `kv: reclaimed ${deleted} of ${total} keys (dead ${groups.dead.length}, other ${deleted - groups.dead.length}); about ${total - deleted} left`
    );
    return deleted;
  }

  /**
   * The cheap minimum for a write that hit the quota inside a /resolve call: no listing of the whole
   * store and no per-key reads. With the pool the last full pass left (no listing at all) a fixed batch
   * of catalogue copies goes; without one, dead-version keys are looked for by listing ONE narrow
   * prefix (the album records, where the dead versions are), once per call. Nothing found: 0 (the
   * caller then tries evictLastResort).
   */
  private evictMinimal(keepKey: string): number {
    if (this.minimalExhausted) return 0;
    let deleted = 0;
    let pool: { tag?: string; keys?: string[] } | null = null;
    try {
      const raw = this.env.kv.get(EVICT_POOL_KEY);
      pool = raw ? (JSON.parse(raw) as { tag?: string; keys?: string[] }) : null;
    } catch (err) {
      rethrowHostFault(err);
    }
    if (pool?.keys && pool.keys.length > 0) {
      const rest: string[] = [];
      for (const k of pool.keys) {
        if (deleted < EVICT_MINIMAL_BATCH && k !== keepKey && kvKeyClass(k) >= 0) {
          if (this.deleteQuietly(k)) deleted++;
        } else {
          rest.push(k);
        }
      }
      try {
        this.env.kv.put(EVICT_POOL_KEY, JSON.stringify({ tag: pool.tag, keys: rest }));
      } catch (err) {
        rethrowHostFault(err);
      }
    } else if (!this.deadScanned) {
      // No pool (no full pass has run yet): dead versions of the album records, one narrow listing, once per call.
      this.deadScanned = true;
      let found: string[] = [];
      try {
        found = this.env.kv.list("alb_rel");
      } catch (err) {
        rethrowHostFault(err);
      }
      for (const k of found) {
        if (deleted >= EVICT_MINIMAL_BATCH) break;
        if (k !== keepKey && isDeadVersionKey(k) && this.deleteQuietly(k)) deleted++;
      }
    }
    if (deleted === 0) this.minimalExhausted = true;
    return deleted;
  }

  /**
   * When the cheap minimum freed nothing, or the write still fails after it (a pool that names keys
   * which are gone: deleting a missing key succeeds without freeing anything): once per call, the
   * pool is dropped and up to EVICT_MINIMAL_BATCH `album_v2:` copies (re-fetchable) are deleted, found by
   * listing ONE narrow prefix (the host's list takes a prefix only, no limit): `album_v2:al-` and two
   * digits from the clock, about 1% of the copies; a shorter prefix only if that one is empty.
   */
  private evictLastResort(keepKey: string): number {
    if (this.lastResortRan) return 0;
    this.lastResortRan = true;
    this.minimalExhausted = true;
    this.deleteQuietly(EVICT_POOL_KEY);
    const t = Math.floor(this.env.now() / 1000);
    const d1 = 1 + (t % 9);
    const d2 = Math.floor(t / 9) % 10;
    let deleted = 0;
    for (const prefix of [`album_v2:al-${d1}${d2}`, `album_v2:al-${d1}`, "album_v2:"]) {
      let found: string[] = [];
      try {
        found = this.env.kv.list(prefix);
      } catch (err) {
        rethrowHostFault(err);
        return deleted;
      }
      for (const k of found) {
        if (deleted >= EVICT_MINIMAL_BATCH) break;
        if (k !== keepKey && this.deleteQuietly(k)) deleted++;
      }
      if (deleted > 0) break;
    }
    return deleted;
  }

  delete(key: string): void {
    this.mem.delete(key);
    try {
      this.env.kv.delete(key);
    } catch (err) {
      rethrowHostFault(err);
      // ignore
    }
  }

  /**
   * Reclaim space when plugins_kv hits Ether's 50 MiB quota (e.g. legacy 0.2.4 installs
   * that persisted raw 86 KB Deezer responses). Deletes legacy versioned prefixes first,
   * then bulky raw dz:* entries, then expired/oldest album_v2:* entries.
   */
  evictForSpace(maxDeletes = 64, keepKey = ""): number {
    let deleted = 0;
    const tryDelete = (k: string): boolean => {
      if (!k || k === keepKey || k.startsWith("rl:")) return false;
      try {
        this.env.kv.delete(k);
        this.mem.delete(k);
        deleted++;
        return true;
      } catch (err) {
        rethrowHostFault(err);
        return false;
      }
    };

    const listSafe = (prefix: string): string[] => {
      try {
        return this.env.kv.list(prefix);
      } catch (err) {
        rethrowHostFault(err);
        return [];
      }
    };

    // 1. Dead legacy versioned prefixes (zero live readers).
    for (const prefix of LEGACY_BLOAT_PREFIXES) {
      if (deleted >= maxDeletes) return deleted;
      for (const k of listSafe(prefix)) {
        if (deleted >= maxDeletes) return deleted;
        tryDelete(k);
      }
    }

    // 1b. Short-lived search dedup memos (rebuilt safely after 5 min window).
    for (const k of listSafe("sq_v2:")) {
      if (deleted >= maxDeletes) return deleted;
      tryDelete(k);
    }

    // 2. Bulky raw Deezer payloads (rebuilt on demand / already stored compactly in album_v2:*).
    for (const prefix of BULKY_RAW_DEEZER_PREFIXES) {
      if (deleted >= maxDeletes) return deleted;
      const keys = listSafe(prefix);
      // Prioritize 86 KB paginated artist-albums payloads first when listing dz:artist:
      if (prefix === "dz:artist:") {
        for (const k of keys) {
          if (deleted >= maxDeletes) return deleted;
          if (isBulkyArtistAlbumsPageKey(k)) tryDelete(k);
        }
      }
      for (const k of keys) {
        if (deleted >= maxDeletes) return deleted;
        if (prefix === "dz:artist:" && isBulkyArtistAlbumsPageKey(k)) continue;
        tryDelete(k);
      }
    }

    // 3. Fallback: evict oldest/expired album_v2:* entries if still tight.
    if (deleted < maxDeletes) {
      const now = this.env.now();
      const albumKeys = listSafe("album_v2:");
      for (const k of albumKeys) {
        if (deleted >= maxDeletes) return deleted;
        try {
          const raw = this.env.kv.get(k);
          if (raw) {
            const parsed = JSON.parse(raw) as CacheEnvelope<unknown>;
            if (typeof parsed?.exp === "number" && parsed.exp <= now) {
              tryDelete(k);
            }
          }
        } catch (err) {
          rethrowHostFault(err);
        }
      }
      for (const k of albumKeys) {
        if (deleted >= maxDeletes) return deleted;
        tryDelete(k);
      }
    }

    return deleted;
  }

  /**
   * Bounded incremental sweep run on background sync / resolve to clean up legacy
   * versioned prefixes and bulky raw Deezer payloads left by <=0.2.4 installs so
   * existing deployments automatically recover well below Ether's 50 MiB KV quota.
   */
  sweepLegacyBloat(maxDeletes = 120): number {
    if (this.get<boolean>(BLOAT_SWEPT_KEY)) return 0;

    let deleted = 0;
    const listSafe = (prefix: string): string[] => {
      try {
        return this.env.kv.list(prefix);
      } catch (err) {
        rethrowHostFault(err);
        return [];
      }
    };

    const deleteKey = (k: string): void => {
      try {
        this.env.kv.delete(k);
        this.mem.delete(k);
        deleted++;
      } catch (err) {
        rethrowHostFault(err);
      }
    };

    let moreRemains = false;
    for (const prefix of [...LEGACY_BLOAT_PREFIXES, "dz:album:", "dz:search:"]) {
      const keys = listSafe(prefix);
      for (const k of keys) {
        if (deleted >= maxDeletes) {
          moreRemains = true;
          break;
        }
        deleteKey(k);
      }
      if (moreRemains) break;
    }

    if (!moreRemains) {
      const artistKeys = listSafe("dz:artist:");
      for (const k of artistKeys) {
        if (!isBulkyArtistAlbumsPageKey(k)) continue;
        if (deleted >= maxDeletes) {
          moreRemains = true;
          break;
        }
        deleteKey(k);
      }
    }

    if (deleted > 0) {
      this.env.log("info", `kv: swept ${deleted} legacy/bulky cache keys${moreRemains ? " (more remaining)" : " (clean)"}`);
    }
    if (!moreRemains) {
      this.set(BLOAT_SWEPT_KEY, true, 24 * HOUR_MS);
    }
    return deleted;
  }

  /** One call-level deadline (ms, 0 = none): once it has passed, no network read may start (Deezer and MusicBrainz check it). */
  private deadlineAt = 0;
  setDeadline(atMs: number): void {
    this.deadlineAt = atMs;
  }
  pastDeadline(): boolean {
    return this.deadlineAt > 0 && this.env.now() >= this.deadlineAt;
  }

  /**
   * Sliding-window rate gate stored in KV so concurrent hosted instances respect upstream limits.
   * Returns true if a request may proceed right now, false if the caller should defer or use cache.
   */
  tryAcquireRateSlot(bucketKey: string, maxInWindow: number, windowMs: number): boolean {
    const now = this.env.now();
    const cooldownUntil = this.getNumber(bucketKey + ":cooldown");
    if (cooldownUntil > now) return false;

    const raw = this.env.kv.get(bucketKey + ":win");
    let stamps: number[] = [];
    if (raw) {
      try {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) {
          stamps = parsed.filter((t) => typeof t === "number" && now - t < windowMs);
        }
      } catch {
        stamps = [];
      }
    }
    if (stamps.length >= maxInWindow) {
      return false;
    }
    stamps.push(now);
    this.putPersisted(bucketKey + ":win", JSON.stringify(stamps));
    return true;
  }

  /** How many requests the sliding-window gate would still let through right now (0 while cooling
   * down). Does not take a slot. */
  freeRateSlots(bucketKey: string, maxInWindow: number, windowMs: number): number {
    if (this.pastDeadline()) return 0;
    const now = this.env.now();
    if (this.getNumber(bucketKey + ":cooldown") > now) return 0;
    let used = 0;
    try {
      const raw = this.env.kv.get(bucketKey + ":win");
      const parsed = raw ? JSON.parse(raw) : [];
      if (Array.isArray(parsed)) used = parsed.filter((t) => typeof t === "number" && now - t < windowMs).length;
    } catch (err) {
      rethrowHostFault(err);
    }
    return Math.max(0, maxInWindow - used);
  }

  /**
   * Strict interval gate (e.g. MusicBrainz <= 1 req/sec). Returns true if the slot was claimed.
   */
  tryAcquireInterval(bucketKey: string, minIntervalMs: number): boolean {
    if (this.pastDeadline()) return false;
    const now = this.env.now();
    // A pause set after a 503/429 (setCooldown) holds this gate too, not only the windowed one.
    if (now < this.getNumber(bucketKey + ":cooldown")) return false;
    const nextAt = this.getNumber(bucketKey + ":nextAt");
    if (now < nextAt) return false;
    this.putPersisted(bucketKey + ":nextAt", String(now + minIntervalMs));
    return true;
  }

  setCooldown(bucketKey: string, durationMs: number): void {
    this.putPersisted(bucketKey + ":cooldown", String(this.env.now() + durationMs));
  }

  private getNumber(key: string): number {
    try {
      const raw = this.env.kv.get(key);
      if (!raw) return 0;
      const n = Number(raw);
      return Number.isFinite(n) ? n : 0;
    } catch (err) {
      rethrowHostFault(err);
      return 0;
    }
  }
}

export const HOUR_MS = 60 * 60 * 1000;
export const DAY_MS = 24 * HOUR_MS;
