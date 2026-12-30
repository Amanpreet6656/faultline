import { performance } from 'node:perf_hooks';
import {
  isBindingRef,
  type DependencyGraph,
  type EndpointSpec,
  type FailureFinding,
  type HttpExchange,
  type MinimizedArtifact,
  type RequestStep,
  type TelemetryEvent,
  type TraceRecord,
} from '@faultline/core';
import {
  evaluateExchanges,
  executeStep,
  type InvariantCheck,
} from '@faultline/engine';

export interface DdminOptions {
  onProgress?: (info: {
    candidateSize: number;
    bestSize: number;
    granularity: number;
    probesExecuted: number;
    reproduced: boolean;
  }) => void;
}

export interface DdminResult<T> {
  minimized: T[];
  probesExecuted: number;
}

/**
 * Andreas Zeller's Delta Debugging (ddmin) algorithm.
 * Returns a 1-minimal subset of `items` for which `test` returns true.
 */
export async function ddmin<T>(
  items: readonly T[],
  test: (candidate: T[]) => Promise<boolean>,
  options: DdminOptions = {},
): Promise<DdminResult<T>> {
  let current = items.slice();
  if (current.length <= 1) {
    return { minimized: current, probesExecuted: 0 };
  }

  let n = 2;
  let probesExecuted = 0;

  while (current.length >= 2) {
    const chunkSize = Math.ceil(current.length / n);
    const chunks: Array<{ start: number; end: number; slice: T[] }> = [];
    for (let i = 0; i < current.length; i += chunkSize) {
      const end = Math.min(current.length, i + chunkSize);
      chunks.push({ start: i, end, slice: current.slice(i, end) });
    }

    let reduced = false;

    // 1) Try isolated chunks first (aggressive binary reduction).
    for (const chunk of chunks) {
      if (chunk.slice.length === 0 || chunk.slice.length === current.length) continue;
      probesExecuted++;
      const ok = await test(chunk.slice);
      options.onProgress?.({
        candidateSize: chunk.slice.length,
        bestSize: ok ? chunk.slice.length : current.length,
        granularity: n,
        probesExecuted,
        reproduced: ok,
      });
      if (ok) {
        current = chunk.slice;
        n = 2;
        reduced = true;
        break;
      }
    }

    if (reduced) continue;

    // 2) Try complements (dropping one chunk at a time).
    for (const chunk of chunks) {
      const complement = current
        .slice(0, chunk.start)
        .concat(current.slice(chunk.end));
      if (complement.length === 0 || complement.length === current.length) continue;
      probesExecuted++;
      const ok = await test(complement);
      options.onProgress?.({
        candidateSize: complement.length,
        bestSize: ok ? complement.length : current.length,
        granularity: n,
        probesExecuted,
        reproduced: ok,
      });
      if (ok) {
        current = complement;
        n = Math.max(n - 1, 2);
        reduced = true;
        break;
      }
    }

    if (reduced) continue;

    // 3) Increase granularity until each chunk is a single element (1-minimal).
    if (n < current.length) {
      n = Math.min(current.length, n * 2);
    } else {
      break;
    }
  }

  return { minimized: current, probesExecuted };
}

interface IndexedStep {
  originalIndex: number;
  step: RequestStep;
}

function remapValueBindings(
  value: unknown,
  indexMap: Map<number, number>,
): { value: unknown; missing: boolean } {
  if (isBindingRef(value)) {
    const newIndex = indexMap.get(value.stepIndex);
    if (newIndex === undefined) {
      return { value, missing: true };
    }
    return { value: { ...value, stepIndex: newIndex }, missing: false };
  }
  if (Array.isArray(value)) {
    let missing = false;
    const mapped = value.map((item) => {
      const res = remapValueBindings(item, indexMap);
      if (res.missing) missing = true;
      return res.value;
    });
    return { value: mapped, missing };
  }
  if (typeof value === 'object' && value !== null) {
    let missing = false;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      const res = remapValueBindings(v, indexMap);
      if (res.missing) missing = true;
      out[k] = res.value;
    }
    return { value: out, missing };
  }
  return { value, missing: false };
}

/**
 * Remaps dynamic variable bindings when a candidate subsequence drops earlier steps.
 * Returns null if any required binding references a dropped producer step.
 */
export function remapSequenceBindings(
  candidate: readonly IndexedStep[],
): RequestStep[] | null {
  const indexMap = new Map<number, number>();
  for (let i = 0; i < candidate.length; i++) {
    indexMap.set(candidate[i]!.originalIndex, i);
  }

  const out: RequestStep[] = [];
  for (let i = 0; i < candidate.length; i++) {
    const orig = candidate[i]!.step;

    const pathParams: RequestStep['pathParams'] = {};
    for (const [k, v] of Object.entries(orig.pathParams)) {
      const res = remapValueBindings(v, indexMap);
      if (res.missing) return null;
      pathParams[k] = res.value as RequestStep['pathParams'][string];
    }

    const query: RequestStep['query'] = {};
    for (const [k, v] of Object.entries(orig.query)) {
      const res = remapValueBindings(v, indexMap);
      if (res.missing) return null;
      query[k] = res.value as RequestStep['query'][string];
    }

    let body = orig.body;
    if (body !== undefined) {
      const res = remapValueBindings(body, indexMap);
      if (res.missing) return null;
      body = res.value;
    }

    out.push({
      ...orig,
      id: i + 1,
      pathParams,
      query,
      headers: { ...orig.headers },
      body,
      expectedStatuses: orig.expectedStatuses.slice(),
      mutationTags: orig.mutationTags.slice(),
    });
  }

  return out;
}

