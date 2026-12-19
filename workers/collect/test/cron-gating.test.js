import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import worker, { createTasks } from '../src/index.js';
import { beijingDay } from '../src/db.js';

function makeListenPayload(until, plays = 42) {
  return {
    generated_at: '2026-12-19T00:00:00.000Z',
    since: '2026-12-01',
    until,
    plays,
    tracks: 20,
    artists: 10,
    sources: { playlist: plays },
    daily: [{ date: until, count: plays }],
    week: Array.from({ length: 7 }, () => Array(24).fill(0)),
    artist_plays: [],
    top: null,
    genres: null,
    trend: { dates: [until], artists: [] },
  };
}

describe('TASKS.hourly rebuild gating', () => {
  it('skips buildListen and kvSet when no plays or genres change on the same Beijing day', async () => {
    const today = '2026-12-19';
    const kv = new Map([['listen.json', JSON.stringify(makeListenPayload(today, 120))]]);
    let buildCalls = 0;
    let kvSetCalls = 0;

    const tasks = createTasks({
      fetchPlays: async () => ({ added: 0, gap: false }),
      lookupGenres: async () => ({ looked_up: 0, found: 0 }),
      buildListen: async () => {
        buildCalls++;
        return makeListenPayload(today, 120);
      },
      kvGet: async (_db, key) => kv.get(key) ?? null,
      kvSet: async (_db, key, val) => {
        kvSetCalls++;
        kv.set(key, val);
      },
      beijingDay: () => today,
    });

    const result = await tasks.hourly({ DB: {} });
    assert.equal(buildCalls, 0);
    assert.equal(kvSetCalls, 0);
    assert.equal(result.rebuilt, false);
    assert.equal(result.total_plays, 120);
  });

  it('skips buildListen when lookupGenres errors (found is undefined) and no plays added on same Beijing day', async () => {
    const today = '2026-12-19';
    const kv = new Map([['listen.json', JSON.stringify(makeListenPayload(today, 99))]]);
    let buildCalls = 0;

    const tasks = createTasks({
      fetchPlays: async () => ({ added: 0, gap: false }),
      lookupGenres: async () => {
        throw new Error('MusicBrainz 503');
      },
      buildListen: async () => {
        buildCalls++;
        return makeListenPayload(today, 99);
      },
      kvGet: async (_db, key) => kv.get(key) ?? null,
      kvSet: async () => {},
      beijingDay: () => today,
    });

    const result = await tasks.hourly({ DB: {} });
    assert.equal(buildCalls, 0);
    assert.equal(result.rebuilt, false);
    assert.deepEqual(result.genres, { error: 'MusicBrainz 503' });
    assert.equal(result.total_plays, 99);
  });

  it('rebuilds when new plays are added', async () => {
    const today = '2026-12-19';
    const kv = new Map([['listen.json', JSON.stringify(makeListenPayload(today, 120))]]);
    let buildCalls = 0;
    let kvSetCalls = 0;

    const tasks = createTasks({
      fetchPlays: async () => ({ added: 3, gap: false }),
      lookupGenres: async () => ({ looked_up: 0, found: 0 }),
      buildListen: async () => {
        buildCalls++;
        return makeListenPayload(today, 123);
      },
      kvGet: async (_db, key) => kv.get(key) ?? null,
      kvSet: async (_db, key, val) => {
        kvSetCalls++;
        kv.set(key, val);
      },
      beijingDay: () => today,
    });

    const result = await tasks.hourly({ DB: {} });
    assert.equal(buildCalls, 1);
    assert.equal(kvSetCalls, 1);
    assert.equal(result.rebuilt, true);
    assert.equal(result.total_plays, 123);
  });

  it('rebuilds when new genres are found', async () => {
    const today = '2026-12-19';
    const kv = new Map([['listen.json', JSON.stringify(makeListenPayload(today, 120))]]);
    let buildCalls = 0;

    const tasks = createTasks({
      fetchPlays: async () => ({ added: 0, gap: false }),
      lookupGenres: async () => ({ looked_up: 2, found: 1 }),
      buildListen: async () => {
        buildCalls++;
        return makeListenPayload(today, 120);
      },
      kvGet: async (_db, key) => kv.get(key) ?? null,
      kvSet: async (_db, key, val) => kv.set(key, val),
      beijingDay: () => today,
    });

    const result = await tasks.hourly({ DB: {} });
    assert.equal(buildCalls, 1);
    assert.equal(result.rebuilt, true);
  });

  it('rebuilds when listen.json is missing from kv', async () => {
    const today = '2026-12-19';
    const kv = new Map();
    let buildCalls = 0;

    const tasks = createTasks({
      fetchPlays: async () => ({ added: 0, gap: false }),
      lookupGenres: async () => ({ looked_up: 0, found: 0 }),
      buildListen: async () => {
        buildCalls++;
        return makeListenPayload(today, 50);
      },
      kvGet: async (_db, key) => kv.get(key) ?? null,
      kvSet: async (_db, key, val) => kv.set(key, val),
      beijingDay: () => today,
    });

    const result = await tasks.hourly({ DB: {} });
    assert.equal(buildCalls, 1);
    assert.equal(result.rebuilt, true);
    assert.ok(kv.has('listen.json'));
  });

  it('rebuilds when Beijing date rolls over', async () => {
    const kv = new Map([['listen.json', JSON.stringify(makeListenPayload('2026-12-18', 120))]]);
    let buildCalls = 0;

    const tasks = createTasks({
      fetchPlays: async () => ({ added: 0, gap: false }),
      lookupGenres: async () => ({ looked_up: 0, found: 0 }),
      buildListen: async () => {
        buildCalls++;
        return makeListenPayload('2026-12-19', 120);
      },
      kvGet: async (_db, key) => kv.get(key) ?? null,
      kvSet: async (_db, key, val) => kv.set(key, val),
      beijingDay: () => '2026-12-19',
    });

    const result = await tasks.hourly({ DB: {} });
    assert.equal(buildCalls, 1);
    assert.equal(result.rebuilt, true);
    assert.equal(JSON.parse(kv.get('listen.json')).until, '2026-12-19');
  });
});

