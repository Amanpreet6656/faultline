import { performance } from 'node:perf_hooks';
import {
  Xoshiro256StarStar,
  buildCoverageSignature,
  getAtPath,
  isBindingRef,
  type BindingRef,
  type CoveragePoint,
  type DependencyGraph,
  type EndpointSpec,
  type FailureFinding,
  type HttpExchange,
  type MutationTag,
  type RequestStep,
  type ResourceBinding,
  type RunStats,
  type TelemetryEvent,
  type TraceRecord,
} from '@faultline/core';
import { assertLocalhostUrl } from './localhost-guard.js';
import { CorpusScheduler, generateHappyValue, mutateRequestBody } from './mutator.js';
import { validateSchema } from './validator.js';

export type InvariantCheck = (
  exchange: HttpExchange,
  allExchanges: readonly HttpExchange[],
  endpoint: EndpointSpec | undefined,
) => FailureFinding | undefined;

export interface ExecuteStepOptions {
  timeoutMs?: number;
  baseUrl: string;
}

export interface AuthPrincipalConfig {
  principalA: Record<string, string>;
  principalB: Record<string, string>;
  /** Path templates or prefix globs (e.g. `/posts/{id}`, `/public/*`) excluded from cross-principal 2xx checks. */
  publicPaths?: readonly string[];
}

export function isPublicPath(pathTemplate: string, publicPaths: readonly string[] | undefined): boolean {
  if (!publicPaths || publicPaths.length === 0) return false;
  for (const rawPattern of publicPaths) {
    const pattern = rawPattern.trim();
    if (pattern.length === 0) continue;
    if (pattern === pathTemplate) return true;
    if (pattern.endsWith('*')) {
      const prefix = pattern.slice(0, -1);
      if (pathTemplate.startsWith(prefix)) return true;
    }
  }
  return false;
}

export interface RunSessionOptions {
  seed: bigint | number | string;
  targetUrl: string;
  specPath: string;
  maxSteps?: number;
  timeoutMs?: number;
  stopOnFirstFailure?: boolean;
  invariants?: readonly InvariantCheck[];
  authPrincipals?: AuthPrincipalConfig;
  onTelemetry?: (event: TelemetryEvent) => void;
}

export interface RunSessionResult {
  stats: RunStats;
  steps: RequestStep[];
  exchanges: HttpExchange[];
  failure?: FailureFinding;
  trace?: TraceRecord;
}

function resolveBindingRef(
  ref: BindingRef,
  exchangesByStepIndex: Map<number, HttpExchange>,
): unknown {
  const producer = exchangesByStepIndex.get(ref.stepIndex);
  if (producer) {
    if (ref.source === 'header') {
      const val = producer.responseHeaders[ref.path.toLowerCase()];
      if (val !== undefined) return val;
    } else {
      const val = getAtPath(producer.responseBody, ref.path);
      if (val !== undefined && val !== null) return val;
    }
  }
  return ref.fallback !== undefined ? ref.fallback : 'missing_id';
}

function resolveValueTree(
  value: unknown,
  exchangesByStepIndex: Map<number, HttpExchange>,
): unknown {
  if (isBindingRef(value)) {
    return resolveBindingRef(value, exchangesByStepIndex);
  }
  if (Array.isArray(value)) {
    return value.map((item) => resolveValueTree(item, exchangesByStepIndex));
  }
  if (typeof value === 'object' && value !== null) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = resolveValueTree(v, exchangesByStepIndex);
    }
    return out;
  }
  return value;
}

