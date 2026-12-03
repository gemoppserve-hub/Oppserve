-- Keep an official homepage registered once, even when concurrent editors submit it.
CREATE UNIQUE INDEX IF NOT EXISTS idx_sources_homepage_url_unique
  ON sources(lower(homepage_url))
  WHERE homepage_url IS NOT NULL;
