import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import type { HostEnv, HttpFetchRequest, HttpFetchResponse, KindItem } from "./types.ts";
import { CHART_COUNTRIES, DEFAULT_CHART_COUNTRIES, parseChartCountries, parseChartCountriesEx } from "./charts.ts";
import { MusicCatalog, CHART_MEMBERS, testHooks } from "./catalog.ts";
import { KVCache, readSettings, kvKeyClass as kvClass } from "./kv.ts";
import { DeezerClient } from "./deezer.ts";
import { MusicBrainzClient } from "./musicbrainz.ts";

const codes = (s: string) => parseChartCountries(s).map((c) => c.code);

test("chart table: 69 charts, unique codes and playlist ids", () => {
  assert.equal(CHART_COUNTRIES.length, 69);
  assert.equal(new Set(CHART_COUNTRIES.map((c) => c.code)).size, 69);
  assert.equal(new Set(CHART_COUNTRIES.map((c) => c.playlistId)).size, 69);
  assert.equal(CHART_COUNTRIES[0].code, "WW");
});

test("parseChartCountries: names, codes, case, order and duplicates", () => {
  assert.deepEqual(codes("Germany, fr, JAPAN"), ["DE", "FR", "JP"]);
  assert.deepEqual(codes("france, FR, France, de"), ["FR", "DE"]);
  assert.deepEqual(codes("  south korea ;Costa  Rica\nel salvador "), ["KR", "CR", "SV"]);
});

test("parseChartCountries: aliases", () => {
  assert.deepEqual(codes("US, USA, United States, America"), ["US"]);
  assert.deepEqual(codes("UK, GB, United Kingdom, Great Britain, England"), ["GB"]);
  assert.deepEqual(codes("UAE"), ["AE"]);
  assert.deepEqual(codes("Korea"), ["KR"]);
  assert.deepEqual(codes("Czechia, Côte d'Ivoire"), ["CZ", "CI"]);
  assert.deepEqual(codes("World"), ["WW"]);
  assert.deepEqual(codes("Global, Worldwide"), ["WW"]);
});

test("parseChartCountries: all, none, empty and unknown entries", () => {
  assert.equal(parseChartCountries("all").length, 69);
  assert.deepEqual(codes("Japan, ALL").slice(0, 2), ["JP", "WW"]);
  assert.equal(new Set(codes("Japan, ALL")).size, 69);
  assert.deepEqual(parseChartCountries("none"), []);
  assert.deepEqual(parseChartCountries(""), []);
  const r = parseChartCountriesEx("India, Germany, Atlantis, india, Russia");
  assert.deepEqual(r.countries.map((c) => c.code), ["DE"]);
  assert.deepEqual(r.unknown, ["India", "Atlantis", "Russia"]);
});

test("the manifest default and the code default for chartCountries are the same string", () => {
  const manifest = JSON.parse(fs.readFileSync(new URL("../manifest.json", import.meta.url), "utf8"));
  const found: unknown[] = [];
  const walk = (o: any) => {
    if (o && typeof o === "object") {
      if (o.chartCountries && typeof o.chartCountries === "object" && "default" in o.chartCountries) found.push(o.chartCountries);
      for (const v of Object.values(o)) walk(v);
    }
  };
  walk(manifest);
  assert.equal(found.length, 1);
  assert.equal((found[0] as any).type, "string");
  assert.equal((found[0] as any).default, DEFAULT_CHART_COUNTRIES);
  const env = { settings: { get: () => ({}) } } as unknown as HostEnv;
  assert.equal(readSettings(env).chartCountries, DEFAULT_CHART_COUNTRIES);
  assert.equal(readSettings(env, { chartCountries: "none" }).chartCountries, "none");
  assert.equal(readSettings(env, { chartCountries: "" , curatedSize: "compact" }).chartCountries, "");
  assert.deepEqual(parseChartCountriesEx(DEFAULT_CHART_COUNTRIES).unknown, []);
  assert.equal(parseChartCountries(DEFAULT_CHART_COUNTRIES).length, 12);
});

