import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import type { HostEnv, HttpFetchRequest, HttpFetchResponse, KindItem } from "./types.ts";
import { CHART_COUNTRIES, DEFAULT_CHART_COUNTRIES, parseChartCountries, parseChartCountriesEx } from "./charts.ts";
import { MusicCatalog, CHART_MEMBERS } from "./catalog.ts";
import { KVCache, readSettings } from "./kv.ts";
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
function chartHost(opts: { failing?: Set<number>; fetchMs?: number } = {}) {
  const kvMap = new Map<string, string>();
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
          if (opts.failing?.has(id)) return { status: 500, body: "" };
          const data = Array.from({ length: 100 }, (_, i) => {
            const n = i < 5 ? 900000 + i : id * 1000 + i;
            return { id: n, title: `Song ${n}`, duration: 200, isrc: `USAAA${String(2600000 + (n % 100000)).padStart(7, "0")}`, artist: { id: n + 7, name: `Artist ${n}` }, album: { id: n + 3, title: `Album ${n}`, cover_xl: "https://cdn.test/a.jpg" } };
          });
          return { status: 200, body: JSON.stringify({ id, title: `Chart ${id}`, description: "d", nb_tracks: 100, fans: 1000, picture_xl: "https://cdn.test/p.jpg", creator: { name: "Deezer Charts" }, tracks: { data } }) };
        }
        if (req.url.includes("/chart/0/playlists")) {
          return { status: 200, body: JSON.stringify({ data: [{ id: 3155776842, title: "Top Worldwide" }, { id: 777, title: "Editorial" }] }) };
        }
        return { status: 404, body: "" };
      },
    },
    settings: { get: () => ({}) },
    sources: { resolve: () => ({ candidates: [] }) },
  } as unknown as HostEnv;
  const logs: string[] = [];
  const make = (chartCountries: string) => {
    const cache = new KVCache(env);
    const settings = { ...readSettings(env, {}), chartCountries };
    return new MusicCatalog(env, cache, new DeezerClient(env, cache), new MusicBrainzClient(env, cache), settings);
  };
  const bucket = () => `v6-${Math.floor(now / (6 * 3600_000))}`;
  return { env, kvMap, fetched, logs, make, bucket, advance: (ms: number) => { now += ms; } };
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
  // Said once; and an unchanged setting deletes nothing.
  assert.deepEqual(after.changes(bucket).deletes, []);
  assert.deepEqual(h.make("France").changes(bucket).deletes, []);
  // "none" removes the rest of the country charts, but not the worldwide picks.
  assert.deepEqual(h.make("none").changes(bucket).deletes, ["pl-1109890291"]);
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
  const keys = [...h.kvMap.keys()].filter((k) => k.startsWith("dz:plfresh:"));
  assert.equal(keys.length, 69 + 1);
  for (const k of keys) assert.equal(kvKeyClass(k), 2);
  assert.equal(kvKeyClass("playlists_cursor"), 1);
  assert.equal(kvKeyClass("kv:charts_offered:v1"), -1);
  const bytes = keys.reduce((n, k) => n + h.kvMap.get(k)!.length + 256, 0);
  console.log(`chart cache: ${keys.length} entries, ${bytes} bytes (${Math.round(bytes / keys.length)} per entry)`);
  assert.ok(bytes / keys.length < 40_000);
});