describe("TASKS['spotify-daily'] rebuild gating", () => {
  it('skips buildListen when snap.saved is false and cached listen.json is current for today', async () => {
    const today = '2026-12-19';
    const kv = new Map([['listen.json', JSON.stringify(makeListenPayload(today, 120))]]);
    let buildCalls = 0;
    let kvSetCalls = 0;

    const tasks = createTasks({
      snapshotTop: async () => ({ date: today, saved: false }),
      buildListen: async () => {
        buildCalls++;
        return makeListenPayload(today, 120);
      },
      kvGet: async (_db, key) => kv.get(key) ?? null,
      kvSet: async (_db, key, val) => {
        kvSetCalls++;
        kv.set(key, val);
      },
      beijingDay: () => today,
    });

    const result = await tasks['spotify-daily']({ DB: {} });
    assert.equal(buildCalls, 0);
    assert.equal(kvSetCalls, 0);
    assert.equal(result.rebuilt, false);
    assert.equal(result.plays, 120);
    assert.equal(result.days, 1);
    assert.equal(result.snapshots, 1);
  });

  it('rebuilds when snap.saved is true', async () => {
    const today = '2026-12-19';
    const kv = new Map([['listen.json', JSON.stringify(makeListenPayload(today, 120))]]);
    let buildCalls = 0;

    const tasks = createTasks({
      snapshotTop: async () => ({ date: today, saved: true }),
      buildListen: async () => {
        buildCalls++;
        return makeListenPayload(today, 120);
      },
      kvGet: async (_db, key) => kv.get(key) ?? null,
      kvSet: async (_db, key, val) => kv.set(key, val),
      beijingDay: () => today,
    });

    const result = await tasks['spotify-daily']({ DB: {} });
    assert.equal(buildCalls, 1);
    assert.equal(result.rebuilt, true);
  });

  it('rebuilds when snap.saved is false but listen.json is missing', async () => {
    const today = '2026-12-19';
    const kv = new Map();
    let buildCalls = 0;

    const tasks = createTasks({
      snapshotTop: async () => ({ date: today, saved: false }),
      buildListen: async () => {
        buildCalls++;
        return makeListenPayload(today, 120);
      },
      kvGet: async (_db, key) => kv.get(key) ?? null,
      kvSet: async (_db, key, val) => kv.set(key, val),
      beijingDay: () => today,
    });

    const result = await tasks['spotify-daily']({ DB: {} });
    assert.equal(buildCalls, 1);
    assert.equal(result.rebuilt, true);
  });

  it('rebuilds when snap.saved is false but Beijing date rolled over', async () => {
    const kv = new Map([['listen.json', JSON.stringify(makeListenPayload('2026-12-18', 120))]]);
    let buildCalls = 0;

    const tasks = createTasks({
      snapshotTop: async () => ({ date: '2026-12-19', saved: false }),
      buildListen: async () => {
        buildCalls++;
        return makeListenPayload('2026-12-19', 120);
      },
      kvGet: async (_db, key) => kv.get(key) ?? null,
      kvSet: async (_db, key, val) => kv.set(key, val),
      beijingDay: () => '2026-12-19',
    });

    const result = await tasks['spotify-daily']({ DB: {} });
    assert.equal(buildCalls, 1);
    assert.equal(result.rebuilt, true);
  });
});

