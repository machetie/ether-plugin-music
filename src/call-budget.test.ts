import test from "node:test";
import assert from "node:assert/strict";
import type { HostEnv, HttpFetchRequest, HttpFetchResponse } from "./types.ts";
import { MusicCatalog, testHooks } from "./catalog.ts";
import { KVCache, readSettings } from "./kv.ts";
import { DeezerClient } from "./deezer.ts";
import { MusicBrainzClient } from "./musicbrainz.ts";

// Worst case for one /changes call: every Deezer answer takes `slowMs` of the injected clock, the KV is cold
// (the curated seed, the chart and the playlists all have to be read), and a long queue of albums waits.
function slowCall(slowMs: number, seedStubbed = false) {
  testHooks.playlistStubs = false;
  const kv = new Map<string, string>();
  kv.set("kv:unreleased_seeded:v1", JSON.stringify({ v: 1, exp: Number.MAX_SAFE_INTEGER }));
  let now = Date.UTC(2026, 10, 30, 12, 0, 0);
  let fetches = 0;
  const env = {
    now: () => now,
    log: () => {},
    kv: {
      get: (k: string) => kv.get(k) ?? null,
      put: (k: string, v: string) => { kv.set(k, v); },
      delete: (k: string) => { kv.delete(k); },
      list: (p = "") => [...kv.keys()].filter((k) => k.startsWith(p)),
    },
    http: {
      fetch: (req: HttpFetchRequest): HttpFetchResponse => {
        fetches++;
        now += slowMs;
        const pl = /\/playlist\/(\d+)$/.exec(req.url);
        if (pl) {
          const id = Number(pl[1]);
          const data = Array.from({ length: 50 }, (_, i) => ({ id: id * 100 + i, title: `S${i}`, duration: 100, artist: { id: id + i, name: `A${i}` }, album: { id: id * 100 + i + 3, title: `Al${i}` } }));
          return { status: 200, body: JSON.stringify({ id, title: `L${id}`, nb_tracks: 50, fans: 5, tracks: { data } }) };
        }
        if (/\/chart\/0\/tracks/.test(req.url)) {
          return { status: 200, body: JSON.stringify({ data: Array.from({ length: 100 }, (_, i) => ({ id: 1000 + i, title: `T${i}`, duration: 100, artist: { id: 3000 + i, name: `A${i}` }, album: { id: 2000 + i, title: `Al${i}` } })) }) };
        }
        if (/\/chart\/\d+\/playlists/.test(req.url)) {
          return { status: 200, body: JSON.stringify({ data: Array.from({ length: 8 }, (_, i) => ({ id: 700 + i, title: `P${i}` })) }) };
        }
        return { status: 200, body: JSON.stringify({ data: [] }) };
      },
    },
    settings: { get: () => ({}) },
    sources: { resolve: () => ({ candidates: [] }) },
  } as unknown as HostEnv;
  const cache = new KVCache(env);
  // A long queue of albums that wait for a load.
  cache.set("kv:album_queue:v1", { q: Array.from({ length: 500 }, (_, i) => ({ id: 90000 + i, pri: 1, fails: 0 })) }, 86400_000 * 365);
  const cat = new MusicCatalog(env, cache, new DeezerClient(env, cache, true), new MusicBrainzClient(env, cache), { ...readSettings(env, {}), chartCountries: "all" });
  if (seedStubbed) (cat as any).getCuratedSeed = () => ({ builtAt: 0, bucket: "x", artists: [] });
  const start = now;
  const trace: string[] = [];
  for (const m of ['getCuratedSeed','removedCharts','refreshPlaylists','refreshChartNow','hydrateQueuedAlbums','drainStubBackfill','sweepNewReleaseDrift']) {
    const orig = (cat as any)[m].bind(cat);
    (cat as any)[m] = (...a: any[]) => { const t0 = now; const r = orig(...a); trace.push(`${m} ${t0 - start}->${now - start}`); return r; };
  }
  cat.changes("v6-1.0");
  return { elapsed: now - start, fetches, trace: trace.join(' | ') };
}

test("worst case: a cold /changes call stays under the host's 30 s whatever its steps cost (seed read normally)", () => {
  // The curated seed (about 11 reads, unchanged from .32) is the one step that is not time-boxed: with answers of
  // 2 s it alone takes 22 s, and then every later step is skipped.
  for (const slowMs of [300, 1000, 2000]) {
    const r = slowCall(slowMs);
    assert.ok(r.elapsed <= 24_000, `each answer ${slowMs} ms: the call took ${r.elapsed} ms (${r.fetches} fetches) ${r.trace}`);
  }
});

test("worst case: with the seed cached, every later step together stays within about 20 s even if every answer takes 4 s", () => {
  for (const slowMs of [300, 1000, 2000, 4000]) {
    const r = slowCall(slowMs, true);
    assert.ok(r.elapsed <= 24_000, `each answer ${slowMs} ms: the call took ${r.elapsed} ms (${r.fetches} fetches) ${r.trace}`);
  }
});
