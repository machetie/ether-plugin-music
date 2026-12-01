import type { HostEnv, HttpFetchResponse } from "./types.ts";
import { KVCache, HOUR_MS, DAY_MS, rethrowHostFault, isHostTimeoutFault } from "./kv.ts";

const DEEZER_BASE = "https://api.deezer.com";
const USER_AGENT = "EtherMusic/0.2.6 (https://ether.media)";
const RATE_BUCKET = "rl:deezer";
const DEEZER_HEADERS = {
  "Accept": "application/json",
  "User-Agent": USER_AGENT,
};

/** One Deezer GET for prefetch: where it goes, how it is cached, and how long it may take. */
export interface DeezerSpec {
  path: string;
  cacheKey: string;
  ttlMs: number;
  timeoutMs: number;
  options?: { persist?: boolean; compact?: (raw: any) => any };
}

function slimArtist(a: DeezerArtist): DeezerArtist {
  const out: DeezerArtist = { id: a.id, name: a.name };
  if (a.picture_xl) out.picture_xl = a.picture_xl;
  else if (a.picture_big) out.picture_big = a.picture_big;
  if (a.picture_big && a.picture_big !== out.picture_xl) out.picture_big = a.picture_big;
  if (typeof a.nb_album === "number") out.nb_album = a.nb_album;
  if (typeof a.nb_fan === "number") out.nb_fan = a.nb_fan;
  return out;
}

function slimAlbumSummary(al: DeezerAlbumSummary): DeezerAlbumSummary {
  const out: DeezerAlbumSummary = { id: al.id, title: al.title };
  if (al.cover_xl) out.cover_xl = al.cover_xl;
  if (al.cover_big) out.cover_big = al.cover_big;
  if (typeof al.genre_id === "number") out.genre_id = al.genre_id;
  if (typeof al.fans === "number") out.fans = al.fans;
  if (al.release_date) out.release_date = al.release_date;
  if (al.record_type) out.record_type = al.record_type;
  if (al.explicit_lyrics) out.explicit_lyrics = true;
  if (al.artist && al.artist.id) {
    out.artist = {
      id: al.artist.id,
      name: al.artist.name,
      ...(al.artist.picture_xl ? { picture_xl: al.artist.picture_xl } : {}),
      ...(al.artist.picture_big ? { picture_big: al.artist.picture_big } : {}),
    };
  }
  return out;
}

function slimTrack(t: DeezerTrack, includeAlbum = true): DeezerTrack {
  const out: DeezerTrack = {
    id: t.id,
    title: t.title,
    duration: t.duration,
  };
  if (t.title_short && t.title_short !== t.title) out.title_short = t.title_short;
  if (typeof t.rank === "number") out.rank = t.rank;
  if (typeof t.track_position === "number") out.track_position = t.track_position;
  if (typeof t.disk_number === "number") out.disk_number = t.disk_number;
  if (t.explicit_lyrics) out.explicit_lyrics = true;
  if (t.isrc) out.isrc = t.isrc;
  if (t.artist && t.artist.id) out.artist = { id: t.artist.id, name: t.artist.name };
  if (Array.isArray(t.contributors) && t.contributors.length > 0) {
    out.contributors = t.contributors.slice(0, 6).map((c) => ({
      id: c.id,
      name: c.name,
      ...(c.role ? { role: c.role } : {}),
    }));
  }
  if (includeAlbum && t.album && t.album.id) {
    out.album = slimAlbumSummary(t.album);
  }
  return out;
}

export class RateLimitError extends Error {
  retryAfterSeconds: number;
  constructor(retryAfterSeconds: number, message = "Upstream rate limit reached") {
    super(message);
    this.name = "RateLimitError";
    this.retryAfterSeconds = Math.max(1, Math.min(60, Math.ceil(retryAfterSeconds)));
  }
}

export interface DeezerArtist {
  id: number;
  name: string;
  picture_medium?: string;
  picture_big?: string;
  picture_xl?: string;
  nb_album?: number;
  nb_fan?: number;
}

export interface DeezerAlbumSummary {
  id: number;
  title: string;
  cover_medium?: string;
  cover_big?: string;
  cover_xl?: string;
  genre_id?: number;
  fans?: number;
  release_date?: string;
  record_type?: string;
  explicit_lyrics?: boolean;
  artist?: { id: number; name: string; picture_xl?: string; picture_big?: string };
}

