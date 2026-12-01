/**
 * What the host holds, read back at send time through the host service `kinds.items(kind, cursor, limit)`
 * (capability catalog_provider). There is no plugin-side record of it: every answer comes from the host's
 * store in the same call that acts on it, so it cannot be stale.
 *
 * kinds.items pages the plugin's own items by `external_id > cursor ORDER BY external_id` with no lock
 * (ether-src internal/pluginitems/store.go KindItems). The column is byte-ordered on both stores
 * (`TEXT COLLATE "C"` on Postgres, SQLite's default BINARY), and an external id matches
 * ^[A-Za-z0-9][A-Za-z0-9._~-]{0,127}$ (internal/plugins/host_kinds.go), so every id character is at most "~".
 *
 * cursorBelow(id) is id with its last character lowered by one code point and padded with "~" to 128
 * characters. No valid id lies strictly between it and id: such an id would have to share the cursor's
 * first len(id) characters and then exceed the "~" padding, which needs more than 128 characters. So the
 * first item a page returns after that cursor is `id` itself when the host holds it, and something greater
 * (or nothing) when it does not. A page with more items answers every later id up to its last item, which
 * batches neighbours (the tracks of one album often have consecutive Deezer ids).
 */
import type { HostEnv } from "./types.ts";
import { rethrowHostFault } from "./kv.ts";

/** The kind every item of this plugin belongs to. */
export const HOST_KIND = "music";
/** The longest valid external id. */
export const EXTERNAL_ID_MAX = 128;
/** Items per lookup page: the asked id plus up to three neighbours. */
export const HOST_LOOKUP_PAGE = 4;
const VALID_ID = /^[A-Za-z0-9][A-Za-z0-9._~-]{0,127}$/;

/** A stored row as kinds.items returns it (only what the plugin reads). */
export interface HeldRow {
  id: string;
  level?: string;
  parentId?: string;
  leafCount?: number;
  childCount?: number;
  fields?: Record<string, unknown>;
  hints?: Record<string, unknown>;
}

export type KindsItemsFn = (kind: string, cursor: string, limit: number) => { items?: HeldRow[] | null; nextCursor?: string } | null | undefined;

/** The cursor that sorts just below `id` with no valid external id in between (see the file comment). */
export function cursorBelow(id: string): string {
  if (!VALID_ID.test(id)) throw new Error(`not an external id: ${id}`);
  const last = id.charCodeAt(id.length - 1);
  return id.slice(0, -1) + String.fromCharCode(last - 1) + "~".repeat(EXTERNAL_ID_MAX - id.length);
}

/** Byte order for ASCII ids (what the host's COLLATE "C" / BINARY compares). */
function before(a: string, b: string): boolean {
  return a < b;
}

/**
 * One call's answers. `ask(ids)` reads the host for ids not answered yet; `row(id)` is then the stored row,
 * null when the host provably does not hold it, undefined when it is unknown (not asked, no time left, the
 * service failed). Unknown is never "not held": callers send nothing for it. After any failure the lookup
 * is `failed` and answers nothing more in this call (fail closed).
 */
export class HostLookup {
  private items: KindsItemsFn | null;
  private known = new Map<string, HeldRow | null>();
  private canStart: () => boolean;
  private maxCalls: number;
  private log: (msg: string) => void;
  calls = 0;
  failed = "";

  constructor(env: HostEnv, opts: { canStart: () => boolean; maxCalls: number; log?: (msg: string) => void }) {
    const fn = env.kinds?.items;
    this.items = typeof fn === "function" ? (kind, cursor, limit) => fn.call(env.kinds, kind, cursor, limit) : null;
    this.canStart = opts.canStart;
    this.maxCalls = opts.maxCalls;
    this.log = opts.log || (() => {});
    if (!this.items) this.failed = "kinds.items is not available";
  }

  /** Whether the host service can be asked at all in this call. */
  get usable(): boolean {
    return !this.failed;
  }

  row(id: string): HeldRow | null | undefined {
    return this.known.get(id);
  }

  /** True: held; false: provably not held; undefined: unknown. */
  holds(id: string): boolean | undefined {
    const r = this.known.get(id);
    return r === undefined ? undefined : r !== null;
  }

  /** Reads the host for every id not answered yet, within the call caps. Returns false if the service failed. */
  ask(ids: Iterable<string>): boolean {
    if (this.failed) return false;
    const todo = Array.from(new Set(Array.from(ids).filter((id) => VALID_ID.test(id) && !this.known.has(id)))).sort((a, b) => (before(a, b) ? -1 : a === b ? 0 : 1));
    let i = 0;
    while (i < todo.length) {
      if (this.known.has(todo[i])) {
        i++;
        continue;
      }
      if (this.calls >= this.maxCalls || !this.canStart()) return true;
      this.calls++;
      let page: { items?: HeldRow[] | null; nextCursor?: string } | null | undefined;
      try {
        page = this.items!(HOST_KIND, cursorBelow(todo[i]), HOST_LOOKUP_PAGE);
      } catch (err) {
        rethrowHostFault(err);
        return this.fail(err instanceof Error ? err.message : String(err));
      }
      // An empty page comes back as {"items": null} (the host's nil slice, store.go KindItems): no item after the cursor.
      if (!page || typeof page !== "object" || (page.items != null && !Array.isArray(page.items))) return this.fail("kinds.items answered without an item list");
      const got = (page.items || []).filter((it) => it && typeof it.id === "string");
      // The page holds every stored id from the cursor up to its last item; with no next page, everything after it too.
      const end = page.nextCursor ? (got.length > 0 ? got[got.length - 1].id : "") : null;
      if (end === "") return this.fail("kinds.items answered a next page with no items");
      const byId = new Map(got.map((it) => [it.id, it]));
      const startAt = i;
      while (i < todo.length && (end === null || !before(end, todo[i]))) {
        this.known.set(todo[i], byId.get(todo[i]) || null);
        i++;
      }
      // The exact cursor guarantees the asked id is covered; a page that does not cover it is not trusted.
      if (i === startAt) return this.fail(`kinds.items page did not reach ${todo[i]}`);
    }
    return true;
  }

  private fail(msg: string): false {
    if (!this.failed) this.log(msg);
    this.failed = msg || "kinds.items failed";
    return false;
  }
}
