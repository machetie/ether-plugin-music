import test from "node:test";
import assert from "node:assert/strict";
import type { HostEnv } from "./types.ts";
import { cursorBelow, EXTERNAL_ID_MAX, HostLookup } from "./host-holds.ts";
import { FakeHostStore } from "./test-host-store.ts";

const envWith = (store: FakeHostStore | null): HostEnv =>
  ({ ...(store ? { kinds: { items: store.items } } : {}) }) as unknown as HostEnv;
const lookup = (store: FakeHostStore | null, opts: { canStart?: () => boolean; maxCalls?: number; log?: (m: string) => void } = {}) =>
  new HostLookup(envWith(store), { canStart: opts.canStart || (() => true), maxCalls: opts.maxCalls ?? 1000, log: opts.log });

test("cursorBelow: one code point lower at the end, padded with ~ to the longest id", () => {
  assert.equal(cursorBelow("al-9410100"), "al-941010/" + "~".repeat(EXTERNAL_ID_MAX - 10));
  assert.equal(cursorBelow("ar-115"), "ar-114" + "~".repeat(EXTERNAL_ID_MAX - 6));
  assert.equal(cursorBelow("tr-3135553"), "tr-3135552" + "~".repeat(EXTERNAL_ID_MAX - 10));
  for (const id of ["al-9410100", "ar-1", "ar-115", "tr-3135553", "al-1121904292", "tr-10", "al-0"]) {
    const c = cursorBelow(id);
    assert.equal(c.length, EXTERNAL_ID_MAX, id);
    assert.ok(c < id, `${c} < ${id}`);
  }
  assert.throws(() => cursorBelow(""));
  assert.throws(() => cursorBelow("al 1"));
});

test("cursorBelow is exact: the stored neighbours that sort closest below an id never answer for it", () => {
  // Ids that sort just below the asked one in byte order: a shorter prefix, longer ids sharing the prefix,
  // the id one lower, and the longest valid id below it (a run of "~", the highest id character).
  const asked = "al-9410100";
  const store = new FakeHostStore();
  const below = ["al-941010", "al-94100999999", "al-9410099", "al-941010-", "al-941010.~~", "al-941010." + "~".repeat(EXTERNAL_ID_MAX - 10)];
  for (const id of below) {
    assert.ok(id < asked, id);
    store.put({ id, level: "album" });
  }
  const look = lookup(store);
  assert.ok(look.ask([asked]));
  assert.equal(look.holds(asked), false, "absent although many neighbours sort just below it");
  store.put({ id: asked, level: "album", parentId: "ar-115" });
  const again = lookup(store);
  again.ask([asked]);
  assert.equal(again.holds(asked), true);
  assert.equal(again.row(asked)?.parentId, "ar-115");
  // And the ids that sort just above it are not mistaken for it.
  const above = new FakeHostStore();
  for (const id of ["al-94101000", "al-9410100~", "al-9410101", "al-9410100-1"]) above.put({ id, level: "album" });
  const up = lookup(above);
  up.ask([asked]);
  assert.equal(up.holds(asked), false);
});

test("ids of different lengths and levels, ids ending in 0, the last id and an empty store", () => {
  const store = new FakeHostStore();
  for (const id of ["ar-115", "ar-1150", "al-10", "al-100", "al-9410100", "tr-1", "tr-10", "tr-999999999"]) store.put({ id, level: id.startsWith("ar") ? "artist" : id.startsWith("al") ? "album" : "track" });
  const look = lookup(store);
  const ask = ["ar-115", "ar-1150", "ar-11", "ar-116", "al-10", "al-1", "al-1000", "al-9410100", "tr-10", "tr-100", "tr-999999999", "tr-9999999999", "zz-1"];
  assert.ok(look.ask(ask));
  const held = ask.filter((id) => look.holds(id) === true);
  const absent = ask.filter((id) => look.holds(id) === false);
  assert.deepEqual(held.sort(), ["al-10", "al-9410100", "ar-115", "ar-1150", "tr-10", "tr-999999999"].sort());
  assert.deepEqual(absent.sort(), ["al-1", "al-1000", "ar-11", "ar-116", "tr-100", "tr-9999999999", "zz-1"].sort());
  const empty = lookup(new FakeHostStore());
  empty.ask(["ar-1", "al-2"]);
  assert.equal(empty.holds("ar-1"), false);
  assert.equal(empty.holds("al-2"), false);
});

