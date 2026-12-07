/**
 * Server-authoritative base-62 FractionalIndex (`0-9A-Za-z`, `MID_CHAR = 'V'`).
 * Parity with web-canvas/src/shared/fractionalIndex.ts and SQL migration 0002.
 * Per ADR-003, ONLY the authoritative server (Supabase Postgres / Cloud Backbone)
 * executes `rebalanceKeys` — clients never run local offline rebalance.
 */

export const FRACTIONAL_INDEX_ALPHABET =
  '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';

const BASE = FRACTIONAL_INDEX_ALPHABET.length;

export const MID_CHAR = 'V';
export const SERVER_REBALANCE_THRESHOLD = 48;
export const SOFT_MAX_KEY_LENGTH = 128;

export function initialKey(): string {
  return MID_CHAR;
}

export function isValidKey(key: string): boolean {
  if (key.length === 0 || key.length > SOFT_MAX_KEY_LENGTH || key.endsWith('0')) {
    return false;
  }
  for (let i = 0; i < key.length; i += 1) {
    if (FRACTIONAL_INDEX_ALPHABET.indexOf(key[i]!) < 0) {
      return false;
    }
  }
  return true;
}

export function compareKeysAscii(a: string, b: string): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

export function keyBetween(
  left: string | null,
  right: string | null,
  maxKeyLength: number = SOFT_MAX_KEY_LENGTH,
): string | null {
  if (maxKeyLength <= 0) {
    return null;
  }
  if (left !== null && !isValidKey(left)) {
    return null;
  }
  if (right !== null && !isValidKey(right)) {
    return null;
  }
  if (left === null && right === null) {
    return initialKey();
  }
  if (left !== null && right !== null && left >= right) {
    return null;
  }
  if (left !== null && right === null) {
    const lastIdx = FRACTIONAL_INDEX_ALPHABET.indexOf(left[left.length - 1]!);
    if (lastIdx < 0) return null;
    const candidate =
      lastIdx < BASE - 1
        ? left.slice(0, -1) + FRACTIONAL_INDEX_ALPHABET[lastIdx + 1]!
        : left + MID_CHAR;
    return candidate.length <= maxKeyLength ? candidate : null;
  }
  if (left === null && right !== null) {
    for (let i = 0; i < maxKeyLength; i += 1) {
      if (i >= right.length) return null;
      const rIdx = FRACTIONAL_INDEX_ALPHABET.indexOf(right[i]!);
      if (rIdx < 0) return null;
      if (rIdx > 1) {
        const candidate = right.slice(0, i) + FRACTIONAL_INDEX_ALPHABET[Math.floor(rIdx / 2)]!;
        return candidate.length <= maxKeyLength ? candidate : null;
      }
      if (rIdx === 1) {
        const candidate = right.slice(0, i) + '0' + MID_CHAR;
        return candidate.length <= maxKeyLength ? candidate : null;
      }
    }
    return null;
  }

  const l = left!;
  const r = right!;
  for (let i = 0; i < maxKeyLength; i += 1) {
    if (i >= r.length) return null;
    const lIdx = i < l.length ? FRACTIONAL_INDEX_ALPHABET.indexOf(l[i]!) : 0;
    const rIdx = FRACTIONAL_INDEX_ALPHABET.indexOf(r[i]!);
    if (lIdx < 0 || rIdx < 0) return null;
    if (lIdx === rIdx) continue;
    if (rIdx - lIdx > 1) {
      const mid = Math.floor((lIdx + rIdx) / 2);
      const candidate = r.slice(0, i) + FRACTIONAL_INDEX_ALPHABET[mid]!;
      return candidate.length <= maxKeyLength ? candidate : null;
    }
    const prefix = r.slice(0, i) + FRACTIONAL_INDEX_ALPHABET[lIdx]!;
    const suffix =
      i + 1 < l.length
        ? keyBetween(l.slice(i + 1), null, maxKeyLength - prefix.length)
        : MID_CHAR;
    if (suffix === null) return null;
    const candidate = prefix + suffix;
    return candidate.length <= maxKeyLength ? candidate : null;
  }
  return null;
}

function encodeFixedWidth(value: number, width: number): string {
  const chars = new Array<string>(width).fill('0');
  let remaining = value;
  for (let pos = width - 1; pos >= 0; pos -= 1) {
    chars[pos] = FRACTIONAL_INDEX_ALPHABET[remaining % BASE]!;
    remaining = Math.floor(remaining / BASE);
  }
  return chars.join('');
}

/**
 * Server-only rebalance key generator. Produces strictly ascending, evenly spaced
 * base-62 keys matching SQL `rebalance_lecture_sort_keys` and `web-canvas` parity.
 */
export function rebalanceKeys(count: number): string[] {
  if (!Number.isInteger(count) || count < 0) {
    throw new RangeError('count must be a non-negative integer');
  }
  if (count === 0) {
    return [];
  }
  let width = 1;
  let capacity = BASE;
  while (capacity <= count) {
    width += 1;
    capacity *= BASE;
  }
  const effectiveWidth = Math.max(width, 4);
  const keys: string[] = [];
  for (let index = 1; index <= count; index += 1) {
    keys.push(encodeFixedWidth(index, effectiveWidth) + MID_CHAR);
  }
  return keys;
}

export function needsRebalance(keys: readonly string[]): boolean {
  return keys.some((key) => key.length > SERVER_REBALANCE_THRESHOLD);
}
