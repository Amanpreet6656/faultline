import type {
  EndpointSpec,
  MutationTag,
  SchemaObject,
  Xoshiro256StarStar,
} from '@faultline/core';

export interface GeneratedPayload {
  value: unknown;
  tags: MutationTag[];
}

const INT_BOUNDARIES = [
  0,
  -1,
  1,
  -2147483648,
  2147483647,
  -9007199254740991,
  9007199254740991,
] as const;

const EDGE_STRINGS = [
  '',
  ' ',
  'a'.repeat(256),
  'null',
  '../../etc/passwd',
  'héllo-Ω-日本語-😀',
  'line1\nline2\t"quote"\\slash',
] as const;

export function buildDeeplyNestedObject(depth: number, leafValue: string | number = 1): Record<string, unknown> {
  let current: unknown = leafValue;
  for (let i = depth - 1; i >= 0; i--) {
    current = { [`n${i}`]: current };
  }
  return current as Record<string, unknown>;
}

export function generateHappyValue(schema: SchemaObject | undefined, rng: Xoshiro256StarStar, depth = 0): unknown {
  if (!schema || depth > 5) return 'val';
  if ('const' in schema) return schema.const;
  if (schema.enum && schema.enum.length > 0) return rng.pick(schema.enum);
  if (schema.default !== undefined) return schema.default;
  if (schema.example !== undefined) return schema.example;

  if (schema.anyOf && schema.anyOf.length > 0) {
    return generateHappyValue(rng.pick(schema.anyOf), rng, depth + 1);
  }
  if (schema.oneOf && schema.oneOf.length > 0) {
    return generateHappyValue(rng.pick(schema.oneOf), rng, depth + 1);
  }

  const rawType = Array.isArray(schema.type)
    ? schema.type.find((t) => t !== 'null') ?? 'string'
    : schema.type;

  const inferredType =
    rawType ??
    (schema.properties ? 'object' : schema.items ? 'array' : 'string');

  switch (inferredType) {
    case 'null':
      return null;
    case 'boolean':
      return rng.nextBool();
    case 'integer': {
      const min = schema.minimum ?? 1;
      const max = schema.maximum ?? Math.max(min + 100, 100);
      const lo = Math.ceil(Math.min(min, max));
      const hi = Math.floor(Math.max(min, max));
      return rng.nextInt(lo, hi);
    }
    case 'number': {
      const min = schema.minimum ?? 0;
      const max = schema.maximum ?? Math.max(min + 100, 100);
      const val = min + rng.nextFloat() * Math.max(1, max - min);
      return Number(val.toFixed(2));
    }
    case 'string': {
      if (schema.format === 'uuid') return rng.nextUuid();
      if (schema.format === 'email') return `qa_${rng.nextString(6, 10, 'alnum')}@local.test`;
      if (schema.format === 'date-time') return '2026-01-15T12:00:00Z';
      if (schema.format === 'date') return '2026-01-15';
      const minLen = Math.max(1, schema.minLength ?? 4);
      const maxLen = Math.min(24, Math.max(minLen, schema.maxLength ?? 12));
      return `fl_${rng.nextString(minLen, maxLen, 'alnum')}`;
    }
    case 'array': {
      const count = rng.nextInt(schema.minItems ?? 0, Math.min(3, schema.maxItems ?? 2));
      return Array.from({ length: count }, () => generateHappyValue(schema.items, rng, depth + 1));
    }
    case 'object': {
      const out: Record<string, unknown> = {};
      const req = new Set(schema.required ?? []);
      if (schema.properties) {
        for (const [k, propSchema] of Object.entries(schema.properties)) {
          if (req.has(k) || rng.nextBool(0.65)) {
            out[k] = generateHappyValue(propSchema, rng, depth + 1);
          }
        }
      } else if (schema.additionalProperties) {
        out.k = `v_${rng.nextString(3, 6, 'alnum')}`;
      }
      return out;
    }
    default:
      return rng.nextString(4, 10, 'alnum');
  }
}

