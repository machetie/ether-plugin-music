import test from "node:test";
import assert from "node:assert/strict";
import type { HostEnv, HttpFetchRequest, HttpFetchResponse, KindItem } from "./types.ts";
import { createHandler } from "./index.ts";
import { KVCache } from "./kv.ts";
import { DeezerClient, PREFETCH_MAX_BATCH } from "./deezer.ts";
import { defaultHostEnv } from "./kv.ts";

type Answer = HttpFetchResponse | { error: { code: string; message: string } };
type Route = (url: string) => unknown | null;

// A host with a Map-backed KV, an injected clock and a Deezer fake. Each request takes 450 ms, as
// live Deezer does (`latency` overrides per URL; Infinity never answers). fetchMany behaves like
// the host: the origin allows 6 concurrent fetches (waves), every request's timeout counts from
// the start of the batch (queue wait included), and the batch costs the time of its last request.
// `withMany` switches the concurrent fetch on or off.
function makeHost(route: Route, opts: { withMany?: boolean; fail?: (url: string) => boolean; latency?: (url: string) => number } = {}) {
  const kv = new Map<string, string>();
  let now = 1_760_000_000_000;
  const singles: string[] = [];
  const batches: string[][] = [];
  const batchInfo: Array<{ concurrency: number | undefined; timeouts: number[]; startMs: number; costMs: number }> = [];
  const answer = (req: HttpFetchRequest): Answer => {
    if (opts.fail && opts.fail(req.url)) return { error: { code: "timeout", message: "timed out" } };
    const body = route(req.url);
    if (body === null) return { status: 404, body: "" };
    return { status: 200, body: JSON.stringify(body) };
  };
  const env: HostEnv = {
    now: () => now,
    log: () => {},
    kv: {
      get: (k) => kv.get(k) ?? null,
      put: (k, v) => { kv.set(k, v); },
      delete: (k) => { kv.delete(k); },
      list: (p = "") => Array.from(kv.keys()).filter((k) => k.startsWith(p)),
    },
    http: {
      fetch: (req) => {
        singles.push(req.url);
        now += 450;
        const a = answer(req);
        if ("error" in a) throw Object.assign(new Error(a.error.message), { code: a.error.code });
        return a;
      },
      ...(opts.withMany === false
        ? {}
        : {
            fetchMany: (reqs: HttpFetchRequest[], o?: { concurrency?: number }) => {
              batches.push(reqs.map((r) => r.url));
              const cap = Math.max(1, Math.min(6, o?.concurrency ?? 6));
              const free: number[] = Array(cap).fill(0);
              let end = 0;
              const out = reqs.map((r): Answer => {
                free.sort((a, b) => a - b);
                const start = free[0];
                const lat = opts.latency ? opts.latency(r.url) : 450;
                const to = r.timeoutMs ?? 30_000;
                if (start + lat > to) {
                  free[0] = start < to ? to : start;
                  end = Math.max(end, to);
                  return { error: { code: "timeout", message: "timed out" } };
                }
                free[0] = start + lat;
                end = Math.max(end, start + lat);
                return answer(r);
              });
              batchInfo.push({ concurrency: o?.concurrency, timeouts: reqs.map((r) => r.timeoutMs ?? 0), startMs: now, costMs: end });
              now += end;
              return out;
            },
          }),
    },
    settings: { get: () => ({ curatedSize: "compact", enrichMusicBrainz: true }) },
    sources: { resolve: () => ({ candidates: [] }) },
  };
  return { env, singles, batches, batchInfo, kv, advance: (ms: number) => { now += ms; } };
}

const WEEKND = { id: 1, name: "The Weeknd" };
const WAVE = { id: 900, name: "Wave Runner" };

function albumDetail(id: number, title: string, artist: { id: number; name: string }, tracks: Array<{ id: number; title: string; rank?: number }>, extra: Record<string, unknown> = {}) {
  return {
    id, title, release_date: "2020-03-20", record_type: "album", nb_tracks: tracks.length, fans: 500_000,
    cover_xl: `https://cdn.test/${id}.jpg`, genres: { data: [{ id: 132, name: "Pop" }] }, artist,
    tracks: { data: tracks.map((t, i) => ({ id: t.id, title: t.title, duration: 200, rank: t.rank, track_position: i + 1, artist })) },
    ...extra,
  };
}

