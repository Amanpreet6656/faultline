import path from 'node:path';
import { mkdir, writeFile } from 'node:fs/promises';
import { parseOpenApiFile, buildDependencyGraph, importHarFileToOpenApi } from '@faultline/graph';
import { assertLocalhostUrl, runStatefulSession, type AuthPrincipalConfig } from '@faultline/engine';
import {
  executeSequence,
  loadArtifact,
  minimizeTrace,
  writeArtifact,
  writeVitestRepro,
} from '@faultline/minimizer';
import { startTelemetryServer, type TelemetryServerHandle } from './telemetry-server.js';

export interface CliResult {
  exitCode: number;
  stdout: string[];
  stderr: string[];
}

function getFlag(args: string[], name: string): string | undefined {
  const idx = args.indexOf(name);
  if (idx === -1 || idx + 1 >= args.length) return undefined;
  return args[idx + 1];
}

function hasFlag(args: string[], name: string): boolean {
  return args.includes(name);
}

function parsePositiveInt(raw: string | undefined, defaultValue: number, flag: string): number {
  if (raw === undefined) return defaultValue;
  const num = Number(raw);
  if (!Number.isInteger(num) || num <= 0) {
    throw new Error(`Invalid ${flag} value "${raw}": expected a positive integer`);
  }
  return num;
}

function parsePort(raw: string | undefined, defaultValue: number, flag: string): number {
  if (raw === undefined) return defaultValue;
  const num = Number(raw);
  if (!Number.isInteger(num) || num < 0 || num > 65535) {
    throw new Error(`Invalid ${flag} value "${raw}": expected an integer port in 0..65535`);
  }
  return num;
}

function parseHeaderFlag(raw: string, flag: string): Record<string, string> {
  const sep = raw.indexOf(':');
  if (sep <= 0) {
    throw new Error(`Invalid ${flag} value: expected "Header-Name: value"`);
  }
  const name = raw.slice(0, sep).trim().toLowerCase();
  const value = raw.slice(sep + 1).trim();
  if (name.length === 0 || value.length === 0) {
    throw new Error(`Invalid ${flag} value: header name and value must be non-empty`);
  }
  return { [name]: value };
}

function usage(): string {
  return [
    'Faultline - Deterministic stateful API QA & ddmin crash minimizer',
    '',
    'Commands:',
    '  faultline run --spec <path> --target <url> [--seed <uint64>] [--steps <n>] [--out <dir>] [--timeout <ms>] [--principal-a <hdr>] [--principal-b <hdr>] [--public-paths <p1,p2>] [--no-minimize] [--ui] [--ui-port <port>]',
    '  faultline import-har <traffic.har> [--out <spec.yaml>] [--title <name>] [--server <url>]',
    '  faultline replay <file.faultline.json> [--target <url>]',
    '  faultline ui [--port <port>] [--artifact <file.faultline.json>]',
  ].join('\n');
}

