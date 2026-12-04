import test from "node:test";
import assert from "node:assert/strict";
import type { HostEnv } from "./types.ts";
import { KVCache, kvKeyClass, readSettings } from "./kv.ts";

const QUOTA_ERR = '__ETHER_FAULT__{"code":"quota_exceeded","message":"plugins: storage quota exceeded"}';

/** Fake host store with the real rules: a key cap and a byte cap (value bytes + 256 per key). */
function makeCappedHost(maxKeys: number, maxBytes = Number.MAX_SAFE_INTEGER) {
  const store = new Map<string, string>();
  const logs: string[] = [];
  let now = 1_760_000_000_000;
  let failAll: string | null = null;
  const used = () => {
    let b = 0;
    for (const v of store.values()) b += v.length + 256;
    return b;
  };
  const env: HostEnv = {
    now: () => now,
    log: (...a: unknown[]) => { logs.push(a.join(" ")); },
    kv: {
      get: (k) => store.get(k) ?? null,
      put: (k, v) => {
        if (failAll) throw new Error(failAll);
        const had = store.get(k);
        const keys = store.size + (had === undefined ? 1 : 0);
        const bytes = used() - (had === undefined ? 0 : had.length + 256) + v.length + 256;
        if (keys > maxKeys || bytes > maxBytes) throw new Error(QUOTA_ERR);
        store.set(k, v);
      },
      delete: (k) => { store.delete(k); },
      list: (prefix = "") => Array.from(store.keys()).filter((k) => k.startsWith(prefix)),
    },
    http: { fetch: () => ({ status: 404, body: "" }) },
    settings: { get: () => ({}) },
    sources: { resolve: () => ({ candidates: [] }) },
  };
  return { env, store, logs, advance: (ms: number) => { now += ms; }, failAll: (m: string | null) => { failAll = m; } };
}

const HOUR = 3_600_000;

test("defect B: at the key cap a high-value write evicts a low-value entry instead of being dropped", () => {
  const h = makeCappedHost(10);
  const cache = new KVCache(h.env);
  for (let i = 0; i < 10; i++) cache.set(`sq_v2:al-${i}:q`, { i }, HOUR);
  assert.equal(h.store.size, 10);
  const other = new KVCache(h.env); // a later request: nothing in memory
  other.set("alb_rel_v20:al-new", { releases: [] }, 24 * HOUR);
  assert.ok(h.store.has("alb_rel_v20:al-new"), "high-value entry stored");
  assert.equal(h.store.size, 10);
  assert.equal([...h.store.keys()].filter((k) => k.startsWith("sq_v2:")).length, 9, "one memo was evicted");
});

test("defect B: dead versions go before anything else, whatever else is there", () => {
  const h = makeCappedHost(6);
  const cache = new KVCache(h.env);
  cache.set("alb_rel_v12:al-dead", { a: 1 }, 24 * HOUR); // a version nothing reads any more
  for (let i = 0; i < 5; i++) cache.set(`sq_v2:live-${i}`, { i }, 24 * HOUR);
  new KVCache(h.env).set("alb_rel_v20:al-new", { r: 1 }, HOUR);
  assert.ok(h.store.has("alb_rel_v20:al-new"));
  assert.equal(h.store.has("alb_rel_v12:al-dead"), false, "the dead version was evicted first");
  assert.equal([...h.store.keys()].filter((k) => k.startsWith("sq_v2:")).length, 5, "live memos untouched");
});

test("defect B: the lowest class goes first; rate gates and the resolver's current records survive", () => {
  const h = makeCappedHost(6);
  const cache = new KVCache(h.env);
  cache.set("alb_rel_v20:al-1", { r: 1 }, 24 * HOUR);
  cache.set("album_v2:al-1", { a: 1 }, 24 * HOUR);
  cache.set("dz:search:x", { n: 1 }, 24 * HOUR);
  h.env.kv.put("rl:deezer:win", "[1]");
  cache.set("sq_v2:old", { q: 1 }, 2 * HOUR);
  cache.set("sq_v2:newer", { q: 2 }, 20 * HOUR);
  new KVCache(h.env).set("alb_stage_v13:al-2", { s: 1 }, HOUR);
  assert.ok(h.store.has("alb_stage_v13:al-2"));
  assert.equal(h.store.has("dz:search:x"), false, "the lowest class went");
  for (const k of ["sq_v2:old", "sq_v2:newer", "alb_rel_v20:al-1", "album_v2:al-1", "rl:deezer:win"]) {
    assert.ok(h.store.has(k), `${k} kept`);
  }
});

