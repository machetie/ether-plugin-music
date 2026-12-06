import type { ReleaseType } from "./types.ts";

/**
 * Fold diacritics, normalize unicode punctuation, and collapse whitespace.
 */
export function normalizeText(input: string): string {
  return String(input || "")
    .replace(/[Ææ]/g, "ae")
    .replace(/[Œœ]/g, "oe")
    .replace(/[Øø]/g, "o")
    .replace(/[ß]/g, "ss")
    .replace(/[Ðð]/g, "d")
    .replace(/[Þþ]/g, "th")
    .replace(/[Łł]/g, "l")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/['’`´]/g, "")
    .replace(/[&+]/g, " and ")
    .replace(/[^a-zA-Z0-9]+/g, " ")
    .trim()
    .toLowerCase();
}

/**
 * Strip common edition/remaster/parenthetical suffixes from album or track titles
 * so queries and comparisons match canonical studio editions cleanly.
 */
export function stripEditionSuffix(title: string): string {
  let out = String(title || "").trim();
  // Remove trailing bracketed/parenthesized edition tags (including ordinals like "20th Anniversary Edition").
  const editionPattern =
    /\s*[\(\[]\s*(?:(?:\d{1,2}(?:st|nd|rd|th)|\d{4})\s+)?(?:deluxe|super\s+deluxe|expanded|remaster(?:ed)?|anniversary|special|collector'?s?|bonus\s+track|explicit|clean|standard|limited|reissue|mono|stereo|digital|target|international|japanese|uk|us|complete|edition|version|legacy|ultimate|platinum|gold|archive|box\s*set|the\s+encore)[^\)\]]*[\)\]]\s*$/i;
  let prev = "";
  while (out !== prev) {
    prev = out;
    out = out.replace(editionPattern, "").trim();
  }
  // Remove "- Remastered 2011", ": 20th Anniversary Edition", or "- Deluxe Edition" trailing clauses.
  out = out
    .replace(/\s+(?:-|:)\s+(?:(?:\d{1,2}(?:st|nd|rd|th)|\d{4})\s+)?(?:remaster(?:ed)?|deluxe|super\s+deluxe|expanded|anniversary|special|bonus|explicit|clean|reissue|the\s+encore).*$/i, "")
    .trim();
  return out || String(title || "").trim();
}

/**
 * Strip "(feat. ...)" / "(ft. ...)" / "(with ...)" from track titles for matching against release filenames.
 */
export function stripFeaturing(title: string): string {
  return String(title || "")
    .replace(/\s*[\(\[]\s*(?:feat\.?|ft\.?|featuring|with)\s+[^\)\]]+[\)\]]/gi, "")
    .replace(/\s+(?:feat\.?|ft\.?|featuring)\s+.+$/i, "")
    .trim();
}

/**
 * Extract featured artist names from a track title like "Song (feat. Artist A & Artist B)".
 */
export function extractFeaturedFromTitle(title: string): string[] {
  const m = String(title || "").match(/[\(\[]\s*(?:feat\.?|ft\.?|featuring|with)\s+([^\)\]]+)[\)\]]/i);
  if (!m) return [];
  return m[1]
    .split(/\s*(?:,|&|\band\b|\bx\b)\s*/i)
    .map((s) => s.trim())
    .filter((s) => s.length > 0 && s.length <= 80);
}

/**
 * Tokenize normalized text into meaningful words.
 */
export function tokensOf(input: string): string[] {
  return normalizeText(input)
    .split(/\s+/)
    .filter((t) => t.length > 0);
}

/**
 * Dice / Jaccard hybrid token similarity in [0, 1], with exact-containment boost.
 */
export function textSimilarity(a: string, b: string): number {
  const na = normalizeText(a);
  const nb = normalizeText(b);
  return similarityOfNormalized(na, tokenSetOfNormalized(na), nb, tokenSetOfNormalized(nb));
}

/** The words of a text that normalizeText has already been through. */
export function tokenSetOfNormalized(norm: string): Set<string> {
  return new Set(norm.split(" ").filter((t) => t.length > 0));
}

/**
 * textSimilarity for texts already normalized and split: comparing every track with every file
 * of a release would otherwise normalize the same strings thousands of times.
 */
export function similarityOfNormalized(na: string, setA: Set<string>, nb: string, setB: Set<string>): number {
  if (!na || !nb) return 0;
  if (na === nb) return 1;
  if (setA.size === 0 || setB.size === 0) return 0;

  let inter = 0;
  for (const t of setA) {
    if (setB.has(t)) inter++;
  }
  const dice = (2 * inter) / (setA.size + setB.size);

  // Character-level Levenshtein ratio for short single-word titles.
  if (setA.size <= 2 && setB.size <= 2) {
    const lev = levenshteinRatio(na, nb);
    return Math.max(dice, lev);
  }
  return dice;
}

export function levenshteinRatio(a: string, b: string): number {
  const la = a.length;
  const lb = b.length;
  if (la === 0 && lb === 0) return 1;
  if (la === 0 || lb === 0) return 0;
  const prev = new Array<number>(lb + 1);
  const curr = new Array<number>(lb + 1);
  for (let j = 0; j <= lb; j++) prev[j] = j;
  for (let i = 1; i <= la; i++) {
    curr[0] = i;
    const ca = a.charCodeAt(i - 1);
    for (let j = 1; j <= lb; j++) {
      const cost = ca === b.charCodeAt(j - 1) ? 0 : 1;
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
    }
    for (let j = 0; j <= lb; j++) prev[j] = curr[j];
  }
  return 1 - prev[lb] / Math.max(la, lb);
}

/**
 * Parse a YYYY-MM-DD (or YYYY) release date into { year, unixSec }.
 */
export function parseReleaseDate(dateStr?: string): { year: number; unixSec: number } {
  const s = String(dateStr || "").trim();
  const m = s.match(/^(\d{4})(?:-(\d{2})(?:-(\d{2}))?)?/);
  if (!m) return { year: 0, unixSec: 0 };
  const year = Number(m[1]);
  const month = m[2] ? Math.max(1, Math.min(12, Number(m[2]))) : 1;
  const day = m[3] ? Math.max(1, Math.min(31, Number(m[3]))) : 1;
  if (!Number.isFinite(year) || year < 1900 || year > 2100) {
    return { year: 0, unixSec: 0 };
  }
  const ms = Date.UTC(year, month - 1, day);
  return { year, unixSec: Math.floor(ms / 1000) };
}

/**
 * Derive an enum decade label matching manifest.fields.decade.
 */
export function decadeOfYear(year: number): string {
  if (!year || year < 1960) return "Classic";
  if (year >= 2020) return "2020s";
  if (year >= 2010) return "2010s";
  if (year >= 2000) return "2000s";
  if (year >= 1990) return "1990s";
  if (year >= 1980) return "1980s";
  if (year >= 1970) return "1970s";
  return "1960s";
}

/**
 * Map a Deezer/MusicBrainz fan count or chart rank to a smooth [5.0, 9.9] rating
 * so Ether's built-in `sort: "rating"` genuinely ranks by popularity and chart status.
 */
export function popularityToRating(fans: number, chartBonus = 0): number {
  const safeFans = Math.max(0, Number(fans) || 0);
  // log10(1) = 0, log10(10_000) = 4, log10(1_000_000) = 6, log10(15_000_000) = 7.18
  const base = safeFans > 0 ? 5.0 + Math.min(4.2, (Math.log10(safeFans + 10) / 7.2) * 4.2) : 5.5;
  const total = Math.min(9.9, Math.max(5.0, base + chartBonus));
  return Math.round(total * 10) / 10;
}

/**
 * Format large fan counts cleanly for artist/album summaries (e.g. "5.2M fans").
 */
export function formatCount(n: number): string {
  if (!n || n <= 0) return "";
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1).replace(/\.0$/, "")}K`;
  return String(Math.round(n));
}

export function formatDuration(sec: number): string {
  const s = Math.max(0, Math.round(sec || 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const rem = s % 60;
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m ${rem < 10 ? "0" : ""}${rem}s`;
  return `${rem}s`;
}

/**
 * Canonicalize Deezer / MusicBrainz genre strings into clean, consistent library facets.
 */