export async function runCli(argv: string[]): Promise<CliResult> {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const log = (line: string) => {
    stdout.push(line);
    process.stdout.write(`${line}\n`);
  };
  const errLog = (line: string) => {
    stderr.push(line);
    process.stderr.write(`${line}\n`);
  };

  const cmd = argv[0];
  const rest = argv.slice(1);

  if (!cmd || cmd === '--help' || cmd === '-h') {
    log(usage());
    return { exitCode: cmd ? 0 : 1, stdout, stderr };
  }

  try {
    if (cmd === 'run') {
      const specPath = getFlag(rest, '--spec');
      const targetUrl = getFlag(rest, '--target');
      if (!specPath || !targetUrl) {
        errLog('Missing required flags: --spec <path> --target <url>');
        return { exitCode: 1, stdout, stderr };
      }

      assertLocalhostUrl(targetUrl);
      const seed = getFlag(rest, '--seed') ?? '42';
      const maxSteps = parsePositiveInt(getFlag(rest, '--steps'), 200, '--steps');
      const timeoutMs = parsePositiveInt(getFlag(rest, '--timeout'), 5000, '--timeout');
      const outDir = path.resolve(getFlag(rest, '--out') ?? '.faultline-out');
      const noMinimize = hasFlag(rest, '--no-minimize');
      const enableUi = hasFlag(rest, '--ui');
      const uiPort = parsePort(getFlag(rest, '--ui-port'), 4177, '--ui-port');

      const principalARaw = getFlag(rest, '--principal-a');
      const principalBRaw = getFlag(rest, '--principal-b');
      const publicPathsRaw = getFlag(rest, '--public-paths');
      const publicPaths = publicPathsRaw
        ? publicPathsRaw.split(',').map((s) => s.trim()).filter((s) => s.length > 0)
        : undefined;
      if ((principalARaw && !principalBRaw) || (!principalARaw && principalBRaw)) {
        throw new Error('Both --principal-a and --principal-b must be provided together');
      }
      const authPrincipals: AuthPrincipalConfig | undefined =
        principalARaw && principalBRaw
          ? {
              principalA: parseHeaderFlag(principalARaw, '--principal-a'),
              principalB: parseHeaderFlag(principalBRaw, '--principal-b'),
              publicPaths,
            }
          : undefined;

      let telemetry: TelemetryServerHandle | undefined;
      if (enableUi) {
        telemetry = await startTelemetryServer({ port: uiPort });
        log(`[ui] listening at ${telemetry.url}`);
      }

      try {
        const spec = await parseOpenApiFile(path.resolve(specPath));
        const graph = buildDependencyGraph(spec);
        log(
          `[graph] ${spec.title}: ${graph.nodes.length} endpoints, ${graph.edges.length} edges, ${graph.brokenCycles.length} broken cycles`,
        );

        const result = await runStatefulSession(graph, {
          seed,
          targetUrl,
          specPath: path.resolve(specPath),
          maxSteps,
          timeoutMs,
          stopOnFirstFailure: true,
          authPrincipals,
          onTelemetry: (ev) => telemetry?.pushEvent(ev),
        });

        log(
          `[run] seed=${result.stats.seed} steps=${result.stats.totalSteps} reqs=${result.stats.totalRequests} sigs=${result.stats.uniqueSignatures} rps=${result.stats.requestsPerSec} p50=${result.stats.latencyMs.p50}ms p95=${result.stats.latencyMs.p95}ms p99=${result.stats.latencyMs.p99}ms`,
        );

        if (!result.trace) {
          log('[ok] no failures discovered');
          return { exitCode: 0, stdout, stderr };
        }

        log(
          `[fault] ${result.trace.failure.kind} on ${result.trace.failure.endpointKey}: ${result.trace.failure.message}`,
        );

        if (!noMinimize) {
          const artifact = await minimizeTrace(result.trace, graph, {
            timeoutMs,
            onTelemetry: (ev) => telemetry?.pushEvent(ev),
          });
          const slug = `${path.basename(specPath, path.extname(specPath))}-seed-${artifact.seed}`;
          const artifactPath = path.join(outDir, `${slug}.faultline.json`);
          const reproPath = path.join(outDir, `${slug}.repro.test.ts`);
          await writeArtifact(artifactPath, artifact);
          await writeVitestRepro(reproPath, artifact);

          log(
            `[ddmin] reduced ${artifact.originalStepCount} -> ${artifact.minimizedStepCount} steps in ${artifact.minimizationMs}ms (${artifact.probesExecuted} probes)`,
          );
          log(`[export] ${artifactPath}`);
          log(`[export] ${reproPath}`);
        }

        return { exitCode: 1, stdout, stderr };
      } finally {
        if (telemetry) {
          await telemetry.close();
        }
      }
    }

    if (cmd === 'import-har') {
      const harPath = rest[0];
      if (!harPath) {
        errLog('Missing HAR file path: faultline import-har <traffic.har> [--out <spec.yaml>]');
        return { exitCode: 1, stdout, stderr };
      }
      const outPath = path.resolve(
        getFlag(rest, '--out') ??
          `${path.basename(harPath, path.extname(harPath))}.openapi.yaml`,
      );
      const title = getFlag(rest, '--title');
      const serverUrl = getFlag(rest, '--server');
      const { yaml, summary } = await importHarFileToOpenApi(path.resolve(harPath), {
        title,
        serverUrl,
      });
      await mkdir(path.dirname(outPath), { recursive: true });
      await writeFile(outPath, yaml, 'utf8');
      log(`[import-har] ${summary.endpoints.length} endpoints inferred from ${harPath}`);
      log(`[export] ${outPath}`);
      return { exitCode: 0, stdout, stderr };
    }

    if (cmd === 'replay') {
      const artifactFile = rest[0];
      if (!artifactFile) {
        errLog('Missing artifact path: faultline replay <file.faultline.json>');
        return { exitCode: 1, stdout, stderr };
      }
      const artifact = await loadArtifact(path.resolve(artifactFile));
      const targetUrl = getFlag(rest, '--target') ?? artifact.targetUrl;
      assertLocalhostUrl(targetUrl);

      const spec = await parseOpenApiFile(artifact.specPath);
      const graph = buildDependencyGraph(spec);
      const res = await executeSequence(artifact.steps, graph, targetUrl);
      log(
        `[replay] ${artifactFile} -> ${res.exchanges.length} requests against ${targetUrl}`,
      );
      if (res.failure) {
        log(`[reproduced] ${res.failure.kind} on ${res.failure.endpointKey}: ${res.failure.message}`);
        return { exitCode: 1, stdout, stderr };
      }
      log('[clean] failure did not reproduce');
      return { exitCode: 0, stdout, stderr };
    }

    if (cmd === 'ui') {
      const port = parsePort(getFlag(rest, '--port'), 4177, '--port');
      const artifactPath = getFlag(rest, '--artifact');
      const telemetry = await startTelemetryServer({ port });
      if (artifactPath) {
        const artifact = await loadArtifact(path.resolve(artifactPath));
        telemetry.loadArtifact(artifact);
      }
      log(`[ui] Faultline console serving at ${telemetry.url} (Ctrl+C to stop)`);
      await new Promise<void>((resolve) => {
        const shutdown = () => {
          void telemetry.close().then(() => resolve());
        };
        process.once('SIGINT', shutdown);
        process.once('SIGTERM', shutdown);
      });
      return { exitCode: 0, stdout, stderr };
    }

    errLog(`Unknown command "${cmd}"\n\n${usage()}`);
    return { exitCode: 1, stdout, stderr };
  } catch (err) {
    errLog(err instanceof Error ? err.message : String(err));
    return { exitCode: 1, stdout, stderr };
  }
}
