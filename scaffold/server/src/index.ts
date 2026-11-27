import express from 'express';
import { createServer } from 'node:http';
import { config } from './config.js';
import { getDb } from './db.js';
import { getRedis } from './redis.js';
import { createApiRouter } from './routes/api.js';
import { createAuthRouter } from './routes/auth.js';
import { createGraderRouter } from './routes/grader.js';
import { createWebhooksRouter } from './routes/webhooks.js';
import { ensureIndexes } from './schema.js';
import { startOutboxWorker, stopOutboxWorker } from './services/outbound.js';
import { HttpError } from './types.js';
import { startWebSocketGateway, stopWebSocketGateway } from './ws/gateway.js';

const app = express();
let ready = false;

app.get('/healthz', (_req, res) => {
  if (!ready) {
    res.status(503).json({ ok: false });
    return;
  }
  res.json({ ok: true });
});

app.get('/', (_req, res) => {
  res.json({ ok: true, service: 'switchboard' });
});

// Webhooks use raw body parsing before express.json() so HMAC verifies exact raw bytes.
app.use('/webhooks', createWebhooksRouter());

app.use(express.json({ limit: '1mb' }));
app.use('/auth', createAuthRouter());
app.use('/api', createApiRouter());
app.use('/__grader', createGraderRouter());

app.use(
  (
    err: unknown,
    _req: express.Request,
    res: express.Response,
    _next: express.NextFunction,
  ) => {
    if (err instanceof HttpError) {
      res.status(err.statusCode).json({ error: err.code || err.message });
      return;
    }
    if (
      err &&
      typeof err === 'object' &&
      'type' in err &&
      (err as { type?: string }).type === 'entity.parse.failed'
    ) {
      res.status(400).json({ error: 'invalid_json' });
      return;
    }
    console.error('[server] unhandled error:', err);
    res.status(500).json({ error: 'internal_error' });
  },
);

const server = createServer(app);

async function bootstrap(): Promise<void> {
  const db = await getDb();
  await ensureIndexes(db);

  const redis = getRedis();
  await redis.ping();

  await startWebSocketGateway(server);
  await startOutboxWorker();
  ready = true;

  server.listen(config.port, () => {
    console.log(`server on http://localhost:${config.port}`);
  });
}

function shutdown(): void {
  ready = false;
  void Promise.allSettled([stopWebSocketGateway(), stopOutboxWorker()]).finally(() => {
    server.close(() => process.exit(0));
  });
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

bootstrap().catch((err) => {
  console.error('[server] fatal startup failure:', err);
  process.exit(1);
});
