import test from "node:test";
import assert from "node:assert/strict";
import type { CanonicalAlbum } from "./types.ts";
import { leadCollaboration, versionWordFamily } from "./normalize.ts";
import { matchAlbumReleaseFiles, matchTracksInRelease } from "./resolver.ts";

type TrackSpec = string | { title: string; artist?: string; featured?: string[] };

function albumOf(artist: string, title: string, tracks: TrackSpec[], extra: Partial<CanonicalAlbum> = {}): CanonicalAlbum {
  return {
    id: "al-1",
    deezerAlbumId: 1,
    artistId: "ar-1",
    deezerArtistId: 1,
    artistName: artist,
    title,
    releaseDate: "2025-01-01",
    year: 2025,
    releaseType: "album",
    genres: [],
    label: "",
    fans: 1,
    durationSec: 180 * tracks.length,
    trackCount: tracks.length,
    discCount: 1,
    coverXL: "",
    coverBig: "",
    curation: [],
    tracks: tracks.map((t, i) => {
      const s = typeof t === "string" ? { title: t } : t;
      return {
        id: `tr-${i + 1}`,
        deezerTrackId: i + 1,
        title: s.title,
        disc: 1,
        trackNumber: i + 1,
        durationSec: 180,
        explicit: false,
        artistName: (s as { artist?: string }).artist ?? artist,
        ...((s as { featured?: string[] }).featured ? { featuredArtists: (s as { featured?: string[] }).featured } : {}),
      };
    }),
    ...extra,
  };
}

const filesOf = (names: string[]) => names.map((path, index) => ({ index, path, size: 25_000_000 }));

/** Which tracks (ids) each matcher maps to a file, for a release. */
function fallbackIds(album: CanonicalAlbum, release: string, names: string[]): string[] {
  const m = matchAlbumReleaseFiles(album, release, filesOf(names), "flac_preferred");
  return m.matched ? Object.keys(m.tracks).sort() : [];
}
function titleIds(album: CanonicalAlbum, release: string, names: string[]): string[] {
  const m = matchTracksInRelease(album, release, filesOf(names), "flac_preferred");
  return m.matched ? Object.keys(m.tracks).sort() : [];
}
/** Both matchers on a one-track album: whether each maps the lone file. */
function both(album: CanonicalAlbum, release: string, name: string): { fallback: boolean; title: boolean } {
  return { fallback: fallbackIds(album, release, [name]).length > 0, title: titleIds(album, release, [name]).length > 0 };
}

const ordinary = () => albumOf("Alex Warren", "Ordinary", ["Ordinary"]);
const ORD_REL = "Alex Warren - Ordinary (2025) [FLAC]";

test("another artist, cover or version of the wanted song is refused by both matchers", () => {
  const refused = [
    "Someone Else - Ordinary.flac",
    "01 - Someone Else - Ordinary.flac",
    "01 - Karaoke Hits - Ordinary.flac",
    "01 - Ordinary (Tribute to Alex Warren).flac",
    "01 - Ordinary (Originally Performed By Alex Warren).flac",
    "01 - Ordinary (Performed By Someone).flac",
    "01 - Ordinary (In the Style of Alex Warren).flac",
    "01 - Ordinary - Cover.flac",
    "01 - Alex Warren - Ordinary (8D Audio).flac",
    "01 - Alex Warren - Ordinary (Reverb).flac",
    "01 - Alex Warren - Ordinary Live.flac",
    "01 - Alex Warren - Ordinary Remix.flac",
    "01 - Alex Warren x Someone - Ordinary.flac",
  ];
  for (const name of refused) {
    const r = both(ordinary(), ORD_REL, name);
    assert.deepEqual(r, { fallback: false, title: false }, `refused: ${name} -> ${JSON.stringify(r)}`);
  }
});

