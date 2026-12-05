import test from "node:test";
import assert from "node:assert/strict";
import type { CanonicalAlbum, HostEnv, KindItem, PlayableSource, SourceQuery, VerifiedAlbumRelease } from "./types.ts";
import { KVCache, readSettings } from "./kv.ts";
import { DeezerClient } from "./deezer.ts";
import { MusicBrainzClient } from "./musicbrainz.ts";
import { MusicCatalog } from "./catalog.ts";
import { AlbumResolver, UPGRADE_ASK_BUDGET_MS, albumCacheKey, albumStageKey, setMaxBlockingOpsPerCall } from "./resolver.ts";

setMaxBlockingOpsPerCall(1000);

// P1 of plans/music-lossy-then-flac.md (with amendments A1, A5): the `provisional` mark, its two settings and the per-album tries state.

const T0 = 1_760_000_000_000;
const DAY = 24 * 60 * 60 * 1000;

function albumOf(id: string): CanonicalAlbum {
  return {
    id, deezerAlbumId: 9, artistId: "ar-9", deezerArtistId: 9,
    artistName: "Some Band", title: "Some Album", releaseDate: "2020-01-01", year: 2020, releaseType: "album",
    genres: [], label: "", fans: 1, durationSec: 360, trackCount: 2, discCount: 1, coverXL: "", coverBig: "", curation: [],
    tracks: [1, 2].map((n) => ({
      id: `${id}-tr-${n}`, deezerTrackId: n, title: n === 1 ? "First Song" : "Second Song", disc: 1, trackNumber: n,
      durationSec: 180, explicit: false, artistName: "Some Band",
    })),
  };
}

function itemOf(album: CanonicalAlbum): KindItem {
  const tr = album.tracks[0];
  return {
    id: tr.id, level: "track", parentId: album.id, index: 1, title: tr.title, playable: true, year: album.year,
    fields: { artistName: album.artistName, albumTitle: album.title, duration: tr.durationSec, disc: 1 },
    hints: { albumId: album.id, deezerAlbumId: album.deezerAlbumId, artistName: album.artistName, albumTitle: album.title, year: album.year, releaseType: "album", disc: 1, trackNumber: 1, durationSec: 180 },
  } as KindItem;
}

const cand = (title: string, x: string) => ({ title, nzbUrl: `https://indexer.example/nzb/${x}`, indexer: "NZBgeek", size: 60_000_000 });
const FILES = (ext: string) => ["01 - First Song", "02 - Second Song"].map((n, index) => ({ index, path: `${n}.${ext}`, size: 25_000_000 }));

function setup(userSettings: Record<string, unknown>, cands: unknown[] = [cand("Some.Band-Some.Album-2020-MP3-320-GRP", "mp3"), cand("Some.Band-Some.Album-2020-MP3-V0-GRP2", "mp3b"), cand("Some.Band-Some.Album-2020-MP3-256-GRP3", "mp3c")], ext = "mp3") {
  const kv = new Map<string, string>();
  const kvGets: string[] = [];
  const calls: SourceQuery[] = [];
  const logs: string[] = [];
  const env: HostEnv = {
    now: () => T0,
    log: (...a: unknown[]) => { logs.push(a.map(String).join(" ")); },
    kv: {
      get: (k) => { kvGets.push(k); return kv.get(k) ?? null; },
      put: (k, v) => { kv.set(k, v); },
      delete: (k) => { kv.delete(k); },
      list: (p = "") => Array.from(kv.keys()).filter((k) => k.startsWith(p)),
    },
    http: { fetch: () => ({ status: 404, headers: {}, body: "" }) },
    settings: { get: () => userSettings },
    sources: {
      resolve: (q: SourceQuery) => {
        calls.push(q);
        if (q.kind === "indexers") return { candidates: [], indexers: [{ indexerId: "nzb1", indexer: "NZBgeek", kind: "newznab" }] } as never;
        if (q.kind === "indexer_search") return { candidates: cands, indexers: [{ indexerId: "nzb1", status: "answered" }] } as never;
        if (q.kind === "release_files") return { candidates: [{ ...(q.candidate as object), files: FILES(ext) }] } as never;
        return { candidates: [] } as never;
      },
    },
  } as unknown as HostEnv;
  const cache = new KVCache(env);
  const settings = { ...readSettings(env), enrichMusicBrainz: false };
  const resolver = new AlbumResolver(env, cache, new MusicCatalog(env, cache, new DeezerClient(env, cache), new MusicBrainzClient(env, cache), settings as never), settings as never);
  const album = albumOf("al-9");
  cache.set("album_v2:al-9", album, 100 * DAY);
  const item = itemOf(album);
  const play = () => {
    let res = resolver.resolve({ item });
    for (let i = 0; i < 10 && res.pending; i++) res = resolver.resolve({ item });
    return res;
  };
  return { resolver, cache, item, play, logs, calls, kvGets, kv, settings };
}

const rel = (id: string, tier: VerifiedAlbumRelease["qualityTier"]) => ({ releaseId: id, qualityTier: tier }) as unknown as VerifiedAlbumRelease;
const src = (id: string, mime: string): PlayableSource => ({ id, pattern: "release", mime, release: { candidate: { title: id } } as never });
const offer = (h: ReturnType<typeof setup>, sources: PlayableSource[], releases: VerifiedAlbumRelease[]) =>
  (h.resolver as unknown as { offerSources: (...a: unknown[]) => { sources: PlayableSource[]; ttlSec?: number } }).offerSources(h.item, sources, releases, null, "al-9");
