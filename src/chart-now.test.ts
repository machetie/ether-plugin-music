import test from "node:test";
import { readFileSync as __rfs } from "node:fs";
import assert from "node:assert/strict";
import type { KindItem } from "./types.ts";
import { fillWorld, fillHost, forbiddenOverwrites, upsertsOf, byLevel } from "./test-fill-host.ts";
import { STALE_CHARTING_ALBUMS } from "./charting-stale-seed.ts";

const curation = (row: { fields?: Record<string, unknown> } | undefined) => ((row?.fields || {}).curation as string[] | undefined) || [];

// Albums 601..612 (artist 60+i), one chart track each (6010+i). The chart lists the first `n`.
function chartWorld(n: number) {
  const w = fillWorld();
  for (let i = 1; i <= 12; i++) w.addAlbum(600 + i, 60 + i, [6000 + i * 10, 6000 + i * 10 + 1], "2026-10-01");
  w.chart = Array.from({ length: n }, (_, i) => 6000 + (i + 1) * 10);
  return w;
}

// The host holds every album and track in full under its own artist; the plugin holds full copies.
function heldEverything(h: ReturnType<typeof fillHost>, tagged: number[] = []) {
  const cat = h.make();
  for (let i = 1; i <= 12; i++) {
    const a = cat.loadCanonicalAlbum(600 + i, { allowMusicBrainz: false })!;
    const item = cat.buildAlbumItem(a);
    h.store.put({ id: `ar-${60 + i}`, level: "artist" });
    h.store.put({ id: item.id, level: "album", parentId: `ar-${60 + i}`, leafCount: 2, fields: { ...(item.fields as any), curation: tagged.includes(600 + i) ? ["Charting", "New Release"] : ["New Release"] } });
    for (const t of cat.buildTrackItems(a)) h.store.put({ id: t.id, level: "track", parentId: item.id, fields: { ...(t.fields as any) } });
  }
}

test("a) one refresh tags today's chart albums and tracks; New Release and every other field stay", () => {
  const w = chartWorld(10);
  const h = fillHost(w);
  // 611 and 612 carry Charting from an earlier build that no record or stale list names: they keep it
  // (the documented residual; the stale list covers the ones production holds).
  heldEverything(h, [611, 612]);
  h.run(2);
  for (let i = 1; i <= 10; i++) {
    assert.ok(curation(h.store.rows.get(`al-${600 + i}`)).includes("Charting"), `al-${600 + i}`);
    assert.ok(curation(h.store.rows.get(`tr-${6000 + i * 10}`)).includes("Charting"), `tr-${6000 + i * 10}`);
    assert.ok(!curation(h.store.rows.get(`tr-${6000 + i * 10 + 1}`)).includes("Charting"), "a track not on the chart is not tagged");
  }
  for (const id of ["al-611", "al-612"]) assert.ok(curation(h.store.rows.get(id)).includes("New Release"), `${id} keeps New Release`);
  for (let i = 1; i <= 10; i++) assert.ok(curation(h.store.rows.get(`al-${600 + i}`)).includes("New Release"), "New Release kept");
  assert.deepEqual(forbiddenOverwrites(h.store), [], "tag-only re-sends of held albums, under their host parent");
  // Once the host shows the right state, nothing more is sent in this bucket.
  const later = upsertsOf(h.run(3)).filter((i) => i.level !== "playlist");
  assert.deepEqual(later.map((i) => i.id), []);
});

test("a2) the chart moves in the next bucket: newcomers tagged, leavers cleared, never deleted", () => {
  const w = chartWorld(10);
  const h = fillHost(w);
  heldEverything(h);
  h.run(2);
  w.chart = Array.from({ length: 10 }, (_, i) => 6000 + (i + 3) * 10); // 603..612
  h.advance(6 * 3600_000);
  const pages = h.run(2);
  for (const p of pages) assert.deepEqual(p.res.deletes, []);
  for (let i = 3; i <= 12; i++) assert.ok(curation(h.store.rows.get(`al-${600 + i}`)).includes("Charting"), `al-${600 + i}`);
  for (const i of [1, 2]) {
    assert.ok(!curation(h.store.rows.get(`al-${600 + i}`)).includes("Charting"), `al-${600 + i} cleared`);
    assert.ok(!curation(h.store.rows.get(`tr-${6000 + i * 10}`)).includes("Charting"), `tr cleared`);
  }
  assert.deepEqual(forbiddenOverwrites(h.store), []);
});