test("a file with no lead, or led by the artist, is mapped by both matchers", () => {
  for (const name of ["01 - Ordinary.flac", "01. Ordinary.flac", "Ordinary.flac", "01 - Alex Warren - Ordinary.flac"]) {
    const r = both(ordinary(), ORD_REL, name);
    assert.deepEqual(r, { fallback: true, title: true }, `kept: ${name} -> ${JSON.stringify(r)}`);
  }
});

test("whole-album fallback refuses a whole album by a cover band", () => {
  const album = albumOf("Dua Lipa", "Future Nostalgia", ["Levitating", "Physical", "Pretty Please"]);
  const rel = "Dua Lipa - Future Nostalgia [FLAC]";
  assert.deepEqual(fallbackIds(album, rel, ["01 - Cover Band - Levitating.flac", "02 - Cover Band - Physical.flac", "03 - Cover Band - Pretty Please.flac"]), []);
  assert.deepEqual(titleIds(album, rel, ["01 - Cover Band - Levitating.flac", "02 - Cover Band - Physical.flac", "03 - Cover Band - Pretty Please.flac"]), []);
  const own = ["01 - Dua Lipa - Levitating.flac", "02 - Dua Lipa - Physical.flac", "03 - Dua Lipa - Pretty Please.flac"];
  assert.deepEqual(fallbackIds(album, rel, own), ["tr-1", "tr-2", "tr-3"]);
});

test("a Various Artists album: the file's lead must be the track's artist", () => {
  const va = albumOf("Various Artists", "Hits 2025", [{ title: "Ordinary", artist: "Alex Warren" }]);
  const rel = "Various Artists - Hits 2025 [FLAC]";
  assert.deepEqual(fallbackIds(va, rel, ["01 - Someone Else - Ordinary.flac"]), []);
  assert.deepEqual(titleIds(va, rel, ["01 - Someone Else - Ordinary.flac"]), []);
  assert.deepEqual(fallbackIds(va, rel, ["01 - Alex Warren - Ordinary.flac"]), ["tr-1"]);
  assert.deepEqual(titleIds(va, rel, ["01 - Alex Warren - Ordinary.flac"]), ["tr-1"]);
});

test("wanted titles that hold version words map to their own files", () => {
  const cases: Array<[string, string, string, boolean?]> = [
    ["Live Forever", "Oasis", "01 - Oasis - Live Forever.flac"],
    ["Demons", "Imagine Dragons", "01 - Imagine Dragons - Demons.flac"],
    ["Remix to Ignition (feat. Ludacris)", "Fabolous", "01 - Fabolous - Remix to Ignition.flac"],
    ["Take Me Out", "Franz Ferdinand", "01 - Franz Ferdinand - Take Me Out.flac"],
    ["Cover Me Up", "Jason Isbell", "01 - Jason Isbell - Cover Me Up.flac"],
    ["Live and Let Die", "Paul McCartney", "01 - Paul McCartney - Live and Let Die.flac"],
    ["Tribute", "Tenacious D", "01 - Tenacious D - Tribute.flac"],
    ["Tribute", "Tenacious D", "01 - Tribute.flac"],
    ["Song (Live)", "A", "01 - A - Song (Live).flac"],
    ["Song (Acoustic Version)", "A", "01 - A - Song (Acoustic).flac", true],
    ["Song (Radio Edit)", "A", "01 - A - Song (Radio Edit).flac"],
    ["Song (Radio Edit)", "A", "01 - A - Song (Edit).flac", true],
  ];
  for (const [title, artist, file, looseForm] of cases) {
    const album = albumOf(artist, title, [title]);
    const rel = `${artist} - ${title} (2025) [FLAC]`;
    const r = both(album, rel, file);
    assert.equal(r.fallback, true, `fallback keeps ${title} / ${file}`);
    // Only the whole-album fallback takes a shorter note form; the title matcher wants the note as written.
    if (looseForm) assert.equal(r.title, false, `title matcher keeps its exact-note rule for ${title} / ${file}`);
    else assert.equal(r.title, true, `title matcher keeps ${title} / ${file}`);
  }
});

