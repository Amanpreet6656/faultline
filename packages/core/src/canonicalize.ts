const FNV_OFFSET_BASIS_64 = 0xcbf29ce484222325n;
const FNV_PRIME_64 = 0x100000001b3n;
const MASK_64 = 0xffffffffffffffffn;

export function hashStringFnv1a64(input: string): string {
  let hash = FNV_OFFSET_BASIS_64;
  for (let i = 0; i < input.length; i++) {
    const code = input.charCodeAt(i);
    hash ^= BigInt(code & 0xff);
    hash = (hash * FNV_PRIME_64) & MASK_64;
    if (code > 0xff) {
      hash ^= BigInt((code >> 8) & 0xff);
      hash = (hash * FNV_PRIME_64) & MASK_64;
    }
  }
  return hash.toString(16).padStart(16, '0');
}

function normalizeValue(value: unknown, seen: WeakSet<object>): unknown {
  if (value === null || value === undefined) return null;
  if (typeof value === 'number') {
    if (Object.is(value, -0)) return 0;
    if (!Number.isFinite(value)) return String(value);
    return value;
  }
  if (typeof value === 'string' || typeof value === 'boolean') {
    return value;
  }
  if (typeof value === 'bigint') {
    return value.toString();
  }
  if (typeof value !== 'object') {
    return String(value);
  }
  if (seen.has(value)) {
    return '[Circular]';
  }
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item) => normalizeValue(item, seen));
    }
    const obj = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(obj).sort()) {
      const entry = obj[key];
      if (entry !== undefined) {
        sorted[key] = normalizeValue(entry, seen);
      }
    }
    return sorted;
  } finally {
    seen.delete(value);
  }
}

export function canonicalizeJson(value: unknown): string {
  return JSON.stringify(normalizeValue(value, new WeakSet<object>()));
}

/**
 * Extracts the structural shape of a JSON response without concrete values,
 * enabling coverage tracking across distinct response schemas/error shapes.
 */
export function extractResponseShape(value: unknown, maxDepth = 6): unknown {
  const walk = (v: unknown, depth: number, seen: WeakSet<object>): unknown => {
    if (v === null) return 'null';
    if (v === undefined) return 'undefined';
    const t = typeof v;
    if (t === 'boolean' || t === 'string') return t;
    if (t === 'number') return Number.isInteger(v) ? 'int' : 'num';
    if (t !== 'object') return t;
    if (depth >= maxDepth) return 'depth_cap';
    const obj = v as object;
    if (seen.has(obj)) return 'circular';
    seen.add(obj);
    try {
      if (Array.isArray(v)) {
        if (v.length === 0) return ['empty'];
        const uniqueShapes = new Set<string>();
        const shapes: unknown[] = [];
        const sampleLimit = Math.min(v.length, 8);
        for (let i = 0; i < sampleLimit; i++) {
          const itemShape = walk(v[i], depth + 1, seen);
          const key = canonicalizeJson(itemShape);
          if (!uniqueShapes.has(key)) {
            uniqueShapes.add(key);
            shapes.push(itemShape);
          }
        }
        return shapes.sort((a, b) =>
          canonicalizeJson(a).localeCompare(canonicalizeJson(b)),
        );
      }
      const record = v as Record<string, unknown>;
      const out: Record<string, unknown> = {};
      for (const key of Object.keys(record).sort()) {
        out[key] = walk(record[key], depth + 1, seen);
      }
      return out;
    } finally {
      seen.delete(obj);
    }
  };
  return walk(value, 0, new WeakSet<object>());
}

export function responseShapeHash(value: unknown, maxDepth = 6): string {
  return hashStringFnv1a64(canonicalizeJson(extractResponseShape(value, maxDepth)));
}

export function buildCoverageSignature(
  endpointKey: string,
  status: number,
  body: unknown,
): string {
  return `${endpointKey}|${status}|${responseShapeHash(body)}`;
}
