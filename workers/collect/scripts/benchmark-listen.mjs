// Repeatable before-and-after SQLite benchmark for buildListen() at 1,000 plays (1,500 ranks)
// and 15,000 plays (18,250 ranks).
// Usage: node scripts/benchmark-listen.mjs
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';
import { DatabaseSync } from 'node:sqlite';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SCHEMA_SQL = fs.readFileSync(path.join(__dirname, '..', 'schema.sql'), 'utf8');

const LEGACY_SCHEMA_SQL = `
CREATE TABLE plays (
  played_at TEXT NOT NULL,
  track_id TEXT NOT NULL,
  track TEXT NOT NULL,
  context_type TEXT,
  PRIMARY KEY (played_at, track_id)
);
CREATE TABLE snapshots (date TEXT PRIMARY KEY, data TEXT NOT NULL);
CREATE TABLE ranks (date TEXT NOT NULL, artist_id TEXT NOT NULL, rank INTEGER NOT NULL, PRIMARY KEY (date, artist_id));
CREATE TABLE genres (artist_id TEXT PRIMARY KEY, name TEXT NOT NULL, isrc TEXT, mbid TEXT, via TEXT, genres TEXT, checked TEXT);
CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated TEXT NOT NULL);
CREATE TABLE runs (at TEXT NOT NULL, task TEXT NOT NULL, ok INTEGER NOT NULL, note TEXT);
`;

const CONTEXT_TYPES = ['playlist', 'album', 'artist', 'collection', null];

function populate(db, numPlays, numDays) {
  const numArtists = 300;
  const numTracks = 1500;
  const startMs = Date.parse('2025-12-19T00:00:00.000Z');
  const spanMs = numDays * 86400e3;

  db.exec('BEGIN');
  const insPlay = db.prepare('INSERT OR IGNORE INTO plays (played_at, track_id, track, context_type) VALUES (?, ?, ?, ?)');
  for (let i = 0; i < numPlays; i++) {
    const ts = new Date(startMs + Math.floor((i / numPlays) * spanMs)).toISOString();
    const trackIdx = i % numTracks;
    const a1 = i % numArtists;
    const artists = [{ id: `art_${a1}`, name: `Artist ${String(a1).padStart(3, '0')}` }];
    if (i % 4 === 0) {
      const a2 = (i * 7 + 3) % numArtists;
      if (a2 !== a1) artists.push({ id: `art_${a2}`, name: `Artist ${String(a2).padStart(3, '0')}` });
    }
    const track = JSON.stringify({
      id: `trk_${trackIdx}`,
      name: `Track ${trackIdx}`,
      artists,
      album: { id: `alb_${trackIdx % 200}`, name: `Album ${trackIdx % 200}`, release_date: '2024-01-01', type: 'album' },
      duration_ms: 210000,
      explicit: false,
      isrc: 'USRC12345678',
    });
    insPlay.run(ts, `trk_${trackIdx}`, track, CONTEXT_TYPES[i % CONTEXT_TYPES.length]);
  }

  const insRank = db.prepare('INSERT OR IGNORE INTO ranks (date, artist_id, rank) VALUES (?, ?, ?)');
  const insSnap = db.prepare('INSERT OR IGNORE INTO snapshots (date, data) VALUES (?, ?)');
  const top10Ids = Array.from({ length: 10 }, (_, i) => `art_${i}`);

  for (let d = 0; d < numDays; d++) {
    const date = new Date(startMs + d * 86400e3).toISOString().slice(0, 10);
    insSnap.run(date, JSON.stringify({ fetched_at: `${date}T00:00:00Z`, artists: { short_term: [], medium_term: [], long_term: [] }, tracks: { short_term: [], medium_term: [], long_term: [] } }));
    for (let r = 0; r < 50; r++) {
      const artistId = `art_${(r + d) % 100}`;
      insRank.run(date, artistId, r + 1);
    }
  }
  db.exec('COMMIT');
  return { top10Ids };
}

function baselineQueries(top10Ids) {
  const placeholders = top10Ids.map(() => '?').join(',');
  return [
    { name: 'totals', sql: 'SELECT count(*) AS plays, count(DISTINCT track_id) AS tracks FROM plays', args: [] },
    { name: 'artistCount', sql: "SELECT count(DISTINCT json_extract(a.value, '$.id')) AS n FROM plays, json_each(plays.track, '$.artists') AS a", args: [] },
    { name: 'days', sql: "SELECT date(played_at, '+8 hours') AS d, count(*) AS c FROM plays GROUP BY d ORDER BY d", args: [] },
    {
      name: 'week',
      sql: "SELECT (CAST(strftime('%w', played_at, '+8 hours') AS INTEGER) + 6) % 7 AS w, CAST(strftime('%H', played_at, '+8 hours') AS INTEGER) AS h, count(*) AS c FROM plays GROUP BY w, h",
      args: [],
    },
    {
      name: 'artistPlays',
      sql: "SELECT json_extract(a.value, '$.id') AS id, json_extract(a.value, '$.name') AS name, count(*) AS count FROM plays, json_each(plays.track, '$.artists') AS a GROUP BY json_extract(a.value, '$.id') ORDER BY count DESC, name LIMIT 15",
      args: [],
    },
    { name: 'sources', sql: "SELECT coalesce(context_type, 'direct') AS k, count(*) AS c FROM plays GROUP BY k", args: [] },
    { name: 'ranks', sql: `SELECT date, artist_id, rank FROM ranks WHERE artist_id IN (${placeholders})`, args: top10Ids },
  ];
}

