# Tahoe Conditions — tahoe.jeffventures.org

A single-page dashboard showing, at a glance:

- **Roads to Tahoe & Mammoth** — Caltrans chain controls & active
  closures for I-80 (Donner Pass), US-50 (Echo Summit), SR-89, SR-267 and
  SR-28, plus US-395, SR-203 and SR-158 down to Mammoth Lakes and June
  Lake. Each road card also states the rule for passenger cars explicitly
  (e.g. chains required / no chains required).
- **Resorts** — lift status (direct from the resort where available, Liftie
  fallback for resorts with no direct source) + parking reservation flags
  + resort-reported snow (Alterra resorts) + 3-day snow forecast for 19
  resorts: the 13 Tahoe resorts plus Mammoth Mountain, June Mountain, and
  four Cali/Indy Pass resorts in the Sierra — Bear Valley, China Peak,
  Dodge Ridge, Mt. Shasta Ski Park. A pass filter (All / Ikon / Epic /
  Indy / Cali / Independent) with counts filters the resort grid; every
  card shows its pass badges, and every resort name links to its official
  site.
- **Weather** — today + next 6 days for Truckee, South Lake Tahoe,
  Palisades Tahoe, Heavenly, Kirkwood, Mammoth Lakes and June Lake.
  Headline snowfall from the National Weather Service; model range, snow
  level and day/night split from Open-Meteo. The same pass filter chips
  sit above the weather cards and share one selection with the resort
  grid: a place shows when any resort it serves is on the picked pass
  (Truckee serves six resorts; South Lake Tahoe serves Heavenly +
  Sierra-at-Tahoe; the other five places serve one resort each). Counts:
  All 7, Ikon 5, Epic 4, Indy 1, Cali 1, Independent 1. Pure client-side
  filtering — zero extra fetches.
- **Best powder bets** — one AI pick per pass (Ikon / Epic / Indy) every
  morning, from the same live snow and lift data. Runs once a day at
  6:00 AM PT; if today's run hasn't happened yet, yesterday's picks show
  with their date. See "Best powder bets" below.

Hosted entirely on the **Cloudflare Workers free tier** — no server, no keys,
no paid services. The Worker serves the page and fetches all the live data
server-side (which also avoids browser CORS problems).

## How it works

```
Browser ──► Worker (tahoe.jeffventures.org)
              ├─ /api/conditions ──► Caltrans CWWP2 chain controls (D3 + D9 JSON, 1-min refresh)
              │                    ├─ Caltrans CWWP2 lane closures (D3 + D9 JSON)
              │                    ├─ Caltrans roadscell.php text conditions (per highway)
              │                    ├─ Direct lift status: Alterra mtnpowder feed (Palisades,
              │                    │  Mammoth, June — also carries resort-reported snow),
              │                    │  Vail status pages (Heavenly/Northstar/Kirkwood),
              │                    │  POWDR JSON API (Boreal/Soda Springs),
              │                    │  resort status pages, parsed as HTML (Sierra-at-Tahoe,
              │                    │  Sugar Bowl, Mt. Rose, Diamond Peak, Homewood,
              │                    │  Donner Ski Ranch, Tahoe Donner)
              │                    ├─ NWS grid forecast (7 places, headline snowfall)
              │                    └─ Open-Meteo multi-model forecast + hourly snow level
              ├─ /api/powder-bets ──► Durable Object (latest + previous daily summary)
              └─ /* ──► static index.html from ./public

Cron Trigger (daily 14:00 UTC = 06:00 PST / 07:00 PDT) ──► Worker.scheduled()
              ──► lifts + forecast for the 12 Ikon/Epic/Indy resorts
              ──► Workers AI, one call for all three passes
              ──► validated against the facts ──► Durable Object
```

- `/api/conditions` is cached for **5 minutes** (Cache API + `Cache-Control`),
  so repeat visitors don't hammer the sources.
- One conditions call makes **~42 upstream fetches** (18 lift/status +
  7 NWS + 9 roadscell + 6 CWWP2 + 2 Open-Meteo), under the Workers
  free-tier limit of 50 subrequests per request. A failed direct lift source
  returns "unavailable" without a retry — except one retry each for the
  Alterra feed step and the POWDR feeds, whose endpoints occasionally return
  an HTML error page or time out (observed live Dec 1, 2026). Worst case
  with all retries: 47 fetches, still under 50. **SR-88 (Kirkwood) was
  added Dec 1, 2026** via Caltrans District 10 feeds (chain controls +
  lane closures for Amador/Alpine counties) + roadscell text.