export function canonicalizeGenre(raw?: string): string | null {
  const g = String(raw || "").trim().toLowerCase();
  if (!g || g === "all" || g === "various" || g === "music") return null;
  if (g.includes("hip hop") || g.includes("hip-hop") || g.includes("rap") || g.includes("trap")) return "Hip-Hop";
  if (g.includes("r&b") || g.includes("rnb") || g.includes("soul") || g.includes("funk") || g.includes("motown")) return "R&B & Soul";
  if (g.includes("electro") || g.includes("dance") || g.includes("house") || g.includes("techno") || g.includes("ambient") || g.includes("trance") || g.includes("dubstep") || g.includes("drum & bass") || g.includes("trip hop") || g.includes("idm")) return "Electronic";
  if (g.includes("indie") || g.includes("alternative") || g.includes("shoegaze") || g.includes("post-punk") || g.includes("grunge")) return "Indie & Alternative";
  if (g.includes("metal") || g.includes("hardcore") || g.includes("doom") || g.includes("thrash")) return "Metal";
  if (g.includes("punk") || g.includes("rock") || g.includes("classic rock") || g.includes("prog") || g.includes("psychedelic")) return "Rock";
  if (g.includes("jazz") || g.includes("bebop") || g.includes("swing") || g.includes("fusion") || g.includes("blues")) return "Jazz";
  if (g.includes("country") || g.includes("folk") || g.includes("americana") || g.includes("singer") || g.includes("bluegrass")) return "Country & Folk";
  if (g.includes("classical") || g.includes("orchestra") || g.includes("baroque") || g.includes("opera") || g.includes("chamber")) return "Classical";
  if (g.includes("latin") || g.includes("reggaeton") || g.includes("salsa") || g.includes("bossa") || g.includes("mpb")) return "Latin";
  if (g.includes("reggae") || g.includes("dub") || g.includes("ska") || g.includes("dancehall")) return "Reggae";
  if (g.includes("film") || g.includes("soundtrack") || g.includes("score") || g.includes("game") || g.includes("anime")) return "Soundtracks";
  if (g.includes("pop") || g.includes("chanson") || g.includes("k-pop") || g.includes("synthpop")) return "Pop";
  return null;
}

/**
 * Normalize Deezer record_type + MusicBrainz primary/secondary types into manifest enum.
 */
/** MusicBrainz secondary types that are neither a studio release nor one of the named kinds. */
const OTHER_SECONDARY_TYPES: ReadonlySet<string> = new Set(["spokenword", "interview", "audiobook", "audio drama", "demo", "mixtape/street", "broadcast", "field recording"]);