const SONG_ROUTES: Route = (url) => {
  if (url.includes("/search/artist")) return { data: [{ ...WAVE, nb_fan: 40, nb_album: 1 }] };
  if (url.includes("/search/album")) {
    return { data: [{ id: 5001, title: "Blinding Lights", record_type: "single", artist: WAVE, cover_xl: "https://cdn.test/5001.jpg" }] };
  }
  if (url.includes("/search/track")) {
    return { data: [
      { id: 12, title: "Blinding Lights", duration: 200, rank: 100, artist: WAVE, album: { id: 5001, title: "Blinding Lights", record_type: "single" } },
      { id: 11, title: "Blinding Lights", duration: 200, rank: 990_000, artist: WEEKND, album: { id: 2001, title: "After Hours", record_type: "album" } },
    ] };
  }
  if (url.endsWith("/album/2001")) return albumDetail(2001, "After Hours", WEEKND, [{ id: 21, title: "Alone Again", rank: 500_000 }, { id: 11, title: "Blinding Lights", rank: 990_000 }], { fans: 2_000_000 });
  if (url.endsWith("/album/5001")) return albumDetail(5001, "Blinding Lights", WAVE, [{ id: 12, title: "Blinding Lights", rank: 100 }], { record_type: "single", fans: 10 });
  if (url.endsWith("/artist/1")) return { id: 1, name: "The Weeknd", nb_fan: 9_000_000, nb_album: 30, picture_xl: "https://cdn.test/w.jpg" };
  return null;
};

function search(env: HostEnv, query: string, limit = 500): KindItem[] {
  const handle = createHandler(env);
  const res = handle({ method: "POST", path: "/ether/v1/kinds/music/search", body: { query, limit } });
  assert.equal(res.status, 200);
  return (res.body as { items: KindItem[] }).items;
}

test("search: round 1 is one batch of three searches, round 2 one batch of album details, no sequential fetch", () => {
  const h = makeHost(SONG_ROUTES);
  search(h.env, "blinding lights");
  assert.equal(h.singles.length, 0);
  assert.equal(h.batches[0].length, 3);
  assert.ok(h.batches[0].some((u) => u.includes("/search/artist")));
  assert.ok(h.batches[0].some((u) => u.includes("/search/album")));
  assert.ok(h.batches[0].some((u) => u.includes("/search/track") && u.includes("limit=15")));
  assert.ok(h.batches[1].some((u) => u.endsWith("/album/2001")));
  assert.ok(h.batches[1].some((u) => u.endsWith("/album/5001")));
  assert.ok(h.batches[1].every((u) => /\/album\/\d+$|\/artist\/\d+$/.test(u)));
});

test("search: a song title finds the track with its album and artist, direct hits before album filler, popular artist first", () => {
  const h = makeHost(SONG_ROUTES);
  const items = search(h.env, "blinding lights");
  const artists = items.filter((i) => i.level === "artist").map((i) => i.id);
  assert.equal(artists[0], "ar-1");
  assert.ok(artists.includes("ar-900"));
  const tracks = items.filter((i) => i.level === "track").map((i) => i.id);
  // Equal titles: the more popular recording first; filler "Alone Again" after both hits.
  assert.deepEqual(tracks, ["tr-11", "tr-12", "tr-21"]);
  const hit = items.find((i) => i.id === "tr-11")!;
  assert.equal(hit.parentId, "al-2001");
  assert.equal(hit.hints?.trackArtistName, "The Weeknd");
  const filler = items.find((i) => i.id === "tr-21")!;
  assert.equal(filler.index, 1);
  assert.equal(items.find((i) => i.id === "tr-11")!.index, 2);
  assert.ok(items.some((i) => i.id === "al-2001" && i.level === "album"));
});

test("search: an artist query returns up to four albums, and never calls MusicBrainz", () => {
  const ids = [11, 12, 13, 14, 15, 16];
  const route: Route = (url) => {
    if (url.includes("/search/artist")) return { data: [{ id: 27, name: "Daft Punk", nb_fan: 5_000_000, nb_album: 12 }] };
    if (url.includes("/search/album")) {
      return { data: ids.map((id) => ({ id, title: `Album ${id}`, record_type: "album", artist: { id: 27, name: "Daft Punk" } })) };
    }
    if (url.includes("/search/track")) return { data: [] };
    const m = url.match(/\/album\/(\d+)$/);
    if (m) return albumDetail(Number(m[1]), `Album ${m[1]}`, { id: 27, name: "Daft Punk" }, [{ id: Number(m[1]) * 10, title: `Song ${m[1]}` }]);
    return null;
  };
  const h = makeHost(route);
  const items = search(h.env, "daft punk");
  assert.equal(items.filter((i) => i.level === "album").length, 4);
  assert.equal(items.filter((i) => i.level === "track").length, 4);
  const urls = [...h.singles, ...h.batches.flat()];
  assert.ok(urls.length > 0);
  assert.ok(urls.every((u) => u.startsWith("https://api.deezer.com/")), "only Deezer is called");
  assert.ok(!urls.some((u) => u.includes("musicbrainz.org")));
});

