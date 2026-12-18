export const FRACTIONAL_INDEX_ALPHABET =
  '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';

const BASE = FRACTIONAL_INDEX_ALPHABET.length;

export const FRACTIONAL_INDEX_MID_CHAR = 'V';
export const FRACTIONAL_INDEX_SOFT_MAX_LENGTH = 128;

export function initialFractionalKey(): string {
  return FRACTIONAL_INDEX_MID_CHAR;
}

export function isValidFractionalKey(key: string): boolean {
  if (key.length === 0 || key.endsWith('0')) {
    return false;
  }
  for (let i = 0; i < key.length; i += 1) {
    if (FRACTIONAL_INDEX_ALPHABET.indexOf(key[i]!) < 0) {
      return false;
    }
  }
  return true;
}

export function betweenFractionalKeys(
  left: string | null,
  right: string | null,
  maxKeyLength: number = FRACTIONAL_INDEX_SOFT_MAX_LENGTH,
): string | null {
  if (maxKeyLength <= 0) {
    return null;
  }
  if (left == null && right == null) {
    return initialFractionalKey();
  }
  if (left != null && right != null && left >= right) {
    return null;
  }
  if (left != null && right == null) {
    if (left.length === 0) return initialFractionalKey();
    const lastIdx = FRACTIONAL_INDEX_ALPHABET.indexOf(left[left.length - 1]!);
    if (lastIdx < 0) return null;
    const candidate =
      lastIdx < BASE - 1
        ? left.slice(0, -1) + FRACTIONAL_INDEX_ALPHABET[lastIdx + 1]!
        : left + FRACTIONAL_INDEX_MID_CHAR;
    return candidate.length <= maxKeyLength ? candidate : null;
  }
  if (left == null && right != null) {
    for (let i = 0; i < maxKeyLength; i += 1) {
      if (i >= right.length) return null;
      const rIdx = FRACTIONAL_INDEX_ALPHABET.indexOf(right[i]!);
      if (rIdx < 0) return null;
      if (rIdx > 1) {
        const candidate = right.slice(0, i) + FRACTIONAL_INDEX_ALPHABET[Math.floor(rIdx / 2)]!;
        return candidate.length <= maxKeyLength ? candidate : null;
      }
      if (rIdx === 1) {
        const candidate = right.slice(0, i) + '0' + FRACTIONAL_INDEX_MID_CHAR;
        return candidate.length <= maxKeyLength ? candidate : null;
      }
    }
    return null;
  }

  // Both left and right are non-null and left < right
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
        ? betweenFractionalKeys(l.slice(i + 1), null, maxKeyLength - prefix.length)
        : FRACTIONAL_INDEX_MID_CHAR;
    if (suffix == null) return null;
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

export function generateEvenFractionalKeys(count: number): string[] {
  if (count <= 0) return [];
  let width = 1;
  let capacity = BASE;
  while (capacity <= count) {
    width += 1;
    capacity *= BASE;
  }
  const effectiveWidth = Math.max(width, 4);
  const result: string[] = [];
  for (let index = 1; index <= count; index += 1) {
    result.push(encodeFixedWidth(index, effectiveWidth) + FRACTIONAL_INDEX_MID_CHAR);
  }
  return result;
}

export const FractionalIndex = {
  ALPHABET: FRACTIONAL_INDEX_ALPHABET,
  MID_CHAR: FRACTIONAL_INDEX_MID_CHAR,
  SOFT_MAX_KEY_LENGTH: FRACTIONAL_INDEX_SOFT_MAX_LENGTH,
  initialKey: initialFractionalKey,
  isValidKey: isValidFractionalKey,
  between: betweenFractionalKeys,
  generateEvenKeys: generateEvenFractionalKeys,
} as const;