export interface ExecuteSequenceResult {
  exchanges: HttpExchange[];
  failure?: FailureFinding;
}

export async function executeSequence(
  steps: readonly RequestStep[],
  graph: DependencyGraph,
  targetUrl: string,
  options: {
    timeoutMs?: number;
    invariants?: readonly InvariantCheck[];
  } = {},
): Promise<ExecuteSequenceResult> {
  const endpointMap = new Map<string, EndpointSpec>();
  for (const ep of graph.nodes) endpointMap.set(ep.id, ep);

  const exchanges: HttpExchange[] = [];
  for (let i = 0; i < steps.length; i++) {
    const step = steps[i]!;
    const startIdx = exchanges.length;
    const stepExchanges = await executeStep(step, i, exchanges, {
      baseUrl: targetUrl,
      timeoutMs: options.timeoutMs ?? 5000,
    });
    exchanges.push(...stepExchanges);

    const ep = endpointMap.get(step.endpointId);
    const finding = evaluateExchanges(
      stepExchanges,
      exchanges,
      ep,
      i,
      startIdx,
      options.invariants,
    );
    if (finding) {
      return { exchanges, failure: finding };
    }
  }

  return { exchanges };
}

export interface MinimizeTraceOptions {
  targetUrl?: string;
  timeoutMs?: number;
  invariants?: readonly InvariantCheck[];
  /** Called before each probe (e.g. to reset an in-memory local server state). */
  beforeProbe?: () => void | Promise<void>;
  /** Extra confirmation retries for race-condition steps with concurrency > 1. */
  raceRetries?: number;
  onTelemetry?: (event: TelemetryEvent) => void;
}

function matchesFailure(candidate: FailureFinding | undefined, target: FailureFinding): boolean {
  if (!candidate) return false;
  return (
    candidate.kind === target.kind &&
    candidate.endpointKey === target.endpointKey &&
    (target.status === undefined || candidate.status === target.status)
  );
}

export async function minimizeTrace(
  trace: TraceRecord,
  graph: DependencyGraph,
  options: MinimizeTraceOptions = {},
): Promise<MinimizedArtifact> {
  const targetUrl = options.targetUrl ?? trace.targetUrl;
  const started = performance.now();
  const indexed: IndexedStep[] = trace.steps.map((step, originalIndex) => ({
    originalIndex,
    step,
  }));

  const raceAttempts = Math.max(1, options.raceRetries ?? 2);
  let httpProbesExecuted = 0;

  const probe = async (candidateIndexed: IndexedStep[]): Promise<boolean> => {
    const remapped = remapSequenceBindings(candidateIndexed);
    if (!remapped) {
      // Skip subsets that drop a producer referenced by a retained consumer without issuing HTTP probes.
      return false;
    }

    const attempts = remapped.some((s) => s.concurrency > 1) ? raceAttempts : 1;
    httpProbesExecuted++;
    for (let attempt = 0; attempt < attempts; attempt++) {
      await options.beforeProbe?.();
      const res = await executeSequence(remapped, graph, targetUrl, {
        timeoutMs: options.timeoutMs,
        invariants: options.invariants,
      });
      if (matchesFailure(res.failure, trace.failure)) {
        return true;
      }
    }
    return false;
  };

  const { minimized: minIndexed } = await ddmin(indexed, probe, {
    onProgress: (info) => {
      options.onTelemetry?.({
        type: 'minimize_progress',
        ...info,
        probesExecuted: httpProbesExecuted,
        timestampMs: Date.now(),
      });
    },
  });

  const minimizedSteps =
    remapSequenceBindings(minIndexed) ?? trace.steps.map((s) => ({ ...s }));

  // Re-run the minimized sequence to capture clean final exchanges and failure payload.
  let finalExchanges: HttpExchange[] = [];
  let finalFailure: FailureFinding = trace.failure;
  const finalAttempts = minimizedSteps.some((s) => s.concurrency > 1) ? raceAttempts : 1;
  for (let attempt = 0; attempt < finalAttempts; attempt++) {
    await options.beforeProbe?.();
    const res = await executeSequence(minimizedSteps, graph, targetUrl, {
      timeoutMs: options.timeoutMs,
      invariants: options.invariants,
    });
    finalExchanges = res.exchanges;
    if (res.failure) {
      finalFailure = res.failure;
      break;
    }
  }

  const minimizationMs = Number((performance.now() - started).toFixed(2));
  const artifact: MinimizedArtifact = {
    version: '1.0',
    seed: trace.seed,
    specPath: trace.specPath,
    targetUrl,
    originalStepCount: trace.steps.length,
    minimizedStepCount: minimizedSteps.length,
    minimizationMs,
    probesExecuted: httpProbesExecuted,
    failure: finalFailure,
    steps: minimizedSteps,
    rawExchanges: trace.exchanges,
    minimizedExchanges: finalExchanges,
    createdAt: new Date().toISOString(),
  };

  options.onTelemetry?.({
    type: 'minimize_done',
    artifact,
    timestampMs: Date.now(),
  });

  return artifact;
}
