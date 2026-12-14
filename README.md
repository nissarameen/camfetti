# Camfetti

Camfetti is a Christmas party camera web app. Friends join a room with a code or QR and a nickname, shoot with film filters, make photo-booth strips, play side quests and share one album. All photos in a room delete themselves 7 days after the room is made.

## How it runs

- `index.html` is the whole app (HTML, CSS and JavaScript). On its own, for example on GitHub Pages, it runs as a demo with pretend friends.
- `src/worker.js` is the backend, a Cloudflare Worker. When the app is served by the Worker it switches to live mode with real rooms, uploads, votes and quests.
  - **D1** stores rooms, members, photo records and votes.
  - **R2** stores the photo files.
  - A daily cron at 03:00 UTC deletes rooms older than 7 days, with their photos, members and votes. An R2 lifecycle rule deletes photo files after 7 days as a backup.
- `.github/workflows/deploy.yml` deploys to Cloudflare on every push to `main`. It creates the D1 database and R2 bucket the first time it runs.

## Setting up Cloudflare (one time)

1. Create a free Cloudflare account. Open **Workers & Pages** once so your `workers.dev` subdomain is set up.
2. Turn on **R2** in the dashboard. Cloudflare may ask for a card, but 10 GB of storage is free.
3. Make an API token under **My Profile → API Tokens → Create Custom Token** with these account permissions:
   - Workers Scripts: Edit
   - D1: Edit
   - Workers R2 Storage: Edit
   - Account Settings: Read
4. In this GitHub repo, go to **Settings → Secrets and variables → Actions** and add:
   - `CLOUDFLARE_API_TOKEN`
   - `CLOUDFLARE_ACCOUNT_ID` (shown on the right of the Workers & Pages overview)
5. Re-run the **Deploy to Cloudflare** workflow, or push any change. The app will be live at `https://camfetti.<your-subdomain>.workers.dev`.

## API

| Method | Path | What it does |
| --- | --- | --- |
| POST | `/api/rooms` | Create a room (`name`, `date`, `film`, `nick`) |
| POST | `/api/rooms/:code/join` | Join with a nickname |
| GET | `/api/rooms/:code` | Room details and members |
| POST | `/api/rooms/:code/pick` | Set your color for the color hunt |
| GET | `/api/rooms/:code/photos` | Album (photos stay hidden in film mode until the host ends the party) |
| POST | `/api/rooms/:code/photos` | Upload a photo, strip or quest grid (multipart `file`, `kind`, `mission`, `meta`) |
| POST | `/api/photos/:id/vote` | Toggle your vote |
| POST | `/api/rooms/:code/end` | End the party (host only) |
| GET | `/img/:key` | Photo file from R2 |

Calls after joining send the member token in the `x-token` header.

## Local development

```sh
npm install --no-save wrangler@4
mkdir -p public && cp index.html qrcode.js public/
sed -i 's/__D1_ID__/00000000-0000-0000-0000-000000000000/' wrangler.jsonc   # local only, don't commit
npx wrangler dev --local --test-scheduled
```

Open http://localhost:8787. To run the 7-day cleanup by hand, visit `/__scheduled?cron=0+3+*+*+*`.

`qrcode.js` is [qrcode-generator](https://github.com/kazuhikoarase/qrcode-generator) by Kazuhiko Arase (MIT).
