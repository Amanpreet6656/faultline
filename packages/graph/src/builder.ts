import type {
  DependencyGraph,
  EndpointSpec,
  GraphEdge,
  HttpMethod,
  OpenApiSpecSummary,
  ResourceBinding,
  SchemaObject,
} from '@faultline/core';

interface ProducedField {
  endpoint: EndpointSpec;
  resourceNames: string[];
  fieldPath: string;
  leafName: string;
  normalizedLeaf: string;
  priority: number;
}

const METHOD_ORDER: Record<HttpMethod, number> = {
  POST: 0,
  PUT: 1,
  GET: 2,
  PATCH: 3,
  DELETE: 4,
  HEAD: 5,
  OPTIONS: 6,
};

function singularize(segment: string): string {
  const lower = segment.toLowerCase();
  if (lower.endsWith('ies') && lower.length > 3) {
    return `${lower.slice(0, -3)}y`;
  }
  if (/(ses|xes|zes|ches|shes)$/.test(lower) && lower.length > 3) {
    return lower.slice(0, -2);
  }
  if (lower.endsWith('s') && !lower.endsWith('ss') && lower.length > 2) {
    return lower.slice(0, -1);
  }
  return lower;
}

function normalizeIdentifier(name: string): string {
  return name.replace(/[^a-zA-Z0-9]/g, '').toLowerCase();
}

function staticSegments(path: string): string[] {
  return path
    .split('/')
    .filter((s) => s.length > 0 && !s.startsWith('{') && !/^v\d+$/i.test(s));
}

function extractResourceNames(path: string): string[] {
  const segs = staticSegments(path);
  const out = new Set<string>();
  for (const s of segs) {
    out.add(singularize(s));
  }
  return Array.from(out);
}

/** Finds the resource segment immediately preceding a path parameter like `/orders/{id}`. */
function resourceForPathParam(path: string, paramName: string): string | undefined {
  const parts = path.split('/').filter((s) => s.length > 0);
  const idx = parts.findIndex((p) => p === `{${paramName}}`);
  if (idx > 0) {
    const prev = parts[idx - 1];
    if (prev && !prev.startsWith('{') && !/^v\d+$/i.test(prev)) {
      return singularize(prev);
    }
  }
  // Fall back to stripping trailing Id / _id from parameter name (e.g. orderId -> order).
  const stripped = paramName.replace(/(_?id|_?uuid|_?key)$/i, '');
  if (stripped.length > 0 && stripped.toLowerCase() !== paramName.toLowerCase()) {
    return singularize(stripped);
  }
  return undefined;
}

function isIdLikeName(name: string): boolean {
  const lower = name.toLowerCase();
  return (
    lower === 'id' ||
    lower === 'uuid' ||
    lower === 'key' ||
    lower === 'token' ||
    lower === 'slug' ||
    lower.endsWith('id') ||
    lower.endsWith('uuid') ||
    lower.endsWith('_id') ||
    lower.endsWith('_key')
  );
}

function collectProducerFields(
  schema: SchemaObject | undefined,
  prefix: string,
  depth: number,
  out: Array<{ fieldPath: string; leafName: string }>,
): void {
  if (!schema || depth > 2 || !schema.properties) return;
  for (const [key, propSchema] of Object.entries(schema.properties)) {
    const fullPath = prefix ? `${prefix}.${key}` : key;
    if (isIdLikeName(key)) {
      out.push({ fieldPath: fullPath, leafName: key });
    }
    if (propSchema.properties) {
      collectProducerFields(propSchema, fullPath, depth + 1, out);
    }
  }
}

function extractSuccessSchema(endpoint: EndpointSpec): SchemaObject | undefined {
  const candidates = ['201', '200', '202'];
  for (const code of candidates) {
    const resp = endpoint.responses[code];
    if (resp?.schema) return resp.schema;
  }
  for (const [code, resp] of Object.entries(endpoint.responses)) {
    if (code.startsWith('2') && resp.schema) return resp.schema;
  }
  return undefined;
}

