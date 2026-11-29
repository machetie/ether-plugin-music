import test from "node:test";
import assert from "node:assert/strict";
import type { CanonicalAlbum, HostEnv } from "./types.ts";
import { KVCache } from "./kv.ts";
import { DeezerClient } from "./deezer.ts";
import { MusicBrainzClient, musicBrainzUserAgent, setMusicBrainzClientVersion } from "./musicbrainz.ts";
import { MusicCatalog } from "./catalog.ts";
import { classifyReleaseType, computeAlbumOrderIndex } from "./normalize.ts";

const RG_ID = "48117b90-a16e-34ca-a514-19c702df1158";
const ARTIST_ID = "056e4f3e-d505-4dad-8ec1-d04f521cbb56";
const REL_ID = "11111111-aaaa-bbbb-cccc-222222222222";

type Req = { url: string; headers?: Record<string, string> };

function host(opts: { mb?: (n: number) => { status: number; body: string } } = {}) {
  const kv = new Map<string, string>();
  const reqs: Req[] = [];
  let now = 1_760_000_000_000;
  let mbCalls = 0;
  const env = {
    now: () => now,
    log: () => {},
    kv: {
      get: (k: string) => kv.get(k) ?? null,
      put: (k: string, v: string) => { kv.set(k, v); },
      delete: (k: string) => { kv.delete(k); },
      list: (p = "") => Array.from(kv.keys()).filter((k) => k.startsWith(p)),
    },
    http: {
      fetch: (req: Req) => {
        reqs.push(req);
        if (req.url.includes("musicbrainz.org/ws/2/release-group")) {
          mbCalls++;
          return (opts.mb || defaultMb)(mbCalls);
        }
        if (req.url.includes("/recording")) return { status: 200, body: JSON.stringify({ recordings: [] }) };
        if (req.url.includes("coverartarchive.org")) return { status: 404, body: "" };
        if (req.url.endsWith("/album/302127")) {
          return { status: 200, body: JSON.stringify({
            id: 302127, title: "Discovery", release_date: "2001-03-07", record_type: "album", nb_tracks: 1, duration: 320, fans: 1,
            cover_xl: "https://cdn.test/x.jpg", genres: { data: [] }, artist: { id: 27, name: "Daft Punk" },
            tracks: { data: [{ id: 1, title: "One More Time", duration: 320, rank: 1, explicit_lyrics: false, artist: { id: 27, name: "Daft Punk" } }] },
          }) };
        }
        return { status: 404, body: "" };
      },
    },
    settings: { get: () => ({}) },
    sources: { resolve: () => ({ candidates: [] }) },
  } as unknown as HostEnv;
  return { env, kv, reqs, advance: (ms: number) => { now += ms; }, mbCalls: () => mbCalls };
}

function defaultMb() {
  return { status: 200, body: JSON.stringify({ "release-groups": [{
    id: RG_ID, title: "Discovery", "primary-type": "Album", "secondary-types": ["Soundtrack"], "first-release-date": "1999-02-26",
    "artist-credit": [{ name: "Daft Punk", artist: { id: ARTIST_ID, name: "Daft Punk" } }],
    releases: [{ id: "00000000-0000-0000-0000-000000000000", title: "Other", status: "Bootleg" }, { id: REL_ID, title: "Discovery", status: "Official" }],
  }] }) };
}

function catalogOf(h: ReturnType<typeof host>, enrich = true) {
  const cache = new KVCache(h.env);
  const settings = { qualityPreference: "flac_preferred", newznabCategories: "3000", videoQualityPreference: "uhd_preferred", concertNewznabCategories: "2000", curatedSize: "standard", enrichMusicBrainz: enrich, chartCountries: "none" } as never;
  return { cache, catalog: new MusicCatalog(h.env, cache, new DeezerClient(h.env, cache), new MusicBrainzClient(h.env, cache), settings) };
}

function plainAlbum(): CanonicalAlbum {
  return {
    id: "al-302127", deezerAlbumId: 302127, artistId: "ar-27", deezerArtistId: 27, artistName: "Daft Punk", title: "Discovery",
    releaseDate: "2001-03-07", year: 2001, releaseType: "album", genres: ["Electronic"], label: "", fans: 1, durationSec: 320,
    trackCount: 1, discCount: 1, coverXL: "x", coverBig: "x", curation: [],
    tracks: [{ id: "tr-1", deezerTrackId: 1, title: "One More Time", disc: 1, trackNumber: 1, durationSec: 320, explicit: false, artistName: "Daft Punk" }],
  };
}

test("mb 6: the entry point hands the plugin's real version to the User-Agent", async () => {
  const { PLUGIN_VERSION } = await import("./index.ts");
  assert.ok(musicBrainzUserAgent().startsWith(`EtherMusic/${PLUGIN_VERSION} (`), musicBrainzUserAgent());
});

test("mb 1: a 503 pause holds the interval gate, not only the windowed one", () => {
  const h = host({ mb: () => ({ status: 503, body: "" }) });
  const cache = new KVCache(h.env);
  const mb = new MusicBrainzClient(h.env, cache);
  assert.equal(mb.lookupReleaseGroupResult("Daft Punk", "Discovery").status, "busy");
  assert.equal(h.mbCalls(), 1);
  h.advance(1500); // past the 1.1 s interval, inside the 10 s pause
  assert.equal(mb.lookupReleaseGroupResult("Daft Punk", "Discovery").status, "busy");
  assert.equal(h.mbCalls(), 1, "no second request during the pause");
  h.advance(10_000);
  mb.lookupReleaseGroupResult("Daft Punk", "Discovery");
  assert.equal(h.mbCalls(), 2, "asked again once the pause is over");
});