test("neighbouring ids are answered from one page", () => {
  const store = new FakeHostStore();
  for (let i = 0; i < 12; i++) store.put({ id: `tr-31355${50 + i}`, level: "track" });
  const look = lookup(store);
  const ids = Array.from({ length: 12 }, (_, i) => `tr-31355${50 + i}`);
  look.ask(ids);
  assert.ok(ids.every((id) => look.holds(id) === true));
  assert.ok(store.calls <= 3, `${store.calls} calls for 12 neighbours`);
  // Already answered ids are not asked again.
  const before = store.calls;
  look.ask(ids);
  assert.equal(store.calls, before);
});

test("fail closed: no service, an error, a malformed page; unknown is never 'not held'", () => {
  const logs: string[] = [];
  const none = lookup(null, { log: (m) => logs.push(m) });
  assert.equal(none.usable, false);
  assert.equal(none.ask(["ar-1"]), false);
  assert.equal(none.holds("ar-1"), undefined);

  const store = new FakeHostStore();
  store.put({ id: "ar-1", level: "artist" });
  store.failWith = new Error("permission denied: catalog_provider");
  const broken = lookup(store, { log: (m) => logs.push(m) });
  assert.equal(broken.ask(["ar-1", "ar-2"]), false);
  assert.equal(broken.holds("ar-1"), undefined);
  assert.equal(broken.holds("ar-2"), undefined);
  assert.equal(broken.usable, false);
  // After a failure nothing more is asked in this call.
  store.failWith = null;
  assert.equal(broken.ask(["ar-1"]), false);
  assert.equal(broken.holds("ar-1"), undefined);
  assert.equal(logs.filter((l) => l.includes("permission denied")).length, 1, "one line per call");

  const odd = new HostLookup({ kinds: { items: () => ({ items: "nope" }) } } as unknown as HostEnv, { canStart: () => true, maxCalls: 10 });
  assert.equal(odd.ask(["ar-1"]), false);
  assert.equal(odd.holds("ar-1"), undefined);
});

test("a fatal host fault is not swallowed", () => {
  const store = new FakeHostStore();
  store.failWith = new Error('__ETHER_FAULT__{"code":"deadline_exceeded","message":"call deadline"}');
  const look = lookup(store);
  assert.throws(() => look.ask(["ar-1"]), /deadline_exceeded/);
});

test("the deadline and the call cap leave the rest unknown", () => {
  const store = new FakeHostStore();
  for (const id of ["ar-1", "ar-2", "ar-20", "ar-21", "ar-22", "ar-30", "ar-500"]) store.put({ id, level: "artist" });
  let open = true;
  const look = lookup(store, { canStart: () => open });
  look.ask(["ar-1"]);
  open = false;
  look.ask(["ar-30", "ar-500"]);
  assert.equal(look.holds("ar-1"), true);
  assert.equal(look.holds("ar-30"), undefined);
  const capped = lookup(store, { maxCalls: 1 });
  capped.ask(["ar-1", "ar-30", "ar-500"]);
  assert.equal(capped.holds("ar-1"), true);
  assert.equal(capped.holds("ar-500"), undefined);
  assert.equal(capped.usable, true, "a cap is not a failure");
});

test("F1: an empty page is {items: null} on the real host: ids after every stored id are not held, nothing fails", () => {
  const store = new FakeHostStore();
  for (const id of ["al-1", "ar-1", "tr-500", "tr-900"]) store.put({ id, level: "track" });
  assert.equal(store.items("music", "tr-950", 4).items, null, "the double answers like the host");
  const look = lookup(store);
  assert.ok(look.ask(["tr-950", "tr-9999", "zz-1"]));
  assert.equal(look.usable, true);
  assert.equal(look.holds("tr-950"), false);
  assert.equal(look.holds("zz-1"), false);
  // And the same when the host sends an empty array or leaves items out.
  for (const page of [{ items: [] }, {}]) {
    const l = new HostLookup({ kinds: { items: () => page } } as unknown as HostEnv, { canStart: () => true, maxCalls: 10 });
    assert.ok(l.ask(["ar-1"]));
    assert.equal(l.holds("ar-1"), false);
  }
  // Genuine errors still fail closed: a non-list items value, a missing page.
  for (const page of [{ items: "x" }, { items: 5 }, null]) {
    const l = new HostLookup({ kinds: { items: () => page } } as unknown as HostEnv, { canStart: () => true, maxCalls: 10 });
    assert.equal(l.ask(["ar-1"]), false);
    assert.equal(l.holds("ar-1"), undefined);
  }
});
