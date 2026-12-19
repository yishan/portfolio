import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { buildListen } from '../src/listen.js';
import { beijingDay } from '../src/db.js';
import { insertPlay, snapshotRows } from '../src/spotify.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SCHEMA_SQL = fs.readFileSync(path.join(__dirname, '..', 'schema.sql'), 'utf8');
const BACKFILL_SQL = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'backfill-rollups.sql'), 'utf8');

const LEGACY_SCHEMA_SQL = `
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

function createD1Adapter(sqlite, queryLog = null) {
  function makeStatement(sql, boundArgs = []) {
    return {
      sql,
      boundArgs,
      bind(...args) {
        return makeStatement(sql, args);
      },
      async all() {
        if (queryLog) queryLog.push({ sql, args: boundArgs });
        const stmt = sqlite.prepare(sql);
        const results = stmt.all(...boundArgs).map((r) => ({ ...r }));
        return { results };
      },
      async first(col) {
        if (queryLog) queryLog.push({ sql, args: boundArgs });
        const stmt = sqlite.prepare(sql);
        const row = stmt.get(...boundArgs);
        if (!row) return null;
        return col ? row[col] : { ...row };
      },
      async run() {
        if (queryLog) queryLog.push({ sql, args: boundArgs });
        const stmt = sqlite.prepare(sql);
        const info = stmt.run(...boundArgs);
        return { success: true, meta: { changes: Number(info.changes ?? 0) } };
      },
    };
  }

  return {
    prepare(sql) {
      return makeStatement(sql);
    },
    async batch(stmts) {
      const out = [];
      for (const s of stmts) {
        const trimmed = s.sql.trim().toUpperCase();
        if (trimmed.startsWith('SELECT')) {
          out.push(await s.all());
        } else {
          out.push(await s.run());
        }
      }
      return out;
    },
  };
}

// Baseline implementation of buildListen's play/rank aggregations (scanning plays + json_each)
async function buildListenBaseline(db) {
  const BJ = "'+8 hours'";
  const TERMS = ['short_term', 'medium_term', 'long_term'];
  const [totals, artistCount, days, week, artistPlays, sources, latestRow, dates] = await db.batch([
    db.prepare('SELECT count(*) AS plays, count(DISTINCT track_id) AS tracks FROM plays'),
    db.prepare("SELECT count(DISTINCT json_extract(a.value, '$.id')) AS n FROM plays, json_each(plays.track, '$.artists') AS a"),
    db.prepare(`SELECT date(played_at, ${BJ}) AS d, count(*) AS c FROM plays GROUP BY d ORDER BY d`),
    db.prepare(
      `SELECT (CAST(strftime('%w', played_at, ${BJ}) AS INTEGER) + 6) % 7 AS w, CAST(strftime('%H', played_at, ${BJ}) AS INTEGER) AS h, count(*) AS c FROM plays GROUP BY w, h`,
    ),
    db.prepare(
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
  const year = (date) => (date ? Number(date.slice(0, 4)) : null);
  const isrcCC = (isrc) => (isrc ? isrc.slice(0, 2).toUpperCase() : null);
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
          year: year(x.release_date),
          cc: isrcCC(x.isrc),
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
  const dayOffset = (deltaDays) => {
    const d = new Date(baseDate.getTime() + deltaDays * 86400e3);
    return d.toISOString().slice(0, 10);
  };

  const artists = Array.from({ length: 20 }, (_, i) => ({
    id: `art-${String(i + 1).padStart(2, '0')}`,
    name: `Artist ${String(i + 1).padStart(2, '0')}`,
  }));

  const plays = [
    // Beijing midnight boundary: 15:59:59Z is 23:59:59 Beijing on the same UTC date
    {
      played_at: `${dayOffset(-4)}T15:59:59.000Z`,
      track: { id: 'trk-1', name: 'Midnight Eve', artists: [artists[0]] },
      context: { type: 'playlist' },
    },
    // Beijing midnight boundary: 16:00:00Z is 00:00:00 Beijing on the NEXT date
    {
      played_at: `${dayOffset(-4)}T16:00:00.000Z`,
      track: { id: 'trk-2', name: 'Midnight Cross', artists: [artists[0], artists[1]] },
      context: null, // null context_type -> 'direct'
    },
    // Multi-artist collaboration with 3 artists
    {
      played_at: `${dayOffset(-3)}T04:30:00.000Z`,
      track: { id: 'trk-3', name: 'Collab Track', artists: [artists[1], artists[2], artists[3]] },
      context: { type: 'album' },
    },
    // Same track played again at a different timestamp
    {
      played_at: `${dayOffset(-2)}T09:15:00.000Z`,
      track: { id: 'trk-1', name: 'Midnight Eve', artists: [artists[0]] },
      context: { type: 'artist' },
    },
    // Duplicate (played_at, track_id) — MUST be ignored by INSERT OR IGNORE and MUST NOT double-count rollups
    {
      played_at: `${dayOffset(-2)}T09:15:00.000Z`,
      track: { id: 'trk-1', name: 'Midnight Eve', artists: [artists[0]] },
      context: { type: 'artist' },
    },
    // Gap day at dayOffset(-1) intentionally has 0 plays to test zero-day padding
    // Tie-breaking test for top 15 artists: give artists 0..17 distinct/tied counts
    ...Array.from({ length: 18 }, (_, i) => ({
      played_at: `${dayOffset(-2)}T10:${String(i).padStart(2, '0')}:00.000Z`,
      track: { id: `trk-tie-${i}`, name: `Tie Track ${i}`, artists: [artists[i]] },
      context: i % 3 === 0 ? null : { type: 'playlist' },
    })),
    // Extra plays for artist 0 and artist 2
    {
      played_at: `${dayOffset(0)}T01:00:00.000Z`,
      track: { id: 'trk-today', name: 'Today Track', artists: [artists[0], artists[2]] },
      context: { type: 'playlist' },
    },
  ];

  const makeSnap = (shift) => ({
    fetched_at: `${today}T00:00:00.000Z`,
    artists: {
      short_term: artists.slice(0, 15).map((a, i) => ({ rank: ((i + shift) % 15) + 1, id: a.id, name: a.name })).sort((x, y) => x.rank - y.rank),
      medium_term: artists.slice(0, 15).map((a, i) => ({ rank: i + 1, id: a.id, name: a.name })),
      long_term: artists.slice(0, 15).map((a, i) => ({ rank: i + 1, id: a.id, name: a.name })),
    },
    tracks: {
      short_term: [{ rank: 1, id: 'trk-1', name: 'Midnight Eve', artists: [artists[0]], release_date: '2024-05-01', isrc: 'USRC12345678' }],
      medium_term: [{ rank: 1, id: 'trk-2', name: 'Midnight Cross', artists: [artists[0], artists[1]], release_date: '2023-01-01', isrc: 'GBAY12345678' }],
      long_term: [{ rank: 1, id: 'trk-3', name: 'Collab Track', artists: [artists[1], artists[2]], release_date: '2022-07-15', isrc: 'CNAB12345678' }],
    },
  });

  const snapshots = [
    { date: dayOffset(-2), snap: makeSnap(0) },
    { date: dayOffset(-1), snap: makeSnap(1) },
    { date: today, snap: makeSnap(2) },
  ];

  const genres = [
    { artist_id: artists[0].id, genres: JSON.stringify([{ name: 'indie rock', count: 10 }, { name: 'shoegaze', count: 5 }]) },
    { artist_id: artists[1].id, genres: JSON.stringify([{ name: 'synth-pop', count: 8 }]) },
    { artist_id: artists[2].id, genres: JSON.stringify([{ name: 'jazz', count: 6 }]) },
  ];

  return { plays, snapshots, genres };
}

describe('buildListen rollups, query plans, parity, and backfill', () => {
  it('produces exact parity with baseline queries across all listen.json fields', async () => {
    const sqlite = new DatabaseSync(':memory:');
    sqlite.exec(SCHEMA_SQL);
    const db = createD1Adapter(sqlite);
    const { plays, snapshots, genres } = makeSyntheticData();

    await db.batch(plays.map((p) => insertPlay(db, p)));
    for (const s of snapshots) {
      await db.batch(snapshotRows(db, s.date, s.snap));
    }
    for (const g of genres) {
      sqlite.prepare('UPDATE genres SET genres = ?, checked = ? WHERE artist_id = ?').run(g.genres, new Date().toISOString(), g.artist_id);
    }

    const actual = await buildListen({ DB: db });
    const expected = await buildListenBaseline(db);

    assert.equal(actual.since, expected.since);
    assert.equal(actual.until, expected.until);
    assert.equal(actual.plays, expected.plays);
    assert.equal(actual.tracks, expected.tracks);
    assert.equal(actual.artists, expected.artists);
    assert.deepEqual(actual.sources, expected.sources);
    assert.deepEqual(actual.daily, expected.daily);
    assert.deepEqual(actual.week, expected.week);
    assert.deepEqual(actual.artist_plays, expected.artist_plays);
    assert.deepEqual(actual.top, expected.top);
    assert.deepEqual(actual.trend, expected.trend);
    assert.ok(actual.genres && actual.genres.families.length > 0);
    assert.equal(actual.genres.terms.short_term.covered, 3);

    // Verify duplicate INSERT OR IGNORE did not double-count
    assert.equal(actual.plays, plays.length - 1);
    sqlite.close();
  });

  it('handles an empty database identically to baseline', async () => {
    const sqlite = new DatabaseSync(':memory:');
    sqlite.exec(SCHEMA_SQL);
    const db = createD1Adapter(sqlite);

    const actual = await buildListen({ DB: db });
    const expected = await buildListenBaseline(db);

    assert.equal(actual.since, null);
    assert.equal(actual.until, expected.until);
    assert.equal(actual.plays, 0);
    assert.equal(actual.tracks, 0);
    assert.equal(actual.artists, 0);
    assert.deepEqual(actual.sources, {});
    assert.deepEqual(actual.daily, []);
    assert.deepEqual(actual.week, expected.week);
    assert.deepEqual(actual.artist_plays, []);
    assert.equal(actual.top, undefined);
    assert.equal(actual.genres, null);
    assert.deepEqual(actual.trend, { dates: [], artists: [] });
    sqlite.close();
  });

  it('uses rollup tables and covering ranks index with zero plays or json_each scans in EXPLAIN QUERY PLAN', async () => {
    const sqlite = new DatabaseSync(':memory:');
    sqlite.exec(SCHEMA_SQL);
    const queryLog = [];
    const db = createD1Adapter(sqlite, queryLog);
    const { plays, snapshots } = makeSyntheticData();

    await db.batch(plays.map((p) => insertPlay(db, p)));
    for (const s of snapshots) {
      await db.batch(snapshotRows(db, s.date, s.snap));
    }

    // Clear log from setup, then trace only buildListen queries
    queryLog.length = 0;
    await buildListen({ DB: db });
    assert.ok(queryLog.length > 0);

    const plans = queryLog.map(({ sql, args }) => {
      const rows = sqlite.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...args);
      return { sql, details: rows.map((r) => r.detail) };
    });

    for (const { sql, details } of plans) {
      const joined = details.join(' | ');
      assert.equal(/SCAN plays\b/.test(joined), false, `Unexpected SCAN plays in ${sql}: ${joined}`);
      assert.equal(/json_each/i.test(joined), false, `Unexpected json_each scan in ${sql}: ${joined}`);
      assert.equal(/SCAN ranks\b/.test(joined), false, `Unexpected full SCAN ranks in ${sql}: ${joined}`);
    }

    const topArtistsPlan = plans.find((p) => p.sql.includes('FROM play_artists ORDER BY count DESC, name LIMIT 15'));
    assert.ok(topArtistsPlan, 'Expected top 15 play_artists query');
    assert.ok(
      topArtistsPlan.details.some((d) => d.includes('SCAN play_artists USING INDEX idx_play_artists_count_name')),
      `Expected idx_play_artists_count_name scan, got: ${topArtistsPlan.details.join(' | ')}`,
    );

    const ranksPlan = plans.find((p) => p.sql.includes('FROM ranks WHERE artist_id IN'));
    assert.ok(ranksPlan, 'Expected ranks trend query');
    assert.ok(
      ranksPlan.details.some((d) => d.includes('SEARCH ranks USING COVERING INDEX idx_ranks_artist_date (artist_id=?)')),
      `Expected covering index search on ranks, got: ${ranksPlan.details.join(' | ')}`,
    );

    sqlite.close();
  });

  it('backfills existing plays idempotently during schema migration and via backfill-rollups.sql', async () => {
    const sqlite = new DatabaseSync(':memory:');
    // 1. Start from legacy schema with pre-existing plays (no rollup tables or triggers yet)
    sqlite.exec(LEGACY_SCHEMA_SQL);
    const db = createD1Adapter(sqlite);
    const { plays, snapshots } = makeSyntheticData();

    await db.batch(plays.map((p) => insertPlay(db, p)));
    for (const s of snapshots) {
      await db.batch(snapshotRows(db, s.date, s.snap));
    }

    // 2. Apply updated schema.sql (creates tables, trigger, indexes, and backfills existing plays)
    sqlite.exec(SCHEMA_SQL);
    const afterFirstMigrate = await buildListen({ DB: db });
    const baseline = await buildListenBaseline(db);
    assert.equal(afterFirstMigrate.plays, baseline.plays);
    assert.equal(afterFirstMigrate.tracks, baseline.tracks);
    assert.equal(afterFirstMigrate.artists, baseline.artists);
    assert.deepEqual(afterFirstMigrate.sources, baseline.sources);
    assert.deepEqual(afterFirstMigrate.daily, baseline.daily);
    assert.deepEqual(afterFirstMigrate.week, baseline.week);
    assert.deepEqual(afterFirstMigrate.artist_plays, baseline.artist_plays);

    // 3. Re-running schema.sql must be idempotent (no double-counting)
    sqlite.exec(SCHEMA_SQL);
    const afterSecondMigrate = await buildListen({ DB: db });
    assert.equal(afterSecondMigrate.plays, baseline.plays);
    assert.deepEqual(afterSecondMigrate.artist_plays, baseline.artist_plays);

    // 4. Re-running standalone backfill-rollups.sql twice must also be idempotent
    sqlite.exec(BACKFILL_SQL);
    sqlite.exec(BACKFILL_SQL);
    const afterBackfill = await buildListen({ DB: db });
    assert.equal(afterBackfill.plays, baseline.plays);
    assert.equal(afterBackfill.tracks, baseline.tracks);
    assert.equal(afterBackfill.artists, baseline.artists);
    assert.deepEqual(afterBackfill.sources, baseline.sources);
    assert.deepEqual(afterBackfill.daily, baseline.daily);
    assert.deepEqual(afterBackfill.week, baseline.week);
    assert.deepEqual(afterBackfill.artist_plays, baseline.artist_plays);

    sqlite.close();
  });
});
