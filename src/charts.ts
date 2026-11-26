// Per-country charts. Deezer publishes them as ordinary playlists owned by its "Deezer Charts"
// account (100 tracks each, updated about daily), so the existing playlist read serves them.

export interface ChartCountry {
  /** Display name, used in the item title and its country field. */
  name: string;
  /** ISO 3166-1 alpha-2 code; "WW" for the worldwide chart. */
  code: string;
  /** Deezer playlist id. */
  playlistId: number;
}

/** What the setting holds until the owner changes it (the manifest default must match). */
export const DEFAULT_CHART_COUNTRIES =
  "Worldwide, USA, UK, Australia, Germany, France, Spain, Italy, Brazil, Mexico, Japan, South Korea";

/** Countries Deezer has no chart for (named in the setting's description). */
export const CHARTLESS_COUNTRIES = ["India", "New Zealand", "Greece", "Pakistan", "Hong Kong", "Taiwan", "Vietnam", "Russia"];

export const CHART_COUNTRIES: readonly ChartCountry[] = [
  { name: "Worldwide", code: "WW", playlistId: 3155776842 },
  { name: "Algeria", code: "DZ", playlistId: 1362501015 },
  { name: "Argentina", code: "AR", playlistId: 1279119721 },
  { name: "Australia", code: "AU", playlistId: 1313616925 },
  { name: "Austria", code: "AT", playlistId: 1313615765 },
  { name: "Belgium", code: "BE", playlistId: 1266968331 },
  { name: "Bolivia", code: "BO", playlistId: 1362495515 },
  { name: "Brazil", code: "BR", playlistId: 1111141961 },
  { name: "Bulgaria", code: "BG", playlistId: 1362494565 },
  { name: "Canada", code: "CA", playlistId: 1652248171 },
  { name: "Chile", code: "CL", playlistId: 1279119121 },
  { name: "Colombia", code: "CO", playlistId: 1116188451 },
  { name: "Costa Rica", code: "CR", playlistId: 1313618455 },
  { name: "Croatia", code: "HR", playlistId: 1266971131 },
  { name: "Czech Republic", code: "CZ", playlistId: 1266969571 },
  { name: "Denmark", code: "DK", playlistId: 1313618905 },
  { name: "Ecuador", code: "EC", playlistId: 1362501235 },
  { name: "Egypt", code: "EG", playlistId: 1362501615 },
  { name: "El Salvador", code: "SV", playlistId: 1362523615 },
  { name: "Estonia", code: "EE", playlistId: 1221037201 },
  { name: "Finland", code: "FI", playlistId: 1221034071 },
  { name: "France", code: "FR", playlistId: 1109890291 },
  { name: "Germany", code: "DE", playlistId: 1111143121 },
  { name: "Guatemala", code: "GT", playlistId: 1279118671 },
  { name: "Honduras", code: "HN", playlistId: 1116190301 },
  { name: "Hungary", code: "HU", playlistId: 1362506695 },
  { name: "Indonesia", code: "ID", playlistId: 1116188761 },
  { name: "Ireland", code: "IE", playlistId: 1313619455 },
  { name: "Israel", code: "IL", playlistId: 1362507345 },
  { name: "Italy", code: "IT", playlistId: 1116187241 },
  { name: "Ivory Coast", code: "CI", playlistId: 1362497945 },
  { name: "Jamaica", code: "JM", playlistId: 1362508575 },
  { name: "Japan", code: "JP", playlistId: 1362508955 },
  { name: "Jordan", code: "JO", playlistId: 1362508765 },
  { name: "Kenya", code: "KE", playlistId: 1362509215 },
  { name: "Latvia", code: "LV", playlistId: 1221037511 },
  { name: "Lebanon", code: "LB", playlistId: 1362511155 },
  { name: "Lithuania", code: "LT", playlistId: 1221037371 },
  { name: "Malaysia", code: "MY", playlistId: 1362515675 },
  { name: "Mexico", code: "MX", playlistId: 1111142361 },
  { name: "Morocco", code: "MA", playlistId: 1362512715 },
  { name: "Netherlands", code: "NL", playlistId: 1266971851 },
  { name: "Nigeria", code: "NG", playlistId: 1362516565 },
  { name: "Norway", code: "NO", playlistId: 1313619885 },
  { name: "Paraguay", code: "PY", playlistId: 1362520135 },
  { name: "Peru", code: "PE", playlistId: 1362518525 },
  { name: "Philippines", code: "PH", playlistId: 1362518895 },
  { name: "Poland", code: "PL", playlistId: 1266972311 },
  { name: "Portugal", code: "PT", playlistId: 1362519755 },
  { name: "Romania", code: "RO", playlistId: 1279117071 },
  { name: "Saudi Arabia", code: "SA", playlistId: 1362521285 },
  { name: "Senegal", code: "SN", playlistId: 1362523075 },
  { name: "Serbia", code: "RS", playlistId: 1266972981 },
  { name: "Singapore", code: "SG", playlistId: 1313620765 },
  { name: "Slovakia", code: "SK", playlistId: 1266973701 },
  { name: "Slovenia", code: "SI", playlistId: 1362522355 },
  { name: "South Africa", code: "ZA", playlistId: 1362528775 },
  { name: "South Korea", code: "KR", playlistId: 1362510315 },
  { name: "Spain", code: "ES", playlistId: 1116190041 },
  { name: "Sweden", code: "SE", playlistId: 1313620305 },
  { name: "Switzerland", code: "CH", playlistId: 1313617925 },
  { name: "Thailand", code: "TH", playlistId: 1362524475 },
  { name: "Tunisia", code: "TN", playlistId: 1362525375 },
  { name: "Turkey", code: "TR", playlistId: 1116189071 },
  { name: "UK", code: "GB", playlistId: 1111142221 },
  { name: "Ukraine", code: "UA", playlistId: 1362526495 },
  { name: "United Arab Emirates", code: "AE", playlistId: 1362491345 },
  { name: "USA", code: "US", playlistId: 1313621735 },
  { name: "Venezuela", code: "VE", playlistId: 1362527605 },
];

