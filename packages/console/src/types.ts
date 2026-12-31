export interface GraphNodeInfo {
  id: string;
  method: string;
  path: string;
  key: string;
}

export interface GraphEdgeInfo {
  from: string;
  to: string;
  bindingCount: number;
  reason: string;
}

export interface GraphSnapshot {
  nodes: GraphNodeInfo[];
  edges: GraphEdgeInfo[];
  adjacency: Record<string, string[]>;
  brokenCycles: Array<{ from: string; to: string; reason: string }>;
}

export interface ExchangeItem {
  stepId: number;
  stepIndex: number;
  method: string;
  pathTemplate: string;
  url: string;
  requestBody?: unknown;
  status: number;
  responseBody: unknown;
  durationMs: number;
  timestampMs: number;
  error?: string;
  concurrentGroupId?: number;
  concurrentIndex?: number;
  principal?: 'A' | 'B';
}

export interface FailureInfo {
  kind: string;
  endpointKey: string;
  status?: number;
  message: string;
  stepIndex: number;
  exchangeIndex: number;
  details?: unknown;
}

export interface StepItem {
  id: number;
  method: string;
  pathTemplate: string;
  concurrency: number;
  mutationTags: string[];
  pathParams: Record<string, unknown>;
  query: Record<string, unknown>;
  body?: unknown;
  principal?: 'A' | 'B';
}

export interface CoverageSample {
  req: number;
  signatures: number;
}

export interface LatencySample {
  req: number;
  p50: number;
  p95: number;
  p99: number;
}

export interface ConsoleSnapshot {
  status: 'idle' | 'running' | 'minimizing' | 'fault' | 'clean';
  seed: string | null;
  targetUrl: string | null;
  specPath: string | null;
  totalRequests: number;
  uniqueSignatures: number;
  requestsPerSec: number;
  latencyMs: { p50: number; p95: number; p99: number };
  graph: GraphSnapshot | null;
  coverageSamples: CoverageSample[];
  latencySamples: LatencySample[];
  exchanges: ExchangeItem[];
  failure: FailureInfo | null;
  minimizeProgress: {
    candidateSize: number;
    bestSize: number;
    granularity: number;
    probesExecuted: number;
  } | null;
  artifact: {
    originalStepCount: number;
    minimizedStepCount: number;
    minimizationMs: number;
    probesExecuted: number;
    steps: StepItem[];
    rawExchanges: ExchangeItem[];
    minimizedExchanges: ExchangeItem[];
    failure: FailureInfo;
  } | null;
}
