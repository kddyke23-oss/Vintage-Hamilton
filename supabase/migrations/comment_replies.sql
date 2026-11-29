-- ─── Threaded replies on Blog + Calendar comments ───────────────────────────
-- A comment can now be a reply to another comment. parent_comment_id always
-- points at the TOP-LEVEL comment of the conversation (two levels only), so a
-- reply to a reply is stored under the same root and the thread stays grouped.
-- NULL = an ordinary top-level comment (all existing rows).
--
-- Run in the Supabase SQL Editor BEFORE deploying the new front-end build.

-- blog_comments.id type isn't defined in the repo, so match whatever it is.
DO $$
DECLARE t text;
BEGIN
  SELECT format_type(a.atttypid, a.atttypmod) INTO t
  FROM pg_attribute a
  WHERE a.attrelid = 'public.blog_comments'::regclass AND a.attname = 'id';

  EXECUTE format(
    'ALTER TABLE public.blog_comments ADD COLUMN IF NOT EXISTS parent_comment_id %s REFERENCES public.blog_comments(id) ON DELETE CASCADE',
    t
  );
  -- reply_to_comment_id = the exact comment being answered (may be a reply),
  -- used to notify that comment's author. parent_comment_id stays the thread root.
  EXECUTE format(
    'ALTER TABLE public.blog_comments ADD COLUMN IF NOT EXISTS reply_to_comment_id %s REFERENCES public.blog_comments(id) ON DELETE SET NULL',
    t
  );
END $$;

ALTER TABLE public.calendar_comments
  ADD COLUMN IF NOT EXISTS parent_comment_id bigint REFERENCES public.calendar_comments(id) ON DELETE CASCADE,
  ADD COLUMN IF NOT EXISTS reply_to_comment_id bigint REFERENCES public.calendar_comments(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS idx_blog_comments_parent     ON public.blog_comments (parent_comment_id);
CREATE INDEX IF NOT EXISTS idx_calendar_comments_parent ON public.calendar_comments (parent_comment_id);

-- Integrity: a reply must belong to the same post/event as its parent, and the
-- parent must itself be top-level (no deeper nesting).
CREATE OR REPLACE FUNCTION enforce_blog_comment_parent() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.parent_comment_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM blog_comments p
    WHERE p.id = NEW.parent_comment_id AND p.post_id = NEW.post_id AND p.parent_comment_id IS NULL
  ) THEN
    RAISE EXCEPTION 'Invalid parent comment';
  END IF;
  RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION enforce_calendar_comment_parent() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.parent_comment_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM calendar_comments p
    WHERE p.id = NEW.parent_comment_id AND p.event_id = NEW.event_id AND p.parent_comment_id IS NULL
  ) THEN
    RAISE EXCEPTION 'Invalid parent comment';
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS blog_comment_parent_check ON blog_comments;
CREATE TRIGGER blog_comment_parent_check
  BEFORE INSERT ON blog_comments
  FOR EACH ROW EXECUTE FUNCTION enforce_blog_comment_parent();

DROP TRIGGER IF EXISTS calendar_comment_parent_check ON calendar_comments;
CREATE TRIGGER calendar_comment_parent_check
  BEFORE INSERT ON calendar_comments
  FOR EACH ROW EXECUTE FUNCTION enforce_calendar_comment_parent();
