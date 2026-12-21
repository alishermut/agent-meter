CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT);
   CREATE TABLE files (
     id INTEGER PRIMARY KEY, tool TEXT NOT NULL, path TEXT NOT NULL UNIQUE, identity TEXT NOT NULL,
     size INTEGER NOT NULL DEFAULT 0, mtime_ms INTEGER NOT NULL DEFAULT 0, offset INTEGER NOT NULL DEFAULT 0,
     line_no INTEGER NOT NULL DEFAULT 0, state_json TEXT, missing INTEGER NOT NULL DEFAULT 0, updated_at INTEGER);
   CREATE INDEX idx_files_identity ON files(tool, identity);
   CREATE TABLE records (
     id TEXT PRIMARY KEY, ts_ms INTEGER NOT NULL, day TEXT NOT NULL, tool TEXT NOT NULL,
     account TEXT NOT NULL DEFAULT '', model TEXT NOT NULL, session_id TEXT NOT NULL,
     input INTEGER NOT NULL DEFAULT 0, output INTEGER NOT NULL DEFAULT 0, cache_read INTEGER NOT NULL DEFAULT 0,
     cache_write_5m INTEGER NOT NULL DEFAULT 0, cache_write_1h INTEGER NOT NULL DEFAULT 0,
     thinking INTEGER NOT NULL DEFAULT 0, bill_thinking INTEGER NOT NULL DEFAULT 0,
     cost_usd REAL NOT NULL DEFAULT 0, cost_source TEXT NOT NULL DEFAULT 'pricing',
     file_id INTEGER REFERENCES files(id), line_no INTEGER NOT NULL DEFAULT 0);
   CREATE INDEX idx_records_ts ON records(ts_ms);
   CREATE INDEX idx_records_file ON records(file_id);
   CREATE TABLE daily (
     day TEXT NOT NULL, tool TEXT NOT NULL, account TEXT NOT NULL, model TEXT NOT NULL,
     input INTEGER NOT NULL DEFAULT 0, output INTEGER NOT NULL DEFAULT 0, cache_read INTEGER NOT NULL DEFAULT 0,
     cache_write INTEGER NOT NULL DEFAULT 0, thinking INTEGER NOT NULL DEFAULT 0,
     cost_usd REAL NOT NULL DEFAULT 0, records INTEGER NOT NULL DEFAULT 0,
     PRIMARY KEY (day, tool, account, model));
   CREATE TABLE day_sessions (
     day TEXT NOT NULL, tool TEXT NOT NULL, account TEXT NOT NULL, session_id TEXT NOT NULL,
     records INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (day, tool, account, session_id));
   CREATE TABLE prices (
     model_key TEXT PRIMARY KEY, input REAL NOT NULL, output REAL NOT NULL, cache_read REAL,
     cache_write_5m REAL, cache_write_1h REAL, source TEXT NOT NULL, updated_at INTEGER NOT NULL);
CREATE TABLE day_model_sessions (
     day TEXT NOT NULL, tool TEXT NOT NULL, account TEXT NOT NULL, model TEXT NOT NULL, session_id TEXT NOT NULL,
     records INTEGER NOT NULL DEFAULT 0, unknown_records INTEGER NOT NULL DEFAULT 0,
     PRIMARY KEY(day,tool,account,model,session_id));
   INSERT INTO day_model_sessions SELECT day,tool,account,model,session_id,COUNT(*),
     SUM(CASE WHEN cost_source='unknown' THEN 1 ELSE 0 END) FROM records
     GROUP BY day,tool,account,model,session_id;
   CREATE INDEX idx_records_session_range ON records(day,tool,account,session_id,ts_ms);
INSERT INTO meta VALUES('schema_version','2');
INSERT INTO records(id,ts_ms,day,tool,account,model,session_id,input) VALUES('v2-history',1794009600000,'2026-11-07','claude','claude-org-12345678','model','old-session',17);
INSERT INTO daily(day,tool,account,model,input,records) SELECT day,tool,account,model,input,1 FROM records;
INSERT INTO day_sessions SELECT day,tool,account,session_id,1 FROM records;
INSERT INTO day_model_sessions SELECT day,tool,account,model,session_id,1,0 FROM records;