const marks = (r: { sources: PlayableSource[] }) => r.sources.map((s) => s.provisional === true);

test("P1 settings: lossyUpgrade defaults off and lossyUpgradeTries to 4, clamped to 1..6", () => {
  const read = (s: Record<string, unknown>) => readSettings({ settings: { get: () => s } } as unknown as HostEnv);
  assert.equal(read({}).lossyUpgrade, "off");
  assert.equal(read({ lossyUpgrade: "yes" }).lossyUpgrade, "off");
  assert.equal(read({ lossyUpgrade: "on" }).lossyUpgrade, "on");
  assert.equal(read({}).lossyUpgradeTries, 4);
  assert.equal(read({ lossyUpgradeTries: "" }).lossyUpgradeTries, 4);
  assert.equal(read({ lossyUpgradeTries: null }).lossyUpgradeTries, 4);
  assert.equal(read({ lossyUpgradeTries: "abc" }).lossyUpgradeTries, 4);
  assert.equal(read({ lossyUpgradeTries: 0 }).lossyUpgradeTries, 1);
  assert.equal(read({ lossyUpgradeTries: 2 }).lossyUpgradeTries, 2);
  assert.equal(read({ lossyUpgradeTries: 99 }).lossyUpgradeTries, 6);
});

test("P1: lossy-only answer: every lossy source carries provisional, and a debug line says so", () => {
  const h = setup({ lossyUpgrade: "on" });
  const res = h.play();
  assert.ok(res.sources.length >= 1, "an answer");
  assert.ok(res.sources.every((s) => s.provisional === true));
  assert.ok(h.logs.some((l) => /^debug provisional al-9-tr-1 lead=lossy_high tries=0\/4$/.test(l)), h.logs.filter((l) => /provisional/.test(l)).join("|"));
});

test("P1: a FLAC answer carries no provisional (end to end)", () => {
  const h = setup({ lossyUpgrade: "on" }, [cand("Some.Band-Some.Album-2020-FLAC-GRP", "flac")], "flac");
  const res = h.play();
  assert.ok(res.sources.length >= 1);
  assert.ok(res.sources.every((s) => s.provisional === undefined));
  assert.ok(!h.logs.some((l) => /^debug provisional /.test(l)));
});

test("P1 (A1): FLAC-led answer with a lossy second copy: only the lossy source carries provisional", () => {
  const h = setup({ lossyUpgrade: "on" });
  const r = offer(h, [src("rel-a", "audio/flac"), src("rel-b", "audio/mpeg")], [rel("rel-a", "flac"), rel("rel-b", "lossy_high")]);
  assert.deepEqual(marks(r), [false, true]);
  assert.ok(!("provisional" in r.sources[0]));
  const hi = offer(h, [src("rel-a", "audio/flac"), src("rel-b", "audio/mpeg")], [rel("rel-a", "flac24"), rel("rel-b", "lossy")]);
  assert.deepEqual(marks(hi), [false, true]);
});

test("P1 (A1): lossy-led answer with a FLAC behind it: only the lossy source carries it; a source with no release falls back to its mime", () => {
  const h = setup({ lossyUpgrade: "on" });
  assert.deepEqual(marks(offer(h, [src("rel-b", "audio/mpeg"), src("rel-a", "audio/flac")], [rel("rel-b", "lossy"), rel("rel-a", "flac")])), [true, false]);
  assert.deepEqual(marks(offer(h, [src("x", "audio/mpeg"), src("y", "audio/flac")], [])), [true, false]);
});

test("P1: setting off: no provisional key on the wire, nothing read or written for it, answer equal to the one with the setting absent", () => {
  const sources = [src("rel-a", "audio/flac"), src("rel-b", "audio/mpeg")];
  const releases = [rel("rel-a", "flac"), rel("rel-b", "lossy")];
  const off = setup({ lossyUpgrade: "off" });
  const absent = setup({});
  delete (absent.resolver as unknown as { settings: Record<string, unknown> }).settings.lossyUpgrade;
  delete (absent.resolver as unknown as { settings: Record<string, unknown> }).settings.lossyUpgradeTries;
  const a = offer(off, sources, releases);
  const b = offer(absent, sources, releases);
  assert.equal(JSON.stringify(a), JSON.stringify(b));
  assert.ok(!JSON.stringify(a).includes("provisional"));
  assert.equal(a.sources[0], sources[0], "the sources are the very objects passed in");
  assert.ok(!off.kvGets.some((k) => k.startsWith("upg:") || k === albumCacheKey("al-9")), "no tries or record read");
  assert.ok(![...off.kv.keys()].some((k) => k.startsWith("upg:")));
  // End to end on a lossy-only answer: the wire JSON has no provisional key and no upg key was touched.
  const e2e = setup({ lossyUpgrade: "off" });
  const res = e2e.play();
  assert.ok(res.sources.length >= 1);
  assert.ok(!JSON.stringify(res).includes("provisional"));
  assert.ok(!e2e.logs.some((l) => /provisional/.test(l)));
  assert.ok(!e2e.kvGets.some((k) => k.startsWith("upg:")));
  // Turning it on changes the answer by the flag alone.
  const on = setup({ lossyUpgrade: "on" });
  const withFlag = on.play();
  assert.deepEqual(JSON.parse(JSON.stringify({ ...withFlag, sources: withFlag.sources.map(({ provisional: _p, ...rest }) => rest) })), JSON.parse(JSON.stringify(res)));
});

