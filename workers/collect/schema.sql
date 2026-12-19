-- 每条播放一行，同一时刻同一首歌只记一次
CREATE TABLE IF NOT EXISTS plays (
  played_at TEXT NOT NULL,
  track_id TEXT NOT NULL,
  track TEXT NOT NULL,
  context_type TEXT,
  PRIMARY KEY (played_at, track_id)
);
-- 每天一份榜单快照（三个时段的艺人和歌曲）
CREATE TABLE IF NOT EXISTS snapshots (date TEXT PRIMARY KEY, data TEXT NOT NULL);
-- 短期艺人榜的名次，画名次走势用
CREATE TABLE IF NOT EXISTS ranks (date TEXT NOT NULL, artist_id TEXT NOT NULL, rank INTEGER NOT NULL, PRIMARY KEY (date, artist_id));
CREATE INDEX IF NOT EXISTS idx_ranks_artist_date ON ranks (artist_id, date, rank);
-- 播放增量汇总表：由 plays 的 AFTER INSERT 触发器维护，避免 buildListen 全表扫描 plays 与 json_each
CREATE TABLE IF NOT EXISTS play_daily (date TEXT PRIMARY KEY, count INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS play_week (weekday INTEGER NOT NULL, hour INTEGER NOT NULL, count INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (weekday, hour));
CREATE TABLE IF NOT EXISTS play_sources (source TEXT PRIMARY KEY, count INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS play_tracks (track_id TEXT PRIMARY KEY, count INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS play_artists (artist_id TEXT PRIMARY KEY, name TEXT NOT NULL, count INTEGER NOT NULL DEFAULT 0);
CREATE INDEX IF NOT EXISTS idx_play_artists_count_name ON play_artists (count DESC, name);

CREATE TRIGGER IF NOT EXISTS plays_after_insert AFTER INSERT ON plays
BEGIN
  INSERT INTO play_daily (date, count)
  VALUES (date(NEW.played_at, '+8 hours'), 1)
  ON CONFLICT (date) DO UPDATE SET count = count + 1;

  INSERT INTO play_week (weekday, hour, count)
  VALUES (
    (CAST(strftime('%w', NEW.played_at, '+8 hours') AS INTEGER) + 6) % 7,
    CAST(strftime('%H', NEW.played_at, '+8 hours') AS INTEGER),
    1
  )
  ON CONFLICT (weekday, hour) DO UPDATE SET count = count + 1;

  INSERT INTO play_sources (source, count)
  VALUES (coalesce(NEW.context_type, 'direct'), 1)
  ON CONFLICT (source) DO UPDATE SET count = count + 1;

  INSERT INTO play_tracks (track_id, count)
  VALUES (NEW.track_id, 1)
  ON CONFLICT (track_id) DO UPDATE SET count = count + 1;

  INSERT INTO play_artists (artist_id, name, count)
  SELECT json_extract(a.value, '$.id'), coalesce(json_extract(a.value, '$.name'), ''), 1
  FROM json_each(NEW.track, '$.artists') AS a
  WHERE json_extract(a.value, '$.id') IS NOT NULL
  ON CONFLICT (artist_id) DO UPDATE SET count = count + 1;
END;

-- 迁移时幂等回填已有 plays 数据（汇总表为空时执行）
INSERT INTO play_daily (date, count)
SELECT date(played_at, '+8 hours'), count(*)
FROM plays
WHERE NOT EXISTS (SELECT 1 FROM play_daily)
GROUP BY date(played_at, '+8 hours');

INSERT INTO play_week (weekday, hour, count)
SELECT
  (CAST(strftime('%w', played_at, '+8 hours') AS INTEGER) + 6) % 7,
  CAST(strftime('%H', played_at, '+8 hours') AS INTEGER),
  count(*)
FROM plays
WHERE NOT EXISTS (SELECT 1 FROM play_week)
GROUP BY 1, 2;

INSERT INTO play_sources (source, count)
SELECT coalesce(context_type, 'direct'), count(*)
FROM plays
WHERE NOT EXISTS (SELECT 1 FROM play_sources)
GROUP BY coalesce(context_type, 'direct');

INSERT INTO play_tracks (track_id, count)
SELECT track_id, count(*)
FROM plays
WHERE NOT EXISTS (SELECT 1 FROM play_tracks)
GROUP BY track_id;

INSERT INTO play_artists (artist_id, name, count)
SELECT json_extract(a.value, '$.id') AS artist_id, coalesce(json_extract(a.value, '$.name'), '') AS name, count(*) AS count
FROM plays, json_each(plays.track, '$.artists') AS a
WHERE json_extract(a.value, '$.id') IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM play_artists)
GROUP BY json_extract(a.value, '$.id');
-- MusicBrainz 流派缓存；checked 为空表示还没查
CREATE TABLE IF NOT EXISTS genres (artist_id TEXT PRIMARY KEY, name TEXT NOT NULL, isrc TEXT, mbid TEXT, via TEXT, genres TEXT, checked TEXT);
-- 生成好的 listen.json / read.json，以及轮换后的 Spotify refresh token
CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated TEXT NOT NULL);
-- 运行记录，/status 用
CREATE TABLE IF NOT EXISTS runs (at TEXT NOT NULL, task TEXT NOT NULL, ok INTEGER NOT NULL, note TEXT);
