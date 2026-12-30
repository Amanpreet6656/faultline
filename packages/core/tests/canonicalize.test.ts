import { describe, expect, it } from 'vitest';
import {
  buildCoverageSignature,
  canonicalizeJson,
  extractResponseShape,
  responseShapeHash,
} from '../src/canonicalize.js';

describe('canonicalizeJson and response shapes', () => {
  it('sorts object keys recursively and normalizes -0', () => {
    const a = { b: 1, a: { z: -0, y: [3, { k: true, j: null }] } };
    const b = { a: { y: [3, { j: null, k: true }], z: 0 }, b: 1 };

    expect(canonicalizeJson(a)).toBe(canonicalizeJson(b));
    expect(canonicalizeJson(a)).toBe('{"a":{"y":[3,{"j":null,"k":true}],"z":0},"b":1}');
  });

  it('handles circular references without throwing', () => {
    const obj: Record<string, unknown> = { id: 1 };
    obj.self = obj;
    expect(canonicalizeJson(obj)).toBe('{"id":1,"self":"[Circular]"}');
  });

  it('hashes structurally identical responses equally regardless of values or key order', () => {
    const r1 = { id: 'ord_1', amount: 42, items: [{ sku: 'A', qty: 1 }] };
    const r2 = { items: [{ qty: 99, sku: 'XYZ' }], amount: 1000, id: 'ord_999' };

    expect(extractResponseShape(r1)).toEqual(extractResponseShape(r2));
    expect(responseShapeHash(r1)).toBe(responseShapeHash(r2));
  });

  it('distinguishes structurally different response shapes', () => {
    const ok = { id: '1', status: 'created' };
    const err = { error: 'boom', code: 500 };

    expect(responseShapeHash(ok)).not.toBe(responseShapeHash(err));
    expect(buildCoverageSignature('POST /orders', 201, ok)).not.toBe(
      buildCoverageSignature('POST /orders', 500, err),
    );
  });
});