// A host where every chart playlist has 100 distinct tracks (id = playlist id * 1000 + n, except
// the first 5, shared by all charts), each fetch costs 1 s of the injected clock.
function chartHost(opts: { failing?: Set<number>; throwing?: Set<number>; forbidden?: Set<number>; editorialDown?: boolean; fetchMs?: number } = {}) {
  const kvMap = new Map<string, string>();
  // The one-time unreleased-albums seed would add its own deletes to every /changes call here.
  kvMap.set("kv:unreleased_seeded:v1", JSON.stringify({ v: 1, exp: Number.MAX_SAFE_INTEGER }));
  let now = Date.UTC(2026, 10, 22, 12, 0, 0);
  const fetched: number[] = [];
  const env: HostEnv = {
    now: () => now,
    log: (level: string, msg: string) => { logs.push(`${level}: ${msg}`); },
    kv: {
      get: (k: string) => kvMap.get(k) ?? null,
      put: (k: string, v: string) => { kvMap.set(k, v); },
      delete: (k: string) => { kvMap.delete(k); },
      list: (prefix = "") => Array.from(kvMap.keys()).filter((k: string) => k.startsWith(prefix)),
    },
    http: {
      fetch: (req: HttpFetchRequest): HttpFetchResponse => {
        const m = /\/playlist\/(\d+)$/.exec(req.url);
        if (m) {
          now += opts.fetchMs ?? 1000;
          const id = Number(m[1]);
          fetched.push(id);
          if (opts.throwing?.has(id)) throw new Error("boom");
          if (opts.failing?.has(id)) return { status: 500, body: "" };
          if (opts.forbidden?.has(id)) return { status: 403, body: "" };
          const data = Array.from({ length: 100 }, (_, i) => {
            const n = i < 5 ? 900000 + i : id * 1000 + i;
            return { id: n, title: `Song ${n}`, duration: 200, isrc: `USAAA${String(2600000 + (n % 100000)).padStart(7, "0")}`, artist: { id: n + 7, name: `Artist ${n}` }, album: { id: n + 3, title: `Album ${n}`, cover_xl: "https://cdn.test/a.jpg" } };
          });
          return { status: 200, body: JSON.stringify({ id, title: `Chart ${id}`, description: "d", nb_tracks: 100, fans: 1000, picture_xl: "https://cdn.test/p.jpg", creator: { name: "Deezer Charts" }, tracks: { data } }) };
        }
        if (req.url.includes("/chart/0/playlists")) {
          if (opts.editorialDown) return { status: 500, body: "" };
          return { status: 200, body: JSON.stringify({ data: [{ id: 3155776842, title: "Top Worldwide" }, { id: 777, title: "Editorial" }] }) };
        }
        return { status: 404, body: "" };
      },
    },
    settings: { get: () => ({}) },
    sources: { resolve: () => ({ candidates: [] }) },
  } as unknown as HostEnv;
  const logs: string[] = [];
  // strict = the client index.ts builds for /changes and /browse (throws RateLimitError at the gate).
  const make = (chartCountries: string, strict = false) => {
    testHooks.playlistStubs = true; // these tests are about the pass, not about stored albums
    const cache = new KVCache(env);
    const settings = { ...readSettings(env, {}), chartCountries };
    return new MusicCatalog(env, cache, new DeezerClient(env, cache, strict), new MusicBrainzClient(env, cache), settings);
  };
  const bucket = () => `v6-${Math.floor(now / (6 * 3600_000))}`;
  // A host that stores every response and sends back its response number in `since` (the plain
  // bucket the browse probe returns the first time). It always names the current bucket, so the
  // call takes the same-bucket path (the refresh without the curated artists' own refresh).
  let seq = "";
  const sync = (cat: MusicCatalog) => {
    const res = cat.changes(`${bucket()}${seq}`);
    seq = res.nextCursor.slice(res.nextCursor.indexOf("."));
    return res;
  };
  return { env, kvMap, fetched, logs, make, opts, bucket, sync, advance: (ms: number) => { now += ms; } };
}

const playlistsOf = (items: KindItem[] | undefined) => (items || []).filter((i) => i.level === "playlist") as Array<KindItem & { members: string[] }>;

test("playlistPicks: country charts first in the owner's order, worldwide charts after, no duplicate ids", () => {
  const h = chartHost();
  const cat = h.make("Germany, Worldwide, US, germany");
  const picks = (cat as any).playlistPicks() as Array<{ id: number }>;
  assert.deepEqual(picks.map((p) => p.id), [1111143121, 3155776842, 1313621735, 777]);
});

test("a country chart item: 100 ordered members, title, country and chart curation", () => {
  const h = chartHost();
  const cat = h.make("Germany");
  const page = cat.browse({ level: "playlist", limit: 200 });
  const pl = playlistsOf(page.items)[0] as any;
  assert.equal(pl.id, "pl-1111143121");
  assert.equal(pl.title, "Top 100: Germany");
  assert.equal(pl.summary, "Daily chart · 100 songs");
  assert.deepEqual(pl.fields.curation, ["Chart"]);
  assert.equal(pl.fields.country, "Germany");
  assert.equal(pl.members.length, CHART_MEMBERS);
  assert.equal(new Set(pl.members).size, 100);
  assert.equal(pl.members[0], "tr-900000");
  assert.equal(pl.members[5], "tr-1111143121005");
  assert.equal(pl.members[99], "tr-1111143121099");
  assert.equal(pl.art?.length ? true : Boolean(pl.art), true);
  // Worldwide gets the same treatment; a non-chart playlist keeps 50 members and its own title.
  const ww = h.make("Worldwide").browse({ level: "playlist", limit: 200 });
  assert.equal((playlistsOf(ww.items)[0] as any).title, "Top 100: Worldwide");
  const other = h.make("none").browse({ level: "playlist", cursor: "1", limit: 200 });
  const op = playlistsOf(other.items)[0] as any;
  assert.equal(op.id, "pl-777");
  assert.equal(op.title, "Chart 777");
  assert.equal(op.members.length, 50);
  assert.deepEqual(op.fields.curation, ["Editorial Playlist"]);
});