export interface DeezerPlaylist {
  id: number;
  title: string;
  description?: string;
  nb_tracks?: number;
  fans?: number;
  picture_xl?: string;
  picture_big?: string;
  user?: { name?: string };
  tracks: DeezerTrack[];
}

export interface DeezerTrack {
  id: number;
  title: string;
  title_short?: string;
  /** The version tag, such as " (Live)" or " (2004 Remaster)". */
  title_version?: string;
  duration: number;
  rank?: number;
  track_position?: number;
  disk_number?: number;
  explicit_lyrics?: boolean;
  isrc?: string;
  artist?: { id: number; name: string };
  contributors?: Array<{ id: number; name: string; role?: string }>;
  album?: DeezerAlbumSummary;
}

export interface DeezerAlbumDetail extends DeezerAlbumSummary {
  upc?: string;
  label?: string;
  nb_tracks?: number;
  duration?: number;
  genres?: { data?: Array<{ id: number; name: string }> };
  contributors?: Array<{ id: number; name: string; role?: string }>;
  tracks?: { data?: DeezerTrack[] };
}

/**
 * The host allows 6 concurrent fetches per origin (shared across all of Ether) and time spent
 * waiting for a slot counts against each request's own timeout. So one prefetch batch never
 * holds more than this many requests; callers pass specs in priority order and the rest is dropped.
 */
export const PREFETCH_MAX_BATCH = 6;

/** At most this many pages of one album's track listing are read (100 tracks each). */
const MAX_TRACK_PAGES = 6;

/** What is kept of a playlist: its card and up to 100 slimmed tracks. */
function compactPlaylist(r: any): any {
  return {
    id: r?.id, title: r?.title, description: r?.description || "", nb_tracks: r?.nb_tracks, fans: r?.fans,
    picture_xl: r?.picture_xl, picture_big: r?.picture_big, user: r?.creator ? { name: r.creator.name } : undefined,
    tracks: Array.isArray(r?.tracks?.data) ? r.tracks.data.slice(0, 100).map((t: DeezerTrack) => slimTrack(t, true)) : [],
  };
}

function compactChartPlaylists(r: any): any {
  return { data: Array.isArray(r?.data) ? r.data.map((p: any) => ({ id: p.id, title: p.title, nb_tracks: p.nb_tracks, fans: p.fans, picture_xl: p.picture_xl, picture_big: p.picture_big, user: p.user ? { name: p.user.name } : undefined })) : [] };
}

export class DeezerClient {
  private env: HostEnv;
  private cache: KVCache;
  private strictRateLimit: boolean;

  constructor(env: HostEnv, cache: KVCache, strictRateLimit = false) {
    this.env = env;
    this.cache = cache;
    this.strictRateLimit = strictRateLimit;
  }

  private getJson<T>(
    path: string,
    cacheKey: string,
    ttlMs: number,
    timeoutMs = 4000,
    options?: { persist?: boolean; compact?: (raw: T) => T }
  ): T | null {
    return this.getJsonEx<T>(path, cacheKey, ttlMs, timeoutMs, options).value;
  }

