-- Optional display text for a blog post's external link
ALTER TABLE blog_posts ADD COLUMN IF NOT EXISTS external_link_text text;