test("search: a failed item in a batch degrades gracefully", () => {
  // The track search and one album detail time out: the rest of the answer still comes back.
  const h = makeHost(SONG_ROUTES, { fail: (u) => u.includes("/search/track") || u.endsWith("/album/5001") });
  const items = search(h.env, "blinding lights");
  assert.deepEqual(h.singles, [], "nothing waited on again sequentially");
  assert.ok(items.some((i) => i.id === "ar-900"));
  assert.ok(items.every((i) => i.id !== "tr-12"));

  // Everything failing yields an empty page, not an error.
  const dead = makeHost(SONG_ROUTES, { fail: () => true });
  assert.deepEqual(search(dead.env, "blinding lights"), []);
  assert.equal(dead.singles.length, 0);
});

test("search: stays inside the time budget when Deezer is slow", () => {
  const h = makeHost(SONG_ROUTES);
  const t0 = h.env.now();
  search(h.env, "blinding lights");
  assert.ok(h.env.now() - t0 <= 1800, `took ${h.env.now() - t0} ms of host time`);
});

test("search: without fetchMany the sequential path still works", () => {
  const h = makeHost(SONG_ROUTES, { withMany: false });
  const items = search(h.env, "blinding lights");
  assert.equal(h.batches.length, 0);
  assert.ok(h.singles.length >= 3);
  assert.ok(items.some((i) => i.level === "album"));
  assert.ok(!h.singles.some((u) => u.includes("musicbrainz.org")));
});

test("prefetch: skips cached entries, stores answers like getJson, and never exceeds the rate gate", () => {
  const h = makeHost((url) => (url.includes("/search/artist") ? { data: [{ id: 1, name: "X" }] } : { id: 1 }));
  const cache = new KVCache(h.env);
  const dz = new DeezerClient(h.env, cache);
  const sp = dz.searchArtistsSpec("x", 6)!;
  assert.equal(dz.prefetch([{ ...sp, timeoutMs: 500 }]), 1);
  assert.equal(h.batches.length, 1);
  // Served from the cache now, without another request.
  assert.equal(dz.searchArtists("x", 6).length, 1);
  assert.equal(h.singles.length, 0);
  assert.equal(dz.prefetch([{ ...sp, timeoutMs: 500 }]), 0);
  assert.equal(h.batches.length, 1);

  // 50 uncached entries, in batches (one batch never holds more than 6, see the cap test): only as
  // many as the gate has slots left (38 per 5 s, one used above).
  const many = Array.from({ length: 50 }, (_, i) => ({ ...dz.albumSpec(1000 + i), timeoutMs: 500 }));
  for (let i = 0; i < many.length; i += 6) dz.prefetch(many.slice(i, i + 6));
  const sent = h.batches.slice(1).reduce((n, b) => n + b.length, 0);
  assert.equal(sent, 37);
  // The gate is spent: a getter now gets no slot either.
  assert.equal(dz.getAlbum(5000), null);
  assert.equal(h.singles.length, 0);
});

test("prefetch: answers are handled like getJsonEx (404, Deezer error body, quota cooldown, failed item)", () => {
  const route: Route = (url) => {
    if (url.endsWith("/album/2")) return { error: { type: "DataException", code: 800, message: "no data" } };
    if (url.endsWith("/album/3")) return { error: { type: "Exception", code: 4, message: "Quota limit exceeded" } };
    if (url.endsWith("/album/1")) return { id: 1, title: "One" };
    return null;
  };
  const h = makeHost(route, { fail: (u) => u.endsWith("/album/4") });
  const cache = new KVCache(h.env);
  const dz = new DeezerClient(h.env, cache);
  const specs = [1, 2, 3, 4, 5].map((id) => ({ ...dz.albumSpec(id), timeoutMs: 500 }));
  assert.equal(dz.prefetch(specs), 1);
  assert.notEqual(dz.peek(dz.albumSpec(1)), null);
  for (const id of [2, 3, 4, 5]) assert.equal(dz.peek(dz.albumSpec(id)), null);
  // The quota answer put the bucket in cooldown, as getJsonEx does.
  assert.equal(dz.prefetch([{ ...dz.albumSpec(9), timeoutMs: 500 }]), 0);
  assert.equal(h.batches.length, 1);
});

test("prefetch: reports -1 and does nothing when the host has no fetchMany", () => {
  const h = makeHost(SONG_ROUTES, { withMany: false });
  const dz = new DeezerClient(h.env, new KVCache(h.env));
  assert.equal(dz.prefetch([{ ...dz.albumSpec(1), timeoutMs: 500 }]), -1);
  assert.equal(h.singles.length, 0);
});

// ---- review fixes -------------------------------------------------------------------------------

