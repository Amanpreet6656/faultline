const MASK_64 = 0xffffffffffffffffn;
const FLOAT_DENOMINATOR = 9007199254740992; // 2^53

// Jump polynomial for xoshiro256** equivalent to 2^128 calls to nextUint64().
// Source: Blackman & Vigna (2018), https://prng.di.unimi.it/xoshiro256starstar.c
const JUMP_POLY = [
  0x180ec6d33cfd0aban,
  0xd5a61266f0c9392cn,
  0xa9582618e03fc9aan,
  0x39abdc4529b1661cn,
] as const;

function rotl64(x: bigint, k: bigint): bigint {
  return ((x << k) | (x >> (64n - k))) & MASK_64;
}

function splitmix64(state: { value: bigint }): bigint {
  state.value = (state.value + 0x9e3779b97f4a7c15n) & MASK_64;
  let z = state.value;
  z = ((z ^ (z >> 30n)) * 0xbf58476d1ce4e5b9n) & MASK_64;
  z = ((z ^ (z >> 27n)) * 0x94d049bb133111ebn) & MASK_64;
  return (z ^ (z >> 31n)) & MASK_64;
}

export type SeedInput = bigint | number | string;
export type PrngState = readonly [bigint, bigint, bigint, bigint];

export function normalizeSeed(seed: SeedInput): bigint {
  if (typeof seed === 'bigint') {
    return seed & MASK_64;
  }
  if (typeof seed === 'number') {
    if (!Number.isFinite(seed) || !Number.isInteger(seed)) {
      throw new RangeError(`PRNG seed must be a finite integer, got ${seed}`);
    }
    return BigInt(seed) & MASK_64;
  }
  const trimmed = seed.trim();
  if (trimmed.length === 0) {
    throw new RangeError('PRNG seed string must not be empty');
  }
  if (/^0x[0-9a-fA-F]+$/.test(trimmed)) {
    return BigInt(trimmed) & MASK_64;
  }
  if (/^-?[0-9]+$/.test(trimmed)) {
    return BigInt(trimmed) & MASK_64;
  }
  // Hash arbitrary seed strings deterministically via 64-bit FNV-1a.
  let hash = 0xcbf29ce484222325n;
  for (let i = 0; i < trimmed.length; i++) {
    hash ^= BigInt(trimmed.charCodeAt(i));
    hash = (hash * 0x100000001b3n) & MASK_64;
  }
  return hash;
}

const ASCII_CHARS = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789 _-.,:/';
const ALNUM_CHARS = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
const UTF8_SAMPLES = [
  'a',
  'Z',
  '0',
  ' ',
  'é',
  'ü',
  'ñ',
  'Ω',
  '中',
  '日',
  '한',
  'ß',
  'λ',
  '€',
  '✓',
  '→',
  '😀',
  '\\',
  '"',
  '\n',
  '\t',
] as const;

export class Xoshiro256StarStar {
  private s0: bigint;
  private s1: bigint;
  private s2: bigint;
  private s3: bigint;
  readonly seed: bigint;

  constructor(seed: SeedInput) {
    this.seed = normalizeSeed(seed);
    const sm = { value: this.seed };
    // Expand a single 64-bit seed into 256 bits of non-zero state via splitmix64.
    this.s0 = splitmix64(sm);
    this.s1 = splitmix64(sm);
    this.s2 = splitmix64(sm);
    this.s3 = splitmix64(sm);
    if ((this.s0 | this.s1 | this.s2 | this.s3) === 0n) {
      this.s0 = 1n;
    }
  }

  static fromState(state: PrngState, seed: SeedInput = 0n): Xoshiro256StarStar {
    const [s0, s1, s2, s3] = state;
    if ((s0 | s1 | s2 | s3) === 0n) {
      throw new RangeError('xoshiro256** state cannot be all zeroes');
    }
    const prng = new Xoshiro256StarStar(seed);
    prng.s0 = s0 & MASK_64;
    prng.s1 = s1 & MASK_64;
    prng.s2 = s2 & MASK_64;
    prng.s3 = s3 & MASK_64;
    return prng;
  }

  getState(): PrngState {
    return [this.s0, this.s1, this.s2, this.s3];
  }

  clone(): Xoshiro256StarStar {
    return Xoshiro256StarStar.fromState(this.getState(), this.seed);
  }

  nextUint64(): bigint {
    const result = (rotl64((this.s1 * 5n) & MASK_64, 7n) * 9n) & MASK_64;
    const t = (this.s1 << 17n) & MASK_64;

    this.s2 ^= this.s0;
    this.s3 ^= this.s1;
    this.s1 ^= this.s2;
    this.s0 ^= this.s3;
    this.s2 ^= t;
    this.s3 = rotl64(this.s3, 45n);

    return result;
  }

