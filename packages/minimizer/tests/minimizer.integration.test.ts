import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import {
  BOLA_TEST_TOKENS,
  startBolaTenantApi,
  startBoundaryParserApi,
  startRaceLedgerApi,
  startStateLeakApi,
  type ArenaServerHandle,
} from '@faultline/arena';
import { buildDependencyGraph, parseOpenApiFile } from '@faultline/graph';
import { runStatefulSession } from '@faultline/engine';
import type { RequestStep, TraceRecord } from '@faultline/core';
import {
  ddmin,
  executeSequence,
  generateVitestRepro,
  loadArtifact,
  minimizeTrace,
  remapSequenceBindings,
  writeArtifact,
  writeVitestRepro,
} from '../src/index.js';

const execFileAsync = promisify(execFile);

/**
 * Deterministically finds a failing run across a small fixed set of integer seeds
 * if a single seed happens to exit cleanly, without any randomness.
 */
async function discoverFailure(
  server: ArenaServerHandle,
  maxSteps: number,
  seedCandidates: bigint[],
) {
  const spec = await parseOpenApiFile(server.specPath);
  const graph = buildDependencyGraph(spec);

  for (const seed of seedCandidates) {
    server.reset();
    const res = await runStatefulSession(graph, {
      seed,
      targetUrl: server.url,
      specPath: server.specPath,
      maxSteps,
      stopOnFirstFailure: true,
    });
    if (res.trace) {
      return { graph, trace: res.trace };
    }
  }
  throw new Error(`Failed to discover bug in ${server.name} within seeds ${seedCandidates.join(', ')}`);
}

/**
 * Prepends harmless GET/create noise steps so ddmin is verified on a 50+ step raw trace
 * even when Faultline catches the bug early.
 */
function padTraceToMinSteps(trace: TraceRecord, minSteps: number): TraceRecord {
  if (trace.steps.length >= minSteps) return trace;
  const padCount = minSteps - trace.steps.length;
  const noiseSteps: RequestStep[] = [];
  for (let i = 0; i < padCount; i++) {
    noiseSteps.push({
      id: i + 1,
      endpointId: 'get:/orders/{id}',
      endpointKey: 'GET /orders/{id}',
      method: trace.steps[0]!.method,
      pathTemplate: trace.steps[0]!.pathTemplate,
      pathParams: {},
      query: {},
      headers: {},
      body: trace.steps[0]!.body,
      expectedStatuses: [200, 201, 400, 404],
      concurrency: 1,
      mutationTags: ['happy'],
    });
  }

  // Shift every BindingRef index in the real trace forward by padCount.
  const shiftRefs = (value: unknown): unknown => {
    if (typeof value === 'object' && value !== null && (value as { kind?: string }).kind === 'binding') {
      const b = value as { kind: 'binding'; stepIndex: number; source: 'body' | 'header'; path: string; fallback?: unknown };
      return { ...b, stepIndex: b.stepIndex + padCount };
    }
    if (Array.isArray(value)) return value.map(shiftRefs);
    if (typeof value === 'object' && value !== null) {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        out[k] = shiftRefs(v);
      }
      return out;
    }
    return value;
  };

  const shiftedSteps = trace.steps.map((s, idx) => ({
    ...s,
    id: padCount + idx + 1,
    pathParams: shiftRefs(s.pathParams) as RequestStep['pathParams'],
    query: shiftRefs(s.query) as RequestStep['query'],
    body: s.body !== undefined ? shiftRefs(s.body) : undefined,
  }));

  return {
    ...trace,
    steps: [...noiseSteps, ...shiftedSteps],
    failure: { ...trace.failure, stepIndex: trace.failure.stepIndex + padCount },
  };
}

