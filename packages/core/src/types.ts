export type HttpMethod =
  | 'GET'
  | 'POST'
  | 'PUT'
  | 'PATCH'
  | 'DELETE'
  | 'HEAD'
  | 'OPTIONS';

export interface SchemaObject {
  type?: string | string[];
  format?: string;
  enum?: unknown[];
  const?: unknown;
  properties?: Record<string, SchemaObject>;
  required?: string[];
  items?: SchemaObject;
  additionalProperties?: boolean | SchemaObject;
  minimum?: number;
  maximum?: number;
  exclusiveMinimum?: number | boolean;
  exclusiveMaximum?: number | boolean;
  minLength?: number;
  maxLength?: number;
  minItems?: number;
  maxItems?: number;
  pattern?: string;
  nullable?: boolean;
  default?: unknown;
  example?: unknown;
  oneOf?: SchemaObject[];
  anyOf?: SchemaObject[];
  allOf?: SchemaObject[];
  description?: string;
  $ref?: string;
}

export interface ParameterDef {
  name: string;
  in: 'path' | 'query' | 'header' | 'cookie';
  required: boolean;
  schema: SchemaObject;
  description?: string;
}

export interface ResponseSpec {
  statusCode: string;
  description?: string;
  contentType?: string;
  schema?: SchemaObject;
}

export interface EndpointSpec {
  id: string;
  key: string;
  operationId?: string;
  method: HttpMethod;
  path: string;
  summary?: string;
  tags: string[];
  parameters: ParameterDef[];
  requestBodySchema?: SchemaObject;
  requestBodyRequired: boolean;
  requestContentType?: string;
  responses: Record<string, ResponseSpec>;
}

export interface OpenApiSpecSummary {
  title: string;
  version: string;
  openapiVersion: string;
  servers: string[];
  endpoints: EndpointSpec[];
}

export interface ResourceBinding {
  id: string;
  producerId: string;
  producerKey: string;
  consumerId: string;
  consumerKey: string;
  /** Dotted path within producer JSON response body, e.g. "id" or "data.orderId". */
  producerField: string;
  /** Target location in consumer request. */
  consumerIn: 'path' | 'query' | 'body';
  consumerParam: string;
  resourceName: string;
  confidence: number;
  reason: string;
}

export interface GraphEdge {
  from: string;
  to: string;
  bindings: ResourceBinding[];
}

export interface DependencyGraph {
  spec: OpenApiSpecSummary;
  nodes: EndpointSpec[];
  edges: GraphEdge[];
  bindings: ResourceBinding[];
  topologicalOrder: string[];
  brokenCycles: Array<{ from: string; to: string; reason: string }>;
  adjacency: Record<string, string[]>;
}

export type MutationTag =
  | 'happy'
  | 'boundary-int'
  | 'boundary-str'
  | 'null-field'
  | 'missing-field'
  | 'deep-nest'
  | 'wrong-type'
  | 'lifecycle-ooo'
  | 'concurrent-dup'
  | 'cross-principal';

export interface BindingRef {
  kind: 'binding';
  /** Index into the trace's steps array producing this value. */
  stepIndex: number;
  source: 'body' | 'header';
  /** Dotted JSON path or lowercased header name. */
  path: string;
  /** Original fallback value if producer step is missing or field absent. */
  fallback?: string | number | boolean | null;
}

export interface StepBindingUsage {
  target: 'path' | 'query' | 'header' | 'body';
  key: string;
  ref: BindingRef;
}

export interface RequestStep {
  id: number;
  endpointId: string;
  endpointKey: string;
  method: HttpMethod;
  pathTemplate: string;
  pathParams: Record<string, string | number | boolean | null | BindingRef>;
  query: Record<string, string | number | boolean | null | BindingRef>;
  headers: Record<string, string>;
  body?: unknown;
  expectedStatuses: number[];
  /** Number of identical requests fired concurrently (1 for normal sequential step). */
  concurrency: number;
  mutationTags: MutationTag[];
  /** Optional principal label when executing multi-principal authorization checks. */
  principal?: 'A' | 'B';
}