  /**
   * Like getJson, but says what the null means. outcome:
   *  - "ok": answered (fresh fetch) or served from a fresh cache entry
   *  - "stale": the fetch failed and an expired copy was served instead
   *  - "not_found": Deezer answered that the object does not exist (HTTP 404 or error code 800)
   *  - "failed": no answer: network error, timeout, HTTP 5xx, rate gate, quota answer, bad body
   * A failure is never written to the cache. One immediate retry for a network error or 5xx
   * (needs a free rate slot and time left in timeoutMs); none for rate-limit or quota answers.
   */
  getJsonEx<T>(
    path: string,
    cacheKey: string,
    ttlMs: number,
    timeoutMs = 4000,
    options?: { persist?: boolean; compact?: (raw: T) => T }
  ): { value: T | null; outcome: "ok" | "stale" | "not_found" | "failed" } {
    const memOnly = options?.persist === false;
    const cached = this.cache.get<T>(cacheKey, { memOnly });
    if (cached !== null) return { value: cached, outcome: "ok" };

    const failed = (): { value: T | null; outcome: "stale" | "failed" } => {
      const stale = this.cache.getStale<T>(cacheKey, { memOnly });
      return stale !== null ? { value: stale, outcome: "stale" } : { value: null, outcome: "failed" };
    };

    // No read starts once the call's deadline has passed (a stored copy serves, if there is one).
    if (this.cache.pastDeadline()) return failed();
    const startMs = this.env.now();
    for (let attempt = 0; attempt < 2; attempt++) {
      if (attempt > 0 && this.cache.pastDeadline()) return failed();
      // Respect Deezer's 50 req / 5s public rate limit (stay safely under at 38 / 5s).
      if (!this.cache.tryAcquireRateSlot(RATE_BUCKET, 38, 5000)) {
        const res = failed();
        if (res.value === null && this.strictRateLimit) {
          throw new RateLimitError(5, "Deezer rate window reached; retry shortly");
        }
        return res;
      }
      const remaining = attempt === 0 ? timeoutMs : Math.max(350, timeoutMs - (this.env.now() - startMs));
      if (attempt > 0 && this.env.now() - startMs >= timeoutMs) return failed();

      let retryable = false;
      try {
        const resp = this.env.http.fetch({
          method: "GET",
          url: `${DEEZER_BASE}${path}`,
          headers: DEEZER_HEADERS,
          timeoutMs: remaining,
        });

        const step = this.interpret<T>(resp, cacheKey, ttlMs, options);
        if (step.kind === "ok") return { value: step.value, outcome: "ok" };
        if (step.kind === "not_found") return { value: null, outcome: "not_found" };
        if (step.kind === "retry") {
          retryable = true;
        } else if (step.kind === "failed") {
          return failed();
        } else {
          // Rate-limit or quota answer: cool down, serve a stale copy, never retry.
          const res = failed();
          if (res.value === null && this.strictRateLimit) {
            throw new RateLimitError(step.retryAfterSeconds, step.message);
          }
          return res;
        }
      } catch (err) {
        // Our own timeoutMs expiring is a failed fetch (stale copy or null), not a fatal host fault.
        // The budget is spent, so no retry.
        if (isHostTimeoutFault(err)) return failed();
        rethrowHostFault(err);
        if (err instanceof RateLimitError) throw err;
        retryable = true;
      }
      if (!retryable) break;
    }
    return failed();
  }

  /**
   * Turn one Deezer HTTP answer into a step: store a good body in the cache (compacted, with the
   * caller's persist choice), set the cooldown for rate-limit and quota answers, and say what
   * happened. Shared by getJsonEx and prefetch so both treat answers the same way.
   */
  private interpret<T>(
    resp: HttpFetchResponse,
    cacheKey: string,
    ttlMs: number,
    options?: { persist?: boolean; compact?: (raw: T) => T }
  ):
    | { kind: "ok"; value: T }
    | { kind: "not_found" }
    | { kind: "retry" }
    | { kind: "failed" }
    | { kind: "limited"; retryAfterSeconds: number; message: string } {
    if (resp.status === 403 || resp.status === 429) {
      this.cache.setCooldown(RATE_BUCKET, 12_000);
      return { kind: "limited", retryAfterSeconds: 12, message: `Deezer returned HTTP ${resp.status}` };
    }
    if (resp.status === 404) return { kind: "not_found" };
    if (resp.status >= 500) return { kind: "retry" };
    if (resp.status < 200 || resp.status >= 300 || !resp.body) return { kind: "failed" };
    const parsed = JSON.parse(resp.body) as any;
    if (parsed && parsed.error) {
      const code = Number(parsed.error.code);
      // Deezer quota error code 4 -> cool down cleanly.
      if (code === 4) {
        this.cache.setCooldown(RATE_BUCKET, 8_000);
        return { kind: "limited", retryAfterSeconds: 8, message: "Deezer quota limit reached" };
      }
      // 800 = DataException: the object does not exist. Anything else is an upstream fault.
      if (code === 800 || parsed.error.type === "DataException") return { kind: "not_found" };
      return { kind: "failed" };
    }
    const value = options?.compact ? options.compact(parsed as T) : (parsed as T);
    this.cache.set(cacheKey, value, ttlMs, { persist: options?.persist });
    return { kind: "ok", value };
  }

