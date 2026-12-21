/**
 * tahoe.jeffventures.org — Cloudflare Worker
 *
 * Serves the Tahoe conditions dashboard (static files from ./public via the
 * ASSETS binding) and provides /api/conditions, which aggregates live data:
 *   - Caltrans CWWP2 chain-control feed (Districts 3, 9 and 10) — R-0/R-1/R-2/R-3, truck screening
 *   - Caltrans CWWP2 lane-closure feed (Districts 3, 9 and 10) — active closures on the routes
 *   - Caltrans roadscell.php text conditions per highway
 *   - Lift status: direct from the resort where available — Palisades,
 *     Mammoth and June via Alterra's mtnpowder feed, Heavenly/Northstar/
 *     Kirkwood via Vail's own status pages, Boreal/Soda Springs via
 *     POWDR's JSON API, and 7 more via each resort's own server-rendered
 *     status page (Sierra-at-Tahoe, Sugar Bowl, Mt. Rose, Diamond Peak,
 *     Homewood, Donner Ski Ranch, Tahoe Donner). The 4 resorts with no
 *     direct source (Bear Valley, China Peak, Dodge Ridge, Mt. Shasta Ski
 *     Park) have no live lift source: Liftie (liftie.info) is bot-blocked
 *     from the Worker (verified Dec 1, 2026 — every attempt 403s), so it
 *     is not attempted. Failures degrade to "status unavailable", never
 *     a guess.
 *   - Forecast: NWS (api.weather.gov) snowfall/temps/wind for the 7 places
 *     (human-adjusted, 2.5 km grid) as the headline, plus Open-Meteo
 *     multi-model (best_match, GFS, ECMWF IFS, ICON) for the snowfall range,
 *     snow level and day/night splits, 7 days, for all 26 locations.
 *   - Season passes per resort (ikon/epic/indy/cali), verified Dec 1, 2026
 *     against the official pass rosters (ikonpass.com, epicpass.com /
 *     Vail, indyskipass.com, thecalipass.com). Sugar Bowl is on Mountain
 *     Collective, which is not one of the four filter passes, so it shows
 *     as independent.
 *   - Resort-reported snow (base range, 24h, storm, season, conditions)
 *     parsed from the Alterra mtnpowder SnowReport for Palisades, Mammoth
 *     and June — zero extra fetches, it rides on the lift-status call.
 *     No verified snow source exists for the other resorts (POWDR has no
 *     snow endpoint; the Vail pages are Akamai-blocked), so they get no
 *     snow line rather than a guess.
 *
 * No API keys. Response is cached 5 minutes (Cache API + Cache-Control).
 * Free-tier budget: one /api/conditions call makes ~42 upstream fetches
 * (18 lift/status + 7 NWS + 9 roadscell + 6 CWWP2 + 2 Open-Meteo),
 * under the 50 subrequest/request limit. A failed direct lift source
 * returns "unavailable" without a retry — except one retry each for the
 * Alterra feed step and the POWDR feeds (worst case 42 + 5 = 47, still
 * under 50). Liftie is NOT attempted (bot-blocked from the Worker —
 * verified Dec 1, 2026 — so the 4 resorts with no direct source cost
 * zero fetches and show "status unavailable").
 */

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
const CACHE_TTL_SECONDS = 300; // fresh window
const CACHE_STORE_SECONDS = 3600; // keep stale copy this long for SWR
let memCache = null; // { at: epochMs, body: string } per-isolate
let memRefreshing = false;

/* Resort metadata. Lifts/runs totals: original 13 verified Nov 30, 2026 via
   OpenSkiMap; Mammoth/June/pass-resort counts verified Dec 1, 2026 against
   the resorts' own figures (Mammoth 25/180 per its 2026/27 fact sheet,
   June 7/41, Bear Valley 9/75, China Peak 9/45, Dodge Ridge 12/67,
   Mt. Shasta 6/38). `direct` marks the 15 resorts with a direct lift
   source (Alterra mtnpowder feed, Vail status page, POWDR JSON API, or the
   resort's own status page parsed as HTML); the other 4 (Bear Valley,
   China Peak, Dodge Ridge, Mt. Shasta) have no live source — Liftie is
   bot-blocked from the Worker, so they show "status unavailable". The
   `slug` fields are kept in case Liftie is re-enabled; see
   fetchResortLift.
   `parking` is from each resort's official parking page (researched Dec 1,
   2026): reservations true/false/null (null = unverified — Homewood's
   official pages conflict), url = the official parking page, note = short
   scope detail when reservations apply. `passes` is the resort's 2026-27
   multi-resort pass affiliation, verified Dec 1, 2026 against the official
   pass rosters (see header comment). All 19 site URLs were fetched live
   Dec 1, 2026 and return 200. */
