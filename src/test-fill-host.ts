/**
 * Test harness for the fill queue and chart tags: a fake Deezer world (playlists, genre lists, albums, artists,
 * the worldwide track chart), a FakeHostStore as kinds.items, and a sync driver that stores each /changes
 * response in the store the way the host does (or drops it, to model a lost response).
 */
import type { HostEnv, HttpFetchRequest, HttpFetchResponse, KindChangePage, KindItem } from "./types.ts";
import { MusicCatalog } from "./catalog.ts";
import { KVCache, readSettings } from "./kv.ts";
import { DeezerClient } from "./deezer.ts";
import { MusicBrainzClient } from "./musicbrainz.ts";
import { FakeHostStore } from "./test-host-store.ts";

export interface WorldAlbum {
  artist: number;
  tracks: number[];
  date?: string;
  genre?: string;
}

export function fillWorld() {
  const albums = new Map<number, WorldAlbum>();
  const trackAlbum = new Map<number, number>();
  const playlists = new Map<number, number[]>();
  const genreLists: Record<number, number[]> = {};
  const artists = new Map<number, { name: string; fans?: number }>();
  const fail = { artist: new Set<number>(), album: new Set<number>(), playlist: new Set<number>() };
  const addAlbum = (id: number, artist: number, tracks: number[], date = "2001-05-05") => {
    albums.set(id, { artist, tracks, date });
    for (const t of tracks) trackAlbum.set(t, id);
    if (!artists.has(artist)) artists.set(artist, { name: `Artist ${artist}`, fans: 1000 + artist });
  };
  return { albums, trackAlbum, playlists, genreLists, artists, fail, addAlbum, editorial: [] as number[], chart: [] as number[] };
}

export type FillWorld = ReturnType<typeof fillWorld>;

/** A curated seed artist for the harness (the pre-existing seed refresh then runs in new-bucket calls). */
export function seedArtist(deezerId: number, chartAlbumIds: number[] = []) {
  return {
    deezerId, name: `Seed ${deezerId}`, pictureXL: "https://cdn.test/s.jpg", pictureBig: "", fans: 5000, nbAlbum: 3, genres: ["Rock"], curation: ["Trending"],
    chartAlbumIds, newReleaseAlbumIds: [], classic: false, era: "2000s", chartBonus: 0.3, latestReleaseSec: 0, latestYear: 0,
  };
}

/**
 * `hostCursor`: send back the stored response's cursor as the host does (the first call of each 6 h bucket then
 * takes the new-bucket branch with the seed refresh); otherwise every call names the current bucket.
 * `seed`: the curated seed artists (default none).
 */