function scoreBinding(
  producer: ProducedField,
  consumer: EndpointSpec,
  consumerIn: 'path' | 'query' | 'body',
  consumerParam: string,
  targetResource: string | undefined,
): { confidence: number; reason: string } | undefined {
  // Never bind a POST producer to itself as a path dependency.
  if (producer.endpoint.id === consumer.id && consumerIn === 'path') {
    return undefined;
  }

  const normConsumer = normalizeIdentifier(consumerParam);
  const normLeaf = producer.normalizedLeaf;
  const producerPrimaryResource =
    producer.resourceNames[producer.resourceNames.length - 1];
  const exactResourceMatch =
    targetResource !== undefined &&
    producerPrimaryResource !== undefined &&
    normalizeIdentifier(producerPrimaryResource) === normalizeIdentifier(targetResource);

  const anyResourceMatch =
    targetResource !== undefined &&
    producer.resourceNames.some(
      (r) => normalizeIdentifier(r) === normalizeIdentifier(targetResource),
    );

  // Build candidate names for the producer field relative to its resource (e.g. order -> orderid).
  const expectedNames = new Set<string>([normLeaf]);
  if (producerPrimaryResource) {
    expectedNames.add(normalizeIdentifier(`${producerPrimaryResource}${producer.leafName}`));
    if (normLeaf === 'id') {
      expectedNames.add(normalizeIdentifier(`${producerPrimaryResource}id`));
    }
  }

  let confidence = 0;
  let reason = '';

  if (consumerIn === 'path') {
    if (exactResourceMatch && (normLeaf === 'id' || expectedNames.has(normConsumer))) {
      confidence = 0.95;
      reason = `path param {${consumerParam}} matches ${producer.endpoint.key} response ${producer.fieldPath}`;
    } else if (normConsumer === 'id' && exactResourceMatch && isIdLikeName(producer.leafName)) {
      confidence = 0.9;
      reason = `resource "${targetResource}" id matches ${producer.endpoint.key} ${producer.fieldPath}`;
    } else if (anyResourceMatch && expectedNames.has(normConsumer)) {
      confidence = 0.8;
      reason = `nested resource param {${consumerParam}} matches ${producer.endpoint.key} ${producer.fieldPath}`;
    } else if (
      normConsumer !== 'id' &&
      normConsumer.endsWith('id') &&
      expectedNames.has(normConsumer)
    ) {
      confidence = 0.78;
      reason = `param name {${consumerParam}} matches ${producer.endpoint.key} ${producer.fieldPath}`;
    }
  } else if (consumerIn === 'query' || consumerIn === 'body') {
    if (!isIdLikeName(consumerParam)) return undefined;
    if (
      normConsumer !== 'id' &&
      expectedNames.has(normConsumer) &&
      (exactResourceMatch || normConsumer.includes(normalizeIdentifier(producerPrimaryResource ?? '')))
    ) {
      confidence = consumerIn === 'body' ? 0.72 : 0.7;
      reason = `${consumerIn} field "${consumerParam}" references ${producer.endpoint.key} ${producer.fieldPath}`;
    } else if (exactResourceMatch && normConsumer === normLeaf && normLeaf !== 'id') {
      confidence = 0.68;
      reason = `${consumerIn} field "${consumerParam}" matches ${producer.endpoint.key} ${producer.fieldPath}`;
    }
  }

  if (confidence <= 0) return undefined;

  // Prefer creation endpoints (POST) over reads/updates as canonical producers.
  if (producer.endpoint.method === 'POST') confidence += 0.04;
  else if (producer.endpoint.method === 'PUT') confidence += 0.02;
  else if (producer.endpoint.method === 'GET') confidence -= 0.08;
  else if (producer.endpoint.method === 'DELETE') confidence -= 0.3;

  // Prefer top-level fields over nested fields.
  if (!producer.fieldPath.includes('.')) confidence += 0.01;
  // Slightly prefer non-self edges unless no other producer exists.
  if (producer.endpoint.id === consumer.id) confidence -= 0.25;

  return { confidence: Math.max(0, Math.min(1, Number(confidence.toFixed(3)))), reason };
}

function compareEndpoints(a: EndpointSpec, b: EndpointSpec): number {
  const m = METHOD_ORDER[a.method] - METHOD_ORDER[b.method];
  if (m !== 0) return m;
  if (a.path.length !== b.path.length) return a.path.length - b.path.length;
  return a.key.localeCompare(b.key);
}