const ARTIST_FANS: Record<number, number> = { 1: 9_000_000, 5: 4_000_000, 7: 8_000_000, 9: 3_000_000 };

function artistsOf(items: KindItem[]): string[] {
  return items.filter((i) => i.level === "artist").map((i) => i.id);
}

test("cap: one prefetch batch never holds more than 6 requests, concurrency matches, lowest priority dropped", () => {
  assert.equal(PREFETCH_MAX_BATCH, 6);
  const h = makeHost((url) => ({ id: Number(url.split("/").pop()), title: "x" }));
  const dz = new DeezerClient(h.env, new KVCache(h.env));
  const specs = Array.from({ length: 10 }, (_, i) => ({ ...dz.albumSpec(100 + i), timeoutMs: 700 }));
  assert.equal(dz.prefetch(specs), 6);
  assert.equal(h.batches[0].length, 6);
  assert.equal(h.batchInfo[0].concurrency, 6);
  assert.ok(h.batches[0].every((u, i) => u.endsWith(`/album/${100 + i}`)), "the first six in priority order");
  assert.equal(h.batchInfo[0].costMs, 450, "one wave");
});

function manyAlbumsRoute(): Route {
  return (url) => {
    if (url.includes("/search/artist")) return { data: [] };
    if (url.includes("/search/album")) {
      return { data: [101, 102, 103, 104, 105, 106, 107, 108].map((id) => ({ id, title: `Night Songs ${id}`, record_type: "album", artist: { id: 300 + id, name: `Band ${id}` } })) };
    }
    if (url.includes("/search/track")) {
      return { data: [201, 202, 203, 204].map((id, i) => ({ id: id * 10, title: "Night Songs", duration: 200, rank: 900_000 - i, artist: id === 204 ? { id: 5, name: "Other" } : WEEKND, album: { id, title: `Night Songs ${id}`, record_type: "album" } })) };
    }
    const m = url.match(/\/album\/(\d+)$/);
    if (m) {
      const id = Number(m[1]);
      const artist = id >= 201 ? (id === 204 ? { id: 5, name: "Other" } : WEEKND) : { id: 300 + id, name: `Band ${id}` };
      return albumDetail(id, `Night Songs ${id}`, artist, [{ id: id * 10, title: "Night Songs" }, { id: id * 10 + 1, title: `Other ${id}` }]);
    }
    const a = url.match(/\/artist\/(\d+)$/);
    if (a) return { id: Number(a[1]), name: Number(a[1]) === 1 ? "The Weeknd" : "Other", nb_fan: ARTIST_FANS[Number(a[1])] || 10, nb_album: 5 };
    return null;
  };
}

test("round 2 with 8 albums plus artists: at most 6 per batch, the top track hit's artist record is in it and shows its fans", () => {
  const h = makeHost(manyAlbumsRoute());
  const items = search(h.env, "night songs");
  assert.ok(h.batches.length >= 2);
  for (const b of h.batches) assert.ok(b.length <= 6, `batch of ${b.length}`);
  for (const info of h.batchInfo) assert.ok((info.concurrency ?? 0) <= 6);
  assert.ok(h.batches[1].some((u) => u.endsWith("/artist/1")), "artist record of the top track hit");
  assert.equal(h.singles.length, 0);
  // Nothing was lost to a late start: the wave model costs one wave for six requests.
  assert.ok(h.batchInfo.every((i) => i.costMs <= 450));
  const weeknd = items.find((i) => i.id === "ar-1")!;
  assert.equal(weeknd.fields?.popularity, 9_000_000, "the artist item carries the fan count (the host's Popularity)");
  assert.ok((weeknd.rating || 0) > 8);
  assert.equal(artistsOf(items)[0], "ar-1");
});

test("a namesake artist with 40 fans and an empty album search does not outrank The Weeknd", () => {
  const route: Route = (url) => {
    if (url.includes("/search/artist")) return { data: [{ id: 900, name: "Blinding Lights", nb_fan: 40, nb_album: 1 }] };
    if (url.includes("/search/album")) return { data: [] };
    return SONG_ROUTES(url);
  };
  const route2: Route = (url) => (url.includes("/search/track")
    ? { data: [{ id: 11, title: "Blinding Lights", duration: 200, rank: 990_000, artist: WEEKND, album: { id: 2001, title: "After Hours", record_type: "album" } }] }
    : route(url));
  const h = makeHost(route2);
  const artists = artistsOf(search(h.env, "blinding lights"));
  assert.equal(artists[0], "ar-1");
  assert.ok(artists.includes("ar-900"));
});

