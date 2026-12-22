-- Shows one TOTAL per day and the breakdown by screen.
SELECT * FROM gallery_analytics.daily_report
ORDER BY eastern_day DESC, (section = 'TOTAL') DESC, views DESC, section;

-- Last 30 Eastern calendar days including today.
SELECT section, sum(views) AS views
FROM gallery_analytics.daily_views
WHERE eastern_day >= (now() AT TIME ZONE 'America/New_York')::date - 29
GROUP BY section
ORDER BY views DESC, section;
