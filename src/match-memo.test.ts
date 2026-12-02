// Correctness guard for the matcher memoisation (normalizeTitleKey cache, prepared leads, hoisted regexes):
// a 32-track album against 32-46 file releases must match exactly as it did before the caches. The golden
// file was computed on the commit before the caches. Regenerate only on an intended behaviour change:
//   UPDATE_MATCH_GOLDEN=1 node --test --experimental-strip-types src/match-memo.test.ts
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import type { CanonicalAlbum } from "./types.ts";
import { matchAlbumReleaseFiles, matchTracksInRelease } from "./resolver.ts";

const D1 = ["London's Burning", "Safe European Home", "Know Your Rights", "(White Man) In Hammersmith Palais", "Janie Jones", "The Guns Of Brixton", "Complete Control", "Tommy Gun", "Clash City Rockers", "I Fought The Law", "White Riot", "Should I Stay Or Should I Go", "Rock The Casbah", "Train In Vain", "Bankrobber", "Career Opportunities"];
const D2 = ["London Calling", "Straight To Hell", "Hitsville U.K.", "The Magnificent Seven", "This Is Radio Clash", "Lost In The Supermarket", "Police On My Back", "Armagideon Time", "Spanish Bombs", "Charlie Don't Surf", "Rudie Can't Fail", "Stand By Me", "Brand New Cadillac", "Julie's Been Working For The Drug Squad", "Groovy Times", "Gates Of The West"];
const titles = [...D1, ...D2];

function albumOf(n: number): CanonicalAlbum {
  return {
    id: "al-1", deezerAlbumId: 1, artistId: "ar-1", deezerArtistId: 1, artistName: "The Clash", title: "Hits Back",
    releaseDate: "2013-01-01", year: 2013, releaseType: "compilation", genres: [], label: "", fans: 1, durationSec: 220 * n,
    trackCount: n, discCount: n > 16 ? 2 : 1, coverXL: "", coverBig: "", curation: [],
    tracks: titles.slice(0, n).map((t, i) => ({
      id: `tr-${i + 1}`, deezerTrackId: i + 1, title: t, disc: i < 16 ? 1 : 2, trackNumber: (i % 16) + 1, durationSec: 220, explicit: false, artistName: "The Clash",
    })),
  } as unknown as CanonicalAlbum;
}

const slug = (t: string) => t.toLowerCase().replace(/ /g, "_");
const pad = (n: number) => String(n).padStart(2, "0");
const JUNK = ["00-the_clash-hits_back-2cd-flac-2013-nbflac.nfo", "00-the_clash-hits_back-2cd-flac-2013-nbflac.sfv", "folder.jpg", "cover.jpg", "back.jpg", "disc1.m3u", "disc2.m3u", "a.par2", "b.par2", "c.par2", "d.par2", "e.vol00+01.par2", "f.vol01+02.par2", "g.log"];

function paths(kind: string, n: number): string[] {
  const tr = titles.slice(0, n);
  const out: string[] = [];
  if (kind === "scene-flac46") {
    tr.forEach((t, i) => out.push(`${i < 16 ? 1 : 2}${pad((i % 16) + 1)}-the_clash-${slug(t)}.flac`));
    out.push(...JUNK);
  } else if (kind === "folder-mp3") {
    tr.forEach((t, i) => out.push(`The Clash - Hits Back/CD${i < 16 ? 1 : 2}/${pad((i % 16) + 1)} ${t}.mp3`));
  } else if (kind === "folder-flac") {
    tr.forEach((t, i) => out.push(`${pad(i + 1)} - The Clash - ${t}.flac`));
  } else if (kind === "tricky") {
    // Live notes, another artist, other versions and accents next to the plain files.
    tr.forEach((t, i) => {
      const num = pad(i + 1);
      if (i % 8 === 1) out.push(`${num} - The Clash - ${t} Live at Shea Stadium 1982.flac`);
      else if (i % 8 === 3) out.push(`${num} - Joe Strummer - ${t}.flac`);
      else if (i % 8 === 5) out.push(`${num} - The Clash - ${t} (Remix).flac`);
      else if (i % 8 === 7) out.push(`${num} - The Clash - ${t.replace(/e/g, "é")}.flac`);
      else out.push(`${num} - The Clash - ${t}.flac`);
    });
  }
  return out;
}

const SCENARIOS: Array<[string, string, number, string]> = [
  ["scene-flac46 32", "The Clash - Hits Back (2013) FLAC", 32, "scene-flac46"],
  ["folder-mp3 32", "the clash - hits back [MP3]", 32, "folder-mp3"],
  ["folder-flac 32", "The Clash Hits Back [MP3]", 32, "folder-flac"],
  ["folder-flac 18", "Hits Back [FLAC]", 18, "folder-flac"],
  ["tricky 32", "The Clash - Hits Back [FLAC]", 32, "tricky"],
];

function run(): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [name, release, n, kind] of SCENARIOS) {
    const album = albumOf(n);
    const files = paths(kind, n).map((p, i) => ({
      path: p,
      size: /\.mp3$/.test(p) ? 8_000_000 : /\.flac$/.test(p) ? 28_000_000 : 5_000,
      index: i,
    }));
    out[name] = {
      byTitle: matchTracksInRelease(album, release, files as never, "flac_preferred"),
      whole: matchAlbumReleaseFiles(album, release, files as never, "flac_preferred"),
      // A second pass over the same input: warm caches must not change anything.
      wholeAgain: matchAlbumReleaseFiles(album, release, files as never, "flac_preferred"),
    };
  }
  return out;
}

const GOLDEN = new URL("./match-memo.golden.json", import.meta.url);

test("32-track album against 32-46 file releases matches as before the caches", () => {
  const got = JSON.parse(JSON.stringify(run()));
  if (process.env.UPDATE_MATCH_GOLDEN) writeFileSync(GOLDEN, JSON.stringify(got, null, 1) + "\n");
  const want = JSON.parse(readFileSync(GOLDEN, "utf8"));
  assert.deepEqual(got, want);
  for (const name of Object.keys(got)) {
    const r = got[name] as Record<string, unknown>;
    assert.deepEqual(r.wholeAgain, r.whole, `${name}: second pass differs`);
  }
});
