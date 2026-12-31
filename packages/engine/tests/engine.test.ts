import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, expect, it } from 'vitest';
import { Xoshiro256StarStar, type EndpointSpec } from '@faultline/core';
import { buildDependencyGraph, parseOpenApiString } from '@faultline/graph';
import {
  LocalhostGuardError,
  assertLocalhostUrl,
  CorpusScheduler,
  mutateRequestBody,
  validateSchema,
  executeStep,
  evaluateExchanges,
  buildResolvedUrl,
  isPublicPath,
  runStatefulSession,
} from '../src/index.js';

describe('localhost guard', () => {
  it('permits localhost, 127.0.0.1, and ::1 loopback URLs', () => {
    expect(assertLocalhostUrl('http://localhost:3000/orders').hostname).toBe('localhost');
    expect(assertLocalhostUrl('http://127.0.0.1:4123/wallets').hostname).toBe('127.0.0.1');
    expect(assertLocalhostUrl('https://[::1]:8443/docs').hostname).toBe('[::1]');
  });

  it('blocks external domains, non-loopback IPs, alternate IP encodings, credentials, and bad schemes', () => {
    const blocked = [
      'https://example.com/api',
      'http://localhost.evil.com:3000/api',
      'http://127.0.0.2:3000/api',
      'http://0.0.0.0:3000/api',
      'http://192.168.1.10/api',
      'http://0x7f000001:3000/api',
      'http://2130706433:3000/api',
      'http://user:pass@localhost:3000/api',
      'file:///etc/passwd',
      'ftp://127.0.0.1:21/file',
    ];
    for (const url of blocked) {
      expect(() => assertLocalhostUrl(url)).toThrow(LocalhostGuardError);
    }
  });

  it('rejects non-loopback URLs inside executeStep without sending network traffic', async () => {
    await expect(
      executeStep(
        {
          id: 1,
          endpointId: 'get:/items',
          endpointKey: 'GET /items',
          method: 'GET',
          pathTemplate: '/items',
          pathParams: {},
          query: {},
          headers: {},
          expectedStatuses: [200],
          concurrency: 1,
          mutationTags: ['happy'],
        },
        0,
        [],
        { baseUrl: 'https://example.com' },
      ),
    ).rejects.toThrow(LocalhostGuardError);
  });
});

describe('schema validator and coverage-guided mutator', () => {
  it('detects negative balance contract violation and missing required keys', () => {
    const walletSchema = {
      type: 'object',
      required: ['id', 'balance'],
      properties: {
        id: { type: 'string' },
        balance: { type: 'integer', minimum: 0 },
      },
    };
    expect(validateSchema({ id: 'w1', balance: 10 }, walletSchema).valid).toBe(true);
    const neg = validateSchema({ id: 'w1', balance: -20 }, walletSchema);
    expect(neg.valid).toBe(false);
    expect(neg.errors[0]).toMatch(/minimum 0/);

    const missing = validateSchema({ id: 'w1' }, walletSchema);
    expect(missing.valid).toBe(false);
    expect(missing.errors[0]).toMatch(/required property "balance"/);
  });

  it('evolves corpus priority weight deterministically when new response shapes appear', () => {
    const endpoints: EndpointSpec[] = [
      {
        id: 'get:/a',
        key: 'GET /a',
        method: 'GET',
        path: '/a',
        tags: [],
        parameters: [],
        requestBodyRequired: false,
        responses: {},
      },
      {
        id: 'get:/b',
        key: 'GET /b',
        method: 'GET',
        path: '/b',
        tags: [],
        parameters: [],
        requestBodyRequired: false,
        responses: {},
      },
    ];
    const scheduler = new CorpusScheduler(endpoints);
    const initialA = scheduler.getWeight('get:/a');
    expect(scheduler.recordOutcome('get:/a', 'GET /a|200|aaa', 200)).toBe(true);
    expect(scheduler.getWeight('get:/a')).toBeGreaterThan(initialA);
    expect(scheduler.recordOutcome('get:/a', 'GET /a|200|aaa', 200)).toBe(false);
    expect(scheduler.uniqueSignatureCount).toBe(1);
    expect(scheduler.recordOutcome('get:/a', 'GET /a|500|bbb', 500)).toBe(true);
    expect(scheduler.uniqueSignatureCount).toBe(2);
  });

  it('mutates payloads deterministically for identical seeds', () => {
    const schema = {
      type: 'object',
      required: ['title'],
      properties: {
        title: { type: 'string' },
        score: { type: 'integer', minimum: -10, maximum: 10 },
        metadata: { type: 'object', additionalProperties: true },
      },
    };
    const r1 = new Xoshiro256StarStar(12345n);
    const r2 = new Xoshiro256StarStar(12345n);
    const seq1 = Array.from({ length: 20 }, () => mutateRequestBody(schema, r1));
    const seq2 = Array.from({ length: 20 }, () => mutateRequestBody(schema, r2));
    expect(seq1).toEqual(seq2);
  });
});