/**
 * Deterministic Kahn's topological sort with minimum-confidence back-edge cycle breaking.
 * Self-loops are broken immediately and recorded in `brokenCycles`.
 */
function computeTopologicalOrder(
  nodes: EndpointSpec[],
  edges: GraphEdge[],
): { order: string[]; brokenCycles: Array<{ from: string; to: string; reason: string }> } {
  const nodeMap = new Map<string, EndpointSpec>();
  for (const n of nodes) nodeMap.set(n.id, n);

  const activeEdges: GraphEdge[] = [];
  const brokenCycles: Array<{ from: string; to: string; reason: string }> = [];

  for (const edge of edges) {
    if (edge.from === edge.to) {
      brokenCycles.push({
        from: edge.from,
        to: edge.to,
        reason: 'self-referencing resource binding',
      });
    } else {
      activeEdges.push({ ...edge, bindings: edge.bindings.slice() });
    }
  }

  const remaining = new Set<string>(nodes.map((n) => n.id));
  const order: string[] = [];

  while (remaining.size > 0) {
    const inDegree = new Map<string, number>();
    for (const id of remaining) inDegree.set(id, 0);
    for (const edge of activeEdges) {
      if (remaining.has(edge.from) && remaining.has(edge.to)) {
        inDegree.set(edge.to, (inDegree.get(edge.to) ?? 0) + 1);
      }
    }

    const ready = Array.from(remaining)
      .filter((id) => (inDegree.get(id) ?? 0) === 0)
      .sort((a, b) => compareEndpoints(nodeMap.get(a)!, nodeMap.get(b)!));

    if (ready.length > 0) {
      const next = ready[0]!;
      order.push(next);
      remaining.delete(next);
      continue;
    }

    // Cycle detected: pick the weakest edge between remaining nodes to break deterministically.
    const cycleCandidates = activeEdges
      .map((edge, index) => ({
        edge,
        index,
        maxConfidence: Math.max(...edge.bindings.map((b) => b.confidence), 0),
      }))
      .filter((c) => remaining.has(c.edge.from) && remaining.has(c.edge.to))
      .sort((a, b) => {
        if (a.maxConfidence !== b.maxConfidence) return a.maxConfidence - b.maxConfidence;
        const fromCmp = a.edge.from.localeCompare(b.edge.from);
        if (fromCmp !== 0) return fromCmp;
        return a.edge.to.localeCompare(b.edge.to);
      });

    const victim = cycleCandidates[0];
    if (!victim) {
      // Defensive fallback; shouldn't occur when remaining is non-empty with no zero-indegree nodes.
      const fallback = Array.from(remaining).sort()[0]!;
      order.push(fallback);
      remaining.delete(fallback);
      continue;
    }

    activeEdges.splice(victim.index, 1);
    brokenCycles.push({
      from: victim.edge.from,
      to: victim.edge.to,
      reason: `cycle broken on weakest edge (confidence=${victim.maxConfidence.toFixed(3)})`,
    });
  }

  return { order, brokenCycles };
}

