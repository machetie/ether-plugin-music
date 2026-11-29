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

// ---- review fixes ----

test("numbering and format tags in front of a title are no lead (fallback)", () => {
  const foo = albumOf("Foo Band", "Great Record", ["Alpha Road", "Beta Road", "Gamma Road", "Delta Road"]);
  const rel = "Foo Band - Great Record (2025) [FLAC]";
  const titles = ["Alpha Road", "Beta Road", "Gamma Road", "Delta Road"];
  const all = ["tr-1", "tr-2", "tr-3", "tr-4"];
  const sets: Record<string, string[]> = {
    "D1T": titles.map((t, i) => `D1T0${i + 1} - ${t}.flac`),
    "vinyl": titles.map((t, i) => `${["A1", "A2", "B1", "B2"][i]} - ${t}.flac`),
    "WEB": titles.map((t, i) => `0${i + 1} - WEB - ${t}.flac`),
    "CD1": titles.map((t, i) => `CD1 - 0${i + 1} - ${t}.flac`),
    "1-01": titles.map((t, i) => `1-0${i + 1} - ${t}.flac`),
    "FLAC 24bit": titles.map((t, i) => `0${i + 1} - FLAC 24bit - ${t}.flac`),
  };
  for (const [k, names] of Object.entries(sets)) assert.deepEqual(fallbackIds(foo, rel, names), all, k);
  assert.deepEqual(fallbackIds(ordinary(), ORD_REL, ["D1T01 - Ordinary.flac"]), ["tr-1"]);
  // Still refused.
  for (const name of ["Someone Else - Ordinary.flac", "01 - Someone Else - Ordinary.flac", "01 - Karaoke Hits - Ordinary.flac", "D1T01 - Cover Band - Ordinary.flac"]) {
    assert.deepEqual(fallbackIds(ordinary(), ORD_REL, [name]), [], name);
  }
  // The title matcher is unchanged (it still reads "D1T01" as a lead and refuses the file).
  assert.deepEqual(titleIds(ordinary(), ORD_REL, ["D1T01 - Ordinary.flac"]), []);
});

test("trailing words: mono/stereo/bare radio are no version; licensed by the album", () => {
  const song = albumOf("Artist", "Song", ["Song"]);
  const rel = "Artist - Song (2025) [FLAC]";
  for (const f of ["01 - Artist - Song Mono.flac", "01 - Artist - Song Stereo.flac", "01 - Song Stereo.flac"]) assert.equal(both(song, rel, f).fallback, true, f);
  assert.equal(both(song, rel, "01 - Artist - Song (Mono).flac").fallback, false, "bracketed mono as before");
  const remixes = albumOf("Artist", "Remixes", ["Song"]);
  assert.equal(both(remixes, "Artist - Remixes [FLAC]", "01 - Artist - Song Mix.flac").fallback, true);
  const unplugged = albumOf("Nirvana", "MTV Unplugged in New York", ["About a Girl"]);
  assert.equal(both(unplugged, "Nirvana - MTV Unplugged in New York [FLAC]", "01 - Nirvana - About a Girl Acoustic.flac").fallback, true);
  const hello = albumOf("Foo", "Hello", ["Hello"]);
  assert.equal(both(hello, "Foo - Hello [FLAC]", "01 - Foo - Hello Radio.flac").fallback, true);
  assert.equal(both(hello, "Foo - Hello [FLAC]", "01 - Foo - Hello Radio Edit.flac").fallback, false);
  // Family compare stays strict between different mixes.
  const radioMix = albumOf("A", "Song (Radio Mix)", ["Song (Radio Mix)"]);
  assert.equal(both(radioMix, "A - Song [FLAC]", "01 - A - Song (Club Mix).flac").fallback, false);
  const rem = albumOf("A", "Song (Remixes)", ["Song (Remixes)"]);
  assert.equal(both(rem, "A - Song [FLAC]", "01 - A - Song (Remix).flac").fallback, true);
});