export function classifyReleaseType(
  recordType?: string,
  title?: string,
  mbPrimaryType?: string,
  mbSecondaryTypes?: string[]
): ReleaseType {
  const sec = (mbSecondaryTypes || []).map((s) => s.toLowerCase());
  const prim = String(mbPrimaryType || "").toLowerCase();
  const rt = String(recordType || "").toLowerCase();
  const t = String(title || "").toLowerCase();

  if (sec.includes("compilation")) return "compilation";
  if (sec.includes("live")) return "live";
  if (sec.includes("soundtrack")) return "soundtrack";
  if (sec.includes("remix") || sec.includes("dj-mix")) return "remix";
  if (sec.some((s) => OTHER_SECONDARY_TYPES.has(s))) return "other";
  if (rt === "compile" || rt === "compilation") return "compilation";
  if (/\b(?:greatest\s+hits|best\s+of|the\s+very\s+best|anthology|complete\s+collection|essential\s+collection|hits\s+collection|discography|platinum\s+collection|singles\s+collection)\b/i.test(t) || /:\s*the\s+singles\b/i.test(t)) {
    return "compilation";
  }
  if (
    /\b(?:live\s+at|live\s+in|live\s+from|live\s+trax|unplugged|in\s+concert|concert\b|at\s+the\s+bbc|bbc\s+sessions)\b/i.test(t) ||
    /^live\b/i.test(t) ||
    /\(\s*live\b/i.test(t)
  ) {
    return "live";
  }
  if (prim === "ep" || rt === "ep") return "ep";
  if (prim === "single" || rt === "single") return "single";
  return "album";
}

/**
 * Detect remix packs, B-side EPs, edited singles, and demo-only releases that
 * should never sort ahead of canonical studio albums on an artist page.
 */
export function isRemixOrBSideEdition(title: string): boolean {
  return /\b(?:remix(?:es)?|b[\s-]?sides?|singles\s+remixes|edited\s+version|alternative\s+demo|original\s+demo|demo\s+version)\b/i.test(
    String(title || "")
  );
}

/**
 * Detect tribute bands, lullaby/karaoke factories, and novelty cover acts so
 * authentic studio artists and albums aren't buried by tribute spam in search.
 */
export function isTributeOrNoveltyRelease(artistName: string, title = ""): boolean {
  const combined = `${artistName || ""} ${title || ""}`;
  return /\b(?:tribute|salute\s+to|in\s+the\s+style\s+of|originally\s+performed\s+by|karaoke|lullab(?:y|ies)|berceuses|tabata|music\s+box|8-?bit|piano\s+tribute|orchestral\s+ensemble|dcac\s+band)\b/i.test(
    combined
  );
}

/**
 * Detect derivative/novelty album variants (drumless, acapella, instrumental, commentary,
 * karaoke, sped-up, slowed, remix packs) that should not displace an artist's canonical studio albums.
 */
export function isDerivativeAlbumEdition(title: string): boolean {
  return /\b(?:drumless|a\s*capp?ella|instrumental(?:\s+(?:edition|version|album))?|commentary|track\s+by\s+track|karaoke|sped\s+up|slowed(?:\s*\+?\s*reverb)?|8-?bit|lullab(?:y|ies)|music\s+box|stems|singles\s+remixes|remixes\s*(?:&|and)\s*b[\s-]?sides?|frank\s*-\s*remixes)\b/i.test(
    String(title || "")
  );
}

/**
 * Detect reissue / anniversary / remaster / deluxe titles so classic-catalog reissues
 * don't crowd out genuinely new original releases in the New Releases shelf.
 */
export function isReissueEdition(title: string): boolean {
  return /\b(?:anniversary|reissue|remaster(?:ed)?|deluxe|super\s+deluxe|collector'?s?\s+edition|expanded\s+edition)\b/i.test(
    String(title || "")
  );
}

/**
 * Compute a deterministic, idempotent positive album sort index for Ether's child ordering
 * (ORDER BY idx ASC, sort_title ASC) so canonical studio albums ALWAYS sort ahead of
 * reissues/deluxe editions, EPs, live albums, compilations, and singles/remixes —
 * regardless of whether the album was synced via /browse, /changes, or /search.
 */
export function computeAlbumOrderIndex(
  album: { releaseType: ReleaseType; title: string; fans?: number }
): number {
  const remixOrBSide = isRemixOrBSideEdition(album.title);
  const reissue = isReissueEdition(album.title);
  let tierBase = 0;
  if (remixOrBSide || album.releaseType === "single" || album.releaseType === "remix" || album.releaseType === "other") {
    tierBase = 500;
  } else if (album.releaseType === "compilation" || album.releaseType === "soundtrack") {
    tierBase = 400;
  } else if (album.releaseType === "live") {
    tierBase = 300;
  } else if (album.releaseType === "ep") {
    tierBase = 200;
  } else if (reissue) {
    tierBase = 100;
  } else {
    tierBase = 0;
  }
  const fans = Math.max(0, Number(album.fans) || 0);
  // Higher fan count -> lower offset within [1..99] so popular albums lead their tier.
  const popOffset = Math.max(1, Math.round(99 - Math.min(98, Math.log10(fans + 10) * 14)));
  return tierBase + popOffset;
}

/**
 * Determine whether a candidate release name from an indexer looks like a compilation,
 * discography, box set, live bootleg, tribute, karaoke, or non-studio pack that must be
 * rejected when the requested item is a studio album.
 */
/**
 * "<cover phrase> <requested artist>": the requested artist is the one being covered ("Roberta Flack Sings The Beatles").
 * The artist must be word-bounded and what follows must read as the end of the artist: end of name, a separator
 * (" - ", "(", "[", ",", ":"), a year, a format tag, or a cover word (songbook, vol, hits, ...). "Sings Love Songs",
 * "Sings Queen of Soul", "Sings Yes Please" continue the title instead, so the artist is not the one covered.
 */
const COVER_TAIL_WORD_RE = /^(?:song\s*book|songs\s+of|vol(?:ume)?\b|(?:greatest\s+)?hits|classics|collection|tribute|flac|mp3|wav|lossless|cd|web|\d{3}\s*kbps|\d{2}\s*bit|remaster)/;
export function coversRequestedArtist(rel: string, artistName: string): boolean {
  const words = normalizeText(artistName).replace(/^the\s+/, "").split(/\s+/).filter(Boolean);
  if (!words.length || words.join("").length < 2) return false;
  const sep = "[^a-z0-9]+";
  const art = words.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join(sep);
  const re = new RegExp(`(?<![a-z0-9])(?:sings|plays|performs|songs?${sep}of|music${sep}of)${sep}(?:the${sep})?${art}(?![a-z0-9])`, "g");
  const low = String(rel).toLowerCase();
  for (let m = re.exec(low); m; m = re.exec(low)) {
    const rest = low.slice(m.index + m[0].length);
    if (/^\s*[-\u2013\u2014()\[\],:;]/.test(rest)) return true;
    const tail = rest.replace(/^[\s._]+/, "");
    if (tail === "" || /^(?:19|20)\d\d\b/.test(tail) || COVER_TAIL_WORD_RE.test(tail)) return true;
  }
  return false;
}
/** Names that are collections whatever else they carry. */
const HARD_DISCOGRAPHY_RE = /\b(?:discography|complete\s+studio\s+albums|complete\s+albums|studio\s+albums\s+collection|all\s+albums|\d{4}\s*-\s*\d{4}|va|various|top\s*\d+)\b/i;

export function isRejectedReleaseForRequest(
  releaseTitle: string,
  requestedAlbumTitle: string,
  requestedReleaseType: ReleaseType,
  // allowCompilations: the question is whether a release holds one song (or the library's
  // album is itself a various-artists one), so a compilation or soundtrack name is no reason.
  opts?: { allowCompilations?: boolean; /** The release name carries this album's artist and core title: an edition of it. */ sameAlbumEdition?: boolean; /** The requested artist: a cover phrase is a cover only when it names this artist. */ artistName?: string }
): { rejected: boolean; reason?: string } {
  const rel = String(releaseTitle || "");
  const reqNorm = normalizeText(requestedAlbumTitle);

  // Always reject obvious non-audio or wrong-media releases.
  if (/\b(?:bluray|blu-ray|bdrip|dvdrip|1080p|2160p|720p|x264|x265|hevc|audiobook|m4b|ebook|epub|pdf|karaoke|instrumental\s+version|midi|sheet\s+music|stems?\s+pack|acapella)\b/i.test(rel)) {
    return { rejected: true, reason: "non-album media or karaoke/instrumental" };
  }

  // Discography / multi-album packs always fail album-unit matching.
  if (/\b(?:discography|complete\s+studio\s+albums|complete\s+albums|studio\s+albums\s+collection|all\s+albums|box\s*set|\d+\s*cd\s*box|\b\d{4}\s*-\s*\d{4}\b)\b/i.test(rel)) {
    // Not when the requested album is itself such a set ("The Studio Album Collection 1977-1992").
    if (!/\b(?:box|complete|anthology|collection|discography|albums|(?:19|20)\d\d (?:19|20)\d\d)\b/i.test(reqNorm)) {
      // "Super Deluxe Edition (6 CD Box Set)" of the very album requested is an edition of it, not a
      // discography: unless it is a many-disc set, a various-artists pack or spans years.
      const editionBox = opts?.sameAlbumEdition && !HARD_DISCOGRAPHY_RE.test(rel) && !/\b\d{3,}\s*-?\s*cd\b/i.test(rel);
      if (!editionBox) return { rejected: true, reason: "discography or multi-album box set" };
    }
  }

  // When requesting a studio album/EP/single, reject compilations & greatest hits unless requested.
  // soundtrack, remix and other were "album" before MusicBrainz named them: they keep the studio rules, except that a
  // soundtrack may itself be a various-artists release.
  if (requestedReleaseType !== "compilation" && requestedReleaseType !== "live") {
    if (
      requestedReleaseType !== "soundtrack" &&
      !opts?.allowCompilations &&
      /\b(?:greatest\s+hits|best\s+of|the\s+very\s+best|anthology|compilation|various\s+artists|\bva\s+-|\bva\b|essential\s+collection|hits\s+collection|ultimate\s+collection|now\s+thats\s+what\s+i\s+call)\b/i.test(rel) &&
      !/\b(?:greatest\s+hits|best\s+of|anthology|compilation|essential|ultimate)\b/i.test(reqNorm)
    ) {
      return { rejected: true, reason: "compilation rejected for studio album request" };
    }
    if (
      (/\b(?:tribute\s+to|in\s+the\s+style\s+of|cover\s+version|piano\s+tribute|lullaby\s+renditions)\b/i.test(rel) &&
        !/\btribute\b/i.test(reqNorm)) ||
      // "Roberta Flack Sings The Beatles": the artist is named, but only as the one being covered.
      (!!opts?.artistName && coversRequestedArtist(rel, opts.artistName))
    ) {
      return { rejected: true, reason: "tribute or cover release" };
    }
    if (
      /\b(?:live\s+at|live\s+in|live\s+from|bootleg|soundboard|fm\s+broadcast|bbc\s+sessions)\b/i.test(rel) &&
      !/\b(?:live|unplugged|concert|sessions|bbc)\b/i.test(reqNorm)
    ) {
      return { rejected: true, reason: "live recording rejected for studio album request" };
    }
  }

  return { rejected: false };
}

const VERSION_REMIX_RE = /\b(?:remix(?:es|ed)?|rmx|dj mix|club mix|extended mix|dub mix|vip mix)\b/;
const VERSION_LIVE_RE = /\b(?:live|in concert|unplugged|bootleg|soundboard|broadcast)\b/;
// Alternate mixes. "5.1"/"4.1" are matched on the raw text because normalizeText splits them.
const VERSION_ALT_RE =
  /\b(?:quad|quadraphonic|surround|atmos|instrumentals?|karaoke|a ?cappella|acapella|acappella|demos?|acoustic|drumless|mono mix|stereo mix)\b/g;
// Not a sample rate ("44.1", "24-44.1") or a version ("v4.1"); "SACD.5.1" in a dotted name counts.
const VERSION_SURROUND_RE = /(?<![\dv])(?<!\d\.)[457]\.1(?:ch)?(?![\d])/g;
const VERSION_VOLUME_RE = /\b(volume|vol|part|pt) (\d{1,2})\b/g;
// A bracketed note that describes the edition or its extras ("Deluxe Edition incl. Live Bonus
// Disc", "Remastered + Demos"), or a bare "(Live)" / "[Live 1976]" tag, says nothing reliable
// about which recording the release is: a live album is often tagged that way.
const VERSION_GROUP_RE = /[(\[{][^()\[\]{}]*[)\]}]/g;
const VERSION_EDITION_NOTE_RE =
  /\b(?:bonus|deluxe|edition|expanded|remaster(?:ed|s)?|anniversary|incl|including|with|discs?|tracks?|reissue)\b/i;
const VERSION_BARE_LIVE_RE = /^[(\[{]\s*live(?:\s+(?:19|20)\d\d)?\s*[)\]}]$/i;
const VERSION_EXTRAS_RE = /\b(?:bonus|incl|including)\b/;

/**
 * Whether a bracketed group of a RELEASE name is one isWrongVersionRelease ignores at the name
 * stage: a note about the edition or its extras, or a bare "(Live)" / "[Live 1976]" tag.
 */
export function isEditionOrBareLiveNote(group: string): boolean {
  return VERSION_EDITION_NOTE_RE.test(group) || VERSION_BARE_LIVE_RE.test(group);
}

/**
 * Name-level gate for a different VERSION of the requested recording: a release name that
 * declares a remix, live recording, alternate mix, or another volume/part which the requested
 * album title (full, with its edition suffix) does not declare. Markers in the artist name
 * (the band "Live") and in notes about the edition's extras are ignored. Cheap: a handful of
 * precompiled regexes per call.
 */
export function isWrongVersionRelease(
  releaseTitle: string,
  requestedAlbumTitle: string,
  artistName = ""
): { rejected: boolean; reason?: string; softVolume?: boolean } {
  const shown = String(releaseTitle || "").replace(VERSION_GROUP_RE, (g) =>
    VERSION_EDITION_NOTE_RE.test(g) || VERSION_BARE_LIVE_RE.test(g) ? " " : g
  );
  const rawRel = shown.toLowerCase();
  const rawReq = String(requestedAlbumTitle || "").toLowerCase();
  let rel = normalizeText(shown);
  const req = normalizeText(requestedAlbumTitle);

  // Drop the artist's own name (first occurrence) so "Live", "Broadcast" etc. as artists don't count.
  const artist = normalizeText(artistName);
  if (artist) {
    const padded = ` ${rel} `;
    const at = padded.indexOf(` ${artist} `);
    if (at >= 0) rel = (padded.slice(0, at) + " " + padded.slice(at + artist.length + 1)).trim();
  }

  // A name that lists extras outside brackets ("Album.Deluxe.Incl.Live.Bonus.Disc") is not judged
  // on remix/live/mix words: they describe the extras.
  const listsExtras = VERSION_EXTRAS_RE.test(rel);

  if (!listsExtras && VERSION_REMIX_RE.test(rel) && !VERSION_REMIX_RE.test(req)) {
    return { rejected: true, reason: "remix, not requested" };
  }

  if (!listsExtras && VERSION_LIVE_RE.test(rel) && !VERSION_LIVE_RE.test(req)) {
    return { rejected: true, reason: "live recording, not requested" };
  }

  const altOf = (norm: string, raw: string): Set<string> => {
    const out = new Set<string>();
    for (const m of norm.matchAll(VERSION_ALT_RE)) {
      const w = m[0].replace(/s$/, "").replace(/ /g, "");
      out.add(w === "acapella" ? "acappella" : w);
    }
    for (const _m of raw.matchAll(VERSION_SURROUND_RE)) out.add("surround");
    return out;
  };
  const relAlt = listsExtras ? new Set<string>() : altOf(rel, rawRel);
  if (relAlt.size > 0) {
    const reqAlt = altOf(req, rawReq);
    for (const a of relAlt) {
      if (!reqAlt.has(a)) {
        return { rejected: true, reason: "alternate mix, not requested" };
      }
    }
  }

  const volOf = (norm: string): Map<string, Set<string>> => {
    const out = new Map<string, Set<string>>();
    for (const m of norm.matchAll(VERSION_VOLUME_RE)) {
      const fam = m[1] === "part" || m[1] === "pt" ? "part" : "volume";
      const n = String(Number(m[2]));
      (out.get(fam) || out.set(fam, new Set()).get(fam)!).add(n);
    }
    return out;
  };
  const relVol = volOf(rel);
  if (relVol.size > 0) {
    const reqVol = volOf(req);
    const reqWords = new Set(req.split(" ").map((w) => (/^\d+$/.test(w) ? String(Number(w)) : w)));
    for (const [fam, nums] of relVol) {
      const want = reqVol.get(fam);
      if (!want) {
        // The request has no marker of this kind. A request with the other kind (vol vs part)
        // counts as declared, and so does one that carries the number itself ("Now 5" / "Vol 5").
        if (reqVol.size === 0 && ![...nums].some((n) => reqWords.has(n))) {
          return { rejected: true, reason: "different volume", softVolume: true };
        }
        continue;
      }
      if (![...nums].some((n) => want.has(n))) return { rejected: true, reason: "different volume" };
    }
  }

  return { rejected: false };
}

export interface AudioFormatInfo {
  ext: string;
  mime: string;
  codec: string;
  lossless: boolean;
  /** Approximate typical kilobits per second for duration/size sanity checks. */
  typicalKbps: number;
}

const AUDIO_EXT_MAP: Record<string, AudioFormatInfo> = {
  flac: { ext: "flac", mime: "audio/flac", codec: "FLAC", lossless: true, typicalKbps: 920 },
  alac: { ext: "alac", mime: "audio/mp4", codec: "ALAC", lossless: true, typicalKbps: 900 },
  wav: { ext: "wav", mime: "audio/wav", codec: "WAV", lossless: true, typicalKbps: 1411 },
  aiff: { ext: "aiff", mime: "audio/aiff", codec: "AIFF", lossless: true, typicalKbps: 1411 },
  aif: { ext: "aif", mime: "audio/aiff", codec: "AIFF", lossless: true, typicalKbps: 1411 },
  wv: { ext: "wv", mime: "audio/wavpack", codec: "WavPack", lossless: true, typicalKbps: 900 },
  ape: { ext: "ape", mime: "audio/ape", codec: "APE", lossless: true, typicalKbps: 880 },
  mp3: { ext: "mp3", mime: "audio/mpeg", codec: "MP3", lossless: false, typicalKbps: 320 },
  m4a: { ext: "m4a", mime: "audio/mp4", codec: "AAC", lossless: false, typicalKbps: 256 },
  aac: { ext: "aac", mime: "audio/aac", codec: "AAC", lossless: false, typicalKbps: 256 },
  opus: { ext: "opus", mime: "audio/opus", codec: "Opus", lossless: false, typicalKbps: 160 },
  ogg: { ext: "ogg", mime: "audio/ogg", codec: "Vorbis", lossless: false, typicalKbps: 224 },
  oga: { ext: "oga", mime: "audio/ogg", codec: "Vorbis", lossless: false, typicalKbps: 224 },
  wma: { ext: "wma", mime: "audio/x-ms-wma", codec: "WMA", lossless: false, typicalKbps: 192 },
};

export function audioFormatOfPath(filePath: string): AudioFormatInfo | null {
  const clean = String(filePath || "").trim().toLowerCase();
  const dot = clean.lastIndexOf(".");
  if (dot < 0 || dot === clean.length - 1) return null;
  const ext = clean.slice(dot + 1);
  return AUDIO_EXT_MAP[ext] || null;
}

export function isArchivePath(filePath: string): boolean {
  const clean = String(filePath || "").trim().toLowerCase();
  return /\.(?:rar|zip|7z|r\d{2}|z\d{2}|part\d+\.rar|(?:7z|zip|rar)\.\d{3})$/.test(clean);
}

export interface VideoFormatInfo {
  ext: string;
  mime: string;
  container: string;
}

const VIDEO_EXT_MAP: Record<string, VideoFormatInfo> = {
  mkv: { ext: "mkv", mime: "video/x-matroska", container: "MKV" },
  mp4: { ext: "mp4", mime: "video/mp4", container: "MP4" },
  m4v: { ext: "m4v", mime: "video/mp4", container: "MP4" },
  mov: { ext: "mov", mime: "video/quicktime", container: "MOV" },
  ts: { ext: "ts", mime: "video/mp2t", container: "TS" },
  m2ts: { ext: "m2ts", mime: "video/mp2t", container: "M2TS" },
  mts: { ext: "mts", mime: "video/mp2t", container: "MTS" },
  avi: { ext: "avi", mime: "video/x-msvideo", container: "AVI" },
  webm: { ext: "webm", mime: "video/webm", container: "WebM" },
  mpg: { ext: "mpg", mime: "video/mpeg", container: "MPEG" },
  mpeg: { ext: "mpeg", mime: "video/mpeg", container: "MPEG" },
  vob: { ext: "vob", mime: "video/mpeg", container: "VOB" },
};

export function videoFormatOfPath(filePath: string): VideoFormatInfo | null {
  const clean = String(filePath || "").trim().toLowerCase();
  const dot = clean.lastIndexOf(".");
  if (dot < 0 || dot === clean.length - 1) return null;
  const ext = clean.slice(dot + 1);
  return VIDEO_EXT_MAP[ext] || null;
}

export function isConcertExtraOrSamplePath(filePath: string): boolean {
  const norm = String(filePath || "").replace(/\\/g, "/").toLowerCase();
  const base = norm.split("/").pop() || norm;
  if (base.startsWith("._")) return true;
  return /(?:^|[\/._\-\s])(?:sample|trailer|teaser|preview|bonus|extras?|featurette|interview|making[\s._-]?of|behind[\s._-]?the[\s._-]?scenes|deleted|credits|menu|promo|rarbg)(?:$|[\/._\-\s])/.test(
    norm
  );
}

const VIDEO_TAG_RE =
  /\b(?:2160p|4k|uhd|1080p|1080i|720p|576p|480p|blu-?ray|bdrip|bdremux|remux|web-?dl|webrip|dvdrip|dvd9|dvd5|dvd-?r|hdtv|pdtv|satrip|x264|x265|h\.?264|h\.?265|hevc|avc|av1|xvid|divx|mkv|mp4|mpeg2|vc-?1|hdr10|dolby\s*vision|dv|imax)\b/i;

/**
 * Reject audio-only rips, CAM/TS, trailers, ebooks, and discographies when resolving a video concert.
 */
export function isRejectedConcertVideoRelease(
  releaseTitle: string
): { rejected: boolean; reason?: string } {
  const rel = String(releaseTitle || "");
  if (!rel.trim()) return { rejected: true, reason: "empty release title" };

  if (/\b(?:camrip|hdcam|hd-?ts|telesync|telecine|workprint|screener|dvdscr|audiobook|m4b|ebook|epub|pdf|sheet\s+music|karaoke|subpack|ost|original\s+soundtrack)\b/i.test(rel)) {
    return { rejected: true, reason: "non-concert or low-quality cam/book/soundtrack release" };
  }

  // Reject pure audio releases (e.g. "Pink Floyd - Pulse (1995) [FLAC]" or "MP3 320") that lack any video tag.
  const looksAudioOnly =
    /\b(?:mp3|320\s*kbps|cbr\s*320|v0|24\s*-?\s*bit|24bit|16\s*-?\s*bit|16bit|web-?flac|cdrip|cd-?rip|vinyl\s*rip|eac|alac|wavpack|lossless\s+audio|flac)\b/i.test(
      rel
    ) && !VIDEO_TAG_RE.test(rel);
  if (looksAudioOnly) {
    return { rejected: true, reason: "audio-only release rejected for video concert" };
  }

  if (/\b(?:discography|complete\s+studio\s+albums|all\s+albums|studio\s+albums)\b/i.test(rel)) {
    return { rejected: true, reason: "audio discography rejected for video concert" };
  }

  return { rejected: false };
}

export interface ParsedTrackFilename {
  disc: number | null;
  track: number | null;
  titleGuess: string;
  baseName: string;
  /** The file name without extension and without the leading disc/track number (underscores as spaces). */
  rest: string;
}

/**
 * Parse disc number, track number, and song title from a release file path like:
 * - "CD1/01 - One More Time.flac"
 * - "Disc 2/2-04. Digital Love.flac"
 * - "03. Daft Punk - Harder, Better, Faster, Stronger.mp3"
 * - "102 - Aerodynamic.flac" (only when multi-disc)
 */
export function parseTrackFilename(filePath: string, totalDiscs = 1): ParsedTrackFilename {
  const normalized = String(filePath || "").replace(/\\/g, "/");
  const segments = normalized.split("/").filter(Boolean);
  const fileName = segments[segments.length - 1] || normalized;
  const dirPath = segments.slice(0, -1).join("/");

  const baseName = fileName.replace(/\.[^.]+$/, "").trim();
  let disc: number | null = null;
  let track: number | null = null;
  let rest = baseName;

  // 1. Check directory names for CD/Disc marker ("CD 2", "Disc_02", "D2").
  const dirDisc = dirPath.match(/(?:^|[\s._\-\/])(?:cd|disc|disk|d)\s*[._\-]?\s*0?([1-9])(?=$|[\s._\-\/])/i);
  if (dirDisc) {
    disc = Number(dirDisc[1]);
  }

  // 2. Check filename prefix for explicit disc-track pattern: "1-01 ...", "2.04 - ...", "D1T02 ...".
  let m = rest.match(/^(?:d|cd|disc)?0?([1-9])\s*[-._x]\s*(\d{1,3})(?:\s*[-._)\]]+\s*|\s+)(.*)$/i);
  if (m) {
    disc = Number(m[1]);
    track = Number(m[2]);
    rest = m[3].trim();
  } else if (totalDiscs > 1 && /^[1-9]\d{2}(?:\s*[-._)\]]+\s*|\s+)/.test(rest)) {
    // Multi-disc compact 3-digit prefix like "101 - Title" or "205. Title".
    m = rest.match(/^([1-9])(\d{2})(?:\s*[-._)\]]+\s*|\s+)(.*)$/);
    if (m) {
      disc = Number(m[1]);
      track = Number(m[2]);
      rest = m[3].trim();
    }
  } else {
    // 3. Standard leading track number: "01 - Title", "01. Title", "1 Title", "(01) Title".
    m = rest.match(/^[\(\[]?\s*(\d{1,3})\s*[\)\]]?(?:\s*[-._]+\s*|\s+)(.*)$/);
    if (m) {
      const n = Number(m[1]);
      // Guard against years like "1999 - Title" being parsed as track 1999.
      if (n >= 1 && n <= 199) {
        track = n;
        rest = m[2].trim();
      }
    }
  }

  // Strip leading "Artist - " if still present and there is a clear separator.
  // Keep full rest as well by only stripping if there's a " - " and right side is non-empty.
  let titleGuess = rest.replace(/_/g, " ").trim();
  const dashIdx = titleGuess.indexOf(" - ");
  if (dashIdx > 0 && dashIdx < titleGuess.length - 3) {
    // Often "Artist - Song Title"; keep the right-hand part for title similarity.
    const rhs = titleGuess.slice(dashIdx + 3).trim();
    if (rhs.length >= 2) {
      titleGuess = rhs;
    }
  }

  return { disc, track, titleGuess, baseName, rest: rest.replace(/_/g, " ").trim() };
}