test("browse walks every pick and passes over a playlist that cannot be read", () => {
  const h = chartHost({ failing: new Set([1111143121]) });
  const cat = h.make("Germany, France");
  const page = cat.browse({ level: "playlist", limit: 200 });
  assert.equal(playlistsOf(page.items)[0].id, "pl-1109890291");
  assert.equal(page.nextCursor, "2");
});

test("refresh is resumable across /changes calls and marks the bucket done only at the end", () => {
  const h = chartHost(); // 1 s per fetch, 12 s budget per same-bucket call
  const cat = h.make("all");
  const bucket = h.bucket();
  const seen: string[] = [];
  let calls = 0;
  for (; calls < 20; calls++) {
    const res = cat.changes(bucket);
    const pls = playlistsOf(res.upserts);
    if (pls.length === 0) break;
    assert.ok(pls.length <= 14, "a call stops at its budget");
    for (const p of pls) {
      assert.ok(!seen.includes(p.id), `${p.id} emitted once per pass`);
      seen.push(p.id);
    }
  }
  assert.ok(calls >= 5 && calls < 20, `took ${calls} calls`);
  // 69 country charts + the extra editorial playlist (the worldwide pick is a duplicate).
  assert.equal(seen.length, 70);
  assert.equal(seen[0], "pl-3155776842");
  assert.equal(seen[1], "pl-1362501015");
  // Done for this bucket: nothing more, no more Deezer calls.
  const before = h.fetched.length;
  assert.equal(playlistsOf(cat.changes(bucket).upserts).length, 0);
  assert.equal(h.fetched.length, before);
  // A new bucket starts a new pass and re-reads the playlists rather than a copy as old as the bucket.
  h.advance(6 * 3600_000);
  const next = cat.changes(h.bucket());
  assert.equal(playlistsOf(next.upserts)[0].id, "pl-3155776842");
  assert.ok(h.fetched.length > before);
  assert.equal(h.fetched.filter((id) => id === 3155776842).length, 2);
});

test("an incomplete pass continues in the next bucket instead of starting over", () => {
  const h = chartHost();
  const cat = h.make("all");
  const first = playlistsOf(cat.changes(h.bucket()).upserts).map((p) => p.id);
  h.advance(6 * 3600_000);
  const second = playlistsOf(cat.changes(h.bucket()).upserts).map((p) => p.id);
  assert.ok(first.length > 0 && second.length > 0);
  assert.ok(!second.includes(first[0]));
  assert.equal(second[0], `pl-${(cat as any).playlistPicks()[first.length].id}`);
});

test("a playlist that fails is skipped and logged, and does not block the others", () => {
  const h = chartHost({ failing: new Set([1362501015, 1279119721]) });
  const cat = h.make("Worldwide, Algeria, Argentina, Australia");
  const res = cat.changes(h.bucket());
  const ids = playlistsOf(res.upserts).map((p) => p.id);
  assert.deepEqual(ids, ["pl-3155776842", "pl-1313616925", "pl-777"]);
  assert.equal(h.logs.filter((l) => l.includes("1362501015")).length, 1);
  // The pass is complete: the failed ones wait for the next bucket.
  assert.equal(playlistsOf(cat.changes(h.bucket()).upserts).length, 0);
});

test("a chart the owner removes is deleted (playlist item only); kept charts are not", () => {
  const h = chartHost();
  const bucket = h.bucket();
  const cat = h.make("Germany, France, Japan");
  const first = cat.changes(bucket);
  assert.deepEqual(first.deletes, []);
  assert.equal(playlistsOf(first.upserts).length, 5);
  const after = h.make("France");
  const res = after.changes(bucket);
  assert.deepEqual([...(res.deletes || [])].sort(), ["pl-1111143121", "pl-1362508955"]);
  assert.ok(!(res.deletes || []).some((d) => !d.startsWith("pl-")));
  // Sent on a second call too (one lost response must not lose it), then forgotten; an unchanged
  // setting deletes nothing.
  assert.deepEqual([...(after.changes(bucket).deletes || [])].sort(), ["pl-1111143121", "pl-1362508955"]);
  assert.deepEqual(after.changes(bucket).deletes, []);
  assert.deepEqual(h.make("France").changes(bucket).deletes, []);
  // "none" removes the rest of the country charts, but not the worldwide picks.
  assert.deepEqual(h.make("none").changes(bucket).deletes, ["pl-1109890291"]);
  assert.deepEqual(h.make("none").changes(bucket).deletes, ["pl-1109890291"]);
  assert.deepEqual(h.make("none").changes(bucket).deletes, []);
});