const RESORTS = [
  { name: 'Palisades Tahoe',  slug: 'palisades',   lat: 39.192, lon: -120.250, site: 'https://www.palisadestahoe.com',       lifts: 39, runs: 270, passes: ['ikon'], direct: { kind: 'alterra', feedUrl: 'https://v4.mtnfeed.com/resorts/palisades-tahoe.json' }, parking: { reservations: true, url: 'https://www.palisadestahoe.com/mountain-information/parking-and-road-conditions/parking-program', note: 'weekends & holidays only' } },
  { name: 'Heavenly',         slug: 'heavenly',    lat: 38.940, lon: -119.912, site: 'https://www.skiheavenly.com/',         lifts: 27, runs: 143, passes: ['epic'], direct: { kind: 'epic', pageUrl: 'https://www.skiheavenly.com/the-mountain/mountain-conditions/terrain-and-lift-status.aspx' }, parking: { reservations: true, url: 'https://www.skiheavenly.com/explore-the-resort/about-the-resort/getting-here-and-parking.aspx', note: 'weekends & peak periods before noon, California Base Area' } },
  { name: 'Northstar',        slug: 'northstar',   lat: 39.259, lon: -120.137, site: 'https://www.northstarcalifornia.com/', lifts: 20, runs: 130, passes: ['epic'], direct: { kind: 'epic', pageUrl: 'https://www.northstarcalifornia.com/the-mountain/mountain-conditions/terrain-and-lift-status.aspx' }, parking: { reservations: true, url: 'https://www.northstarcalifornia.com/explore-the-resort/about-the-resort/getting-here.aspx', note: 'weekends & peak periods' } },
  { name: 'Kirkwood',         slug: 'kirkwood',    lat: 38.674, lon: -120.065, site: 'https://www.kirkwood.com/',           lifts: 13, runs: 58,  passes: ['epic'], direct: { kind: 'epic', pageUrl: 'https://www.kirkwood.com/the-mountain/mountain-conditions/terrain-and-lift-status.aspx' }, parking: { reservations: true, url: 'https://www.kirkwood.com/explore-the-resort/about-the-resort/parking.aspx', note: 'weekends & peak days until noon' } },
  { name: 'Sierra-at-Tahoe',  slug: 'sierra',      lat: 38.796, lon: -120.079, site: 'https://www.sierraattahoe.com/',      lifts: 13, runs: 41, passes: ['ikon', 'cali'], direct: { kind: 'html', parser: 'sierra', pageUrl: 'https://www.sierraattahoe.com/lifts-trails-grooming/' }, parking: { reservations: true, url: 'https://sierraattahoe.com/parking/', note: 'weekends & holidays until noon' } },
  { name: 'Sugar Bowl',       slug: 'sugarbowl',   lat: 39.301, lon: -120.336, site: 'https://www.sugarbowl.com/',          lifts: 13, runs: 94, passes: [], direct: { kind: 'html', parser: 'sugarbowl', pageUrl: 'https://www.sugarbowl.com/conditions' }, parking: { reservations: false, url: 'https://www.sugarbowl.com/directions', note: null } },
  { name: 'Mt. Rose',         slug: 'mtrose',      lat: 39.319, lon: -119.884, site: 'https://skirose.com/',               lifts: 8,  runs: 60, passes: [], direct: { kind: 'html', parser: 'mtrose', pageUrl: 'https://skirose.com/snow-report/' }, parking: { reservations: false, url: 'https://skirose.com/mountain-information/', note: null } },
  { name: 'Boreal',           slug: 'boreal',      lat: 39.331, lon: -120.348, site: 'https://www.rideboreal.com/',        lifts: 7,  runs: 30,  passes: [], direct: { kind: 'powdr', apiUrl: 'https://api.rideboreal.com/api/v1/dor/drupal/lifts' }, parking: { reservations: false, url: 'https://www.rideboreal.com/explore/who-we-are/what-to-expect-br/parking/', note: null } },
  { name: 'Diamond Peak',     slug: 'diamondpeak', lat: 39.254, lon: -119.914, site: 'https://www.diamondpeak.com/',        lifts: 7,  runs: 31, passes: [], direct: { kind: 'html', parser: 'diamondpeak', pageUrl: 'https://www.diamondpeak.com/the-mountain/mountain-report/' }, parking: { reservations: false, url: 'https://www.diamondpeak.com/visit/getting-here-parking/', note: null } },
  { name: 'Homewood',         slug: 'homewood',    lat: 39.077, lon: -120.173, site: 'https://www.skihomewood.com/',       lifts: 7,  runs: 70, passes: [], direct: { kind: 'html', parser: 'homewood', pageUrl: 'https://skihomewood.com/snowreport/' }, parking: { reservations: null, url: 'https://skihomewood.com/parking/', note: null } },
  { name: 'Donner Ski Ranch', slug: 'donner',      lat: 39.323, lon: -120.338, site: 'https://www.donnerskiranch.com/',     lifts: 8,  runs: 52, passes: ['indy'], direct: { kind: 'html', parser: 'donner', pageUrl: 'https://www.donnerskiranch.com/liftstatus' }, parking: { reservations: false, url: 'https://www.donnerskiranch.com/pricing', note: null } },
  { name: 'Soda Springs',     slug: 'sodasprings', lat: 39.318, lon: -120.385, site: 'https://www.skisodasprings.com/',     lifts: 6,  runs: 18,  passes: [], direct: { kind: 'powdr', apiUrl: 'https://api.skisodasprings.com/api/v1/dor/drupal/lifts' }, parking: { reservations: false, url: 'https://www.skisodasprings.com/the-mountain/getting-here/directions/?page=1776', note: null } },
  { name: 'Tahoe Donner',     slug: 'tahoedonner', lat: 39.367, lon: -120.272, site: 'https://www.tahoedonner.com/downhill-ski/', lifts: 5, runs: 0, passes: [], direct: { kind: 'html', parser: 'tahoedonner', pageUrl: 'https://www.tahoedonner.com/amenities/amenities/downhill-ski/trails-conditions/conditions/' }, parking: { reservations: false, url: 'https://www.tahoedonner.com/amenities/amenities/downhill-ski/mountain/parking-shuttles/', note: null } },
  { name: 'Mammoth Mountain', slug: 'mammoth',     lat: 37.644, lon: -119.009, site: 'https://www.mammothmountain.com/',    lifts: 25, runs: 180, passes: ['ikon'], direct: { kind: 'alterra', feedUrl: 'https://v4.mtnfeed.com/resorts/mammoth.json' }, parking: { reservations: false, url: 'https://www.mammothmountain.com/discover-mammoth/getting-around/parking', note: null } },
  { name: 'June Mountain',    slug: 'june',        lat: 37.754, lon: -119.076, site: 'https://www.junemountain.com/',       lifts: 7,  runs: 41, passes: ['ikon'], direct: { kind: 'alterra', feedUrl: 'https://v4.mtnfeed.com/resorts/june-mountain.json' }, parking: { reservations: false, url: 'https://www.junemountain.com/plan-your-trip/getting-here', note: null } },
  { name: 'Bear Valley',      slug: 'bearvalley',  lat: 38.483, lon: -120.050, site: 'https://www.bearvalley.com/',         lifts: 9,  runs: 75, passes: ['indy', 'cali'], parking: { reservations: false, url: 'https://www.bearvalley.com/parking-shuttles', note: null } },
  { name: 'China Peak',       slug: 'chinapeak',   lat: 37.226, lon: -119.158, site: 'https://www.skichinapeak.com/',       lifts: 9,  runs: 45, passes: ['indy', 'cali'], parking: { reservations: false, url: 'https://www.skichinapeak.com/preferred-parking', note: null } },
  { name: 'Dodge Ridge',      slug: 'dodgeridge',  lat: 38.190, lon: -119.939, site: 'https://dodgeridge.com/',             lifts: 12, runs: 67, passes: ['indy', 'cali'], parking: { reservations: false, url: 'https://dodgeridge.com/preferred-parking/', note: null } },
  { name: 'Mt. Shasta Ski Park', slug: 'mtshasta',  lat: 41.327, lon: -122.201, site: 'https://www.skipark.com/',            lifts: 6,  runs: 38, passes: ['indy', 'cali'], parking: { reservations: false, url: 'https://www.skipark.com/winter/directions-parking', note: null } },
];

const HIGHWAYS = [
  { id: 'i80',   label: 'I-80',   sub: 'Donner Pass · Sacramento to Reno',        route: 'I-80',   caltrans: 80,  district: '3' },
  { id: 'us50',  label: 'US-50',  sub: 'Echo Summit · Sacramento to South Lake',  route: 'US-50',  caltrans: 50,  district: '3' },
  { id: 'sr89',  label: 'SR-89',  sub: 'Tahoe City – South Lake Tahoe',          route: 'SR-89',  caltrans: 89,  district: '3' },
  { id: 'sr267', label: 'SR-267', sub: 'Truckee – Kings Beach',                  route: 'SR-267', caltrans: 267, district: '3' },
  { id: 'sr28',  label: 'SR-28',  sub: 'North Shore · Tahoe City – Kings Beach', route: 'SR-28',  caltrans: 28,  district: '3' },
  /* District 9 (Eastern Sierra). US-395 is 500+ miles long, so its chain
     controls are limited to lat 36.5–38.5 (Lone Pine → Bridgeport) — the
     stretch a Mammoth/June skier actually drives. */
  { id: 'us395', label: 'US-395', sub: 'Bishop – Mammoth Lakes – Bridgeport',    route: 'US-395', caltrans: 395, district: '9', latMin: 36.5, latMax: 38.5 },
  { id: 'sr203', label: 'SR-203', sub: 'US-395 – Mammoth Lakes',                 route: 'SR-203', caltrans: 203, district: '9' },
  { id: 'sr158', label: 'SR-158', sub: 'June Lake Loop',                          route: 'SR-158', caltrans: 158, district: '9' },
  /* District 10 (Central Sierra). SR-88 is Kirkwood's only access road,
     over Carson Pass from Jackson (Amador County) into Alpine County. */
  { id: 'sr88',  label: 'SR-88',  sub: 'Carson Pass · Jackson – Kirkwood',       route: 'SR-88',  caltrans: 88,  district: '10' },
];

