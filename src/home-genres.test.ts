import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PLAYLIST_GENRES } from "./catalog.ts";
import { fillWorld, fillHost, forbiddenOverwrites, upsertsOf, byLevel } from "./test-fill-host.ts";

const id = (label: string) => PLAYLIST_GENRES.find((g) => g.label === label)!.id;
const NEW = ["Blues", "Soundtracks", "Afro"];

test("home genres: the owner's genres are all covered, with Deezer's genre ids and Metal playlists", () => {
  const want: Record<string, number> = { Metal: 464, Rock: 152, "Hip-Hop": 116, Pop: 132, Electronic: 106, Dance: 113, "R&B": 165, Jazz: 129, Classical: 98, "Country & Folk": 466, Latin: 197, Alternative: 85, Blues: 153, Soundtracks: 173, Afro: 2 };
  for (const [label, gid] of Object.entries(want)) assert.equal(id(label), gid, label);
  const manifest = JSON.parse(readFileSync(new URL("../manifest.json", import.meta.url), "utf8"));
  const shelves: any[] = manifest.ether.contributes.mediaKinds[0].library.shelves;
  const metal = shelves.find((s) => s.key === "metal-playlists");
  assert.deepEqual([metal.level, metal.filters.genres, metal.filters.curation], ["playlist", ["Metal"], ["Genre Playlist"]]);
  for (const l of NEW) assert.ok(shelves.some((s) => s.level === "playlist" && s.filters?.genres?.[0] === l), `${l} row`);
});

test("home genres: the new genres are worked last (fill and read order), after Metal and the original 14", () => {
  const w = fillWorld();
  w.addAlbum(601, 61, [6011]);
  w.addAlbum(602, 62, [6021]);
  w.addAlbum(603, 63, [6031]);
  w.playlists.set(961, [6011]);
  w.playlists.set(962, [6021]);
  w.playlists.set(963, [6031]);
  w.genreLists[id("Reggae")] = [961];
  w.genreLists[id("Blues")] = [962];
  w.genreLists[id("Metal")] = [963];
  const h = fillHost(w);
  h.run(8);
  const pri = (n: string) => (JSON.parse(h.kvMap.get("kv:fill:v1")!).v.pl[n] || {}).p;
  assert.ok(pri("963") < pri("961") && pri("961") < pri("962"), `${pri("963")} ${pri("961")} ${pri("962")}`);
});

test("home genres: the extra genres are paced like the rest, 6 list reads a call and every list known within 3 calls", () => {
  const w = fillWorld();
  PLAYLIST_GENRES.forEach((g, i) => { w.genreLists[g.id] = [9000 + i]; w.playlists.set(9000 + i, []); });
  const h = fillHost(w);
  h.run(1);
  const one = Object.keys(JSON.parse(h.kvMap.get("kv:genre_lists:v1")!).v).length;
  assert.ok(one <= 6, `${one} lists after one call`);
  h.run(2, { spacingMs: 15 * 60_000 });
  const stored = JSON.parse(h.kvMap.get("kv:genre_lists:v1")!).v as Record<string, number[]>;
  for (const g of PLAYLIST_GENRES) assert.ok(stored[g.label], `${g.label} list known after 3 calls`);
});

test("home genres: members of a new-genre playlist are filled create-only, and no row goes over one the host holds", () => {
  const w = fillWorld();
  w.addAlbum(701, 71, [7011, 7012]); // new
  w.addAlbum(702, 72, [7021]); // held in full
  w.addAlbum(703, 73, [7031]); // held as a summary
  w.playlists.set(970, [7011, 7021, 7031]);
  w.genreLists[id("Blues")] = [970];
  const h = fillHost(w);
  h.store.put({ id: "ar-72", level: "artist", fields: { genres: ["Blues"] } });
  h.store.put({ id: "al-702", level: "album", parentId: "ar-72", leafCount: 1, fields: { genres: ["Blues"] } });
  h.store.put({ id: "tr-7021", level: "track", parentId: "al-702" });
  h.store.put({ id: "ar-77", level: "artist" });
  h.store.put({ id: "al-703", level: "album", parentId: "ar-77", hints: { hydrated: false } });
  const ups = upsertsOf(h.run(20));
  const ids = (l: string) => byLevel(ups, l).map((i) => i.id);
  assert.ok(ids("album").includes("al-701") && ids("track").includes("tr-7011") && ids("track").includes("tr-7012"));
  assert.ok(!ids("album").includes("al-702") && !ids("artist").includes("ar-72"), "held rows are never sent over");
  assert.equal(ups.filter((i) => i.id === "al-703")[0].parentId, "ar-77");
  assert.deepEqual(forbiddenOverwrites(h.store), []);
  for (const pl of byLevel(ups, "playlist")) assert.equal((pl as any).members.length, 3, "the playlist lists all its members");
});

test("home genres: failing closed keeps new-genre rows out", () => {
  const w = fillWorld();
  w.addAlbum(801, 81, [8011]);
  w.playlists.set(980, [8011]);
  w.genreLists[id("Afro")] = [980];
  const h = fillHost(w);
  h.store.failWith = new Error("unavailable");
  const ups = upsertsOf(h.run(6)).filter((i) => i.level !== "playlist");
  assert.deepEqual(ups, []);
});
