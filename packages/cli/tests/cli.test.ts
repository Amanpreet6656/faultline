import http from 'node:http';
import { mkdtemp, rm, readdir, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { startBoundaryParserApi } from '@faultline/arena';
import { runCli, startTelemetryServer } from '../src/index.js';

describe('CLI and telemetry server', () => {
  it('runs end-to-end against boundary-parser-api, exports artifacts, and replays failure', async () => {
    const server = await startBoundaryParserApi();
    const outDir = await mkdtemp(path.join(os.tmpdir(), 'faultline-cli-'));
    try {
      const runRes = await runCli([
        'run',
        '--spec',
        server.specPath,
        '--target',
        server.url,
        '--seed',
        '42',
        '--steps',
        '150',
        '--out',
        outDir,
      ]);

      expect(runRes.exitCode).toBe(1);
      expect(runRes.stdout.join('\n')).toContain('[fault]');
      expect(runRes.stdout.join('\n')).toContain('[ddmin]');

      const files = await readdir(outDir);
      const artifactName = files.find((f) => f.endsWith('.faultline.json'));
      const reproName = files.find((f) => f.endsWith('.repro.test.ts'));
      expect(artifactName).toBeDefined();
      expect(reproName).toBeDefined();

      server.reset();
      const replayRes = await runCli([
        'replay',
        path.join(outDir, artifactName!),
        '--target',
        server.url,
      ]);
      expect(replayRes.exitCode).toBe(1);
      expect(replayRes.stdout.join('\n')).toContain('[reproduced]');
    } finally {
      await server.close();
      await rm(outDir, { recursive: true, force: true });
    }
  });

  it('rejects non-localhost targets via CLI immediately', async () => {
    const res = await runCli([
      'run',
      '--spec',
      'does-not-matter.yaml',
      '--target',
      'https://example.com',
    ]);
    expect(res.exitCode).toBe(1);
    expect(res.stderr.join('\n')).toContain('Localhost sandbox blocked');
  });

  it('serves built console UI and telemetry API on loopback', async () => {
    const ui = await startTelemetryServer({ port: 0 });
    try {
      const health = await fetch(`${ui.url}/api/health`);
      expect(health.status).toBe(200);
      expect(((await health.json()) as { ok: boolean }).ok).toBe(true);

      const state = await fetch(`${ui.url}/api/state`);
      expect(state.status).toBe(200);
      const json = (await state.json()) as { status: string };
      expect(json.status).toBe('idle');

      const indexRes = await fetch(`${ui.url}/`);
      expect(indexRes.status).toBe(200);
      const html = await indexRes.text();
      expect(html).toContain('Faultline Telemetry Console');

      const traversalStatus = await new Promise<number>((resolve, reject) => {
        const req = http.get(
          { hostname: '127.0.0.1', port: ui.port, path: '/%2e%2e/package.json' },
          (res) => {
            res.resume();
            resolve(res.statusCode ?? 0);
          },
        );
        req.on('error', reject);
      });
      expect(traversalStatus).toBe(403);

      const malformedStatus = await new Promise<number>((resolve, reject) => {
        const req = http.get(
          { hostname: '127.0.0.1', port: ui.port, path: '/%E0%A4%A' },
          (res) => {
            res.resume();
            resolve(res.statusCode ?? 0);
          },
        );
        req.on('error', reject);
      });
      expect(malformedStatus).toBe(400);
    } finally {
      await ui.close();
    }
  });

  it('rejects invalid numeric CLI flags instead of silently running 0 steps', async () => {
    const badSteps = await runCli([
      'run',
      '--spec',
      'spec.yaml',
      '--target',
      'http://127.0.0.1:4000',
      '--steps',
      'abc',
    ]);
    expect(badSteps.exitCode).toBe(1);
    expect(badSteps.stderr.join('\n')).toContain('Invalid --steps');

    const badTimeout = await runCli([
      'run',
      '--spec',
      'spec.yaml',
      '--target',
      'http://127.0.0.1:4000',
      '--timeout',
      '-5',
    ]);
    expect(badTimeout.exitCode).toBe(1);
    expect(badTimeout.stderr.join('\n')).toContain('Invalid --timeout');
  });

  it('imports a HAR capture into an OpenAPI YAML spec and validates paired principal flags', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'faultline-har-'));
    try {
      const harPath = path.join(tmpDir, 'traffic.har');
      const specPath = path.join(tmpDir, 'inferred.yaml');
      await writeFile(
        harPath,
        JSON.stringify({
          log: {
            version: '1.2',
            entries: [
              {
                request: {
                  method: 'POST',
                  url: 'http://127.0.0.1:4000/items',
                  headers: [{ name: 'Authorization', value: 'Bearer do-not-leak' }],
                  postData: {
                    mimeType: 'application/json',
                    text: JSON.stringify({ name: 'widget' }),
                  },
                },
                response: {
                  status: 201,
                  content: {
                    mimeType: 'application/json',
                    text: JSON.stringify({ id: 'itm_1', name: 'widget' }),
                  },
                },
              },
              {
                request: {
                  method: 'GET',
                  url: 'http://127.0.0.1:4000/items/itm_1',
                },
                response: {
                  status: 200,
                  content: {
                    mimeType: 'application/json',
                    text: JSON.stringify({ id: 'itm_1', name: 'widget' }),
                  },
                },
              },
            ],
          },
        }),
        'utf8',
      );

      const res = await runCli(['import-har', harPath, '--out', specPath, '--title', 'Items']);
      expect(res.exitCode).toBe(0);
      const yaml = await readFile(specPath, 'utf8');
      expect(yaml).toContain('/items/{id}');
      expect(yaml).not.toContain('do-not-leak');

      const missingPair = await runCli([
        'run',
        '--spec',
        specPath,
        '--target',
        'http://127.0.0.1:4000',
        '--principal-a',
        'Authorization: Bearer a',
      ]);
      expect(missingPair.exitCode).toBe(1);
      expect(missingPair.stderr.join('\n')).toContain('--principal-b');
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});