export function validExternalId(id: string): string {
  const cleaned = String(id || "")
    .replace(/[^A-Za-z0-9._~-]/g, "-")
    .replace(/^[^A-Za-z0-9]+/, "m")
    .slice(0, 120);
  return cleaned || "m-unknown";
}

/**
 * Text an indexer's full-text search can match: Latin accents folded, punctuation turned into
 * spaces ("AC/DC" -> "AC DC", "Beyoncé" -> "Beyonce"). Letters of other scripts are kept.
 */
export function indexerQueryText(input: string): string {
  return String(input || "")
    // A Latin letter followed by combining marks (decomposed "é") is the plain letter. Marks after
    // letters of other scripts (Thai, Devanagari, Hebrew points...) are part of the word and stay.
    .replace(/(\p{Script=Latin})\p{M}+/gu, "$1")
    .replace(/[Ææ]/g, "ae")
    .replace(/[Œœ]/g, "oe")
    .replace(/[Øø]/g, "o")
    .replace(/[ß]/g, "ss")
    .replace(/[Łł]/g, "l")
    .replace(/[À-ɏ]/g, (ch) => ch.normalize("NFD").replace(/[̀-ͯ]/g, ""))
    .replace(/(?<=\p{L})\$(?=\p{L})/gu, "S")
    .replace(/(?<=\p{L})!(?=\p{L})/gu, "i")
    .replace(/['’`´]/g, "")
    .replace(/[^\p{L}\p{N}\p{M}]+/gu, " ")
    // A mark with no letter before it (after a space or symbol) belongs to nothing.
    .replace(/(?<![\p{L}\p{N}\p{M}])\p{M}+/gu, "")
    .replace(/\s{2,}/g, " ")
    .trim();
}

/**
 * The spelling release names use when an artist's name is split by punctuation and written as
 * one word ("AC/DC" -> "ACDC", "R.E.M." -> "REM", "blink-182" -> "blink182"). Empty when the
 * name has no such word.
 */
export function joinedArtistSpelling(artist: string): string {
  const words = String(artist || "").trim().split(/\s+/).filter(Boolean);
  let changed = false;
  const out = words.map((w) => {
    if (!/[\p{L}\p{N}\p{M}][\/.\-][\p{L}\p{N}]/u.test(w)) return w;
    changed = true;
    return w.replace(/[\/.\-]/g, "");
  });
  if (!changed) return "";
  const joined = indexerQueryText(out.join(" "));
  return joined && joined !== indexerQueryText(artist) ? joined : "";
}

/**
 * A placeholder word upstream metadata left at the end of a title. The real case is a colon
 * ("Римейкер: undefined", Deezer album 758425451), and a bracket form ("Track (null)") is just as
 * unmistakable, so those two match in any case. A plain space or " - " before the word is also a
 * real title ("Not Null", "Return to Null", "Song - Null"), so there ONLY the exact JavaScript
 * literals `undefined`, `null`, `NaN` match, case-sensitively ("Song undefined" is stripped,
 * capitalised real titles stay). A title that is only the word is never touched (lookbehind).
 */
const JUNK_TITLE_TAIL_RE = /(?<=\S)(?:\s*:\s*|\s*[\(\[]\s*)(?:undefined|null|NaN)\s*[\)\]]?\s*$/i;
const JUNK_TITLE_TAIL_LITERAL_RE = /(?<=\S)(?:\s+[-\u2013\u2014]\s+|\s+)(?:undefined|null|NaN)\s*$/;

/**
 * An album or single title without "(feat. ...)", "[From ...]" and edition tags: what release
 * names carry, used for searching and for comparing titles.
 */
export function coreReleaseTitle(title: string): string {
  const original = String(title || "").trim();
  let out = original;
  let prev = "";
  while (out !== prev) {
    prev = out;
    out = out.replace(JUNK_TITLE_TAIL_RE, "").replace(JUNK_TITLE_TAIL_LITERAL_RE, "");
    out = stripFeaturing(out)
      .replace(/\s*[\(\[]\s*(?:from|music\s+from|original|soundtrack|ost)\b[^\)\]]*[\)\]]\s*$/i, "")
      .trim();
    out = stripEditionSuffix(out);
  }
  return out || original;
}

