/**
 * ShieldAPI — Deep Performance & Architecture Benchmark Suite
 *
 * Measures:
 *  - Section A (Req #2): Sliding Window Lua Script under concurrent load (50 -> 1000 simultaneous requests)
 *  - Section B (Req #3): Redis Connection Pooling (persistent pooled client vs unpooled per-request client)
 *  - Section C (Req #4): MongoDB ESR Compound Index executionStats (Before COLLSCAN vs After IXSCAN on 20,000 docs)
 *  - Section D (Req #5): Max sustainable requests/sec across stepped concurrency levels before degradation
 *
 * Usage:
 *   node scripts/deep-benchmark.js
 */

const http = require('http');
const crypto = require('crypto');
const express = require('express');
const helmet = require('helmet');
const IORedis = require('ioredis');
const mongoose = require('mongoose');

const requestIdMiddleware = require('../src/middleware/requestId');
const errorHandler = require('../src/middleware/errorHandler');
const healthRoutes = require('../src/routes/health.routes');
const { identifyClient } = require('../src/middleware/identifyClient');
const { createRateLimitMiddleware } = require('../src/middleware/rateLimit');
const { createUpstreamProxy } = require('../src/proxy/upstreamProxy');
const { createMockUpstreamApp } = require('../src/upstream/mockUpstream');
const rateLimiterService = require('../src/services/rateLimiter.service');
const redisClient = require('../src/infrastructure/redis/redisClient');
const mongoClient = require('../src/infrastructure/mongo/mongoClient');
const AuditLog = require('../src/infrastructure/mongo/AuditLog.model');
const { getQueue } = require('../src/infrastructure/queue/auditQueue');
const { config } = require('../src/config/env');

function calcStats(values) {
  if (!values.length) return { min: 0, mean: 0, p50: 0, p95: 0, p99: 0, max: 0 };
  const sorted = [...values].sort((a, b) => a - b);
  const sum = sorted.reduce((a, b) => a + b, 0);
  const idx = (p) => Math.min(sorted.length - 1, Math.floor(sorted.length * p));
  return {
    min: Number(sorted[0].toFixed(2)),
    mean: Number((sum / sorted.length).toFixed(2)),
    p50: Number(sorted[idx(0.50)].toFixed(2)),
    p95: Number(sorted[idx(0.95)].toFixed(2)),
    p99: Number(sorted[idx(0.99)].toFixed(2)),
    max: Number(sorted[sorted.length - 1].toFixed(2))
  };
}

function makeHttpGet(agent, url, headers = {}) {
  return new Promise((resolve) => {
    const parsed = new URL(url);
    const start = process.hrtime.bigint();
    const req = http.request(
      {
        hostname: parsed.hostname,
        port: parsed.port,
        path: parsed.pathname + parsed.search,
        method: 'GET',
        agent,
        headers: { connection: 'keep-alive', ...headers }
      },
      (res) => {
        res.on('data', () => {});
        res.on('end', () => {
          const durationMs = Number(process.hrtime.bigint() - start) / 1e6;
          resolve({ statusCode: res.statusCode, durationMs });
        });
      }
    );
    req.setTimeout(10000, () => {
      req.destroy(new Error('Client socket timeout'));
    });
    req.on('error', (err) => {
      const durationMs = Number(process.hrtime.bigint() - start) / 1e6;
      resolve({ statusCode: 0, error: err.message, durationMs });
    });
    req.end();
  });
}

// ============================================================================
// Section A: Sliding Window Lua Script Under Concurrent Load
// ============================================================================
async function benchmarkLuaConcurrency() {
  console.log('\n======================================================================');
  console.log(' [2/5] Sliding Window Lua Script Concurrency & Race Condition Test');
  console.log('======================================================================');

  const tiers = [
    { total: 50, limit: 10 },
    { total: 100, limit: 25 },
    { total: 250, limit: 50 },
    { total: 500, limit: 100 },
    { total: 1000, limit: 200 }
  ];

  const client = await redisClient.connect();
  const results = [];

  for (const tier of tiers) {
    const testKey = `shieldapi:bench:lua:${crypto.randomUUID()}`;
    const windowMs = 60000;
    const durations = [];

    const startAll = process.hrtime.bigint();
    const promises = Array.from({ length: tier.total }, async () => {
      const t0 = process.hrtime.bigint();
      const res = await rateLimiterService.checkLimit(
        testKey,
        windowMs,
        tier.limit,
        crypto.randomUUID()
      );
      durations.push(Number(process.hrtime.bigint() - t0) / 1e6);
      return res.allowed;
    });

    const outcomes = await Promise.all(promises);
    const totalMs = Number(process.hrtime.bigint() - startAll) / 1e6;

    const allowed = outcomes.filter(Boolean).length;
    const denied = outcomes.length - allowed;
    const raceFree = allowed === tier.limit && denied === tier.total - tier.limit;
    const stats = calcStats(durations);
    const rps = Number(((tier.total / totalMs) * 1000).toFixed(1));

    await client.del(testKey);

    results.push({
      'Concurrent Reqs': tier.total,
      'Quota Limit': tier.limit,
      'Allowed': allowed,
      'Denied': denied,
      'Race-Free': raceFree ? 'PASS' : 'FAIL',
      'Total (ms)': Number(totalMs.toFixed(1)),
      'Throughput (req/s)': rps,
      'p50 (ms)': stats.p50,
      'p95 (ms)': stats.p95,
      'p99 (ms)': stats.p99
    });
  }

  console.table(results);
  return results;
}