test("mb 2: an album stored without MusicBrainz gets it when a caller that may ask loads it; browse never asks", () => {
  const h = host();
  const { cache, catalog } = catalogOf(h);
  cache.set("album_v2:al-302127", plainAlbum(), 7 * 86_400_000);
  const browse = catalog.loadCanonicalAlbumResult(302127, { allowMusicBrainz: false });
  assert.equal(browse.album?.releaseGroupMbid, undefined);
  assert.equal(h.mbCalls(), 0);
  const asked = catalog.loadCanonicalAlbumResult(302127, { allowMusicBrainz: true });
  assert.equal(asked.album?.releaseGroupMbid, RG_ID);
  assert.equal(asked.album?.artistMbid, ARTIST_ID);
  assert.equal(asked.album?.releaseMbid, REL_ID, "the official release named like the group");
  assert.equal(asked.album?.releaseType, "soundtrack");
  assert.equal(asked.album?.year, 1999);
  assert.equal(cache.get<CanonicalAlbum>("album_v2:al-302127")?.releaseGroupMbid, RG_ID, "stored");
  catalog.loadCanonicalAlbumResult(302127, { allowMusicBrainz: true });
  assert.equal(h.mbCalls(), 1, "not asked again once it has an answer");
});

test("mb 2: a busy gate is retried by the next caller; a real miss is remembered on the copy", () => {
  const h = host({ mb: (n) => (n === 1 ? { status: 503, body: "" } : { status: 200, body: JSON.stringify({ "release-groups": [] }) }) });
  const { cache, catalog } = catalogOf(h);
  cache.set("album_v2:al-302127", plainAlbum(), 7 * 86_400_000);
  catalog.loadCanonicalAlbumResult(302127, { allowMusicBrainz: true });
  assert.equal(cache.get<CanonicalAlbum>("album_v2:al-302127")?.mbChecked, undefined, "busy is no answer");
  h.advance(11_000);
  catalog.loadCanonicalAlbumResult(302127, { allowMusicBrainz: true });
  assert.equal(h.mbCalls(), 2);
  assert.equal(cache.get<CanonicalAlbum>("album_v2:al-302127")?.mbChecked, true);
  h.advance(11_000);
  catalog.loadCanonicalAlbumResult(302127, { allowMusicBrainz: true });
  assert.equal(h.mbCalls(), 2, "a miss is not asked again");
});

test("mb 2: with the setting off nothing is asked", () => {
  const h = host();
  const { cache, catalog } = catalogOf(h, false);
  cache.set("album_v2:al-302127", plainAlbum(), 7 * 86_400_000);
  catalog.loadCanonicalAlbumResult(302127, { allowMusicBrainz: true });
  assert.equal(h.mbCalls(), 0);
});

test("mb 3: the artist and release ids are kept and sent in the album item's fields", () => {
  const h = host();
  const { catalog } = catalogOf(h);
  const res = catalog.loadCanonicalAlbumResult(302127, { allowMusicBrainz: true });
  assert.equal(res.album?.artistMbid, ARTIST_ID);
  assert.equal(res.album?.releaseMbid, REL_ID);
  const item = catalog.buildAlbumItem(res.album!);
  assert.equal(item.fields?.artistMbid, ARTIST_ID);
  assert.equal(item.fields?.releaseMbid, REL_ID);
  assert.equal(item.fields?.releaseGroupMbid, RG_ID);
});

test("mb 4: the setting also switches off the ISRC lookup", () => {
  const off = host();
  assert.deepEqual(catalogOf(off, false).catalog.recordingReleases("USUM71000001"), { status: "failed" });
  assert.equal(off.reqs.length, 0, "no request");
  const on = host();
  assert.equal(catalogOf(on, true).catalog.recordingReleases("USUM71000001").status, "miss");
  assert.equal(on.reqs.length, 1);
});

test("mb 5: soundtrack, remix and the other secondary types are release types of their own", () => {
  assert.equal(classifyReleaseType("album", "Tron", "Album", ["Soundtrack"]), "soundtrack");
  assert.equal(classifyReleaseType("album", "X", "Album", ["Remix"]), "remix");
  assert.equal(classifyReleaseType("album", "X", "Album", ["DJ-mix"]), "remix");
  assert.equal(classifyReleaseType("album", "X", "Album", ["Demo"]), "other");
  assert.equal(classifyReleaseType("album", "X", "Album", ["Compilation", "Soundtrack"]), "compilation", "compilation still wins");
  assert.equal(classifyReleaseType("album", "X", "Album", ["Live"]), "live");
  assert.equal(classifyReleaseType("album", "X", "Album", []), "album");
  assert.ok(computeAlbumOrderIndex({ releaseType: "soundtrack", title: "Tron", fans: 1 }) > 300, "sorted after the studio albums");
  assert.ok(computeAlbumOrderIndex({ releaseType: "album", title: "Tron", fans: 1 }) < 100);
});

test("mb 6: the User-Agent carries the plugin's version", () => {
  setMusicBrainzClientVersion("9.8.7");
  assert.match(musicBrainzUserAgent(), /^EtherMusic\/9\.8\.7 \(/);
  const h = host();
  new MusicBrainzClient(h.env, new KVCache(h.env)).lookupReleaseGroupResult("Daft Punk", "Discovery");
  assert.match(String((h.reqs[0] as { headers?: Record<string, string> }).headers?.["User-Agent"]), /^EtherMusic\/9\.8\.7 /);
  setMusicBrainzClientVersion("0.0.0");
});
