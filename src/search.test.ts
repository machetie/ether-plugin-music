import test from "node:test";
import assert from "node:assert/strict";
import type { HostEnv, HttpFetchRequest, HttpFetchResponse, KindItem } from "./types.ts";
import { createHandler } from "./index.ts";
import { KVCache } from "./kv.ts";
import { DeezerClient } from "./deezer.ts";

type Answer = HttpFetchResponse | { error: { code: string; message: string } };
type Route = (url: string) => unknown | null;

// A host with a Map-backed KV, an injected clock (each fetch or batch costs 450 ms of host time,
// as live Deezer does) and a Deezer fake. `withMany` switches the concurrent fetch on or off.
function makeHost(route: Route, opts: { withMany?: boolean; fail?: (url: string) => boolean } = {}) {
  const kv = new Map<string, string>();
  let now = 1_760_000_000_000;
  const singles: string[] = [];
  const batches: string[][] = [];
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
            fetchMany: (reqs: HttpFetchRequest[]) => {
              batches.push(reqs.map((r) => r.url));
              now += 450;
              return reqs.map(answer);
            },
          }),
    },
    settings: { get: () => ({ curatedSize: "compact", enrichMusicBrainz: true }) },
    sources: { resolve: () => ({ candidates: [] }) },
  };
  return { env, singles, batches, kv, advance: (ms: number) => { now += ms; } };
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

  // 50 uncached entries: only as many as the gate has slots left (38 per 5 s, one used above).
  const many = Array.from({ length: 50 }, (_, i) => ({ ...dz.albumSpec(1000 + i), timeoutMs: 500 }));
  dz.prefetch(many);
  const sent = h.batches[1].length;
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
