-- 幂等回填脚本：从 plays 原始记录全量重建所有播放汇总表。
-- 可在迁移前/后或需要重新同步汇总表时重复执行：
--   npm run db:backfill:local
--   npm run db:backfill:remote

DELETE FROM play_daily;
INSERT INTO play_daily (date, count)
SELECT date(played_at, '+8 hours'), count(*)
FROM plays
GROUP BY date(played_at, '+8 hours');

DELETE FROM play_week;
INSERT INTO play_week (weekday, hour, count)
SELECT
  (CAST(strftime('%w', played_at, '+8 hours') AS INTEGER) + 6) % 7,
  CAST(strftime('%H', played_at, '+8 hours') AS INTEGER),
  count(*)
FROM plays
GROUP BY 1, 2;

DELETE FROM play_sources;
INSERT INTO play_sources (source, count)
SELECT coalesce(context_type, 'direct'), count(*)
FROM plays
GROUP BY coalesce(context_type, 'direct');

DELETE FROM play_tracks;
INSERT INTO play_tracks (track_id, count)
SELECT track_id, count(*)
FROM plays
GROUP BY track_id;

DELETE FROM play_artists;
INSERT INTO play_artists (artist_id, name, count)
SELECT json_extract(a.value, '$.id') AS artist_id, coalesce(json_extract(a.value, '$.name'), '') AS name, count(*) AS count
FROM plays, json_each(plays.track, '$.artists') AS a
WHERE json_extract(a.value, '$.id') IS NOT NULL
GROUP BY json_extract(a.value, '$.id');
