import { describe, expect, it } from 'vitest';
import {
  BOLA_TEST_TOKENS,
  startBolaTenantApi,
  startBoundaryParserApi,
  startRaceLedgerApi,
  startStateLeakApi,
} from '../src/index.js';

describe('arena smoke tests', () => {
  it('state-leak-api serves valid happy paths on ephemeral localhost port', async () => {
    const server = await startStateLeakApi();
    try {
      expect(server.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);

      const create = await fetch(`${server.url}/orders`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ customerId: 'cust_1', amountCents: 1200 }),
      });
      expect(create.status).toBe(201);
      const order = (await create.json()) as { id: string; status: string };
      expect(order.status).toBe('created');

      const fetched = await fetch(`${server.url}/orders/${order.id}`);
      expect(fetched.status).toBe(200);

      const refunded = await fetch(`${server.url}/orders/${order.id}/refund`, {
        method: 'POST',
      });
      expect(refunded.status).toBe(200);
      expect(((await refunded.json()) as { status: string }).status).toBe('refunded');

      server.reset();
      const afterReset = await fetch(`${server.url}/orders/${order.id}`);
      expect(afterReset.status).toBe(404);
    } finally {
      await server.close();
    }
  });

  it('race-ledger-api serves valid happy paths on ephemeral localhost port', async () => {
    const server = await startRaceLedgerApi();
    try {
      const create = await fetch(`${server.url}/wallets`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ owner: 'alice', initialBalance: 100 }),
      });
      expect(create.status).toBe(201);
      const wallet = (await create.json()) as { id: string; balance: number };
      expect(wallet.balance).toBe(100);

      const debit = await fetch(`${server.url}/wallets/${wallet.id}/debit`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ amount: 40 }),
      });
      expect(debit.status).toBe(200);
      expect(((await debit.json()) as { balance: number }).balance).toBe(60);

      const credit = await fetch(`${server.url}/wallets/${wallet.id}/credit`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ amount: 15 }),
      });
      expect(credit.status).toBe(200);
      expect(((await credit.json()) as { balance: number }).balance).toBe(75);
    } finally {
      await server.close();
    }
  });

  it('boundary-parser-api serves valid happy paths on ephemeral localhost port', async () => {
    const server = await startBoundaryParserApi();
    try {
      const create = await fetch(`${server.url}/documents`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ title: 'spec', score: 10, metadata: { ok: true } }),
      });
      expect(create.status).toBe(201);
      const doc = (await create.json()) as { id: string; title: string };

      const patch = await fetch(`${server.url}/documents/${doc.id}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ title: 'spec-v2' }),
      });
      expect(patch.status).toBe(200);

      const del = await fetch(`${server.url}/documents/${doc.id}`, { method: 'DELETE' });
      expect(del.status).toBe(204);
    } finally {
      await server.close();
    }
  });

  it('bola-tenant-api requires auth and enforces ownership on DELETE', async () => {
    const server = await startBolaTenantApi();
    try {
      const unauth = await fetch(`${server.url}/notes`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ title: 'secret' }),
      });
      expect(unauth.status).toBe(401);

      const created = await fetch(`${server.url}/notes`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: BOLA_TEST_TOKENS.principalA,
        },
        body: JSON.stringify({ title: 'alice-private', body: 'hidden' }),
      });
      expect(created.status).toBe(201);
      const note = (await created.json()) as { id: string; ownerId: string };
      expect(note.ownerId).toBe('alice');

      const bobDelete = await fetch(`${server.url}/notes/${note.id}`, {
        method: 'DELETE',
        headers: { authorization: BOLA_TEST_TOKENS.principalB },
      });
      expect(bobDelete.status).toBe(403);

      const aliceDelete = await fetch(`${server.url}/notes/${note.id}`, {
        method: 'DELETE',
        headers: { authorization: BOLA_TEST_TOKENS.principalA },
      });
      expect(aliceDelete.status).toBe(204);
    } finally {
      await server.close();
    }
  });
});