- Lift status comes direct from the resort where available (see table
  below). **Liftie is NOT attempted** (removed Dec 1, 2026): Liftie is
  bot-blocked from the Worker — every attempt 403s, verified live Dec 1,
  2026 — so the 4 resorts with no direct source (Bear Valley, China Peak,
  Dodge Ridge, Mt. Shasta Ski Park) show "Status unavailable" with a link
  to the resort site. The fallback code is kept in `src/worker.js`
  (`fetchLiftie`/`parseLiftie`); re-enable it in `fetchResortLift` if
  Liftie ever unblocks. A resort no source can reach shows "Status
  unavailable" — the page never guesses open/closed.
- **Season passes:** each resort carries a `passes` array (`ikon` /
  `epic` / `indy` / `cali`, or `[]` for no major pass), verified Dec 1,
  2026 against the official pass rosters (ikonpass.com, epicpass.com /
  Vail, indyskipass.com, thecalipass.com). Sugar Bowl is on Mountain
  Collective, which is not one of the four filter passes, so it shows as
  Independent. The page renders pass badges on each card and a filter chip
  row (All / Ikon / Epic / Indy / Cali / Independent) with per-pass counts.
- **Resort-reported snow:** for the three Alterra resorts (Palisades,
  Mammoth, June) the Worker parses the `SnowReport` from the mtnpowder
  feed it already fetches for lift status — base range, 24h new snow,
  storm total, season total and the resort's conditions text. Zero extra
  fetches. No verified snow source exists for the other resorts (POWDR has
  no snow endpoint; the Vail pages are Akamai-blocked from datacenter
  fetches), so they show no snow line rather than a guess.
- The page auto-refreshes every 10 minutes. Without the Worker (e.g. the
  preview), it fetches the Open-Meteo forecast directly in the browser and
  shows labeled sample road data from Nov 30, 2026.

## Best powder bets (added Dec 6, 2026)

One pick per pass — Ikon, Epic, Indy — generated once a day and shown at
the top of the page.

**How it runs (once a day, no more):** a Cron Trigger in `wrangler.toml`
(`0 14 * * *` = 14:00 UTC = 06:00 PST / 07:00 PDT, morning Pacific time)
fires the Worker's `scheduled()` handler. It builds a facts table for the
12 resorts on the three passes — lift status, resort-reported snow
(Alterra resorts only), and today/tomorrow snowfall from NWS (headline,
where a resort maps to a forecast place) and Open-Meteo (best-match +
model range, snow level, wind) — then makes **one** Workers AI call
(Llama 3.1 8B Instruct) covering all three passes, not one per pass.
One short generation a day is a tiny fraction of the Workers AI free
tier (10,000 Neurons/day).

