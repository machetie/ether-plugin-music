/** Test helper: records artist ids as already sent (kv:artists_sent:v1), as an earlier sync would have. */
export function markArtistsSent(kv: Map<string, string>, ids: number[]): void {
  kv.set("kv:artists_sent:v1", JSON.stringify({ v: ids.map((n) => n.toString(36)).join(","), exp: Number.MAX_SAFE_INTEGER }));
}
export const range = (a: number, b: number) => Array.from({ length: b - a + 1 }, (_, i) => a + i);