  /**
   * Warm the cache for several GETs at once with one http.fetchMany call, so the getters find
   * their answers cached. Entries already cached are skipped; each request takes one slot of the
   * rate gate (entries that get no slot are dropped). At most PREFETCH_MAX_BATCH requests are
   * sent: later specs (lower priority) are dropped. A failed, slow or odd answer is simply not
   * cached; there is no retry. Returns how many answers were cached, or -1 when the host has no
   * fetchMany (the caller then keeps its sequential path).
   */
  prefetch(specs: DeezerSpec[]): number {
    const many = this.env.http.fetchMany;
    if (typeof many !== "function") return -1;
    if (this.cache.pastDeadline()) return 0;
    const todo: DeezerSpec[] = [];
    const seen = new Set<string>();
    for (const sp of specs) {
      if (seen.has(sp.cacheKey)) continue;
      seen.add(sp.cacheKey);
      if (this.cache.get(sp.cacheKey, { memOnly: sp.options?.persist === false }) !== null) continue;
      if (todo.length >= PREFETCH_MAX_BATCH) break;
      if (!this.cache.tryAcquireRateSlot(RATE_BUCKET, 38, 5000)) break;
      todo.push(sp);
    }
    if (todo.length === 0) return 0;
    let answers: Array<HttpFetchResponse | { error: { code: string; message: string } }>;
    try {
      answers = many.call(
        this.env.http,
        todo.map((sp) => ({
          method: "GET",
          url: `${DEEZER_BASE}${sp.path}`,
          headers: DEEZER_HEADERS,
          timeoutMs: sp.timeoutMs,
        })),
        { concurrency: Math.min(PREFETCH_MAX_BATCH, todo.length) }
      );
    } catch (err) {
      if (isHostTimeoutFault(err)) return 0;
      rethrowHostFault(err);
      return 0;
    }
    let stored = 0;
    for (let i = 0; i < todo.length; i++) {
      const ans = Array.isArray(answers) ? (answers[i] as any) : null;
      if (!ans || ans.error || typeof ans.status !== "number") continue;
      try {
        const sp = todo[i];
        const step = this.interpret<any>(ans as HttpFetchResponse, sp.cacheKey, sp.ttlMs, sp.options);
        if (step.kind === "ok") stored++;
      } catch (err) {
        rethrowHostFault(err);
      }
    }
    return stored;
  }

  /** The cached answer for a spec (fresh only), or null. Never touches the network. */
  peek<T>(spec: { cacheKey: string; options?: { persist?: boolean } }): T | null {
    return this.cache.get<T>(spec.cacheKey, { memOnly: spec.options?.persist === false });
  }

  /** Specs: one definition of path, cache key, TTL and storage per call, used by the getters and by prefetch. */
  searchArtistsSpec(query: string, limit = 8): Omit<DeezerSpec, "timeoutMs"> | null {
    const q = encodeURIComponent(query.trim());
    if (!q) return null;
    return { path: `/search/artist?q=${q}&limit=${limit}`, cacheKey: `dz:search:ar:${query.trim().toLowerCase()}:${limit}`, ttlMs: 15 * 60 * 1000, options: { persist: false } };
  }

  searchAlbumsSpec(query: string, limit = 10): Omit<DeezerSpec, "timeoutMs"> | null {
    const q = encodeURIComponent(query.trim());
    if (!q) return null;
    return { path: `/search/album?q=${q}&limit=${limit}`, cacheKey: `dz:search:al:${query.trim().toLowerCase()}:${limit}`, ttlMs: 15 * 60 * 1000, options: { persist: false } };
  }

  searchTracksSpec(query: string, limit = 12): Omit<DeezerSpec, "timeoutMs"> | null {
    const q = encodeURIComponent(query.trim());
    if (!q) return null;
    return { path: `/search/track?q=${q}&limit=${limit}`, cacheKey: `dz:search:tr:${query.trim().toLowerCase()}:${limit}`, ttlMs: 15 * 60 * 1000, options: { persist: false } };
  }

  albumSpec(albumId: number): Omit<DeezerSpec, "timeoutMs"> {
    return { path: `/album/${albumId}`, cacheKey: `dz:album:${albumId}`, ttlMs: 30 * 60 * 1000, options: { persist: false } };
  }

