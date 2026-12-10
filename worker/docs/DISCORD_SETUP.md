# Authorized Discord connectivity (bot, not a personal token)

**Not needed for the iPhone staging tests.** Staging uses the synthetic test source until the two STAGING_DISCORD_* secrets
exist. Do this when you are ready for phase 3, or for the shadow period.

The watcher reads Discord only as a **bot** that a server admin invited. It never uses a personal account token.
That would break Discord's terms, and `ALLOW_PERSONAL_TOKEN` stays "0". The bot only reads. It never posts, reacts or joins voice.

## Who has to do what
- **Vincent:** creates the bot (any Discord account can) and runs the check.
- **A server admin** (someone with "Manage Server" in the server we watch) opens the invite link once. If Vincent is
  not an admin there, send the admin the link and a one-line explanation: "read-only bot that watches for drop
  announcements; permissions: View Channels + Read Message History only".

## Steps (about 10 minutes)
1. https://discord.com/developers/applications > **New Application**. Name it, for example "RatLab Watch".
2. **Bot** tab:
   - **Reset Token** and copy the token. It is shown once. Keep it only in a password manager.
   - Turn **Public Bot** off, so only you can invite it.
   - Under **Privileged Gateway Intents**, turn on **Message Content Intent**. Without it, messages arrive empty.
     Bots in fewer than 100 servers need no review by Discord.
3. **Installation** tab: install link "None" (we use the link below).
4. Invite link: the check tool prints it. It looks like
   `https://discord.com/oauth2/authorize?client_id=<APP_ID>&scope=bot&permissions=66560`
   where 66560 = View Channels (1024) + Read Message History (65536). Nothing else.
5. The admin opens it, picks the server and approves. If a watched channel is private, the admin also gives the bot's
   role (or the bot) View Channel + Read Message History on that channel.
6. Get the channel IDs: Discord > Settings > Advanced > **Developer Mode** on. Right-click each channel > Copy Channel ID.
7. Optional: run the check on any computer with Node 18+ (read-only; the token is not saved). Without a computer, skip
   this: after step 8 the staging health panel runs the same checks from the watcher itself.
   ```
   cd worker
   DISCORD_BOT_TOKEN='paste-token' node tools/discord-check.mjs <mainChannelId> [<otherChannelId> ...]
   ```
   On Windows PowerShell: `$env:DISCORD_BOT_TOKEN='paste-token'; node tools/discord-check.mjs <id>`, then
   `Remove-Item Env:DISCORD_BOT_TOKEN`. Every line must say OK.
8. In GitHub (works in Safari): Settings > Secrets and variables > Actions > New secret: `STAGING_DISCORD_TOKEN` (the bot
   token) and `STAGING_DISCORD_CHANNEL_ID`. Then staging is redeployed with the Discord source (needs your OK).
9. After the staging deploy: health panel > Discord check (`/admin/discord-check`). It repeats the same checks from the
   watcher itself, every 6 hours, and shows a warning if access is lost.

## If something goes wrong
- "not a bot token": you copied a user token. Stop and use the Bot tab token.
- 403 on a channel: the bot is not in that server, or the channel hides it from the bot's role.
- Messages arrive empty: the Message Content intent is off.
- Token leaked: Developer Portal > Bot > Reset Token, then update the secret. The old token stops working at once.