// ============================================================================
// Section B: Redis Connection Pooling Impact (Pooled vs Unpooled)
// ============================================================================
async function benchmarkRedisPooling() {
  console.log('\n======================================================================');
  console.log(' [3/5] Redis Connection Pooling Benchmark (Pooled vs Unpooled)');
  console.log('======================================================================');

  const ITERATIONS = 100;
  const windowMs = 60000;
  const limit = 1000;

  // 1. Pooled (persistent shared ioredis client)
  const pooledClient = await redisClient.connect();
  const pooledKey = `shieldapi:bench:pool:yes:${crypto.randomUUID()}`;
  // Warm up 1 request so Lua EVALSHA script is cached on Redis
  await rateLimiterService.checkLimit(pooledKey, windowMs, limit, crypto.randomUUID());

  const pooledLatencies = [];
  const tPoolStart = process.hrtime.bigint();
  for (let i = 0; i < ITERATIONS; i++) {
    const t0 = process.hrtime.bigint();
    await rateLimiterService.checkLimit(pooledKey, windowMs, limit, crypto.randomUUID());
    pooledLatencies.push(Number(process.hrtime.bigint() - t0) / 1e6);
  }
  const poolTotalMs = Number(process.hrtime.bigint() - tPoolStart) / 1e6;
  await pooledClient.del(pooledKey);

  // 2. Unpooled (new TCP + Redis connection per request)
  const unpooledKey = `shieldapi:bench:pool:no:${crypto.randomUUID()}`;
  const unpooledLatencies = [];
  const tUnpoolStart = process.hrtime.bigint();
  for (let i = 0; i < ITERATIONS; i++) {
    const t0 = process.hrtime.bigint();
    const freshClient = new IORedis(config.REDIS_URL, {
      lazyConnect: true,
      enableReadyCheck: true
    });
    freshClient.defineCommand('slidingWindowRateLimit', {
      numberOfKeys: 1,
      lua: rateLimiterService.LUA_SCRIPT
    });
    await freshClient.connect();
    await freshClient.slidingWindowRateLimit(unpooledKey, windowMs, limit, crypto.randomUUID());
    await freshClient.quit();
    unpooledLatencies.push(Number(process.hrtime.bigint() - t0) / 1e6);
  }
  const unpoolTotalMs = Number(process.hrtime.bigint() - tUnpoolStart) / 1e6;
  await pooledClient.del(unpooledKey);

  const pooledStats = calcStats(pooledLatencies);
  const unpooledStats = calcStats(unpooledLatencies);
  const pooledRps = Number(((ITERATIONS / poolTotalMs) * 1000).toFixed(1));
  const unpooledRps = Number(((ITERATIONS / unpoolTotalMs) * 1000).toFixed(1));
  const latencyReductionPct = Number((((unpooledStats.p50 - pooledStats.p50) / unpooledStats.p50) * 100).toFixed(1));
  const speedupFactor = Number((unpooledStats.mean / pooledStats.mean).toFixed(1));

  console.table([
    {
      Mode: 'Without Connection Pooling (Fresh TCP/Redis per req)',
      Iterations: ITERATIONS,
      'Mean (ms)': unpooledStats.mean,
      'p50 (ms)': unpooledStats.p50,
      'p95 (ms)': unpooledStats.p95,
      'p99 (ms)': unpooledStats.p99,
      'Throughput (req/s)': unpooledRps
    },
    {
      Mode: 'With Connection Pooling (Persistent shared ioredis)',
      Iterations: ITERATIONS,
      'Mean (ms)': pooledStats.mean,
      'p50 (ms)': pooledStats.p50,
      'p95 (ms)': pooledStats.p95,
      'p99 (ms)': pooledStats.p99,
      'Throughput (req/s)': pooledRps
    }
  ]);

  console.log(`  => Latency Reduction (p50): ${latencyReductionPct}% faster (${speedupFactor}x mean speedup)`);
  return { pooledStats, unpooledStats, pooledRps, unpooledRps, latencyReductionPct, speedupFactor };
}