/* NWS grid points resolved once (Dec 1, 2026) via api.weather.gov /points —
   hardcoded so the Worker never does the 2-step lookup per request.
   REV = NWS Reno, STO = NWS Sacramento. */
const PLACES = [
  { name: 'Truckee',          lat: 39.32, lon: -120.18, nws: { office: 'REV', x: 31, y: 99 } },
  { name: 'South Lake Tahoe', lat: 38.94, lon: -119.98, nws: { office: 'REV', x: 34, y: 81 } },
  { name: 'Palisades Tahoe',  lat: 39.19, lon: -120.25, nws: { office: 'REV', x: 27, y: 94 } },
  { name: 'Heavenly',         lat: 38.94, lon: -119.92, nws: { office: 'REV', x: 36, y: 81 } },
  { name: 'Kirkwood',         lat: 38.67, lon: -120.07, nws: { office: 'STO', x: 91, y: 63 } },
  { name: 'Mammoth Lakes',    lat: 37.65, lon: -119.03, nws: { office: 'REV', x: 57, y: 18 } },
  { name: 'June Lake',         lat: 37.88, lon: -119.07, nws: { office: 'REV', x: 57, y: 28 } },
];

/* Chain-control severity: higher = more restrictive. */
const CC_SEVERITY = { 'R-3': 5, 'R-2': 4, 'R-1': 3, 'TS': 2, 'TTSD': 2, 'VM': 2, 'W': 1, 'R-0': 0 };
const CC_BADGE = {
  'R-3': ['closed', 'R-3 — chains on all vehicles'],
  'R-2': ['chains', 'R-2 — chains / AWD with snow tires'],
  'R-1': ['chains', 'R-1 — chains required (exceptions)'],
  'TS':  ['chains', 'Truck screening in effect'],
  'TTSD':['chains', 'Truck screening in effect'],
  'VM':  ['chains', 'Metering at chain checkpoint'],
  'W':   ['open',   'Open — watch for snow on pavement'],
  'R-0': ['open',   'Open — no chain controls'],
};

/* What the current controls mean for passenger cars (not trucks).
   R-1/R-2 exempt 4WD/AWD with snow tires; R-3 has no exceptions.
   Truck screening (TS) does not restrict cars. */
const CAR_RULES = {
  'R-3': 'Chains required on all vehicles — no exceptions, including 4WD/AWD',
  'R-2': 'Chains required — except 4WD/AWD with snow tires (carry chains)',
  'R-1': 'Chains required — except 4WD/AWD with snow tires',
  'TS': 'No chain requirement for cars — trucks are being screened for chains',
  'TTSD': 'No chain requirement for cars — trucks are being screened for chains',
  'VM': 'No chain requirement for cars — metering at the chain checkpoint',
  'W': 'No chains required — watch for snow on pavement',
  'R-0': 'No chains required',
};

async function fetchTimeout(url, ms, opts = {}) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), ms);
  try {
    return await fetch(url, { ...opts, signal: ctrl.signal, headers: { 'User-Agent': UA, ...(opts.headers || {}) } });
  } finally { clearTimeout(t); }
}

async function fetchJSON(url, ms, opts = {}) {
  const r = await fetchTimeout(url, ms, opts);
  if (!r.ok) throw new Error(`HTTP ${r.status} for ${url}`);
  return r.json();
}

async function fetchText(url, ms) {
  const r = await fetchTimeout(url, ms);
  if (!r.ok) throw new Error(`HTTP ${r.status} for ${url}`);
  return r.text();
}

/* ---- Caltrans chain controls (CWWP2 Districts 3, 9 and 10) ---- */
/* latMin/latMax optionally restrict a long route (US-395) to the stretch
   the dashboard covers; omit for short routes. */
function summarizeChainControls(ccData, route, latMin, latMax) {
  const points = (ccData.data || [])
    .map((e) => e.cc)
    .filter((c) => c && c.location && c.location.route === route)
    .filter((c) => {
      if (latMin == null || latMax == null) return true;
      const lat = Number(c.location.latitude);
      return Number.isFinite(lat) && lat >= latMin && lat <= latMax;
    });
  if (!points.length) return null;
  // Dedupe by location + status; keep the most restrictive status per route.
  const seen = new Map();
  for (const c of points) {
    const key = `${c.location.locationName}|${c.statusData.status}`;
    if (!seen.has(key)) seen.set(key, c);
  }
  const uniq = [...seen.values()];
  let worst = null;
  for (const c of uniq) {
    const sev = CC_SEVERITY[c.statusData.status] ?? 0;
    if (!worst || sev > worst.sev) worst = { sev, c };
  }
  const active = uniq.filter((c) => (CC_SEVERITY[c.statusData.status] ?? 0) > 0);
  return {
    worstStatus: worst.c.statusData.status,
    worstLocation: worst.c.location.locationName,
    worstDescription: worst.c.statusData.statusDescription,
    worstAsOf: `${worst.c.statusData.statusTimestamp.statusDate} ${worst.c.statusData.statusTimestamp.statusTime}`,
    activeCount: active.length,
    active: active.slice(0, 6).map((c) => ({
      location: c.location.locationName,
      nearby: c.location.nearbyPlace,
      status: c.statusData.status,
      description: c.statusData.statusDescription,
    })),
  };
}

/* ---- Caltrans lane closures (CWWP2 Districts 3, 9 and 10) ---- */
/* counties restricts closures to the corridors the dashboard covers:
   Tahoe (Placer/Nevada/El Dorado) for District 3, Mono/Inyo for District 9,
   Amador/Alpine for District 10 (SR-88). */
function activeClosures(lcsData, route, counties, nowEpoch) {
  const out = [];
  for (const item of lcsData.data || []) {
    const lcs = item.lcs;
    if (!lcs || !lcs.location || !lcs.location.begin) continue;
    if (lcs.location.begin.beginRoute !== route) continue;
    const county = lcs.location.begin.beginCounty;
    if (!counties.includes(county)) continue; // corridors only
    const ts = lcs.closure && lcs.closure.closureTimestamp;
    if (!ts) continue;
    const start = Number(ts.closureStartEpoch || 0);
    const end = ts.isClosureEndIndefinite === 'true' ? Infinity : Number(ts.closureEndEpoch || 0);
    if (!(start <= nowEpoch && nowEpoch <= end)) continue; // not active right now
    // CHP code 1098 = closure finished early; the record can stay in the
    // feed until its scheduled end, so drop it (Dec 14, 2026: I-80 Alta
    // alternating-lanes entries were 1098'd hours before their end time).
    if (lcs.closure.code1098 && lcs.closure.code1098.isCode1098 === 'true') continue;
    const total = Number(lcs.closure.totalExistingLanes || 0);
    // lanesClosed lists lane NUMBERS, not a count: "2" = lane 2 only,
    // "3, RShoulder" = lane 3 + shoulder, "All" = every lane. Treating
    // "2" as 2-of-2 lanes closed falsely flagged I-80 "Closed" Dec 14.
    const lanesRaw = String(lcs.closure.lanesClosed || '').trim();
    const closedCount = /^all$/i.test(lanesRaw)
      ? total
      : lanesRaw.split(',').filter((t) => /^\d+$/.test(t.trim())).length;
    const facility = lcs.closure.facility || '';
    const type = lcs.closure.typeOfClosure || 'Closure';
    // Only a mainline closure of every lane closes the road. Ramp "Full"
    // closures and alternating/one-way traffic keep the road passable.
    const full = facility === 'Mainline' && total > 0 && closedCount >= total
      && !/alternating|one-way/i.test(type);
    out.push({
      type,
      where: [lcs.location.begin.beginNearbyPlace, lcs.location.begin.beginLocationName].filter(Boolean).join(' — '),
      detail: lcs.closure.typeOfWork || '',
      delay: lcs.closure.estimatedDelay || '',
      full,
    });
  }
  return out;
}

