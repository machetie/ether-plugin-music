import test from "node:test";
import assert from "node:assert/strict";
import { PLAYLIST_GENRES } from "./catalog.ts";
import { fillWorld, fillHost, forbiddenOverwrites, byLevel, seedArtist } from "./test-fill-host.ts";

// Production-shaped (spec "Tests"): the host holds 1,800 artists and 32,000 albums, two thirds of them track-less
// summaries; the plugin KV holds no album copies; 14 genres x 8 playlists x 50 members; Deezer's chart lists 100
// tracks over full, summary and new albums; 20 curated seed artists. The cursor comes back as the host stores it, so
// the first call of each 6 h bucket runs the seed refresh (new-bucket branch). 40 calls, 15 minutes apart.
for (const fetchMany of [false, true]) test(`production-shaped pass${fetchMany ? " (fetchMany host)" : ""}: 40 calls never overwrite a held artist or full album, never orphan an album, never shrink a playlist`, () => {
  const w = fillWorld();
  let seed = 7;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
  const ARTISTS = 1_800;
  const ALBUMS = 32_000;
  // Album k (1..ALBUMS) is by artist 1 + (k % ARTISTS), tracks 10k+1, 10k+2.
  const artistOf = (k: number) => 1 + (k % ARTISTS);
  // Member albums the host does not hold at all, by artists it may not hold either (ids above the held range).
  const NEW_ALBUMS = 2_000;
  for (let k = 1; k <= ALBUMS + NEW_ALBUMS; k++) {
    const artist = k <= ALBUMS ? artistOf(k) : (rnd() < 0.5 ? 1 + Math.floor(rnd() * ARTISTS) : 5_000 + Math.floor(rnd() * 1_500));
    w.addAlbum(k, artist, [10 * k + 1, 10 * k + 2]);
  }
  // 20 curated seed artists (held), each listing two of its full albums: the seed refresh re-sends these every bucket (.32).
  const seedArtists = Array.from({ length: 20 }, (_, i) => seedArtist(1 + i));
  const preExisting = new Set<string>();
  for (const a of seedArtists) {
    // Full albums of this artist: k = a + n * ARTISTS - 1 with k % 3 === 0.
    const ks: number[] = [];
    for (let k = a.deezerId - 1 + ARTISTS; ks.length < 2 && k <= ALBUMS; k += ARTISTS) if (k % 3 === 0 && artistOf(k) === a.deezerId) ks.push(k);
    a.chartAlbumIds = ks;
    preExisting.add(`ar-${a.deezerId}`);
    for (const k of ks) preExisting.add(`al-${k}`);
  }
  // The worldwide chart: 40 tracks on full albums, 40 on summaries, 20 on new albums (no plugin copies of any).
  const chart: number[] = [];
  for (let k = 3; chart.length < 40; k += 3 * 97) chart.push(10 * k + 1);
  for (let k = 1; chart.length < 80; k += 3 * 89) chart.push(10 * k + 1);
  for (let k = ALBUMS + 1; chart.length < 100; k += 37) chart.push(10 * k + 2);
  w.chart = chart;
  const h = fillHost(w, { fetchMany, hostCursor: true, seed: seedArtists });
  for (let a = 1; a <= ARTISTS; a++) h.store.put({ id: `ar-${a}`, level: "artist", fields: { genres: ["Metal", "Rock"], curation: ["Trending"] } });
  for (let k = 1; k <= ALBUMS; k++) {
    if (k % 3 === 0) {
      // Full: album and both tracks.
      h.store.put({ id: `al-${k}`, level: "album", parentId: `ar-${artistOf(k)}`, leafCount: 2, fields: { genres: ["Metal"], curation: ["Classic"] } });
      h.store.put({ id: `tr-${10 * k + 1}`, level: "track", parentId: `al-${k}` });
      h.store.put({ id: `tr-${10 * k + 2}`, level: "track", parentId: `al-${k}` });
    } else {
      // A summary from an artist expansion, under the artist that was expanded.
      h.store.put({ id: `al-${k}`, level: "album", parentId: `ar-${artistOf(k)}`, hints: { hydrated: false } });
    }
  }
  // 14 genres x 8 playlists x 50 members: mostly summaries and new albums, some held in full.
  let pl = 20_000;
  PLAYLIST_GENRES.forEach((g) => {
    const ids: number[] = [];
    for (let p = 0; p < 8; p++) {
      const id = ++pl;
      ids.push(id);
      const members: number[] = [];
      for (let m = 0; m < 50; m++) {
        const k = rnd() < 0.3 ? ALBUMS + 1 + Math.floor(rnd() * NEW_ALBUMS) : 1 + Math.floor(rnd() * ALBUMS);
        const t = 10 * k + 1 + (rnd() < 0.5 ? 0 : 1);
        if (!members.includes(t)) members.push(t);
      }
      w.playlists.set(id, members);
    }
    w.genreLists[g.id] = ids;
  });
  const chartAlbums = new Set(chart.map((t) => `al-${Math.floor(t / 10)}`));
  const heldArtistsBefore = new Set([...h.store.rows.keys()].filter((k) => k.startsWith("ar-")));
  const fullAlbumsBefore = new Set([...h.store.rows.entries()].filter(([k, r]) => k.startsWith("al-") && Number(r.leafCount) > 0).map(([k]) => k));
  assert.equal(heldArtistsBefore.size, ARTISTS);
  assert.ok(![...h.kvMap.keys()].some((k) => k.startsWith("album_v2:")), "no album copies");
  const shownAt: number[] = [];
  const pages = h.run(40);
  for (const { res } of pages) {
    const inPage = new Set(res.upserts.map((u) => u.id));
    for (const it of res.upserts) {
      if (it.level === "artist") assert.ok(!heldArtistsBefore.has(it.id) || preExisting.has(it.id), `held artist ${it.id} upserted`);
      if (it.level === "album") {
        const charting = ((it.fields as any)?.curation || []).includes("Charting");
        assert.ok(!fullAlbumsBefore.has(it.id) || preExisting.has(it.id) || charting || chartAlbums.has(it.id), `full album ${it.id} upserted`);
        assert.ok(heldArtistsBefore.has(it.parentId!) || h.store.rows.has(it.parentId!) || inPage.has(it.parentId!), `${it.id} orphaned under ${it.parentId}`);
        assert.equal(byLevel(res.upserts, "track").filter((t) => t.parentId === it.id).length, it.leafCount, `${it.id} with all its tracks`);
      }
      if (it.level === "playlist") assert.equal((it as any).members.length, w.playlists.get(Number(it.id.slice(3)))!.length, `${it.id} lists every member`);
    }
  }
  assert.deepEqual(forbiddenOverwrites(h.store, preExisting).slice(0, 5), []);
  // The chart rows: what the host shows tagged after 40 calls (no plugin copies at the start, no loads by the tags).
  const taggedTracks = chart.filter((t) => ((h.store.rows.get(`tr-${t}`)?.fields as any)?.curation || []).includes("Charting")).length;
  const taggedAlbums = [...chartAlbums].filter((id) => ((h.store.rows.get(id)?.fields as any)?.curation || []).includes("Charting")).length;
  // Progress: the Metal rows fill first; most members are shown after 40 calls (10 hours at 15m).
  const metalIds = w.genreLists[464].map((id) => `pl-${id}`);
  const shown = metalIds.reduce((n, id) => n + h.store.shown(id).length, 0);
  const total = metalIds.reduce((n, id) => n + (h.store.rows.get(id)?.members?.length || 0), 0);
  shownAt.push(shown);
  assert.ok(total > 0 && shown / total > 0.9, `Metal shown ${shown}/${total}`);
  const expanded = h.store.overwrites.filter((o) => o.level === "album").length;
  const created = [...h.store.rows.keys()].filter((k) => k.startsWith("al-") && Number(k.slice(3)) > ALBUMS).length;
  const newBucketCalls = pages.filter((p) => p.res.upserts.some((u) => u.id === "ar-1")).length;
  console.log(`prod-shape${fetchMany ? " (fetchMany)" : ""}: ${created} albums created, ${expanded} album rows re-sent over held ids (summaries filled + chart tags + seed), ${[...h.store.rows.keys()].filter((k) => k.startsWith("ar-")).length - ARTISTS} artists created; Metal ${shown}/${total} members shown; chart tagged: ${taggedTracks}/100 tracks, ${taggedAlbums}/${chartAlbums.size} albums; ${newBucketCalls} new-bucket calls`);
  assert.ok(newBucketCalls >= 2, "the new-bucket branch ran");
});