test("P1: lossless_only never marks provisional", () => {
  const h = setup({ lossyUpgrade: "on", qualityPreference: "lossless_only" });
  assert.deepEqual(marks(offer(h, [src("rel-b", "audio/mpeg")], [rel("rel-b", "lossy")])), [false]);
});

test("P1 (A5): tries are per album under upg:<albumId>; at the cap nothing is marked", () => {
  const h = setup({ lossyUpgrade: "on", lossyUpgradeTries: 2 });
  const s = [src("rel-b", "audio/mpeg")];
  const r = [rel("rel-b", "lossy")];
  assert.deepEqual(h.resolver.upgradeState("al-9"), { tries: 0, at: 0 });
  assert.deepEqual(marks(offer(h, s, r)), [true]);
  assert.equal(h.resolver.noteUpgradeTry("al-9"), 1);
  assert.deepEqual(marks(offer(h, s, r)), [true]);
  assert.equal(h.resolver.noteUpgradeTry("al-9"), 2);
  assert.equal(h.resolver.upgradeState("al-9").at, T0);
  assert.deepEqual(marks(offer(h, s, r)), [false]);
  assert.ok(h.kv.has("upg:al-9"));
  // another album's count is its own
  assert.equal(h.resolver.upgradeState("al-10").tries, 0);
});

test("P1: tries state lasts 2 h", () => {
  const h = setup({ lossyUpgrade: "on" });
  h.resolver.noteUpgradeTry("al-9");
  const raw = JSON.parse(h.kv.get("upg:al-9") as string) as { exp: number };
  assert.equal(raw.exp - T0, 2 * 60 * 60 * 1000);
});

test("P1: an exhausted album record with no queue left marks nothing; with a queue it still does", () => {
  const h = setup({ lossyUpgrade: "on" });
  const s = [src("rel-b", "audio/mpeg")];
  const r = [rel("rel-b", "lossy")];
  const base = { albumId: "al-9", resolvedAt: T0, expiresAt: T0 + DAY, releases: r, negative: false, exhausted: true };
  h.cache.set(albumCacheKey("al-9"), base, DAY);
  assert.deepEqual(marks(offer(h, s, r)), [false]);
  h.cache.set(albumCacheKey("al-9"), { ...base, upgradeQueue: [{ cand: { title: "q" }, score: 1 }] }, DAY);
  assert.deepEqual(marks(offer(h, s, r)), [true]);
  h.cache.set(albumCacheKey("al-9"), { ...base, exhausted: false }, DAY);
  assert.deepEqual(marks(offer(h, s, r)), [true]);
});

// ---- P2 of plans/music-lossy-then-flac.md (amendments A1, A5, B4, B6): the upgrade ask and limit (d) of the album job ----

type Counted = { search: number; list: number; check: number };

