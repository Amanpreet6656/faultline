import { describe, expect, it } from 'vitest';
import { Xoshiro256StarStar, normalizeSeed } from '../src/prng.js';

describe('Xoshiro256StarStar', () => {
  it('produces identical uint64 sequences for identical seeds', () => {
    const a = new Xoshiro256StarStar(42n);
    const b = new Xoshiro256StarStar(42n);

    const seqA = Array.from({ length: 128 }, () => a.nextUint64());
    const seqB = Array.from({ length: 128 }, () => b.nextUint64());

    expect(seqA).toEqual(seqB);
  });

  it('produces distinct sequences for different seeds', () => {
    const a = new Xoshiro256StarStar(1n);
    const b = new Xoshiro256StarStar(2n);

    const seqA = Array.from({ length: 16 }, () => a.nextUint64());
    const seqB = Array.from({ length: 16 }, () => b.nextUint64());

    expect(seqA).not.toEqual(seqB);
  });

  it('handles seed 0 without collapsing to all-zero state', () => {
    const rng = new Xoshiro256StarStar(0n);
    const values = Array.from({ length: 10 }, () => rng.nextUint64());
    expect(values.some((v) => v !== 0n)).toBe(true);
  });

  it('normalizes decimal, hex, bigint, number, and string seeds consistently', () => {
    expect(normalizeSeed(255)).toBe(255n);
    expect(normalizeSeed('255')).toBe(255n);
    expect(normalizeSeed('0xff')).toBe(255n);
    expect(normalizeSeed(255n)).toBe(255n);
    expect(normalizeSeed('faultline-run-1')).toBe(normalizeSeed('faultline-run-1'));
    expect(normalizeSeed('faultline-run-1')).not.toBe(normalizeSeed('faultline-run-2'));
  });

  it('restores exact sequence from saved 256-bit state', () => {
    const rng = new Xoshiro256StarStar(1337n);
    for (let i = 0; i < 25; i++) rng.nextUint64();
    const state = rng.getState();

    const expected = Array.from({ length: 20 }, () => rng.nextUint64());
    const restored = Xoshiro256StarStar.fromState(state, 1337n);
    const actual = Array.from({ length: 20 }, () => restored.nextUint64());

    expect(actual).toEqual(expected);
  });

  it('supports deterministic fork() streams via 2^128 jump', () => {
    const p1 = new Xoshiro256StarStar(9999n);
    const p2 = new Xoshiro256StarStar(9999n);

    const c1 = p1.fork();
    const c2 = p2.fork();

    expect(Array.from({ length: 16 }, () => c1.nextUint64())).toEqual(
      Array.from({ length: 16 }, () => c2.nextUint64()),
    );
    expect(Array.from({ length: 16 }, () => p1.nextUint64())).toEqual(
      Array.from({ length: 16 }, () => p2.nextUint64()),
    );
  });

  it('generates bounded ints, floats, booleans, shuffles, strings, and UUIDs deterministically', () => {
    const makeSample = () => {
      const rng = new Xoshiro256StarStar('0xdeadbeefcafebabe');
      return {
        ints: Array.from({ length: 50 }, () => rng.nextInt(-10, 10)),
        floats: Array.from({ length: 20 }, () => rng.nextFloat()),
        bools: Array.from({ length: 20 }, () => rng.nextBool(0.3)),
        shuffled: rng.shuffle([1, 2, 3, 4, 5, 6, 7, 8, 9]),
        picked: rng.weightedPick([
          { value: 'a', weight: 1 },
          { value: 'b', weight: 5 },
          { value: 'c', weight: 2 },
        ]),
        str: rng.nextString(12, 12, 'utf8'),
        uuid: rng.nextUuid(),
      };
    };

    const s1 = makeSample();
    const s2 = makeSample();

    expect(s1).toEqual(s2);
    expect(s1.ints.every((n) => n >= -10 && n <= 10)).toBe(true);
    expect(s1.floats.every((f) => f >= 0 && f < 1)).toBe(true);
    expect(s1.shuffled.slice().sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
    expect(s1.uuid).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
  });

  it('throws on invalid bounds or non-integer float seeds', () => {
    expect(() => new Xoshiro256StarStar(1.5)).toThrow(RangeError);
    expect(() => new Xoshiro256StarStar('')).toThrow(RangeError);
    const rng = new Xoshiro256StarStar(7n);
    expect(() => rng.nextInt(5, 3)).toThrow(RangeError);
    expect(() => rng.pick([])).toThrow(RangeError);
  });
});
