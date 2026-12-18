import { describe, expect, it } from 'vitest';
import {
  FRACTIONAL_INDEX_ALPHABET,
  FRACTIONAL_INDEX_MID_CHAR,
  FRACTIONAL_INDEX_SOFT_MAX_LENGTH,
  FractionalIndex,
} from './fractionalIndex';

function assertSortedUniqueValid(keys: string[]): void {
  expect(new Set(keys).size).toBe(keys.length);
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i]!;
    expect(key.endsWith('0'), `Key '${key}' must never end in '0'`).toBe(false);
    expect(FractionalIndex.isValidKey(key), `Key '${key}' must be valid base-62`).toBe(true);
    if (i > 0) {
      expect(keys[i - 1]! < key, `Expected '${keys[i - 1]}' < '${key}'`).toBe(true);
    }
  }
}

describe('FractionalIndex — Android base-62 parity & 128-char local soft headroom', () => {
  it('matches Android FractionalIndex.kt constants and golden midpoint vectors', () => {
    expect(FRACTIONAL_INDEX_ALPHABET).toBe(
      '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz',
    );
    expect(FRACTIONAL_INDEX_ALPHABET).toHaveLength(62);
    expect(FRACTIONAL_INDEX_MID_CHAR).toBe('V');
    expect(FRACTIONAL_INDEX_SOFT_MAX_LENGTH).toBe(128);

    expect(FractionalIndex.initialKey()).toBe('V');
    expect(FractionalIndex.between(null, null)).toBe('V');
    expect(FractionalIndex.between('V', null)).toBe('W');
    expect(FractionalIndex.between('z', null)).toBe('zV');
    expect(FractionalIndex.between('V', 'W')).toBe('VV');
    expect(FractionalIndex.between(null, 'V')).toBe('F');
    expect(FractionalIndex.between(null, '2')).toBe('1');
    expect(FractionalIndex.between(null, '1')).toBe('0V');
    expect(FractionalIndex.between('0', '2')).toBe('1');
    expect(FractionalIndex.between('0', '1')).toBe('0V');
    expect(FractionalIndex.between('a', 'a0')).toBeNull();
    expect(FractionalIndex.between('W', 'V')).toBeNull();
    expect(FractionalIndex.between('V', 'V')).toBeNull();
    expect(FractionalIndex.generateEvenKeys(0)).toEqual([]);
    expect(FractionalIndex.generateEvenKeys(3)).toEqual(['0001V', '0002V', '0003V']);
  });

  it('produces 150 strictly increasing tail keys never ending in 0', () => {
    const keys: string[] = [];
    let prev: string | null = null;
    for (let i = 0; i < 150; i += 1) {
      const next = FractionalIndex.between(prev, null);
      expect(next).not.toBeNull();
      keys.push(next!);
      prev = next;
    }
    assertSortedUniqueValid(keys);
  });

  it('produces 60 strictly decreasing prepended head keys never ending in 0', () => {
    let right = FractionalIndex.initialKey();
    const keys: string[] = [right];
    for (let i = 0; i < 60; i += 1) {
      const left = FractionalIndex.between(null, right);
      expect(left).not.toBeNull();
      expect(left! < right).toBe(true);
      keys.unshift(left!);
      right = left!;
    }
    assertSortedUniqueValid(keys);
  });

  it('tolerates >150 consecutive worst-case midpoint insertions in the same gap under 128-char headroom without rebalancing', () => {
    const first = FractionalIndex.initialKey();
    const last = FractionalIndex.between(first, null)!;
    const keys: string[] = [first, last];

    for (let i = 0; i < 160; i += 1) {
      const candidate = FractionalIndex.between(keys[0]!, keys[1]!);
      expect(candidate, `Expected midpoint on iteration ${i}`).not.toBeNull();
      expect(candidate!.length).toBeLessThanOrEqual(FRACTIONAL_INDEX_SOFT_MAX_LENGTH);
      keys.splice(1, 0, candidate!);
    }

    expect(keys).toHaveLength(162);
    assertSortedUniqueValid(keys);
  });

  it('matches Android MAX_KEY_LENGTH=32 precision boundary and even key regeneration', () => {
    const longLeft = 'a'.repeat(32);
    const longRight = 'a'.repeat(31) + 'b';
    expect(FractionalIndex.between(longLeft, longRight, 32)).toBeNull();

    const softLongLeft = 'a'.repeat(FRACTIONAL_INDEX_SOFT_MAX_LENGTH);
    const softLongRight = 'a'.repeat(FRACTIONAL_INDEX_SOFT_MAX_LENGTH - 1) + 'b';
    expect(FractionalIndex.between(softLongLeft, softLongRight)).toBeNull();

    const even200 = FractionalIndex.generateEvenKeys(200);
    expect(even200).toHaveLength(200);
    assertSortedUniqueValid(even200);
  });
});