function optimizedQueries(top10Ids) {
  const placeholders = top10Ids.map(() => '?').join(',');
  return [
    { name: 'trackCount', sql: 'SELECT count(*) AS tracks FROM play_tracks', args: [] },
    { name: 'artistCount', sql: 'SELECT count(*) AS n FROM play_artists', args: [] },
    { name: 'days', sql: 'SELECT date AS d, count AS c FROM play_daily ORDER BY date', args: [] },
    { name: 'week', sql: 'SELECT weekday AS w, hour AS h, count AS c FROM play_week', args: [] },
    { name: 'artistPlays', sql: 'SELECT artist_id AS id, name, count FROM play_artists ORDER BY count DESC, name LIMIT 15', args: [] },
    { name: 'sources', sql: 'SELECT source AS k, count AS c FROM play_sources', args: [] },
    { name: 'ranks', sql: `SELECT date, artist_id, rank FROM ranks WHERE artist_id IN (${placeholders})`, args: top10Ids },
  ];
}

function measure(db, queries, iterations = 15) {
  // Warmup
  for (const q of queries) db.prepare(q.sql).all(...q.args);

  const times = [];
  for (let i = 0; i < iterations; i++) {
    const t0 = performance.now();
    for (const q of queries) db.prepare(q.sql).all(...q.args);
    times.push(performance.now() - t0);
  }
  times.sort((a, b) => a - b);
  const medianMs = times[Math.floor(times.length / 2)];
  const plans = queries.map((q) => ({
    name: q.name,
    plan: db.prepare(`EXPLAIN QUERY PLAN ${q.sql}`).all(...q.args).map((r) => r.detail),
  }));
  return { medianMs, plans };
}

function countRowsRead(db, mode, top10Ids) {
  const playsCount = db.prepare('SELECT count(*) AS c FROM plays').get().c;
  const ranksCount = db.prepare('SELECT count(*) AS c FROM ranks').get().c;
  if (mode === 'baseline') {
    // 6 full scans of plays + 1 full scan of ranks
    return playsCount * 6 + ranksCount;
  }
  const placeholders = top10Ids.map(() => '?').join(',');
  const playTracks = db.prepare('SELECT count(*) AS c FROM play_tracks').get().c;
  const playArtists = db.prepare('SELECT count(*) AS c FROM play_artists').get().c;
  const playDaily = db.prepare('SELECT count(*) AS c FROM play_daily').get().c;
  const playWeek = db.prepare('SELECT count(*) AS c FROM play_week').get().c;
  const playSources = db.prepare('SELECT count(*) AS c FROM play_sources').get().c;
  const matchedRanks = db.prepare(`SELECT count(*) AS c FROM ranks WHERE artist_id IN (${placeholders})`).get(...top10Ids).c;
  // top 15 artist_plays reads at most 15 index entries
  return playTracks + playArtists + playDaily + playWeek + Math.min(15, playArtists) + playSources + matchedRanks;
}

const SCENARIOS = [
  { label: '1,000 plays / 1,500 ranks (30 days)', plays: 1000, days: 30 },
  { label: '15,000 plays / 18,250 ranks (365 days)', plays: 15000, days: 365 },
];

for (const s of SCENARIOS) {
  const baseDb = new DatabaseSync(':memory:');
  baseDb.exec(LEGACY_SCHEMA_SQL);
  const { top10Ids } = populate(baseDb, s.plays, s.days);
  const baseRes = measure(baseDb, baselineQueries(top10Ids));
  const baseRows = countRowsRead(baseDb, 'baseline', top10Ids);

  const optDb = new DatabaseSync(':memory:');
  optDb.exec(SCHEMA_SQL);
  populate(optDb, s.plays, s.days);
  const optRes = measure(optDb, optimizedQueries(top10Ids));
  const optRows = countRowsRead(optDb, 'optimized', top10Ids);

  const reductionPct = ((1 - optRes.medianMs / baseRes.medianMs) * 100).toFixed(2);
  const rowReductionPct = ((1 - optRows / baseRows) * 100).toFixed(2);

  console.log(`\n=== ${s.label} ===`);
  console.log(`Baseline  : ${baseRes.medianMs.toFixed(2)} ms median | ${baseRows.toLocaleString()} rows read/run`);
  console.log(`Optimized : ${optRes.medianMs.toFixed(2)} ms median | ${optRows.toLocaleString()} rows read/run`);
  console.log(`Reduction : ${reductionPct}% latency reduction | ${rowReductionPct}% fewer rows read/run`);
  console.log('Optimized EXPLAIN QUERY PLAN:');
  for (const p of optRes.plans) {
    console.log(`  - ${p.name}: ${p.plan.join(' ; ')}`);
  }

  baseDb.close();
  optDb.close();
}