// ============================================================================
// Section C: MongoDB ESR Compound Index executionStats (Before vs After)
// ============================================================================
async function benchmarkMongoESR() {
  console.log('\n======================================================================');
  console.log(' [4/5] MongoDB ESR Compound Index Query Analysis (20,000 Documents)');
  console.log('======================================================================');

  await mongoClient.connect();
  await AuditLog.init();

  const SEED_COUNT = 20000;
  const prefix = `esr_bench_${Date.now()}`;
  const digests = Array.from({ length: 50 }, (_, i) =>
    crypto.createHash('sha256').update(`${prefix}_client_${i}`).digest('hex')
  );
  const targetDigest = digests[0];
  const now = Date.now();

  console.log(`  Seeding ${SEED_COUNT} AuditLog documents across 50 clients and 7 days...`);
  const docs = [];
  for (let i = 0; i < SEED_COUNT; i++) {
    const ageMs = (i / SEED_COUNT) * 7 * 24 * 60 * 60 * 1000;
    docs.push({
      eventId: `${prefix}_${i}`,
      occurredAt: new Date(now - ageMs),
      route: '/gateway/v1/catalog',
      method: 'GET',
      policyId: 'default',
      identityType: 'api-key',
      identityDigest: digests[i % digests.length],
      decision: 'RATE_LIMITED',
      requestId: crypto.randomUUID(),
      limit: 5,
      windowMs: 60000,
      retryAfterMs: 45000,
      expireAt: new Date(now + 30 * 86400000)
    });
  }
  await AuditLog.insertMany(docs, { ordered: false });

  const cutoff = new Date(now - 24 * 60 * 60 * 1000);
  // ESR Query: Equality (identityDigest), Sort (occurredAt: -1), Range (occurredAt >= cutoff)
  const filter = {
    identityDigest: targetDigest,
    occurredAt: { $gte: cutoff }
  };

  function parseExplain(res) {
    const stats = res.executionStats;
    let indexUsed = 'NONE (COLLSCAN)';
    let scanStage = stats.executionStages.stage;

    function walk(stage) {
      if (!stage) return;
      if (stage.stage === 'IXSCAN') {
        indexUsed = stage.indexName;
        scanStage = 'IXSCAN';
        return;
      }
      if (stage.inputStage) walk(stage.inputStage);
      if (stage.inputStages) stage.inputStages.forEach(walk);
    }
    walk(stats.executionStages);

    return {
      indexUsed,
      topStage: stats.executionStages.stage,
      scanStage,
      nReturned: stats.nReturned,
      totalKeysExamined: stats.totalKeysExamined,
      totalDocsExamined: stats.totalDocsExamined,
      executionTimeMillis: stats.executionTimeMillis
    };
  }

  // Before: Forced Collection Scan (no index)
  const beforeExplain = await AuditLog.find(filter)
    .sort({ occurredAt: -1 })
    .hint({ $natural: 1 })
    .explain('executionStats');
  const before = parseExplain(beforeExplain);

  // After: ESR Compound Index { identityDigest: 1, occurredAt: -1 }
  const afterExplain = await AuditLog.find(filter)
    .sort({ occurredAt: -1 })
    .explain('executionStats');
  const after = parseExplain(afterExplain);

  console.log('  Cleaning up 20,000 seeded documents...');
  await AuditLog.deleteMany({ eventId: new RegExp(`^${prefix}_`) });

  console.table([
    {
      Scenario: 'BEFORE (Unindexed COLLSCAN)',
      Index: before.indexUsed,
      Stage: before.topStage,
      nReturned: before.nReturned,
      totalKeysExamined: before.totalKeysExamined,
      totalDocsExamined: before.totalDocsExamined,
      'execTime (ms)': before.executionTimeMillis
    },
    {
      Scenario: 'AFTER (ESR Compound IXSCAN)',
      Index: after.indexUsed,
      Stage: `${after.topStage} (${after.scanStage})`,
      nReturned: after.nReturned,
      totalKeysExamined: after.totalKeysExamined,
      totalDocsExamined: after.totalDocsExamined,
      'execTime (ms)': after.executionTimeMillis
    }
  ]);

  const docsReduction = Number((before.totalDocsExamined / Math.max(1, after.totalDocsExamined)).toFixed(1));
  console.log(`  => Examined Docs Reduction: ${before.totalDocsExamined} -> ${after.totalDocsExamined} (${docsReduction}x fewer docs scanned)`);
  return { before, after, docsReduction };
}