test("c) a failed or short chart read changes nothing", () => {
  const w = chartWorld(10);
  const h = fillHost(w);
  heldEverything(h, [611]);
  w.chart = [6010, 6020]; // a short list is a failed read
  const ups = upsertsOf(h.run(3)).filter((i) => i.level !== "playlist");
  assert.deepEqual(ups, []);
  assert.ok(curation(h.store.rows.get("al-611")).includes("Charting"), "not cleared on a failed read");
});

test("chart-only probe (round 5 R5-2): a chart album the host lacks is never sent by the tags; the fill queue creates it with its artist", () => {
  const w = chartWorld(10);
  const h = fillHost(w);
  // The host holds nothing at all.
  const pages = h.run(3);
  for (const p of pages) {
    for (const it of p.res.upserts) {
      if (it.level !== "album") continue;
      const parentInPage = p.res.upserts.some((u) => u.id === it.parentId && u.level === "artist");
      assert.ok(parentInPage || h.store.rows.has(it.parentId!), `${it.id} sent without its parent`);
      assert.equal(byLevel(p.res.upserts, "track").filter((t) => t.parentId === it.id).length, it.leafCount, "with all its tracks");
    }
  }
  for (let i = 1; i <= 10; i++) {
    assert.ok(h.store.rows.has(`ar-${60 + i}`) && h.store.rows.has(`al-${600 + i}`), `al-${600 + i}`);
    assert.ok(curation(h.store.rows.get(`al-${600 + i}`)).includes("Charting"), "created tagged");
    assert.ok(curation(h.store.rows.get(`tr-${6000 + i * 10}`)).includes("Charting"));
  }
  assert.deepEqual(forbiddenOverwrites(h.store), []);
});

test("no copy, no load: a held chart album without a plugin copy is left alone by the tags", () => {
  const w = chartWorld(10);
  const h = fillHost(w);
  h.store.put({ id: "ar-61", level: "artist" });
  h.store.put({ id: "al-601", level: "album", parentId: "ar-61", leafCount: 2, fields: { curation: [] } });
  h.store.put({ id: "tr-6010", level: "track", parentId: "al-601", fields: {} });
  const ups = upsertsOf(h.run(2));
  assert.ok(!h.reads.albumIds.includes(601), "no read of the held album");
  assert.deepEqual(ups.filter((i) => i.id === "al-601" || i.parentId === "al-601"), []);
  assert.deepEqual(forbiddenOverwrites(h.store), []);
});

test("d/e) a re-walk does not bring stale Charting back: the seed adds none, a stored copy's tag is ignored; New Release kept", () => {
  const w = chartWorld(10);
  const h = fillHost(w);
  const cat = h.make();
  const a = cat.loadCanonicalAlbum(605, { allowMusicBrainz: false })!;
  // A copy stored by an earlier build with the seed's tag.
  const stale = { ...a, curation: ["Charting", "New Release", "Classic"] };
  const item = cat.buildAlbumItem(stale);
  assert.deepEqual(curation(item).filter((t) => t === "Charting"), []);
  assert.ok(curation(item).includes("Classic"));
  // The rating no longer depends on the tag (a tag-only re-send keeps it).
  const charted = h.make();
  (charted as any).chartNowMemo = { bucket: "b", albums: { "al-605": {} }, tracks: {}, clear: [] };
  const tagged = charted.buildAlbumItem(stale);
  assert.ok(curation(tagged).includes("Charting"));
  assert.equal(tagged.rating, item.rating);
  // The curated seed's sources of the tag are gone.
  const src = __rfs(new URL("./catalog.ts", import.meta.url), "utf8") as string;
  assert.equal((src.match(/addCuration: \[[^\]]*"Charting"/g) || []).length, 0);
  assert.equal((src.match(/const cur: string\[\] = \["Charting"\]/g) || []).length, 0);
});

