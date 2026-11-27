import express from 'express';
import { processPigeonWebhook } from '../services/webhooks.js';

export function createWebhooksRouter(): express.Router {
  const router = express.Router();

  router.post(
    '/pigeon',
    express.raw({ type: '*/*', limit: '2mb' }),
    async (req, res) => {
      try {
        const rawBody = Buffer.isBuffer(req.body)
          ? req.body
          : Buffer.from(typeof req.body === 'string' ? req.body : '', 'utf8');
        const sig = req.headers['x-pigeon-signature'];
        const result = await processPigeonWebhook(rawBody, sig);
        res.status(result.status).json(result.body);
      } catch (err) {
        console.error('[webhooks/pigeon] unexpected error:', err);
        // Never return 5xx for signature/parsing issues; surface generic 500 only on true storage failure
        res.status(500).json({ error: 'internal_error' });
      }
    },
  );

  return router;
}