// ============================================================================
// Section D: Max Sustainable Requests/Sec Before Degradation (Stepped Ramp)
// ============================================================================
async function benchmarkMaxRPS() {
  console.log('\n======================================================================');
  console.log(' [5/5] Max Sustainable Gateway Throughput Ramp Test');
  console.log('======================================================================');

  const mockUpstream = createMockUpstreamApp();
  const upstreamServer = await new Promise((r) => {
    const s = mockUpstream.listen(0, '127.0.0.1', () => r(s));
  });
  const upstreamUrl = `http://127.0.0.1:${upstreamServer.address().port}`;

  const gatewayApp = express();
  gatewayApp.use(helmet());
  gatewayApp.use(requestIdMiddleware);
  gatewayApp.use(express.json({ limit: '100kb' }));
  gatewayApp.use('/health', healthRoutes);
  gatewayApp.use(
    '/gateway/v1',
    identifyClient,
    createRateLimitMiddleware({
      policy: {
        id: 'ramp-bench',
        windowMs: 60000,
        maxRequests: 100000, // Keep traffic flowing through full Lua + proxy path
        failMode: 'closed'
      },
      keyPrefix: `shieldapi:bench:ramp:${Date.now()}`
    }),
    createUpstreamProxy({ target: upstreamUrl })
  );
  gatewayApp.use(errorHandler);

  const gatewayServer = await new Promise((r) => {
    const s = gatewayApp.listen(0, '127.0.0.1', () => r(s));
  });
  const gatewayUrl = `http://127.0.0.1:${gatewayServer.address().port}/gateway/v1/catalog`;

  const concurrencySteps = [10, 25, 50, 100, 150, 200, 300];
  const DURATION_MS = 4000; // 4 seconds sustained per step
  const stepResults = [];

  for (const conc of concurrencySteps) {
    const agent = new http.Agent({ keepAlive: true, maxSockets: conc });
    const latencies = [];
    let okCount = 0;
    let errCount = 0;
    let running = true;

    const timer = setTimeout(() => {
      running = false;
    }, DURATION_MS);

    const tStart = process.hrtime.bigint();
    let idx = 0;

    async function worker() {
      while (running) {
        const key = `ramp-client-${(idx++) % 500}`;
        const res = await makeHttpGet(agent, gatewayUrl, { 'x-api-key': key });
        latencies.push(res.durationMs);
        if (res.statusCode === 200) okCount++;
        else errCount++;
      }
    }

    await Promise.all(Array.from({ length: conc }, () => worker()));
    clearTimeout(timer);
    const actualSec = Number(process.hrtime.bigint() - tStart) / 1e9;
    agent.destroy();

    const stats = calcStats(latencies);
    const total = okCount + errCount;
    const rps = Number((total / actualSec).toFixed(1));
    const errRatePct = Number(((errCount / Math.max(1, total)) * 100).toFixed(2));

    stepResults.push({
      Concurrency: conc,
      'Total Reqs': total,
      'OK (200)': okCount,
      Errors: errCount,
      'Err %': errRatePct,
      'Throughput (req/s)': rps,
      'p50 (ms)': stats.p50,
      'p95 (ms)': stats.p95,
      'p99 (ms)': stats.p99
    });
  }

  await new Promise((r) => gatewayServer.close(r));
  await new Promise((r) => upstreamServer.close(r));

  console.table(stepResults);
  return stepResults;
}

async function main() {
  // Suppress request logs during pure performance benchmarking so stdout doesn't throttle Node
  process.env.NODE_ENV = 'test';

  await benchmarkLuaConcurrency();
  await benchmarkRedisPooling();
  await benchmarkMongoESR();
  await benchmarkMaxRPS();

  const queue = getQueue();
  await queue.obliterate({ force: true }).catch(() => {});
  await queue.close().catch(() => {});
  await redisClient.disconnect();
  await mongoClient.disconnect();
}

main()
  .then(() => {
    console.log('\nDeep benchmark suite completed.');
    process.exit(0);
  })
  .catch((err) => {
    console.error('\nDeep benchmark failed:', err);
    process.exit(1);
  });