/**
 * A track title as a song query wants it: credits ("(feat. X)"), catalogue labels ("(Concert
 * Version)", "(Album Version)", "(From ...)"), remaster notes and a trailing "- Live" or
 * "- 2011 Remaster" clause dropped, every trailing bracketed note too. Never empty.
 */
export function coreTrackTitle(title: string): string {
  const original = String(title || "").trim();
  let out = coreReleaseTitle(original);
  let prev = "";
  while (out !== prev) {
    prev = out;
    out = out
      .replace(/\s*[\(\[\{][^()\[\]{}]*[\)\]\}]\s*$/, "")
      .replace(/\s+[-\u2013\u2014]\s+[^-\u2013\u2014]*\b(?:live|remaster(?:ed)?|version|mix|edit|mono|stereo|demo|acoustic|session|single|radio)\b[^-\u2013\u2014]*$/i, "")
      .trim();
  }
  return out || coreReleaseTitle(original) || original;
}

const PART_TAIL_RE =
  /[\s,:;\-\u2013\u2014]*(?<![\p{L}\p{N}])(?:part|pt|vol|volume|\u0447\u0430\u0441\u0442\u044c|\u0447|\u2116|no)\.?\s*(?:\d{1,3}|[ivx]{1,4})\s*$/iu;

/** A title without a trailing "part 2" / "Vol. 3" / "\u0447\u0430\u0441\u0442\u044c 1" counter; the title itself when it has none. */
export function stripPartTail(title: string): string {
  const t = String(title || "").trim();
  const out = t.replace(PART_TAIL_RE, "").trim();
  return out && out !== t ? out : t;
}

const QUERY_STOP_WORDS = new Set(["the", "a", "an", "and", "of", "&", "und", "le", "la", "el", "los", "las"]);

/**
 * The song queries tried for one track, best first, each "artist title" as an indexer or
 * Soulseek wants it: (1) the artist and the core title (credits, catalogue labels, remaster
 * notes dropped); (2) for a long title (more than 6 words, or a query of more than 7), the artist's
 * first significant word and the first 5 words of the title without brackets ("SaD Fade To
 * Black"); (3) the same without a trailing "part N" counter. Duplicates (by words) are left out.
 */