describe('worker /run/hourly logs skipped rebuild in runs', () => {
  it('preserves cached listen.json and records rebuilt: false in runs', async () => {
    const today = beijingDay();
    const cachedJson = JSON.stringify(makeListenPayload(today, 77));
    const kv = new Map([['listen.json', cachedJson]]);
    const runs = [];
    let kvWrites = 0;

    const mockDb = {
      prepare(sql) {
        return {
          args: [],
          bind(...args) {
            this.args = args;
            return this;
          },
          async first() {
            if (sql.includes('FROM kv')) {
              const key = this.args[0];
              return kv.has(key) ? { value: kv.get(key) } : null;
            }
            return null;
          },
          async all() {
            if (sql.includes('FROM genres')) return { results: [] };
            return { results: [] };
          },
          async run() {
            if (sql.includes('INSERT INTO kv')) {
              kvWrites++;
              kv.set(this.args[0], this.args[1]);
            } else if (sql.includes('INSERT INTO runs')) {
              runs.push({ at: this.args[0], task: this.args[1], ok: this.args[2], note: this.args[3] });
            }
            return { success: true };
          },
        };
      },
      async batch(stmts) {
        for (const s of stmts) await s.run();
        return [];
      },
    };

    const origFetch = globalThis.fetch;
    globalThis.fetch = async (url) => {
      const s = String(url);
      if (s.includes('accounts.spotify.com/api/token')) {
        return new Response(JSON.stringify({ access_token: 'tok' }), { status: 200 });
      }
      if (s.includes('/me/player/recently-played')) {
        return new Response(JSON.stringify({ items: [] }), { status: 200 });
      }
      throw new Error(`unexpected fetch: ${s}`);
    };

    try {
      const env = {
        ADMIN_TOKEN: 'test-admin',
        SPOTIFY_CLIENT_ID: 'cid',
        SPOTIFY_CLIENT_SECRET: 'csec',
        SPOTIFY_REFRESH_TOKEN: 'rtok',
        DB: mockDb,
      };
      const res = await worker.fetch(
        new Request('https://worker.test/run/hourly', {
          method: 'POST',
          headers: { Authorization: 'Bearer test-admin' },
        }),
        env,
      );
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(body.ok, true);
      assert.equal(body.result.rebuilt, false);
      assert.equal(body.result.total_plays, 77);
      assert.equal(kvWrites, 0);
      assert.equal(kv.get('listen.json'), cachedJson);
      assert.equal(runs.length, 1);
      assert.equal(runs[0].task, 'hourly');
      assert.equal(runs[0].ok, 1);
      assert.equal(JSON.parse(runs[0].note).rebuilt, false);
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});