export function buildResolvedUrl(
  baseUrl: string,
  step: RequestStep,
  exchangesByStepIndex: Map<number, HttpExchange>,
): string {
  const safeBase = assertLocalhostUrl(baseUrl);
  let resolvedPath = step.pathTemplate;
  for (const [name, rawVal] of Object.entries(step.pathParams)) {
    const val = isBindingRef(rawVal) ? resolveBindingRef(rawVal, exchangesByStepIndex) : rawVal;
    resolvedPath = resolvedPath.replace(
      `{${name}}`,
      encodeURIComponent(String(val ?? 'missing')),
    );
  }

  const basePath = safeBase.pathname.replace(/\/$/, '');
  const fullPath = `${basePath}${resolvedPath.startsWith('/') ? '' : '/'}${resolvedPath}`;
  const target = new URL(fullPath, safeBase.origin);

  for (const [k, rawVal] of Object.entries(step.query)) {
    const val = isBindingRef(rawVal) ? resolveBindingRef(rawVal, exchangesByStepIndex) : rawVal;
    if (val !== undefined && val !== null) {
      target.searchParams.set(k, String(val));
    }
  }

  // Re-verify final constructed URL cannot escape localhost (e.g. via path traversal or malformed template).
  return assertLocalhostUrl(target.toString()).toString();
}

