import { describe, expect, it } from 'vitest';
import { buildDependencyGraph, parseOpenApiString } from '../src/index.js';

const CRUD_YAML = `
openapi: 3.1.0
info:
  title: Orders API
  version: 1.0.0
servers:
  - url: http://127.0.0.1:4000
paths:
  /orders:
    post:
      summary: Create order
      requestBody:
        required: true
        content:
          application/json:
            schema:
              type: object
              required: [customerId, amountCents]
              properties:
                customerId: { type: string }
                amountCents: { type: integer, minimum: 1 }
      responses:
        '201':
          description: Created
          content:
            application/json:
              schema:
                $ref: '#/components/schemas/Order'
  /orders/{id}:
    parameters:
      - name: id
        in: path
        required: true
        schema: { type: string }
    get:
      responses:
        '200':
          content:
            application/json:
              schema:
                $ref: '#/components/schemas/Order'
    patch:
      requestBody:
        content:
          application/json:
            schema:
              type: object
              properties:
                status: { type: string }
      responses:
        '200':
          content:
            application/json:
              schema:
                $ref: '#/components/schemas/Order'
    delete:
      responses:
        '204':
          description: Deleted
  /orders/{id}/refund:
    post:
      parameters:
        - name: id
          in: path
          required: true
          schema: { type: string }
      responses:
        '200':
          content:
            application/json:
              schema:
                $ref: '#/components/schemas/Order'
components:
  schemas:
    Order:
      type: object
      required: [id, status]
      properties:
        id: { type: string }
        status: { type: string }
        next:
          $ref: '#/components/schemas/Order'
`;

describe('OpenAPI parser and dependency graph builder', () => {
  it('infers CRUD producer-consumer bindings from YAML OpenAPI 3.1 spec', () => {
    const spec = parseOpenApiString(CRUD_YAML);
    expect(spec.title).toBe('Orders API');
    expect(spec.endpoints).toHaveLength(5);

    const graph = buildDependencyGraph(spec);
    const getOrderBinding = graph.bindings.find(
      (b) => b.consumerId === 'get:/orders/{id}' && b.consumerParam === 'id',
    );
    expect(getOrderBinding).toBeDefined();
    expect(getOrderBinding?.producerId).toBe('post:/orders');
    expect(getOrderBinding?.producerField).toBe('id');

    const refundBinding = graph.bindings.find(
      (b) => b.consumerId === 'post:/orders/{id}/refund' && b.consumerParam === 'id',
    );
    expect(refundBinding?.producerId).toBe('post:/orders');

    const postIdx = graph.topologicalOrder.indexOf('post:/orders');
    const getIdx = graph.topologicalOrder.indexOf('get:/orders/{id}');
    const delIdx = graph.topologicalOrder.indexOf('delete:/orders/{id}');
    expect(postIdx).toBeGreaterThanOrEqual(0);
    expect(postIdx).toBeLessThan(getIdx);
    expect(postIdx).toBeLessThan(delIdx);
  });

  it('infers nested resource dependency chains', () => {
    const nested = JSON.stringify({
      openapi: '3.0.3',
      info: { title: 'Nested', version: '1.0.0' },
      paths: {
        '/orgs': {
          post: {
            responses: {
              '201': {
                content: {
                  'application/json': {
                    schema: { type: 'object', properties: { id: { type: 'string' } } },
                  },
                },
              },
            },
          },
        },
        '/orgs/{orgId}/projects': {
          post: {
            parameters: [{ name: 'orgId', in: 'path', required: true, schema: { type: 'string' } }],
            responses: {
              '201': {
                content: {
                  'application/json': {
                    schema: { type: 'object', properties: { id: { type: 'string' } } },
                  },
                },
              },
            },
          },
        },
        '/orgs/{orgId}/projects/{projectId}/tasks': {
          post: {
            parameters: [
              { name: 'orgId', in: 'path', required: true, schema: { type: 'string' } },
              { name: 'projectId', in: 'path', required: true, schema: { type: 'string' } },
            ],
            responses: { '201': { description: 'ok' } },
          },
        },
      },
    });

    const graph = buildDependencyGraph(parseOpenApiString(nested));
    const projBinding = graph.bindings.find(
      (b) => b.consumerId === 'post:/orgs/{orgId}/projects' && b.consumerParam === 'orgId',
    );
    const taskProjBinding = graph.bindings.find(
      (b) =>
        b.consumerId === 'post:/orgs/{orgId}/projects/{projectId}/tasks' &&
        b.consumerParam === 'projectId',
    );

    expect(projBinding?.producerId).toBe('post:/orgs');
    expect(taskProjBinding?.producerId).toBe('post:/orgs/{orgId}/projects');
    expect(graph.topologicalOrder.indexOf('post:/orgs')).toBeLessThan(
      graph.topologicalOrder.indexOf('post:/orgs/{orgId}/projects'),
    );
    expect(graph.topologicalOrder.indexOf('post:/orgs/{orgId}/projects')).toBeLessThan(
      graph.topologicalOrder.indexOf('post:/orgs/{orgId}/projects/{projectId}/tasks'),
    );
  });

  it('breaks circular endpoint dependencies deterministically', () => {
    const cyclic = JSON.stringify({
      openapi: '3.0.3',
      info: { title: 'Cyclic', version: '1.0.0' },
      paths: {
        '/users': {
          post: {
            requestBody: {
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    properties: { teamId: { type: 'string' } },
                  },
                },
              },
            },
            responses: {
              '201': {
                content: {
                  'application/json': {
                    schema: { type: 'object', properties: { id: { type: 'string' } } },
                  },
                },
              },
            },
          },
        },
        '/teams': {
          post: {
            requestBody: {
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    properties: { userId: { type: 'string' } },
                  },
                },
              },
            },
            responses: {
              '201': {
                content: {
                  'application/json': {
                    schema: { type: 'object', properties: { id: { type: 'string' } } },
                  },
                },
              },
            },
          },
        },
        '/nodes': {
          post: {
            requestBody: {
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    properties: { parentId: { type: 'string' } },
                  },
                },
              },
            },
            responses: {
              '201': {
                content: {
                  'application/json': {
                    schema: { type: 'object', properties: { id: { type: 'string' } } },
                  },
                },
              },
            },
          },
        },
      },
    });

    const g1 = buildDependencyGraph(parseOpenApiString(cyclic));
    const g2 = buildDependencyGraph(parseOpenApiString(cyclic));

    expect(g1.topologicalOrder).toEqual(g2.topologicalOrder);
    expect(g1.topologicalOrder).toHaveLength(3);
    expect(g1.brokenCycles.length).toBeGreaterThanOrEqual(1);
  });

  it('handles empty paths and rejects non-OpenAPI 3.x specs', () => {
    const empty = parseOpenApiString('openapi: 3.0.3\ninfo:\n  title: Empty\n  version: 0.1.0\npaths: {}');
    const graph = buildDependencyGraph(empty);
    expect(graph.nodes).toEqual([]);
    expect(graph.topologicalOrder).toEqual([]);

    expect(() => parseOpenApiString('swagger: "2.0"\ninfo:\n  title: Old\n  version: 1.0')).toThrow(
      /OpenAPI 3\.x/,
    );
    expect(() => parseOpenApiString('   ')).toThrow(/empty/);
  });
});
