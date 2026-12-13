# Soroush Plus Instagram bot — Cloudflare Worker

## Important compatibility note
This is a webhook-based Cloudflare Worker. It does NOT run the old `getUpdates` polling loop.
It calls `setWebhook` using the Soroush endpoint already used by the original bot. Soroush webhook support and the exact `setWebhook` payload must be confirmed for your bot token. The `/setup` endpoint returns the upstream API response; if it fails, message delivery cannot work through this Worker until Soroush webhook support is confirmed.

## Features ported
- `/start`, main menu, creator information, live price lookup
- Instagram URL parsing and FastSaver metadata lookup
- media upload to Soroush using Fetch/FormData
- D1-backed users, blocks, daily quota (20), activity/message logs
- Admin: `/users`, `/block ID`, `/unblock ID`, `/send ID text`, `/all text` (up to 80 users per run), `/factor ID`

Not carried over exactly:
- The Python Persian profanity filter was omitted because its package is not compatible with the JS Worker runtime.
- The previous unlimited threaded broadcast was replaced with a bounded batch of 80 users per command.
- The media response is buffered in memory before upload, within the original 50 MB video / 10 MB photo limits. Very large uploads may hit runtime/memory limits.
- The previous Python code's in-memory data is not migrated automatically. D1 starts with an empty database.

## 1. Create D1
In Cloudflare dashboard: Workers & Pages > D1 SQL Database > Create database.
Name: `soroush-bot-db`.
Copy the database ID and replace `PASTE_D1_DATABASE_ID_HERE` in `wrangler.jsonc`.

Run `schema.sql` in the D1 Console (or locally with Wrangler):
`npx wrangler d1 execute soroush-bot-db --remote --file=./schema.sql`

## 2. Set Worker secrets/variables
In Worker > Settings > Variables and Secrets:
- Secret `BOT_TOKEN`
- Secret `FASTSAVER_API_KEY`
- Secret `WEBHOOK_SECRET` (long random string; used as the webhook URL path)
- Secret `SETUP_SECRET` (another long random string; protects the setup endpoint)
- Variable `ADMIN_ID` (numeric chat ID)

Do not commit these values to GitHub.

## 3. Deploy
Connect the repository to Cloudflare Workers using `wrangler.jsonc` as the configuration.
Deploy the Worker.

## 4. Register webhook
Open this URL once in your browser, replacing the placeholders:
`https://YOUR-WORKER.YOUR-SUBDOMAIN.workers.dev/setup?key=YOUR_SETUP_SECRET`

Check the JSON response. `api_result.ok` must be `true`. If it is false, do not assume webhook registration worked. Save the returned webhook URL privately.

## 5. Test
Open:
`https://YOUR-WORKER.YOUR-SUBDOMAIN.workers.dev/health`
It should return JSON with `ok: true`.
Then send `/start` to the bot.

## Security
- Keep both secrets private.
- If you accidentally expose either secret, rotate it.
- Do not paste BOT_TOKEN or FASTSAVER_API_KEY into chat or GitHub.