test("defect B: the byte cap evicts too", () => {
  const h = makeCappedHost(1000, 3000);
  const cache = new KVCache(h.env);
  for (let i = 0; i < 3; i++) cache.set(`sq_v2:${i}`, { pad: "x".repeat(600) }, HOUR);
  new KVCache(h.env).set("alb_rel_v20:big", { pad: "y".repeat(1200) }, HOUR);
  assert.ok(h.store.has("alb_rel_v20:big"));
});

test("defect B: normal writes never list or scan the store", () => {
  const h = makeCappedHost(100);
  let lists = 0;
  const origList = h.env.kv.list;
  h.env.kv.list = (p) => { lists++; return origList(p); };
  const cache = new KVCache(h.env);
  for (let i = 0; i < 20; i++) cache.set(`sq_v2:${i}`, { i }, HOUR);
  assert.equal(lists, 0);
});

test("defect B: a host write error is logged once a minute with prefix and size, never the value", () => {
  const h = makeCappedHost(100);
  h.failAll("host_error: disk on fire");
  const cache = new KVCache(h.env);
  for (let i = 0; i < 25; i++) cache.set(`album_v2:al-${i}`, { secret: "VALUE-DO-NOT-LOG" }, HOUR);
  const warns = h.logs.filter((l) => l.includes("write failed"));
  assert.equal(warns.length, 1);
  assert.match(warns[0], /prefix=album_v2:/);
  assert.match(warns[0], /bytes=\d+/);
  assert.equal(h.logs.some((l) => l.includes("VALUE-DO-NOT-LOG")), false);
  h.advance(61_000);
  cache.set("album_v2:later", { x: 1 }, HOUR);
  assert.equal(h.logs.filter((l) => l.includes("write failed")).length, 2, "logs again after a minute");
});

test("defect B: unevictable full store logs once and keeps the in-memory copy", () => {
  const h = makeCappedHost(2);
  h.env.kv.put("rl:a", "1");
  h.env.kv.put("rl:b", "1");
  const cache = new KVCache(h.env);
  for (let i = 0; i < 5; i++) cache.set(`sq_v2:${i}`, { i }, HOUR);
  assert.equal(h.logs.filter((l) => l.includes("write failed")).length, 1);
  assert.deepEqual(cache.get("sq_v2:3"), { i: 3 });
  assert.ok(h.store.has("rl:a") && h.store.has("rl:b"));
});

test("kvKeyClass: priority table", () => {
  assert.equal(kvKeyClass("rl:deezer:win"), -1);
  assert.equal(kvKeyClass("alb_rel_v5:x"), 0);
  assert.equal(kvKeyClass("alb_rel_v16:x"), 0, "a version that is not the current one is dead");
  assert.equal(kvKeyClass("trk_q_v1:x"), 0);
  assert.equal(kvKeyClass("search_retry:x"), 4, "still read by the job and concerts");
  assert.equal(kvKeyClass("dz:search:x"), 1);
  assert.equal(kvKeyClass("sq_v2:x"), 4, "a play in progress");
  assert.equal(kvKeyClass("dz:artist:1"), 2);
  assert.equal(kvKeyClass("mb:rg:x"), 2);
  assert.equal(kvKeyClass("album_v2:al-1"), 3);
  assert.equal(kvKeyClass("alb_rel_v20:al-1"), 4);
});

// ---------------------------------------------------------------------------------------------
// The store at the host's 10,000-key limit, in the live server's proportions.
// ---------------------------------------------------------------------------------------------