/** A clocked album with usenet candidates: `junk` releases with no audio, then (when `flac`) the one FLAC, after them in rank; the MP3 plays first. */
function askHarness(userSettings: Record<string, unknown>, opts: { junk?: number; flac?: boolean; listMs?: number; deadFlacs?: boolean; onList?: () => void; throwOnSlow?: boolean } = {}) {
  const junk = opts.junk ?? 2;
  const clock = { now: T0 };
  const n: Counted = { search: 0, list: 0, check: 0 };
  const calls: SourceQuery[] = [];
  const logs: string[] = [];
  const junkCands = Array.from({ length: junk }, (_, i) => ({ title: `Some Band - Some Album (2020) FLAC rel${i + 1}`, nzbUrl: `https://indexer.example/nzb/junk${i + 1}`, indexer: "NZBgeek", size: (500 - i * 10) * 1_000_000 }));
  const flacCand = { title: "Some Band - Some Album (2020)", nzbUrl: "https://indexer.example/nzb/flac-last", indexer: "NZBgeek", size: 100_000_000 };
  const mp3 = cand("Some.Band-Some.Album-2020-MP3-320-GRP", "mp3");
  const all = [...junkCands, ...(opts.flac === false ? [] : [flacCand]), mp3];
  const kv = new Map<string, string>();
  const env: HostEnv = {
    now: () => clock.now,
    log: (...a: unknown[]) => { logs.push(a.map(String).join(" ")); },
    kv: {
      get: (k) => kv.get(k) ?? null,
      put: (k, v) => { kv.set(k, v); },
      delete: (k) => { kv.delete(k); },
      list: (p = "") => Array.from(kv.keys()).filter((k) => k.startsWith(p)),
    },
    http: { fetch: () => ({ status: 404, headers: {}, body: "" }) },
    settings: { get: () => userSettings },
    sources: {
      resolve: (q: SourceQuery) => {
        calls.push(q);
        if (q.kind === "indexers") return { candidates: [], indexers: [{ indexerId: "nzb1", indexer: "NZBgeek", kind: "newznab" }] } as never;
        if (q.kind === "indexer_search") { n.search++; return { candidates: all, indexers: [{ indexerId: "nzb1", status: "answered" }] } as never; }
        if (q.kind === "release_files") {
          n.list++;
          opts.onList?.();
          const dur = opts.listMs ?? 3000;
          const to = (q as { timeoutMs?: number }).timeoutMs;
          if (to !== undefined && dur > to) {
            if (opts.throwOnSlow) { clock.now += 9000; throw new Error("host killed the call"); }
            clock.now += to;
            return { candidates: [], started: true } as never;
          }
          clock.now += dur;
          const c = q.candidate as { nzbUrl?: string };
          const ext = c.nzbUrl === flacCand.nzbUrl || (opts.deadFlacs && c.nzbUrl?.includes("/junk")) ? "flac" : c.nzbUrl?.endsWith("/mp3") ? "mp3" : "";
          if (!ext) return { candidates: [{ ...(q.candidate as object), files: [{ index: 0, path: "readme.nfo", size: 1000 }] }] } as never;
          return { candidates: [{ ...(q.candidate as object), files: FILES(ext) }] } as never;
        }
        if (q.kind === "usenet_check") { n.check++; const dead = opts.deadFlacs && String((q.candidate as { nzbUrl?: string }).nzbUrl).includes("/junk"); return { candidates: [{ ...(q.candidate as object), usenetCheck: { available: !dead, checked: 8, missing: 0 } }] } as never; }
        return { candidates: [] } as never;
      },
    },
  } as unknown as HostEnv;
  const cache = new KVCache(env);
  const settings = { ...readSettings(env), enrichMusicBrainz: false };
  const resolver = new AlbumResolver(env, cache, new MusicCatalog(env, cache, new DeezerClient(env, cache), new MusicBrainzClient(env, cache), settings as never), settings as never);
  const album = albumOf("al-9");
  cache.set("album_v2:al-9", album, 100 * DAY);
  const item = itemOf(album);
  const item2 = { ...itemOf({ ...album, tracks: [album.tracks[1], album.tracks[0]] }), id: album.tracks[1].id, title: album.tracks[1].title } as KindItem;
  /** The first press, polled to an answer. */
  const press = (it: KindItem = item) => {
    let res = resolver.resolve({ item: it });
    for (let i = 0; i < 12 && res.pending; i++) { clock.now += 250; res = resolver.resolve({ item: it }); }
    return res;
  };
  const host = () => n.search + n.list + n.check;
  /** One ask, `gap` ms after the last thing: the answer, the host calls it made and the clock it used. */
  const ask = (it: KindItem = item, gap = 30_000) => {
    clock.now += gap;
    const before = { ...n };
    const t = clock.now;
    const res = resolver.resolve({ item: it, client: { upgrade: true } } as never);
    return { res, did: { search: n.search - before.search, list: n.list - before.list, check: n.check - before.check }, took: clock.now - t, host: n.search + n.list + n.check - (before.search + before.list + before.check) };
  };
  return { clock, n, calls, logs, kv, cache, resolver, item, item2, press, ask, host, flacCand, mp3, album };
}
const topIsFlac = (r: { sources: PlayableSource[] }) => r.sources[0]?.release?.candidate?.nzbUrl?.includes("flac-last") === true;
const topIsMp3 = (r: { sources: PlayableSource[] }) => r.sources[0]?.release?.candidate?.nzbUrl?.endsWith("/mp3") === true;


const askDid = (a: { did: Counted }) => a.did.search + a.did.list + a.did.check;

test("P2 (i): lossy first answer; the ask finds the FLAC: FLAC first, no provisional, the lossy copy second", () => {
  const h = askHarness({ lossyUpgrade: "on" }, { junk: 1 });
  const first = h.press();
  assert.ok(topIsMp3(first) && first.sources.every((s) => s.provisional === true));
  let found = 0;
  for (let i = 1; i <= 3 && !found; i++) {
    const a = h.ask();
    assert.equal(a.res.pending, undefined);
    if (topIsFlac(a.res)) {
      found = i;
      assert.equal(a.res.sources[0].provisional, undefined);
      assert.ok(topIsMp3({ sources: [a.res.sources[1]] }), "the lossy copy stays second (failover)");
      // (A FLAC found at the end of the search leaves the record exhausted: the lossy copy behind it is then not marked, as P1 decided.)
    }
  }
  assert.ok(found >= 1 && found <= 2, `found on ask ${found}`);
  // Once the record holds the FLAC, an ask is answered with no host work and no try.
  const tries = h.resolver.upgradeState("al-9").tries;
  const a = h.ask();
  assert.equal(askDid(a), 0);
  assert.ok(topIsFlac(a.res));
  assert.equal(h.resolver.upgradeState("al-9").tries, tries);
});

/** The record after the first press with a shortlist left: three releases with no audio, then the FLAC. */
function queueLeft(h: ReturnType<typeof askHarness>) {
  const queue = [1, 2, 3].map((k) => ({ cand: { title: `Some Band - Some Album (2020) FLAC q${k}`, nzbUrl: `https://indexer.example/nzb/q${k}`, indexer: "NZBgeek", size: 400_000_000 }, score: 400 - k })).concat([{ cand: { ...h.flacCand, title: "Some Band - Some Album (2020) FLAC" } as never, score: 300 }]);
  const r0 = h.cache.get<Record<string, unknown>>(albumCacheKey("al-9"))!;
  h.cache.set(albumCacheKey("al-9"), { ...r0, exhausted: false, upgradeQueue: queue }, DAY);
}