export function trackQueryVariants(artist: string, title: string): string[] {
  const artistText = indexerQueryText(artist);
  const rawTitle = String(title || "");
  const coreTitle = indexerQueryText(coreTrackTitle(rawTitle));
  if (!coreTitle) return [];
  const out: string[] = [];
  const add = (q: string) => {
    const t = q.replace(/\s{2,}/g, " ").trim();
    if (t && !out.some((o) => normalizeTitleKey(o) === normalizeTitleKey(t))) out.push(t);
  };
  add(`${artistText} ${coreTitle}`);
  const words = (t: string) => t.split(/\s+/).filter(Boolean);
  const bracketless = indexerQueryText(rawTitle.replace(/[\(\[\{][^()\[\]{}]*[\)\]\}]/g, " "));
  if (words(indexerQueryText(rawTitle)).length > 6 || words(`${artistText} ${coreTitle}`).length > 7) {
    const sig = words(artistText).filter((w) => !QUERY_STOP_WORDS.has(w.toLowerCase()));
    const lead = sig.length === 0 ? [] : sig[0].length <= 2 && sig.length > 1 ? sig.slice(0, 2) : sig.slice(0, 1);
    const shortTitle = words(bracketless || coreTitle).slice(0, 5).join(" ");
    add(`${lead.join(" ")} ${shortTitle}`);
  }
  const noTail = stripPartTail(coreTitle);
  if (noTail !== coreTitle) add(`${artistText} ${noTail}`);
  return out;
}

/**
 * normalizeText for titles in any script: accents folded and punctuation dropped like
 * normalizeText, but letters and digits of other scripts (Japanese, Korean, Cyrillic...) are kept,
 * so such titles still compare. normalizeText turns them into nothing.
 */
export function normalizeTitleKey(input: string): string {
  const raw = String(input || "");
  const hit = TITLE_KEY_MEMO.get(raw);
  if (hit !== undefined) return hit;
  // Pure in its input, so a repeat is a lookup; the matchers normalise the same few hundred strings thousands
  // of times per release. Bounded: the plugin is long-lived, so the memo restarts empty when it fills.
  if (TITLE_KEY_MEMO.size >= TITLE_KEY_MEMO_MAX) TITLE_KEY_MEMO.clear();
  const key = computeTitleKey(raw);
  TITLE_KEY_MEMO.set(raw, key);
  return key;
}

const TITLE_KEY_MEMO = new Map<string, string>();
const TITLE_KEY_MEMO_MAX = 4096;

function computeTitleKey(raw: string): string {
  return raw
    .replace(/[Ææ]/g, "ae")
    .replace(/[Œœ]/g, "oe")
    .replace(/[Øø]/g, "o")
    .replace(/[ß]/g, "ss")
    .replace(/[Ðð]/g, "d")
    .replace(/[Þþ]/g, "th")
    .replace(/[Łł]/g, "l")
    .normalize("NFD")
    .replace(/(\p{Script=Latin})\p{M}+/gu, "$1")
    .normalize("NFKC")
    .replace(/['’`´]/g, "")
    .replace(/[&+]/g, " and ")
    .replace(/[^\p{L}\p{N}\p{M}]+/gu, " ")
    .trim()
    .toLowerCase();
}

/** "Various Artists" and its short forms: a credit that names no band. */
export function isVariousArtistsName(name: string): boolean {
  return /^(?:various(?:\s+artists?)?|va|v\/a|multi[\s-]?artists?)$/i.test(String(name || "").trim());
}

// Words that name ANOTHER version of a song (or a performance of it). A credit note ("feat. X",
// "with Y", "From Z") that holds one of them is no credit: "(feat. Drake Remix)", "(With
// Orchestra)", "(From Live at Wembley)".
const VERSION_WORD_RE =
  /\b(?:live|remix(?:es|ed)?|rmx|mix(?:es|ed)?|edits?|demos?|acoustic|instrumental|karaoke|version|versions|ver|sessions?|orchestra|orchestral|mono|stereo|unplugged|cover|rework(?:ed)?|bootleg|extended|radio|club|dub|cappella|acapella|piano|strings|stripped|alternate|alternative|alt|take|rehearsal|concert|tour|mashup|flip|sped|slowed|nightcore|tribute|originally performed by|performed by|in the style of|8d|reverb)\b/;

const VERSION_WORD_RE_G = new RegExp(VERSION_WORD_RE.source, "g");

const VERSION_WORD_FAMILIES: Record<string, string> = {
  remixes: "remix",
  remixed: "remix",
  rmx: "remix",
  mixes: "mix",
  mixed: "mix",
  edits: "edit",
  demos: "demo",
  versions: "version",
  ver: "version",
  sessions: "session",
  reworked: "rework",
  "originally performed by": "performed by",
};

/** The stem of a version word: "remixed", "remixes" and "rmx" are all "remix". Compare version words by this. */
export function versionWordFamily(word: string): string {
  return VERSION_WORD_FAMILIES[word] ?? word;
}

/** The words of a text that name another version of a song ("live", "remix", "demo"...), normalized. */
export function versionWordsOf(text: string): string[] {
  // matchAll works on a clone of the regex, so the shared one keeps lastIndex 0.
  return Array.from(normalizeTitleKey(text).matchAll(VERSION_WORD_RE_G), (m) => m[0]);
}

/** Whether a text carries a word that names another version of a song. */
export function hasVersionWord(text: string): boolean {
  return VERSION_WORD_RE.test(normalizeTitleKey(text));
}

// Words that, alone in a bracketed note, say nothing about WHICH recording a title is: a release
// may or may not carry them ("Money (2011 Remaster)", "(Explicit)", "(Deluxe Edition)").
const BENIGN_NOTE_WORDS = new Set(
  (
    "album original lp full stereo digital explicit clean bonus track deluxe edition " +
    "remaster remastered mastered hd hq anniversary expanded standard"
  ).split(" ")
);
// "Version" is harmless only beside a word that makes it the standard one: "Album Version",
// "Original Version", "Explicit Version", "Remastered Version", "Stereo Version" (stereo is the
// default presentation; a mono mix is a qualifier of its own). "Single Version" (single edits
// differ in length), "Clean Version", "New", "Special", "Early", "Late", "Alternate" are not.
const STANDARD_VERSION_WORDS = new Set(
  "album original lp explicit remaster remastered mastered digital hd hq stereo".split(" ")
);
const BENIGN_NOTE_LEAD_RE = /^(?:feat|ft|featuring|with|prod|produced by|from|music from|theme from|original motion picture|original soundtrack|ost)(?: |$)/;

/**
 * Whether a bracketed or dashed note on a title is harmless (a credit, a source, a remaster or
 * edition mark). Anything else - "live", "remix", "early version", "radio edit", a name plus
 * "ver." - names another version of the song. A credit ("feat. X", "with Y", "From Z") is
 * harmless only when what follows names no version.
 */
export function isBenignTitleNote(note: string): boolean {
  const n = normalizeTitleKey(note);
  if (!n) return true;
  if (BENIGN_NOTE_LEAD_RE.test(n)) return !VERSION_WORD_RE.test(n);
  const words = n.split(" ");
  const isYear = (w: string) => /^(?:19|20)\d\d$/.test(w);
  if (words.some((w) => w === "version" || w === "ver")) {
    const others = words.filter((w) => w !== "version" && w !== "ver");
    return others.some((w) => STANDARD_VERSION_WORDS.has(w)) && others.every((w) => STANDARD_VERSION_WORDS.has(w) || isYear(w));
  }
  return words.every((w) => BENIGN_NOTE_WORDS.has(w) || isYear(w));
}

/** A version note with each word at its family stem, so "(Remixed)" and "(Remix)" make one signature. */
function canonVersionNote(note: string): string {
  return note.split(" ").map(versionWordFamily).join(" ");
}

const TITLE_MARKER_RE =
  /\b(?:live|remix(?:es|ed)?|rmx|mix|demo|acoustic|instrumental|karaoke|edit|mono|sessions?|early|alternate|alternative|alt|take|unplugged|cover|cappella|acapella|reprise|dub|rehearsal|outtake|unreleased|radio|single|extended|version|ver|sped|slowed|reverb|stripped|piano|orchestral|orchestra|strings|club|concert|tour|reimagined|rework|bootleg|tribute|8d)\b/;

export interface TitleSignature {
  /** The whole title, normalized: two titles equal here are the same text. */
  full: string;
  /** The title without its benign trailing notes, plus the notes that name a version. */
  sig: string;
  /** The title without any trailing note, normalized. */
  base: string;
  /** Every note that names a version, normalized, whether or not `ignoreQual` dropped it from `sig`. */
  quals: string[];
}

/**
 * What a track title says about WHICH recording it is. Trailing brackets and " - ..." notes are
 * peeled off: harmless ones (feat./with credits, "From ...", "Album Version", remaster marks) are
 * dropped, the others are kept as version qualifiers. Two titles are the same song when their
 * `sig` is equal: "Money (2011 Remaster)" = "Money", but "Money (Live)" != "Money" and
 * "World Turning" != "World Turning (Early Version)". `ignoreQual` names qualifiers that hold for
 * the whole album ("Live" on every track of a live album): they are left out of `sig`.
 */
export function titleSignature(title: string, ignoreQual?: (qualifier: string) => boolean): TitleSignature | null {
  const raw = String(title || "").trim();
  const full = normalizeTitleKey(raw);
  if (!full) return null;
  // Credits that name no version are no part of the title, wherever they stand.
  let s = raw.replace(/\s*[\(\[]\s*(?:feat\.?|ft\.?|featuring|with)\s+([^\)\]]+)[\)\]]/gi, (m, rest: string) =>
    hasVersionWord(rest) ? m : ""
  );
  const quals: string[] = [];
  for (let i = 0; i < 8; i++) {
    const g = s.match(/^(.*\S)\s*[\(\[\{]([^()\[\]{}]*)[\)\]\}]\s*$/);
    if (g) {
      if (!isBenignTitleNote(g[2])) quals.push(normalizeTitleKey(g[2]));
      s = g[1].replace(/[\s\-–—:]+$/, "");
      continue;
    }
    const d = s.match(/^(.*\S)\s+[-–—]\s+([^-–—]+)$/);
    if (d) {
      const clause = normalizeTitleKey(d[2]);
      if (isBenignTitleNote(d[2])) {
        s = d[1];
        continue;
      }
      if (clause.split(" ").length <= 5 && TITLE_MARKER_RE.test(clause)) {
        quals.push(clause);
        s = d[1];
        continue;
      }
    }
    const f = s.match(/^(.*\S)\s+(?:feat\.?|ft\.?|featuring)\s+(.+)$/i);
    if (f && !hasVersionWord(f[2])) {
      s = f[1];
      continue;
    }
    break;
  }
  const base = normalizeTitleKey(s);
  if (!base) return { full, sig: `${full}|`, base: full, quals: [] };
  const kept = ignoreQual ? quals.filter((q) => !ignoreQual(q)) : quals;
  return { full, sig: `${base}|${kept.map(canonVersionNote).sort().join(";")}`, base, quals };
}

