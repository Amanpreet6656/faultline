import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildCoverageSignature,
  type HttpExchange,
  type MinimizedArtifact,
  type TelemetryEvent,
} from '@faultline/core';
import { computeLatencyStats } from '@faultline/engine';

export interface TelemetrySnapshot {
  status: 'idle' | 'running' | 'minimizing' | 'fault' | 'clean';
  seed: string | null;
  targetUrl: string | null;
  specPath: string | null;
  totalRequests: number;
  uniqueSignatures: number;
  requestsPerSec: number;
  latencyMs: { p50: number; p95: number; p99: number };
  graph: {
    nodes: Array<{ id: string; method: string; path: string; key: string }>;
    edges: Array<{ from: string; to: string; bindingCount: number; reason: string }>;
    adjacency: Record<string, string[]>;
    brokenCycles: Array<{ from: string; to: string; reason: string }>;
  } | null;
  coverageSamples: Array<{ req: number; signatures: number }>;
  latencySamples: Array<{ req: number; p50: number; p95: number; p99: number }>;
  exchanges: HttpExchange[];
  failure: MinimizedArtifact['failure'] | null;
  minimizeProgress: {
    candidateSize: number;
    bestSize: number;
    granularity: number;
    probesExecuted: number;
  } | null;
  artifact: MinimizedArtifact | null;
}

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

function createInitialSnapshot(): TelemetrySnapshot {
  return {
    status: 'idle',
    seed: null,
    targetUrl: null,
    specPath: null,
    totalRequests: 0,
    uniqueSignatures: 0,
    requestsPerSec: 0,
    latencyMs: { p50: 0, p95: 0, p99: 0 },
    graph: null,
    coverageSamples: [],
    latencySamples: [],
    exchanges: [],
    failure: null,
    minimizeProgress: null,
    artifact: null,
  };
}

export function resolveDefaultConsoleDist(): string {
  const currentDir = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(currentDir, '../../console/dist');
}

export interface TelemetryServerHandle {
  url: string;
  port: number;
  pushEvent: (event: TelemetryEvent) => void;
  loadArtifact: (artifact: MinimizedArtifact) => void;
  getSnapshot: () => TelemetrySnapshot;
  close: () => Promise<void>;
}

