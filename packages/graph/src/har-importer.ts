import { readFile } from 'node:fs/promises';
import { stringify as stringifyYaml } from 'yaml';
import type { OpenApiSpecSummary, SchemaObject } from '@faultline/core';
import { parseOpenApiObject } from './parser.js';

export interface HarImportOptions {
  title?: string;
  version?: string;
  /** Optional base URL to record in `servers` (defaults to origin of first entry). */
  serverUrl?: string;
  /** Include static asset extensions like .js, .css, .png (default: false). */
  includeStatic?: boolean;
}

interface HarNameValue {
  name?: string;
  value?: string;
}

interface HarEntry {
  request?: {
    method?: string;
    url?: string;
    queryString?: HarNameValue[];
    postData?: {
      mimeType?: string;
      text?: string;
    };
  };
  response?: {
    status?: number;
    statusText?: string;
    content?: {
      mimeType?: string;
      text?: string;
    };
  };
}

const STATIC_EXT_RE = /\.(?:js|mjs|cjs|css|png|jpe?g|gif|webp|svg|ico|woff2?|ttf|map)$/i;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const INT_RE = /^\d+$/;
const PREFIXED_ID_RE = /^[a-z]{2,10}[_-][a-z0-9]{1,32}$/i;
const OPAQUE_TOKEN_RE = /^(?=.*\d)(?=.*[a-zA-Z])[a-zA-Z0-9_-]{10,}$|^[0-9a-f]{12,}$/i;

const SENSITIVE_PARAM_KEYS = new Set([
  'token',
  'access_token',
  'accesstoken',
  'refresh_token',
  'refreshtoken',
  'id_token',
  'idtoken',
  'api_key',
  'apikey',
  'secret',
  'client_secret',
  'clientsecret',
  'password',
  'passwd',
  'session',
  'session_id',
  'sessionid',
  'auth',
  'authorization',
  'signature',
  'sig',
  'jwt',
  'bearer',
  'cookie',
]);

function isSensitiveKey(name: string): boolean {
  const lower = name.toLowerCase();
  if (SENSITIVE_PARAM_KEYS.has(lower)) return true;
  const compact = lower.replace(/[_-]/g, '');
  return SENSITIVE_PARAM_KEYS.has(compact);
}

const SUPPORTED_METHODS = new Set(['get', 'post', 'put', 'patch', 'delete', 'head']);

function singularize(segment: string): string {
  const lower = segment.toLowerCase();
  if (lower.endsWith('ies') && lower.length > 3) return `${lower.slice(0, -3)}y`;
  if (/(ses|xes|zes|ches|shes)$/.test(lower) && lower.length > 3) return lower.slice(0, -2);
  if (lower.endsWith('s') && !lower.endsWith('ss') && lower.length > 2) return lower.slice(0, -1);
  return lower;
}

function isDynamicSegment(segment: string): boolean {
  if (!segment || segment.length === 0) return false;
  if (/^v\d+$/i.test(segment)) return false;
  return (
    UUID_RE.test(segment) ||
    INT_RE.test(segment) ||
    PREFIXED_ID_RE.test(segment) ||
    OPAQUE_TOKEN_RE.test(segment)
  );
}

/**
 * Converts a concrete URL pathname into an OpenAPI path template.
 * Uses `{id}` for single-parameter paths and `{<resource>Id}` for multi-parameter paths
 * so the dependency graph builder infers producer-consumer links cleanly.
 */
function templatizePath(pathname: string): { template: string; paramNames: string[] } {
  const rawSegments = pathname.split('/').filter((s) => s.length > 0);
  if (rawSegments.length === 0) {
    return { template: '/', paramNames: [] };
  }

  const dynamicIndices: number[] = [];
  for (let i = 0; i < rawSegments.length; i++) {
    if (isDynamicSegment(rawSegments[i]!)) {
      dynamicIndices.push(i);
    }
  }

  const useNamed = dynamicIndices.length > 1;
  const usedNames = new Set<string>();
  const paramNames: string[] = [];
  const outSegments = rawSegments.slice();

  for (const idx of dynamicIndices) {
    let baseName = 'id';
    if (useNamed && idx > 0) {
      const prev = rawSegments[idx - 1]!;
      if (!isDynamicSegment(prev) && !/^v\d+$/i.test(prev)) {
        baseName = `${singularize(prev)}Id`;
      }
    }
    let name = baseName;
    let counter = 2;
    while (usedNames.has(name)) {
      name = `${baseName}${counter++}`;
    }
    usedNames.add(name);
    paramNames.push(name);
    outSegments[idx] = `{${name}}`;
  }

  return {
    template: `/${outSegments.join('/')}`,
    paramNames,
  };
}