const GENERIC_TRACK_TITLES = new Set(["intro", "outro", "interlude", "skit", "untitled", "prelude", "reprise", "bonus", "hidden track"]);

/** A title that says nothing about which song it is ("Intro", "Interlude", "Track 5"). */
export function isGenericTrackTitle(base: string): boolean {
  return GENERIC_TRACK_TITLES.has(base) || /^track \d{1,3}$/.test(base);
}

/** A file named with no title of its own: a bare number, "track01", "audio". */
const NO_TITLE_WORDS = new Set(
  "track tr trk audio song music file unknown title no name noname sound recording disc cd disk side part full single mp3 flac wav".split(" ")
);
export function isTitlelessFileName(baseName: string): boolean {
  const t = normalizeTitleKey(String(baseName || "").replace(/[\(\[\{][^()\[\]{}]*[\)\]\}]/g, " ")).replace(/\d+/g, " ");
  const words = t.split(/\s+/).filter(Boolean);
  return words.every((w) => NO_TITLE_WORDS.has(w));
}

/** A segment of a file name with the text in front of the title, and what stands before it. */
export interface FileTitleCandidate {
  run: string;
  /** The segments in front of the run (artist, album, numbers), in order. */
  lead: string[];
}

/**
 * The titles a file name may carry, longest first, each with the segments in front of it: a name
 * is often "Artist - Album - 01 - Title" or scene style "01-artist-title", so every tail after a
 * separator is a candidate. Separators are " - " (spaces around the dash) and, in scene style (no
 * spaces at all, starting with a track number), the hyphen; a hyphen inside a word never splits
 * ("Spider-Man"). `rest` is the file name without extension and track number; `baseName` the one
 * with the number kept ("99 Problems").
 */
export function fileTitleCandidates(rest: string, baseName = ""): FileTitleCandidate[] {
  const out: FileTitleCandidate[] = [];
  const seen = new Set<string>();
  // Scene style: no spaces at all and hyphens between the parts, with or without a leading
  // number ("05-coldplay-yellow", "coldplay-yellow"). The parts in front of a title still have
  // to name the artist or the album, so "Spider-Man" yields "Spider Man" and never "Man".
  const scene = Boolean(baseName) && !/\s/.test(baseName) && rest.includes("-");
  const add = (text: string, sceneStyle: boolean) => {
    const segs = (sceneStyle ? text.split("-") : text.split(/\s+[-–—]\s+/))
      .map((x) => x.replace(/_/g, " ").trim())
      .filter(Boolean)
      .slice(0, 8);
    for (let i = 0; i < segs.length; i++) {
      const run = segs.slice(i).join(" - ");
      const key = `${run}\u0000${segs.slice(0, i).join("\u0001")}`;
      if (!seen.has(key)) {
        seen.add(key);
        out.push({ run, lead: segs.slice(0, i) });
      }
    }
  };
  add(scene ? rest : rest.replace(/_/g, " "), scene);
  if (baseName && baseName !== rest) add(scene ? baseName : baseName.replace(/_/g, " "), scene);
  return out;
}

/** fileTitleCandidates without the leads. */
export function fileTitleRuns(rest: string, baseName = ""): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const c of fileTitleCandidates(rest, baseName)) {
    if (!seen.has(c.run)) {
      seen.add(c.run);
      out.push(c.run);
    }
  }
  return out;
}

/** What the segments in front of a title say about who made the file. */
export type LeadVerdict = "none" | "neutral" | "named" | "foreign";

export interface ExpectedLead {
  /** Names of the artists the track may carry (empty: unknown, nothing is checked). */
  artists: string[];
  /** Album titles (the album's, its core form) a segment may name. */
  albums: string[];
  /** Whole segments of the release name (brackets and years removed) a segment may equal. */
  releaseSegments: string[];
  /** The album's artist is "Various Artists": that name in a file is no mismatch. */
  variousArtists?: boolean;
}

const LEAD_STOP_WORDS = new Set(["the", "a", "an", "and", "feat", "ft", "featuring", "with", "of", "vs", "x"]);
const isYearToken = (w: string) => /^(?:19|20)\d\d$/.test(w);

function leadTokens(text: string): string[] {
  return normalizeTitleKey(text)
    .split(" ")
    .filter((w) => w && !LEAD_STOP_WORDS.has(w) && !isYearToken(w));
}

function tokensCompatible(a: string[], b: string[]): boolean {
  if (a.length === 0 || b.length === 0) return false;
  const sa = new Set(a);
  const sb = new Set(b);
  return a.every((t) => sb.has(t)) || b.every((t) => sa.has(t));
}

/**
 * Whether the segments in front of a file's title are consistent with the expected artist and
 * album: each is a track or disc number, a year, the artist (all its significant words in the
 * segment, or all the segment's words in the artist's name: "Coldplay" for "Coldplay feat. X"),
 * the album title, or a segment of the release name. Text that is none of these names someone
 * else: "foreign". With no artist known nothing is judged (never "foreign").
 */
/** True when the text's letters are all Latin (or it has none). */
function isLatinText(s: string): boolean {
  return !/[^\p{Script=Latin}\P{L}]/u.test(String(s || ""));
}

// The tokens of an ExpectedLead's artists, albums and release segments, once per ExpectedLead object (the
// matchers build one per track and ask about every file). Callers build an ExpectedLead and leave it be; a
// changed copy is a new object and is prepared afresh.
interface PreparedLead {
  artists: Array<{ tokens: string[]; joined: string }>;
  albums: Array<{ tokens: string[]; joined: string }>;
  relSegs: Set<string>;
}
const PREPARED_LEADS = new WeakMap<ExpectedLead, PreparedLead>();

function preparedLeadOf(exp: ExpectedLead): PreparedLead {
  let prep = PREPARED_LEADS.get(exp);
  if (!prep) {
    prep = {
      artists: exp.artists.map((a) => ({ tokens: leadTokens(a), joined: leadTokens(a).join("") })),
      albums: exp.albums.map((a) => ({ tokens: leadTokens(a), joined: leadTokens(a).join("") })).filter((a) => a.tokens.length > 0),
      relSegs: new Set(exp.releaseSegments.map((r) => leadTokens(r).join(" ")).filter(Boolean)),
    };
    PREPARED_LEADS.set(exp, prep);
  }
  return prep;
}