test("unknown setting entries are logged once", () => {
  const h = chartHost();
  const cat = h.make("Germany, Atlantis");
  cat.changes(h.bucket());
  cat.changes(h.bucket());
  assert.equal(h.logs.filter((l) => l.includes("Atlantis")).length, 1);
});

test("KV footprint of chart playlists: small, in an evictable class", async () => {
  const { kvKeyClass } = await import("./kv.ts");
  const h = chartHost();
  const cat = h.make("all");
  for (let i = 0; i < 12; i++) cat.changes(h.bucket());
  const keys = [...h.kvMap.keys()].filter((k) => k.startsWith("dz:playlist:"));
  assert.equal(keys.length, 69 + 1);
  for (const k of keys) assert.equal(kvKeyClass(k), 2);
  assert.equal(kvKeyClass("playlists_cursor"), 1);
  assert.equal(kvKeyClass("kv:charts_offered:v1"), -1);
  const bytes = keys.reduce((n, k) => n + h.kvMap.get(k)!.length + 256, 0);
  assert.ok(bytes / keys.length < 40_000);
});

// ---- review fixes ----

test("ISO codes and display names: UK and USA are written out, the short forms stay aliases", () => {
  const by = (code: string) => CHART_COUNTRIES.find((c) => c.code === code)!;
  assert.equal(by("GB").name, "United Kingdom");
  assert.equal(by("US").name, "United States");
  assert.deepEqual(codes("UK, USA, United Kingdom, United States, GB, US"), ["GB", "US"]);
  const expected: Record<string, string> = {
    "South Korea": "KR", "United Kingdom": "GB", "Ivory Coast": "CI", "Czech Republic": "CZ", "United Arab Emirates": "AE",
    Serbia: "RS", Estonia: "EE", Slovenia: "SI", Slovakia: "SK", Switzerland: "CH", Algeria: "DZ", Morocco: "MA",
    Lithuania: "LT", Latvia: "LV", Jordan: "JO", Jamaica: "JM", "El Salvador": "SV", Senegal: "SN", "Saudi Arabia": "SA",
    "South Africa": "ZA", Croatia: "HR", Austria: "AT", Denmark: "DK", Ireland: "IE", Philippines: "PH", Nigeria: "NG",
    Indonesia: "ID", Netherlands: "NL", Germany: "DE", Spain: "ES", Sweden: "SE", Turkey: "TR", Ukraine: "UA", Paraguay: "PY",
  };
  for (const [name, code] of Object.entries(expected)) assert.equal(CHART_COUNTRIES.find((c) => c.name === name)?.code, code, name);
  assert.equal(parseChartCountries("UK")[0].name, "United Kingdom");
  const h = chartHost();
  const pl = playlistsOf(h.make("UK").browse({ level: "playlist", limit: 200 }).items)[0];
  assert.equal(pl.title, "Top 100: United Kingdom");
});

test("strict client: 'all' completes over several /changes calls, each resuming where the last stopped", () => {
  const h = chartHost({ fetchMs: 0 }); // fast answers: the 38-per-5-s gate is what ends a call
  const cat = h.make("all", true);
  const seen: string[] = [];
  let calls = 0;
  for (; calls < 12; calls++) {
    const res = cat.changes(h.bucket());
    assert.ok(res.complete);
    const pls = playlistsOf(res.upserts);
    if (pls.length === 0) break;
    for (const p of pls) {
      assert.ok(!seen.includes(p.id), `${p.id} once`);
      seen.push(p.id);
    }
    h.advance(6 * 3600_000); // a later call: a fresh gate window and a new bucket
    if (seen.length >= 70) break;
  }
  assert.equal(seen.length, 70);
  assert.ok(calls >= 2, `took ${calls + 1} calls`);
  assert.equal(seen[0], "pl-3155776842");
  assert.equal(new Set(seen).size, 70);
});