export function buildDependencyGraph(spec: OpenApiSpecSummary): DependencyGraph {
  const nodes = spec.endpoints.slice().sort(compareEndpoints);
  const producedFields: ProducedField[] = [];

  for (const endpoint of nodes) {
    if (endpoint.method === 'DELETE' || endpoint.method === 'HEAD' || endpoint.method === 'OPTIONS') {
      continue;
    }
    const successSchema = extractSuccessSchema(endpoint);
    const fields: Array<{ fieldPath: string; leafName: string }> = [];
    collectProducerFields(successSchema, '', 0, fields);

    // Also infer an implicit `id` producer for POST endpoints when response schema omits explicit properties.
    if (endpoint.method === 'POST' && fields.length === 0 && successSchema !== undefined) {
      fields.push({ fieldPath: 'id', leafName: 'id' });
    }

    const resourceNames = extractResourceNames(endpoint.path);
    const priority = endpoint.method === 'POST' ? 3 : endpoint.method === 'PUT' ? 2 : 1;

    for (const f of fields) {
      producedFields.push({
        endpoint,
        resourceNames,
        fieldPath: f.fieldPath,
        leafName: f.leafName,
        normalizedLeaf: normalizeIdentifier(f.leafName),
        priority,
      });
    }
  }

  const bindings: ResourceBinding[] = [];
  const edgeMap = new Map<string, GraphEdge>();

  const registerBinding = (
    consumer: EndpointSpec,
    consumerIn: 'path' | 'query' | 'body',
    consumerParam: string,
    targetResource: string | undefined,
  ) => {
    const scored: Array<{ pf: ProducedField; confidence: number; reason: string }> = [];
    for (const pf of producedFields) {
      const res = scoreBinding(pf, consumer, consumerIn, consumerParam, targetResource);
      if (res && res.confidence >= 0.55) {
        scored.push({ pf, confidence: res.confidence, reason: res.reason });
      }
    }
    scored.sort((a, b) => {
      if (b.confidence !== a.confidence) return b.confidence - a.confidence;
      if (b.pf.priority !== a.pf.priority) return b.pf.priority - a.pf.priority;
      return a.pf.endpoint.key.localeCompare(b.pf.endpoint.key);
    });

    // Keep top candidate (and any alternate POST producer with equal confidence) for deterministic binding selection.
    const best = scored[0];
    if (!best) return;

    const binding: ResourceBinding = {
      id: `${best.pf.endpoint.id}:${best.pf.fieldPath}->${consumer.id}:${consumerIn}.${consumerParam}`,
      producerId: best.pf.endpoint.id,
      producerKey: best.pf.endpoint.key,
      consumerId: consumer.id,
      consumerKey: consumer.key,
      producerField: best.pf.fieldPath,
      consumerIn,
      consumerParam,
      resourceName: targetResource ?? best.pf.resourceNames[best.pf.resourceNames.length - 1] ?? 'resource',
      confidence: best.confidence,
      reason: best.reason,
    };
    bindings.push(binding);

    const edgeKey = `${binding.producerId}->${binding.consumerId}`;
    let edge = edgeMap.get(edgeKey);
    if (!edge) {
      edge = { from: binding.producerId, to: binding.consumerId, bindings: [] };
      edgeMap.set(edgeKey, edge);
    }
    edge.bindings.push(binding);
  };

  for (const consumer of nodes) {
    for (const param of consumer.parameters) {
      if (param.in === 'path') {
        const targetRes = resourceForPathParam(consumer.path, param.name);
        registerBinding(consumer, 'path', param.name, targetRes);
      } else if (param.in === 'query' && isIdLikeName(param.name)) {
        const stripped = param.name.replace(/(_?id|_?uuid|_?key)$/i, '');
        const targetRes = stripped.length > 0 ? singularize(stripped) : undefined;
        registerBinding(consumer, 'query', param.name, targetRes);
      }
    }

    const bodyProps = consumer.requestBodySchema?.properties;
    if (bodyProps) {
      for (const propName of Object.keys(bodyProps)) {
        if (!isIdLikeName(propName) || propName.toLowerCase() === 'id') continue;
        const stripped = propName
          .replace(/^parent_?/i, '')
          .replace(/(_?id|_?uuid|_?key)$/i, '');
        const targetRes =
          stripped.length > 0
            ? singularize(stripped)
            : extractResourceNames(consumer.path)[0];
        registerBinding(consumer, 'body', propName, targetRes);
      }
    }
  }

  const edges = Array.from(edgeMap.values()).sort((a, b) => {
    const fc = a.from.localeCompare(b.from);
    if (fc !== 0) return fc;
    return a.to.localeCompare(b.to);
  });

  const { order: topologicalOrder, brokenCycles } = computeTopologicalOrder(nodes, edges);

  const adjacency: Record<string, string[]> = {};
  for (const node of nodes) {
    adjacency[node.id] = [];
  }
  for (const edge of edges) {
    adjacency[edge.from]?.push(edge.to);
  }

  return {
    spec,
    nodes,
    edges,
    bindings,
    topologicalOrder,
    brokenCycles,
    adjacency,
  };
}
