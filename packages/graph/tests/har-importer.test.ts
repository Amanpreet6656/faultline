import { describe, expect, it } from 'vitest';
import {
  buildDependencyGraph,
  importHarToOpenApi,
  importHarToOpenApiYaml,
  parseOpenApiString,
} from '../src/index.js';

const SAMPLE_HAR = {
  log: {
    version: '1.2',
    entries: [
      {
        request: {
          method: 'GET',
          url: 'http://127.0.0.1:4000/static/app.js',
          headers: [],
        },
        response: { status: 200, content: { mimeType: 'application/javascript', text: 'console.log(1)' } },
      },
      {
        request: {
          method: 'POST',
          url: 'http://127.0.0.1:4000/orders',
          headers: [{ name: 'Authorization', value: 'Bearer super-secret-token' }],
          postData: {
            mimeType: 'application/json',
            text: JSON.stringify({ customerId: 'cust_1', amountCents: 1500, note: 'urgent' }),
          },
        },
        response: {
          status: 201,
          content: {
            mimeType: 'application/json',
            text: JSON.stringify({ id: 'ord_1', status: 'created', amountCents: 1500 }),
          },
        },
      },
      {
        request: {
          method: 'POST',
          url: 'http://127.0.0.1:4000/orders',
          headers: [{ name: 'Cookie', value: 'session=abc123' }],
          postData: {
            mimeType: 'application/json',
            text: JSON.stringify({ customerId: 'cust_2', amountCents: 99.5 }),
          },
        },
        response: {
          status: 201,
          content: {
            mimeType: 'application/json',
            text: JSON.stringify({ id: 'ord_2', status: 'created', amountCents: 99.5 }),
          },
        },
      },
      {
        request: {
          method: 'GET',
          url: 'http://127.0.0.1:4000/orders/ord_1?includeItems=true',
          queryString: [{ name: 'includeItems', value: 'true' }],
          headers: [{ name: 'Authorization', value: 'Bearer super-secret-token' }],
        },
        response: {
          status: 200,
          content: {
            mimeType: 'application/json',
            text: JSON.stringify({ id: 'ord_1', status: 'created' }),
          },
        },
      },
      {
        request: {
          method: 'GET',
          url: 'http://127.0.0.1:4000/orgs/12/projects/99',
        },
        response: {
          status: 200,
          content: {
            mimeType: 'application/json',
            text: JSON.stringify({ id: '99', name: 'core' }),
          },
        },
      },
    ],
  },
};

describe('HAR-to-OpenAPI 3.1 importer', () => {
  it('templatizes IDs, filters static assets, merges schemas, and strips auth secrets', () => {
    const yaml = importHarToOpenApiYaml(SAMPLE_HAR, { title: 'Captured Orders' });
    expect(yaml).not.toContain('super-secret-token');
    expect(yaml).not.toContain('session=abc123');
    expect(yaml).not.toContain('/static/app.js');

    const summary = parseOpenApiString(yaml);
    expect(summary.title).toBe('Captured Orders');
    expect(summary.endpoints.map((e) => e.key).sort()).toEqual([
      'GET /orders/{id}',
      'GET /orgs/{orgId}/projects/{projectId}',
      'POST /orders',
    ]);

    const createOp = summary.endpoints.find((e) => e.key === 'POST /orders');
    // `note` was only present in the first request, so it must not be marked required.
    expect(createOp?.requestBodySchema?.required).toEqual(['amountCents', 'customerId']);
    // integer + float widens cleanly to number.
    expect(createOp?.requestBodySchema?.properties?.amountCents?.type).toBe('number');

    const graph = buildDependencyGraph(summary);
    const binding = graph.bindings.find((b) => b.consumerId === 'get:/orders/{id}');
    expect(binding?.producerId).toBe('post:/orders');
    expect(binding?.producerField).toBe('id');
  });

  it('rejects malformed HAR objects missing log.entries', () => {
    expect(() => importHarToOpenApi({ notHar: true })).toThrow(/log\.entries/);
  });
});
