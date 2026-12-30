import express from 'express';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import {
  attachJsonErrorHandler,
  listenLocalhost,
  type ArenaServerHandle,
} from './server-utils.js';

type OrderStatus = 'created' | 'cancelled' | 'reopened' | 'refunded';

interface OrderRecord {
  id: string;
  customerId: string;
  amountCents: number;
  status: OrderStatus;
  captureRef?: { captureId: string };
  leakedAfterCancelReopen: boolean;
}

const SPEC_PATH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../specs/state-leak-api.yaml',
);

export async function startStateLeakApi(port = 0): Promise<ArenaServerHandle> {
  const app = express();
  app.use(express.json({ limit: '1mb' }));

  const orders = new Map<string, OrderRecord>();
  let seq = 1;

  const reset = () => {
    orders.clear();
    seq = 1;
  };

  app.post('/orders', (req, res) => {
    const { customerId, amountCents } = (req.body ?? {}) as Record<string, unknown>;
    if (typeof customerId !== 'string' || customerId.trim().length === 0) {
      res.status(400).json({ error: 'InvalidCustomerId' });
      return;
    }
    if (typeof amountCents !== 'number' || !Number.isFinite(amountCents) || amountCents <= 0) {
      res.status(400).json({ error: 'InvalidAmount' });
      return;
    }
    const id = `ord_${seq++}`;
    const order: OrderRecord = {
      id,
      customerId,
      amountCents: Math.trunc(amountCents),
      status: 'created',
      captureRef: { captureId: `cap_${id}` },
      leakedAfterCancelReopen: false,
    };
    orders.set(id, order);
    res.status(201).json({
      id: order.id,
      customerId: order.customerId,
      amountCents: order.amountCents,
      status: order.status,
    });
  });

  app.get('/orders/:id', (req, res) => {
    const order = orders.get(req.params.id);
    if (!order) {
      res.status(404).json({ error: 'OrderNotFound' });
      return;
    }
    res.status(200).json({
      id: order.id,
      customerId: order.customerId,
      amountCents: order.amountCents,
      status: order.status,
    });
  });

  app.post('/orders/:id/cancel', (req, res) => {
    const order = orders.get(req.params.id);
    if (!order) {
      res.status(404).json({ error: 'OrderNotFound' });
      return;
    }
    if (order.status === 'refunded') {
      res.status(409).json({ error: 'AlreadyRefunded' });
      return;
    }
    order.status = 'cancelled';
    // Intentional state bug: cancelling clears captureRef, which reopen fails to restore.
    order.captureRef = undefined;
    res.status(200).json({ id: order.id, status: order.status });
  });

  app.post('/orders/:id/reopen', (req, res) => {
    const order = orders.get(req.params.id);
    if (!order) {
      res.status(404).json({ error: 'OrderNotFound' });
      return;
    }
    if (order.status !== 'cancelled') {
      res.status(409).json({ error: 'OrderNotCancelled' });
      return;
    }
    order.status = 'reopened';
    order.leakedAfterCancelReopen = true;
    res.status(200).json({ id: order.id, status: order.status });
  });

  app.post('/orders/:id/refund', (req, res, next) => {
    try {
      const order = orders.get(req.params.id);
      if (!order) {
        res.status(404).json({ error: 'OrderNotFound' });
        return;
      }
      if (order.status === 'cancelled') {
        res.status(409).json({ error: 'CannotRefundCancelled' });
        return;
      }
      if (order.status === 'refunded') {
        res.status(409).json({ error: 'AlreadyRefunded' });
        return;
      }
      // Crashes with 500 when refunding an order reopened after cancellation because captureRef is undefined.
      const captureId = order.captureRef!.captureId;
      order.status = 'refunded';
      res.status(200).json({ id: order.id, status: order.status, captureId });
    } catch (err) {
      next(err);
    }
  });

  app.delete('/orders/:id', (req, res) => {
    if (!orders.delete(req.params.id)) {
      res.status(404).json({ error: 'OrderNotFound' });
      return;
    }
    res.status(204).end();
  });

  attachJsonErrorHandler(app);
  return listenLocalhost(app, 'state-leak-api', SPEC_PATH, reset, port);
}