function liveStoreHost() {
  const store = new Map<string, string>();
  let now = 1_760_000_000_000;
  const ops = { list: 0, listedKeys: 0, get: 0, getKeys: [] as string[], put: 0, delete: 0 };
  const put = (k: string) => store.set(k, JSON.stringify({ v: { k }, exp: now + 24 * HOUR }));
  const add = (prefix: string, n: number) => { for (let i = 0; i < n; i++) put(`${prefix}${i}`); };
  for (const [v, n] of [[6, 6], [7, 4], [8, 13], [11, 69], [12, 35], [14, 62], [15, 63], [16, 60]]) add(`alb_rel_v${v}:al-`, n);
  add("trk_q_v1:al-", 25);
  add("alb_rel_v20:al-", 28);
  add("trk_q_v2:al-", 10);
  add("search_retry:al-", 20);
  add("sq_v2:al-", 40);
  add("alb_stage_v13:al-", 3);
  add("play_v1:tr-", 5);
  add("served_v1:tr-", 5);
  add("trk_rej_v1:tr-", 4);
  add("trk_rej_v0:tr-", 3);
  add("rec_plan_v2:", 3);
  add("dz:search:x", 15);
  for (const k of ["rl:deezer:win", "rl:musicbrainz:nextAt", "kv:bloat_swept:v1", "ss:genres:v1"]) put(k);
  add("album_v2:al-", 10_000 - store.size);
  assert.equal(store.size, 10_000);
  const env: HostEnv = {
    now: () => now,
    log: () => {},
    kv: {
      get: (k) => { ops.get++; ops.getKeys.push(k); return store.get(k) ?? null; },
      put: (k, v) => {
        ops.put++;
        if (!store.has(k) && store.size >= 10_000) throw new Error(QUOTA_ERR);
        store.set(k, v);
      },
      delete: (k) => { ops.delete++; store.delete(k); },
      list: (prefix = "") => { ops.list++; const r = [...store.keys()].filter((k) => k.startsWith(prefix)); ops.listedKeys += r.length; return r; },
      usage: () => ({ bytes: 0, keys: store.size, quotaBytes: 50 << 20, quotaKeys: 10_000 }),
    },
    http: { fetch: () => ({ status: 404, body: "" }) },
    settings: { get: () => ({}) },
    sources: { resolve: () => ({ candidates: [] }) },
  };
  return { env, store, ops };
}

const DEAD_COUNT = 6 + 4 + 13 + 69 + 35 + 62 + 63 + 60 + 25;
const keysWith = (store: Map<string, string>, prefix: string) => [...store.keys()].filter((k) => k.startsWith(prefix));

test("kv at the limit: one new key costs one listing, and 100 more new keys cost none", () => {
  const h = liveStoreHost();
  const cache = new KVCache(h.env);
  cache.set("play_v1:tr-new-0", { first: 1 }, HOUR);
  assert.ok(h.store.has("play_v1:tr-new-0"));
  assert.equal(h.ops.list, 1, "one listing");
  assert.equal(h.ops.get, 0, "no per-key reads");
  assert.ok(h.store.size <= 8_500 + 1, `store brought down to the low-water mark, ${h.store.size} keys`);
  const lists = h.ops.list;
  const deletes = h.ops.delete;
  for (let i = 1; i <= 100; i++) cache.set(`play_v1:tr-new-${i}`, { first: i }, HOUR);
  assert.equal(h.ops.list, lists, "no listing for the next 100 new keys");
  assert.equal(h.ops.delete, deletes, "no further deletions either");
  // A later request (a new instance) with room costs no listing either.
  new KVCache(h.env).set("play_v1:tr-later", { first: 1 }, HOUR);
  assert.equal(h.ops.list, lists);
});

