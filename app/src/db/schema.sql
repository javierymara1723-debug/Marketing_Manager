-- Marva Social Studio 2. Fresh tables; the old app's tables are left untouched.
CREATE TABLE IF NOT EXISTS ss2_media (
  id CHAR(36) PRIMARY KEY,
  drive_file_id VARCHAR(128) NOT NULL UNIQUE,
  name VARCHAR(512) NOT NULL,
  kind ENUM('photo','video') NOT NULL,
  mime_type VARCHAR(128) NOT NULL,
  status ENUM('new','analyzing','selected','rejected','failed') NOT NULL,
  score TINYINT UNSIGNED NULL,
  description TEXT NULL,
  roof_system VARCHAR(64) NULL,
  reject_reason TEXT NULL,
  source_id VARCHAR(64) NULL,
  duration DOUBLE NULL,
  created_at VARCHAR(32) NOT NULL,
  updated_at VARCHAR(32) NOT NULL,
  INDEX idx_media_status (status)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS ss2_posts (
  id CHAR(36) PRIMARY KEY,
  media_ids JSON NOT NULL,
  platform VARCHAR(32) NOT NULL,
  language ENUM('en','es') NOT NULL,
  status ENUM('drafting','needs_fix','ready_for_review','approved','sending','scheduled','published','failed','rejected') NOT NULL,
  body TEXT NOT NULL,
  topic_tag VARCHAR(128) NOT NULL,
  site_path VARCHAR(255) NULL,
  text TEXT NOT NULL,
  violations JSON NOT NULL,
  media_ref VARCHAR(80) NULL,
  media_url VARCHAR(1024) NULL,
  scheduled_for VARCHAR(32) NULL,
  approved_by VARCHAR(128) NULL,
  approved_at VARCHAR(32) NULL,
  metricool_post_id VARCHAR(64) NULL,
  error TEXT NULL,
  created_at VARCHAR(32) NOT NULL,
  updated_at VARCHAR(32) NOT NULL,
  INDEX idx_posts_status (status)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS ss2_events (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  subject ENUM('media','post') NOT NULL,
  subject_id CHAR(36) NOT NULL,
  from_status VARCHAR(32) NULL,
  to_status VARCHAR(32) NOT NULL,
  actor VARCHAR(128) NOT NULL,
  note TEXT NULL,
  at VARCHAR(32) NOT NULL,
  INDEX idx_events_subject (subject_id, id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Small preview image per media item, made once on first view.
CREATE TABLE IF NOT EXISTS ss2_thumbs (
  media_id CHAR(36) PRIMARY KEY,
  jpeg MEDIUMBLOB NOT NULL
) ENGINE=InnoDB;

-- Settings people change in the app, e.g. the reel rules.
CREATE TABLE IF NOT EXISTS ss2_settings (
  k VARCHAR(64) PRIMARY KEY,
  v JSON NOT NULL,
  updated_by VARCHAR(128) NOT NULL,
  updated_at VARCHAR(32) NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Dec 2026: on-screen reel hook (from Marva Post Studio's hook rules).
ALTER TABLE ss2_posts ADD COLUMN IF NOT EXISTS hook VARCHAR(200) NOT NULL DEFAULT '' AFTER site_path;
-- Dec 2026: search-ranked video title (YouTube Shorts, Facebook Reels).
ALTER TABLE ss2_posts ADD COLUMN IF NOT EXISTS title VARCHAR(160) NOT NULL DEFAULT '' AFTER hook;
ALTER TABLE ss2_posts ADD COLUMN IF NOT EXISTS draft_angle TEXT NULL;
ALTER TABLE ss2_posts ADD COLUMN IF NOT EXISTS reel_recipe JSON NULL;
-- Dec 2026: safe-area check of the finished reel (destination, warnings, a person's OK).
ALTER TABLE ss2_posts ADD COLUMN IF NOT EXISTS safe_area JSON NULL;

-- Dec 2026: per-post performance read from Metricool (views, watch time, engagement), one row per published item.
CREATE TABLE IF NOT EXISTS ss2_post_stats (
  network VARCHAR(16) NOT NULL,
  network_id VARCHAR(128) NOT NULL,
  kind VARCHAR(16) NOT NULL,
  post_id CHAR(36) NULL,
  published_at VARCHAR(32) NULL,
  text TEXT NOT NULL,
  url VARCHAR(1024) NULL,
  views INT NULL,
  reach INT NULL,
  likes INT NULL,
  comments INT NULL,
  shares INT NULL,
  clicks INT NULL,
  avg_watch_seconds DOUBLE NULL,
  fetched_at VARCHAR(32) NOT NULL,
  PRIMARY KEY (network, network_id),
  INDEX idx_stats_published (published_at),
  INDEX idx_stats_post (post_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

ALTER TABLE ss2_post_stats
  ADD COLUMN IF NOT EXISTS watch_ratio DOUBLE NULL AFTER avg_watch_seconds,
  ADD COLUMN IF NOT EXISTS social_actions INT NULL AFTER watch_ratio;
