// Picture fingerprints, so near-identical photos (bursts, the same shot twice) show once in the picker.
// dHash: shrink to 9x8 grey, then one bit per "is this pixel brighter than its right neighbour".
import jpeg from "jpeg-js";

export function fingerprint(jpegBytes: Buffer): string {
  const img = jpeg.decode(jpegBytes, { useTArray: true, maxResolutionInMP: 40, formatAsRGBA: true });
  const { width: w, height: h, data } = img;
  const cell = (cx: number, cy: number) => {
    const x0 = Math.floor((cx * w) / 9), x1 = Math.max(x0 + 1, Math.floor(((cx + 1) * w) / 9));
    const y0 = Math.floor((cy * h) / 8), y1 = Math.max(y0 + 1, Math.floor(((cy + 1) * h) / 8));
    let sum = 0, n = 0;
    for (let y = y0; y < y1; y += 2)
      for (let x = x0; x < x1; x += 2) {
        const i = (y * w + x) * 4;
        sum += 0.299 * data[i]! + 0.587 * data[i + 1]! + 0.114 * data[i + 2]!;
        n++;
      }
    return sum / n;
  };
  let bits = 0n;
  for (let y = 0; y < 8; y++)
    for (let x = 0; x < 8; x++) bits = (bits << 1n) | (cell(x, y) > cell(x + 1, y) ? 1n : 0n);
  return bits.toString(16).padStart(16, "0");
}

export function distance(a: string, b: string): number {
  let v = BigInt(`0x${a}`) ^ BigInt(`0x${b}`);
  let n = 0;
  while (v) {
    n += Number(v & 1n);
    v >>= 1n;
  }
  return n;
}

/** 10 of 64 bits: the same scene shot seconds apart, or the same photo saved twice. */
export const SIMILAR = 10;

/**
 * Groups look-alike items. Each group is led by its best item (score, then newest);
 * returns item id -> leader id. Items without a fingerprint lead themselves.
 */
export function groupSimilar<T extends { id: string; fingerprint: string | null; score: number | null; createdAt: string; kind: string }>(
  items: T[], limit = SIMILAR,
): Map<string, string> {
  const ranked = [...items].sort((a, b) => (b.score ?? 0) - (a.score ?? 0) || b.createdAt.localeCompare(a.createdAt));
  const leaders: T[] = [];
  const out = new Map<string, string>();
  for (const m of ranked) {
    const lead = m.fingerprint ? leaders.find((l) => l.kind === m.kind && distance(l.fingerprint!, m.fingerprint!) <= limit) : undefined;
    if (lead) out.set(m.id, lead.id);
    else {
      out.set(m.id, m.id);
      if (m.fingerprint) leaders.push(m);
    }
  }
  return out;
}