  /** The first page of an album's track listing (what getAlbumTracksEx reads first). */
  albumTracksSpec(albumId: number, limit = 100): Omit<DeezerSpec, "timeoutMs"> {
    return { path: `/album/${albumId}/tracks?limit=${limit}`, cacheKey: `dz:album:${albumId}:tracks:${limit}`, ttlMs: 30 * 60 * 1000, options: { persist: false } };
  }

  artistAlbumsSpec(artistId: number, limit = 30): Omit<DeezerSpec, "timeoutMs"> {
    return {
      path: `/artist/${artistId}/albums?limit=${limit}`,
      cacheKey: `dz:artist:${artistId}:albums:${limit}`,
      ttlMs: 2 * DAY_MS,
      options: { compact: (r: { data?: DeezerAlbumSummary[] }) => ({ data: Array.isArray(r?.data) ? r.data.map(slimAlbumSummary) : [] }) },
    };
  }

  artistSpec(artistId: number): Omit<DeezerSpec, "timeoutMs"> {
    return { path: `/artist/${artistId}`, cacheKey: `dz:artist:${artistId}`, ttlMs: 7 * DAY_MS, options: { compact: slimArtist } };
  }

  getGlobalChartArtists(limit = 30): DeezerArtist[] {
    const res = this.getJson<{ data?: DeezerArtist[] }>(
      `/chart/0/artists?limit=${limit}`,
      `dz:chart:0:artists:${limit}`,
      6 * HOUR_MS,
      4000,
      { compact: (r) => ({ data: Array.isArray(r?.data) ? r.data.map(slimArtist) : [] }) }
    );
    return Array.isArray(res?.data) ? res!.data : [];
  }

  getGlobalChartTracks(limit = 30): DeezerTrack[] {
    const res = this.getJson<{ data?: DeezerTrack[] }>(
      `/chart/0/tracks?limit=${limit}`,
      `dz:chart:0:tracks:${limit}`,
      6 * HOUR_MS,
      4000,
      { compact: (r) => ({ data: Array.isArray(r?.data) ? r.data.map((t) => slimTrack(t, true)) : [] }) }
    );
    return Array.isArray(res?.data) ? res!.data : [];
  }

  getGenreChartTracks(genreId: number, limit = 15): DeezerTrack[] {
    const res = this.getJson<{ data?: DeezerTrack[] }>(
      `/chart/${genreId}/tracks?limit=${limit}`,
      `dz:chart:${genreId}:tracks:${limit}`,
      6 * HOUR_MS,
      4000,
      { compact: (r) => ({ data: Array.isArray(r?.data) ? r.data.map((t) => slimTrack(t, true)) : [] }) }
    );
    return Array.isArray(res?.data) ? res!.data : [];
  }

  getEditorialSelection(genreId = 0, limit = 15): DeezerAlbumSummary[] {
    const res = this.getJson<{ data?: DeezerAlbumSummary[] }>(
      `/editorial/${genreId}/selection?limit=${limit}`,
      `dz:ed:${genreId}:sel:${limit}`,
      6 * HOUR_MS,
      4000,
      { compact: (r) => ({ data: Array.isArray(r?.data) ? r.data.map(slimAlbumSummary) : [] }) }
    );
    return Array.isArray(res?.data) ? res!.data : [];
  }

  getCachedArtist(artistId: number): DeezerArtist | null {
    return this.cache.get<DeezerArtist>(`dz:artist:${artistId}`);
  }

  getArtist(artistId: number, timeoutMs = 4000): DeezerArtist | null {
    const sp = this.artistSpec(artistId);
    return this.getJson<DeezerArtist>(sp.path, sp.cacheKey, sp.ttlMs, timeoutMs, sp.options);
  }

  getArtistAlbums(artistId: number, limit = 30, timeoutMs = 4000): DeezerAlbumSummary[] {
    const sp = this.artistAlbumsSpec(artistId, limit);
    const res = this.getJson<{ data?: DeezerAlbumSummary[] }>(sp.path, sp.cacheKey, sp.ttlMs, timeoutMs, sp.options);
    return Array.isArray(res?.data) ? res!.data : [];
  }