async function performSingleRequest(
  url: string,
  step: RequestStep,
  stepIndex: number,
  body: unknown,
  timeoutMs: number,
  concurrentGroupId?: number,
  concurrentIndex?: number,
): Promise<HttpExchange> {
  assertLocalhostUrl(url);
  const headers: Record<string, string> = { ...step.headers };
  let serializedBody: string | undefined;
  if (body !== undefined && step.method !== 'GET' && step.method !== 'HEAD') {
    serializedBody = JSON.stringify(body);
    if (!Object.keys(headers).some((k) => k.toLowerCase() === 'content-type')) {
      headers['content-type'] = 'application/json';
    }
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const started = performance.now();
  const timestampMs = Date.now();

  try {
    const res = await fetch(url, {
      method: step.method,
      headers,
      body: serializedBody,
      signal: controller.signal,
      // Block HTTP 3xx redirects from leaving localhost.
      redirect: 'manual',
    });

    const rawBody = await res.text();
    const durationMs = Number((performance.now() - started).toFixed(3));
    const responseHeaders: Record<string, string> = {};
    res.headers.forEach((v, k) => {
      responseHeaders[k.toLowerCase()] = v;
    });

    let parsedBody: unknown = rawBody.length > 0 ? rawBody : undefined;
    if (rawBody.length > 0) {
      const ct = responseHeaders['content-type'] ?? '';
      if (ct.includes('json') || rawBody.trimStart().startsWith('{') || rawBody.trimStart().startsWith('[')) {
        try {
          parsedBody = JSON.parse(rawBody);
        } catch {
          parsedBody = { __invalidJson: true, raw: rawBody.slice(0, 500) };
        }
      }
    }

    return {
      stepId: step.id,
      stepIndex,
      method: step.method,
      pathTemplate: step.pathTemplate,
      url,
      requestHeaders: headers,
      requestBody: body,
      status: res.status,
      responseHeaders,
      responseBody: parsedBody,
      rawBody,
      durationMs,
      timestampMs,
      concurrentGroupId,
      concurrentIndex,
      principal: step.principal,
    };
  } catch (err) {
    const durationMs = Number((performance.now() - started).toFixed(3));
    const message = err instanceof Error ? err.message : String(err);
    return {
      stepId: step.id,
      stepIndex,
      method: step.method,
      pathTemplate: step.pathTemplate,
      url,
      requestHeaders: headers,
      requestBody: body,
      status: 0,
      responseHeaders: {},
      responseBody: undefined,
      rawBody: '',
      durationMs,
      timestampMs,
      error: message,
      concurrentGroupId,
      concurrentIndex,
      principal: step.principal,
    };
  } finally {
    clearTimeout(timer);
  }
}

export async function executeStep(
  step: RequestStep,
  stepIndex: number,
  previousExchanges: readonly HttpExchange[],
  options: ExecuteStepOptions,
): Promise<HttpExchange[]> {
  const timeoutMs = options.timeoutMs ?? 5000;
  const byStepIndex = new Map<number, HttpExchange>();
  for (const ex of previousExchanges) {
    if (!byStepIndex.has(ex.stepIndex) || (ex.status >= 200 && ex.status < 300)) {
      byStepIndex.set(ex.stepIndex, ex);
    }
  }

  const url = buildResolvedUrl(options.baseUrl, step, byStepIndex);
  const body =
    step.body !== undefined ? resolveValueTree(step.body, byStepIndex) : undefined;
  const count = Math.max(1, step.concurrency);

  if (count === 1) {
    const ex = await performSingleRequest(url, step, stepIndex, body, timeoutMs);
    return [ex];
  }

  const groupId = step.id;
  return Promise.all(
    Array.from({ length: count }, (_, idx) =>
      performSingleRequest(url, step, stepIndex, body, timeoutMs, groupId, idx),
    ),
  );
}

export function evaluateExchanges(
  exchanges: readonly HttpExchange[],
  allExchanges: readonly HttpExchange[],
  endpoint: EndpointSpec | undefined,
  stepIndex: number,
  startExchangeIdx: number,
  invariants: readonly InvariantCheck[] = [],
  publicPaths: readonly string[] = [],
): FailureFinding | undefined {
  for (let i = 0; i < exchanges.length; i++) {
    const ex = exchanges[i]!;
    const exchangeIndex = startExchangeIdx + i;
    const endpointKey = endpoint?.key ?? `${ex.method} ${ex.pathTemplate}`;

    if (ex.error) {
      return {
        kind: 'network_error',
        endpointKey,
        status: ex.status,
        message: ex.error,
        stepIndex,
        exchangeIndex,
      };
    }

    if (ex.status >= 500) {
      return {
        kind: 'http_5xx',
        endpointKey,
        status: ex.status,
        message: `Server returned HTTP ${ex.status} on ${endpointKey}`,
        details: ex.responseBody,
        stepIndex,
        exchangeIndex,
      };
    }

    if (
      ex.principal === 'B' &&
      ex.status >= 200 &&
      ex.status < 300 &&
      !isPublicPath(ex.pathTemplate, publicPaths)
    ) {
      return {
        kind: 'authz_violation',
        endpointKey,
        status: ex.status,
        message: `Cross-principal access allowed on ${endpointKey}: Principal B received HTTP ${ex.status} on Principal A's resource`,
        details: { principal: 'B', responseBody: ex.responseBody },
        stepIndex,
        exchangeIndex,
      };
    }

    if (endpoint && ex.status >= 200 && ex.status < 400) {
      if (
        typeof ex.responseBody === 'object' &&
        ex.responseBody !== null &&
        (ex.responseBody as { __invalidJson?: boolean }).__invalidJson === true
      ) {
        return {
          kind: 'schema_violation',
          endpointKey,
          status: ex.status,
          message: `Malformed JSON response on ${endpointKey} (${ex.status})`,
          details: { rawBody: ex.rawBody.slice(0, 500) },
          stepIndex,
          exchangeIndex,
        };
      }

      const respSpec =
        endpoint.responses[String(ex.status)] ??
        endpoint.responses[`${String(ex.status)[0]}XX`] ??
        endpoint.responses.default;

      if (respSpec?.schema && ex.responseBody !== undefined) {
        const result = validateSchema(ex.responseBody, respSpec.schema);
        if (!result.valid) {
          return {
            kind: 'schema_violation',
            endpointKey,
            status: ex.status,
            message: `Response schema violation on ${endpointKey} (${ex.status}): ${result.errors[0]}`,
            details: { errors: result.errors, responseBody: ex.responseBody },
            stepIndex,
            exchangeIndex,
          };
        }
      }
    }

    for (const check of invariants) {
      const finding = check(ex, allExchanges, endpoint);
      if (finding) return finding;
    }
  }

  return undefined;
}

export function computeLatencyStats(samples: readonly number[]): RunStats['latencyMs'] {
  if (samples.length === 0) {
    return { p50: 0, p95: 0, p99: 0, min: 0, max: 0 };
  }
  const sorted = samples.slice().sort((a, b) => a - b);
  const pct = (p: number) => {
    const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
    return Number((sorted[idx] ?? 0).toFixed(2));
  };
  return {
    p50: pct(50),
    p95: pct(95),
    p99: pct(99),
    min: Number((sorted[0] ?? 0).toFixed(2)),
    max: Number((sorted[sorted.length - 1] ?? 0).toFixed(2)),
  };
}

interface PoolEntry {
  stepIndex: number;
  endpointId: string;
  responseBody: unknown;
}

export async function runStatefulSession(
  graph: DependencyGraph,
  options: RunSessionOptions,
): Promise<RunSessionResult> {
  assertLocalhostUrl(options.targetUrl);
  const maxSteps = options.maxSteps ?? 200;
  const timeoutMs = options.timeoutMs ?? 5000;
  const stopOnFirstFailure = options.stopOnFirstFailure ?? true;

  const rng = new Xoshiro256StarStar(options.seed);
  const seedStr = rng.seed.toString();
  const scheduler = new CorpusScheduler(graph.nodes);

  const endpointMap = new Map<string, EndpointSpec>();
  const consumerBindingsMap = new Map<string, ResourceBinding[]>();
  for (const ep of graph.nodes) {
    endpointMap.set(ep.id, ep);
    consumerBindingsMap.set(ep.id, []);
  }
  for (const b of graph.bindings) {
    consumerBindingsMap.get(b.consumerId)?.push(b);
  }

  const producerPool = new Map<string, PoolEntry[]>();
  const steps: RequestStep[] = [];
  const exchanges: HttpExchange[] = [];
  const latencies: number[] = [];
  const coverageCurve: CoveragePoint[] = [];
  let errorCount = 0;
  let failure: FailureFinding | undefined;

  const runStartPerf = performance.now();
  options.onTelemetry?.({
    type: 'run_start',
    seed: seedStr,
    targetUrl: options.targetUrl,
    specPath: options.specPath,
    maxSteps,
    graph: {
      nodes: graph.nodes.map((n) => ({ id: n.id, method: n.method, path: n.path, key: n.key })),
      edges: graph.edges.map((e) => ({
        from: e.from,
        to: e.to,
        bindingCount: e.bindings.length,
        reason: e.bindings[0]?.reason ?? '',
      })),
      adjacency: graph.adjacency,
      brokenCycles: graph.brokenCycles,
    },
    timestampMs: Date.now(),
  });

  if (graph.nodes.length === 0) {
    const stats: RunStats = {
      seed: seedStr,
      targetUrl: options.targetUrl,
      specPath: options.specPath,
      totalSteps: 0,
      totalRequests: 0,
      uniqueSignatures: 0,
      errorCount: 0,
      elapsedMs: Number((performance.now() - runStartPerf).toFixed(2)),
      requestsPerSec: 0,
      latencyMs: computeLatencyStats([]),
      coverageCurve: [],
    };
    options.onTelemetry?.({
      type: 'run_complete',
      stats,
      hasFailure: false,
      timestampMs: Date.now(),
    });
    return { stats, steps, exchanges };
  }

  const buildStepForEndpoint = (ep: EndpointSpec, stepId: number): RequestStep => {
    const bindings = consumerBindingsMap.get(ep.id) ?? [];
    const pathParams: RequestStep['pathParams'] = {};
    const query: RequestStep['query'] = {};
    const tags: MutationTag[] = [];

    // Decide whether to trigger a bounded concurrent duplicate request on mutating endpoints.
    const isMutating = ep.method === 'POST' || ep.method === 'PUT' || ep.method === 'PATCH';
    const hasLiveBinding = bindings.some((b) => (producerPool.get(b.producerId)?.length ?? 0) > 0);
    const wantsCrossPrincipal =
      options.authPrincipals !== undefined &&
      !isPublicPath(ep.path, options.authPrincipals.publicPaths) &&
      hasLiveBinding &&
      ep.parameters.some((p) => p.in === 'path') &&
      rng.nextBool(0.5);
    const useConcurrentDup =
      !wantsCrossPrincipal && isMutating && hasLiveBinding && rng.nextBool(0.18);

    let boundFromPool = false;
    const pickBinding = (inLoc: 'path' | 'query' | 'body', name: string): BindingRef | undefined => {
      const matching = bindings.filter((b) => b.consumerIn === inLoc && b.consumerParam === name);
      if (matching.length === 0) return undefined;
      const binding = matching[0]!;
      const pool = producerPool.get(binding.producerId);
      if (!pool || pool.length === 0) return undefined;
      // Bias slightly toward recent resources to build deep lifecycle chains.
      const chosen =
        rng.nextBool(0.75) && pool.length > 0
          ? pool[Math.max(0, pool.length - 1 - rng.nextInt(0, Math.min(2, pool.length - 1)))]!
          : rng.pick(pool);
      const fallbackVal = getAtPath(chosen.responseBody, binding.producerField);
      boundFromPool = true;
      return {
        kind: 'binding',
        stepIndex: chosen.stepIndex,
        source: 'body',
        path: binding.producerField,
        fallback:
          typeof fallbackVal === 'string' ||
          typeof fallbackVal === 'number' ||
          typeof fallbackVal === 'boolean' ||
          fallbackVal === null
            ? fallbackVal
            : undefined,
      };
    };

    for (const param of ep.parameters) {
      if (param.in === 'path') {
        const ref = pickBinding('path', param.name);
        pathParams[param.name] = ref ?? String(generateHappyValue(param.schema, rng));
      } else if (param.in === 'query' && (param.required || rng.nextBool(0.4))) {
        const ref = pickBinding('query', param.name);
        query[param.name] = ref ?? String(generateHappyValue(param.schema, rng));
      }
    }

    let body: unknown = undefined;
    if (ep.requestBodySchema) {
      const generated = mutateRequestBody(ep.requestBodySchema, rng, useConcurrentDup);
      body = generated.value;
      tags.push(...generated.tags);
      if (typeof body === 'object' && body !== null && !Array.isArray(body)) {
        const rec = body as Record<string, unknown>;
        for (const k of Object.keys(rec)) {
          const ref = pickBinding('body', k);
          if (ref) rec[k] = ref;
        }
      }
    } else if (tags.length === 0) {
      tags.push('happy');
    }

    const useCrossPrincipal = wantsCrossPrincipal && boundFromPool;
    if (useConcurrentDup) {
      tags.push('concurrent-dup');
    }
    if (useCrossPrincipal) {
      tags.push('cross-principal');
    }

    const expectedStatuses = Object.keys(ep.responses)
      .map((s) => Number(s))
      .filter((n) => Number.isInteger(n) && n >= 200 && n < 500);

    let principal: 'A' | 'B' | undefined;
    let headers: Record<string, string> = {};
    if (options.authPrincipals) {
      principal = useCrossPrincipal ? 'B' : 'A';
      headers = {
        ...(principal === 'B'
          ? options.authPrincipals.principalB
          : options.authPrincipals.principalA),
      };
    }

    return {
      id: stepId,
      endpointId: ep.id,
      endpointKey: ep.key,
      method: ep.method,
      pathTemplate: ep.path,
      pathParams,
      query,
      headers,
      body,
      expectedStatuses,
      concurrency: useConcurrentDup ? 2 : 1,
      mutationTags: Array.from(new Set(tags)),
      principal,
    };
  };

  for (let stepIndex = 0; stepIndex < maxSteps; stepIndex++) {
    // Prefer endpoints whose required path bindings already have live produced resources.
    const readyEndpoints = graph.nodes.filter((ep) => {
      const pathParams = ep.parameters.filter((p) => p.in === 'path');
      if (pathParams.length === 0) return true;
      const bindings = consumerBindingsMap.get(ep.id) ?? [];
      return pathParams.every((pp) => {
        const b = bindings.find((x) => x.consumerIn === 'path' && x.consumerParam === pp.name);
        if (!b) return true;
        return (producerPool.get(b.producerId)?.length ?? 0) > 0;
      });
    });

    const candidates = readyEndpoints.length > 0 ? readyEndpoints : graph.nodes;
    const ep = scheduler.pickEndpoint(candidates, rng);
    const step = buildStepForEndpoint(ep, stepIndex + 1);
    steps.push(step);

    const startExchangeIdx = exchanges.length;
    const stepExchanges = await executeStep(step, stepIndex, exchanges, {
      baseUrl: options.targetUrl,
      timeoutMs,
    });
    exchanges.push(...stepExchanges);

    const elapsedMs = Math.max(1, performance.now() - runStartPerf);
    const rps = Number(((exchanges.length / elapsedMs) * 1000).toFixed(2));

    let stepHadError = false;
    for (const ex of stepExchanges) {
      latencies.push(ex.durationMs);
      const signature = buildCoverageSignature(ep.key, ex.status, ex.responseBody);
      const isNewCoverage = scheduler.recordOutcome(ep.id, signature, ex.status);

      // Evict deleted resources from producerPool (whether deleted by A or a vulnerable B DELETE)
      // to prevent noisy stale-ID 404 cascades in subsequent steps.
      if (step.method === 'DELETE' && ex.status >= 200 && ex.status < 300) {
        const deletedStepIndices = new Set<number>();
        for (const val of Object.values(step.pathParams)) {
          if (isBindingRef(val)) {
            deletedStepIndices.add(val.stepIndex);
          }
        }
        if (deletedStepIndices.size > 0) {
          for (const [prodId, entries] of producerPool.entries()) {
            const filtered = entries.filter((entry) => !deletedStepIndices.has(entry.stepIndex));
            if (filtered.length !== entries.length) {
              producerPool.set(prodId, filtered);
            }
          }
        }
      }

      if (
        ex.principal !== 'B' &&
        step.method !== 'DELETE' &&
        ex.status >= 200 &&
        ex.status < 300 &&
        ex.responseBody &&
        typeof ex.responseBody === 'object'
      ) {
        let pool = producerPool.get(ep.id);
        if (!pool) {
          pool = [];
          producerPool.set(ep.id, pool);
        }
        pool.push({ stepIndex, endpointId: ep.id, responseBody: ex.responseBody });
        if (pool.length > 24) pool.shift();
      }
      if (ex.status >= 500 || ex.status === 0) {
        errorCount++;
        stepHadError = true;
      }

      const lat = computeLatencyStats(latencies);
      options.onTelemetry?.({
        type: 'step_result',
        exchange: ex,
        totalRequests: exchanges.length,
        uniqueSignatures: scheduler.uniqueSignatureCount,
        requestsPerSec: rps,
        latencyMs: { p50: lat.p50, p95: lat.p95, p99: lat.p99 },
        isNewCoverage,
        signature,
        timestampMs: Date.now(),
      });
    }

    coverageCurve.push({
      stepIndex,
      totalRequests: exchanges.length,
      uniqueSignatures: scheduler.uniqueSignatureCount,
      elapsedMs: Number(elapsedMs.toFixed(2)),
    });

    const stepFailure = evaluateExchanges(
      stepExchanges,
      exchanges,
      ep,
      stepIndex,
      startExchangeIdx,
      options.invariants,
      options.authPrincipals?.publicPaths,
    );

    if (stepFailure) {
      if (!stepHadError) {
        errorCount++;
      }
      if (!failure) {
        failure = stepFailure;
        options.onTelemetry?.({
          type: 'failure_found',
          failure,
          rawStepCount: steps.length,
          timestampMs: Date.now(),
        });
      }
      if (stopOnFirstFailure) {
        break;
      }
    }
  }

  const totalElapsedMs = Math.max(1, performance.now() - runStartPerf);
  const stats: RunStats = {
    seed: seedStr,
    targetUrl: options.targetUrl,
    specPath: options.specPath,
    totalSteps: steps.length,
    totalRequests: exchanges.length,
    uniqueSignatures: scheduler.uniqueSignatureCount,
    errorCount,
    elapsedMs: Number(totalElapsedMs.toFixed(2)),
    requestsPerSec: Number(((exchanges.length / totalElapsedMs) * 1000).toFixed(2)),
    latencyMs: computeLatencyStats(latencies),
    coverageCurve,
  };

  options.onTelemetry?.({
    type: 'run_complete',
    stats,
    hasFailure: failure !== undefined,
    timestampMs: Date.now(),
  });

  if (failure) {
    return {
      stats,
      steps,
      exchanges,
      failure,
      trace: {
        seed: seedStr,
        targetUrl: options.targetUrl,
        specPath: options.specPath,
        steps,
        exchanges,
        failure,
        stats,
      },
    };
  }

  return { stats, steps, exchanges };
}
