-- Apartment Paws pivot migration: resets old gym categories/topics cleanly
-- and seeds the 5 validated stock-only pet boards + 25 starter problem-solver topics.
-- Run once in Cloudflare D1:
--   npx wrangler d1 execute smallspacegym --remote --file=./migrations/003_apartment_paws_pivot.sql

-- 1. Clear old Small Space Gym queue & records in foreign-key-safe order
DELETE FROM review_queue;
DELETE FROM published_pages;
DELETE FROM page_content;
DELETE FROM run_log;
DELETE FROM topics;
DELETE FROM categories;

-- 2. Register the 5 Apartment Paws boards (all stock-only, 0 AI images)
INSERT INTO categories (slug, name, board_slug, flagship_url, validated) VALUES
  ('pet-hair-sofa-protection', 'Pet Hair & Sofa Protection', 'pet-hair-sofa-protection', '/pet-hair-sofa-protection.html', 1),
  ('senior-dog-joint-comfort', 'Senior Dog Joint & Floor Comfort', 'senior-dog-joint-comfort', '/senior-dog-joint-comfort.html', 1),
  ('apartment-dog-enrichment', 'Bored Dog & Quiet Enrichment', 'apartment-dog-enrichment', '/apartment-dog-enrichment.html', 1),
  ('cat-window-corners', 'Cat Window & Scratch-Safe Corners', 'cat-window-corners', '/cat-window-corners.html', 1),
  ('mess-free-feeding-odor', 'Mess-Free Feeding & Odor Control', 'mess-free-feeding-odor', '/mess-free-feeding-odor.html', 1);