/* ---- Caltrans roadscell.php text conditions ---- */
function extractRoadNotes(html) {
  const i = html.indexOf('latest reported as of');
  if (i < 0) return null;
  let chunk = html.slice(i);
  const hr = chunk.indexOf('<hr');
  if (hr > 0) chunk = chunk.slice(0, hr);
  let text = chunk.replace(/<script[\s\S]*?<\/script>/gi, '').replace(/<[^>]+>/g, ' ');
  text = text.replace(/&amp;/g, '&').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim();
  // Drop the "latest reported as of ..." timestamp prefix, keep the conditions.
  text = text.replace(/^latest reported as of [^.]*\.\s*/i, '');
  return text.length > 700 ? text.slice(0, 700) + '…' : text;
}

/* ---- Liftie (DISABLED Dec 1, 2026 — see fetchResortLift) ----
   Liftie 403s from the Worker on every attempt (bot protection; verified
   live Dec 1, 2026), so calling it only burns subrequests. The parsers
   below are kept so the fallback can be re-enabled with a one-line change
   in fetchResortLift if Liftie ever unblocks Cloudflare egress. */
function parseLiftie(json) {
  // Known shapes (defensive — Liftie's schema has changed over the years):
  //  { lifts: { status: { open, hold, scheduled, closed } } }
  //  { lifts: { <lift name>: "open" | "closed" | ... } }
  //  { status: "open" | "closed" }
  if (!json || typeof json !== 'object') return null;
  let liftsOpen = null, liftsTotal = null, status = null;
  const st = json.lifts && json.lifts.status;
  if (st && typeof st === 'object') {
    const open = Number(st.open || 0);
    const closed = Number(st.closed || 0);
    const hold = Number(st.hold || 0);
    const sched = Number(st.scheduled || 0);
    liftsTotal = open + closed + hold + sched;
    liftsOpen = open;
    status = liftsTotal > 0 ? (open > 0 ? 'open' : 'closed') : null;
  } else if (json.lifts && typeof json.lifts === 'object') {
    const vals = Object.values(json.lifts).filter((v) => typeof v === 'string');
    if (vals.length) {
      liftsTotal = vals.length;
      liftsOpen = vals.filter((v) => v === 'open').length;
      status = liftsOpen > 0 ? 'open' : 'closed';
    }
  }
  if (!status && typeof json.status === 'string') {
    status = json.status === 'open' ? 'open' : json.status === 'closed' ? 'closed' : null;
  }
  if (status == null && liftsOpen == null) return null;
  return { liftsOpen, liftsTotal, status: status || 'unknown' };
}

async function fetchLiftie(resort) {
  try {
    const json = await fetchJSON(`https://liftie.info/api/resort/${resort.slug}`, 4000);
    const p = parseLiftie(json);
    if (!p) return { ...resort, status: 'unknown', liftsOpen: null, runsOpen: null };
    return { ...resort, status: p.status, liftsOpen: p.liftsOpen, runsOpen: null };
  } catch (e) {
    return { ...resort, status: 'unknown', liftsOpen: null, runsOpen: null };
  }
}

/* ---- Direct lift status (no Liftie) ---- */
/* One retry on failure: the Alterra/POWDR feeds occasionally return an
   HTML error page or time out (observed live Dec 1, 2026 — June's
   mtnpowder feed returned a doctype page once, then valid JSON on the
   next call; Soda Springs also flapped). The retry adds at most 5
   fetches (3 Alterra feed steps + 2 POWDR) in the worst case, keeping
   the total under the 50-subrequest limit (42 + 5 = 47). The Alterra
   retry covers the feed step only — the bearer-token fetch runs once,
   since the observed failures were feed 500s, not token failures. */
async function retryOnce(fn, delayMs = 500) {
  try { return await fn(); }
  catch (e) {
    await new Promise((r) => setTimeout(r, delayMs));
    return fn();
  }
}
/* Alterra (Palisades, Mammoth, June): two-step. The resort's public
   mtnfeed JSON hands out a bearer token + resort IDs; the mtnpowder feed
   then returns live lifts AND a resort-reported SnowReport (base range,
   24h/storm/season snowfall, conditions text, current conditions).
   Status field is StatusEnglish ('open'/'closed'/'delayed'/holds...), with
   StatusIcon as fallback. Ported from NietoSkunk/ski-resort-lift-status
   (src/liftstatus/apis/alterra.py). Snow fields verified live Dec 1, 2026
   for all three resorts. */
function numOrNull(v) {
  if (v == null) return null;
  const s = String(v).trim();
  if (s === '' || s === '--' || s.toLowerCase() === 'n/a') return null;
  const n = parseFloat(s);
  return Number.isFinite(n) ? n : null;
}

/* Resort-reported snow from the mtnpowder SnowReport. "--"/"N/A" become
   null; 24h prefers the AllMountain figure, falling back to mid-mountain
   then base. Returns null when nothing usable is reported. */
function parseAlterraSnow(sr) {
  if (!sr) return null;
  const baseRangeRaw = sr.SnowBaseRangeIn != null ? String(sr.SnowBaseRangeIn).trim() : '';
  const baseRange = baseRangeRaw !== '' && baseRangeRaw !== '--' ? baseRangeRaw : null;
  const last24 = numOrNull(sr.AllMountain && sr.AllMountain.Last24HoursIn)
    ?? numOrNull(sr.MidMountainArea && sr.MidMountainArea.Last24HoursIn)
    ?? numOrNull(sr.BaseArea && sr.BaseArea.Last24HoursIn);
  const storm = numOrNull(sr.StormTotalIn);
  const season = numOrNull(sr.SeasonTotalIn);
  const condRaw = sr.BaseConditions != null ? String(sr.BaseConditions).trim() : '';
  const conditions = condRaw !== '' && condRaw !== '--' && condRaw.toLowerCase() !== 'n/a' ? condRaw : null;
  const updated = sr.LastUpdate || null;
  if (baseRange == null && last24 == null && storm == null && season == null && conditions == null) return null;
  return { baseRangeIn: baseRange, last24In: last24, stormIn: storm, seasonIn: season, conditions, updated };
}

async function fetchAlterra(resort) {
  const feed = await fetchJSON(resort.direct.feedUrl, 5000);
  const token = feed.bearerToken;
  const ids = feed.resortIds;
  if (!token || !Array.isArray(ids) || !ids.length) throw new Error('mtnfeed: no bearer token / resort IDs');
  const q = ids.map((id) => `resortId[]=${encodeURIComponent(id)}`).join('&');
  // Retry only the feed step: the observed failures were mtnpowder 500s,
  // and re-fetching the token would cost an extra subrequest per retry.
  const data = await retryOnce(() => fetchJSON(`https://mtnpowder.com/feed/v3.json?bearer_token=${encodeURIComponent(token)}&${q}`, 6000));
  if (!data || !Array.isArray(data.Resorts) || !data.Resorts.length) throw new Error('mtnpowder: no Resorts');
  let open = 0, total = 0;
  for (const rz of data.Resorts) {
    for (const area of rz.MountainAreas || []) {
      for (const lift of area.Lifts || []) {
        total++;
        const s = String(lift.StatusEnglish || '').toLowerCase();
        const icon = String(lift.StatusIcon || '').toLowerCase();
        if (s === 'open' || (!s && (icon === 'open' || icon === 'ouvert'))) open++;
      }
    }
  }
  if (!total) throw new Error('mtnpowder: no lifts listed');
  const sr = (data.Resorts.find((rz) => rz.SnowReport) || {}).SnowReport || null;
  return { liftsOpen: open, liftsTotal: total, status: open > 0 ? 'open' : 'closed', snow: parseAlterraSnow(sr) };
}