test("a live note without brackets after the whole wanted title is refused", () => {
  const song = albumOf("Artist", "Song", ["Song"]);
  const rel = "Artist - Song (2025) [FLAC]";
  for (const f of ["01 - Artist - Song live at wembley 1986.flac", "01 - Artist - Song Live in Paris.flac", "01 - Artist - Song live from the BBC.flac"]) {
    assert.equal(both(song, rel, f).fallback, false, f);
    assert.equal(both(song, rel, f).title, false, f);
  }
  for (const [title, artist] of [["Live and Let Die", "Wings"], ["Live Forever", "Oasis"], ["Saturday Night Live", "Foo"]]) {
    const a = albumOf(artist, title, [title]);
    assert.deepEqual(both(a, `${artist} - ${title} [FLAC]`, `01 - ${artist} - ${title}.flac`), { fallback: true, title: true }, title);
  }
  const liveAlbum = albumOf("Artist", "Live at Wembley", ["Song"]);
  assert.equal(both(liveAlbum, "Artist - Live at Wembley [FLAC]", "01 - Artist - Song live at wembley 1986.flac").fallback, true);
});

test("joiner split keeps X in a name and a capital X after the joiner", () => {
  assert.deepEqual(leadCollaboration(["Lil Nas X x Jack Harlow"]), ["Lil Nas X", "Jack Harlow"]);
  assert.deepEqual(leadCollaboration(["Mike Posner x X Ambassadors"]), ["Mike Posner", "X Ambassadors"]);
  assert.deepEqual(leadCollaboration(["A x X x B"]), ["A", "X", "B"]);
  assert.deepEqual(leadCollaboration(["A x X x B"]), ["A", "X", "B"]);
});

// ---- round 3 ----

const NON_LEAD_TAGS = [
  "Disc 1 Track 01", "24bit 96kHz", "16bit-44kHz", "16bit/44.1kHz", "96kHz", "Vol. 1", "Part 1", "Side B", "SACD", "DSD", "DVD",
  "Digital", "Bonus", "Deluxe", "Studio", "Single", "Album", "Stereo", "Mono", "Explicit", "Clean", "iTunes", "Qobuz", "Tidal",
  "Bandcamp", "Deezer", "Spotify", "320kbps", "Official Audio", "D1-01",
];

test("any numbering or format tag in front of the title is no lead (fallback)", () => {
  for (const tag of NON_LEAD_TAGS) {
    for (const name of [`${tag} - Ordinary.flac`, `01 - ${tag} - Ordinary.flac`]) {
      assert.deepEqual(fallbackIds(ordinary(), ORD_REL, [name]), ["tr-1"], name);
    }
  }
  const foo = albumOf("Foo Band", "Great Record", ["Alpha Road", "Beta Road", "Gamma Road", "Delta Road"]);
  const titles = ["Alpha Road", "Beta Road", "Gamma Road", "Delta Road"];
  for (const tag of ["24bit 96kHz", "Disc 1 Track 01", "SACD", "Deluxe", "Bonus", "Single", "Studio"]) {
    assert.deepEqual(
      fallbackIds(foo, "Foo Band - Great Record (2025) [FLAC]", titles.map((t, i) => `0${i + 1} - ${tag} - ${t}.flac`)),
      ["tr-1", "tr-2", "tr-3", "tr-4"],
      tag
    );
  }
  for (const name of ["Someone Else - Ordinary.flac", "Karaoke Hits - Ordinary.flac", "Cover Band - Ordinary.flac", "A1 - Someone Else - Ordinary.flac", "WEB - Someone Else - Ordinary.flac", "D1T01 - Cover Band - Ordinary.flac"]) {
    assert.deepEqual(fallbackIds(ordinary(), ORD_REL, [name]), [], name);
  }
});

