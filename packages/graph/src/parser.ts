import { readFile } from 'node:fs/promises';
import { parse as parseYaml } from 'yaml';
import type {
  EndpointSpec,
  HttpMethod,
  OpenApiSpecSummary,
  ParameterDef,
  ResponseSpec,
  SchemaObject,
} from '@faultline/core';

const HTTP_METHODS: readonly HttpMethod[] = [
  'GET',
  'POST',
  'PUT',
  'PATCH',
  'DELETE',
  'HEAD',
  'OPTIONS',
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function resolveJsonPointer(doc: Record<string, unknown>, ref: string): unknown {
  if (!ref.startsWith('#/')) {
    return undefined;
  }
  const segments = ref
    .slice(2)
    .split('/')
    .map((s) => s.replace(/~1/g, '/').replace(/~0/g, '~'));
  let cur: unknown = doc;
  for (const seg of segments) {
    if (!isRecord(cur) && !Array.isArray(cur)) {
      return undefined;
    }
    if (Array.isArray(cur)) {
      const idx = Number(seg);
      if (!Number.isInteger(idx)) return undefined;
      cur = cur[idx];
    } else {
      cur = cur[seg];
    }
  }
  return cur;
}

function normalizeSchema(
  raw: unknown,
  doc: Record<string, unknown>,
  activeRefs: Set<string>,
  depth = 0,
): SchemaObject {
  if (!isRecord(raw) || depth > 12) {
    return {};
  }

  const ref = typeof raw.$ref === 'string' ? raw.$ref : undefined;
  if (ref) {
    if (activeRefs.has(ref)) {
      // Break recursive schema references deterministically without crashing.
      return { type: 'object', description: `Circular $ref: ${ref}` };
    }
    const target = resolveJsonPointer(doc, ref);
    if (isRecord(target)) {
      activeRefs.add(ref);
      const resolved = normalizeSchema(target, doc, activeRefs, depth + 1);
      activeRefs.delete(ref);
      // Sibling keywords in OpenAPI 3.1 override referenced schema fields.
      if (raw.nullable === true) resolved.nullable = true;
      if (typeof raw.description === 'string') resolved.description = raw.description;
      return resolved;
    }
  }

  const schema: SchemaObject = {};
  if (typeof raw.type === 'string' || Array.isArray(raw.type)) {
    schema.type = raw.type as string | string[];
  }
  if (typeof raw.format === 'string') schema.format = raw.format;
  if (Array.isArray(raw.enum)) schema.enum = raw.enum.slice();
  if ('const' in raw) schema.const = raw.const;
  if (typeof raw.minimum === 'number') schema.minimum = raw.minimum;
  if (typeof raw.maximum === 'number') schema.maximum = raw.maximum;
  if (typeof raw.exclusiveMinimum === 'number' || typeof raw.exclusiveMinimum === 'boolean') {
    schema.exclusiveMinimum = raw.exclusiveMinimum;
  }
  if (typeof raw.exclusiveMaximum === 'number' || typeof raw.exclusiveMaximum === 'boolean') {
    schema.exclusiveMaximum = raw.exclusiveMaximum;
  }
  if (typeof raw.minLength === 'number') schema.minLength = raw.minLength;
  if (typeof raw.maxLength === 'number') schema.maxLength = raw.maxLength;
  if (typeof raw.minItems === 'number') schema.minItems = raw.minItems;
  if (typeof raw.maxItems === 'number') schema.maxItems = raw.maxItems;
  if (typeof raw.pattern === 'string') schema.pattern = raw.pattern;
  if (typeof raw.nullable === 'boolean') schema.nullable = raw.nullable;
  if ('default' in raw) schema.default = raw.default;
  if ('example' in raw) schema.example = raw.example;
  if (typeof raw.description === 'string') schema.description = raw.description;

  if (isRecord(raw.properties)) {
    const props: Record<string, SchemaObject> = {};
    for (const [k, v] of Object.entries(raw.properties)) {
      props[k] = normalizeSchema(v, doc, activeRefs, depth + 1);
    }
    schema.properties = props;
  }

  if (Array.isArray(raw.required)) {
    schema.required = raw.required.filter((x): x is string => typeof x === 'string');
  }

  if (raw.items !== undefined) {
    schema.items = normalizeSchema(raw.items, doc, activeRefs, depth + 1);
  }

  if (typeof raw.additionalProperties === 'boolean') {
    schema.additionalProperties = raw.additionalProperties;
  } else if (isRecord(raw.additionalProperties)) {
    schema.additionalProperties = normalizeSchema(
      raw.additionalProperties,
      doc,
      activeRefs,
      depth + 1,
    );
  }

  if (Array.isArray(raw.oneOf)) {
    schema.oneOf = raw.oneOf.map((s) => normalizeSchema(s, doc, activeRefs, depth + 1));
  }
  if (Array.isArray(raw.anyOf)) {
    schema.anyOf = raw.anyOf.map((s) => normalizeSchema(s, doc, activeRefs, depth + 1));
  }
  if (Array.isArray(raw.allOf)) {
    const parts = raw.allOf.map((s) => normalizeSchema(s, doc, activeRefs, depth + 1));
    schema.allOf = parts;
    const mergedProps: Record<string, SchemaObject> = { ...(schema.properties ?? {}) };
    const mergedReq = new Set<string>(schema.required ?? []);
    for (const part of parts) {
      if (part.properties) {
        Object.assign(mergedProps, part.properties);
      }
      if (part.required) {
        for (const r of part.required) mergedReq.add(r);
      }
      if (!schema.type && part.type) schema.type = part.type;
    }
    if (Object.keys(mergedProps).length > 0) schema.properties = mergedProps;
    if (mergedReq.size > 0) schema.required = Array.from(mergedReq);
  }

  return schema;
}

function normalizeParameter(
  raw: unknown,
  doc: Record<string, unknown>,
  activeRefs: Set<string>,
): ParameterDef | undefined {
  if (!isRecord(raw)) return undefined;
  let obj = raw;
  if (typeof raw.$ref === 'string') {
    const resolved = resolveJsonPointer(doc, raw.$ref);
    if (isRecord(resolved)) obj = resolved;
  }
  const name = obj.name;
  const loc = obj.in;
  if (
    typeof name !== 'string' ||
    (loc !== 'path' && loc !== 'query' && loc !== 'header' && loc !== 'cookie')
  ) {
    return undefined;
  }
  return {
    name,
    in: loc,
    required: loc === 'path' ? true : obj.required === true,
    schema: normalizeSchema(obj.schema ?? { type: 'string' }, doc, activeRefs),
    description: typeof obj.description === 'string' ? obj.description : undefined,
  };
}

function pickJsonContent(content: unknown): { contentType?: string; schema?: SchemaObject } {
  if (!isRecord(content)) return {};
  const keys = Object.keys(content);
  const preferred =
    keys.find((k) => k.toLowerCase() === 'application/json') ??
    keys.find((k) => k.toLowerCase().includes('json')) ??
    keys[0];
  if (!preferred) return {};
  const entry = content[preferred];
  if (!isRecord(entry)) return { contentType: preferred };
  return { contentType: preferred, schema: entry.schema as SchemaObject | undefined };
}

export function parseOpenApiObject(raw: unknown): OpenApiSpecSummary {
  if (!isRecord(raw)) {
    throw new Error('OpenAPI document must be a JSON/YAML object');
  }
  const openapiVersion = typeof raw.openapi === 'string' ? raw.openapi : '';
  if (!openapiVersion.startsWith('3.')) {
    throw new Error(
      `Unsupported OpenAPI version "${openapiVersion || 'missing'}". Only OpenAPI 3.x is supported.`,
    );
  }

  const info = isRecord(raw.info) ? raw.info : {};
  const title = typeof info.title === 'string' ? info.title : 'Untitled API';
  const version = typeof info.version === 'string' ? info.version : '0.0.0';

  const servers: string[] = [];
  if (Array.isArray(raw.servers)) {
    for (const s of raw.servers) {
      if (isRecord(s) && typeof s.url === 'string') {
        servers.push(s.url);
      }
    }
  }

  const endpoints: EndpointSpec[] = [];
  const paths = isRecord(raw.paths) ? raw.paths : {};

  for (const pathKey of Object.keys(paths).sort()) {
    const pathItem = paths[pathKey];
    if (!isRecord(pathItem)) continue;

    const pathParams: ParameterDef[] = [];
    if (Array.isArray(pathItem.parameters)) {
      for (const p of pathItem.parameters) {
        const norm = normalizeParameter(p, raw, new Set());
        if (norm) pathParams.push(norm);
      }
    }

    for (const method of HTTP_METHODS) {
      const lower = method.toLowerCase();
      const op = pathItem[lower];
      if (!isRecord(op)) continue;

      const paramMap = new Map<string, ParameterDef>();
      for (const p of pathParams) {
        paramMap.set(`${p.in}:${p.name}`, p);
      }
      if (Array.isArray(op.parameters)) {
        for (const p of op.parameters) {
          const norm = normalizeParameter(p, raw, new Set());
          if (norm) {
            paramMap.set(`${norm.in}:${norm.name}`, norm);
          }
        }
      }

      let requestBodySchema: SchemaObject | undefined;
      let requestBodyRequired = false;
      let requestContentType: string | undefined;
      if (isRecord(op.requestBody)) {
        let rb = op.requestBody;
        if (typeof rb.$ref === 'string') {
          const resolved = resolveJsonPointer(raw, rb.$ref);
          if (isRecord(resolved)) rb = resolved;
        }
        requestBodyRequired = rb.required === true;
        const picked = pickJsonContent(rb.content);
        requestContentType = picked.contentType;
        if (picked.schema) {
          requestBodySchema = normalizeSchema(picked.schema, raw, new Set());
        }
      }

      const responses: Record<string, ResponseSpec> = {};
      if (isRecord(op.responses)) {
        for (const [statusCode, respRaw] of Object.entries(op.responses)) {
          if (!isRecord(respRaw)) continue;
          let respObj = respRaw;
          if (typeof respRaw.$ref === 'string') {
            const resolved = resolveJsonPointer(raw, respRaw.$ref);
            if (isRecord(resolved)) respObj = resolved;
          }
          const picked = pickJsonContent(respObj.content);
          responses[statusCode] = {
            statusCode,
            description:
              typeof respObj.description === 'string' ? respObj.description : undefined,
            contentType: picked.contentType,
            schema: picked.schema
              ? normalizeSchema(picked.schema, raw, new Set())
              : undefined,
          };
        }
      }

      const key = `${method} ${pathKey}`;
      const id = `${method.toLowerCase()}:${pathKey}`;
      const tags = Array.isArray(op.tags)
        ? op.tags.filter((t): t is string => typeof t === 'string')
        : [];

      endpoints.push({
        id,
        key,
        operationId: typeof op.operationId === 'string' ? op.operationId : undefined,
        method,
        path: pathKey,
        summary: typeof op.summary === 'string' ? op.summary : undefined,
        tags,
        parameters: Array.from(paramMap.values()),
        requestBodySchema,
        requestBodyRequired,
        requestContentType,
        responses,
      });
    }
  }

  return {
    title,
    version,
    openapiVersion,
    servers,
    endpoints,
  };
}

export function parseOpenApiString(content: string): OpenApiSpecSummary {
  const trimmed = content.trim();
  if (trimmed.length === 0) {
    throw new Error('OpenAPI document string is empty');
  }
  const parsed: unknown = trimmed.startsWith('{') ? JSON.parse(trimmed) : parseYaml(trimmed);
  return parseOpenApiObject(parsed);
}

export async function parseOpenApiFile(filePath: string): Promise<OpenApiSpecSummary> {
  const content = await readFile(filePath, 'utf8');
  return parseOpenApiString(content);
}