export function fillHost(world: FillWorld, opts: { deezerMs?: number; hostMs?: number; noKinds?: boolean; fetchMany?: boolean; hostCursor?: boolean; seed?: ReturnType<typeof seedArtist>[] } = {}) {
  const kvMap = new Map<string, string>();
  kvMap.set("kv:unreleased_seeded:v1", JSON.stringify({ v: 1, exp: Number.MAX_SAFE_INTEGER }));
  // Start at the beginning of a 6 h bucket.
  let now = Date.UTC(2026, 10, 22, 12, 0, 0);
  const advance = (ms: number) => { now += ms; };
  const store = new FakeHostStore(advance);
  store.latencyMs = opts.hostMs ?? 0;
  const logs: string[] = [];
  const reads = { album: 0, artist: 0, playlist: 0, chart: 0, albumIds: [] as number[] };
  const trackJson = (t: number) => {
    const a = world.trackAlbum.get(t)!;
    // A member whose album Deezer no longer has still appears in the playlist.
    const al = world.albums.get(a) || { artist: a % 1000, tracks: [t], date: undefined as string | undefined };
    return { id: t, title: `Song ${t}`, duration: 200, track_position: al.tracks.indexOf(t) + 1, disk_number: 1, artist: { id: al.artist, name: `Artist ${al.artist}` }, album: { id: a, title: `Album ${a}`, release_date: al.date } };
  };
  // When each Deezer and host read of the current call started (ms after the call began).
  let callStart = now;
  const readStarts: number[] = [];
  store.onCall = () => { readStarts.push(now - callStart); };
  const fetch = (req: HttpFetchRequest): HttpFetchResponse => {
    readStarts.push(now - callStart);
    now += opts.deezerMs ?? 50;
    let m = /\/playlist\/(\d+)$/.exec(req.url);
    if (m) {
      reads.playlist++;
      const id = Number(m[1]);
      const ts = world.playlists.get(id);
      if (!ts || world.fail.playlist.has(id)) return { status: 500, body: "" };
      return { status: 200, body: JSON.stringify({ id, title: `List ${id}`, nb_tracks: ts.length, fans: 100, picture_xl: "https://cdn.test/p.jpg", tracks: { data: ts.map(trackJson) } }) };
    }
    m = /\/chart\/(\d+)\/playlists/.exec(req.url);
    if (m) {
      const g = Number(m[1]);
      const ids = g === 0 ? world.editorial : world.genreLists[g] || [];
      return { status: 200, body: JSON.stringify({ data: ids.map((id) => ({ id, title: `List ${id}` })) }) };
    }
    m = /\/chart\/0\/tracks/.exec(req.url);
    if (m) {
      reads.chart++;
      return { status: 200, body: JSON.stringify({ data: world.chart.map(trackJson) }) };
    }
    m = /\/album\/(\d+)(\/tracks)?/.exec(req.url);
    if (m) {
      reads.album++;
      const id = Number(m[1]);
      reads.albumIds.push(id);
      const al = world.albums.get(id);
      if (world.fail.album.has(id)) return { status: 500, body: "" };
      if (!al) return { status: 404, body: "" };
      const data = al.tracks.map(trackJson);
      if (m[2]) return { status: 200, body: JSON.stringify({ data, total: data.length }) };
      return { status: 200, body: JSON.stringify({
        id, title: `Album ${id}`, nb_tracks: al.tracks.length, duration: 200 * al.tracks.length, fans: 500, release_date: al.date, record_type: "album",
        artist: { id: al.artist, name: `Artist ${al.artist}` }, genres: { data: [{ id: 464, name: al.genre || "Metal" }] }, cover_xl: "https://cdn.test/a.jpg",
        tracks: { data },
      }) };
    }
    m = /\/artist\/(\d+)$/.exec(req.url);
    if (m) {
      reads.artist++;
      const id = Number(m[1]);
      if (world.fail.artist.has(id)) return { status: 500, body: "" };
      const a = world.artists.get(id);
      if (!a) return { status: 404, body: "" };
      return { status: 200, body: JSON.stringify({ id, name: a.name, nb_fan: a.fans || 10, nb_album: 3, picture_xl: "https://cdn.test/ar.jpg", picture_big: "https://cdn.test/ar-b.jpg" }) };
    }
    return { status: 404, body: "" };
  };
  const env = {
    now: () => now,
    log: (level: string, msg: string) => { logs.push(`${level}: ${msg}`); },
    kv: {
      get: (k: string) => kvMap.get(k) ?? null,
      put: (k: string, v: string) => { kvMap.set(k, v); },
      delete: (k: string) => { kvMap.delete(k); },
      list: (prefix = "") => Array.from(kvMap.keys()).filter((k: string) => k.startsWith(prefix)),
    },
    // fetchMany (production hosts): the batch costs one answer's time.
    http: { fetch, ...(opts.fetchMany ? { fetchMany: (reqs: HttpFetchRequest[]) => { const t0 = now; const out = reqs.map((r) => { const at = now; const res = fetch(r); now = at; return res; }); now = t0 + (opts.deezerMs ?? 50); return out; } } : {}) },
    ...(opts.noKinds ? {} : { kinds: { items: store.items } }),
    settings: { get: () => ({}) },
    sources: { resolve: () => ({ candidates: [] }) },
  } as unknown as HostEnv;
  // A new catalog per call, as index.ts builds one per request.
  const make = () => {
    const cache = new KVCache(env);
    const catalog = new MusicCatalog(env, cache, new DeezerClient(env, cache, true), new MusicBrainzClient(env, cache), { ...readSettings(env, {}), chartCountries: "none" });
    const artists = opts.seed || [];
    (catalog as any).getCuratedSeed = () => ({ builtAt: 0, bucket: "x", artists: artists.map((a) => ({ ...a, chartAlbumIds: [...a.chartAlbumIds] })) });
    return catalog;
  };
  const bucket = () => `v6-${Math.floor(now / (6 * 3600_000))}`;
  let seq = "";
  // The cursor the host holds: the last stored response's (initially one of the previous bucket).
  let stored = `v6-${Math.floor(now / (6 * 3600_000)) - 1}.0`;
  const responses: KindChangePage[] = [];
  /** One /changes call. `lost`: the host never stores the response (its cursor stays). Returns the page and the call's duration. */
  const call = (o: { lost?: boolean } = {}) => {
    const t0 = now;
    callStart = now;
    readStarts.length = 0;
    const res = make().changes(opts.hostCursor ? stored : `${bucket()}${seq}`);
    const ms = now - t0;
    responses.push(res);
    if (!o.lost) {
      store.apply(res);
      seq = res.nextCursor.slice(res.nextCursor.indexOf("."));
      stored = res.nextCursor;
    }
    return { res, ms, lastReadStart: readStarts.length ? Math.max(...readStarts) : 0 };
  };
  /** n calls, 15 minutes apart. */
  const run = (n: number, o: { lost?: (i: number) => boolean; spacingMs?: number } = {}) => {
    const out: Array<{ res: KindChangePage; ms: number; lastReadStart: number }> = [];
    for (let i = 0; i < n; i++) {
      out.push(call({ lost: o.lost?.(i) }));
      now += o.spacingMs ?? 15 * 60_000;
    }
    return out;
  };
  return { env, kvMap, store, logs, reads, make, call, run, responses, advance, now: () => now };
}