test("an unbracketed trailing note gets the verdict the same note has in brackets", () => {
  const song = albumOf("A", "Song", ["Song"]);
  const rel = "A - Song (2025) [FLAC]";
  const same = (phrase: string) => {
    const bare = both(song, rel, `01 - A - Song ${phrase}.flac`).fallback;
    const bracketed = both(song, rel, `01 - A - Song (${phrase}).flac`).fallback;
    return { bare, bracketed };
  };
  for (const phrase of ["Album Version", "Original Version", "Standard Version", "Studio Version", "Single Version", "LP Version", "Concert Version", "Original Mix", "Radio Version", "Original Edit", "Album Edit"]) {
    const r = same(phrase);
    assert.equal(r.bare, r.bracketed, phrase);
  }
  for (const phrase of ["Album Version", "Original Version", "Standard Version", "Studio Version", "Single Version", "LP Version", "Concert Version"]) {
    assert.equal(both(song, rel, `01 - A - Song ${phrase}.flac`).fallback, true, phrase);
  }
  // Mastering and size notes: mapped, as on the base.
  for (const phrase of ["Stereo Mix", "Mono Mix", "7 Version"]) assert.equal(both(song, rel, `01 - A - Song ${phrase}.flac`).fallback, true, phrase);
  // Real versions are still refused.
  for (const phrase of ["Radio Version", "Club Mix", "Live", "Remix"]) assert.equal(both(song, rel, `01 - A - Song ${phrase}.flac`).fallback, false, phrase);
});

test("the artist plus an uncredited guest is a lead for every artist, including AC/DC, The 1975 and !!!", () => {
  const artists: Array<[string, string]> = [["AC/DC", "AC_DC"], ["AC/DC", "AC DC"], ["AC/DC", "ACDC"], ["The 1975", "The 1975"], ["!!!", "!!!"], ["Foo Band", "Foo Band"], ["Blink-182", "Blink-182"]];
  for (const [artist, written] of artists) {
    const album = albumOf(artist, "Some Song", ["Some Song"]);
    const rel = "Various - Some Song [FLAC]";
    for (const lead of [`${written} feat. Guest`, `${written} ft. Guest`, `${written} & Guest`, `${written}, Guest`, `${written} with Guest`, `${written} and Guest`, `${written} (feat. Guest)`]) {
      assert.deepEqual(fallbackIds(album, rel, [`01 - ${lead} - Some Song.flac`]), ["tr-1"], `${artist} / ${lead}`);
    }
    assert.deepEqual(fallbackIds(album, rel, [`01 - Somebody Else - Some Song.flac`]), [], artist);
  }
});

test("symbol spellings of the artist: P!nk / Pink, Ke$ha / Kesha, M.I.A. / MIA", () => {
  for (const [artist, written] of [["P!nk", "Pink"], ["Ke$ha", "Kesha"], ["M.I.A.", "MIA"]]) {
    const album = albumOf(artist, "Some Song", ["Some Song"]);
    assert.deepEqual(fallbackIds(album, "X - Some Song [FLAC]", [`01 - ${written} - Some Song.flac`]), ["tr-1"], artist);
    assert.deepEqual(fallbackIds(album, "X - Some Song [FLAC]", [`01 - Nobody - Some Song.flac`]), [], artist);
  }
  // Aliases stay refused.
  assert.deepEqual(fallbackIds(albumOf("Kanye West", "Some Song", ["Some Song"]), "X - Some Song [FLAC]", ["01 - Ye - Some Song.flac"]), []);
});

// ---- round 4 ----

