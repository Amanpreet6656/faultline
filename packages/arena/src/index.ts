export {
  type ArenaServerHandle,
  type ArenaTargetName,
} from './server-utils.js';

export { startStateLeakApi } from './state-leak-api.js';
export { startRaceLedgerApi } from './race-ledger-api.js';
export { startBoundaryParserApi } from './boundary-parser-api.js';
export { startBolaTenantApi, BOLA_TEST_TOKENS } from './bola-tenant-api.js';

import type { ArenaServerHandle, ArenaTargetName } from './server-utils.js';
import { startStateLeakApi } from './state-leak-api.js';
import { startRaceLedgerApi } from './race-ledger-api.js';
import { startBoundaryParserApi } from './boundary-parser-api.js';
import { startBolaTenantApi } from './bola-tenant-api.js';

/** Default unauthenticated benchmark targets used by CI and daily benchmarks. */
export const ARENA_TARGETS: readonly ArenaTargetName[] = [
  'state-leak-api',
  'race-ledger-api',
  'boundary-parser-api',
] as const;

export async function startArenaTarget(
  name: ArenaTargetName,
  port = 0,
): Promise<ArenaServerHandle> {
  switch (name) {
    case 'state-leak-api':
      return startStateLeakApi(port);
    case 'race-ledger-api':
      return startRaceLedgerApi(port);
    case 'boundary-parser-api':
      return startBoundaryParserApi(port);
    case 'bola-tenant-api':
      return startBolaTenantApi(port);
  }
}