test("strict client: the pass stops before the gate and saves the cursor; a 429 saves it at the failed pick", () => {
  const h = chartHost({ fetchMs: 0 });
  const cat = h.make("all", true);
  for (let i = 0; i < 12 && !h.kvMap.has("playlists_bucket"); i++) { h.sync(cat); if (!h.kvMap.has("playlists_bucket")) h.advance(6 * 3600_000); }
  assert.ok(h.kvMap.has("playlists_bucket"), "the first pass completed");
  // A steady-state pass (re-reads are small) is ended by the gate, not by an exception.
  h.advance(6 * 3600_000);
  const first = playlistsOf(h.sync(cat).upserts);
  assert.ok(first.length >= 30 && first.length < 38, `call read ${first.length}`);
  assert.equal(h.logs.filter((l) => l.includes("failed")).length, 0);
  const saved = JSON.parse(h.kvMap.get("playlists_cursor")!).v;
  assert.equal(saved.next, first.length);
  // A 429 mid-pass: the cursor stays at the pick that failed.
  const h2 = chartHost({ fetchMs: 0 });
  const env2 = h2.env as any;
  const real = env2.http.fetch;
  let n = 0;
  env2.http.fetch = (req: HttpFetchRequest) => (/\/playlist\/\d+$/.test(req.url) && ++n === 4 ? { status: 429, body: "" } : real(req));
  const cat2 = h2.make("all", true);
  const got = playlistsOf(cat2.changes(h2.bucket()).upserts);
  assert.equal(got.length, 3);
  assert.equal(JSON.parse(h2.kvMap.get("playlists_cursor")!).v.next, 3);
  assert.equal(h2.kvMap.has("playlists_bucket"), false);
});

test("a pick that always throws is logged and skipped, and blocks nobody (strict client)", () => {
  const h = chartHost({ throwing: new Set([1362501015]) });
  const cat = h.make("Worldwide, Algeria, Argentina, Australia", true);
  const ids = playlistsOf(cat.changes(h.bucket()).upserts).map((p) => p.id);
  assert.deepEqual(ids, ["pl-3155776842", "pl-1279119721", "pl-1313616925", "pl-777"]);
  assert.equal(h.logs.filter((l) => l.includes("1362501015")).length, 1);
  assert.equal(h.kvMap.has("playlists_cursor"), false);
  assert.ok(h.kvMap.has("playlists_bucket"));
});

test("browse has a time budget: with every playlist down it ends the walk quickly instead of spending minutes", () => {
  const h = chartHost({ failing: new Set(CHART_COUNTRIES.map((c) => c.playlistId)), fetchMs: 4000 });
  const cat = h.make("all", true);
  const t0 = h.env.now();
  const page = cat.browse({ level: "playlist", limit: 200 });
  assert.deepEqual(page.items, []);
  assert.equal(page.nextCursor, undefined);
  assert.ok(h.env.now() - t0 <= 6_000 + 4_000, `spent ${h.env.now() - t0} ms`);
});

test("browse: a readable page found within the budget is returned with the cursor at the next pick", () => {
  const h = chartHost({ failing: new Set([3155776842, 1362501015]), fetchMs: 1000 });
  const page = h.make("Worldwide, Algeria, Argentina", true).browse({ level: "playlist", limit: 200 });
  assert.equal(playlistsOf(page.items)[0].id, "pl-1279119721");
  assert.equal(page.nextCursor, "3");
});

test("browse (strict): a rate-limit answer is thrown for the host to retry the same cursor", () => {
  const h = chartHost();
  const env = h.env as any;
  const real = env.http.fetch;
  env.http.fetch = (req: HttpFetchRequest) => (/\/playlist\/\d+$/.test(req.url) ? { status: 429, body: "" } : real(req));
  assert.throws(() => h.make("Germany, France", true).browse({ level: "playlist", cursor: "1", limit: 200 }), { name: "RateLimitError" });
});

test("refresh emits only new tracks for a chart that was emitted before, with the full ordered members", () => {
  const h = chartHost();
  const cat = h.make("Germany");
  const first = h.sync(cat).upserts;
  const members = new Set(playlistsOf(first).find((p) => p.id === "pl-1111143121")!.members);
  assert.equal(first.filter((i) => i.level === "track" && members.has(i.id)).length, 100);
  // Staged until a later call proves the response was stored (see the lost-response tests).
  const stageKey = "dz:chartstage:1111143121";
  assert.equal(kvClass(stageKey), 2);
  assert.equal(JSON.parse(h.kvMap.get(stageKey)!).v.members.length, 100);
  assert.equal(h.kvMap.has("dz:chartmem:1111143121"), false);
  // Next bucket: the same chart, one song replaced.
  h.advance(6 * 3600_000);
  const env = h.env as any;
  const real = env.http.fetch;
  env.http.fetch = (req: HttpFetchRequest) => {
    const r = real(req);
    if (!/\/playlist\/1111143121$/.test(req.url)) return r;
    const body = JSON.parse(r.body);
    body.tracks.data[7] = { id: 424242, title: "New", duration: 180, artist: { id: 9, name: "N" }, album: { id: 8, title: "NA" } };
    return { status: 200, body: JSON.stringify(body) };
  };
  h.advance(2 * 3600_000); // past the 1 h copy
  const second = h.sync(h.make("Germany")).upserts;
  const secondMembers = new Set(playlistsOf(second).find((p) => p.id === "pl-1111143121")!.members);
  assert.deepEqual(second.filter((i) => i.level === "track" && secondMembers.has(i.id) && !i.id.startsWith("tr-9000")).map((i) => i.id), ["tr-424242"]);
  const albumIds = second.filter((i) => i.level === "album").map((i) => i.id);
  assert.ok(albumIds.includes("al-8"));
  assert.ok(!albumIds.some((id) => id.startsWith("al-1111143121")), "no album of an unchanged chart song is re-emitted");
  const pl = playlistsOf(second)[0];
  assert.equal(pl.members.length, 100);
  assert.equal(pl.members[7], "tr-424242");
  assert.equal(pl.members[0], "tr-900000");
  // Evicted record: everything again.
  const key = "dz:chartmem:1111143121";
  assert.equal(JSON.parse(h.kvMap.get(key)!).v.length, 100);
  h.kvMap.delete(key);
  h.kvMap.delete("dz:chartstage:1111143121");
  h.advance(6 * 3600_000);
  const third = h.sync(h.make("Germany")).upserts;
  assert.equal(third.filter((i) => i.level === "track" && secondMembers.has(i.id)).length, 100); // (the 5 shared songs also come with the editorial playlist)
});