export interface HttpExchange {
  stepId: number;
  stepIndex: number;
  method: HttpMethod;
  pathTemplate: string;
  url: string;
  requestHeaders: Record<string, string>;
  requestBody?: unknown;
  status: number;
  responseHeaders: Record<string, string>;
  responseBody: unknown;
  rawBody: string;
  durationMs: number;
  timestampMs: number;
  error?: string;
  concurrentGroupId?: number;
  concurrentIndex?: number;
  principal?: 'A' | 'B';
}

export type FailureKind =
  | 'http_5xx'
  | 'schema_violation'
  | 'invariant_violation'
  | 'authz_violation'
  | 'network_error';

export interface FailureFinding {
  kind: FailureKind;
  endpointKey: string;
  status?: number;
  message: string;
  details?: unknown;
  stepIndex: number;
  exchangeIndex: number;
}

export interface CoveragePoint {
  stepIndex: number;
  totalRequests: number;
  uniqueSignatures: number;
  elapsedMs: number;
}

export interface RunStats {
  seed: string;
  targetUrl: string;
  specPath: string;
  totalSteps: number;
  totalRequests: number;
  uniqueSignatures: number;
  errorCount: number;
  elapsedMs: number;
  requestsPerSec: number;
  latencyMs: {
    p50: number;
    p95: number;
    p99: number;
    min: number;
    max: number;
  };
  coverageCurve: CoveragePoint[];
}

export interface TraceRecord {
  seed: string;
  targetUrl: string;
  specPath: string;
  steps: RequestStep[];
  exchanges: HttpExchange[];
  failure: FailureFinding;
  stats: RunStats;
}

export interface MinimizedArtifact {
  version: '1.0';
  seed: string;
  specPath: string;
  targetUrl: string;
  originalStepCount: number;
  minimizedStepCount: number;
  minimizationMs: number;
  probesExecuted: number;
  failure: FailureFinding;
  steps: RequestStep[];
  rawExchanges: HttpExchange[];
  minimizedExchanges: HttpExchange[];
  createdAt: string;
}

export type TelemetryEvent =
  | {
      type: 'run_start';
      seed: string;
      targetUrl: string;
      specPath: string;
      maxSteps: number;
      graph: {
        nodes: Array<{ id: string; method: HttpMethod; path: string; key: string }>;
        edges: Array<{ from: string; to: string; bindingCount: number; reason: string }>;
        adjacency: Record<string, string[]>;
        brokenCycles: Array<{ from: string; to: string; reason: string }>;
      };
      timestampMs: number;
    }
  | {
      type: 'step_result';
      exchange: HttpExchange;
      totalRequests: number;
      uniqueSignatures: number;
      requestsPerSec: number;
      latencyMs: { p50: number; p95: number; p99: number };
      isNewCoverage: boolean;
      signature: string;
      timestampMs: number;
    }
  | {
      type: 'failure_found';
      failure: FailureFinding;
      rawStepCount: number;
      timestampMs: number;
    }
  | {
      type: 'minimize_progress';
      candidateSize: number;
      bestSize: number;
      granularity: number;
      probesExecuted: number;
      reproduced: boolean;
      timestampMs: number;
    }
  | {
      type: 'minimize_done';
      artifact: MinimizedArtifact;
      timestampMs: number;
    }
  | {
      type: 'run_complete';
      stats: RunStats;
      hasFailure: boolean;
      timestampMs: number;
    };

export function isBindingRef(value: unknown): value is BindingRef {
  return (
    typeof value === 'object' &&
    value !== null &&
    (value as Partial<BindingRef>).kind === 'binding' &&
    typeof (value as Partial<BindingRef>).stepIndex === 'number' &&
    typeof (value as Partial<BindingRef>).path === 'string'
  );
}

export function getAtPath(obj: unknown, dottedPath: string): unknown {
  if (obj === null || obj === undefined || dottedPath.length === 0) {
    return undefined;
  }
  const parts = dottedPath.split('.');
  let current: unknown = obj;
  for (const part of parts) {
    if (current === null || current === undefined || typeof current !== 'object') {
      return undefined;
    }
    if (Array.isArray(current)) {
      const idx = Number(part);
      if (!Number.isInteger(idx) || idx < 0 || idx >= current.length) {
        return undefined;
      }
      current = current[idx];
    } else {
      current = (current as Record<string, unknown>)[part];
    }
  }
  return current;
}