test("round 4: an artist with a slash plus an uncredited guest is a lead (fallback)", () => {
  for (const [artist, album, written] of [["AC/DC", "Back in Black", "AC/DC"], ["Foo/Bar", "Some Record", "Foo/Bar"]]) {
    const a = albumOf(artist, album, ["Some Song"]);
    const rel = `${artist} - ${album} (2025) [FLAC]`;
    for (const name of [
      `01 - ${written} feat. Guest - Some Song.flac`, `01 - ${written} ft. Guest - Some Song.flac`, `01 - ${written} & Guest - Some Song.flac`,
      `01 - ${written}, Guest - Some Song.flac`, `01 - ${written} with Guest - Some Song.flac`, `01 - ${written} and Guest - Some Song.flac`,
      `01 - ${written} (feat. Guest) - Some Song.flac`, `${written} feat. Guest - Some Song.flac`, `01. ${written} feat. Guest - Some Song.flac`,
      `01 ${written} feat. Guest - Some Song.flac`, `01 - ${written} - Some Song.flac`, `01 - ${written.toLowerCase()} feat. Guest - Some Song.flac`,
    ]) {
      assert.deepEqual(fallbackIds(a, rel, [name]), ["tr-1"], `${artist}: ${name}`);
    }
    for (const name of ["01 - Other Band feat. Guest - Some Song.flac", "01 - Other Band - Some Song.flac"]) {
      assert.deepEqual(fallbackIds(a, rel, [name]), [], `${artist}: ${name}`);
    }
  }
  // A whole album of such names.
  const titles = ["Alpha Road", "Beta Sky", "Gamma Ray", "Delta Force"];
  const acdc = albumOf("AC/DC", "Back in Black", titles);
  assert.deepEqual(fallbackIds(acdc, "AC/DC - Back in Black (2025) [FLAC]", titles.map((t, i) => `0${i + 1} - AC/DC feat. Guest - ${t}.flac`)), ["tr-1", "tr-2", "tr-3", "tr-4"]);
});

test("round 4: a dashed standard label after the title is no lead (fallback)", () => {
  const song = albumOf("A", "Alb", ["Song"]);
  const rel = "A - Alb (2025) [FLAC]";
  for (const label of ["Single Version", "Album Version", "LP Version", "Stereo Mix", "Mono"]) {
    assert.deepEqual(fallbackIds(song, rel, [`01 - Song - ${label}.flac`]), ["tr-1"], label);
  }
  // With an artist in front the label is a note on the title, as before.
  assert.deepEqual(fallbackIds(song, rel, ["01 - A - Song - Single Version.flac"]), ["tr-1"]);
  assert.deepEqual(fallbackIds(song, rel, ["01 - A - Song - Stereo Mix.flac"]), []);
  for (const label of ["Live", "Remix", "Acoustic", "Instrumental", "Foo Remix", "Original Mix"]) {
    assert.deepEqual(fallbackIds(song, rel, [`01 - Song - ${label}.flac`]), [], label);
  }
  // Another artist's file stays refused, whatever follows.
  assert.deepEqual(fallbackIds(song, rel, ["01 - Other Band - Song - Single Version.flac"]), []);
});

test("round 4: source, format and side tags in front of the title are no lead (fallback)", () => {
  for (const tag of ["PBTHAL", "HDtracks", "12 inch", "7 inch", "45 RPM", "B"]) {
    for (const name of [`${tag} - Ordinary.flac`, `01 - ${tag} - Ordinary.flac`]) assert.deepEqual(fallbackIds(ordinary(), ORD_REL, [name]), ["tr-1"], name);
  }
  for (const tag of ["U2", "M83", "T2", "E-40", "2Pac", "50 Cent", "Someone Else"]) {
    for (const name of [`${tag} - Ordinary.flac`, `01 - ${tag} - Ordinary.flac`]) assert.deepEqual(fallbackIds(ordinary(), ORD_REL, [name]), [], name);
  }
});

