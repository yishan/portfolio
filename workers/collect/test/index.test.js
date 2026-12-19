import test from 'node:test';
import assert from 'node:assert/strict';
import { timingSafeEqual as nodeTimingSafeEqual } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import worker from '../src/index.js';

function createMockDB({ kv = {}, runs = [], counts = {}, plays = [] } = {}) {
  return {
    prepare(sql) {
      return {
        bind(...args) {
          return {
            async first() {
              if (sql.includes('FROM kv')) {
                const key = args[0];
                return key in kv ? { value: kv[key] } : null;
              }
              return null;
            },
          };
        },
        async all() {
          if (sql.includes('FROM runs')) return { results: runs };
          if (sql.includes('FROM plays')) return { results: plays };
          return { results: [] };
        },
        async first() {
          if (sql.includes('AS plays')) {
            return { plays: 0, last_play: null, snapshots: 0, genres_pending: 0, ...counts };
          }
          return null;
        },
      };
    },
  };
}

test('public endpoints remain accessible without Authorization header', async () => {
  const env = {
    ADMIN_TOKEN: 'super-secret-token',
    DB: createMockDB({ kv: { 'listen.json': '{"plays":12}', 'read.json': '{"total_s":3600}' } }),
  };

  const health = await worker.fetch(new Request('http://localhost/health'), env);
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), { ok: true });

  const listen = await worker.fetch(new Request('http://localhost/listen.json'), env);
  assert.equal(listen.status, 200);
  assert.deepEqual(await listen.json(), { plays: 12 });

  const read = await worker.fetch(new Request('http://localhost/read.json'), env);
  assert.equal(read.status, 200);
  assert.deepEqual(await read.json(), { total_s: 3600 });
});

test('accepts valid bearer token on admin endpoints', async () => {
  const env = {
    ADMIN_TOKEN: 's3cr3t-admin-token',
    DB: createMockDB({
      runs: [{ at: '2026-12-19T00:00:00Z', task: 'hourly', ok: 1, note: '{}' }],
      counts: { plays: 42, last_play: '2026-12-19T00:00:00Z', snapshots: 3, genres_pending: 1 },
      plays: [{ played_at: '2026-12-19T00:00:00Z', track: '{"name":"Song"}', context_type: 'album' }],
    }),
  };
  const headers = { Authorization: 'Bearer s3cr3t-admin-token' };

  const statusRes = await worker.fetch(new Request('http://localhost/status', { headers }), env);
  assert.equal(statusRes.status, 200);
  const statusBody = await statusRes.json();
  assert.equal(statusBody.plays, 42);
  assert.equal(statusBody.runs.length, 1);

  const exportRes = await worker.fetch(new Request('http://localhost/export/plays.jsonl', { headers }), env);
  assert.equal(exportRes.status, 200);
  const exportText = await exportRes.text();
  assert.deepEqual(JSON.parse(exportText.trim()), {
    played_at: '2026-12-19T00:00:00Z',
    track: { name: 'Song' },
    context: { type: 'album' },
  });

  // Unknown task proves auth succeeded and reached the /run/ handler (400 instead of 404).
  const runRes = await worker.fetch(new Request('http://localhost/run/nonexistent', { method: 'POST', headers }), env);
  assert.equal(runRes.status, 400);
});

test('rejects missing, empty, or invalid Authorization headers with 404 JSON', async () => {
  const env = {
    ADMIN_TOKEN: 's3cr3t-admin-token',
    DB: createMockDB(),
  };

  const invalidHeaders = [
    {},
    { Authorization: '' },
    { Authorization: 'Bearer' },
    { Authorization: 'Bearer ' },
    { Authorization: 'Basic s3cr3t-admin-token' },
    { Authorization: 's3cr3t-admin-token' },
    { Authorization: 'Bearer wrong-token' },
    { Authorization: 'Bearer s3cr3t-admin-toke' },
    { Authorization: 'Bearer s3cr3t-admin-token-extra' },
    { Authorization: 'bearer s3cr3t-admin-token' },
  ];

  for (const headers of invalidHeaders) {
    const res = await worker.fetch(new Request('http://localhost/status', { headers }), env);
    assert.equal(res.status, 404, `expected 404 for headers=${JSON.stringify(headers)}`);
    assert.deepEqual(await res.json(), { error: 'not found' });
  }
});