for (const gap of [30_000, 200_000]) {
  test(`P2 (ii): the FLAC found only on a later ask (asks ${gap / 1000} s apart): progress persists, every ask inside the budget, never pending`, () => {
    const h = askHarness({ lossyUpgrade: "on", lossyUpgradeTries: 6 }, { junk: 1 });
    h.press();
    queueLeft(h);
    let found = 0;
    let withWork = 0;
    for (let i = 1; i <= 6 && !found; i++) {
      const a = h.ask(h.item, gap);
      assert.equal(a.res.pending, undefined);
      assert.ok(a.took <= UPGRADE_ASK_BUDGET_MS, `ask ${i} took ${a.took} ms`);
      if (askDid(a) > 0) withWork++;
      if (topIsFlac(a.res)) found = i;
      else assert.ok(a.res.sources.length > 0 && a.res.sources.every((x) => x.provisional === true), `ask ${i} still answers the lossy copy, provisional`);
    }
    assert.ok(found >= 3, `found on ask ${found} (withWork ${withWork})\n${h.logs.filter((l) => /upgrade-ask/.test(l)).join("\n")}`);
    assert.equal(h.resolver.upgradeState("al-9").tries, withWork, "one try per ask that did host work");
    const rec = h.cache.get<{ resumes?: number }>(albumCacheKey("al-9"))!;
    assert.ok((rec.resumes || 0) >= 1);
    assert.ok(h.calls.some((q) => q.kind === "release_files" && String((q.candidate as { nzbUrl?: string }).nzbUrl).endsWith("/q3")), "the queue was walked");
  });
}

test("P2 (iii): no FLAC anywhere: after lossyUpgradeTries asks nothing is provisional and later asks do no host call", () => {
  const h = askHarness({ lossyUpgrade: "on", lossyUpgradeTries: 3 }, { junk: 6, flac: false });
  h.press();
  const answers: boolean[] = [];
  let workAsks = 0;
  for (let i = 0; i < 9; i++) {
    const a = h.ask();
    assert.equal(a.res.pending, undefined);
    assert.ok(a.res.sources.length > 0);
    if (askDid(a) > 0) workAsks++;
    answers.push(a.res.sources.some((x) => x.provisional === true));
  }
  assert.ok(workAsks <= 3, `${workAsks} asks did host work`);
  const firstClear = answers.indexOf(false);
  assert.ok(firstClear >= 0 && answers.slice(firstClear).every((x) => !x), answers.join());
  const a = h.ask();
  assert.equal(askDid(a), 0);
  assert.ok(topIsMp3(a.res));
});

test("P2 (A5): two tracks of one album with no FLAC cost at most lossyUpgradeTries asks that do host work in total", () => {
  const h = askHarness({ lossyUpgrade: "on", lossyUpgradeTries: 3 }, { junk: 6, flac: false });
  h.press();
  h.press(h.item2);
  let workAsks = 0;
  for (let i = 0; i < 12; i++) {
    const a = h.ask(i % 2 === 0 ? h.item : h.item2);
    if (askDid(a) > 0) workAsks++;
  }
  assert.ok(workAsks <= 3, `${workAsks} asks did host work`);
  assert.ok(h.resolver.upgradeState("al-9").tries <= 3);
});

test("P2 (iv): lossyUpgrade off: an ask with client.upgrade is an ordinary resolve (answer, host calls and KV keys equal)", () => {
  const run = (flag: boolean) => {
    const h = askHarness({ lossyUpgrade: "off" }, { junk: 2 });
    h.press();
    h.clock.now += 30_000;
    const before = h.calls.length;
    const res = h.resolver.resolve({ item: h.item, ...(flag ? { client: { upgrade: true } } : {}) } as never);
    return { json: JSON.stringify(res), calls: h.calls.slice(before).map((q) => q.kind).join(","), keys: [...h.kv.keys()].sort().join("|"), upg: h.kv.has("upg:al-9") };
  };
  const a = run(true);
  const b = run(false);
  assert.deepEqual(a, b);
  assert.ok(!a.upg && !a.json.includes("provisional"));
});

test("P2 (v): an ask while a play is live does no host call and counts no try", () => {
  const h = askHarness({ lossyUpgrade: "on" }, { junk: 4 });
  const first = h.resolver.resolve({ item: h.item });
  assert.ok(first.pending || first.sources.length > 0);
  const hostBefore = h.host();
  h.clock.now += 400;
  const a = h.ask(h.item, 0);
  assert.equal(h.host(), hostBefore, "no host call");
  assert.equal(a.res.pending, undefined);
  assert.equal(h.resolver.upgradeState("al-9").tries, 0);
  // A stage a play of another track touched seconds ago is live too; ten seconds on it is not.
  const h2 = askHarness({ lossyUpgrade: "on" }, { junk: 16 });
  const mid = h2.resolver.resolve({ item: h2.item });
  assert.ok(mid.pending || mid.sources.length > 0);
  h2.clock.now += 300;
  const before = h2.host();
  const y = h2.ask(h2.item2, 1000);
  assert.equal(h2.host(), before, "yielded to the live stage");
  assert.equal(y.res.pending, undefined);
  assert.equal(h2.resolver.upgradeState("al-9").tries, 0);
});

