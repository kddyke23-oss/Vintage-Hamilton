-- ─── "Updated" tracking for the evening Daily Digest ───────────────────────
-- The front end stamps edited_at whenever a Blog post or Calendar event is
-- edited by its author/admin (not for comment on/off toggles, removals, or
-- clubhouse workflow changes). daily-digest lists anything edited since the
-- last digest that was NOT itself created in that window.
ALTER TABLE blog_posts      ADD COLUMN IF NOT EXISTS edited_at timestamptz;
ALTER TABLE calendar_events ADD COLUMN IF NOT EXISTS edited_at timestamptz;

CREATE INDEX IF NOT EXISTS idx_blog_posts_edited_at      ON blog_posts (edited_at)      WHERE edited_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_calendar_events_edited_at ON calendar_events (edited_at) WHERE edited_at IS NOT NULL;