export async function startTelemetryServer(options: {
  port?: number;
  consoleDistDir?: string;
} = {}): Promise<TelemetryServerHandle> {
  const distDir = path.resolve(options.consoleDistDir ?? resolveDefaultConsoleDist());
  const snapshot: TelemetrySnapshot = createInitialSnapshot();
  const sseClients = new Set<http.ServerResponse>();

  const broadcast = () => {
    const payload = `event: snapshot\ndata: ${JSON.stringify(snapshot)}\n\n`;
    for (const res of sseClients) {
      if (!res.writableEnded) {
        res.write(payload);
      }
    }
  };

  const applyEvent = (event: TelemetryEvent) => {
    switch (event.type) {
      case 'run_start':
        snapshot.status = 'running';
        snapshot.seed = event.seed;
        snapshot.targetUrl = event.targetUrl;
        snapshot.specPath = event.specPath;
        snapshot.graph = event.graph;
        snapshot.coverageSamples = [];
        snapshot.latencySamples = [];
        snapshot.exchanges = [];
        snapshot.failure = null;
        snapshot.artifact = null;
        snapshot.minimizeProgress = null;
        snapshot.totalRequests = 0;
        snapshot.uniqueSignatures = 0;
        snapshot.requestsPerSec = 0;
        snapshot.latencyMs = { p50: 0, p95: 0, p99: 0 };
        break;
      case 'step_result':
        snapshot.totalRequests = event.totalRequests;
        snapshot.uniqueSignatures = event.uniqueSignatures;
        snapshot.requestsPerSec = event.requestsPerSec;
        snapshot.latencyMs = event.latencyMs;
        snapshot.exchanges.push(event.exchange);
        if (snapshot.exchanges.length > 500) {
          snapshot.exchanges.shift();
        }
        snapshot.coverageSamples.push({
          req: event.totalRequests,
          signatures: event.uniqueSignatures,
        });
        snapshot.latencySamples.push({
          req: event.totalRequests,
          p50: event.latencyMs.p50,
          p95: event.latencyMs.p95,
          p99: event.latencyMs.p99,
        });
        break;
      case 'failure_found':
        snapshot.status = 'minimizing';
        snapshot.failure = event.failure;
        break;
      case 'minimize_progress':
        snapshot.status = 'minimizing';
        snapshot.minimizeProgress = {
          candidateSize: event.candidateSize,
          bestSize: event.bestSize,
          granularity: event.granularity,
          probesExecuted: event.probesExecuted,
        };
        break;
      case 'minimize_done':
        snapshot.status = 'fault';
        snapshot.artifact = event.artifact;
        snapshot.failure = event.artifact.failure;
        break;
      case 'run_complete':
        snapshot.totalRequests = event.stats.totalRequests;
        snapshot.uniqueSignatures = event.stats.uniqueSignatures;
        snapshot.requestsPerSec = event.stats.requestsPerSec;
        snapshot.latencyMs = {
          p50: event.stats.latencyMs.p50,
          p95: event.stats.latencyMs.p95,
          p99: event.stats.latencyMs.p99,
        };
        if (!event.hasFailure) {
          snapshot.status = 'clean';
        } else if (snapshot.status !== 'fault') {
          snapshot.status = 'fault';
        }
        break;
    }
    broadcast();
  };

  const server = http.createServer(async (req, res) => {
    const rawUrl = req.url ?? '/';
    const urlPath = rawUrl.split('?')[0] ?? '/';

    if (urlPath === '/api/health') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, status: snapshot.status }));
      return;
    }

    if (urlPath === '/api/state') {
      res.writeHead(200, {
        'content-type': 'application/json',
        'cache-control': 'no-store',
      });
      res.end(JSON.stringify(snapshot));
      return;
    }

    if (urlPath === '/api/events') {
      res.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
      });
      sseClients.add(res);
      res.write(`event: snapshot\ndata: ${JSON.stringify(snapshot)}\n\n`);
      req.on('close', () => {
        sseClients.delete(res);
      });
      return;
    }

    // Serve static assets from built console dist with strict path traversal prevention.
    let decodedPath: string;
    try {
      decodedPath = decodeURIComponent(urlPath);
    } catch {
      res.writeHead(400, { 'content-type': 'text/plain' });
      res.end('Bad Request');
      return;
    }
    const safeRel = decodedPath === '/' ? 'index.html' : decodedPath.replace(/^\/+/, '');
    const candidate = path.resolve(distDir, safeRel);
    const isInsideDist = candidate.startsWith(distDir + path.sep);
    if (!isInsideDist || decodedPath.includes('\0')) {
      res.writeHead(403, { 'content-type': 'text/plain' });
      res.end('Forbidden');
      return;
    }

    const fileToServe = existsSync(candidate) ? candidate : path.join(distDir, 'index.html');
    if (!existsSync(fileToServe)) {
      res.writeHead(404, { 'content-type': 'text/plain' });
      res.end('Console assets not built. Run pnpm --filter @faultline/console build.');
      return;
    }

    try {
      const data = await readFile(fileToServe);
      const ext = path.extname(fileToServe).toLowerCase();
      res.writeHead(200, { 'content-type': MIME_TYPES[ext] ?? 'application/octet-stream' });
      res.end(data);
    } catch {
      res.writeHead(500, { 'content-type': 'text/plain' });
      res.end('Failed to serve asset');
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.listen(options.port ?? 4177, '127.0.0.1', () => resolve());
    server.on('error', reject);
  });

  const addr = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${addr.port}`,
    port: addr.port,
    pushEvent: applyEvent,
    loadArtifact: (artifact: MinimizedArtifact) => {
      const exchanges = artifact.rawExchanges ?? [];
      const seenSigs = new Set<string>();
      const latencies: number[] = [];
      const coverageSamples: Array<{ req: number; signatures: number }> = [];
      const latencySamples: Array<{ req: number; p50: number; p95: number; p99: number }> = [];
      let totalDurationMs = 0;
      let minStartMs = Number.POSITIVE_INFINITY;
      let maxEndMs = Number.NEGATIVE_INFINITY;

      for (let i = 0; i < exchanges.length; i++) {
        const ex = exchanges[i]!;
        const sig = buildCoverageSignature(
          `${ex.method} ${ex.pathTemplate}`,
          ex.status,
          ex.responseBody,
        );
        seenSigs.add(sig);
        const dur = Number.isFinite(ex.durationMs) && ex.durationMs > 0 ? ex.durationMs : 0;
        latencies.push(dur);
        totalDurationMs += dur;
        if (Number.isFinite(ex.timestampMs)) {
          minStartMs = Math.min(minStartMs, ex.timestampMs);
          maxEndMs = Math.max(maxEndMs, ex.timestampMs + dur);
        }
        const pct = computeLatencyStats(latencies);
        coverageSamples.push({ req: i + 1, signatures: seenSigs.size });
        latencySamples.push({ req: i + 1, p50: pct.p50, p95: pct.p95, p99: pct.p99 });
      }

      const finalLatency = computeLatencyStats(latencies);
      const wallSpanMs =
        Number.isFinite(minStartMs) && Number.isFinite(maxEndMs) && maxEndMs > minStartMs
          ? maxEndMs - minStartMs
          : 0;
      const elapsedMs = Math.max(wallSpanMs, totalDurationMs, exchanges.length > 0 ? 1 : 0);
      const requestsPerSec =
        exchanges.length > 0 && elapsedMs > 0
          ? Number(((exchanges.length / elapsedMs) * 1000).toFixed(2))
          : 0;

      snapshot.status = 'fault';
      snapshot.seed = artifact.seed;
      snapshot.specPath = artifact.specPath;
      snapshot.targetUrl = artifact.targetUrl;
      snapshot.artifact = artifact;
      snapshot.failure = artifact.failure;
      snapshot.exchanges = exchanges;
      snapshot.totalRequests = exchanges.length;
      snapshot.uniqueSignatures = seenSigs.size;
      snapshot.requestsPerSec = requestsPerSec;
      snapshot.latencyMs = {
        p50: finalLatency.p50,
        p95: finalLatency.p95,
        p99: finalLatency.p99,
      };
      snapshot.coverageSamples = coverageSamples;
      snapshot.latencySamples = latencySamples;
      broadcast();
    },
    getSnapshot: () => structuredClone(snapshot),
    close: async () => {
      for (const client of sseClients) {
        client.end();
      }
      sseClients.clear();
      await new Promise<void>((res, rej) => {
        server.closeAllConnections?.();
        server.close((err) => (err ? rej(err) : res()));
      });
    },
  };
}