test("kv at the limit: dead versions go first; current resolver records and control keys are never evicted while lower classes remain", () => {
  const h = liveStoreHost();
  new KVCache(h.env).set("play_v1:tr-new", { first: 1 }, HOUR);
  for (const prefix of ["alb_rel_v6:", "alb_rel_v7:", "alb_rel_v8:", "alb_rel_v11:", "alb_rel_v12:", "alb_rel_v14:", "alb_rel_v15:", "alb_rel_v16:", "trk_q_v1:"]) {
    assert.deepEqual(keysWith(h.store, prefix), [], `${prefix} removed`);
  }
  assert.equal(keysWith(h.store, "alb_rel_v20:").length, 28);
  assert.equal(keysWith(h.store, "trk_q_v2:").length, 10);
  assert.equal(keysWith(h.store, "search_retry:").length, 20);
  assert.equal(keysWith(h.store, "sq_v2:").length, 40);
  assert.equal(keysWith(h.store, "alb_stage_v13:").length, 3);
  assert.equal(keysWith(h.store, "play_v1:").length, 5 + 1);
  assert.equal(keysWith(h.store, "served_v1:").length, 5);
  assert.equal(keysWith(h.store, "trk_rej_v1:").length, 4, "the rejected-copy family is current: kept");
  assert.deepEqual(keysWith(h.store, "trk_rej_v0:"), [], "an older version of it is dead: removed first");
  assert.equal(keysWith(h.store, "rec_plan_v2:").length, 3);
  for (const k of ["rl:deezer:win", "rl:musicbrainz:nextAt", "kv:bloat_swept:v1", "ss:genres:v1"]) assert.ok(h.store.has(k), k);
  // The ephemeral class went before the catalogue copies; the catalogue copies paid for the rest.
  assert.deepEqual(keysWith(h.store, "dz:search:"), []);
  const albums = keysWith(h.store, "album_v2:").length;
  assert.ok(albums > 7000 && albums < 9_469 - 1000, `${albums} album copies left`);
  // The victims are spread over the key order, not the first ones.
  const gone = [...Array(9_469).keys()].map((i) => `album_v2:al-${i}`).filter((k) => !h.store.has(k));
  assert.ok(gone.length > 1000);
  assert.ok(gone[gone.length - 1] > "album_v2:al-5", "not just the first keys in order");
});

test("kv on the /resolve path: a quota failure reads no single key and does not list the store", () => {
  const h = liveStoreHost();
  const cache = new KVCache(h.env);
  cache.setBulkEviction(false);
  // No pass has run yet (no pool): dead versions are found by listing the few narrow prefixes of the resolver families.
  cache.set("play_v1:tr-new", { first: 1 }, HOUR);
  assert.ok(h.store.has("play_v1:tr-new"));
  const bigLists = h.ops.listedKeys;
  assert.ok(bigLists < 2_000, `only narrow listings: ${bigLists} keys listed`);
  assert.ok(h.ops.getKeys.every((k) => k === "kv:evict_pool:v1"), `no per-key reads: ${h.ops.getKeys.join(",")}`);
  assert.ok(h.ops.delete <= 40, `a small batch: ${h.ops.delete}`);
  assert.equal(keysWith(h.store, "alb_rel_v20:").length, 28, "the current records stay");

  // After a background pass left its pool: no listing at all, a fixed batch of catalogue copies, still no reads of entries.
  const bg = liveStoreHost();
  new KVCache(bg.env).set("play_v1:tr-bg", { first: 1 }, HOUR); // the full pass
  for (let i = 0; bg.store.size < 10_000; i++) bg.store.set(`album_v2:refill-${i}`, "{}"); // the store fills up again
  const listsBefore = bg.ops.list;
  const getsBefore = bg.ops.get;
  const resolveCache = new KVCache(bg.env);
  resolveCache.setBulkEviction(false);
  resolveCache.set("play_v1:tr-resolve", { first: 1 }, HOUR);
  assert.ok(bg.store.has("play_v1:tr-resolve"));
  assert.equal(bg.ops.list, listsBefore, "no listing on the /resolve path");
  assert.deepEqual(bg.ops.getKeys.slice(getsBefore), ["kv:evict_pool:v1"], "only the pool is read");
  assert.ok(bg.ops.delete <= 8_500 + 1500 + 40, "bounded");
});

test("kv: a background route reclaims from the host's tally before any write fails; the full pass runs once per call", () => {
  const h = liveStoreHost();
  const cache = new KVCache(h.env);
  const removed = cache.reclaimIfNeeded();
  assert.ok(removed >= DEAD_COUNT + 1000, `removed ${removed}`);
  assert.equal(h.ops.list, 1);
  assert.equal(h.ops.get, 0);
  assert.equal(cache.reclaimIfNeeded(), 0, "once per call");
  // A store with room is left alone.
  const roomy = liveStoreHost();
  for (const k of keysWith(roomy.store, "album_v2:").slice(0, 2_000)) roomy.store.delete(k);
  assert.equal(new KVCache(roomy.env).reclaimIfNeeded(), 0);
  assert.equal(roomy.ops.list, 0);
});

