import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { buildListen } from '../src/listen.js';
import { insertPlay, snapshotRows } from '../src/spotify.js';
import { beijingDay } from '../src/db.js';
import worker, { TASKS } from '../src/index.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SCHEMA_SQL = fs.readFileSync(path.join(__dirname, '..', 'schema.sql'), 'utf8');

const BASELINE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS plays (
  played_at TEXT NOT NULL,
  track_id TEXT NOT NULL,
  track TEXT NOT NULL,
  context_type TEXT,
  PRIMARY KEY (played_at, track_id)
);
CREATE TABLE IF NOT EXISTS snapshots (date TEXT PRIMARY KEY, data TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS ranks (date TEXT NOT NULL, artist_id TEXT NOT NULL, rank INTEGER NOT NULL, PRIMARY KEY (date, artist_id));
CREATE TABLE IF NOT EXISTS genres (artist_id TEXT PRIMARY KEY, name TEXT NOT NULL, isrc TEXT, mbid TEXT, via TEXT, genres TEXT, checked TEXT);
CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS runs (at TEXT NOT NULL, task TEXT NOT NULL, ok INTEGER NOT NULL, note TEXT);
`;

/**
 * Minimal Cloudflare D1 shim backed by node:sqlite DatabaseSync.
 * Records every prepared SQL statement and its bound arguments for EXPLAIN QUERY PLAN verification.
 */
function createSqliteD1(sqlite) {
  const executed = [];

  function makeStmt(sql, boundArgs = []) {
    return {
      sql,
      boundArgs,
      bind(...args) {
        return makeStmt(sql, args);
      },
      async all() {
        executed.push({ sql, args: boundArgs });
        const rows = sqlite.prepare(sql).all(...boundArgs);
        return { results: rows.map((r) => ({ ...r })), meta: { changes: 0 } };
      },
      async first(col) {
        executed.push({ sql, args: boundArgs });
        const row = sqlite.prepare(sql).get(...boundArgs);
        if (!row) return null;
        return col ? row[col] : { ...row };
      },
      async run() {
        executed.push({ sql, args: boundArgs });
        const info = sqlite.prepare(sql).run(...boundArgs);
        return { success: true, meta: { changes: Number(info.changes ?? 0) } };
      },
    };
  }

  return {
    sqlite,
    executed,
    prepare(sql) {
      return makeStmt(sql);
    },
    async batch(stmts) {
      const out = [];
      for (const s of stmts) {
        if (/^\s*SELECT\b/i.test(s.sql)) {
          out.push(await s.all());
        } else {
          out.push(await s.run());
        }
      }
      return out;
    },
  };
}

/**
 * Baseline buildListen queries (pre-migration json_each implementation) for parity comparison.
 */
async function buildListenBaseline(db) {
  const BJ = "'+8 hours'";
  const [totals, artistCount, days, week, artistPlays, sources, latestRow, dates] = await db.batch([
    db.prepare('SELECT count(*) AS plays, count(DISTINCT track_id) AS tracks FROM plays'),
    db.prepare("SELECT count(DISTINCT json_extract(a.value, '$.id')) AS n FROM plays, json_each(plays.track, '$.artists') AS a"),
    db.prepare(`SELECT date(played_at, ${BJ}) AS d, count(*) AS c FROM plays GROUP BY d ORDER BY d`),
    db.prepare(
      `SELECT (CAST(strftime('%w', played_at, ${BJ}) AS INTEGER) + 6) % 7 AS w, CAST(strftime('%H', played_at, ${BJ}) AS INTEGER) AS h, count(*) AS c FROM plays GROUP BY w, h`,
    ),
    db.prepare(
      // Note: json_each exposes a built-in `id` column (JSON byte offset), so group explicitly by the extracted artist id.
      "SELECT json_extract(a.value, '$.id') AS id, json_extract(a.value, '$.name') AS name, count(*) AS count FROM plays, json_each(plays.track, '$.artists') AS a GROUP BY json_extract(a.value, '$.id') ORDER BY count DESC, name LIMIT 15",
    ),
    db.prepare("SELECT coalesce(context_type, 'direct') AS k, count(*) AS c FROM plays GROUP BY k"),
    db.prepare('SELECT date, data FROM snapshots ORDER BY date DESC LIMIT 1'),
    db.prepare('SELECT date FROM snapshots ORDER BY date'),
  ]);

  const byDay = new Map(days.results.map((r) => [r.d, r.c]));
  const today = beijingDay();
  const daily = [];
  if (days.results.length) {
    for (let d = new Date(`${days.results[0].d}T00:00:00Z`); d.toISOString().slice(0, 10) <= today; d.setUTCDate(d.getUTCDate() + 1)) {
      const k = d.toISOString().slice(0, 10);
      daily.push({ date: k, count: byDay.get(k) ?? 0 });
    }
  }
  const weekGrid = Array.from({ length: 7 }, () => Array(24).fill(0));
  for (const r of week.results) weekGrid[r.w][r.h] = r.c;

  const latest = latestRow.results[0] && JSON.parse(latestRow.results[0].data);
  const TERMS = ['short_term', 'medium_term', 'long_term'];
  const top = latest && {
    artists: Object.fromEntries(TERMS.map((t) => [t, latest.artists[t].map(({ rank, id, name }) => ({ rank, id, name }))])),
    tracks: Object.fromEntries(
      TERMS.map((t) => [
        t,
        latest.tracks[t].map((x) => ({
          rank: x.rank,
          id: x.id,
          name: x.name,
          artists: x.artists.map((a) => a.name),
          year: x.release_date ? Number(x.release_date.slice(0, 4)) : null,
          cc: x.isrc ? x.isrc.slice(0, 2).toUpperCase() : null,
        })),
      ]),
    ),
  };

  const trendDates = dates.results.map((r) => r.date);
  const trendArtists = latest ? latest.artists.short_term.slice(0, 10) : [];
  const trend = { dates: trendDates, artists: [] };
  if (trendArtists.length) {
    const ids = trendArtists.map((a) => a.id);
    const { results } = await db
      .prepare(`SELECT date, artist_id, rank FROM ranks WHERE artist_id IN (${ids.map(() => '?').join(',')})`)
      .bind(...ids)
      .all();
    const rank = new Map(results.map((r) => [`${r.date}|${r.artist_id}`, r.rank]));
    trend.artists = trendArtists.map((a) => ({ id: a.id, name: a.name, ranks: trendDates.map((d) => rank.get(`${d}|${a.id}`) ?? null) }));
  }

  return {
    since: daily[0]?.date ?? null,
    until: today,
    plays: totals.results[0].plays,
    tracks: totals.results[0].tracks,
    artists: artistCount.results[0].n,
    sources: Object.fromEntries(sources.results.map((r) => [r.k, r.c])),
    daily,
    week: weekGrid,
    artist_plays: artistPlays.results,
    top,
    trend,
  };
}

function makeSyntheticData() {
  const today = beijingDay();
  const baseDate = new Date(`${today}T00:00:00Z`);
  const isoDay = (offsetDays) => {
    const d = new Date(baseDate);
    d.setUTCDate(d.getUTCDate() + offsetDays);
    return d.toISOString().slice(0, 10);
  };

  const dayMinus3 = isoDay(-3);
  const dayMinus2 = isoDay(-2);

  // Include multi-artist tracks, duplicate inserts, null context_type, tie-breaking, and Beijing midnight rollovers.
  const plays = [
    // 15:59:59Z = 23:59:59 Beijing time (dayMinus3)
    {
      played_at: `${dayMinus3}T15:59:59.000Z`,
      track: { id: 't1', name: 'Collab One', artists: [{ id: 'a1', name: 'Alpha' }, { id: 'a2', name: 'Beta' }] },
      context: { type: 'playlist' },
    },
    // Exact duplicate of the above play (must be ignored by INSERT OR IGNORE and not double-count in play_artists)
    {
      played_at: `${dayMinus3}T15:59:59.000Z`,
      track: { id: 't1', name: 'Collab One', artists: [{ id: 'a1', name: 'Alpha' }, { id: 'a2', name: 'Beta' }] },
      context: { type: 'playlist' },
    },
    // 16:00:00Z = 00:00:00 Beijing time (dayMinus2 — midnight rollover)
    {
      played_at: `${dayMinus3}T16:00:00.000Z`,
      track: { id: 't2', name: 'Solo Two', artists: [{ id: 'a2', name: 'Beta' }] },
      context: null,
    },
    // Null context_type + 3 credited artists
    {
      played_at: `${dayMinus2}T04:30:00.000Z`,
      track: {
        id: 't3',
        name: 'Trio Track',
        artists: [
          { id: 'a3', name: 'Charlie' },
          { id: 'a4', name: 'Delta' },
          { id: 'a1', name: 'Alpha' },
        ],
      },
      context: null,
    },
    // Extra artists to exercise LIMIT 15 + alphabetical tie-breaking (ORDER BY count DESC, name)
    ...Array.from({ length: 18 }, (_, i) => ({
      played_at: `${dayMinus2}T06:${String(i).padStart(2, '0')}:00.000Z`,
      track: {
        id: `t_extra_${i}`,
        name: `Track ${i}`,
        artists: [{ id: `a_extra_${String(i).padStart(2, '0')}`, name: `Artist ${String.fromCharCode(65 + i)}` }],
      },
      context: i % 2 === 0 ? { type: 'album' } : { type: 'artist' },
    })),
  ];

  const makeSnap = (offset) => ({
    fetched_at: `${isoDay(offset)}T16:20:00.000Z`,
    artists: {
      short_term: [
        { rank: 1, id: 'a1', name: 'Alpha' },
        { rank: 2, id: 'a2', name: 'Beta' },
        { rank: 3, id: 'a3', name: 'Charlie' },
      ],
      medium_term: [{ rank: 1, id: 'a2', name: 'Beta' }],
      long_term: [{ rank: 1, id: 'a1', name: 'Alpha' }],
    },
    tracks: {
      short_term: [
        { rank: 1, id: 't1', name: 'Collab One', artists: [{ id: 'a1', name: 'Alpha' }], release_date: '2024-05-01', isrc: 'US1234567890' },
      ],
      medium_term: [],
      long_term: [],
    },
  });

  return {
    plays,
    snapshots: [
      { date: dayMinus3, snap: makeSnap(-3) },
      { date: dayMinus2, snap: makeSnap(-2) },
    ],
  };
}

describe('schema migration, trigger, and backfill', () => {
  it('backfills existing plays idempotently and populates play_artists via trigger on new inserts without inflating meta.changes', async () => {
    const sqlite = new DatabaseSync(':memory:');
    // Start with pre-migration schema and insert existing plays
    sqlite.exec(BASELINE_SCHEMA_SQL);
    const db = createSqliteD1(sqlite);

    const existingPlay = {
      played_at: '2026-06-01T10:00:00.000Z',
      track: { id: 't_old', name: 'Old Collab', artists: [{ id: 'a1', name: 'Alpha' }, { id: 'a2', name: 'Beta' }] },
      context: { type: 'album' },
    };
    await insertPlay(db, existingPlay).run();

    // Run full schema.sql migration
    sqlite.exec(SCHEMA_SQL);
    const afterFirstMigration = sqlite.prepare('SELECT * FROM play_artists ORDER BY artist_id').all();
    assert.equal(afterFirstMigration.length, 2);
    assert.equal(afterFirstMigration[0].artist_id, 'a1');
    assert.equal(afterFirstMigration[1].artist_id, 'a2');

    // Re-running schema.sql must be idempotent
    sqlite.exec(SCHEMA_SQL);
    const afterSecondMigration = sqlite.prepare('SELECT * FROM play_artists ORDER BY artist_id').all();
    assert.equal(afterSecondMigration.length, 2);

    // Insert new multi-artist play via insertPlay -> trigger fires, meta.changes === 1
    const newPlay = {
      played_at: '2026-06-01T11:00:00.000Z',
      track: { id: 't_new', name: 'New Collab', artists: [{ id: 'a2', name: 'Beta' }, { id: 'a3', name: 'Charlie' }] },
      context: null,
    };
    const resNew = await insertPlay(db, newPlay).run();
    assert.equal(resNew.meta.changes, 1);

    // Duplicate insert -> ignored, trigger does not fire, meta.changes === 0
    const resDup = await insertPlay(db, newPlay).run();
    assert.equal(resDup.meta.changes, 0);

    const totalArtistRows = sqlite.prepare('SELECT count(*) AS n FROM play_artists').get().n;
    assert.equal(totalArtistRows, 4);

    // Raw plays.track JSON remains intact for /export/plays.jsonl
    const env = { ADMIN_TOKEN: 'test-token', DB: db };
    const exportRes = await worker.fetch(
      new Request('http://localhost/export/plays.jsonl', { headers: { Authorization: 'Bearer test-token' } }),
      env,
    );
    assert.equal(exportRes.status, 200);
    const exported = (await exportRes.text())
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l));
    assert.equal(exported.length, 2);
    assert.deepEqual(exported[0].track, existingPlay.track);
    assert.deepEqual(exported[1].track, newPlay.track);
    assert.equal(exported[1].context, null);
  });
});

describe('buildListen EXPLAIN QUERY PLAN and parity', () => {
  it('uses covering indexes with zero json_each scans across all buildListen queries', async () => {
    const sqlite = new DatabaseSync(':memory:');
    sqlite.exec(SCHEMA_SQL);
    const db = createSqliteD1(sqlite);
    const { plays, snapshots } = makeSyntheticData();

    await db.batch(plays.map((p) => insertPlay(db, p)));
    for (const { date, snap } of snapshots) {
      await db.batch(snapshotRows(db, date, snap));
    }

    db.executed.length = 0;
    await buildListen({ DB: db });
    assert.ok(db.executed.length >= 9, `expected at least 9 queries, got ${db.executed.length}`);

    const plans = db.executed.map(({ sql, args }) => ({
      sql,
      details: sqlite.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...args).map((r) => r.detail),
    }));

    // Zero json_each virtual table scans in any buildListen query
    for (const p of plans) {
      assert.equal(
        p.details.some((d) => /json_each/i.test(d)),
        false,
        `unexpected json_each in plan for "${p.sql}": ${p.details.join(' | ')}`,
      );
    }

    const sourcesPlan = plans.find((p) => p.sql.includes("coalesce(context_type, 'direct')"));
    assert.ok(sourcesPlan, 'missing sources query');
    assert.ok(
      sourcesPlan.details.some((d) => d.includes('SCAN plays USING COVERING INDEX idx_plays_context_type')),
      `unexpected sources plan: ${sourcesPlan.details.join(' | ')}`,
    );

    const artistCountPlan = plans.find((p) => p.sql.includes('count(DISTINCT artist_id)'));
    assert.ok(artistCountPlan, 'missing artistCount query');
    assert.ok(
      artistCountPlan.details.some((d) => d.includes('SCAN play_artists USING COVERING INDEX idx_play_artists_artist')),
      `unexpected artistCount plan: ${artistCountPlan.details.join(' | ')}`,
    );

    const artistPlaysPlan = plans.find((p) => p.sql.includes('FROM play_artists GROUP BY artist_id'));
    assert.ok(artistPlaysPlan, 'missing artistPlays query');
    assert.ok(
      artistPlaysPlan.details.some((d) => d.includes('SCAN play_artists USING COVERING INDEX idx_play_artists_artist')),
      `unexpected artistPlays plan: ${artistPlaysPlan.details.join(' | ')}`,
    );

    const trendPlan = plans.find((p) => p.sql.includes('FROM ranks WHERE artist_id IN'));
    assert.ok(trendPlan, 'missing trend query');
    assert.ok(
      trendPlan.details.some((d) => d.includes('SEARCH ranks USING COVERING INDEX idx_ranks_artist_date (artist_id=?)')),
      `unexpected trend plan: ${trendPlan.details.join(' | ')}`,
    );
  });

  it('produces identical listen.json output to the baseline json_each implementation', async () => {
    const { plays, snapshots } = makeSyntheticData();

    const baselineSqlite = new DatabaseSync(':memory:');
    baselineSqlite.exec(BASELINE_SCHEMA_SQL);
    const baselineDb = createSqliteD1(baselineSqlite);
    await baselineDb.batch(plays.map((p) => insertPlay(baselineDb, p)));
    for (const { date, snap } of snapshots) {
      await baselineDb.batch(snapshotRows(baselineDb, date, snap));
    }

    const migratedSqlite = new DatabaseSync(':memory:');
    migratedSqlite.exec(SCHEMA_SQL);
    const migratedDb = createSqliteD1(migratedSqlite);
    await migratedDb.batch(plays.map((p) => insertPlay(migratedDb, p)));
    for (const { date, snap } of snapshots) {
      await migratedDb.batch(snapshotRows(migratedDb, date, snap));
    }

    const baseline = await buildListenBaseline(baselineDb);
    const migrated = await buildListen({ DB: migratedDb });

    // Check exact top-level key ordering
    assert.deepEqual(Object.keys(migrated), [
      'generated_at',
      'since',
      'until',
      'plays',
      'tracks',
      'artists',
      'sources',
      'daily',
      'week',
      'artist_plays',
      'top',
      'genres',
      'trend',
    ]);

    const { generated_at: _g, genres: _genres, ...migratedComparable } = migrated;
    assert.deepEqual(migratedComparable, baseline);

    // Sanity check key edge cases in the synthetic dataset
    assert.equal(migrated.plays, plays.length - 1); // 1 duplicate ignored
    assert.equal(migrated.sources.direct, 2); // 2 null context_type rows
    assert.equal(migrated.artist_plays.length, 15);
    assert.deepEqual(migrated.artist_plays.slice(0, 2), [
      { id: 'a1', name: 'Alpha', count: 2 },
      { id: 'a2', name: 'Beta', count: 2 },
    ]);
  });
});

describe('TASKS.hourly and TASKS["spotify-daily"] rebuild gating', () => {
  function makeDeps(overrides = {}) {
    const calls = { buildListen: 0, kvSet: 0 };
    const kv = new Map();
    const today = overrides.today ?? '2026-12-19';
    if (overrides.cached !== undefined) {
      kv.set('listen.json', typeof overrides.cached === 'string' ? overrides.cached : JSON.stringify(overrides.cached));
    }
    const builtListen = overrides.builtListen ?? {
      until: today,
      plays: 42,
      daily: [{ date: today, count: 5 }],
      trend: { dates: [today], artists: [] },
    };

    const deps = {
      fetchPlays: overrides.fetchPlays ?? (async () => ({ added: 0, gap: false })),
      lookupGenres: overrides.lookupGenres ?? (async () => ({ looked_up: 0, found: 0 })),
      snapshotTop: overrides.snapshotTop ?? (async () => ({ date: today, saved: false })),
      beijingDay: () => today,
      kvGet: async (_db, key) => kv.get(key) ?? null,
      kvSet: async (_db, key, val) => {
        calls.kvSet++;
        kv.set(key, val);
      },
      buildListen: async () => {
        calls.buildListen++;
        return builtListen;
      },
    };
    return { deps, calls, kv, env: { DB: {} } };
  }

  it('TASKS.hourly skips buildListen and kvSet on idle runs', async () => {
    const cached = { until: '2026-12-19', plays: 100, daily: [], trend: { dates: [], artists: [] } };
    const { deps, calls, env } = makeDeps({ cached, today: '2026-12-19' });

    const res = await TASKS.hourly(env, deps);
    assert.equal(calls.buildListen, 0);
    assert.equal(calls.kvSet, 0);
    assert.equal(res.rebuilt, false);
    assert.equal(res.total_plays, 100);
  });

  it('TASKS.hourly skips rebuild when lookupGenres errors and nothing else changed', async () => {
    const cached = { until: '2026-12-19', plays: 100, daily: [], trend: { dates: [], artists: [] } };
    const { deps, calls, env } = makeDeps({
      cached,
      today: '2026-12-19',
      lookupGenres: async () => {
        throw new Error('MusicBrainz 503');
      },
    });

    const res = await TASKS.hourly(env, deps);
    assert.equal(calls.buildListen, 0);
    assert.equal(calls.kvSet, 0);
    assert.equal(res.rebuilt, false);
    assert.deepEqual(res.genres, { error: 'MusicBrainz 503' });
  });

  it('TASKS.hourly rebuilds when plays.added > 0', async () => {
    const cached = { until: '2026-12-19', plays: 100, daily: [], trend: { dates: [], artists: [] } };
    const { deps, calls, env } = makeDeps({
      cached,
      today: '2026-12-19',
      fetchPlays: async () => ({ added: 3, gap: false }),
    });

    const res = await TASKS.hourly(env, deps);
    assert.equal(calls.buildListen, 1);
    assert.equal(calls.kvSet, 1);
    assert.equal(res.rebuilt, true);
    assert.equal(res.total_plays, 42);
  });

  it('TASKS.hourly rebuilds when genres.found > 0', async () => {
    const cached = { until: '2026-12-19', plays: 100, daily: [], trend: { dates: [], artists: [] } };
    const { deps, calls, env } = makeDeps({
      cached,
      today: '2026-12-19',
      lookupGenres: async () => ({ looked_up: 6, found: 2 }),
    });

    const res = await TASKS.hourly(env, deps);
    assert.equal(calls.buildListen, 1);
    assert.equal(calls.kvSet, 1);
    assert.equal(res.rebuilt, true);
  });

  it('TASKS.hourly rebuilds when Beijing date rolls over', async () => {
    const cached = { until: '2026-12-18', plays: 100, daily: [], trend: { dates: [], artists: [] } };
    const { deps, calls, env } = makeDeps({ cached, today: '2026-12-19' });

    const res = await TASKS.hourly(env, deps);
    assert.equal(calls.buildListen, 1);
    assert.equal(calls.kvSet, 1);
    assert.equal(res.rebuilt, true);
  });

  it('TASKS.hourly rebuilds when listen.json is missing from KV', async () => {
    const { deps, calls, env } = makeDeps({ today: '2026-12-19' });

    const res = await TASKS.hourly(env, deps);
    assert.equal(calls.buildListen, 1);
    assert.equal(calls.kvSet, 1);
    assert.equal(res.rebuilt, true);
  });

  it('TASKS["spotify-daily"] skips rebuild when snapshot already saved and Beijing date matches', async () => {
    const cached = {
      until: '2026-12-19',
      plays: 250,
      daily: [{ date: '2026-12-18', count: 1 }, { date: '2026-12-19', count: 2 }],
      trend: { dates: ['2026-12-18', '2026-12-19'], artists: [] },
    };
    const { deps, calls, env } = makeDeps({
      cached,
      today: '2026-12-19',
      snapshotTop: async () => ({ date: '2026-12-19', saved: false }),
    });

    const res = await TASKS['spotify-daily'](env, deps);
    assert.equal(calls.buildListen, 0);
    assert.equal(calls.kvSet, 0);
    assert.equal(res.rebuilt, false);
    assert.equal(res.plays, 250);
    assert.equal(res.days, 2);
    assert.equal(res.snapshots, 2);
  });

  it('TASKS["spotify-daily"] rebuilds when a new snapshot is saved', async () => {
    const cached = { until: '2026-12-19', plays: 250, daily: [], trend: { dates: [], artists: [] } };
    const { deps, calls, env } = makeDeps({
      cached,
      today: '2026-12-19',
      snapshotTop: async () => ({ date: '2026-12-19', saved: true }),
    });

    const res = await TASKS['spotify-daily'](env, deps);
    assert.equal(calls.buildListen, 1);
    assert.equal(calls.kvSet, 1);
    assert.equal(res.rebuilt, true);
    assert.equal(res.saved, true);
  });

  it('TASKS["spotify-daily"] rebuilds when Beijing date rolls over even if snapshot was not saved', async () => {
    const cached = { until: '2026-12-18', plays: 250, daily: [], trend: { dates: [], artists: [] } };
    const { deps, calls, env } = makeDeps({
      cached,
      today: '2026-12-19',
      snapshotTop: async () => ({ date: '2026-12-19', saved: false }),
    });

    const res = await TASKS['spotify-daily'](env, deps);
    assert.equal(calls.buildListen, 1);
    assert.equal(calls.kvSet, 1);
    assert.equal(res.rebuilt, true);
  });

  it('TASKS["spotify-daily"] rebuilds when listen.json is missing from KV', async () => {
    const { deps, calls, env } = makeDeps({
      today: '2026-12-19',
      snapshotTop: async () => ({ date: '2026-12-19', saved: false }),
    });

    const res = await TASKS['spotify-daily'](env, deps);
    assert.equal(calls.buildListen, 1);
    assert.equal(calls.kvSet, 1);
    assert.equal(res.rebuilt, true);
  });
});