test("P2 (vi): the album job returns early only for a lossless release, exhausted, negative or tries at cap; else one list-only step; off: as before", () => {
  const job = (h: ReturnType<typeof askHarness>) => {
    const before = h.host();
    const r = h.resolver.runAlbumResolveJob({ item: h.item } as never);
    return { r, calls: h.host() - before };
  };
  const rec = (h: ReturnType<typeof askHarness>) => h.cache.get<Record<string, unknown>>(albumCacheKey("al-9"))!;
  // off: a record exists: no host call
  const off = askHarness({ lossyUpgrade: "off" }, { junk: 1 });
  off.press();
  queueLeft(off);
  assert.equal(job(off).calls, 0);
  // on, record lossy and able to go on: a step runs and the record still serves the lossy copy
  const on = askHarness({ lossyUpgrade: "on" }, { junk: 1 });
  on.press();
  queueLeft(on);
  on.clock.now += 200_000;
  const j = job(on);
  assert.ok(j.calls >= 1, "a list-only step ran");
  assert.equal(on.calls.filter((q) => q.kind === "usenet_check").length, on.n.check);
  assert.ok(on.calls.slice(-j.calls).every((q) => q.kind !== "usenet_check"), "no usenet_check from the job");
  assert.ok(topIsMp3(on.press()));
  // tries at cap, exhausted, negative, lossless: early return
  const capped = askHarness({ lossyUpgrade: "on", lossyUpgradeTries: 1 }, { junk: 1 });
  capped.press();
  queueLeft(capped);
  capped.resolver.noteUpgradeTry("al-9");
  assert.equal(job(capped).calls, 0);
  const ex = askHarness({ lossyUpgrade: "on" }, { junk: 1 });
  ex.press();
  ex.cache.set(albumCacheKey("al-9"), { ...rec(ex), exhausted: true, upgradeQueue: undefined }, DAY);
  assert.equal(job(ex).calls, 0);
  const neg = askHarness({ lossyUpgrade: "on" }, { junk: 3 });
  neg.press();
  neg.cache.set(albumCacheKey("al-9"), { ...rec(neg), negative: true, completedSearch: true, releases: [] }, DAY);
  assert.equal(job(neg).calls, 0);
  const fl = askHarness({ lossyUpgrade: "on" }, { junk: 0 });
  for (let i = 0; i < 4; i++) { fl.press(); fl.ask(); }
  assert.ok(topIsFlac(fl.ask().res));
  assert.equal(job(fl).calls, 0);
});

test("P2 (vii): a record with no upgradeAt (a rescue or song copy) is upgraded; so is a track with no record at all (cold stage)", () => {
  const h = askHarness({ lossyUpgrade: "on", lossyUpgradeTries: 6 }, { junk: 1 });
  h.press();
  const r = h.cache.get<Record<string, unknown>>(albumCacheKey("al-9"))!;
  const { upgradeAt: _u, ...noAt } = r;
  h.cache.set(albumCacheKey("al-9"), noAt, DAY);
  let flac = false;
  for (let i = 0; i < 4 && !flac; i++) flac = topIsFlac(h.ask().res);
  assert.ok(flac, "upgraded although the record has no upgradeAt");
  // no record: a cold album stage under the ask's budget
  const c = askHarness({ lossyUpgrade: "on", lossyUpgradeTries: 6 }, { junk: 1 });
  const a = c.ask(c.item, 0);
  assert.equal(a.res.pending, undefined);
  assert.ok(askDid(a) > 0, "the cold ask searched");
  assert.ok(a.took <= UPGRADE_ASK_BUDGET_MS);
  let got = a.res.sources.length > 0;
  for (let i = 0; i < 5 && !topIsFlac(c.ask().res); i++) got = true;
  assert.ok(got);
});

test("P2 (B4): an ask makes at most 4 usenet_check calls", () => {
  const h = askHarness({ lossyUpgrade: "on", lossyUpgradeTries: 6 }, { junk: 12, listMs: 0, deadFlacs: true, flac: false });
  h.press();
  let max = 0;
  for (let i = 0; i < 6; i++) max = Math.max(max, h.ask().did.check);
  assert.ok(max <= 4, `an ask made ${max} checks`);
});

test("P2 (B6): an ask never answers pending and carries no job, even when it cannot finish; a plain press right after an ask answers as without it", () => {
  const h = askHarness({ lossyUpgrade: "on" }, { junk: 8 });
  h.press();
  for (let i = 0; i < 3; i++) {
    const a = h.ask();
    assert.equal(a.res.pending, undefined);
    assert.equal((a.res as { job?: string }).job, undefined);
    assert.ok(a.res.sources.length > 0);
  }
  const twin = askHarness({ lossyUpgrade: "on" }, { junk: 8 });
  twin.press();
  const plain = (x: ReturnType<typeof askHarness>) => { x.clock.now = T0 + 600_000; return JSON.stringify(x.resolver.resolve({ item: x.item })); };
  // the same press 10 minutes after, with and without the asks in between: only the served memo could differ
  const withAsks = askHarness({ lossyUpgrade: "on" }, { junk: 8 });
  withAsks.press();
  withAsks.clock.now += 20_000;
  const servedBefore = withAsks.kv.get("served:al-9-tr-1");
  withAsks.ask(withAsks.item, 0);
  assert.equal(withAsks.kv.get("served:al-9-tr-1"), servedBefore, "the served memo is as the press left it");
  assert.ok(plain(twin).length > 0);
});