describe('engine edge-case regressions', () => {
  it('flags malformed JSON responses as schema_violation even without response schema', () => {
    const ep: EndpointSpec = {
      id: 'get:/broken',
      key: 'GET /broken',
      method: 'GET',
      path: '/broken',
      tags: [],
      parameters: [],
      requestBodyRequired: false,
      responses: { '200': { statusCode: '200' } },
    };
    const finding = evaluateExchanges(
      [
        {
          stepId: 1,
          stepIndex: 0,
          method: 'GET',
          pathTemplate: '/broken',
          url: 'http://127.0.0.1:1/broken',
          requestHeaders: {},
          status: 200,
          responseHeaders: { 'content-type': 'application/json' },
          responseBody: { __invalidJson: true, raw: '{broken' },
          rawBody: '{broken',
          durationMs: 1,
          timestampMs: Date.now(),
        },
      ],
      [],
      ep,
      0,
      0,
    );
    expect(finding?.kind).toBe('schema_violation');
    expect(finding?.message).toMatch(/Malformed JSON/);
  });

  it('handles server timeouts cleanly and does not double-count errorCount', async () => {
    const server = http.createServer((req, res) => {
      if (req.url === '/slow') {
        setTimeout(() => {
          if (!res.writableEnded) {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end('{"ok":true}');
          }
        }, 250);
        return;
      }
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end('{"error":"boom"}');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const { port } = server.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${port}`;
    try {
      const timeoutEx = await executeStep(
        {
          id: 1,
          endpointId: 'get:/slow',
          endpointKey: 'GET /slow',
          method: 'GET',
          pathTemplate: '/slow',
          pathParams: {},
          query: {},
          headers: {},
          expectedStatuses: [200],
          concurrency: 1,
          mutationTags: ['happy'],
        },
        0,
        [],
        { baseUrl, timeoutMs: 40 },
      );
      expect(timeoutEx[0]?.status).toBe(0);
      expect(timeoutEx[0]?.error).toBeTruthy();

      const graph = buildDependencyGraph(
        parseOpenApiString(`
openapi: 3.1.0
info: { title: ErrTest, version: 1.0.0 }
paths:
  /boom:
    get:
      responses:
        '200': { description: ok }
`),
      );
      const res = await runStatefulSession(graph, {
        seed: 1n,
        targetUrl: baseUrl,
        specPath: 'inline.yaml',
        maxSteps: 3,
        stopOnFirstFailure: true,
      });
      expect(res.failure?.kind).toBe('http_5xx');
      expect(res.stats.errorCount).toBe(1);
    } finally {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('handles unresolvable binding refs with fallback and empty OpenAPI specs gracefully', async () => {
    const url = buildResolvedUrl(
      'http://127.0.0.1:4000',
      {
        id: 1,
        endpointId: 'get:/orders/{id}',
        endpointKey: 'GET /orders/{id}',
        method: 'GET',
        pathTemplate: '/orders/{id}',
        pathParams: {
          id: { kind: 'binding', stepIndex: 99, source: 'body', path: 'id', fallback: 'fb_1' },
        },
        query: {},
        headers: {},
        expectedStatuses: [200],
        concurrency: 1,
        mutationTags: ['happy'],
      },
      new Map(),
    );
    expect(url).toBe('http://127.0.0.1:4000/orders/fb_1');

    const emptyGraph = buildDependencyGraph(
      parseOpenApiString('openapi: 3.1.0\ninfo:\n  title: Empty\n  version: 1.0.0\npaths: {}'),
    );
    const res = await runStatefulSession(emptyGraph, {
      seed: 1n,
      targetUrl: 'http://127.0.0.1:4000',
      specPath: 'empty.yaml',
      maxSteps: 10,
    });
    expect(res.stats.totalSteps).toBe(0);
    expect(res.stats.errorCount).toBe(0);
    expect(res.failure).toBeUndefined();
  });

  it('flags cross-principal 2xx responses as authz_violation and ignores 403 responses', () => {
    const ep: EndpointSpec = {
      id: 'get:/notes/{id}',
      key: 'GET /notes/{id}',
      method: 'GET',
      path: '/notes/{id}',
      tags: [],
      parameters: [],
      requestBodyRequired: false,
      responses: { '200': { statusCode: '200' }, '403': { statusCode: '403' } },
    };

    const allowed = evaluateExchanges(
      [
        {
          stepId: 2,
          stepIndex: 1,
          method: 'GET',
          pathTemplate: '/notes/{id}',
          url: 'http://127.0.0.1:4000/notes/note_1',
          requestHeaders: { authorization: 'Bearer token-bob' },
          status: 200,
          responseHeaders: { 'content-type': 'application/json' },
          responseBody: { id: 'note_1', ownerId: 'alice' },
          rawBody: '{"id":"note_1","ownerId":"alice"}',
          durationMs: 1,
          timestampMs: Date.now(),
          principal: 'B',
        },
      ],
      [],
      ep,
      1,
      1,
    );
    expect(allowed?.kind).toBe('authz_violation');
    expect(allowed?.message).toMatch(/Principal B/);

    const denied = evaluateExchanges(
      [
        {
          stepId: 2,
          stepIndex: 1,
          method: 'GET',
          pathTemplate: '/notes/{id}',
          url: 'http://127.0.0.1:4000/notes/note_1',
          requestHeaders: { authorization: 'Bearer token-bob' },
          status: 403,
          responseHeaders: { 'content-type': 'application/json' },
          responseBody: { error: 'Forbidden' },
          rawBody: '{"error":"Forbidden"}',
          durationMs: 1,
          timestampMs: Date.now(),
          principal: 'B',
        },
      ],
      [],
      ep,
      1,
      1,
    );
    expect(denied).toBeUndefined();
  });

  it('excludes configured publicPaths from authz_violation checks and evicts deleted resources from pool', async () => {
    expect(isPublicPath('/posts/{id}', ['/posts/{id}'])).toBe(true);
    expect(isPublicPath('/public/profiles/{id}', ['/public/*'])).toBe(true);
    expect(isPublicPath('/notes/{id}', ['/posts/{id}', '/public/*'])).toBe(false);

    const publicEp: EndpointSpec = {
      id: 'get:/posts/{id}',
      key: 'GET /posts/{id}',
      method: 'GET',
      path: '/posts/{id}',
      tags: [],
      parameters: [],
      requestBodyRequired: false,
      responses: { '200': { statusCode: '200' } },
    };
    const publicRead = evaluateExchanges(
      [
        {
          stepId: 2,
          stepIndex: 1,
          method: 'GET',
          pathTemplate: '/posts/{id}',
          url: 'http://127.0.0.1:4000/posts/p1',
          requestHeaders: {},
          status: 200,
          responseHeaders: { 'content-type': 'application/json' },
          responseBody: { id: 'p1' },
          rawBody: '{"id":"p1"}',
          durationMs: 1,
          timestampMs: Date.now(),
          principal: 'B',
        },
      ],
      [],
      publicEp,
      1,
      1,
      [],
      ['/posts/{id}'],
    );
    expect(publicRead).toBeUndefined();

    // Verify DELETE evicts created IDs from producerPool so later steps do not cascade 404s.
    const items = new Map<string, { id: string }>();
    let seq = 1;
    let deletedHit404 = 0;
    const server = http.createServer((req, res) => {
      res.setHeader('content-type', 'application/json');
      if (req.method === 'POST' && req.url === '/items') {
        const id = `itm_${seq++}`;
        items.set(id, { id });
        res.writeHead(201);
        res.end(JSON.stringify({ id }));
        return;
      }
      const match = req.url?.match(/^\/items\/([^/]+)$/);
      if (match) {
        const id = match[1]!;
        if (req.method === 'DELETE') {
          if (items.delete(id)) {
            res.writeHead(204);
            res.end();
          } else {
            deletedHit404++;
            res.writeHead(404);
            res.end('{"error":"not_found"}');
          }
          return;
        }
        if (req.method === 'GET') {
          if (items.has(id)) {
            res.writeHead(200);
            res.end(JSON.stringify({ id }));
          } else {
            deletedHit404++;
            res.writeHead(404);
            res.end('{"error":"not_found"}');
          }
          return;
        }
      }
      res.writeHead(404);
      res.end('{}');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const { port } = server.address() as AddressInfo;
    try {
      const graph = buildDependencyGraph(
        parseOpenApiString(`
openapi: 3.1.0
info: { title: PoolEvict, version: 1.0.0 }
paths:
  /items:
    post:
      responses:
        '201':
          content:
            application/json:
              schema:
                type: object
                properties: { id: { type: string } }
  /items/{id}:
    parameters:
      - { name: id, in: path, required: true, schema: { type: string } }
    get:
      responses:
        '200': { description: ok }
    delete:
      responses:
        '204': { description: deleted }
`),
      );
      await runStatefulSession(graph, {
        seed: 42n,
        targetUrl: `http://127.0.0.1:${port}`,
        specPath: 'inline.yaml',
        maxSteps: 40,
        stopOnFirstFailure: false,
      });
      expect(deletedHit404).toBe(0);
    } finally {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