  getArtistAlbumsPage(
    artistId: number,
    index = 0,
    limit = 100,
    timeoutMs = 1150
  ): { data: DeezerAlbumSummary[]; total: number; hasNext: boolean; failed: boolean } {
    const safeIdx = Math.max(0, Math.floor(index));
    const safeLim = Math.max(1, Math.min(100, Math.floor(limit)));
    const path = safeIdx > 0
      ? `/artist/${artistId}/albums?index=${safeIdx}&limit=${safeLim}`
      : `/artist/${artistId}/albums?limit=${safeLim}`;
    // Paginated artist discography responses can exceed 80 KB raw and are already stored
    // in Ether's plugin_items catalog after expand; keep them in-memory only to protect KV quota.
    const res = this.getJson<{ data?: DeezerAlbumSummary[]; total?: number; next?: string }>(
      path,
      `dz:artist:${artistId}:albums:p:${safeIdx}:${safeLim}`,
      10 * 60 * 1000,
      timeoutMs,
      {
        persist: false,
        compact: (r) => ({
          data: Array.isArray(r?.data) ? r.data.map(slimAlbumSummary) : [],
          total: r?.total,
          next: r?.next,
        }),
      }
    );
    const data = Array.isArray(res?.data) ? res!.data : [];
    const total = typeof res?.total === "number" ? res.total : safeIdx + data.length;
    const hasNext = Boolean(res?.next) || (data.length >= safeLim && safeIdx + data.length < total);
    // No answer at all (timeout, rate limit, upstream error) is not "no albums".
    return { data, total, hasNext, failed: res == null };
  }

  getArtistTopTracks(artistId: number, limit = 10): DeezerTrack[] {
    const res = this.getJson<{ data?: DeezerTrack[] }>(
      `/artist/${artistId}/top?limit=${limit}`,
      `dz:artist:${artistId}:top:${limit}`,
      2 * DAY_MS,
      4000,
      { compact: (r) => ({ data: Array.isArray(r?.data) ? r.data.map((t) => slimTrack(t, true)) : [] }) }
    );
    return Array.isArray(res?.data) ? res!.data : [];
  }

  getArtistRelated(artistId: number, limit = 10): DeezerArtist[] {
    const res = this.getJson<{ data?: DeezerArtist[] }>(
      `/artist/${artistId}/related?limit=${limit}`,
      `dz:artist:${artistId}:rel:${limit}`,
      7 * DAY_MS,
      4000,
      { compact: (r) => ({ data: Array.isArray(r?.data) ? r.data.map(slimArtist) : [] }) }
    );
    return Array.isArray(res?.data) ? res!.data : [];
  }

  /** Keyless chart playlists (genre 0: worldwide). */
  getChartPlaylists(genreId = 0, limit = 10): Array<Omit<DeezerPlaylist, "tracks">> {
    const res = this.getJson<{ data?: Array<Omit<DeezerPlaylist, "tracks">> }>(
      `/chart/${genreId}/playlists?limit=${limit}`,
      `dz:chart:${genreId}:playlists:${limit}`,
      6 * HOUR_MS,
      4000,
      { compact: compactChartPlaylists }
    );
    return Array.isArray(res?.data) ? res!.data : [];
  }

  /** A public playlist and its first tracks (keyless). One stored copy per playlist, kept for one
   * hour: a chart read in a new change bucket is never a copy as old as the bucket. A failed fetch
   * serves the last copy. */
  getPlaylist(playlistId: number, timeoutMs = 4000): DeezerPlaylist | null {
    const res = this.getJson<any>(
      `/playlist/${playlistId}`,
      `dz:playlist:${playlistId}`,
      HOUR_MS,
      timeoutMs,
      { compact: compactPlaylist }
    );
    return res && res.id ? (res as DeezerPlaylist) : null;
  }

  /** Same read and the same stored copy as getPlaylist (kept as the name the chart refresh uses). */
  getPlaylistFresh(playlistId: number, timeoutMs = 4000): DeezerPlaylist | null {
    return this.getPlaylist(playlistId, timeoutMs);
  }

  /** getChartPlaylists, with whether the list was actually read (fresh, cached or an older copy)
   * rather than missing. A rate-limit throw of the strict client is caught and returned as
   * `rateLimit`, so the caller decides what it means. */
  getChartPlaylistsEx(genreId = 0, limit = 10): { playlists: Array<Omit<DeezerPlaylist, "tracks">>; read: boolean; rateLimit?: RateLimitError } {
    try {
      const res = this.getJsonEx<{ data?: Array<Omit<DeezerPlaylist, "tracks">> }>(
        `/chart/${genreId}/playlists?limit=${limit}`,
        `dz:chart:${genreId}:playlists:${limit}`,
        6 * HOUR_MS,
        4000,
        { compact: compactChartPlaylists }
      );
      const read = res.outcome === "ok" || res.outcome === "stale";
      return { playlists: read && Array.isArray(res.value?.data) ? res.value!.data! : [], read };
    } catch (err) {
      if (err instanceof RateLimitError) return { playlists: [], read: false, rateLimit: err };
      throw err;
    }
  }