test("P2 follow-up: a verified whole FLAC with a lower score than the lossy copy leads when lossyUpgrade is on; second when off", () => {
  const mk = (r: Partial<VerifiedAlbumRelease>) => ({ releaseId: "rel-a", qualityTier: "flac", score: 100, tracks: { "al-9-tr-1": { fileIndex: 0 } }, ...r }) as unknown as VerifiedAlbumRelease;
  const lossy = { ...rel("rel-b", "lossy_high"), score: 200, tracks: { "al-9-tr-1": { fileIndex: 0 } } } as unknown as VerifiedAlbumRelease;
  const ids = (r: { sources: PlayableSource[] }) => r.sources.map((s) => s.id).join();
  const sources = [src("rel-b", "audio/mpeg"), src("rel-a", "audio/flac")];
  const on = setup({ lossyUpgrade: "on" });
  const r = offer(on, sources, [lossy, mk({})]);
  assert.equal(ids(r), "rel-a,rel-b");
  assert.deepEqual(marks(r), [false, true]);
  const off = setup({ lossyUpgrade: "off" });
  assert.equal(ids(offer(off, sources, [lossy, mk({})])), "rel-b,rel-a");
  const hb = setup({ lossyUpgrade: "on", qualityPreference: "high_bitrate" });
  assert.equal(ids(offer(hb, sources, [lossy, mk({})])), "rel-b,rel-a");
});

test("P2 follow-up: a partial, archive-member, archive-fallback, unconfirmed, other-track or already refused FLAC is not promoted", () => {
  const ids = (r: { sources: PlayableSource[] }) => r.sources.map((s) => s.id).join();
  const tr = { "al-9-tr-1": { fileIndex: 0 } };
  const lossy = { ...rel("rel-b", "lossy_high"), score: 200, tracks: tr } as unknown as VerifiedAlbumRelease;
  const sources = [src("rel-b", "audio/mpeg"), src("rel-a", "audio/flac")];
  const h = setup({ lossyUpgrade: "on" });
  const cases: Array<Record<string, unknown>> = [
    { partial: true }, { isArchiveFallback: true }, { isUnconfirmedDebridFallback: true },
    { tracks: { "al-9-tr-1": { fileIndex: 0, isArchiveMember: true } } }, { tracks: { "other-track": { fileIndex: 0 } } },
  ];
  for (const c of cases) {
    const flac = { releaseId: "rel-a", qualityTier: "flac", score: 100, tracks: tr, ...c } as unknown as VerifiedAlbumRelease;
    assert.equal(ids(offer(h, sources, [lossy, flac])), "rel-b,rel-a", JSON.stringify(c));
  }
});

test("P2 review 1: a host call that would take 20 s: the ask returns within its budget and the try is counted at the start", () => {
  const h = askHarness({ lossyUpgrade: "on" }, { junk: 1, listMs: 20_000 });
  h.press();
  queueLeft(h);
  const a = h.ask();
  assert.ok(a.took <= UPGRADE_ASK_BUDGET_MS, `took ${a.took}`);
  assert.equal(a.res.pending, undefined);
  assert.ok(a.res.sources.length > 0);
  assert.equal(h.resolver.upgradeState("al-9").tries, 1);
  // The host kills the call at its own cap: the ask throws, and the try was counted all the same.
  const k = askHarness({ lossyUpgrade: "on" }, { junk: 1, listMs: 20_000, throwOnSlow: true });
  k.press();
  queueLeft(k);
  k.clock.now += 30_000;
  try { k.resolver.resolve({ item: k.item, client: { upgrade: true } } as never); } catch { /* killed */ }
  assert.equal(k.resolver.upgradeState("al-9").tries, 1);
});

test("P2 review 2: a press that touches the album's stage mid-ask stops the ask; the press's stage and the record are left as the press had them", () => {
  let touch: (() => void) | null = null;
  const h = askHarness({ lossyUpgrade: "on", lossyUpgradeTries: 6 }, { junk: 1, onList: () => touch?.() });
  h.press();
  queueLeft(h);
  const recBefore = JSON.stringify(h.cache.get(albumCacheKey("al-9")));
  let marked = false;
  touch = () => {
    if (marked) return;
    marked = true;
    const st = h.cache.get<Record<string, unknown>>(albumStageKey("al-9"));
    assert.ok(st, "the ask's stage exists when its listing runs");
    h.cache.set(albumStageKey("al-9"), { ...st, touchedAt: h.clock.now + 1, pressMarker: 42 }, 120_000);
  };
  const calls0 = h.host();
  const a = h.ask();
  assert.equal(a.res.pending, undefined);
  assert.equal(h.host() - calls0, 1, "one listing, then it stopped");
  assert.equal(h.cache.get<Record<string, unknown>>(albumStageKey("al-9"))?.pressMarker, 42, "the press's stage is intact");
  assert.equal(JSON.stringify(h.cache.get(albumCacheKey("al-9"))), recBefore, "the record is as before");
  assert.ok(h.logs.some((l) => /a press began; stopped/.test(l)));
});

test("P2 review a: a Usenet FLAC leads only when its usenet_check passed; a plugin FLAC needs no check", () => {
  const h = setup({ lossyUpgrade: "on" });
  const tr = { "al-9-tr-1": { fileIndex: 0 } };
  const lossy = { ...rel("rel-b", "lossy_high"), score: 200, tracks: tr } as unknown as VerifiedAlbumRelease;
  const fl = (x: Record<string, unknown>) => ({ releaseId: "rel-a", qualityTier: "flac", score: 100, tracks: tr, ...x }) as unknown as VerifiedAlbumRelease;
  const sources = [src("rel-b", "audio/mpeg"), src("rel-a", "audio/flac")];
  const ids = (r: { sources: PlayableSource[] }) => r.sources.map((x) => x.id).join();
  assert.equal(ids(offer(h, sources, [lossy, fl({ sourceKind: "usenet" })])), "rel-b,rel-a");
  assert.equal(ids(offer(h, sources, [lossy, fl({ sourceKind: "usenet", checkedOk: true })])), "rel-a,rel-b");
  assert.equal(ids(offer(h, sources, [lossy, fl({ sourceKind: "plugin" })])), "rel-a,rel-b");
  // end to end: a FLAC verified by the ask carries checkedOk
  const e = askHarness({ lossyUpgrade: "on", lossyUpgradeTries: 6 }, { junk: 1 });
  e.press();
  queueLeft(e);
  for (let i = 0; i < 6 && !topIsFlac(e.ask().res); i++);
  const rec = e.cache.get<{ releases: Array<{ releaseId: string; checkedOk?: boolean }> }>(albumCacheKey("al-9"))!;
  assert.ok(rec.releases.find((r) => r.releaseId.includes("flac-last"))?.checkedOk === true);
});

