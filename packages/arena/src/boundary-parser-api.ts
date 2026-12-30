import express from 'express';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import {
  attachJsonErrorHandler,
  listenLocalhost,
  type ArenaServerHandle,
} from './server-utils.js';

interface DocumentRecord {
  id: string;
  title: string;
  score: number;
  metadata: Record<string, unknown>;
}

const SPEC_PATH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../specs/boundary-parser-api.yaml',
);

function inspectMetadataDepth(value: unknown, depth: number): number {
  if (depth >= 8) {
    // Intentional parser bug: unbounded recursion guard throws unhandled RangeError -> 500.
    throw new RangeError('Maximum metadata nesting depth exceeded');
  }
  if (typeof value === 'object' && value !== null) {
    let max = depth;
    for (const child of Object.values(value as Record<string, unknown>)) {
      const childDepth = inspectMetadataDepth(child, depth + 1);
      if (childDepth > max) max = childDepth;
    }
    return max;
  }
  return depth;
}

function validateScoreBoundary(score: unknown): number {
  if (score === undefined) return 0;
  if (typeof score !== 'number' || !Number.isFinite(score)) {
    throw new TypeError('score must be a finite number');
  }
  // Intentional numeric boundary bug: extreme integers trigger an arithmetic overflow panic.
  if (Math.abs(score) >= 2147483647) {
    throw new RangeError(`Numeric boundary overflow for score=${score}`);
  }
  return Math.trunc(score);
}

export async function startBoundaryParserApi(port = 0): Promise<ArenaServerHandle> {
  const app = express();
  app.use(express.json({ limit: '2mb' }));

  const docs = new Map<string, DocumentRecord>();
  let seq = 1;

  const reset = () => {
    docs.clear();
    seq = 1;
  };

  app.post('/documents', (req, res, next) => {
    try {
      const { title, score, metadata } = (req.body ?? {}) as Record<string, unknown>;
      if (typeof title !== 'string' || title.length === 0) {
        res.status(400).json({ error: 'InvalidTitle' });
        return;
      }
      const checkedScore = validateScoreBoundary(score);
      const safeMeta =
        typeof metadata === 'object' && metadata !== null && !Array.isArray(metadata)
          ? (metadata as Record<string, unknown>)
          : {};
      inspectMetadataDepth(safeMeta, 0);

      const id = `doc_${seq++}`;
      const doc: DocumentRecord = {
        id,
        title,
        score: checkedScore,
        metadata: safeMeta,
      };
      docs.set(id, doc);
      res.status(201).json(doc);
    } catch (err) {
      next(err);
    }
  });

  app.get('/documents/:id', (req, res) => {
    const doc = docs.get(req.params.id);
    if (!doc) {
      res.status(404).json({ error: 'DocumentNotFound' });
      return;
    }
    res.status(200).json(doc);
  });

  app.patch('/documents/:id', (req, res, next) => {
    try {
      const doc = docs.get(req.params.id);
      if (!doc) {
        res.status(404).json({ error: 'DocumentNotFound' });
        return;
      }
      const body = (req.body ?? {}) as Record<string, unknown>;
      if (body.title !== undefined) {
        if (typeof body.title !== 'string' || body.title.length === 0) {
          res.status(400).json({ error: 'InvalidTitle' });
          return;
        }
        doc.title = body.title;
      }
      if (body.score !== undefined) {
        doc.score = validateScoreBoundary(body.score);
      }
      if (body.metadata !== undefined) {
        if (
          typeof body.metadata !== 'object' ||
          body.metadata === null ||
          Array.isArray(body.metadata)
        ) {
          res.status(400).json({ error: 'InvalidMetadata' });
          return;
        }
        inspectMetadataDepth(body.metadata, 0);
        doc.metadata = body.metadata as Record<string, unknown>;
      }
      res.status(200).json(doc);
    } catch (err) {
      next(err);
    }
  });

  app.delete('/documents/:id', (req, res) => {
    if (!docs.delete(req.params.id)) {
      res.status(404).json({ error: 'DocumentNotFound' });
      return;
    }
    res.status(204).end();
  });

  attachJsonErrorHandler(app);
  return listenLocalhost(app, 'boundary-parser-api', SPEC_PATH, reset, port);
}