test("a namesake with the famous artist's record missing (hello / Adele) does not outrank the track hit's artist", () => {
  const route: Route = (url) => {
    if (url.includes("/search/artist")) return { data: [{ id: 901, name: "Hello", nb_fan: 40, nb_album: 1 }] };
    if (url.includes("/search/album")) return { data: [] };
    if (url.includes("/search/track")) {
      return { data: [{ id: 31, title: "Hello", duration: 295, rank: 900_000, artist: { id: 6, name: "Adele" }, album: { id: 3001, title: "25", record_type: "album" } }] };
    }
    if (url.endsWith("/album/3001")) return albumDetail(3001, "25", { id: 6, name: "Adele" }, [{ id: 31, title: "Hello", rank: 900_000 }]);
    return null; // /artist/6 and the namesake's albums: no answer
  };
  const h = makeHost(route);
  const items = search(h.env, "hello");
  assert.deepEqual(artistsOf(items).slice(0, 2), ["ar-6", "ar-901"]);
  // Fan count unknown: the item carries no made-up popularity.
  assert.equal(items.find((i) => i.id === "ar-6")!.fields?.popularity, undefined);
});

test("a genuinely famous exact-name artist stays first (query equals its name)", () => {
  const route: Route = (url) => {
    if (url.includes("/search/artist")) return { data: [{ id: 8, name: "Xylos Kwong", nb_fan: 300, nb_album: 2 }, { id: 7, name: "Xylos", nb_fan: 8_000_000, nb_album: 40 }] };
    if (url.includes("/search/album")) return { data: [] };
    if (url.includes("/search/track")) {
      return { data: [{ id: 41, title: "Xylos of the Night", duration: 200, rank: 800_000, artist: { id: 9, name: "Xylos Of The Stone Age" }, album: { id: 4001, title: "Songs", record_type: "album" } }] };
    }
    if (url.endsWith("/album/4001")) return albumDetail(4001, "Songs", { id: 9, name: "Xylos Of The Stone Age" }, [{ id: 41, title: "Xylos of the Night" }]);
    if (url.endsWith("/artist/9")) return { id: 9, name: "Xylos Of The Stone Age", nb_fan: 3_000_000, nb_album: 8 };
    return null;
  };
  const h = makeHost(route);
  assert.equal(artistsOf(search(h.env, "xylos"))[0], "ar-7");
});

function storedThenBroken(mode: "errors" | "gate") {
  let failing = false;
  const h = makeHost(SONG_ROUTES, { fail: (u) => failing && /\/(album|artist)\/\d+/.test(u) });
  const first = search(h.env, "blinding lights");
  assert.ok(first.some((i) => i.id === "tr-21"), "the album was stored by a healthy search");
  h.advance(365 * 24 * 3600 * 1000); // every cache entry is expired now
  h.batches.length = 0;
  if (mode === "errors") failing = true;
  else h.kv.set("rl:deezer:win", JSON.stringify(Array(35).fill(h.env.now())));
  const items = search(h.env, "blinding lights");
  return { h, items };
}

test("stale album copies are served when the album batch returns errors", () => {
  const { h, items } = storedThenBroken("errors");
  assert.equal(h.singles.length, 0, "no sequential fetch");
  assert.ok(items.some((i) => i.id === "al-2001" && i.level === "album"));
  assert.ok(items.some((i) => i.id === "tr-21"));
  assert.ok(items.some((i) => i.id === "tr-11"));
});

