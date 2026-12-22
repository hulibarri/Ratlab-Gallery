import { neon } from '@neondatabase/serverless';
import { handler } from './counter.mjs';

export default handler(async section => {
  const sql = neon(process.env.DATABASE_URL, {
    fetchOptions: { signal: AbortSignal.timeout(8000) }
  });
  await sql`
    INSERT INTO gallery_analytics.daily_views AS counts (eastern_day, section, views)
    VALUES ((statement_timestamp() AT TIME ZONE 'America/New_York')::date, ${section}, 1)
    ON CONFLICT (eastern_day, section) DO UPDATE SET views = counts.views + 1
  `;
});
