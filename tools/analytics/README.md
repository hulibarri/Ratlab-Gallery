# RatLab Gallery Analytics

Open the RatLab Gallery Analytics project in Neon. Under SQL Editor, run the first query in `report.sql` to see each day's totals and category counts. Run the second for the most viewed sections in the past 30 days.

Each row in `gallery_analytics.daily_views` holds a date in US Eastern time, a section name and the view count. Only the database owner and authorized database administrators can read this data. No reporting URL is exposed. The application does not log requests. The hosting providers receive network details to service requests and may maintain operational logs.

The Gallery sends an allowed screen name as plain text. It omits cookies, credentials and the referrer. The server honors Do Not Track and Global Privacy Control by skipping those views. The app counts screen opens, including repeat visits. It does not measure people. Browser blockers, network failures, opt outs, automated requests and forged origins may affect these totals.

The collector enforces an exact origin and category, a small body size limit and a burst limit per process. The origin is a browser restriction. It cannot authenticate scripted callers. Keep this endpoint separate from account functions and review Neon usage if traffic increases. Ongoing traffic can prevent automatic sleep.

## Deployment

The project uses the default database and primary branch. The initial setup in `schema.sql` has already run. To reproduce the collector build on a fresh checkout with Node 24 and zip installed, run `npm ci`, `npm test`, then `npm run build`. Deploy `build/bundle.zip` to the Neon function named `views` on this project only, using Node.js 24. Neon injects the database connection at runtime. No local credentials are needed for the build or tests.