test("joiners inside an artist's own name are accepted as leads", () => {
  for (const artist of ["Florence + the Machine", "Simon & Garfunkel", "Earth, Wind & Fire", "Lil Nas X", "Tyler, the Creator", "Hall & Oates"]) {
    const album = albumOf(artist, "Song", ["Song"]);
    const r = both(album, `${artist} - Song (2025) [FLAC]`, `01 - ${artist} - Song.flac`);
    assert.deepEqual(r, { fallback: true, title: true }, artist);
  }
});

test("a guest of the track is accepted in the lead, a mashup is not", () => {
  const withFeatured = albumOf("Kygo", "It Ain't Me", [{ title: "It Ain't Me", featured: ["Selena Gomez"] }]);
  assert.deepEqual(both(withFeatured, "Kygo - It Ain't Me [FLAC]", "01 - Kygo x Selena Gomez - It Ain't Me.flac"), { fallback: true, title: true });
  const inTitle = albumOf("Kygo", "It Ain't Me (with Selena Gomez)", ["It Ain't Me (with Selena Gomez)"]);
  assert.deepEqual(both(inTitle, "Kygo - It Ain't Me [FLAC]", "01 - Kygo x Selena Gomez - It Ain't Me.flac"), { fallback: true, title: true });
  const chappell = albumOf("Chappell Roan", "Pink Pony Club", ["Pink Pony Club"]);
  assert.deepEqual(both(chappell, "Chappell Roan - Pink Pony Club [FLAC]", "01 - Chappell Roan x Olivia Rodrigo - Pink Pony Club.flac"), { fallback: false, title: false });
  // Known and deliberate: only Kygo credited, no guest named: cannot be told from a mashup.
  const plain = albumOf("Kygo", "It Ain't Me", ["It Ain't Me"]);
  assert.deepEqual(both(plain, "Kygo - It Ain't Me [FLAC]", "01 - Kygo x Selena Gomez - It Ain't Me.flac"), { fallback: false, title: false });
});

test("version words are compared by family: Remixed / Remixes / Remix", () => {
  assert.equal(versionWordFamily("remixed"), versionWordFamily("remix"));
  assert.equal(versionWordFamily("remixes"), versionWordFamily("remix"));
  for (const wanted of ["Song (Remixed)", "Song (Remixes)", "Song (Remix)"]) {
    for (const file of ["01 - A - Song (Remix).flac", "01 - A - Song (Remixed).flac"]) {
      const album = albumOf("A", wanted, [wanted]);
      const r = both(album, "A - Song [FLAC]", file);
      assert.deepEqual(r, { fallback: true, title: true }, `${wanted} / ${file}`);
    }
  }
  // A real difference still refuses.
  const album = albumOf("A", "Song (Remix)", ["Song (Remix)"]);
  assert.deepEqual(both(album, "A - Song [FLAC]", "01 - A - Song (Live).flac"), { fallback: false, title: false });
});

test("a lead of 'Lil Nas X x Jack Harlow' splits at the joiner, not at the artist's own X", () => {
  assert.deepEqual(leadCollaboration(["Lil Nas X x Jack Harlow"]), ["Lil Nas X", "Jack Harlow"]);
  assert.deepEqual(leadCollaboration(["Lil Nas X vs Jack Harlow"]), ["Lil Nas X", "Jack Harlow"]);
  assert.deepEqual(leadCollaboration(["Kygo x Selena Gomez"]), ["Kygo", "Selena Gomez"]);
  assert.equal(leadCollaboration(["Lil Nas X"]), null);
  const album = albumOf("Lil Nas X", "Industry Baby", ["Industry Baby"]);
  assert.deepEqual(both(album, "Lil Nas X - Industry Baby [FLAC]", "01 - Lil Nas X x Jack Harlow - Industry Baby.flac"), { fallback: false, title: false });
  assert.deepEqual(both(album, "Lil Nas X - Industry Baby [FLAC]", "01 - Lil Nas X - Industry Baby.flac"), { fallback: true, title: true });
});