/* Vail/Epic (Heavenly, Northstar, Kirkwood): the resort's own
   terrain-and-lift-status.aspx page embeds the lift board as JSON in a
   <script type="module"> line: `FR.TerrainStatusFeed = {...};`. There can be
   two feeds; the one with string statuses (ISO Date) is the current one —
   the other uses JS Date(...) and int statuses. No DOM in Workers, so this
   is line-based string parsing. Ported from
   NietoSkunk/ski-resort-lift-status (src/liftstatus/apis/epic.py). */
async function fetchEpic(resort) {
  const html = await fetchText(resort.direct.pageUrl, 8000);
  const candidates = [];
  for (const line of html.split('\n')) {
    const i = line.indexOf('FR.TerrainStatusFeed');
    if (i < 0) continue;
    const eq = line.indexOf(' = ', i);
    if (eq < 0) continue;
    let jsonText = line.slice(eq + 3).trim();
    if (jsonText.endsWith(';')) jsonText = jsonText.slice(0, -1);
    try { candidates.push(JSON.parse(jsonText)); } catch (e) { /* not JSON, keep looking */ }
  }
  let feed = null;
  for (const c of candidates) {
    if (c && Array.isArray(c.Lifts) && typeof c.Date === 'string' && !c.Date.includes('Date(')) { feed = c; break; }
  }
  if (!feed) feed = candidates.find((c) => c && Array.isArray(c.Lifts)) || null;
  if (!feed) throw new Error('epic: no TerrainStatusFeed JSON found in page');
  const lifts = feed.Lifts;
  if (!lifts.length) return { liftsOpen: 0, liftsTotal: 0, status: 'closed' };
  const open = lifts.filter((l) => l.Status === 'Open').length;
  return { liftsOpen: open, liftsTotal: lifts.length, status: open > 0 ? 'open' : 'closed' };
}

/* POWDR (Boreal, Soda Springs): plain JSON array of lifts.
   Ported from NietoSkunk/ski-resort-lift-status (src/liftstatus/apis/powdr.py). */
async function fetchPowdr(resort) {
  const lifts = await fetchJSON(resort.direct.apiUrl, 6000);
  if (!Array.isArray(lifts) || !lifts.length) throw new Error('powdr: no lift list');
  const open = lifts.filter((l) => l.status === 'open').length;
  return { liftsOpen: open, liftsTotal: lifts.length, status: open > 0 ? 'open' : 'closed' };
}

/* ---- Direct lift status from resort HTML pages (verified live Dec 1, 2026) ----
   Seven resorts publish server-rendered status pages. Each parser returns
   { liftsOpen, liftsTotal } or throws if the page shape changed; any parse
   failure degrades to "status unavailable", never a guess. */
function parseSierra(html) {
  // WordPress <li class="... sierra_lift ..."> rows; the row text is
  // "Lift Name open|closed" (extra section headings may follow the status
  // word, so the FIRST open/closed wins). Live: 14 rows, 4 open (Dec 1, 2026).
  const rows = [...html.matchAll(/<li[^>]*\bsierra_lift\b[^>]*>([\s\S]*?)<\/li>/gi)];
  if (!rows.length) throw new Error('sierra: no lift rows');
  let open = 0, total = 0;
  for (const [, body] of rows) {
    const txt = body.replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim();
    const m = txt.match(/^(.+?)\s+(open|closed)\b/i);
    if (!m) continue;
    total++;
    if (m[2].toLowerCase() === 'open') open++;
  }
  if (!total) throw new Error('sierra: no statuses');
  return { liftsOpen: open, liftsTotal: total };
}

function parseMtRose(html) {
  // Snow report: lift icons use class "lift-status-icon" (run icons use
  // "report-icon"); the icon filename is open.svg / closed.svg and the alt
  // is the lift name. Live: 7 lifts, 6 open.
  const pairs = [...html.matchAll(/data-src="([^"]*(?:open|closed)\.svg)"[^>]*?class="lift-status-icon[^"]*"[^>]*?alt="([^"]+)"/gi)];
  if (!pairs.length) throw new Error('mtrose: no lift icons');
  let open = 0;
  for (const [, icon] of pairs) if (/open\.svg/i.test(icon)) open++;
  return { liftsOpen: open, liftsTotal: pairs.length };
}