test('rejects requests when ADMIN_TOKEN is unset, null, or empty', async () => {
  const envs = [
    { DB: createMockDB() },
    { ADMIN_TOKEN: undefined, DB: createMockDB() },
    { ADMIN_TOKEN: null, DB: createMockDB() },
    { ADMIN_TOKEN: '', DB: createMockDB() },
  ];

  const headersList = [
    {},
    { Authorization: '' },
    { Authorization: 'Bearer ' },
    { Authorization: 'Bearer undefined' },
    { Authorization: 'Bearer null' },
  ];

  for (const env of envs) {
    for (const headers of headersList) {
      const res = await worker.fetch(new Request('http://localhost/status', { headers }), env);
      assert.equal(res.status, 404);
      assert.deepEqual(await res.json(), { error: 'not found' });
    }
  }
});

test('delegates to crypto.subtle.timingSafeEqual when available (Cloudflare Workers runtime)', async () => {
  const original = crypto.subtle.timingSafeEqual;
  const calls = [];

  Object.defineProperty(crypto.subtle, 'timingSafeEqual', {
    configurable: true,
    writable: true,
    value(a, b) {
      calls.push({ aLen: a.byteLength, bLen: b.byteLength });
      return nodeTimingSafeEqual(new Uint8Array(a), new Uint8Array(b));
    },
  });

  try {
    const env = { ADMIN_TOKEN: 'worker-secret', DB: createMockDB() };

    const okRes = await worker.fetch(
      new Request('http://localhost/status', { headers: { Authorization: 'Bearer worker-secret' } }),
      env,
    );
    assert.equal(okRes.status, 200);

    const badRes = await worker.fetch(
      new Request('http://localhost/status', { headers: { Authorization: 'Bearer wrong-secret' } }),
      env,
    );
    assert.equal(badRes.status, 404);

    assert.equal(calls.length, 2);
    assert.deepEqual(calls[0], { aLen: 32, bLen: 32 });
    assert.deepEqual(calls[1], { aLen: 32, bLen: 32 });
  } finally {
    if (original === undefined) {
      delete crypto.subtle.timingSafeEqual;
    } else {
      Object.defineProperty(crypto.subtle, 'timingSafeEqual', {
        configurable: true,
        writable: true,
        value: original,
      });
    }
  }
});

test('early-mismatch and late-mismatch bearer tokens have indistinguishable timing', async () => {
  const secret = 'A'.repeat(262144);
  const earlyMismatch = 'Z' + 'A'.repeat(262143);
  const lateMismatch = 'A'.repeat(262143) + 'Z';
  const env = { ADMIN_TOKEN: secret, DB: createMockDB() };

  async function measure(token, iterations) {
    const start = performance.now();
    for (let i = 0; i < iterations; i++) {
      const res = await worker.fetch(
        new Request('http://localhost/status', { headers: { Authorization: 'Bearer ' + token } }),
        env,
      );
      assert.equal(res.status, 404);
    }
    return performance.now() - start;
  }

  // Warmup
  await measure(earlyMismatch, 10);
  await measure(lateMismatch, 10);

  const trials = 15;
  const iterationsPerTrial = 30;
  const earlyTimes = [];
  const lateTimes = [];

  for (let t = 0; t < trials; t++) {
    let earlyMs;
    let lateMs;
    if (t % 2 === 0) {
      earlyMs = await measure(earlyMismatch, iterationsPerTrial);
      lateMs = await measure(lateMismatch, iterationsPerTrial);
    } else {
      lateMs = await measure(lateMismatch, iterationsPerTrial);
      earlyMs = await measure(earlyMismatch, iterationsPerTrial);
    }
    earlyTimes.push(earlyMs);
    lateTimes.push(lateMs);
  }

  const median = (arr) => [...arr].sort((a, b) => a - b)[Math.floor(arr.length / 2)];
  const earlyMedian = median(earlyTimes);
  const lateMedian = median(lateTimes);
  const ratio = lateMedian / earlyMedian;

  // After SHA-256 + constant-time comparison, early and late mismatches should have
  // indistinguishable median durations (within normal noise margin around 1.0).
  assert.ok(
    ratio > 0.9 && ratio < 1.1,
    `Expected indistinguishable median durations, got early=${earlyMedian.toFixed(3)}ms late=${lateMedian.toFixed(3)}ms ratio=${ratio.toFixed(4)}`,
  );
});
