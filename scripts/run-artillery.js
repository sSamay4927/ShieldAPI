/**
 * Runs Artillery load test against a clean, self-contained ShieldAPI Gateway + Mock Upstream instance.
 *
 * Usage:
 *   node scripts/run-artillery.js
 */

const { spawn } = require('child_process');
const express = require('express');
const helmet = require('helmet');

const requestIdMiddleware = require('../src/middleware/requestId');
const errorHandler = require('../src/middleware/errorHandler');
const healthRoutes = require('../src/routes/health.routes');
const { identifyClient } = require('../src/middleware/identifyClient');
const { createRateLimitMiddleware } = require('../src/middleware/rateLimit');
const { createUpstreamProxy } = require('../src/proxy/upstreamProxy');
const { createMockUpstreamApp } = require('../src/upstream/mockUpstream');
const redisClient = require('../src/infrastructure/redis/redisClient');
const { getQueue } = require('../src/infrastructure/queue/auditQueue');

async function main() {
  process.env.NODE_ENV = 'test';

  await redisClient.connect();

  const mockUpstream = createMockUpstreamApp();
  const upstreamServer = await new Promise((r) => {
    const s = mockUpstream.listen(4001, '127.0.0.1', () => r(s));
  });
  const upstreamUrl = 'http://127.0.0.1:4001';

  const app = express();
  app.use(helmet());
  app.use(requestIdMiddleware);
  app.use(express.json({ limit: '100kb' }));
  app.use('/health', healthRoutes);
  app.use(
    '/gateway/v1',
    identifyClient,
    createRateLimitMiddleware({
      policy: {
        id: 'artillery-bench',
        windowMs: 60000,
        maxRequests: 100000,
        failMode: 'closed'
      },
      keyPrefix: `shieldapi:bench:artillery:${Date.now()}`
    }),
    createUpstreamProxy({ target: upstreamUrl })
  );
  app.use(errorHandler);

  const gatewayServer = await new Promise((r) => {
    const s = app.listen(3000, '127.0.0.1', () => r(s));
  });

  console.log('[Artillery Runner] Gateway listening on http://127.0.0.1:3000 (upstream: http://127.0.0.1:4001)');

  const artilleryBin = process.platform === 'win32'
    ? 'node_modules\\.bin\\artillery.cmd'
    : 'node_modules/.bin/artillery';

  const exitCode = await new Promise((resolve) => {
    const child = spawn(artilleryBin, ['run', 'scripts/artillery-load.yml'], {
      stdio: 'inherit',
      shell: true
    });
    child.on('close', (code) => resolve(code || 0));
  });

  await new Promise((r) => gatewayServer.close(r));
  await new Promise((r) => upstreamServer.close(r));
  const queue = getQueue();
  await queue.obliterate({ force: true }).catch(() => {});
  await queue.close().catch(() => {});
  await redisClient.disconnect();

  process.exit(exitCode);
}

main().catch((err) => {
  console.error('[Artillery Runner] Fatal error:', err);
  process.exit(1);
});