export function classifyLead(lead: string[], exp: ExpectedLead): LeadVerdict {
  if (lead.length === 0) return "none";
  let named = false;
  const { artists, albums, relSegs } = preparedLeadOf(exp);
  for (const seg of lead) {
    const toks = leadTokens(seg);
    const key = normalizeTitleKey(seg);
    // A track or disc number, a year, or nothing: says nothing about who made the file.
    if (toks.every((w) => /^\d+$/.test(w)) || /^(?:cd|disc|disk|d|track|tr|trk|no|side)\s*\d{1,3}$/.test(key)) continue;
    if (artists.length === 0) continue; // no artist known: nothing to compare against
    // An artist written in another script than the segment ("Мумий Тролль" against a file's
    // "Mumiy Troll") cannot be compared by spelling: it says nothing either way.
    // Only that way round: a Latin-script artist is never written "Другой".
    if (exp.artists.length > 0 && isLatinText(seg) && exp.artists.every((a) => !isLatinText(a))) continue;
    const joined = toks.join("");
    const isArtist = artists.some((a) => a.joined === joined || tokensCompatible(toks, a.tokens));
    const isVa = Boolean(exp.variousArtists) && isVariousArtistsName(seg.trim());
    const isAlbum = albums.some((a) => a.joined === joined || tokensCompatible(toks, a.tokens));
    const isRelease = relSegs.has(toks.join(" "));
    if (isArtist || isVa || isAlbum || isRelease) {
      named = true;
      continue;
    }
    return "foreign";
  }
  return named ? "named" : "neutral";
}

const GENERIC_VERSION_WORDS = new Set(["version", "versions", "ver"]);

/**
 * The version words that the trailing notes of a FILE's title carry ("(Wedding Version)" gives
 * "version", "(JENNIE Remix)" gives "remix"). Credits and remaster/edition marks are no notes
 * (titleSignature drops them); `ignore` names notes that are no mark of a recording (catalogue
 * labels such as "Album Version"). "Version" itself is only a word for "a take of the song": where
 * a note has another version word ("Live Version", "Acoustic Version") that one is what counts, so
 * a title "Song (Live)" carries "(Live Version)". Computed once per file: a track "has" the file's
 * version when its own title or its album's title carries every one of these words.
 */
export function noteVersionWords(fileTitle: string, ignore?: (note: string) => boolean): string[] {
  const sig = titleSignature(fileTitle);
  if (!sig) return [];
  const out: string[] = [];
  // Version words after the title with no brackets or dash ("Ordinary Live", "Ordinary Remix"):
  // the trailing run of them, with at least one word of title left in front.
  const baseWords = sig.base.split(" ");
  let cut = baseWords.length;
  // Mono and stereo are mastering notes; "radio" is a version only inside "radio edit" / "radio mix".
  const trailingVersionWord = (w: string): boolean =>
    hasVersionWord(w) && w !== "mono" && w !== "stereo" && !(w === "radio" && cut === baseWords.length);
  while (cut > 1 && trailingVersionWord(baseWords[cut - 1])) cut--;
  // The same phrase in brackets decides: "Song Album Version" is "Song (Album Version)". A size or a
  // mastering word in front of "mix" / "version" ("7 Version", "Stereo Mix") is no other version.
  const phraseIsBenign = (phrase: string): boolean =>
    /^(?:\d{1,2}|stereo|mono) (?:mix|version)$/.test(phrase) || noteVersionWords(`x (${phrase})`, ignore).length === 0;
  let phraseOk = false;
  for (let c = Math.max(1, cut - 2); c < cut && !phraseOk; c++) phraseOk = phraseIsBenign(baseWords.slice(c).join(" "));
  if (cut < baseWords.length && !phraseOk) {
    const trailing = baseWords.slice(cut).join(" ");
    if (!(ignore && ignore(trailing))) {
      const words = versionWordsOf(trailing);
      const core = words.filter((w) => !GENERIC_VERSION_WORDS.has(w));
      for (const w of core.length > 0 ? core : words) if (!out.includes(w)) out.push(w);
    }
  }
  // "Ordinary performed by Foo", "Ordinary in the style of Foo": the bracketed credit without its brackets
  // (after at least one word of title).
  const credit = sig.base.match(/^\S+(?: \S+)*? (originally performed by|performed by|in the style of) \S/);
  if (credit && !out.includes(credit[1])) out.push(credit[1]);
  for (const q of sig.quals) {
    if (ignore && ignore(q)) continue;
    const words = versionWordsOf(q);
    const core = words.filter((w) => !GENERIC_VERSION_WORDS.has(w));
    for (const w of core.length > 0 ? core : words) if (!out.includes(w)) out.push(w);
  }
  return out;
}

// Only the mashup-style joiners: "A & B" (and "and", "+", ",") is how real collaborations and duos are
// written, and the catalogue often credits only one name for them.
const COLLAB_JOINER_TOKEN_RE = /^(?:x|\u00d7|vs\.?|versus)$/i;
const NUMBER_SEGMENT_RE = /^(?:\d{1,3}|(?:cd|disc|disk|d|track|tr|trk|no|side)\s*\d{1,3})$/i;

/**
 * A segment split at its "x" / "vs" joiners. An "x" that another joiner follows is the end of
 * the name before it ("Lil Nas X x Jack Harlow"), and one with no name on a side is no joiner.
 */
function splitAtJoiners(seg: string): string[] {
  const tokens = seg.trim().split(/\s+/).filter(Boolean);
  const isJoinerToken = (i: number): boolean => COLLAB_JOINER_TOKEN_RE.test(tokens[i]);
  const parts: string[] = [];
  let cur: string[] = [];
  let prevJoiner = false;
  tokens.forEach((t, i) => {
    let joiner = i > 0 && i < tokens.length - 1 && !prevJoiner && isJoinerToken(i);
    // A joiner followed by another one: the first is the end of a name ("Lil Nas X x Jack Harlow"),
    // unless it is a lowercase "x" before a capital "X" ("Mike Posner x X Ambassadors").
    if (joiner && i + 1 < tokens.length - 1 && isJoinerToken(i + 1) && !(t === "x" && tokens[i + 1] === "X")) joiner = false;
    prevJoiner = joiner;
    if (joiner && cur.length > 0) {
      parts.push(cur.join(" "));
      cur = [];
    } else cur.push(t);
  });
  if (cur.length > 0) parts.push(cur.join(" "));
  return parts;
}

/** The names a lead (the segments in front of a title) joins by "x" or "vs"; null when it joins none. */
export function leadCollaboration(lead: string[]): string[] | null {
  for (const seg of lead) {
    if (NUMBER_SEGMENT_RE.test(seg.trim())) continue;
    const parts = splitAtJoiners(seg);
    return parts.length >= 2 ? parts : null;
  }
  return null;
}

/**
 * The artists a file name leads with when it names several joined by "x" or "vs" ("Chappell
 * Roan x Olivia Rodrigo - expectations"); null when the name leads with no such collaboration.
 * Only the segment in front of a title counts: a lone "Rock & Roll.flac" leads with nothing.
 */
export function fileLeadCollaboration(rest: string, baseName = ""): string[] | null {
  for (const c of fileTitleCandidates(rest, baseName)) {
    if (c.lead.length > 0) return leadCollaboration(c.lead);
  }
  return null;
}

/** The version words that name a live performance: one family, any of them carries the others. */
export const LIVE_TYPE_VERSION_WORDS: ReadonlySet<string> = new Set(["live", "unplugged", "concert", "tour"]);

/** Words of a name, prepared once for the comparisons of a collaboration check. */
export interface NameTokens {
  words: string[];
  set: Set<string>;
}
export interface PreparedCollaboration {
  /** The words of the whole lead. */
  whole: NameTokens;
  parts: NameTokens[];
}

function nameTokens(text: string): NameTokens {
  const words = leadTokens(text);
  return { words, set: new Set(words) };
}

/** A collaboration lead, ready to be checked against any number of tracks. */
export function prepareCollaboration(parts: string[]): PreparedCollaboration {
  return { whole: nameTokens(parts.join(" ")), parts: parts.map(nameTokens) };
}

/** The artists a track may carry, ready for `collaborationNamesOthers`. */
export function prepareLeadArtists(artists: string[]): NameTokens[] {
  return artists.map(nameTokens).filter((t) => t.words.length > 0);
}

const namesCompatible = (a: NameTokens, b: NameTokens): boolean =>
  a.words.length > 0 && b.words.length > 0 && (a.words.every((w) => b.set.has(w)) || b.words.every((w) => a.set.has(w)));

/**
 * Whether a collaboration lead names someone besides the expected artists while naming one of
 * them: the requested artist is only one of several leads and the catalogue credits no such
 * collaboration. Every part that is an expected artist (its words in the part or the part's words
 * in the artist: "Daryl Hall" for "Hall"), or the whole lead equal to one expected artist
 * ("Simon & Garfunkel", "Hall & Oates"), is no other. With no artist known nothing is judged.
 * Set lookups only: the arguments are prepared once per file and per track.
 */
export function collaborationNamesOthers(collab: PreparedCollaboration, known: NameTokens[]): boolean {
  if (known.length === 0) return false;
  const whole = collab.whole;
  if (known.some((t) => t.words.length === whole.set.size && t.words.every((w) => whole.set.has(w)))) return false;
  let named = false;
  let other = false;
  for (const part of collab.parts) {
    if (known.some((t) => namesCompatible(part, t))) named = true;
    else other = true;
    if (named && other) return true;
  }
  return false;
}

/** collaborationNamesOthers for one-off checks: prepares its arguments on every call. */
export function leadCollaborationNamesOthers(parts: string[], artists: string[]): boolean {
  return collaborationNamesOthers(prepareCollaboration(parts), prepareLeadArtists(artists));
}