test("stale album copies are served when the rate gate has no slot left", () => {
  const { h, items } = storedThenBroken("gate");
  assert.equal(h.singles.length, 0);
  assert.ok(!h.batches.flat().some((u) => /\/album\//.test(u)), "the gate let no album request out");
  assert.ok(items.some((i) => i.id === "al-2001" && i.level === "album"));
  assert.ok(items.some((i) => i.id === "tr-21"));
});

test("time guard: with every batch running into its timeout the search ends by 1800 ms", () => {
  // Searches answer just inside their timeout; everything after hangs. One track hit and no
  // album hit: the artist-albums fallback runs, then round 2 (album + artist records), hanging.
  const route: Route = (url) => {
    if (url.includes("/search/artist")) return { data: [{ id: 900, name: "Wave Runner", nb_fan: 40, nb_album: 1 }] };
    if (url.includes("/search/album")) return { data: [] };
    if (url.includes("/search/track")) return { data: [{ id: 11, title: "Blinding Lights", duration: 200, rank: 990_000, artist: WEEKND, album: { id: 2001, title: "After Hours", record_type: "album" } }] };
    return null;
  };
  const h = makeHost(route, { latency: (u) => (u.includes("/search/") ? 790 : Infinity) });
  const t0 = h.env.now();
  search(h.env, "blinding lights");
  const took = h.env.now() - t0;
  assert.ok(took <= 1800, `took ${took} ms`);
  assert.equal(h.batchInfo[0].costMs, 790);
  assert.equal(h.batches.length, 3, "round 1, fallback, round 2; the track-page batch is skipped for lack of time");
  for (const info of h.batchInfo) {
    for (const t of info.timeouts) assert.ok(info.startMs - t0 + t <= 1800 - 50, `a request may end at ${info.startMs - t0 + t} ms`);
  }
  assert.equal(h.singles.length, 0);

  // A batch with less than 250 ms left is skipped: round 1 eats the time.
  const slow = makeHost(SONG_ROUTES, { latency: () => 790 });
  slow.advance(0);
  search(slow.env, "blinding lights");
  assert.ok(slow.batchInfo.every((i) => i.timeouts.every((t) => t >= 200)));
});

test("an album with more than 100 tracks causes no sequential fetch and is left out of the batch", () => {
  const big = Array.from({ length: 100 }, (_, i) => ({ id: 7000 + i, title: `T${i}`, duration: 100, track_position: i + 1, artist: WEEKND }));
  const route: Route = (url) => {
    if (url.includes("/search/artist")) return { data: [{ ...WEEKND, nb_fan: 9_000_000, nb_album: 30 }] };
    if (url.includes("/search/album")) return { data: [{ id: 6001, title: "Huge Box", record_type: "album", artist: WEEKND }] };
    if (url.includes("/search/track")) return { data: [] };
    if (url.endsWith("/album/6001")) return albumDetail(6001, "Huge Box", WEEKND, big.slice(0, 25), { nb_tracks: 150 });
    if (url.includes("/album/6001/tracks")) return { data: big, total: 150, next: "https://api.deezer.com/album/6001/tracks?index=100" };
    return null;
  };
  const h = makeHost(route);
  const items = search(h.env, "huge box");
  assert.equal(h.singles.length, 0);
  assert.ok(!h.batches.flat().some((u) => u.includes("/tracks")), "no track page requested for it");
  assert.ok(!items.some((i) => i.id === "al-6001"), "skipped for this search");
});

test("defaultHostEnv wires fetchMany only when the host global has it", () => {
  const g = globalThis as any;
  const saved = g.ether;
  const base = {
    log: () => {},
    kv: { get: () => null, put: () => {}, delete: () => {}, list: () => [] },
    settings: { get: () => ({}) },
    sources: { resolve: () => ({ candidates: [] }) },
  };
  try {
    let seen: unknown[] = [];
    g.ether = { ...base, http: { fetch: () => ({ status: 200, body: "" }), fetchMany: (...a: unknown[]) => { seen = a; return []; } } };
    const withMany = defaultHostEnv();
    assert.equal(typeof withMany.http.fetchMany, "function");
    withMany.http.fetchMany!([], { concurrency: 3 });
    assert.deepEqual(seen, [[], { concurrency: 3 }]);
    g.ether = { ...base, http: { fetch: () => ({ status: 200, body: "" }) } };
    assert.equal(defaultHostEnv().http.fetchMany, undefined);
  } finally {
    if (saved === undefined) delete g.ether; else g.ether = saved;
  }
});

// ---- round-2 priority: the #1 track hit's album first (famous song with cover singles) -----------

const NIRVANA = { id: 50, name: "Nirvana" };
const COVER_IDS = [8001, 8002, 8003, 8004, 8005];

function teenSpiritRoute(opts: { bigAlbum?: boolean; genre?: string } = {}): Route {
  const nev = Array.from({ length: opts.bigAlbum ? 30 : 12 }, (_, i) => ({ id: 6100 + i, title: i === 2 ? "Smells Like Teen Spirit" : `Nevermind Song ${i}`, rank: 800_000 - i }));
  return (url) => {
    if (url.includes("/search/artist")) return { data: [{ id: 77, name: "Smells Like Teen Spirit Tribute", nb_fan: 12, nb_album: 2 }] };
    if (url.includes("/search/album")) {
      return { data: COVER_IDS.map((id, i) => ({ id, title: "Smells Like Teen Spirit", record_type: "single", artist: { id: 9000 + i, name: `Cover Act ${i}` } })) };
    }
    if (url.includes("/search/track")) {
      return { data: [
        { id: 6102, title: "Smells Like Teen Spirit", duration: 301, rank: 900_000, track_position: 2, isrc: "USGF19942501", artist: NIRVANA, album: { id: 7001, title: "Nevermind (Remastered)", record_type: "album" } },
        ...COVER_IDS.map((id, i) => ({ id: id * 10, title: "Smells Like Teen Spirit", duration: 200, rank: 1000 - i, artist: { id: 9000 + i, name: `Cover Act ${i}` }, album: { id, title: "Smells Like Teen Spirit", record_type: "single" } })),
      ] };
    }
    if (url.includes("/album/7001/tracks")) return { data: nev.map((t, i) => ({ id: t.id, title: t.title, duration: 200, rank: t.rank, track_position: i + 1, artist: NIRVANA })), total: nev.length };
    if (url.endsWith("/album/7001")) {
      return albumDetail(7001, "Nevermind (Remastered)", NIRVANA, nev.slice(0, 25), { fans: 3_000_000, nb_tracks: nev.length, genres: { data: [{ id: 152, name: opts.genre || "Rock" }] } });
    }
    const m = url.match(/\/album\/(\d+)$/);
    if (m && COVER_IDS.includes(Number(m[1]))) {
      const i = COVER_IDS.indexOf(Number(m[1]));
      return albumDetail(Number(m[1]), "Smells Like Teen Spirit", { id: 9000 + i, name: `Cover Act ${i}` }, [{ id: Number(m[1]) * 10, title: "Smells Like Teen Spirit" }], { record_type: "single", fans: 20 });
    }
    if (url.endsWith("/artist/50")) return { id: 50, name: "Nirvana", nb_fan: 12_000_000, nb_album: 40, picture_xl: "https://cdn.test/n.jpg" };
    return null;
  };
}

function checkCaps(h: ReturnType<typeof makeHost>) {
  assert.equal(h.singles.length, 0);
  for (const b of h.batches) assert.ok(b.length <= 6, `batch of ${b.length}`);
  for (const info of h.batchInfo) assert.ok((info.concurrency ?? 0) <= 6);
}

test("round 2: the famous song's own album beats cover singles titled like the query", () => {
  const h = makeHost(teenSpiritRoute());
  const items = search(h.env, "smells like teen spirit");
  checkCaps(h);
  assert.ok(h.batches[1].length <= 6);
  assert.ok(h.batches[1][0].endsWith("/album/7001"), "the #1 hit's album is first");
  assert.ok(h.batches[1].some((u) => u.endsWith("/artist/50")), "its artist record is in the batch");
  assert.equal(h.batches[1].filter((u) => /\/artist\//.test(u)).length, 1, "at most one artist record");
  assert.ok(h.batches[1].slice(0, 2).every((u) => /\/album\//.test(u)), "the artist record is after the first two albums");
  const tracks = items.filter((i) => i.level === "track");
  assert.equal(tracks[0].id, "tr-6102");
  assert.equal(tracks[0].parentId, "al-7001");
  assert.ok(items.some((i) => i.id === "al-7001" && i.level === "album"));
  assert.ok(items.some((i) => i.id === "ar-50" && i.level === "artist"));
  assert.equal(items.find((i) => i.id === "ar-50")!.fields?.popularity, 12_000_000);
});

test("round 2: the album that needs a tracks page gets it, first in its batch", () => {
  const h = makeHost(teenSpiritRoute({ bigAlbum: true }));
  const items = search(h.env, "smells like teen spirit");
  checkCaps(h);
  const pageBatch = h.batches.findIndex((b) => b.some((u) => u.includes("/tracks")));
  assert.ok(pageBatch >= 2, "a tracks-page batch ran after round 2");
  assert.ok(h.batches[pageBatch][0].includes("/album/7001/tracks"));
  const tracks = items.filter((i) => i.level === "track");
  assert.equal(tracks[0].id, "tr-6102");
  assert.ok(items.some((i) => i.id === "tr-6129"), "the track page's last song is listed");
  for (const info of h.batchInfo) assert.ok(info.timeouts.every((t) => t >= 200));
});

test("a slow tracks page leaves room: the time guard reserves a batch for the #1 album's page", () => {
  const h = makeHost(teenSpiritRoute({ bigAlbum: true }), { latency: (u) => (u.includes("/search/") ? 790 : 450) });
  const t0 = h.env.now();
  const items = search(h.env, "smells like teen spirit");
  assert.ok(h.env.now() - t0 <= 1800, `took ${h.env.now() - t0} ms`);
  checkCaps(h);
  assert.ok(h.batches.some((b) => b[0].includes("/album/7001/tracks")), "the page batch was not skipped");
  assert.equal(items.filter((i) => i.level === "track")[0].id, "tr-6102");
});

test("when the #1 hit's album detail times out the track is a stub with album and artist; a stored copy wins", () => {
  const h = makeHost(teenSpiritRoute(), { fail: (u) => u.endsWith("/album/7001") });
  const items = search(h.env, "smells like teen spirit");
  checkCaps(h);
  const tracks = items.filter((i) => i.level === "track");
  assert.equal(tracks[0].id, "tr-6102", "Deezer's best hit is kept, first");
  assert.equal(tracks[0].playable, true);
  assert.equal(tracks[0].parentId, "al-7001");
  assert.equal(tracks[0].hints?.deezerTrackId, 6102);
  assert.equal(tracks[0].hints?.trackArtistName, "Nirvana");
  assert.equal(tracks[0].hints?.deezerAlbumId, 7001);
  const alb = items.find((i) => i.id === "al-7001")!;
  assert.equal(alb.level, "album");
  assert.equal(alb.title, "Nevermind (Remastered)");
  assert.equal(alb.parentId, "ar-50");
  assert.ok(items.some((i) => i.id === "ar-50" && i.level === "artist"));

  // A stored copy exists: it is used (genre Rock, not the stub's Pop) and no stub is built.
  let failing = false;
  const h2 = makeHost(teenSpiritRoute(), { fail: (u) => failing && /\/(album|artist)\/\d+/.test(u) });
  search(h2.env, "smells like teen spirit");
  h2.advance(365 * 24 * 3600 * 1000);
  failing = true;
  const items2 = search(h2.env, "smells like teen spirit");
  const alb2 = items2.filter((i) => i.id === "al-7001");
  assert.equal(alb2.length, 1);
  assert.deepEqual(alb2[0].fields?.genres, ["Rock"], "the stored album, not a stub");
  assert.equal(items2.find((i) => i.id === "tr-6102")!.index, 3);
  assert.ok(items2.some((i) => i.id === "tr-6100"), "the stored album's other tracks are there");
});

test("an album-title query still returns the album-search top pick", () => {
  const route: Route = (url) => {
    if (url.includes("/search/artist")) return { data: [] };
    if (url.includes("/search/album")) {
      return { data: [{ id: 7001, title: "Nevermind", record_type: "album", artist: NIRVANA }, ...COVER_IDS.map((id, i) => ({ id, title: "Nevermind", record_type: "single", artist: { id: 9000 + i, name: `Cover Act ${i}` } }))] };
    }
    if (url.includes("/search/track")) {
      return { data: COVER_IDS.map((id, i) => ({ id: id * 10, title: "Nevermind", duration: 200, rank: 5000 - i, artist: { id: 9000 + i, name: `Cover Act ${i}` }, album: { id, title: "Nevermind", record_type: "single" } })) };
    }
    const m = url.match(/\/album\/(\d+)$/);
    if (m && Number(m[1]) === 7001) return albumDetail(7001, "Nevermind", NIRVANA, [{ id: 6102, title: "Smells Like Teen Spirit" }], { fans: 3_000_000 });
    if (m) { const i = COVER_IDS.indexOf(Number(m[1])); return albumDetail(Number(m[1]), "Nevermind", { id: 9000 + i, name: `Cover Act ${i}` }, [{ id: Number(m[1]) * 10, title: "Nevermind" }], { record_type: "single", fans: 10 }); }
    if (url.endsWith("/artist/50")) return { id: 50, name: "Nirvana", nb_fan: 12_000_000, nb_album: 40 };
    return null;
  };
  const h = makeHost(route);
  const items = search(h.env, "nevermind");
  checkCaps(h);
  assert.ok(items.some((i) => i.id === "al-7001" && i.level === "album"));
  assert.ok(items.some((i) => i.id === "tr-6102"));
  assert.ok(h.batches[1].slice(0, 2).some((u) => u.endsWith("/album/7001")));
});

test("an artist query with track hits still returns at least four albums, never over 6 requests per batch", () => {
  const KH = { id: 60, name: "Khruangbin" };
  const ids = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map((n) => 7100 + n);
  const route: Route = (url) => {
    if (url.includes("/search/artist")) return { data: [{ ...KH, nb_fan: 900_000, nb_album: 12 }] };
    if (url.includes("/search/album")) return { data: ids.map((id) => ({ id, title: `Khr Album ${id}`, record_type: "album", artist: KH })) };
    if (url.includes("/search/track")) {
      return { data: [...ids].reverse().map((id, i) => ({ id: id * 10, title: `Khr Song ${i}`, duration: 200, rank: 700_000 - i, artist: KH, album: { id, title: `Khr Album ${id}`, record_type: "album" } })) };
    }
    const m = url.match(/\/album\/(\d+)$/);
    if (m) return albumDetail(Number(m[1]), `Khr Album ${m[1]}`, KH, [{ id: Number(m[1]) * 10, title: `Khr Track ${m[1]}` }]);
    return null;
  };
  const h = makeHost(route);
  const items = search(h.env, "khruangbin");
  checkCaps(h);
  assert.equal(h.batches[1].length, 6);
  assert.ok(items.filter((i) => i.level === "album").length >= 4);
  assert.equal(artistsOf(items)[0], "ar-60");
});
