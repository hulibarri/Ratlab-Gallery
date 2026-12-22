BEGIN;

CREATE SCHEMA gallery_analytics AUTHORIZATION CURRENT_USER;

CREATE TABLE gallery_analytics.daily_views (
  eastern_day date NOT NULL,
  section text NOT NULL CHECK (section IN (
    'now', 'archive', 'putter', 'guides', 'howto', 'circlet', 'food',
    'models', 'drops', 'h26', 'links', 'privacy', 'terms', 'search'
  )),
  views bigint NOT NULL CHECK (views > 0),
  PRIMARY KEY (eastern_day, section)
);

ALTER TABLE gallery_analytics.daily_views ENABLE ROW LEVEL SECURITY;

CREATE VIEW gallery_analytics.daily_report WITH (security_invoker = true) AS
SELECT eastern_day, COALESCE(section, 'TOTAL') AS section, SUM(views)::bigint AS views
FROM gallery_analytics.daily_views
GROUP BY GROUPING SETS ((eastern_day, section), (eastern_day))
ORDER BY eastern_day DESC, GROUPING(section) DESC, section;

COMMIT;
