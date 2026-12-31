import express from 'express';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import {
  attachJsonErrorHandler,
  listenLocalhost,
  type ArenaServerHandle,
} from './server-utils.js';

interface NoteRecord {
  id: string;
  ownerId: 'alice' | 'bob';
  title: string;
  body: string;
}

const TOKEN_TO_USER = new Map<string, 'alice' | 'bob'>([
  ['Bearer token-alice', 'alice'],
  ['Bearer token-bob', 'bob'],
]);

export const BOLA_TEST_TOKENS = {
  principalA: 'Bearer token-alice',
  principalB: 'Bearer token-bob',
} as const;

const SPEC_PATH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../specs/bola-tenant-api.yaml',
);

function authenticate(authHeader: string | undefined): 'alice' | 'bob' | undefined {
  if (!authHeader) return undefined;
  return TOKEN_TO_USER.get(authHeader.trim());
}

/**
 * Intentionally vulnerable local multi-tenant Notes API for authorization contract testing:
 * - `DELETE /notes/:id` enforces ownership (403 on cross-tenant access).
 * - `GET /notes/:id` checks authentication only and forgets to verify `note.ownerId === user` (BOLA).
 */
export async function startBolaTenantApi(port = 0): Promise<ArenaServerHandle> {
  const app = express();
  app.use(express.json({ limit: '1mb' }));

  const notes = new Map<string, NoteRecord>();
  let seq = 1;

  const reset = () => {
    notes.clear();
    seq = 1;
  };

  app.post('/notes', (req, res) => {
    const user = authenticate(req.headers.authorization);
    if (!user) {
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }
    const { title, body } = (req.body ?? {}) as Record<string, unknown>;
    if (typeof title !== 'string' || title.trim().length === 0) {
      res.status(400).json({ error: 'InvalidTitle' });
      return;
    }
    const id = `note_${seq++}`;
    const note: NoteRecord = {
      id,
      ownerId: user,
      title,
      body: typeof body === 'string' ? body : '',
    };
    notes.set(id, note);
    res.status(201).json(note);
  });

  app.get('/notes/:id', (req, res) => {
    const user = authenticate(req.headers.authorization);
    if (!user) {
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }
    const note = notes.get(req.params.id);
    if (!note) {
      res.status(404).json({ error: 'NoteNotFound' });
      return;
    }
    // Intentional BOLA flaw: missing `if (note.ownerId !== user) return 403`.
    res.status(200).json(note);
  });

  app.delete('/notes/:id', (req, res) => {
    const user = authenticate(req.headers.authorization);
    if (!user) {
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }
    const note = notes.get(req.params.id);
    if (!note) {
      res.status(404).json({ error: 'NoteNotFound' });
      return;
    }
    if (note.ownerId !== user) {
      res.status(403).json({ error: 'Forbidden' });
      return;
    }
    notes.delete(note.id);
    res.status(204).end();
  });

  attachJsonErrorHandler(app);
  return listenLocalhost(app, 'bola-tenant-api', SPEC_PATH, reset, port);
}