test("the one-time stale list: held stale albums with a copy are cleared under their host parent; ones on today's chart keep the tag", () => {
  const w = fillWorld();
  const [onChart, off] = [STALE_CHARTING_ALBUMS[0][0], STALE_CHARTING_ALBUMS[1][0]];
  const num = (id: string) => Number(id.slice(3));
  w.addAlbum(num(onChart), 115, [num(onChart) * 10]);
  w.addAlbum(num(off), 115, [num(off) * 10]);
  w.addAlbum(9001, 91, [90010]);
  for (let i = 0; i < 12; i++) w.addAlbum(9100 + i, 92, [91000 + i]);
  w.chart = [num(onChart) * 10, ...Array.from({ length: 12 }, (_, i) => 91000 + i)];
  const h = fillHost(w);
  const cat = h.make();
  h.store.put({ id: "ar-115", level: "artist" });
  h.store.put({ id: "ar-92", level: "artist" });
  for (const id of [onChart, off]) {
    const a = cat.loadCanonicalAlbum(num(id), { allowMusicBrainz: false })!;
    h.store.put({ id, level: "album", parentId: "ar-115", leafCount: 1, fields: { curation: ["Charting"] } });
    h.store.put({ id: a.tracks[0].id, level: "track", parentId: id, fields: {} });
  }
  h.run(2);
  assert.ok(curation(h.store.rows.get(onChart)).includes("Charting"));
  assert.ok(!curation(h.store.rows.get(off)).includes("Charting"));
  assert.equal(h.store.rows.get(off)!.parentId, "ar-115");
  assert.deepEqual(forbiddenOverwrites(h.store), []);
  assert.ok(h.kvMap.has("kv:charting_cleaned:v1"));
});

test("output check on chart rows: a tag re-send never moves an album or sends a track the host holds elsewhere", () => {
  const w = chartWorld(10);
  const h = fillHost(w);
  heldEverything(h);
  // The host holds al-603 under another parent (an expansion override): the re-send keeps that parent.
  h.store.put({ ...h.store.rows.get("al-603")!, parentId: "ar-999" });
  h.store.put({ id: "ar-999", level: "artist" });
  const pages = h.run(2);
  const sent = upsertsOf(pages).filter((u: KindItem) => u.id === "al-603");
  assert.ok(sent.length >= 1 && sent.every((u) => u.parentId === "ar-999"));
  assert.deepEqual(forbiddenOverwrites(h.store), []);
});

test("a held summary on the chart is never re-sent by the tags (it would look full without tracks); the fill sends it whole, tagged", () => {
  const w = chartWorld(10);
  const h = fillHost(w);
  heldEverything(h);
  // al-601 is held as a summary from an artist expansion, the plugin has a full copy, and it is on the chart.
  h.store.put({ id: "al-601", level: "album", parentId: "ar-61", hints: { hydrated: false }, fields: { curation: [] } });
  h.store.rows.delete("tr-6010");
  h.store.rows.delete("tr-6011");
  const cat = h.make() as any;
  cat.fillQueue = () => {}; // the fill gets no time in this call
  const res = cat.changes(`v6-${Math.floor(h.now() / (6 * 3600_000))}`);
  h.store.apply(res);
  assert.ok(!res.upserts.some((u: KindItem) => u.id === "al-601"), "not re-sent by the tags");
  assert.equal(MusicCatalogTrackless(h.store.rows.get("al-601")), true, "still a summary");
  h.advance(15 * 60_000);
  h.run(2);
  const row = h.store.rows.get("al-601")!;
  assert.equal(row.leafCount, 2);
  assert.ok(h.store.rows.has("tr-6010") && h.store.rows.has("tr-6011"));
  assert.ok(curation(row).includes("Charting"));
  assert.deepEqual(forbiddenOverwrites(h.store), []);
});

const MusicCatalogTrackless = (r: { hints?: Record<string, unknown>; leafCount?: number } | undefined) => Boolean(r) && (r!.hints?.hydrated === false || !(Number(r!.leafCount) > 0));
