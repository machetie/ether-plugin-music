/**
 * Test double of the host's item store for one plugin kind, used as the judge in the fill and chart tests.
 * - kinds.items(kind, cursor, limit): keyset paging by external id in byte order (`<`, as COLLATE "C"), like
 *   ether-src internal/pluginitems/store.go KindItems (limit + 1 read, nextCursor = last id of a full page).
 * - apply(page): stores a /changes response the way the host does: every upsert replaces the whole row. Before
 *   writing it records each upsert of an artist or album id the store already held (`overwrites`), with the
 *   row it replaced, so a test can assert I1 without trusting the plugin.
 * - `latencyMs` advances the shared clock on every kinds.items call; `failWith` makes the service throw.
 */
import type { KindItem } from "./types.ts";

export interface StoreRow {
  id: string;
  level: string;
  parentId?: string;
  leafCount?: number;
  childCount?: number;
  fields?: Record<string, unknown>;
  hints?: Record<string, unknown>;
  members?: string[];
}

export class FakeHostStore {
  rows = new Map<string, StoreRow>();
  /** `carrier`: an album re-sent in a response that changes the "Charting" tag of one of its stored tracks. */
  overwrites: Array<{ id: string; level: string; before: StoreRow; after: KindItem; carrier?: boolean; tracksInPage: number }> = [];
  calls = 0;
  latencyMs = 0;
  failWith: Error | null = null;
  /** Throw `failWith` only from this call number on (1-based; 0 = from the first). */
  failFrom = 0;
  /** Called at the start of every kinds.items call (the harness records when reads start). */
  onCall: () => void = () => {};
  private sorted: string[] | null = null;
  private advance: (ms: number) => void;

  constructor(advance: (ms: number) => void = () => {}) {
    this.advance = advance;
  }

  put(row: StoreRow): void {
    if (!this.rows.has(row.id)) this.sorted = null;
    this.rows.set(row.id, row);
  }

  private keys(): string[] {
    if (!this.sorted) this.sorted = Array.from(this.rows.keys()).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    return this.sorted;
  }

  /** Like the real host (a nil Go slice marshals to null), an empty page has `items: null`; false gives `[]`. */
  nullEmpty = true;
  items = (_kind: string, cursor: string, limit: number): { items: StoreRow[] | null; nextCursor?: string; total: number } => {
    this.calls++;
    this.onCall();
    if (this.latencyMs) this.advance(this.latencyMs);
    if (this.failWith && this.calls >= this.failFrom) throw this.failWith;
    const keys = this.keys();
    // First key > cursor (binary search).
    let lo = 0;
    let hi = keys.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (keys[mid] > cursor) hi = mid;
      else lo = mid + 1;
    }
    const n = Math.max(1, limit);
    const slice = keys.slice(lo, lo + n + 1);
    const out = slice.slice(0, n).map((k) => JSON.parse(JSON.stringify(this.rows.get(k))) as StoreRow);
    if (out.length === 0) return { items: this.nullEmpty ? null : [], total: keys.length };
    return { items: out, ...(slice.length > n ? { nextCursor: out[out.length - 1].id } : {}), total: keys.length };
  };

  /** Store one /changes response as the host would (whole-row replace), recording artist/album overwrites. */
  apply(page: { upserts?: KindItem[]; deletes?: string[] }): void {
    const charting = (f?: Record<string, unknown>) => Array.isArray(f?.curation) && (f!.curation as string[]).includes("Charting");
    const carriers = new Set<string>();
    const tracksOf = new Map<string, number>();
    for (const it of page.upserts || []) if (it.level === "track" && it.parentId) tracksOf.set(it.parentId, (tracksOf.get(it.parentId) || 0) + 1);
    for (const it of page.upserts || []) {
      const prev = this.rows.get(it.id);
      if (it.level === "track" && prev && it.parentId && charting(prev.fields) !== charting(it.fields)) carriers.add(it.parentId);
    }
    for (const it of page.upserts || []) {
      const prev = this.rows.get(it.id);
      if (prev && (it.level === "artist" || it.level === "album")) this.overwrites.push({ id: it.id, level: it.level, before: prev, after: it, tracksInPage: tracksOf.get(it.id) || 0, ...(carriers.has(it.id) ? { carrier: true } : {}) });
      this.put({
        id: it.id,
        level: it.level,
        ...(it.parentId ? { parentId: it.parentId } : {}),
        ...(it.leafCount ? { leafCount: it.leafCount } : {}),
        ...(it.childCount ? { childCount: it.childCount } : {}),
        ...(it.fields ? { fields: JSON.parse(JSON.stringify(it.fields)) } : {}),
        ...(it.hints ? { hints: JSON.parse(JSON.stringify(it.hints)) } : {}),
        ...(it.members ? { members: [...it.members] } : {}),
      });
    }
    for (const id of page.deletes || []) {
      if (this.rows.delete(id)) this.sorted = null;
    }
  }

  /** The members of a stored list that the host would show (it skips members it does not hold). */
  shown(listId: string): string[] {
    const l = this.rows.get(listId);
    return (l?.members || []).filter((m) => this.rows.has(m));
  }
}