function inferSchema(value: unknown, depth = 0): SchemaObject {
  if (depth > 8) return {};
  if (value === null) return { type: 'null' };
  if (typeof value === 'boolean') return { type: 'boolean' };
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return { type: 'number' };
    return { type: Number.isInteger(value) ? 'integer' : 'number' };
  }
  if (typeof value === 'string') {
    if (UUID_RE.test(value)) return { type: 'string', format: 'uuid' };
    return { type: 'string' };
  }
  if (Array.isArray(value)) {
    if (value.length === 0) return { type: 'array', items: {} };
    let mergedItem = inferSchema(value[0], depth + 1);
    for (let i = 1; i < Math.min(value.length, 10); i++) {
      mergedItem = mergeSchemas(mergedItem, inferSchema(value[i], depth + 1));
    }
    return { type: 'array', items: mergedItem };
  }
  if (typeof value === 'object') {
    const rec = value as Record<string, unknown>;
    const properties: Record<string, SchemaObject> = {};
    const required: string[] = [];
    for (const key of Object.keys(rec).sort()) {
      // Omit sensitive credential/token keys from inferred schemas so secrets never enter specs.
      if (isSensitiveKey(key)) continue;
      properties[key] = inferSchema(rec[key], depth + 1);
      required.push(key);
    }
    const schema: SchemaObject = { type: 'object', properties };
    if (required.length > 0) schema.required = required;
    return schema;
  }
  return {};
}

function typeList(schema: SchemaObject): string[] {
  if (!schema.type) return [];
  return Array.isArray(schema.type) ? schema.type.slice() : [schema.type];
}

function mergeSchemas(a: SchemaObject, b: SchemaObject): SchemaObject {
  const ta = typeList(a);
  const tb = typeList(b);
  const typeSet = new Set<string>([...ta, ...tb]);
  // Widen integer + number to number cleanly.
  if (typeSet.has('integer') && typeSet.has('number')) {
    typeSet.delete('integer');
  }

  const out: SchemaObject = {};
  const types = Array.from(typeSet).sort();
  if (types.length === 1) {
    out.type = types[0];
  } else if (types.length > 1) {
    out.type = types;
  }

  if (types.includes('object')) {
    const propsA = a.properties ?? {};
    const propsB = b.properties ?? {};
    const allKeys = new Set([...Object.keys(propsA), ...Object.keys(propsB)]);
    if (allKeys.size > 0) {
      const mergedProps: Record<string, SchemaObject> = {};
      for (const k of Array.from(allKeys).sort()) {
        if (propsA[k] && propsB[k]) {
          mergedProps[k] = mergeSchemas(propsA[k]!, propsB[k]!);
        } else {
          mergedProps[k] = propsA[k] ?? propsB[k]!;
        }
      }
      out.properties = mergedProps;
    }
    const reqA = new Set(a.required ?? []);
    const reqB = new Set(b.required ?? []);
    const req = Array.from(reqA).filter((k) => reqB.has(k)).sort();
    if (req.length > 0) out.required = req;
  }

  if (types.includes('array')) {
    if (a.items && b.items) {
      out.items = mergeSchemas(a.items, b.items);
    } else if (a.items || b.items) {
      out.items = a.items ?? b.items;
    }
  }

  if (a.format && a.format === b.format && types.includes('string')) {
    out.format = a.format;
  }

  return out;
}

function tryParseJson(text: string | undefined, mimeType: string | undefined): { ok: true; value: unknown } | { ok: false } {
  if (!text) return { ok: false };
  const trimmed = text.trim();
  if (trimmed.length === 0) return { ok: false };
  const looksJson =
    (mimeType ?? '').toLowerCase().includes('json') ||
    trimmed.startsWith('{') ||
    trimmed.startsWith('[');
  if (!looksJson) return { ok: false };
  try {
    return { ok: true, value: JSON.parse(trimmed) };
  } catch {
    return { ok: false };
  }
}

interface OperationBucket {
  pathParams: Set<string>;
  queryParams: Map<string, SchemaObject>;
  requestSchema?: SchemaObject;
  requestRequired: boolean;
  responses: Map<string, { schema?: SchemaObject }>;
}

/**
 * Infers a baseline OpenAPI 3.1 document from a HAR 1.2 traffic capture.
 * Intentionally omits request/response Authorization and Cookie header values.
 */