test("refresh: all 70 records stay small (at most 70 x 100 ids) and a steady-state pass is cheap", () => {
  const h = chartHost();
  const cat = h.make("all");
  for (let i = 0; i < 12; i++) h.sync(cat);
  const recs = [...h.kvMap.keys()].filter((k) => k.startsWith("dz:chartmem:"));
  assert.equal(recs.length, 69);
  assert.ok(recs.every((k) => JSON.parse(h.kvMap.get(k)!).v.length <= 100));
  // Next pass: every chart re-read, nothing new, so only the 70 playlist items, plus the one editorial (non-chart) playlist's 50 songs.
  h.advance(7 * 3600_000);
  let items = 0;
  let calls = 0;
  for (; calls < 6; calls++) {
    const res = h.sync(cat);
    items += res.upserts.filter((i) => i.level === "playlist" || i.level === "track").length;
    h.advance(6 * 3600_000);
    if (playlistsOf(res.upserts).length === 0) break;
  }
  assert.ok(items <= 70 + 50, `${items} items`);
});

test("the byte cap counts every item the refresh pushes", () => {
  const h = chartHost({ fetchMs: 0 });
  const cat = h.make("all");
  let bytes = 0;
  const res = cat.changes(h.bucket());
  for (const it of res.upserts) bytes += JSON.stringify(it).length;
  // The cap is checked before each pick, so one chart (~150 KB) can go past it, no more.
  assert.ok(bytes < 3_500_000 + 400_000, `${bytes} bytes`);
});

test("a chart removed while the editorial list is unreadable is not deleted if the list still offers it", () => {
  const h = chartHost();
  const bucket = h.bucket();
  assert.equal(playlistsOf(h.make("Worldwide, Germany").changes(bucket).upserts).length >= 2, true);
  // Worldwide leaves the setting while Deezer's editorial list cannot be read (no stale copy).
  h.kvMap.delete("dz:chart:0:playlists:10");
  h.opts.editorialDown = true;
  const down = h.make("Germany").changes(bucket);
  assert.deepEqual(down.deletes, []);
  // Later the list is readable and still names Worldwide: still no delete, and nothing is pending.
  h.opts.editorialDown = false;
  assert.deepEqual(h.make("Germany").changes(bucket).deletes, []);
  assert.deepEqual(h.make("Germany").changes(bucket).deletes, []);
  // A chart the list does not offer is deleted once the list is read.
  h.opts.editorialDown = true;
  h.kvMap.delete("dz:chart:0:playlists:10");
  assert.deepEqual(h.make("none").changes(bucket).deletes, []);
  h.opts.editorialDown = false;
  assert.deepEqual(h.make("none").changes(bucket).deletes, ["pl-1111143121"]);
});

test("a lost charts_offered record: removals are not sent, nothing else is deleted, nothing breaks", () => {
  const h = chartHost();
  const bucket = h.bucket();
  h.make("Germany, France").changes(bucket);
  h.kvMap.delete("kv:charts_offered:v1");
  const res = h.make("France").changes(bucket);
  assert.deepEqual(res.deletes, []);
  h.advance(6 * 3600_000);
  const next = h.make("France").changes(h.bucket());
  assert.deepEqual(next.deletes, []);
  assert.ok(playlistsOf(next.upserts).some((p) => p.id === "pl-1109890291"));
  // The record is rebuilt as charts are handed over again, so later removals work.
  assert.deepEqual(h.make("none").changes(h.bucket()).deletes, ["pl-1109890291"]);
});

test("one stored copy per playlist: getPlaylist and the chart refresh share dz:playlist:<id>", () => {
  const h = chartHost();
  h.sync(h.make("Germany"));
  const keys = [...h.kvMap.keys()].filter((k) => k.includes("1111143121") && k.startsWith("dz:"));
  assert.deepEqual(keys.sort(), ["dz:chartstage:1111143121", "dz:playlist:1111143121"]);
  const cache = new KVCache(h.env);
  const before = h.fetched.length;
  new DeezerClient(h.env, cache).getPlaylist(1111143121);
  assert.equal(h.fetched.length, before);
});