async function assertGeneratedReproFails(artifactPath: string, reproPath: string, targetUrl: string): Promise<void> {
  const artifact = await loadArtifact(artifactPath);
  expect(artifact.minimizedStepCount).toBeGreaterThanOrEqual(1);
  expect(artifact.minimizedStepCount).toBeLessThanOrEqual(4);

  const code = generateVitestRepro(artifact);
  expect(code).toContain('describe(');
  expect(code).toContain('assertLoopback');

  const vitestBin = path.resolve(process.cwd(), '../../node_modules/vitest/vitest.mjs');
  let failed = false;
  try {
    await execFileAsync(process.execPath, [vitestBin, 'run', reproPath], {
      env: { ...process.env, FAULTLINE_TARGET_URL: targetUrl },
      timeout: 15000,
    });
  } catch {
    failed = true;
  }
  expect(failed).toBe(true);
}

describe('ddmin pure algorithm', () => {
  it('reduces a synthetic 64-element sequence to its 1-minimal 3-element subset', async () => {
    const items = Array.from({ length: 64 }, (_, i) => i);
    const { minimized, probesExecuted } = await ddmin(items, async (subset) => {
      const a = subset.indexOf(7);
      const b = subset.indexOf(31);
      const c = subset.indexOf(58);
      return a !== -1 && b !== -1 && c !== -1 && a < b && b < c;
    });
    expect(minimized).toEqual([7, 31, 58]);
    expect(probesExecuted).toBeGreaterThan(0);
  });

  it('rejects candidate subsequences with dangling producer bindings', () => {
    const consumer: RequestStep = {
      id: 2,
      endpointId: 'get:/orders/{id}',
      endpointKey: 'GET /orders/{id}',
      method: 'GET',
      pathTemplate: '/orders/{id}',
      pathParams: {
        id: { kind: 'binding', stepIndex: 0, source: 'body', path: 'id' },
      },
      query: {},
      headers: {},
      expectedStatuses: [200],
      concurrency: 1,
      mutationTags: ['happy'],
    };
    expect(remapSequenceBindings([{ originalIndex: 1, step: consumer }])).toBeNull();
  });
});

