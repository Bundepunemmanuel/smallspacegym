-- Register the new stock-only Pilates & Workout Corners board
-- Run once in Cloudflare D1:
--   npx wrangler d1 execute smallspacegym --remote --file=./migrations/002_pilates_stock_board.sql

-- 1. Track stock photo URL (for dedupe across topics) and photographer credit
ALTER TABLE page_content ADD COLUMN stock_photo_url TEXT;
ALTER TABLE page_content ADD COLUMN stock_credit TEXT;

-- 2. Add the new validated board/category
INSERT OR IGNORE INTO categories (slug, name, board_slug, flagship_url, validated)
VALUES (
  'pilates-workout-corners',
  'Small-Space Pilates & Workout Corners',
  'pilates-workout-corners',
  '/pilates-workout-corners.html',
  1
);

-- 3. Seed starter topics (go through Viability Checker -> Writer -> Stock-only Image Picker -> Blind QA -> Assembler)
INSERT OR IGNORE INTO topics (category_slug, keyword, title, source, status) VALUES
  ('pilates-workout-corners', 'Minimalist Apartment Pilates Mat and Resistance Band Corner', 'Minimalist Apartment Pilates Mat and Resistance Band Corner', 'seed', 'proposed'),
  ('pilates-workout-corners', 'Bedroom Yoga Mat and Light Dumbbell Corner Setup', 'Bedroom Yoga Mat and Light Dumbbell Corner Setup', 'seed', 'proposed'),
  ('pilates-workout-corners', 'Ankle Weights and Fabric Bands Stored in One Woven Basket', 'Ankle Weights and Fabric Bands Stored in One Woven Basket', 'seed', 'proposed'),
  ('pilates-workout-corners', 'Compact Home Stretching Corner with Foam Roller and Yoga Block', 'Compact Home Stretching Corner with Foam Roller and Yoga Block', 'seed', 'proposed'),
  ('pilates-workout-corners', 'Walking Pad and Rolled Mat Corner for a Small Living Room', 'Walking Pad and Rolled Mat Corner for a Small Living Room', 'seed', 'proposed'),
  ('pilates-workout-corners', 'Pilates Ring and Stability Ball Corner for Studio Apartments', 'Pilates Ring and Stability Ball Corner for Studio Apartments', 'seed', 'proposed');