  /** The stored answer getChartPlaylistsEx would serve (fresh only), or null. Never touches the network. */
  peekChartPlaylists(genreId = 0, limit = 10): Array<Omit<DeezerPlaylist, "tracks">> | null {
    const v = this.cache.get<{ data?: Array<Omit<DeezerPlaylist, "tracks">> }>(`dz:chart:${genreId}:playlists:${limit}`);
    return v && Array.isArray(v.data) ? v.data : null;
  }

  /** How many Deezer calls fit in the rate window right now (0 while cooling down). */
  freeRateSlots(): number {
    return this.cache.freeRateSlots(RATE_BUCKET, 38, 5000);
  }

  /** Deezer's keyless artist radio: tracks by the artist and artists like them. */
  getArtistRadio(artistId: number, limit = 40, timeoutMs = 4000): DeezerTrack[] {
    const res = this.getJson<{ data?: DeezerTrack[] }>(
      `/artist/${artistId}/radio?limit=${limit}`,
      `dz:artist:${artistId}:radio:${limit}`,
      6 * HOUR_MS,
      timeoutMs,
      { compact: (r) => ({ data: Array.isArray(r?.data) ? r.data.map((t) => slimTrack(t, true)) : [] }) }
    );
    return Array.isArray(res?.data) ? res!.data : [];
  }

  getAlbum(albumId: number, timeoutMs = 4000): DeezerAlbumDetail | null {
    // MusicCatalog caches the compact CanonicalAlbum under album_v2:al-{id}; persisting raw
    // 20 KB Deezer album payloads alongside it would double-cache and exhaust the 50 MiB KV quota.
    const sp = this.albumSpec(albumId);
    return this.getJson<DeezerAlbumDetail>(sp.path, sp.cacheKey, sp.ttlMs, timeoutMs, sp.options);
  }

  /** getAlbum, with the outcome (see getJsonEx) so callers can tell "no such album" from "no answer". */
  getAlbumEx(albumId: number, timeoutMs = 4000) {
    const sp = this.albumSpec(albumId);
    return this.getJsonEx<DeezerAlbumDetail>(sp.path, sp.cacheKey, sp.ttlMs, timeoutMs, sp.options);
  }

  /**
   * getAlbumTracks, with the outcome (see getJsonEx). Follows the listing's pages (`next`, or a
   * `total` not yet reached) while time is left in `timeoutMs` and at most MAX_TRACK_PAGES pages
   * are read; a page that adds no new track ends it. `complete` is false when a later page
   * failed or the budget ended while the listing said more was to come. When the caller says how
   * many tracks to `expect` (the album's nb_tracks), a listing more than one short of that, or an
   * incomplete one, is not kept in the memory cache: the next ask fetches again.
   */
  getAlbumTracksEx(albumId: number, limit = 100, timeoutMs = 4000, expect = 0): { tracks: DeezerTrack[]; outcome: "ok" | "stale" | "not_found" | "failed"; complete: boolean } {
    const startMs = this.env.now();
    const tracks: DeezerTrack[] = [];
    const seen = new Set<number>();
    let outcome: "ok" | "stale" | "not_found" | "failed" = "ok";
    let complete = true;
    const keys: string[] = [];
    for (let page = 0; page < MAX_TRACK_PAGES; page++) {
      const index = tracks.length;
      const left = page === 0 ? timeoutMs : Math.max(0, timeoutMs - (this.env.now() - startMs));
      if (page > 0 && left < 350) {
        complete = false;
        break;
      }
      const key = index === 0 ? this.albumTracksSpec(albumId, limit).cacheKey : `dz:album:${albumId}:tracks:${limit}:i${index}`;
      keys.push(key);
      const res = this.getJsonEx<{ data?: DeezerTrack[]; total?: number; next?: string }>(
        index === 0 ? `/album/${albumId}/tracks?limit=${limit}` : `/album/${albumId}/tracks?limit=${limit}&index=${index}`,
        key,
        30 * 60 * 1000,
        left,
        { persist: false }
      );
      if (page === 0) outcome = res.outcome;
      else if (res.outcome === "failed" || res.outcome === "not_found") {
        complete = false;
        break;
      }
      const data = Array.isArray(res.value?.data) ? res.value!.data! : [];
      let added = 0;
      for (const t of data) {
        if (!t || seen.has(t.id)) continue;
        seen.add(t.id);
        tracks.push(t);
        added++;
      }
      const more = Boolean(res.value?.next) || (typeof res.value?.total === "number" && tracks.length < res.value.total);
      if (!more || added === 0) break;
      if (page === MAX_TRACK_PAGES - 1) complete = false;
    }
    if (!complete || (expect > 0 && tracks.length < expect - 1)) for (const k of keys) this.cache.delete(k);
    return { tracks, outcome, complete };
  }

