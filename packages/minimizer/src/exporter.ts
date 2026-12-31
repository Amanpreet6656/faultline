import { readFile, writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import type { MinimizedArtifact } from '@faultline/core';

export function serializeArtifact(artifact: MinimizedArtifact): string {
  return JSON.stringify(artifact, null, 2) + '\n';
}

export async function writeArtifact(
  filePath: string,
  artifact: MinimizedArtifact,
): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, serializeArtifact(artifact), 'utf8');
}

export async function loadArtifact(filePath: string): Promise<MinimizedArtifact> {
  const raw = await readFile(filePath, 'utf8');
  const parsed = JSON.parse(raw) as Partial<MinimizedArtifact>;
  if (parsed.version !== '1.0' || !Array.isArray(parsed.steps) || !parsed.failure) {
    throw new Error(`Invalid Faultline artifact file: ${filePath}`);
  }
  return parsed as MinimizedArtifact;
}

/**
 * Generates a standalone Vitest regression test with zero Faultline runtime dependencies.
 * The test fails while the underlying bug exists and passes once the bug is fixed.
 */
export function generateVitestRepro(artifact: MinimizedArtifact): string {
  const stepsJson = JSON.stringify(artifact.steps, null, 2);
  const failureKind = JSON.stringify(artifact.failure.kind);
  const failureEndpoint = JSON.stringify(artifact.failure.endpointKey);
  const defaultTarget = JSON.stringify(artifact.targetUrl);
  const seedLiteral = JSON.stringify(artifact.seed);

  return `import { describe, expect, it } from 'vitest';

const TARGET_URL = process.env.FAULTLINE_TARGET_URL ?? ${defaultTarget};
const ALLOWED_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

function assertLoopback(rawUrl) {
  const parsed = new URL(rawUrl);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(\`Refusing non-HTTP protocol: \${parsed.protocol}\`);
  }
  if (!ALLOWED_HOSTS.has(parsed.hostname.toLowerCase())) {
    throw new Error(\`Refusing non-localhost host: \${parsed.hostname}\`);
  }
  return parsed;
}

function getAtPath(obj, dottedPath) {
  if (obj === null || obj === undefined || !dottedPath) return undefined;
  let cur = obj;
  for (const part of dottedPath.split('.')) {
    if (cur === null || cur === undefined || typeof cur !== 'object') return undefined;
    cur = cur[part];
  }
  return cur;
}

function isBinding(value) {
  return typeof value === 'object' && value !== null && value.kind === 'binding' && typeof value.stepIndex === 'number';
}

function resolveValue(value, responses) {
  if (isBinding(value)) {
    const producer = responses[value.stepIndex];
    if (producer) {
      const extracted = value.source === 'header'
        ? producer.headers[String(value.path).toLowerCase()]
        : getAtPath(producer.body, value.path);
      if (extracted !== undefined && extracted !== null) return extracted;
    }
    return value.fallback ?? 'missing_id';
  }
  if (Array.isArray(value)) return value.map((item) => resolveValue(item, responses));
  if (typeof value === 'object' && value !== null) {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = resolveValue(v, responses);
    }
    return out;
  }
  return value;
}

const STEPS = ${stepsJson};

describe('Faultline regression reproducer', () => {
  it(\`seed=\${${seedLiteral}} does not trigger \${${failureKind}} on \${${failureEndpoint}}\`, async () => {
    const base = assertLoopback(TARGET_URL);
    const responses = [];

    for (let i = 0; i < STEPS.length; i++) {
      const step = STEPS[i];
      let resolvedPath = step.pathTemplate;
      for (const [k, v] of Object.entries(step.pathParams ?? {})) {
        resolvedPath = resolvedPath.replace(\`{\${k}}\`, encodeURIComponent(String(resolveValue(v, responses))));
      }
      const url = new URL(resolvedPath, base.origin);
      for (const [k, v] of Object.entries(step.query ?? {})) {
        const qv = resolveValue(v, responses);
        if (qv !== undefined && qv !== null) url.searchParams.set(k, String(qv));
      }
      assertLoopback(url.toString());

      const body = step.body !== undefined ? resolveValue(step.body, responses) : undefined;
      const headers = { ...(step.headers ?? {}) };
      if (body !== undefined && step.method !== 'GET' && step.method !== 'HEAD') {
        headers['content-type'] = headers['content-type'] ?? 'application/json';
      }

      const sendOne = async () => {
        const res = await fetch(url.toString(), {
          method: step.method,
          headers,
          body: body !== undefined && step.method !== 'GET' && step.method !== 'HEAD' ? JSON.stringify(body) : undefined,
          redirect: 'manual',
        });
        const text = await res.text();
        let json = undefined;
        try { json = text ? JSON.parse(text) : undefined; } catch { json = undefined; }
        const resHeaders = {};
        res.headers.forEach((val, key) => { resHeaders[key.toLowerCase()] = val; });
        return { status: res.status, body: json, rawBody: text, headers: resHeaders };
      };

      const count = Math.max(1, step.concurrency ?? 1);
      const batch = await Promise.all(Array.from({ length: count }, () => sendOne()));
      for (const r of batch) {
        expect(r.status, \`Unexpected 5xx on \${step.method} \${step.pathTemplate}: \${r.rawBody}\`).toBeLessThan(500);
        if (step.principal === 'B') {
          expect(
            r.status >= 400 && r.status < 500,
            \`Authorization violation: Principal B received HTTP \${r.status} on \${step.method} \${step.pathTemplate}: \${r.rawBody}\`,
          ).toBe(true);
        }
        if (r.body && typeof r.body === 'object' && 'balance' in r.body && typeof r.body.balance === 'number') {
          expect(r.body.balance, \`Contract violation: negative balance \${r.body.balance}\`).toBeGreaterThanOrEqual(0);
        }
      }
      responses[i] = batch.find((r) => r.status >= 200 && r.status < 300) ?? batch[0];
    }
  });
});
`;
}

export async function writeVitestRepro(
  filePath: string,
  artifact: MinimizedArtifact,
): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, generateVitestRepro(artifact), 'utf8');
}