/** Upserts of an artist or album id the store already held (from FakeHostStore), minus the allowed exceptions. */
export function forbiddenOverwrites(store: FakeHostStore, preExisting: Set<string> = new Set()): Array<{ id: string; why: string }> {
  const out: Array<{ id: string; why: string }> = [];
  for (const o of store.overwrites) {
    // Rows the pre-existing senders own (the curated seed refresh re-sends its artists and albums every bucket, as .32 does).
    if (preExisting.has(o.id)) continue;
    if (o.level === "artist") {
      out.push({ id: o.id, why: "artist overwritten" });
      continue;
    }
    const wasTrackless = o.before.hints?.hydrated === false || !(Number(o.before.leafCount) > 0);
    const curBefore = JSON.stringify(((o.before.fields || {}) as any).curation || []);
    const curAfter = JSON.stringify(((o.after.fields || {}) as any).curation || []);
    // I1(b): a "Charting" add or remove on the album, or the album carrying such a change of one of its tracks.
    const tagOnly = (curBefore !== curAfter && (curBefore.includes("Charting") || curAfter.includes("Charting"))) || Boolean(o.carrier);
    if (wasTrackless) {
      if (!(Number(o.after.leafCount) > 0)) out.push({ id: o.id, why: "summary replaced by a summary" });
      else if (o.tracksInPage !== Number(o.after.leafCount)) out.push({ id: o.id, why: `summary replaced by a full-looking row with ${o.tracksInPage}/${o.after.leafCount} tracks` });
      if (o.after.parentId !== o.before.parentId) out.push({ id: o.id, why: `summary moved ${o.before.parentId} -> ${o.after.parentId}` });
      continue;
    }
    if (!tagOnly) out.push({ id: o.id, why: "full album overwritten" });
    else if (o.after.parentId !== o.before.parentId) out.push({ id: o.id, why: "chart tag moved the album" });
  }
  return out;
}

export const upsertsOf = (pages: Array<{ res: KindChangePage }>) => pages.flatMap((p) => p.res.upserts || []);
export const byLevel = (items: KindItem[], level: string) => items.filter((i) => i.level === level);