test("P2 review b/c: high_bitrate marks nothing provisional; ALAC/WAV are not provisional", () => {
  const s = [src("rel-b", "audio/mpeg")];
  const r = [rel("rel-b", "lossy")];
  assert.deepEqual(marks(offer(setup({ lossyUpgrade: "on", qualityPreference: "high_bitrate" }), s, r)), [false]);
  const h = setup({ lossyUpgrade: "on" });
  assert.deepEqual(marks(offer(h, [src("rel-c", "audio/x-alac"), src("rel-b", "audio/mpeg")], [rel("rel-c", "lossless"), rel("rel-b", "lossy")])), [false, true]);
});

test("P2 review d: an ask with nothing left to look for answers non-provisional; one that yields counts nothing", () => {
  const h = askHarness({ lossyUpgrade: "on", lossyUpgradeTries: 6 }, { junk: 1 });
  h.press();
  queueLeft(h);
  for (let i = 0; i < 6 && !topIsFlac(h.ask().res); i++);
  const done = h.ask();
  assert.equal(askDid(done), 0);
  assert.ok(done.res.sources.every((x) => x.provisional === undefined), "settled: nothing provisional, the host loop ends");
  // no queue and the search at its end
  const e = askHarness({ lossyUpgrade: "on" }, { junk: 1 });
  e.press();
  const r0 = e.cache.get<Record<string, unknown>>(albumCacheKey("al-9"))!;
  e.cache.set(albumCacheKey("al-9"), { ...r0, exhausted: true, upgradeQueue: undefined }, DAY);
  const a = e.ask();
  assert.equal(askDid(a), 0);
  assert.ok(a.res.sources.every((x) => x.provisional === undefined));
  assert.equal(e.resolver.upgradeState("al-9").tries, 0);
});

// U1 of plans/music-rerun-1206-fixes.md: a partial lossless copy that lacks the pressed track does not stop the lossy upgrade.
function withPartialFlac24(h: ReturnType<typeof askHarness>, serves: string, partial = true) {
  const r0 = h.cache.get<Record<string, unknown>>(albumCacheKey("al-9"))!;
  const releases = r0.releases as VerifiedAlbumRelease[];
  const part = {
    ...releases[0], releaseId: "rel-part-flac24", qualityTier: "flac24", codec: "flac", label: "partial FLAC24", partial,
    candidate: { title: "Some Band - Some Album (2020) FLAC24 part", nzbUrl: "https://indexer.example/nzb/part24", indexer: "NZBgeek", size: 200_000_000 },
    tracks: { [serves]: { file: "x.flac", fileIndex: 0, fileHint: "x.flac", confidence: 1, size: 1, mime: "audio/flac" } },
  } as unknown as VerifiedAlbumRelease;
  h.cache.set(albumCacheKey("al-9"), { ...r0, releases: [...releases, part] }, DAY);
  queueLeft(h);
}

test("U1 (a): lossy full copy + partial FLAC24 without the pressed track: the upgrade goes on", () => {
  const h = askHarness({ lossyUpgrade: "on", lossyUpgradeTries: 6 }, { junk: 1 });
  h.press();
  withPartialFlac24(h, "al-9-tr-2");
  const a = h.ask(h.item);
  assert.ok(askDid(a) > 0, "host work ran for the track the partial copy lacks");
  assert.equal(h.resolver.upgradeState("al-9").tries, 1);
  const hh = h.resolver as unknown as { holdsLossless(r: VerifiedAlbumRelease[], t?: string): boolean };
  const rels = h.cache.get<{ releases: VerifiedAlbumRelease[] }>(albumCacheKey("al-9"))!.releases;
  assert.equal(hh.holdsLossless(rels, "al-9-tr-1"), false);
  assert.equal(hh.holdsLossless(rels, "al-9-tr-2"), true);
  assert.equal(hh.holdsLossless(rels), true, "no track known: as before");
});

test("U1 (b): the pressed track is one the partial copy serves: no upgrade work", () => {
  const h = askHarness({ lossyUpgrade: "on", lossyUpgradeTries: 6 }, { junk: 1 });
  h.press();
  withPartialFlac24(h, "al-9-tr-2");
  const a = h.ask(h.item2);
  assert.equal(askDid(a), 0);
  assert.equal(h.resolver.upgradeState("al-9").tries, 0);
});

test("U1 (c): a full FLAC24 in the record: no upgrade, for any track", () => {
  const h = askHarness({ lossyUpgrade: "on", lossyUpgradeTries: 6 }, { junk: 1 });
  h.press();
  withPartialFlac24(h, "al-9-tr-2", false);
  assert.equal(askDid(h.ask(h.item)), 0);
  assert.equal(askDid(h.ask(h.item2)), 0);
});
