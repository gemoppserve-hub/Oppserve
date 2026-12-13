-- Two weekly discovery days, two refinement days, and one day for each remaining
-- core function. Classification is the text-only optional follow-up each day.
UPDATE weekly_research_schedule
SET task_type = CASE weekday
  WHEN 0 THEN 'discover'
  WHEN 1 THEN 'refine'
  WHEN 2 THEN 'verify'
  WHEN 3 THEN 'update'
  WHEN 4 THEN 'discover'
  WHEN 5 THEN 'refine'
  WHEN 6 THEN 'publish'
END,
secondary_task_type = 'classify',
updated_at = '2026-12-13T00:00:00Z';