  /** Advance state by 2^128 steps to derive an independent deterministic stream. */
  jump(): void {
    let a0 = 0n;
    let a1 = 0n;
    let a2 = 0n;
    let a3 = 0n;

    for (const poly of JUMP_POLY) {
      for (let bit = 0n; bit < 64n; bit++) {
        if ((poly & (1n << bit)) !== 0n) {
          a0 ^= this.s0;
          a1 ^= this.s1;
          a2 ^= this.s2;
          a3 ^= this.s3;
        }
        this.nextUint64();
      }
    }

    this.s0 = a0;
    this.s1 = a1;
    this.s2 = a2;
    this.s3 = a3;
  }

  /** Fork a child PRNG stream at a 2^128 jump boundary without mutating parent stream order beyond the jump. */
  fork(): Xoshiro256StarStar {
    const child = this.clone();
    child.jump();
    this.jump();
    return child;
  }

  /** Uniform float in [0, 1) using the top 53 bits. */
  nextFloat(): number {
    return Number(this.nextUint64() >> 11n) / FLOAT_DENOMINATOR;
  }

  nextBool(probability = 0.5): boolean {
    if (probability <= 0) return false;
    if (probability >= 1) return true;
    return this.nextFloat() < probability;
  }

  /** Uniform bigint in [min, max] inclusive using rejection sampling to avoid modulo bias. */
  nextBigInt(min: bigint, max: bigint): bigint {
    if (min > max) {
      throw new RangeError(`nextBigInt range invalid: ${min} > ${max}`);
    }
    const range = max - min + 1n;
    if (range === 1n) return min;
    if (range <= MASK_64 + 1n) {
      const limit = ((MASK_64 + 1n) / range) * range;
      while (true) {
        const candidate = this.nextUint64();
        if (candidate < limit) {
          return min + (candidate % range);
        }
      }
    }
    // Fallback for ranges wider than 64 bits: assemble enough 64-bit limbs.
    let bits = 0n;
    let temp = range - 1n;
    while (temp > 0n) {
      bits++;
      temp >>= 1n;
    }
    const limbs = Number((bits + 63n) / 64n);
    const mask = (1n << bits) - 1n;
    while (true) {
      let val = 0n;
      for (let i = 0; i < limbs; i++) {
        val = (val << 64n) | this.nextUint64();
      }
      val &= mask;
      if (val < range) {
        return min + val;
      }
    }
  }

  /** Uniform integer in [min, max] inclusive. */
  nextInt(min: number, max: number): number {
    if (!Number.isSafeInteger(min) || !Number.isSafeInteger(max)) {
      throw new RangeError(`nextInt bounds must be safe integers, got [${min}, ${max}]`);
    }
    if (min > max) {
      throw new RangeError(`nextInt range invalid: ${min} > ${max}`);
    }
    return Number(this.nextBigInt(BigInt(min), BigInt(max)));
  }

  pick<T>(items: readonly T[]): T {
    if (items.length === 0) {
      throw new RangeError('Cannot pick from an empty array');
    }
    const idx = this.nextInt(0, items.length - 1);
    return items[idx] as T;
  }

  weightedPick<T>(items: readonly { value: T; weight: number }[]): T {
    if (items.length === 0) {
      throw new RangeError('Cannot weightedPick from an empty array');
    }
    let total = 0;
    for (const item of items) {
      if (item.weight < 0 || !Number.isFinite(item.weight)) {
        throw new RangeError(`Invalid weight: ${item.weight}`);
      }
      total += item.weight;
    }
    if (total <= 0) {
      return this.pick(items.map((i) => i.value));
    }
    let target = this.nextFloat() * total;
    for (const item of items) {
      target -= item.weight;
      if (target < 0) {
        return item.value;
      }
    }
    return items[items.length - 1]!.value;
  }

  shuffle<T>(items: readonly T[]): T[] {
    const out = items.slice();
    for (let i = out.length - 1; i > 0; i--) {
      const j = this.nextInt(0, i);
      const tmp = out[i] as T;
      out[i] = out[j] as T;
      out[j] = tmp;
    }
    return out;
  }

  nextString(
    minLen: number,
    maxLen: number,
    alphabet: 'ascii' | 'alnum' | 'utf8' = 'alnum',
  ): string {
    const len = this.nextInt(Math.max(0, minLen), Math.max(minLen, maxLen));
    if (len === 0) return '';
    if (alphabet === 'utf8') {
      const parts: string[] = [];
      for (let i = 0; i < len; i++) {
        parts.push(this.pick(UTF8_SAMPLES));
      }
      return parts.join('');
    }
    const chars = alphabet === 'ascii' ? ASCII_CHARS : ALNUM_CHARS;
    let out = '';
    for (let i = 0; i < len; i++) {
      out += chars[this.nextInt(0, chars.length - 1)];
    }
    return out;
  }

  nextUuid(): string {
    const hi = this.nextUint64();
    const lo = this.nextUint64();
    const bytes = new Uint8Array(16);
    for (let i = 0; i < 8; i++) {
      bytes[i] = Number((hi >> BigInt(i * 8)) & 0xffn);
      bytes[i + 8] = Number((lo >> BigInt(i * 8)) & 0xffn);
    }
    // Version 4 and RFC 4122 variant bits.
    bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x40;
    bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
    const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
  }
}
