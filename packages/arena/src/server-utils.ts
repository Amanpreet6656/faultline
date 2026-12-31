import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Express, Request, Response, NextFunction } from 'express';

export type ArenaTargetName =
  | 'state-leak-api'
  | 'race-ledger-api'
  | 'boundary-parser-api'
  | 'bola-tenant-api';

export interface ArenaServerHandle {
  name: ArenaTargetName;
  url: string;
  port: number;
  specPath: string;
  reset: () => void;
  close: () => Promise<void>;
}

export async function listenLocalhost(
  app: Express,
  name: ArenaTargetName,
  specPath: string,
  reset: () => void,
  preferredPort = 0,
): Promise<ArenaServerHandle> {
  return new Promise<ArenaServerHandle>((resolve, reject) => {
    const server: Server = app.listen(preferredPort, '127.0.0.1', () => {
      const addr = server.address() as AddressInfo | null;
      if (!addr || typeof addr === 'string') {
        reject(new Error(`Failed to resolve listening port for ${name}`));
        return;
      }
      const port = addr.port;
      resolve({
        name,
        url: `http://127.0.0.1:${port}`,
        port,
        specPath,
        reset,
        close: () =>
          new Promise<void>((res, rej) => {
            server.closeAllConnections?.();
            server.close((err) => (err ? rej(err) : res()));
          }),
      });
    });
    server.on('error', reject);
  });
}

export function attachJsonErrorHandler(app: Express): void {
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    const message = err instanceof Error ? err.message : String(err);
    const name = err instanceof Error ? err.name : 'InternalServerError';
    res.status(500).json({ error: name, message });
  });
}
