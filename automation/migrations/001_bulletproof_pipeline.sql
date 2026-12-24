-- Run once in Cloudflare D1:
--   npx wrangler d1 execute smallspacegym --remote --file=./migrations/001_bulletproof_pipeline.sql

-- 1. Track repeated errors and preserve Viability Checker grounding evidence
ALTER TABLE topics ADD COLUMN error_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE topics ADD COLUMN last_error TEXT;
ALTER TABLE topics ADD COLUMN grounding_json TEXT;

-- 2. Store literal visual spec, optional reference image URL, generation metadata,
--    and optional R2 keys / separate Pinterest pin image
ALTER TABLE page_content ADD COLUMN visual_spec TEXT;
ALTER TABLE page_content ADD COLUMN reference_image_url TEXT;
ALTER TABLE page_content ADD COLUMN image_attempts INTEGER NOT NULL DEFAULT 0;
ALTER TABLE page_content ADD COLUMN image_model TEXT;
ALTER TABLE page_content ADD COLUMN image_key TEXT;
ALTER TABLE page_content ADD COLUMN pin_image_base64 TEXT;
ALTER TABLE page_content ADD COLUMN pin_image_key TEXT;

-- 3. Daily Cloudflare Workers AI Neuron budget tracking (10,000 free/day)
CREATE TABLE IF NOT EXISTS daily_usage (
  day TEXT NOT NULL,
  model TEXT NOT NULL,
  calls INTEGER NOT NULL DEFAULT 0,
  neurons REAL NOT NULL DEFAULT 0,
  PRIMARY KEY (day, model)
);