  /**
   * Fetch /album/{id}/tracks which includes exact disk_number, track_position, duration, and ISRC.
   */
  getAlbumTracks(albumId: number, limit = 100, timeoutMs = 4000): DeezerTrack[] {
    const res = this.getJson<{ data?: DeezerTrack[] }>(
      `/album/${albumId}/tracks?limit=${limit}`,
      `dz:album:${albumId}:tracks:${limit}`,
      30 * 60 * 1000,
      timeoutMs,
      { persist: false }
    );
    return Array.isArray(res?.data) ? res!.data : [];
  }

  /** One track by its ISRC (keyless); null when Deezer has none. */
  getTrackByIsrc(isrc: string, timeoutMs = 2500): DeezerTrack | null {
    const code = isrc.trim().toUpperCase();
    if (!/^[A-Z]{2}[A-Z0-9]{3}\d{7}$/.test(code)) return null;
    const res = this.getJson<any>(`/track/isrc:${code}`, `dz:isrc:${code}`, 7 * 24 * HOUR_MS, timeoutMs, {
      compact: (r) => (r && r.id ? slimTrack(r as DeezerTrack, true) : { miss: true }),
    });
    return res && res.id ? (res as DeezerTrack) : null;
  }

  /** One page of a public playlist's tracks (keyless), for imports. */
  getPlaylistTracksPage(playlistId: number, index: number, limit = 100, timeoutMs = 4000): { tracks: DeezerTrack[]; total: number } {
    const res = this.getJson<any>(`/playlist/${playlistId}/tracks?index=${index}&limit=${limit}`, `dz:playlist:${playlistId}:tracks:${index}:${limit}`, HOUR_MS, timeoutMs, { persist: false });
    return {
      tracks: Array.isArray(res?.data) ? res.data.map((t: DeezerTrack) => slimTrack(t, true)) : [],
      total: Number(res?.total) || 0,
    };
  }

  searchArtists(query: string, limit = 8, timeoutMs = 1500): DeezerArtist[] {
    const q = encodeURIComponent(query.trim());
    if (!q) return [];
    const sp = this.searchArtistsSpec(query, limit)!;
    const res = this.getJson<{ data?: DeezerArtist[] }>(sp.path, sp.cacheKey, sp.ttlMs, timeoutMs, sp.options);
    return Array.isArray(res?.data) ? res!.data : [];
  }

  searchAlbums(query: string, limit = 10, timeoutMs = 1500): DeezerAlbumSummary[] {
    const q = encodeURIComponent(query.trim());
    if (!q) return [];
    const sp = this.searchAlbumsSpec(query, limit)!;
    const res = this.getJson<{ data?: DeezerAlbumSummary[] }>(sp.path, sp.cacheKey, sp.ttlMs, timeoutMs, sp.options);
    return Array.isArray(res?.data) ? res!.data : [];
  }

  searchTracks(query: string, limit = 12, timeoutMs = 1500): DeezerTrack[] {
    const q = encodeURIComponent(query.trim());
    if (!q) return [];
    const sp = this.searchTracksSpec(query, limit)!;
    const res = this.getJson<{ data?: DeezerTrack[] }>(sp.path, sp.cacheKey, sp.ttlMs, timeoutMs, sp.options);
    return Array.isArray(res?.data) ? res!.data : [];
  }
}