-- 3. Seed 25 strong problem-first starter topics (5 per board)
INSERT OR IGNORE INTO topics (category_slug, keyword, title, source, status) VALUES
  -- Pet Hair & Sofa Protection
  ('pet-hair-sofa-protection', 'Rubber Bristle Broom for Pulling Dog Hair Out of Apartment Rugs', 'Rubber Bristle Broom for Pulling Dog Hair Out of Apartment Rugs', 'seed', 'proposed'),
  ('pet-hair-sofa-protection', 'Waterproof Washable Throw Blanket for Shedding Dogs on Linen Sofas', 'Waterproof Washable Throw Blanket for Shedding Dogs on Linen Sofas', 'seed', 'proposed'),
  ('pet-hair-sofa-protection', 'Reusable Static Brush Tool for Clearing Cat Fur Off Velvet Cushions', 'Reusable Static Brush Tool for Clearing Cat Fur Off Velvet Cushions', 'seed', 'proposed'),
  ('pet-hair-sofa-protection', 'Washable Muddy-Paw Runner Mat Right Inside an Apartment Entryway', 'Washable Muddy-Paw Runner Mat Right Inside an Apartment Entryway', 'seed', 'proposed'),
  ('pet-hair-sofa-protection', 'Tightly Woven Cotton Duvet Cover That Resists Embedded Pet Hair', 'Tightly Woven Cotton Duvet Cover That Resists Embedded Pet Hair', 'seed', 'proposed'),

  -- Senior Dog Joint & Floor Comfort
  ('senior-dog-joint-comfort', 'Low Step-In Orthopedic Foam Dog Bed With Waterproof Inner Liner', 'Low Step-In Orthopedic Foam Dog Bed With Waterproof Inner Liner', 'seed', 'proposed'),
  ('senior-dog-joint-comfort', 'Padded Folding Sofa Ramp for Older Small Dogs in Living Rooms', 'Padded Folding Sofa Ramp for Older Small Dogs in Living Rooms', 'seed', 'proposed'),
  ('senior-dog-joint-comfort', 'Washable Non-Slip Rug Pads That Keep Hardwood Safe for Senior Dogs', 'Washable Non-Slip Rug Pads That Keep Hardwood Safe for Senior Dogs', 'seed', 'proposed'),
  ('senior-dog-joint-comfort', 'Raised Ceramic Bowl Stand to Ease Neck Strain for Aging Dogs', 'Raised Ceramic Bowl Stand to Ease Neck Strain for Aging Dogs', 'seed', 'proposed'),
  ('senior-dog-joint-comfort', 'Cooling Breathable Bolster Bed for Warm Apartment Floors in Summer', 'Cooling Breathable Bolster Bed for Warm Apartment Floors in Summer', 'seed', 'proposed'),

  -- Bored Dog & Quiet Enrichment
  ('apartment-dog-enrichment', 'Textured Silicone Lick Mat With Suction Cups for Calm Indoor Afternoons', 'Textured Silicone Lick Mat With Suction Cups for Calm Indoor Afternoons', 'seed', 'proposed'),
  ('apartment-dog-enrichment', 'Slow-Feeder Puzzle Bowl for Fast Eaters in Small Apartments', 'Slow-Feeder Puzzle Bowl for Fast Eaters in Small Apartments', 'seed', 'proposed'),
  ('apartment-dog-enrichment', 'Calming Donut Shag Bed Corner for Restless Dogs When Guests Visit', 'Calming Donut Shag Bed Corner for Restless Dogs When Guests Visit', 'seed', 'proposed'),
  ('apartment-dog-enrichment', 'Indoor Towel-Roll Scent Game for Rainy Apartment Days', 'Indoor Towel-Roll Scent Game for Rainy Apartment Days', 'seed', 'proposed'),
  ('apartment-dog-enrichment', 'Quiet Rubber Chew Rotation Basket That Stays Off the Living Room Floor', 'Quiet Rubber Chew Rotation Basket That Stays Off the Living Room Floor', 'seed', 'proposed'),

  -- Cat Window & Scratch-Safe Corners
  ('cat-window-corners', 'Tall Weighted Sisal Post Next to Sofa Arms to Stop Clawing', 'Tall Weighted Sisal Post Next to Sofa Arms to Stop Clawing', 'seed', 'proposed'),
  ('cat-window-corners', 'Discreet Side-Table Litter Box Enclosure for Studio Apartments', 'Discreet Side-Table Litter Box Enclosure for Studio Apartments', 'seed', 'proposed'),
  ('cat-window-corners', 'Clear Peel-Off Scratch Guards for Protecting Rental Sofa Corners', 'Clear Peel-Off Scratch Guards for Protecting Rental Sofa Corners', 'seed', 'proposed'),
  ('cat-window-corners', 'Cardboard Scratch Lounge Placed Beside Sunny Apartment Windows', 'Cardboard Scratch Lounge Placed Beside Sunny Apartment Windows', 'seed', 'proposed'),
  ('cat-window-corners', 'Honeycomb Double-Layer Litter Trapping Mat for Tight Bathroom Corners', 'Honeycomb Double-Layer Litter Trapping Mat for Tight Bathroom Corners', 'seed', 'proposed'),

  -- Mess-Free Feeding & Odor Control
  ('mess-free-feeding-odor', 'Airtight Latching Kibble Storage Bin for Small Pantry Shelves', 'Airtight Latching Kibble Storage Bin for Small Pantry Shelves', 'seed', 'proposed'),
  ('mess-free-feeding-odor', 'Wide Heavy Ceramic Water Bowl That Stops Tipping on Wood Floors', 'Wide Heavy Ceramic Water Bowl That Stops Tipping on Wood Floors', 'seed', 'proposed'),
  ('mess-free-feeding-odor', 'Enzyme Stain Spray Routine for Lifting Lingering Pet Odor Out of Rugs', 'Enzyme Stain Spray Routine for Lifting Lingering Pet Odor Out of Rugs', 'seed', 'proposed'),
  ('mess-free-feeding-odor', 'Elevated Spill-Control Water Bowl With Floating Splash Guard Rim', 'Elevated Spill-Control Water Bowl With Floating Splash Guard Rim', 'seed', 'proposed'),
  ('mess-free-feeding-odor', 'Quiet Bedside HEPA and Carbon Air Purifier Near Indoor Litter Boxes', 'Quiet Bedside HEPA and Carbon Air Purifier Near Indoor Litter Boxes', 'seed', 'proposed');