/** Other spellings people type, by code. */
const ALIASES: Record<string, string> = {
  "united states": "US", "united states of america": "US", "america": "US", "u s": "US", "u s a": "US",
  "united kingdom": "GB", "great britain": "GB", "england": "GB", "britain": "GB", "u k": "GB",
  "uk": "GB",
  "uae": "AE", "emirates": "AE",
  "korea": "KR", "republic of korea": "KR",
  "czechia": "CZ", "czech": "CZ",
  "cote d ivoire": "CI", "cote divoire": "CI",
  "world": "WW", "global": "WW", "worldwide": "WW",
  "holland": "NL", "the netherlands": "NL",
  "turkiye": "TR",
};

function normalizeKey(s: string): string {
  return s.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

const BY_KEY = new Map<string, ChartCountry>();
for (const c of CHART_COUNTRIES) {
  BY_KEY.set(normalizeKey(c.name), c);
  BY_KEY.set(normalizeKey(c.code), c);
}
for (const [alias, code] of Object.entries(ALIASES)) {
  const c = CHART_COUNTRIES.find((x) => x.code === code);
  if (c) BY_KEY.set(normalizeKey(alias), c);
}

/** The countries a setting value names, in the order written, without duplicates. Unknown entries
 * are collected in `unknown` (as written) so the caller can log them once. */
export function parseChartCountriesEx(setting: string): { countries: ChartCountry[]; unknown: string[] } {
  const countries: ChartCountry[] = [];
  const unknown: string[] = [];
  const parts = String(setting ?? "").split(/[,;\n]/).map((p) => p.trim()).filter(Boolean);
  const seen = new Set<string>();
  for (const part of parts) {
    const key = normalizeKey(part);
    if (!key || key === "none") continue;
    if (key === "all") {
      for (const c of CHART_COUNTRIES) {
        if (!seen.has(c.code)) {
          seen.add(c.code);
          countries.push(c);
        }
      }
      continue;
    }
    const hit = BY_KEY.get(key);
    if (!hit) {
      if (!unknown.some((u) => normalizeKey(u) === key)) unknown.push(part);
      continue;
    }
    if (seen.has(hit.code)) continue;
    seen.add(hit.code);
    countries.push(hit);
  }
  return { countries, unknown };
}

export function parseChartCountries(setting: string): ChartCountry[] {
  return parseChartCountriesEx(setting).countries;
}