test("round 4: an unbracketed 'performed by' / 'in the style of' note is refused like the bracketed one (fallback)", () => {
  for (const name of [
    "01 - Ordinary performed by Foo.flac", "01 - Ordinary in the style of Alex Warren.flac", "01 - Ordinary originally performed by Alex Warren.flac",
    "01 - Ordinary (performed by Foo).flac",
  ]) assert.deepEqual(fallbackIds(ordinary(), ORD_REL, [name]), [], name);
  assert.deepEqual(fallbackIds(ordinary(), ORD_REL, ["01 - Ordinary.flac"]), ["tr-1"]);
  // A track whose own title holds the phrase keeps its file.
  const own = albumOf("Foo", "Hits", ["Song in the Style of Elvis"]);
  assert.deepEqual(fallbackIds(own, "Foo - Hits [FLAC]", ["01 - Foo - Song in the Style of Elvis.flac"]), ["tr-1"]);
});

// ---- round 4, review fixes ----

test("round 4 review: a real folder is never glued onto the file name", () => {
  const a = albumOf("AC/DC", "Back in Black", ["Some Song"]);
  const rel = "AC/DC - Back in Black (2025) [FLAC]";
  for (const name of ["Rock/AC/DC Talk - Some Song.flac", "Music/AC/DC Talk - Some Song.flac", "Rock/AC/DC feat. Guest - Some Song.flac", "Music/Best of AC/DC Talk - Some Song.flac", "Music/Rock & AC/DC Talk - Some Song.flac", "Music/[AC/DC Talk - Some Song.flac"]) {
    assert.deepEqual(fallbackIds(a, rel, [name]), [], name);
  }
  // A whole release with one such file is refused.
  const titles = ["Alpha Road", "Beta Sky", "Gamma Ray", "Delta Force"];
  const album = albumOf("AC/DC", "Back in Black", titles);
  const names = titles.map((t, i) => `0${i + 1} - AC/DC - ${t}.flac`);
  names[2] = "Rock/AC/DC Talk - Gamma Ray.flac";
  assert.ok(!fallbackIds(album, rel, names).includes("tr-3"));
  // The nested form of the same name is handled like the flat one.
  const flat = fallbackIds(a, rel, ["01 - AC/DC feat. Guest - Some Song.flac"]);
  assert.deepEqual(flat, ["tr-1"]);
  assert.deepEqual(fallbackIds(a, rel, ["AC/DC - Back in Black/01 - AC/DC feat. Guest - Some Song.flac"]), flat);
  assert.deepEqual(fallbackIds(a, rel, ["AC/DC - Back in Black/01 - Other Band feat. Guest - Some Song.flac"]), []);
  // A slash name that is only a track's guest does not glue anything.
  const guest = albumOf("Foo", "Rec", [{ title: "Some Song", featured: ["Foo/Bar"] }]);
  assert.deepEqual(fallbackIds(guest, "Foo - Rec [FLAC]", ["Music/Foo/Bar Band - Some Song.flac"]), []);
});

test("round 4 review: only side letters A-D and sized inch/RPM tags are no lead", () => {
  for (const tag of ["M", "K", "Q", "RPM", "Inch", "Z", "E"]) {
    for (const name of [`${tag} - Ordinary.flac`, `01 - ${tag} - Ordinary.flac`]) assert.deepEqual(fallbackIds(ordinary(), ORD_REL, [name]), [], name);
  }
  for (const tag of ["A", "B", "C", "D", "12 inch", "7 inch", "45 RPM", "33 RPM"]) {
    for (const name of [`${tag} - Ordinary.flac`, `01 - ${tag} - Ordinary.flac`]) assert.deepEqual(fallbackIds(ordinary(), ORD_REL, [name]), ["tr-1"], name);
  }
});

test("round 4 review: a dashed label serves only a track whose title is what stands before it", () => {
  const ord = albumOf("A", "Alb", ["Ordinary"]);
  const rel = "A - Alb (2025) [FLAC]";
  assert.deepEqual(fallbackIds(ord, rel, ["01 - Ordinary - Single Version.flac"]), ["tr-1"]);
  assert.deepEqual(fallbackIds(ord, rel, ["01 - Ordinary People - Single Version.flac"]), []);
  assert.deepEqual(fallbackIds(ord, rel, ["01 - Other Song - Mono.flac"]), []);
});
