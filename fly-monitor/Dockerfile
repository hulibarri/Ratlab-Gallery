# Unmodified headed Chromium under xvfb (same setup as the approved soak). No stealth, no proxy.
FROM mcr.microsoft.com/playwright:v1.65.2-noble
WORKDIR /app
COPY package.json ./
RUN npm install --omit=dev --no-audit --no-fund
COPY src ./src
ENV NODE_ENV=production
# xvfb-run gives Chromium a virtual display so it runs headed, exactly as in runs 48161200989 and 48162426906.
CMD ["xvfb-run", "-a", "node", "src/monitor.mjs"]
