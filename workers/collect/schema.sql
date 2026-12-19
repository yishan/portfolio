-- 每条播放一行，同一时刻同一首歌只记一次
CREATE TABLE IF NOT EXISTS plays (
  played_at TEXT NOT NULL,
  track_id TEXT NOT NULL,
  track TEXT NOT NULL,
  context_type TEXT,
  PRIMARY KEY (played_at, track_id)
);
CREATE INDEX IF NOT EXISTS idx_plays_context_type ON plays (context_type);
-- 规范化的播放-艺人关联表，避免每次重算 listen.json 时对 plays.track 做 json_each 扫描
CREATE TABLE IF NOT EXISTS play_artists (
  played_at TEXT NOT NULL,
  track_id TEXT NOT NULL,
  artist_id TEXT NOT NULL,
  artist_name TEXT NOT NULL,
  PRIMARY KEY (played_at, track_id, artist_id)
);
CREATE INDEX IF NOT EXISTS idx_play_artists_artist ON play_artists (artist_id, artist_name);
CREATE TRIGGER IF NOT EXISTS plays_after_insert AFTER INSERT ON plays
BEGIN
  INSERT OR IGNORE INTO play_artists (played_at, track_id, artist_id, artist_name)
  SELECT NEW.played_at, NEW.track_id, json_extract(a.value, '$.id'), coalesce(json_extract(a.value, '$.name'), '')
  FROM json_each(NEW.track, '$.artists') AS a
  WHERE json_extract(a.value, '$.id') IS NOT NULL;
END;
-- 每天一份榜单快照（三个时段的艺人和歌曲）
CREATE TABLE IF NOT EXISTS snapshots (date TEXT PRIMARY KEY, data TEXT NOT NULL);
-- 短期艺人榜的名次，画名次走势用
CREATE TABLE IF NOT EXISTS ranks (date TEXT NOT NULL, artist_id TEXT NOT NULL, rank INTEGER NOT NULL, PRIMARY KEY (date, artist_id));
CREATE INDEX IF NOT EXISTS idx_ranks_artist_date ON ranks (artist_id, date, rank);
-- MusicBrainz 流派缓存；checked 为空表示还没查
CREATE TABLE IF NOT EXISTS genres (artist_id TEXT PRIMARY KEY, name TEXT NOT NULL, isrc TEXT, mbid TEXT, via TEXT, genres TEXT, checked TEXT);
-- 生成好的 listen.json / read.json，以及轮换后的 Spotify refresh token
CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated TEXT NOT NULL);
-- 运行记录，/status 用
CREATE TABLE IF NOT EXISTS runs (at TEXT NOT NULL, task TEXT NOT NULL, ok INTEGER NOT NULL, note TEXT);
-- 幂等回填已有 plays 行到 play_artists（已回填的行会跳过）
INSERT OR IGNORE INTO play_artists (played_at, track_id, artist_id, artist_name)
SELECT p.played_at, p.track_id, json_extract(a.value, '$.id'), coalesce(json_extract(a.value, '$.name'), '')
FROM plays AS p, json_each(p.track, '$.artists') AS a
WHERE json_extract(a.value, '$.id') IS NOT NULL
  AND NOT EXISTS (
    SELECT 1 FROM play_artists pa
    WHERE pa.played_at = p.played_at AND pa.track_id = p.track_id
  );
