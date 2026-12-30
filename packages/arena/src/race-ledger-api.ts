import express from 'express';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import {
  attachJsonErrorHandler,
  listenLocalhost,
  type ArenaServerHandle,
} from './server-utils.js';

interface WalletRecord {
  id: string;
  owner: string;
  balance: number;
}

const SPEC_PATH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../specs/race-ledger-api.yaml',
);

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function startRaceLedgerApi(port = 0): Promise<ArenaServerHandle> {
  const app = express();
  app.use(express.json({ limit: '1mb' }));

  const wallets = new Map<string, WalletRecord>();
  let seq = 1;

  const reset = () => {
    wallets.clear();
    seq = 1;
  };

  app.post('/wallets', (req, res) => {
    const { owner, initialBalance } = (req.body ?? {}) as Record<string, unknown>;
    if (typeof owner !== 'string' || owner.trim().length === 0) {
      res.status(400).json({ error: 'InvalidOwner' });
      return;
    }
    const bal = initialBalance === undefined ? 100 : initialBalance;
    if (typeof bal !== 'number' || !Number.isFinite(bal) || bal < 0) {
      res.status(400).json({ error: 'InvalidInitialBalance' });
      return;
    }
    const id = `wal_${seq++}`;
    const wallet: WalletRecord = { id, owner, balance: Math.trunc(bal) };
    wallets.set(id, wallet);
    res.status(201).json({ id: wallet.id, owner: wallet.owner, balance: wallet.balance });
  });

  app.get('/wallets/:id', (req, res) => {
    const wallet = wallets.get(req.params.id);
    if (!wallet) {
      res.status(404).json({ error: 'WalletNotFound' });
      return;
    }
    res.status(200).json({ id: wallet.id, owner: wallet.owner, balance: wallet.balance });
  });

  app.post('/wallets/:id/credit', (req, res) => {
    const wallet = wallets.get(req.params.id);
    if (!wallet) {
      res.status(404).json({ error: 'WalletNotFound' });
      return;
    }
    const { amount } = (req.body ?? {}) as Record<string, unknown>;
    if (typeof amount !== 'number' || !Number.isFinite(amount) || amount <= 0) {
      res.status(400).json({ error: 'InvalidAmount' });
      return;
    }
    wallet.balance += Math.trunc(amount);
    res.status(200).json({ id: wallet.id, owner: wallet.owner, balance: wallet.balance });
  });

  app.post('/wallets/:id/debit', async (req, res, next) => {
    try {
      const wallet = wallets.get(req.params.id);
      if (!wallet) {
        res.status(404).json({ error: 'WalletNotFound' });
        return;
      }
      const { amount } = (req.body ?? {}) as Record<string, unknown>;
      if (typeof amount !== 'number' || !Number.isFinite(amount) || amount <= 0) {
        res.status(400).json({ error: 'InvalidAmount' });
        return;
      }
      const debitAmount = Math.trunc(amount);
      // Intentional TOCTOU race condition: balance is checked before an async gap and mutated afterward without locking.
      const observedBalance = wallet.balance;
      if (observedBalance < debitAmount) {
        res.status(409).json({ error: 'InsufficientFunds', balance: observedBalance });
        return;
      }
      await delay(15);
      wallet.balance = wallet.balance - debitAmount;
      res.status(200).json({
        id: wallet.id,
        owner: wallet.owner,
        balance: wallet.balance,
        debited: debitAmount,
      });
    } catch (err) {
      next(err);
    }
  });

  attachJsonErrorHandler(app);
  return listenLocalhost(app, 'race-ledger-api', SPEC_PATH, reset, port);
}
