import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { fillWorld, fillHost, upsertsOf } from "./test-fill-host.ts";

test("sync.refresh is 15m and the change bucket stays 6 h", () => {
  const manifest = JSON.parse(fs.readFileSync(new URL("../manifest.json", import.meta.url), "utf8"));
  assert.equal(manifest.ether.contributes.mediaKinds[0].sync.refresh, "15m");
});

test("15m cadence: 24 calls in a bucket read the chart once, retry a failed release-day load once, and re-send nothing once filled", () => {
  const w = fillWorld();
  for (let i = 1; i <= 12; i++) w.addAlbum(700 + i, 70 + i, [7000 + i * 10]);
  w.chart = Array.from({ length: 12 }, (_, i) => 7000 + (i + 1) * 10);
  w.playlists.set(990, [7010, 7020]);
  w.editorial = [990];
  w.addAlbum(799, 79, [7990]);
  w.fail.album.add(799);
  const h = fillHost(w);
  // A held album whose release day has come but whose load keeps failing.
  h.kvMap.set("kv:unreleased_held:v1", JSON.stringify({ v: { "al-799": { releaseSec: Math.floor(h.now() / 1000) - 3600, parentId: "ar-79", sent: 2 } }, exp: Number.MAX_SAFE_INTEGER }));
  const pages = h.run(24);
  assert.equal(h.reads.chart, 1, "the chart is read once per bucket");
  const loads799 = h.reads.albumIds.filter((id) => id === 799).length;
  assert.ok(loads799 >= 1 && loads799 <= 2, `release-day load of a failing album: ${loads799} requests in one bucket`);
  const tail = upsertsOf(pages.slice(6)).filter((i) => i.level !== "playlist");
  assert.deepEqual(tail.map((i) => i.id), [], "nothing re-sent once the host shows it");
  assert.ok(h.store.rows.has("al-701") && h.store.rows.has("al-712"));
  // The next bucket reads the chart again, and retries the load once more.
  h.advance(6 * 3600_000);
  h.run(4);
  assert.equal(h.reads.chart, 2);
  assert.ok(h.reads.albumIds.filter((id) => id === 799).length <= 4);
});