// ---- second-round review: delivery proof, wedged picks, editorial dependency, logging ----

const chartLogs = (h: ReturnType<typeof chartHost>) => h.logs.filter((l) => l.includes("charts:"));
const germanyTracks = (items: KindItem[]) => items.filter((i) => i.level === "track" && i.id.startsWith("tr-1111143")).length;
const trackIdsIn = (items: KindItem[]) => new Set(items.filter((i) => i.level === "track").map((i) => i.id));

test("a pick that always answers 403 is skipped after two failed calls, with one warning, and the pass completes (strict client)", () => {
  const h = chartHost({ forbidden: new Set([1362501015]), fetchMs: 0 });
  const cat = h.make("Worldwide, Algeria, Argentina, Australia", true);
  const seen: string[] = [];
  const perCall: number[] = [];
  for (let i = 0; i < 6 && !h.kvMap.has("playlists_bucket"); i++) {
    const got = playlistsOf(h.sync(cat).upserts).map((p) => p.id);
    perCall.push(got.length);
    seen.push(...got);
    h.advance(6 * 3600_000);
    if (i === 0) {
      // First refusal: counted for that pick, the pass stays at it.
      const cur = JSON.parse(h.kvMap.get("playlists_cursor")!).v;
      assert.equal(cur.next, 1);
      assert.deepEqual(cur.fail, { id: 1362501015, n: 1 });
    }
  }
  assert.ok(h.kvMap.has("playlists_bucket"), `the pass completed (${perCall})`);
  assert.deepEqual([...seen].sort(), ["pl-1279119721", "pl-1313616925", "pl-3155776842", "pl-777"].sort());
  assert.equal(h.logs.filter((l) => l.includes("refused 2 times")).length, 1);
  assert.equal(h.kvMap.has("playlists_cursor"), false, "the count is cleared with the pass");
});

test("a general stop (gate low) is not held against the pick it stopped before", () => {
  const h = chartHost({ fetchMs: 0 });
  const cat = h.make("Worldwide, Algeria", true);
  const real = (cat as any).dz.freeRateSlots.bind((cat as any).dz);
  (cat as any).dz.freeRateSlots = () => 1;
  h.sync(cat);
  const cur = JSON.parse(h.kvMap.get("playlists_cursor")!).v;
  assert.equal(cur.next, 0);
  assert.equal(cur.fail, undefined);
  assert.equal(chartLogs(h).length, 1);
  assert.match(chartLogs(h)[0], /stopped at 0\/\d+: gate low \(1 free\)/);
  (cat as any).dz.freeRateSlots = real;
});

test("selected country charts refresh even when the editorial list cannot be read; the signature is the country ids", () => {
  const h = chartHost({ editorialDown: true });
  const cat = h.make("Germany, France", true);
  const res = h.sync(cat);
  assert.deepEqual(playlistsOf(res.upserts).map((p) => p.id), ["pl-1111143121", "pl-1109890291"]);
  assert.ok(h.kvMap.has("playlists_bucket"));
  assert.equal(chartLogs(h).length, 1);
  assert.match(chartLogs(h)[0], /worldwide list unreadable/);
  // With the list readable and a pass in progress, the signature names the country charts only.
  const h2 = chartHost({ fetchMs: 0 });
  h2.sync(h2.make("all", true));
  const sig = JSON.parse(h2.kvMap.get("playlists_cursor")!).v.sig as string;
  assert.equal(sig.split(",").length, 69);
  assert.ok(!sig.includes("777"));
});

test("a lost /changes response: the next one lists members together with all their track items", () => {
  const h = chartHost();
  const bucket = h.bucket();
  const cat = h.make("Germany", true);
  const lost = cat.changes(bucket); // the host never stores this one
  assert.equal(trackIdsIn(lost.upserts).size >= 100, true);
  h.advance(6 * 3600_000);
  const again = h.make("Germany", true).changes(bucket); // so `since` is still the old cursor
  const pl = playlistsOf(again.upserts).find((p) => p.id === "pl-1111143121")!;
  const have = trackIdsIn(again.upserts);
  assert.equal(pl.members.filter((m) => have.has(m)).length, 100);
});

test("a stored response proves delivery: the next call emits only new tracks; a lost later one does not undo it", () => {
  const h = chartHost();
  const cat = h.make("Germany", true);
  const first = h.sync(cat); // stored: its cursor comes back as `since`
  h.advance(6 * 3600_000);
  const sinceFirst = `${h.bucket()}${first.nextCursor.slice(first.nextCursor.indexOf("."))}`;
  const second = h.make("Germany", true).changes(sinceFirst); // lost
  assert.equal(germanyTracks(second.upserts), 0, "nothing new: members are known to be stored");
  h.advance(6 * 3600_000);
  const third = h.make("Germany", true).changes(`${h.bucket()}${first.nextCursor.slice(first.nextCursor.indexOf("."))}`);
  assert.equal(germanyTracks(third.upserts), 0);
  assert.equal(playlistsOf(third.upserts)[0].members.length, 100);
});