export function mutateRequestBody(
  schema: SchemaObject | undefined,
  rng: Xoshiro256StarStar,
  forceHappy = false,
): GeneratedPayload {
  if (!schema) return { value: undefined, tags: ['happy'] };

  const base = generateHappyValue(schema, rng);
  if (forceHappy || typeof base !== 'object' || base === null || Array.isArray(base)) {
    return { value: base, tags: ['happy'] };
  }

  const record = base as Record<string, unknown>;
  const propEntries = Object.entries(schema.properties ?? {});
  if (propEntries.length === 0) {
    return { value: record, tags: ['happy'] };
  }

  // Choose mutation strategy deterministically from PRNG.
  const mode = rng.weightedPick<MutationTag>([
    { value: 'happy', weight: 42 },
    { value: 'boundary-int', weight: 16 },
    { value: 'deep-nest', weight: 14 },
    { value: 'boundary-str', weight: 10 },
    { value: 'null-field', weight: 6 },
    { value: 'missing-field', weight: 6 },
    { value: 'wrong-type', weight: 6 },
  ]);

  if (mode === 'happy') {
    return { value: record, tags: ['happy'] };
  }

  const tags: MutationTag[] = [];

  if (mode === 'boundary-int') {
    const intProps = propEntries.filter(([, s]) => {
      const t = Array.isArray(s.type) ? s.type : [s.type];
      return t.includes('integer') || t.includes('number');
    });
    if (intProps.length > 0) {
      const [key, s] = rng.pick(intProps);
      const localBounds: number[] = [...INT_BOUNDARIES];
      if (s.minimum !== undefined) localBounds.push(s.minimum - 1, s.minimum);
      if (s.maximum !== undefined) localBounds.push(s.maximum, s.maximum + 1);
      record[key] = rng.pick(localBounds);
      tags.push('boundary-int');
    }
  } else if (mode === 'deep-nest') {
    const objProps = propEntries.filter(([, s]) => {
      const t = Array.isArray(s.type) ? s.type : [s.type];
      return t.includes('object') || s.additionalProperties === true;
    });
    if (objProps.length > 0) {
      const [key] = rng.pick(objProps);
      record[key] = buildDeeplyNestedObject(rng.nextInt(9, 12), 'leaf');
      tags.push('deep-nest');
    }
  } else if (mode === 'boundary-str') {
    const strProps = propEntries.filter(([, s]) => {
      const t = Array.isArray(s.type) ? s.type : [s.type];
      return t.includes('string');
    });
    if (strProps.length > 0) {
      const [key] = rng.pick(strProps);
      record[key] = rng.pick(EDGE_STRINGS);
      tags.push('boundary-str');
    }
  } else if (mode === 'null-field') {
    const [key] = rng.pick(propEntries);
    record[key] = null;
    tags.push('null-field');
  } else if (mode === 'missing-field') {
    const optionalKeys = propEntries
      .map(([k]) => k)
      .filter((k) => !(schema.required ?? []).includes(k));
    const targetKey = optionalKeys.length > 0 ? rng.pick(optionalKeys) : rng.pick(propEntries)[0];
    delete record[targetKey];
    tags.push('missing-field');
  } else if (mode === 'wrong-type') {
    const [key, s] = rng.pick(propEntries);
    const t = Array.isArray(s.type) ? s.type[0] : s.type;
    record[key] = t === 'string' ? 99999 : t === 'integer' || t === 'number' ? 'not-a-number' : [];
    tags.push('wrong-type');
  }

  if (tags.length === 0) tags.push('happy');
  return { value: record, tags };
}

/**
 * Feedback-driven endpoint scheduler.
 * New unique response signatures boost an endpoint's selection weight while preserving determinism.
 */
export class CorpusScheduler {
  private readonly weights = new Map<string, number>();
  private readonly seenSignatures = new Set<string>();
  private readonly hitCounts = new Map<string, number>();

  constructor(endpoints: readonly EndpointSpec[]) {
    for (const ep of endpoints) {
      // Slightly favor POST endpoints initially so resources get seeded quickly.
      const base = ep.method === 'POST' ? 1.4 : ep.method === 'DELETE' ? 0.55 : 1.0;
      this.weights.set(ep.id, base);
      this.hitCounts.set(ep.id, 0);
    }
  }

  recordOutcome(endpointId: string, signature: string, status: number): boolean {
    this.hitCounts.set(endpointId, (this.hitCounts.get(endpointId) ?? 0) + 1);
    const isNew = !this.seenSignatures.has(signature);
    const current = this.weights.get(endpointId) ?? 1.0;
    if (isNew) {
      this.seenSignatures.add(signature);
      // Reward endpoints that unlock new response shapes/status codes.
      this.weights.set(endpointId, Math.min(8.0, current * 1.45 + 0.3));
    } else if (status === 404) {
      this.weights.set(endpointId, Math.max(0.4, current * 0.92));
    } else {
      // Mild decay keeps exploration moving across sibling endpoints.
      this.weights.set(endpointId, Math.max(0.6, current * 0.97));
    }
    return isNew;
  }

  getWeight(endpointId: string): number {
    return this.weights.get(endpointId) ?? 1.0;
  }

  get uniqueSignatureCount(): number {
    return this.seenSignatures.size;
  }

  pickEndpoint(candidates: readonly EndpointSpec[], rng: Xoshiro256StarStar): EndpointSpec {
    return rng.weightedPick(
      candidates.map((ep) => ({
        value: ep,
        weight: this.getWeight(ep.id),
      })),
    );
  }
}