export function importHarToOpenApi(
  harInput: unknown,
  options: HarImportOptions = {},
): Record<string, unknown> {
  const root =
    typeof harInput === 'string' ? (JSON.parse(harInput) as Record<string, unknown>) : (harInput as Record<string, unknown>);
  const log =
    root && typeof root === 'object' ? (root.log as Record<string, unknown> | undefined) : undefined;
  const entries = Array.isArray(log?.entries) ? (log.entries as HarEntry[]) : null;
  if (!entries) {
    throw new Error('Invalid HAR document: expected top-level log.entries array');
  }

  const paths = new Map<string, Map<string, OperationBucket>>();
  let detectedServer = options.serverUrl;

  for (const entry of entries) {
    const rawMethod = (entry.request?.method ?? '').toLowerCase();
    const rawUrl = entry.request?.url ?? '';
    if (!SUPPORTED_METHODS.has(rawMethod) || rawUrl.length === 0) continue;

    let parsedUrl: URL;
    try {
      parsedUrl = new URL(rawUrl);
    } catch {
      continue;
    }

    if (!options.includeStatic && STATIC_EXT_RE.test(parsedUrl.pathname)) {
      continue;
    }

    if (!detectedServer) {
      detectedServer = parsedUrl.origin;
    }

    const { template, paramNames } = templatizePath(parsedUrl.pathname);
    let methodMap = paths.get(template);
    if (!methodMap) {
      methodMap = new Map<string, OperationBucket>();
      paths.set(template, methodMap);
    }

    let bucket = methodMap.get(rawMethod);
    if (!bucket) {
      bucket = {
        pathParams: new Set<string>(paramNames),
        queryParams: new Map<string, SchemaObject>(),
        requestRequired: false,
        responses: new Map<string, { schema?: SchemaObject }>(),
      };
      methodMap.set(rawMethod, bucket);
    }

    const queryPairs = Array.isArray(entry.request?.queryString)
      ? entry.request.queryString
      : [];
    for (const q of queryPairs) {
      if (!q?.name || isSensitiveKey(q.name)) continue;
      if (!bucket.queryParams.has(q.name)) {
        bucket.queryParams.set(q.name, { type: 'string' });
      }
    }
    for (const [key] of parsedUrl.searchParams.entries()) {
      if (isSensitiveKey(key)) continue;
      if (!bucket.queryParams.has(key)) {
        bucket.queryParams.set(key, { type: 'string' });
      }
    }

    const reqParsed = tryParseJson(
      entry.request?.postData?.text,
      entry.request?.postData?.mimeType,
    );
    if (reqParsed.ok) {
      const schema = inferSchema(reqParsed.value);
      bucket.requestSchema = bucket.requestSchema
        ? mergeSchemas(bucket.requestSchema, schema)
        : schema;
      bucket.requestRequired = true;
    }

    const status = entry.response?.status;
    if (typeof status === 'number' && status >= 100 && status <= 599) {
      const code = String(status);
      const resParsed = tryParseJson(
        entry.response?.content?.text,
        entry.response?.content?.mimeType,
      );
      const existing = bucket.responses.get(code) ?? {};
      if (resParsed.ok) {
        const schema = inferSchema(resParsed.value);
        existing.schema = existing.schema
          ? mergeSchemas(existing.schema, schema)
          : schema;
      }
      bucket.responses.set(code, existing);
    }
  }

  const openApiPaths: Record<string, Record<string, unknown>> = {};
  for (const pathKey of Array.from(paths.keys()).sort()) {
    const methodMap = paths.get(pathKey)!;
    const pathItem: Record<string, unknown> = {};

    for (const method of Array.from(methodMap.keys()).sort()) {
      const bucket = methodMap.get(method)!;
      const parameters: Array<Record<string, unknown>> = [];

      for (const name of bucket.pathParams) {
        parameters.push({
          name,
          in: 'path',
          required: true,
          schema: { type: 'string' },
        });
      }
      for (const [name, schema] of Array.from(bucket.queryParams.entries()).sort(([a], [b]) =>
        a.localeCompare(b),
      )) {
        parameters.push({
          name,
          in: 'query',
          required: false,
          schema,
        });
      }

      const responses: Record<string, unknown> = {};
      if (bucket.responses.size === 0) {
        responses['200'] = { description: 'Observed response' };
      } else {
        for (const [code, info] of Array.from(bucket.responses.entries()).sort(([a], [b]) =>
          a.localeCompare(b),
        )) {
          if (info.schema) {
            responses[code] = {
              description: `Observed HTTP ${code} response`,
              content: {
                'application/json': { schema: info.schema },
              },
            };
          } else {
            responses[code] = { description: `Observed HTTP ${code} response` };
          }
        }
      }

      const op: Record<string, unknown> = { responses };
      if (parameters.length > 0) op.parameters = parameters;
      if (bucket.requestSchema) {
        op.requestBody = {
          required: bucket.requestRequired,
          content: {
            'application/json': { schema: bucket.requestSchema },
          },
        };
      }
      pathItem[method] = op;
    }

    openApiPaths[pathKey] = pathItem;
  }

  return {
    openapi: '3.1.0',
    info: {
      title: options.title ?? 'Imported HAR API',
      version: options.version ?? '0.1.0',
      description: 'Baseline OpenAPI 3.1 contract inferred from local HAR traffic capture.',
    },
    servers: detectedServer ? [{ url: detectedServer }] : [{ url: 'http://127.0.0.1:3000' }],
    paths: openApiPaths,
  };
}

export function importHarToOpenApiYaml(
  harInput: unknown,
  options: HarImportOptions = {},
): string {
  const doc = importHarToOpenApi(harInput, options);
  return stringifyYaml(doc);
}

export async function importHarFileToOpenApi(
  filePath: string,
  options: HarImportOptions = {},
): Promise<{ doc: Record<string, unknown>; yaml: string; summary: OpenApiSpecSummary }> {
  const raw = await readFile(filePath, 'utf8');
  const doc = importHarToOpenApi(raw, options);
  const yaml = stringifyYaml(doc);
  const summary = parseOpenApiObject(doc);
  return { doc, yaml, summary };
}