test("the 'bucket done' marker holds only for a stored response; a lost one is redone", () => {
  const h = chartHost();
  const cat = h.make("Germany", true);
  const first = h.sync(cat); // stored
  const n = first.nextCursor.slice(first.nextCursor.indexOf("."));
  h.advance(6 * 3600_000);
  const lost = h.make("Germany", true).changes(`${h.bucket()}${n}`);
  assert.equal(playlistsOf(lost.upserts).length > 0, true);
  // Same bucket, `since` still the old one: the host never got `lost`, so the pass runs again.
  const again = h.make("Germany", true).changes(`${h.bucket()}${n}`);
  assert.equal(playlistsOf(again.upserts).length > 0, true);
  // Once a response was stored, "done" holds.
  const stored = h.make("Germany", true).changes(`${h.bucket()}${again.nextCursor.slice(again.nextCursor.indexOf("."))}`);
  assert.equal(playlistsOf(stored.upserts).length, 0);
});

test("logging: one line says why a call stopped early, with the position", () => {
  const h = chartHost({ fetchMs: 0 });
  h.sync(h.make("all"));
  assert.equal(chartLogs(h).length, 1);
  assert.match(chartLogs(h)[0], /stopped at \d+\/70: byte cap/);
  const h2 = chartHost();
  (h2.make("Germany") as any).refreshPlaylists(h2.bucket(), 0, () => {});
  assert.match(chartLogs(h2)[0], /no time left/);
  const h3 = chartHost({ fetchMs: 3000 });
  h3.sync(h3.make("all"));
  assert.match(chartLogs(h3)[0], /stopped at \d+\/70: time budget/);
});

test("logging: with Deezer down there is one summary line per call, not one per playlist", () => {
  const h = chartHost({ failing: new Set(CHART_COUNTRIES.map((c) => c.playlistId)), fetchMs: 10 });
  h.sync(h.make("all"));
  assert.equal(chartLogs(h).length, 1);
  assert.match(chartLogs(h)[0], /\d+ unreadable, skipped until the next pass: .*\.\.\./);
});

test("logging: an unexpected error in the refresh is logged, not swallowed", () => {
  const h = chartHost();
  (h.make("Germany") as any).refreshPlaylists(h.bucket(), 12_000, () => { throw new Error("push exploded"); });
  assert.equal(chartLogs(h).length, 1);
  assert.match(chartLogs(h)[0], /error at 0\/\d+: push exploded/);
});

test("removing a country clears its member records, so a later re-add emits every track again", () => {
  const h = chartHost();
  const sync = (setting: string) => { const r = h.sync(h.make(setting, true)); h.advance(6 * 3600_000); return r; };
  sync("Germany, France");
  sync("Germany, France"); // promotes the first records
  assert.ok(h.kvMap.has("dz:chartmem:1111143121") && h.kvMap.has("dz:chartmem:1109890291"));
  const removal = sync("France");
  assert.deepEqual(removal.deletes, ["pl-1111143121"]);
  assert.equal(h.kvMap.has("dz:chartmem:1111143121"), false);
  assert.equal(h.kvMap.has("dz:chartstage:1111143121"), false);
  sync("France");
  const readd = sync("Germany, France");
  const de = playlistsOf(readd.upserts).find((p) => p.id === "pl-1111143121")!;
  const have = trackIdsIn(readd.upserts);
  assert.equal(de.members.filter((m) => have.has(m)).length, 100);
});

test("browse emits all items of a chart and neither reads nor writes the incremental record", () => {
  const h = chartHost();
  const cat = h.make("Germany", true);
  const page = cat.browse({ level: "playlist", limit: 200 } as any);
  assert.equal(playlistsOf(page.items).find((p) => p.id === "pl-1111143121")!.members.length, 100);
  assert.deepEqual([...h.kvMap.keys()].filter((k) => k.includes("chartmem") || k.includes("chartstage")), []);
  // A trusted record is not consulted by browse either.
  h.sync(h.make("Germany", true));
  h.advance(6 * 3600_000);
  h.sync(h.make("Germany", true));
  assert.ok(h.kvMap.has("dz:chartmem:1111143121"));
  const again = h.make("Germany", true).browse({ level: "playlist", limit: 200 } as any);
  const members = new Set(playlistsOf(again.items).find((p) => p.id === "pl-1111143121")!.members);
  assert.equal(again.items.filter((i) => i.level === "track" && members.has(i.id)).length, 100);
});