describe('arena end-to-end discovery, ddmin minimization, and repro export', () => {
  it('discovers and minimizes state-leak-api bug to <= 4 steps', async () => {
    const server = await startStateLeakApi();
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'faultline-state-'));
    try {
      const { graph, trace } = await discoverFailure(server, 250, [42n, 7n, 13n, 99n, 2026n]);
      expect(trace.failure.kind).toBe('http_5xx');
      expect(trace.failure.endpointKey).toBe('POST /orders/{id}/refund');

      const longTrace = padTraceToMinSteps(trace, 54);
      expect(longTrace.steps.length).toBeGreaterThanOrEqual(50);

      const artifact = await minimizeTrace(longTrace, graph, {
        beforeProbe: () => server.reset(),
      });

      expect(artifact.originalStepCount).toBeGreaterThanOrEqual(50);
      expect(artifact.minimizedStepCount).toBeLessThanOrEqual(4);
      expect(artifact.steps.map((s) => s.pathTemplate)).toEqual([
        '/orders',
        '/orders/{id}/cancel',
        '/orders/{id}/reopen',
        '/orders/{id}/refund',
      ]);

      const artifactPath = path.join(tmpDir, 'state-leak.faultline.json');
      const reproPath = path.join(tmpDir, 'state-leak.repro.test.ts');
      await writeArtifact(artifactPath, artifact);
      await writeVitestRepro(reproPath, artifact);

      server.reset();
      const replay = await executeSequence(artifact.steps, graph, server.url);
      expect(replay.failure?.kind).toBe('http_5xx');

      server.reset();
      await assertGeneratedReproFails(artifactPath, reproPath, server.url);
    } finally {
      await server.close();
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('discovers and minimizes race-ledger-api TOCTOU bug to <= 4 steps', async () => {
    const server = await startRaceLedgerApi();
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'faultline-race-'));
    try {
      const { graph, trace } = await discoverFailure(server, 200, [42n, 7n, 13n, 99n, 2026n]);
      expect(trace.failure.kind).toBe('schema_violation');
      expect(trace.failure.endpointKey).toBe('POST /wallets/{id}/debit');

      const longTrace = padTraceToMinSteps(trace, 52);
      const artifact = await minimizeTrace(longTrace, graph, {
        beforeProbe: () => server.reset(),
        raceRetries: 3,
      });

      expect(artifact.originalStepCount).toBeGreaterThanOrEqual(50);
      expect(artifact.minimizedStepCount).toBeLessThanOrEqual(4);
      expect(artifact.steps.some((s) => s.concurrency >= 2)).toBe(true);

      const artifactPath = path.join(tmpDir, 'race-ledger.faultline.json');
      const reproPath = path.join(tmpDir, 'race-ledger.repro.test.ts');
      await writeArtifact(artifactPath, artifact);
      await writeVitestRepro(reproPath, artifact);

      server.reset();
      await assertGeneratedReproFails(artifactPath, reproPath, server.url);
    } finally {
      await server.close();
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('discovers and minimizes boundary-parser-api crash to <= 4 steps', async () => {
    const server = await startBoundaryParserApi();
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'faultline-boundary-'));
    try {
      const { graph, trace } = await discoverFailure(server, 150, [42n, 7n, 13n, 99n, 2026n]);
      expect(trace.failure.kind).toBe('http_5xx');

      const longTrace = padTraceToMinSteps(trace, 52);
      const artifact = await minimizeTrace(longTrace, graph, {
        beforeProbe: () => server.reset(),
      });

      expect(artifact.originalStepCount).toBeGreaterThanOrEqual(50);
      expect(artifact.minimizedStepCount).toBeLessThanOrEqual(4);

      const artifactPath = path.join(tmpDir, 'boundary.faultline.json');
      const reproPath = path.join(tmpDir, 'boundary.repro.test.ts');
      await writeArtifact(artifactPath, artifact);
      await writeVitestRepro(reproPath, artifact);

      server.reset();
      await assertGeneratedReproFails(artifactPath, reproPath, server.url);
    } finally {
      await server.close();
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('discovers and minimizes bola-tenant-api authz_violation to 2 steps', async () => {
    const server = await startBolaTenantApi();
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'faultline-bola-'));
    try {
      const spec = await parseOpenApiFile(server.specPath);
      const graph = buildDependencyGraph(spec);
      let foundTrace: TraceRecord | undefined;

      for (const seed of [42n, 7n, 13n, 99n, 2026n]) {
        server.reset();
        const res = await runStatefulSession(graph, {
          seed,
          targetUrl: server.url,
          specPath: server.specPath,
          maxSteps: 100,
          stopOnFirstFailure: true,
          authPrincipals: {
            principalA: { authorization: BOLA_TEST_TOKENS.principalA },
            principalB: { authorization: BOLA_TEST_TOKENS.principalB },
          },
        });
        if (res.trace) {
          foundTrace = res.trace;
          break;
        }
      }

      expect(foundTrace).toBeDefined();
      expect(foundTrace!.failure.kind).toBe('authz_violation');
      expect(foundTrace!.failure.endpointKey).toBe('GET /notes/{id}');

      const longTrace = padTraceToMinSteps(foundTrace!, 52);
      const artifact = await minimizeTrace(longTrace, graph, {
        beforeProbe: () => server.reset(),
      });

      expect(artifact.originalStepCount).toBeGreaterThanOrEqual(50);
      expect(artifact.minimizedStepCount).toBe(2);
      expect(artifact.steps.map((s) => `${s.method} ${s.pathTemplate}`)).toEqual([
        'POST /notes',
        'GET /notes/{id}',
      ]);
      expect(artifact.steps[0]?.principal).toBe('A');
      expect(artifact.steps[1]?.principal).toBe('B');

      const artifactPath = path.join(tmpDir, 'bola.faultline.json');
      const reproPath = path.join(tmpDir, 'bola.repro.test.ts');
      await writeArtifact(artifactPath, artifact);
      await writeVitestRepro(reproPath, artifact);

      server.reset();
      const replay = await executeSequence(artifact.steps, graph, server.url);
      expect(replay.failure?.kind).toBe('authz_violation');

      server.reset();
      await assertGeneratedReproFails(artifactPath, reproPath, server.url);
    } finally {
      await server.close();
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});
