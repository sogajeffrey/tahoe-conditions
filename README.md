# Tahoe Conditions — tahoe.jeffventures.org

A single-page dashboard showing, at a glance:

- **Roads to Tahoe** — Caltrans chain controls & active closures for I-80
  (Donner Pass), US-50 (Echo Summit), SR-89, SR-267 and SR-28. Each road
  card also states the rule for passenger cars explicitly (e.g. chains
  required / no chains required).
- **Resorts** — lift status (via Liftie) + 3-day snow forecast for 13 Tahoe
  resorts: Palisades Tahoe, Heavenly, Northstar, Kirkwood, Sierra-at-Tahoe,
  Sugar Bowl, Mt. Rose, Boreal, Diamond Peak, Homewood, Donner Ski Ranch,
  Soda Springs, Tahoe Donner.
- **Weather** — today + 3-day forecast for Truckee, South Lake Tahoe,
  Palisades Tahoe, Heavenly and Kirkwood.

Hosted entirely on the **Cloudflare Workers free tier** — no server, no keys,
no paid services. The Worker serves the page and fetches all the live data
server-side (which also avoids browser CORS problems).

## How it works

```
Browser ──► Worker (tahoe.jeffventures.org)
              ├─ /api/conditions ──► Caltrans CWWP2 chain controls (D3 JSON, 1-min refresh)
              │                    ├─ Caltrans CWWP2 lane closures (D3 JSON)
              │                    ├─ Caltrans roadscell.php text conditions (per highway)
              │                    ├─ Liftie per-resort lift status (best effort)
              │                    └─ Open-Meteo forecast (one multi-location call)
              └─ /* ──► static index.html from ./public
```

- `/api/conditions` is cached for **5 minutes** (Cache API + `Cache-Control`),
  so repeat visitors don't hammer the sources.
- One conditions call makes ~22 upstream fetches (13 Liftie + 5 roadscell +
  2 CWWP2 + 1 Open-Meteo), under the Workers free-tier limit of 50
  subrequests per request.
- If Liftie can't be reached (it sits behind bot protection), that resort
  shows "Status unavailable" with a link to the resort site — the page never
  guesses open/closed.
- The page auto-refreshes every 10 minutes. Without the Worker (e.g. the
  preview), it fetches the Open-Meteo forecast directly in the browser and
  shows labeled sample road data from Nov 30, 2026.

## Files

| File | What it is |
|---|---|
| `public/index.html` | The whole dashboard (HTML + CSS + JS, no framework) |
| `src/worker.js` | Worker: serves the page, aggregates `/api/conditions` |
| `wrangler.toml` | Worker name, entrypoint, static-assets config |
| `README.md` | This guide |

## Deploy (Jeff — on your Cloudflare account)

### 1. Prerequisites

- A Cloudflare account with the **jeffventures.org** zone active on
  Cloudflare (DNS managed there).
- Node.js 18+ and npm on your Mac (`node -v` to check; install from
  https://nodejs.org if needed).

### 2. Deploy the Worker

```bash
cd ~/tahoe-site            # wherever you put these files
npx wrangler login         # opens Cloudflare in your browser — approve it
npx wrangler deploy        # uploads the Worker + the page
```

First deploy gives you a `*.workers.dev` URL, e.g.
`https://tahoe-conditions.<your-subdomain>.workers.dev`. Open it and check
that the page loads and `/api/conditions` returns JSON
(`https://<that-url>/api/conditions`).

### 3. Attach tahoe.jeffventures.org

In the Cloudflare dashboard:

1. **Workers & Pages** → click **tahoe-conditions** → **Settings** →
   **Domains** → **Add custom domain** → enter `tahoe.jeffventures.org` →
   **Add domain**. Cloudflare creates the DNS record for you.
2. (Alternative: add a `CNAME` in **DNS → Records**: name `tahoe`, target
   `tahoe-conditions.<your-subdomain>.workers.dev`, proxied/on.)

Wait a minute for DNS, then open https://tahoe.jeffventures.org. The lock
icon should show a valid certificate — Cloudflare issues it automatically.

### 4. Verify

- Page loads, "Live · via Cloudflare Worker" pill is green.
- Roads show chain-control badges (R-0 = open, R-1/R-2/R-3 = chains).
- Resorts show lift counts; any resort Liftie can't reach says
  "Status unavailable" instead of guessing.
- `/api/health` returns `{"ok": true, ...}`.

### 5. Updating later

Edit `public/index.html` or `src/worker.js`, then run
`npx wrangler deploy` again. That's it — no server to restart.

## Free-tier limits to know about

- **100,000 requests/day** on the Workers free tier. Each page load is
  ~2 requests (page + API call), and the API response is cached 5 minutes,
  so this site would need ~50k visitors/day to come close. No risk of a bill
  — Cloudflare doesn't charge overages on the free tier; requests past the
  limit just get an error page until the next day.
- **CPU time**: 10 ms per request on free tier (the aggregation is mostly
  waiting on upstream fetches, which don't count against CPU).
- **No Cron Triggers on free tier** — not needed; data is fetched on demand
  and cached.
- **No secrets/keys** — every source here is a free public feed.

## Data sources (all verified live Nov 30, 2026)

| Source | URL | What it gives | Notes |
|---|---|---|---|
| Caltrans CWWP2 chain controls | `https://cwwp2.dot.ca.gov/data/d3/cc/ccStatusD03.json` | Per-point chain status (R-0…R-3, TS, VM) for District 3, refreshed every minute | Free public feed, no key |
| Caltrans CWWP2 lane closures | `https://cwwp2.dot.ca.gov/data/d3/lcs/lcsStatusD03.json` | Active/planned lane closures with start/end times | Filtered to active closures in Placer/Nevada/El Dorado counties |
| Caltrans road conditions text | `https://roads.dot.ca.gov/roadscell.php?roadnumber=80` (80/50/89/267/28) | Human-readable conditions per highway | HTML, parsed server-side |
| Liftie | `https://liftie.info/api/resort/<slug>` | Per-resort lift open/closed counts | **Blocked from some networks by bot protection (403)** — the Worker tries it with a 4 s timeout and degrades gracefully. If a resort is always "unavailable", its Liftie slug may be wrong; check https://liftie.info and fix the slug in `src/worker.js` (`RESORTS`) |
| OpenSkiMap | `https://api.openskimap.org/search` | Resort lift/run totals, coordinates, official sites | Static data only — no live lift status. Used to verify the resort list; totals are hardcoded in the page/Worker |
| Open-Meteo | `https://api.open-meteo.com/v1/forecast` | 4-day forecast + current conditions | Free, no key, CORS-enabled |

## Troubleshooting

- **Page loads but roads say "Status unavailable"**: check
  `/api/conditions` in your browser. If it 502s, an upstream source is down
  (usually Caltrans or Liftie). The page keeps working off the other sources.
- **Resort lift status always unavailable**: Liftie is likely blocking the
  Worker's requests, or a slug is wrong. Open
  `https://liftie.info/api/resort/<slug>` in your browser — if it loads there
  but not via the Worker, it's bot protection; the resort links still work.
- **Custom domain shows a Cloudflare error**: DNS can take a few minutes.
  Check **DNS → Records** for the `tahoe` record and that the Worker has the
  custom domain attached under **Settings → Domains**.
- **`wrangler deploy` fails on the assets binding**: make sure your wrangler
  is recent (`npx wrangler --version`, want 3.x+). `npm i -g wrangler` to
  upgrade.