test("kv: writing the value this instance already holds on the host writes nothing", () => {
  const h = makeCappedHost(100);
  let puts = 0;
  const orig = h.env.kv.put;
  h.env.kv.put = (k, v) => { puts++; orig(k, v); };
  const cache = new KVCache(h.env);
  cache.set("trk_q_v2:al-1:tr-1", { tried: ["a"] }, HOUR);
  cache.set("trk_q_v2:al-1:tr-1", { tried: ["a"] }, HOUR);
  assert.equal(puts, 1, "the identical second write is skipped");
  cache.set("trk_q_v2:al-1:tr-1", { tried: ["a", "b"] }, HOUR);
  assert.equal(puts, 2, "a changed value is written");
  const state = cache.get<{ tried: string[] }>("trk_q_v2:al-1:tr-1")!;
  state.tried.push("c"); // changed in place by the caller, as the resolver does
  cache.set("trk_q_v2:al-1:tr-1", state, HOUR);
  assert.equal(puts, 3, "a value changed in place is written");
  assert.deepEqual(JSON.parse(h.store.get("trk_q_v2:al-1:tr-1")!).v.tried, ["a", "b", "c"]);
});

test("kv: a MusicBrainz copy goes after the catalogue copies; an unchanged record is written again once a quarter of its life has passed", () => {
  const h = liveStoreHost();
  for (let i = 0; i < 20; i++) h.store.delete(`album_v2:al-${i}`);
  for (let i = 0; i < 20; i++) h.store.set(`mb:isrc:X${i}`, JSON.stringify({ v: { i }, exp: 1_760_000_000_000 + 24 * HOUR }));
  assert.ok(h.store.size <= 10_000);
  while (h.store.size < 10_000) h.store.set(`album_v2:pad-${h.store.size}`, "{}");
  new KVCache(h.env).set("play_v1:tr-new", { first: 1 }, HOUR); // the full pass: 1,500 or so
  assert.equal(keysWith(h.store, "mb:isrc:").length, 20, "MusicBrainz copies kept while catalogue copies could pay");

  const c = makeCappedHost(100);
  let puts = 0;
  const orig = c.env.kv.put;
  c.env.kv.put = (k, v) => { puts++; orig(k, v); };
  const cache = new KVCache(c.env);
  cache.set("trk_q_v2:al-1:tr-1", { a: 1 }, HOUR);
  c.advance(10 * 60_000);
  cache.set("trk_q_v2:al-1:tr-1", { a: 1 }, HOUR);
  assert.equal(puts, 1, "83% of the life left: nothing written");
  c.advance(20 * 60_000);
  cache.set("trk_q_v2:al-1:tr-1", { a: 1 }, HOUR);
  assert.equal(puts, 2, "under 75% left: written again, the record is renewed");
});

test("readSettings: exactMatchTolPct defaults to 5, is clamped to 0..10; listNextAfterRefusal defaults on", () => {
  const read = (user: Record<string, unknown>) => readSettings({ settings: { get: () => user } } as unknown as HostEnv);
  assert.equal(read({}).exactMatchTolPct, 5);
  assert.equal(read({ exactMatchTolPct: "" }).exactMatchTolPct, 5);
  assert.equal(read({ exactMatchTolPct: 0 }).exactMatchTolPct, 0);
  assert.equal(read({ exactMatchTolPct: 3 }).exactMatchTolPct, 3);
  assert.equal(read({ exactMatchTolPct: 40 }).exactMatchTolPct, 10);
  assert.equal(read({ exactMatchTolPct: -2 }).exactMatchTolPct, 0);
  assert.equal(read({ exactMatchTolPct: "abc" }).exactMatchTolPct, 5);
  assert.equal(read({}).listNextAfterRefusal, true);
  assert.equal(read({ listNextAfterRefusal: false }).listNextAfterRefusal, false);
  assert.equal(read({}).secondCopyFromOtherSource, true);
  assert.equal(read({ secondCopyFromOtherSource: false }).secondCopyFromOtherSource, false);
  assert.equal(read({}).firstPressRescueMs, 15000);
  assert.equal(read({ firstPressRescueMs: "" }).firstPressRescueMs, 15000);
  assert.equal(read({ firstPressRescueMs: null }).firstPressRescueMs, 15000);
  assert.equal(read({ firstPressRescueMs: 0 }).firstPressRescueMs, 0);
  assert.equal(read({ firstPressRescueMs: 1000 }).firstPressRescueMs, 5000);
  assert.equal(read({ firstPressRescueMs: 99999 }).firstPressRescueMs, 25000);
});