**Grounding (never invents conditions):** the prompt instructs the model
to use only the numbers in the facts table, with explicit nulls where
data is missing (e.g. the four Indy resorts with no direct lift source
show "lift status unavailable" — the pick weighs their forecast only).
Before storing, `validatePowderSummary()` checks the output against the
facts table: the picked resort must actually be on that pass, and every
cited snowfall/lift number must match a value in the facts (within 0.5"
of rounding). A pick that fails validation is dropped to a null pick with
an honest reason ("Today's pick couldn't be verified against the live
data") — the other passes still store.

**Storage:** a Durable Object (`PowderBets`, in `src/worker.js`) holds the
latest summary plus the previous one. A Durable Object was chosen over KV
on purpose: it needs no pre-created namespace and no ID pasted into
`wrangler.toml`, so the whole feature deploys with a plain push. The
front end reads it from `GET /api/powder-bets` and shows the stored
generation date and time. **If the daily run fails** (an upstream source
is down, the AI call errors, or validation drops everything), the stored
summary is left untouched — the page keeps showing the previous day's
picks, labeled with their date. It never presents a stale pick as fresh,
and it never fabricates a new one.

**Free-tier notes:** Cron Triggers ARE on the Workers free tier — 5 per
account, 10 ms CPU per run, 15 min wall time, 50 subrequests per
invocation (Cloudflare Workers limits page, verified Dec 6, 2026). The
daily run is mostly waiting on upstream fetches, which don't count
against CPU, and it makes ~26–31 fetches (lifts + weather only, no
roads), leaving room for the Durable Object store call. Durable Objects
free tier: 100,000 requests/day, 13,000 GB-s/day — this uses ~2/day.

## Files

| File | What it is |
|---|---|
| `public/index.html` | The whole dashboard (HTML + CSS + JS, no framework) |
| `src/worker.js` | Worker: serves the page, aggregates `/api/conditions`, runs the daily powder-bets cron |
| `wrangler.toml` | Worker name, entrypoint, static-assets config, Workers AI + Durable Object bindings, cron schedule |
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
- Resorts show lift counts; any resort no source can reach says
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
- **Cron Triggers**: on the free tier after all — 5 per account, 10 ms CPU
  per run, 15 min wall time (Cloudflare Workers limits page, Dec 6, 2026).
  This site uses one, for the daily powder-bets run (see above). The
  earlier note saying cron triggers aren't on free tier was wrong.
- **No secrets/keys** — every source here is a free public feed.

## Data sources (Caltrans + OpenSkiMap verified live Nov 30, 2026; direct lift sources, NWS, parking, passes and resort-reported snow verified live Dec 1, 2026)

| Source | URL | What it gives | Notes |
|---|---|---|---|
| Caltrans CWWP2 chain controls | `https://cwwp2.dot.ca.gov/data/d3/cc/ccStatusD03.json`, `.../d9/cc/ccStatusD09.json` and `.../d10/cc/ccStatusD10.json` | Per-point chain status (R-0…R-3, TS, VM) for Districts 3, 9 and 10, refreshed every minute | Free public feed, no key. US-395 is limited to lat 36.5–38.5 (Lone Pine → Bridgeport) — the stretch a Mammoth/June skier drives. SR-88 (Kirkwood, District 10) added Dec 1, 2026 |
| Caltrans CWWP2 lane closures | `https://cwwp2.dot.ca.gov/data/d3/lcs/lcsStatusD03.json`, `.../d9/lcs/lcsStatusD09.json` and `.../d10/lcs/lcsStatusD10.json` | Active/planned lane closures with start/end times | Filtered to active closures in Placer/Nevada/El Dorado (D3), Mono/Inyo (D9) or Amador/Alpine (D10, SR-88) counties |
| Caltrans road conditions text | `https://roads.dot.ca.gov/roadscell.php?roadnumber=80` (80/50/89/267/28/395/203/158/88) | Human-readable conditions per highway | HTML, parsed server-side |
| Alterra mtnpowder feed | `https://v4.mtnfeed.com/resorts/palisades-tahoe.json` (also `mammoth.json`, `june-mountain.json`) → `https://mtnpowder.com/feed/v3.json` | Live lift status + resort-reported snow (base range, 24h, storm, season, conditions) for Palisades Tahoe, Mammoth Mountain, June Mountain | Two-step: the resort JSON hands out a bearer token + resort IDs (Palisades [61], Mammoth [60], June [59]); the feed returns lifts with `StatusEnglish` and a `SnowReport`. No key |
| Vail status pages | `https://www.skiheavenly.com/the-mountain/mountain-conditions/terrain-and-lift-status.aspx` (same path for Northstar, Kirkwood) | Live lift status for Heavenly, Northstar, Kirkwood | The lift board is embedded JSON (`FR.TerrainStatusFeed`) in the page HTML; parsed server-side with string matching (no DOM in Workers). **Currently Akamai-blocked from datacenter fetches** (returns a 1,868-byte error page even with browser headers), so the Vail 3 show "unavailable" — the fetcher stays in the code in case the Worker's egress works. No snow fields verified (pages can't be fetched) |
| POWDR JSON API | `https://api.rideboreal.com/api/v1/dor/drupal/lifts` (same path on `api.skisodasprings.com`) | Live lift status for Boreal, Soda Springs | Plain JSON array of lifts with `status` (`open`/`closed`/…). No key. POWDR has **no snow endpoint** (`/conditions` and `/snow-report` → 404), so no resort-reported snow for these two |
| Resort status pages (HTML) | Sierra-at-Tahoe `…/lifts-trails-grooming/`, Sugar Bowl `…/conditions`, Mt. Rose `…/snow-report/`, Diamond Peak `…/the-mountain/mountain-report/`, Homewood `…/snowreport/`, Donner Ski Ranch `…/liftstatus`, Tahoe Donner `…/downhill-ski/trails-conditions/conditions/` | Live lift status for those 7 resorts | Server-rendered pages, parsed with per-resort regexes in `src/worker.js` (`parseSierra`, `parseSugarBowl`, `parseMtRose`, `parseDiamondPeak`, `parseHomewood`, `parseDonner`, `parseTahoeDonner`). Verified live Dec 1, 2026 (Sierra 4/14, Sugar Bowl 6/12, Mt. Rose 6/7, Diamond Peak 0/7, Homewood 0/7, Donner 0/8, Tahoe Donner 0/5). If a page's markup changes, its parser throws and the resort degrades to "unavailable" |
| Liftie | `https://liftie.info/api/resort/<slug>` | Per-resort lift open/closed counts | **Disabled Dec 1, 2026 — not called.** Blocked from the Worker by bot protection (403 on every attempt, verified live Dec 1, 2026). The 4 resorts with no direct source show "status unavailable". Code kept in `src/worker.js` (`fetchLiftie`/`parseLiftie`); re-enable in `fetchResortLift` if Liftie ever unblocks |
| Season-pass rosters | ikonpass.com (26/27 Ikon / Ikon Base pages), epicpass.com / Vail Resorts, indyskipass.com, thecalipass.com | Which of Ikon / Epic / Indy / Cali each resort is on, 2026-27 | Verified Dec 1, 2026. Ikon: Palisades, Mammoth, June (unlimited) + Sierra-at-Tahoe (7 days). Epic: Heavenly, Northstar, Kirkwood (Vail-owned). Indy: Bear Valley, China Peak, Donner Ski Ranch, Dodge Ridge, Mt. Shasta (2 days each; sold out for 2026-27). Cali: Bear Valley, Dodge Ridge, China Peak (unlimited) + Sierra-at-Tahoe, Mt. Shasta (3 days via Powder Alliance). Sugar Bowl is on Mountain Collective (2 days) — not a filter pass, so it shows as Independent. Static data in `src/worker.js` (`RESORTS[].passes`) |
| Resort parking pages | One official parking page per resort (see `parking.url` in `src/worker.js` `RESORTS`) | Whether parking reservations are required (researched Dec 1, 2026 from each resort's official site) | Static data, not fetched live. 5 resorts require reservations on peak days (Palisades, Heavenly, Northstar, Kirkwood, Sierra-at-Tahoe); the other 13 with a parking page are first-come (Mammoth's Preferred parking is paid but first-come, no reservations; Bear Valley's Preferred is a paid upgrade with reserved entry until 10am, general parking is first-come); Homewood is unverified (its official pages conflict) |
| National Weather Service | `https://api.weather.gov/gridpoints/<office>/<x>,<y>` | Headline snowfall, temps, wind for the 7 places — human-adjusted forecasts on a 2.5 km grid | Free, no key; requires a `User-Agent` header. Grid points were resolved once via `/points/{lat},{lon}` and hardcoded in `src/worker.js` (`PLACES[].nws`); if a resort town's grid ever changes, re-resolve it |
| Open-Meteo | `https://api.open-meteo.com/v1/forecast` | 7-day multi-model forecast (best_match, GFS, ECMWF IFS, ICON) for all 26 locations + hourly snowfall/freezing level for the 7 places | Free, no key, CORS-enabled. The model spread gives the snowfall range; hourly data gives the snow level and day/night splits |
| OpenSkiMap | `https://api.openskimap.org/search` | Resort lift/run totals, coordinates, official sites | Static data only — no live lift status. Used to verify the resort list; totals are hardcoded in the page/Worker. Diamond Peak corrected to 7 lifts Dec 1, 2026 per the resort's own 2026-27 press kit (OpenSkiMap said 6). New-resort totals from the resorts' own figures (Mammoth 25/180, June 7/41, Bear Valley 9/75, China Peak 9/45, Dodge Ridge 12/67, Mt. Shasta 6/38) |

## Troubleshooting

- **Page loads but roads say "Status unavailable"**: check
  `/api/conditions` in your browser. If it 502s, an upstream source is down
  (usually Caltrans). The page keeps working off the other sources.
- **Resort lift status always unavailable**: the direct source (if the
  resort has one) is likely failing — check the resort's own status page/API
  first (see the data-sources table); the page format may have changed. For
  Bear Valley, China Peak, Dodge Ridge and Mt. Shasta Ski Park there is no
  direct source and Liftie is disabled (bot-blocked from the Worker), so
  they always show "unavailable" with a link to the resort site.
- **Powder picks show yesterday's date (or "No powder picks yet")**: the
  daily run is at 06:00 PST / 07:00 PDT. Before the first run after
  deploy, there is nothing stored yet — the section says so. If picks
  stay a day old, the cron run failed (upstream source down, AI error, or
  validation dropped the picks); the stored summary is kept on purpose.
  Check the Worker logs (Workers & Pages → tahoe-conditions →
  Observability) for `powder-bets:` lines. `GET /api/powder-bets` shows
  exactly what is stored.
- **Custom domain shows a Cloudflare error**: DNS can take a few minutes.
  Check **DNS → Records** for the `tahoe` record and that the Worker has the
  custom domain attached under **Settings → Domains**.
- **`wrangler deploy` fails on the assets binding**: make sure your wrangler
  is recent (`npx wrangler --version`, want 3.x+). `npm i -g wrangler` to
  upgrade.