function parseSugarBowl(html) {
  // Conditions page: icon_lift_open.svg / icon_lift_closed.svg followed by
  // the lift name in a txt_0001_conditions div. A lift can appear twice
  // (desktop + mobile markup), so dedupe by name. Live: 12 lifts, 6 open.
  const pairs = [...html.matchAll(/icon_lift_(open|closed)\.svg[\s\S]{0,600}?txt_0001_conditions">([^<]+)/gi)];
  const seen = new Map();
  for (const [, s, name] of pairs) if (!seen.has(name.trim())) seen.set(name.trim(), s);
  if (!seen.size) throw new Error('sugarbowl: no lift rows');
  let open = 0;
  for (const s of seen.values()) if (s.toLowerCase() === 'open') open++;
  return { liftsOpen: open, liftsTotal: seen.size };
}

function parseDiamondPeak(html) {
  // Mountain report: each lift is a conditions__row--header row with a
  // conditions__name (lift name + type) and a conditions__status word.
  // The Terrain Parks header row is a section label, not a lift — skip it.
  // Run rows are conditions__row--closed, not header rows.
  // Live: 7 lifts, 0 open.
  const rows = [...html.matchAll(/conditions__row--header">[\s\S]{0,500}?conditions__name">\s*([^<]+?)\s*<\/h3>[\s\S]{0,300}?conditions__status">\s*(open|closed)/gi)];
  const lifts = rows.filter(([, name]) => !/^terrain parks$/i.test(name.trim()));
  if (!lifts.length) throw new Error('diamondpeak: no lift rows');
  let open = 0;
  for (const [, , s] of lifts) if (s.toLowerCase() === 'open') open++;
  return { liftsOpen: open, liftsTotal: lifts.length };
}

function parseDonner(html) {
  // Squarespace /liftstatus page: plain "Name: Open|Closed" text lines.
  // Live: 8 items (Chair 1–6, Ski Moving Carpet, Tubing Hill), 0 open.
  const text = html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
  const pairs = [...text.matchAll(/([A-Za-z][A-Za-z0-9 .'-]{1,40}?)\s*:\s*(Open|Closed)/g)]
    .filter(([, name]) => !/status|lift/i.test(name));
  if (!pairs.length) throw new Error('donner: no lift lines');
  let open = 0;
  for (const [, , s] of pairs) if (s.toLowerCase() === 'open') open++;
  return { liftsOpen: open, liftsTotal: pairs.length };
}

function parseHomewood(html) {
  // Snow report stats block: "Open Lifts" + <div class="number">0/7</div>.
  // Live: 0/7 (resort opens Dec 11, 2026).
  const m = html.match(/Open Lifts[\s\S]{0,500}?<div class="number">\s*(\d+)\s*\/\s*(\d+)\s*<\/div>/i);
  if (!m) throw new Error('homewood: no open-lifts stat');
  return { liftsOpen: Number(m[1]), liftsTotal: Number(m[2]) };
}

function parseTahoeDonner(html) {
  // Conditions page: the LIFT STATUS table (an <h2> heading + <table>) has
  // one row per lift with an icon (fa-check-circle = open,
  // fa-times-circle = closed, fa-clock-o = scheduled). The legend above
  // the table uses the same icons, and the grooming table below has its
  // own icons, so the parse is scoped to the LIFT STATUS table only.
  // Live: 5 lifts, 0 open.
  const h = html.search(/<h2[^>]*>\s*LIFT STATUS\s*<\/h2>/i);
  if (h < 0) throw new Error('tahoedonner: no LIFT STATUS heading');
  const tStart = html.indexOf('<table', h);
  if (tStart < 0) throw new Error('tahoedonner: no LIFT STATUS table');
  const tEnd = html.indexOf('</table>', tStart);
  const seg = tEnd >= 0 ? html.slice(tStart, tEnd) : html.slice(tStart);
  const icons = [...seg.matchAll(/fa-(check-circle|times-circle|clock)/gi)];
  if (!icons.length) throw new Error('tahoedonner: no lift icons');
  let open = 0;
  for (const [, k] of icons) if (k.toLowerCase() === 'check-circle') open++;
  return { liftsOpen: open, liftsTotal: icons.length };
}

async function fetchHtmlLift(resort) {
  const html = await fetchText(resort.direct.pageUrl, 8000);
  const parsers = {
    sierra: parseSierra, sugarbowl: parseSugarBowl, mtrose: parseMtRose,
    diamondpeak: parseDiamondPeak, donner: parseDonner,
    homewood: parseHomewood, tahoedonner: parseTahoeDonner,
  };
  const parse = parsers[resort.direct.parser];
  if (!parse) throw new Error('html: unknown parser ' + resort.direct.parser);
  const r = parse(html);
  return { liftsOpen: r.liftsOpen, liftsTotal: r.liftsTotal, status: r.liftsOpen > 0 ? 'open' : 'closed' };
}

/* Try the resort's direct source; returns null on any failure. Never guesses. */
async function fetchDirectLift(resort) {
  try {
    let r;
    if (resort.direct.kind === 'alterra') r = await fetchAlterra(resort);
    else if (resort.direct.kind === 'epic') r = await fetchEpic(resort);
    else if (resort.direct.kind === 'powdr') r = await retryOnce(() => fetchPowdr(resort));
    else if (resort.direct.kind === 'html') r = await fetchHtmlLift(resort);
    else return null;
    // Prefer the direct feed's lift total when it lists more lifts than
    // the static count (Palisades: Alterra lists 39 across both valleys;
    // the old static 27 was Olympic Valley only). Never shrink the
    // denominator below the static total — some feeds list only the
    // lifts scheduled that day.
    const lifts = r.liftsTotal && r.liftsTotal > resort.lifts ? r.liftsTotal : resort.lifts;
    return { ...resort, lifts, liftsOpen: r.liftsOpen, runsOpen: null, status: r.status, source: 'direct', snow: r.snow || null };
  } catch (e) {
    return null;
  }
}

/* Direct source first for the 15 resorts that have one. The 4 resorts with
   no direct source (Bear Valley, China Peak, Dodge Ridge, Mt. Shasta) show
   "status unavailable": Liftie is bot-blocked from the Worker (every
   attempt 403s — verified live Dec 1, 2026), so attempting it costs 4
   subrequests per refresh for data that never arrives. To re-enable the
   fallback if Liftie ever unblocks, call fetchLiftie(resort) here and
   return it with source 'liftie' when it reports a status. `source` is
   'direct' or 'unavailable'. */
async function fetchResortLift(resort) {
  if (resort.direct) {
    const d = await fetchDirectLift(resort);
    if (d) return d;
  }
  return { ...resort, status: 'unknown', liftsOpen: null, runsOpen: null, source: 'unavailable' };
}

/* ---- Open-Meteo (one multi-location call, 4 models, 7 days) ---- */
/* With `models` set, each daily variable comes back suffixed per model
   (snowfall_sum_best_match, snowfall_sum_gfs_seamless, ...). Headline
   snowfall is best_match; snowLo/snowHi are the spread across models. */
const OM_MODELS = ['best_match', 'gfs_seamless', 'ecmwf_ifs025', 'icon_seamless'];
function meteoURL(locs) {
  const lat = locs.map((l) => l.lat).join(',');
  const lon = locs.map((l) => l.lon).join(',');
  return `https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}` +
    `&daily=temperature_2m_max,temperature_2m_min,snowfall_sum,wind_speed_10m_max` +
    `&current=temperature_2m,wind_speed_10m,snowfall` +
    `&timezone=America%2FLos_Angeles&forecast_days=7` +
    `&temperature_unit=fahrenheit&wind_speed_unit=mph&precipitation_unit=inch` +
    `&models=${OM_MODELS.join(',')}`;
}

function modelVal(d, base, model, j) {
  const v = d[`${base}_${model}`] && d[`${base}_${model}`][j];
  return v == null ? null : v;
}

function normalizeMeteo(raw, locs) {
  const arr = Array.isArray(raw) ? raw : [raw];
  return arr.map((r, i) => {
    const d = r.daily || {};
    const days = (d.time || []).map((t, j) => {
      const snows = OM_MODELS.map((m) => modelVal(d, 'snowfall_sum', m, j)).filter((v) => v != null);
      const hi = modelVal(d, 'temperature_2m_max', 'best_match', j) ?? modelVal(d, 'temperature_2m_max', 'gfs_seamless', j);
      const lo = modelVal(d, 'temperature_2m_min', 'best_match', j) ?? modelVal(d, 'temperature_2m_min', 'gfs_seamless', j);
      const wind = modelVal(d, 'wind_speed_10m_max', 'best_match', j) ?? modelVal(d, 'wind_speed_10m_max', 'gfs_seamless', j);
      const snowIn = modelVal(d, 'snowfall_sum', 'best_match', j) ?? (snows.length ? snows[0] : 0);
      return {
        date: t,
        hiF: hi == null ? null : Math.round(hi),
        loF: lo == null ? null : Math.round(lo),
        snowIn: Math.round((snowIn || 0) * 10) / 10,
        snowLo: snows.length ? Math.round(Math.min(...snows) * 10) / 10 : null,
        snowHi: snows.length ? Math.round(Math.max(...snows) * 10) / 10 : null,
        windMph: wind == null ? null : Math.round(wind),
      };
    });
    const c = r.current || {};
    const temp = c.temperature_2m ?? c.temperature_2m_best_match ?? null;
    const wind = c.wind_speed_10m ?? c.wind_speed_10m_best_match ?? null;
    const snow = c.snowfall ?? c.snowfall_best_match ?? null;
    return {
      name: locs[i].name,
      current: temp != null
        ? { tempF: Math.round(temp), windMph: wind == null ? null : Math.round(wind), snowIn: snow || 0 }
        : null,
      days,
    };
  });
}

/* ---- Open-Meteo hourly (5 places only): snowfall + freezing level ----
   Used for day/night snowfall splits and the snow level per day. */
function meteoHourlyURL(locs) {
  const lat = locs.map((l) => l.lat).join(',');
  const lon = locs.map((l) => l.lon).join(',');
  return `https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}` +
    `&hourly=snowfall,freezing_level_height` +
    `&timezone=America%2FLos_Angeles&forecast_days=7` +
    `&precipitation_unit=inch`;
}

/* Per location: { [date]: { snowDay, snowNight, snowLevelFt } }.
   Day = 06:00–17:59 local, night = 18:00–05:59. Snow level = median
   freezing level (m → ft) during hours with snow, else median all day. */
function normalizeHourly(raw, locs) {
  const arr = Array.isArray(raw) ? raw : [raw];
  const out = {};
  arr.forEach((r, i) => {
    const h = r.hourly || {};
    const times = h.time || [];
    const snow = h.snowfall || [];
    const flh = h.freezing_level_height || [];
    const byDate = {};
    times.forEach((t, k) => {
      const date = t.slice(0, 10);
      const hour = Number(t.slice(11, 13));
      const s = snow[k] || 0;
      const b = byDate[date] || (byDate[date] = { day: 0, night: 0, flhSnow: [], flhAll: [] });
      if (hour >= 6 && hour < 18) b.day += s; else b.night += s;
      if (flh[k] != null) {
        b.flhAll.push(flh[k]);
        if (s > 0.05) b.flhSnow.push(flh[k]);
      }
    });
    const days = {};
    for (const [date, b] of Object.entries(byDate)) {
      const flhList = b.flhSnow.length ? b.flhSnow : b.flhAll;
      const levelFt = flhList.length ? Math.round(median(flhList) * 3.28084 / 100) * 100 : null;
      days[date] = {
        snowDay: Math.round(b.day * 10) / 10,
        snowNight: Math.round(b.night * 10) / 10,
        snowLevelFt: levelFt,
      };
    }
    out[locs[i].name] = days;
  });
  return out;
}

function median(nums) {
  const s = [...nums].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

/* ---- NWS (api.weather.gov): human-adjusted grid forecast ---- */
const NWS_UA = 'tahoe-conditions-site (tahoe.jeffventures.org)';
const MM_PER_IN = 25.4;   // snowfallAmount uom is wmoUnit:mm (verified live Dec 1, 2026)
const M_PER_IN = 39.3701; // fallback if a grid ever reports meters

async function fetchNWS(place) {
  const { office, x, y } = place.nws;
  const j = await fetchJSON(`https://api.weather.gov/gridpoints/${office}/${x},${y}`, 8000, {
    headers: { 'User-Agent': NWS_UA, Accept: 'application/geo+json' },
  });
  return parseNWSGrid(j);
}

/* Grid data: snowfallAmount (uom read from the response — live it is
   wmoUnit:mm, NOT meters), temperature (°C), windSpeed (km/h), each
   a list of { validTime: "<ISO start>/<duration>", value }. Bucket into
   America/Los_Angeles calendar days. Null snowfall = 0. */
function parseNWSGrid(j) {
  const props = (j && j.properties) || {};
  const snowUom = (props.snowfallAmount && props.snowfallAmount.uom) || '';
  const snowFactor = snowUom.indexOf('mm') !== -1 ? 1 / MM_PER_IN : M_PER_IN;
  const fmtDay = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit', day: '2-digit' });
  const byDate = {};
  const bucket = (values, fn) => {
    for (const v of values || []) {
      if (!v || !v.validTime || v.value == null) continue;
      const start = new Date(v.validTime.split('/')[0]);
      if (Number.isNaN(start.getTime())) continue;
      const date = fmtDay.format(start);
      const b = byDate[date] || (byDate[date] = { snowRaw: 0, hiC: -Infinity, loC: Infinity, windKmh: 0 });
      fn(b, v.value);
    }
  };
  bucket(props.snowfallAmount && props.snowfallAmount.values, (b, v) => { b.snowRaw += v; });
  bucket(props.temperature && props.temperature.values, (b, v) => { b.hiC = Math.max(b.hiC, v); b.loC = Math.min(b.loC, v); });
  bucket(props.windSpeed && props.windSpeed.values, (b, v) => { b.windKmh = Math.max(b.windKmh, v); });
  const c2f = (c) => Math.round(c * 9 / 5 + 32);
  return Object.keys(byDate).sort().slice(0, 7).map((date) => {
    const b = byDate[date];
    return {
      date,
      snowIn: Math.round(b.snowRaw * snowFactor * 10) / 10,
      hiF: b.hiC === -Infinity ? null : c2f(b.hiC),
      loF: b.loC === Infinity ? null : c2f(b.loC),
      windMph: Math.round(b.windKmh * 0.621371),
    };
  });
}

/* ---- /api/conditions ---- */
async function buildConditions() {
  const nowEpoch = Math.floor(Date.now() / 1000);
  const meteoLocs = PLACES.concat(RESORTS.map((r) => ({ name: r.name, lat: r.lat, lon: r.lon })));

  const [cc3, cc9, cc10, lcs3, lcs9, lcs10, meteo, meteoHourly, nwsList, roadNotes, resortLifts] = await Promise.all([
    fetchJSON('https://cwwp2.dot.ca.gov/data/d3/cc/ccStatusD03.json', 8000).catch(() => null),
    fetchJSON('https://cwwp2.dot.ca.gov/data/d9/cc/ccStatusD09.json', 8000).catch(() => null),
    fetchJSON('https://cwwp2.dot.ca.gov/data/d10/cc/ccStatusD10.json', 8000).catch(() => null),
    fetchJSON('https://cwwp2.dot.ca.gov/data/d3/lcs/lcsStatusD03.json', 10000).catch(() => null),
    fetchJSON('https://cwwp2.dot.ca.gov/data/d9/lcs/lcsStatusD09.json', 10000).catch(() => null),
    fetchJSON('https://cwwp2.dot.ca.gov/data/d10/lcs/lcsStatusD10.json', 10000).catch(() => null),
    fetchJSON(meteoURL(meteoLocs), 12000).catch(() => null),
    fetchJSON(meteoHourlyURL(PLACES), 12000).catch(() => null),
    Promise.all(PLACES.map((p) => fetchNWS(p).catch(() => null))),
    Promise.all(HIGHWAYS.map((h) =>
      fetchText(`https://roads.dot.ca.gov/roadscell.php?roadnumber=${h.caltrans}`, 8000)
        .then(extractRoadNotes).catch(() => null))),
    Promise.all(RESORTS.map(fetchResortLift)),
  ]);
  const ccByDistrict = { '3': cc3, '9': cc9, '10': cc10 };
  const lcsByDistrict = { '3': lcs3, '9': lcs9, '10': lcs10 };

  /* Counties each district's closures are filtered to — the corridors the
     dashboard covers. SR-88 runs through Amador + Alpine (District 10). */
  const COUNTIES_BY_DISTRICT = { '3': ['Placer', 'Nevada', 'El Dorado'], '9': ['Mono', 'Inyo'], '10': ['Amador', 'Alpine'] };

  const roads = HIGHWAYS.map((h, i) => {
    const cc = ccByDistrict[h.district];
    const lcs = lcsByDistrict[h.district];
    const summary = cc ? summarizeChainControls(cc, h.route, h.latMin, h.latMax) : null;
    const counties = COUNTIES_BY_DISTRICT[h.district] || [];
    const closures = lcs ? activeClosures(lcs, h.route, counties, nowEpoch) : [];
    const fullClosure = closures.some((c) => c.full);
    let badge = 'unknown', badgeLabel = 'Status unavailable', detail = '';
    if (fullClosure) {
      badge = 'closed'; badgeLabel = 'Closed';
      detail = closures.filter((c) => c.full).map((c) => c.where).join('; ');
    } else if (summary) {
      const [b, label] = CC_BADGE[summary.worstStatus] || ['unknown', 'Status unavailable'];
      badge = b; badgeLabel = label;
      detail = summary.worstStatus === 'R-0'
        ? 'No chain controls in effect.'
        : `${summary.worstDescription} (${summary.worstLocation}.)`;
      if (summary.activeCount > 1) detail += ` ${summary.activeCount} control points active on this route.`;
    }
    if (closures.length && !fullClosure) {
      detail += (detail ? ' ' : '') + `${closures.length} active lane closure${closures.length > 1 ? 's' : ''} reported.`;
    }
    const carRule = fullClosure
      ? 'Road closed to all traffic'
      : summary
        ? (CAR_RULES[summary.worstStatus] || null)
        : null;
    return {
      id: h.id, badge, badgeLabel, detail, carRule,
      controls: summary ? summary.active : [],
      closures,
      notes: roadNotes[i] || null,
    };
  });

  // Weather: Open-Meteo multi-model base; NWS headline snow for the 5 places;
  // hourly snow level + day/night splits for the 5 places.
  const wxAll = meteo ? normalizeMeteo(meteo, meteoLocs) : [];
  const wxByName = {};
  wxAll.forEach((w) => { wxByName[w.name] = w; });
  const hourlyByName = meteoHourly ? normalizeHourly(meteoHourly, PLACES) : {};
  const nwsByName = {};
  nwsList.forEach((n, i) => { if (n) nwsByName[PLACES[i].name] = n; });

  for (const p of PLACES) {
    let w = wxByName[p.name];
    const nwsDays = nwsByName[p.name];
    if (!w && nwsDays) {
      // Open-Meteo down but NWS up: build the place card from NWS alone.
      w = { name: p.name, current: null, days: nwsDays.map((d) => ({ ...d, snowLo: null, snowHi: null, snowSrc: 'nws' })) };
      wxByName[p.name] = w;
    }
    if (!w) continue;
    const nwsMap = {};
    (nwsDays || []).forEach((d) => { nwsMap[d.date] = d; });
    const hourlyMap = hourlyByName[p.name] || {};
    w.days = w.days.map((d) => {
      const n = nwsMap[d.date];
      const h = hourlyMap[d.date];
      return {
        ...d,
        snowIn: n ? n.snowIn : d.snowIn,
        snowSrc: n ? 'nws' : 'open-meteo',
        // NWS temps/wind fill gaps only; Open-Meteo stays the temp source.
        hiF: d.hiF ?? (n ? n.hiF : null),
        loF: d.loF ?? (n ? n.loF : null),
        windMph: d.windMph ?? (n ? n.windMph : null),
        snowDay: h ? h.snowDay : null,
        snowNight: h ? h.snowNight : null,
        snowLevelFt: h ? h.snowLevelFt : null,
      };
    });
    w.snowSrc = w.days.some((d) => d.snowSrc === 'nws') ? 'nws' : 'open-meteo';
  }

  const resorts = resortLifts.map((r) => ({
    name: r.name, site: r.site,
    liftsTotal: r.lifts, runsTotal: r.runs,
    liftsOpen: r.liftsOpen, runsOpen: r.runsOpen,
    status: r.status,
    source: r.source,
    passes: r.passes || [],
    snow: r.snow || null,
    parking: r.parking || { reservations: null, url: null, note: null },
    statusNote: r.status === 'unknown' ? 'Live lift status unavailable — check the resort site.' : null,
  }));

  const directCount = resortLifts.filter((r) => r.source === 'direct').length;
  const nwsCount = Object.keys(nwsByName).length;

  return {
    updatedAt: new Date().toISOString(),
    roads,
    resorts,
    weather: PLACES.map((p) => wxByName[p.name]).filter(Boolean),
    resortWx: wxByName,
    sources: {
      chainControls: (cc3 || cc9 || cc10) ? 'live' : 'unavailable',
      laneClosures: (lcs3 || lcs9 || lcs10) ? 'live' : 'unavailable',
      directLifts: directCount,
      nws: nwsCount ? 'live' : 'unavailable',
      nwsPlaces: nwsCount,
      openMeteo: meteo ? 'live' : 'unavailable',
    },
  };
}

function conditionsResponse(body, cacheState) {
  return new Response(body, {
    headers: {
      'Content-Type': 'application/json',
      'Cache-Control': `public, max-age=60, stale-while-revalidate=${CACHE_TTL_SECONDS}`,
      'Access-Control-Allow-Origin': '*',
      'X-Cache': cacheState,
    },
  });
}

async function refreshConditions(cache, cacheKey) {
  if (memRefreshing) return memCache?.body;
  memRefreshing = true;
  try {
    const data = await buildConditions();
    const body = JSON.stringify(data);
    memCache = { at: Date.now(), body };
    // Store long-lived copy for SWR; freshness tracked via X-Cached-At.
    await cache.put(cacheKey, new Response(body, {
      headers: {
        'Content-Type': 'application/json',
        'Cache-Control': `public, max-age=${CACHE_STORE_SECONDS}`,
        'Access-Control-Allow-Origin': '*',
        'X-Cached-At': String(memCache.at),
      },
    })).catch(() => {});
    return body;
  } finally {
    memRefreshing = false;
  }
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (url.pathname === '/api/conditions') {
      const cache = caches.default;
      // Normalized key: ignore query/headers so all visitors share one entry.
      const cacheKey = new Request('https://tahoe.jeffventures.org/api/conditions');
      const now = Date.now();
      try {
        // 1) In-memory (same isolate): instant.
        if (memCache) {
          const age = (now - memCache.at) / 1000;
          if (age >= CACHE_TTL_SECONDS && ctx) ctx.waitUntil(refreshConditions(cache, cacheKey));
          return conditionsResponse(memCache.body, age < CACHE_TTL_SECONDS ? 'HIT-MEM' : 'STALE-MEM');
        }
        // 2) Cache API (per-colo): serve fresh or stale, refresh in background.
        const cached = await cache.match(cacheKey);
        if (cached) {
          const body = await cached.text();
          const at = Number(cached.headers.get('X-Cached-At')) || 0;
          memCache = { at: at || now, body };
          const age = at ? (now - at) / 1000 : 0;
          if (age >= CACHE_TTL_SECONDS && ctx) ctx.waitUntil(refreshConditions(cache, cacheKey));
          return conditionsResponse(body, age < CACHE_TTL_SECONDS ? 'HIT' : 'STALE');
        }
        // 3) Cold: build once (~6-9s upstream), populate both caches.
        const body = await refreshConditions(cache, cacheKey);
        return conditionsResponse(body, 'MISS');
      } catch (e) {
        if (memCache) return conditionsResponse(memCache.body, 'STALE-ERROR');
        return new Response(JSON.stringify({ error: 'conditions unavailable', detail: String(e) }), {
          status: 502, headers: { 'Content-Type': 'application/json' },
        });
      }
    }

    if (url.pathname === '/api/health') {
      return new Response(JSON.stringify({ ok: true, time: new Date().toISOString() }), {
        headers: { 'Content-Type': 'application/json' },
      });
    }


    if (env.ASSETS) return env.ASSETS.fetch(request);
    return new Response('Static assets binding (ASSETS) is not configured.', { status: 500 });
  },
};
