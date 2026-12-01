/**
 * tahoe.jeffventures.org — Cloudflare Worker
 *
 * Serves the Tahoe conditions dashboard (static files from ./public via the
 * ASSETS binding) and provides /api/conditions, which aggregates live data:
 *   - Caltrans CWWP2 chain-control feed (District 3) — R-0/R-1/R-2/R-3, truck screening
 *   - Caltrans CWWP2 lane-closure feed (District 3) — active closures on the Tahoe routes
 *   - Caltrans roadscell.php text conditions per highway
 *   - Liftie (liftie.info) per-resort lift status (best effort — Liftie is behind
 *     bot protection; failures degrade to "status unavailable", never a guess)
 *   - Open-Meteo forecast for 5 places + all 13 resorts (one multi-location call)
 *
 * No API keys. Response is cached 5 minutes (Cache API + Cache-Control).
 * Free-tier budget: one /api/conditions call makes ~22 upstream fetches
 * (13 Liftie + 5 roadscell + 2 CWWP2 + 1 Open-Meteo + 1 OpenSkiMap-free
 * resort metadata is hardcoded below), under the 50 subrequest/request limit.
 */

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
const CACHE_TTL_SECONDS = 300;

/* Resort metadata verified Nov 30, 2026 via OpenSkiMap (lifts/runs totals,
   coordinates, official sites). Liftie slugs are best-effort guesses — if a
   resort shows "status unavailable", check its slug at https://liftie.info
   and correct it here. */
const RESORTS = [
  { name: 'Palisades Tahoe',  slug: 'palisades',   lat: 39.192, lon: -120.250, site: 'https://www.palisadestahoe.com',       lifts: 27, runs: 122 },
  { name: 'Heavenly',         slug: 'heavenly',    lat: 38.940, lon: -119.912, site: 'https://www.skiheavenly.com/',         lifts: 27, runs: 143 },
  { name: 'Northstar',        slug: 'northstar',   lat: 39.259, lon: -120.137, site: 'https://www.northstarcalifornia.com/', lifts: 20, runs: 130 },
  { name: 'Kirkwood',         slug: 'kirkwood',    lat: 38.674, lon: -120.065, site: 'https://www.kirkwood.com/',           lifts: 13, runs: 58 },
  { name: 'Sierra-at-Tahoe',  slug: 'sierra',      lat: 38.796, lon: -120.079, site: 'https://www.sierraattahoe.com/',      lifts: 13, runs: 41 },
  { name: 'Sugar Bowl',       slug: 'sugarbowl',   lat: 39.301, lon: -120.336, site: 'https://www.sugarbowl.com/',          lifts: 13, runs: 94 },
  { name: 'Mt. Rose',         slug: 'mtrose',      lat: 39.319, lon: -119.884, site: 'https://skirose.com/',               lifts: 8,  runs: 60 },
  { name: 'Boreal',           slug: 'boreal',      lat: 39.331, lon: -120.348, site: 'https://www.rideboreal.com/winter',   lifts: 7,  runs: 30 },
  { name: 'Diamond Peak',     slug: 'diamondpeak', lat: 39.254, lon: -119.914, site: 'https://www.diamondpeak.com/',        lifts: 6,  runs: 31 },
  { name: 'Homewood',         slug: 'homewood',    lat: 39.077, lon: -120.173, site: 'https://www.skihomewood.com/',       lifts: 7,  runs: 70 },
  { name: 'Donner Ski Ranch', slug: 'donner',      lat: 39.323, lon: -120.338, site: 'https://www.donnerskiranch.com/',     lifts: 8,  runs: 52 },
  { name: 'Soda Springs',     slug: 'sodasprings', lat: 39.318, lon: -120.385, site: 'https://www.skisodasprings.com/',     lifts: 6,  runs: 18 },
  { name: 'Tahoe Donner',     slug: 'tahoedonner', lat: 39.367, lon: -120.272, site: 'https://www.tahoedonner.com/downhill-ski/', lifts: 5, runs: 0 },
];

const HIGHWAYS = [
  { id: 'i80',   label: 'I-80',   sub: 'Donner Pass · Sacramento to Reno',        route: 'I-80',   caltrans: 80 },
  { id: 'us50',  label: 'US-50',  sub: 'Echo Summit · Sacramento to South Lake',  route: 'US-50',  caltrans: 50 },
  { id: 'sr89',  label: 'SR-89',  sub: 'Tahoe City – South Lake Tahoe',          route: 'SR-89',  caltrans: 89 },
  { id: 'sr267', label: 'SR-267', sub: 'Truckee – Kings Beach',                  route: 'SR-267', caltrans: 267 },
  { id: 'sr28',  label: 'SR-28',  sub: 'North Shore · Tahoe City – Kings Beach', route: 'SR-28',  caltrans: 28 },
];

const PLACES = [
  { name: 'Truckee',          lat: 39.32, lon: -120.18 },
  { name: 'South Lake Tahoe', lat: 38.94, lon: -119.98 },
  { name: 'Palisades Tahoe',  lat: 39.19, lon: -120.25 },
  { name: 'Heavenly',         lat: 38.94, lon: -119.92 },
  { name: 'Kirkwood',         lat: 38.67, lon: -120.07 },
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

async function fetchJSON(url, ms) {
  const r = await fetchTimeout(url, ms);
  if (!r.ok) throw new Error(`HTTP ${r.status} for ${url}`);
  return r.json();
}

async function fetchText(url, ms) {
  const r = await fetchTimeout(url, ms);
  if (!r.ok) throw new Error(`HTTP ${r.status} for ${url}`);
  return r.text();
}

/* ---- Caltrans chain controls (CWWP2 District 3) ---- */
function summarizeChainControls(ccData, route) {
  const points = (ccData.data || [])
    .map((e) => e.cc)
    .filter((c) => c && c.location && c.location.route === route);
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

/* ---- Caltrans lane closures (CWWP2 District 3) ---- */
function activeClosures(lcsData, route, nowEpoch) {
  const out = [];
  for (const item of lcsData.data || []) {
    const lcs = item.lcs;
    if (!lcs || !lcs.location || !lcs.location.begin) continue;
    if (lcs.location.begin.beginRoute !== route) continue;
    const county = lcs.location.begin.beginCounty;
    if (!['Placer', 'Nevada', 'El Dorado'].includes(county)) continue; // Tahoe corridors only
    const ts = lcs.closure && lcs.closure.closureTimestamp;
    if (!ts) continue;
    const start = Number(ts.closureStartEpoch || 0);
    const end = ts.isClosureEndIndefinite === 'true' ? Infinity : Number(ts.closureEndEpoch || 0);
    if (!(start <= nowEpoch && nowEpoch <= end)) continue; // not active right now
    const total = Number(lcs.closure.totalExistingLanes || 0);
    const closed = Number(lcs.closure.lanesClosed || 0);
    out.push({
      type: lcs.closure.typeOfClosure || 'Closure',
      where: [lcs.location.begin.beginNearbyPlace, lcs.location.begin.beginLocationName].filter(Boolean).join(' — '),
      detail: lcs.closure.typeOfWork || '',
      delay: lcs.closure.estimatedDelay || '',
      full: total > 0 && closed >= total,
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

/* ---- Liftie (best effort; 403s from bot protection are common) ---- */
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

/* ---- Open-Meteo (one multi-location call) ---- */
function meteoURL(locs) {
  const lat = locs.map((l) => l.lat).join(',');
  const lon = locs.map((l) => l.lon).join(',');
  return `https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}` +
    `&daily=temperature_2m_max,temperature_2m_min,snowfall_sum,wind_speed_10m_max` +
    `&current=temperature_2m,wind_speed_10m,snowfall` +
    `&timezone=America%2FLos_Angeles&forecast_days=4` +
    `&temperature_unit=fahrenheit&wind_speed_unit=mph&precipitation_unit=inch`;
}

function normalizeMeteo(raw, locs) {
  const arr = Array.isArray(raw) ? raw : [raw];
  return arr.map((r, i) => {
    const d = r.daily || {};
    const days = (d.time || []).map((t, j) => ({
      date: t,
      hiF: Math.round(d.temperature_2m_max[j]),
      loF: Math.round(d.temperature_2m_min[j]),
      snowIn: d.snowfall_sum[j] || 0,
      windMph: Math.round(d.wind_speed_10m_max[j] || 0),
    }));
    const c = r.current || {};
    return {
      name: locs[i].name,
      current: c.temperature_2m != null
        ? { tempF: Math.round(c.temperature_2m), windMph: Math.round(c.wind_speed_10m || 0), snowIn: c.snowfall || 0 }
        : null,
      days,
    };
  });
}

/* ---- /api/conditions ---- */
async function buildConditions() {
  const nowEpoch = Math.floor(Date.now() / 1000);
  const meteoLocs = PLACES.concat(RESORTS.map((r) => ({ name: r.name, lat: r.lat, lon: r.lon })));

  const [cc, lcs, meteo, roadNotes, lifties] = await Promise.all([
    fetchJSON('https://cwwp2.dot.ca.gov/data/d3/cc/ccStatusD03.json', 8000).catch(() => null),
    fetchJSON('https://cwwp2.dot.ca.gov/data/d3/lcs/lcsStatusD03.json', 10000).catch(() => null),
    fetchJSON(meteoURL(meteoLocs), 10000).catch(() => null),
    Promise.all(HIGHWAYS.map((h) =>
      fetchText(`https://roads.dot.ca.gov/roadscell.php?roadnumber=${h.caltrans}`, 8000)
        .then(extractRoadNotes).catch(() => null))),
    Promise.all(RESORTS.map(fetchLiftie)),
  ]);

  const roads = HIGHWAYS.map((h, i) => {
    const summary = cc ? summarizeChainControls(cc, h.route) : null;
    const closures = lcs ? activeClosures(lcs, h.route, nowEpoch) : [];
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

  const wxAll = meteo ? normalizeMeteo(meteo, meteoLocs) : [];
  const wxByName = {};
  wxAll.forEach((w) => { wxByName[w.name] = w; });

  const resorts = lifties.map((r) => ({
    name: r.name, site: r.site,
    liftsTotal: r.lifts, runsTotal: r.runs,
    liftsOpen: r.liftsOpen, runsOpen: r.runsOpen,
    status: r.status,
    statusNote: r.status === 'unknown' ? 'Live lift status unavailable — check the resort site.' : null,
  }));

  return {
    updatedAt: new Date().toISOString(),
    roads,
    resorts,
    weather: PLACES.map((p) => wxByName[p.name]).filter(Boolean),
    resortWx: wxByName,
    sources: {
      chainControls: cc ? 'live' : 'unavailable',
      laneClosures: lcs ? 'live' : 'unavailable',
      liftie: lifties.some((r) => r.status !== 'unknown') ? 'live' : 'unavailable',
      openMeteo: meteo ? 'live' : 'unavailable',
    },
  };
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === '/api/conditions') {
      const cache = caches.default;
      const cacheKey = new Request(url.toString(), request);
      let res = await cache.match(cacheKey);
      if (!res) {
        try {
          const data = await buildConditions();
          res = new Response(JSON.stringify(data), {
            headers: {
              'Content-Type': 'application/json',
              'Cache-Control': `public, max-age=${CACHE_TTL_SECONDS}`,
              'Access-Control-Allow-Origin': '*',
            },
          });
          // Cache a clone; serve the original.
          await cache.put(cacheKey, res.clone());
        } catch (e) {
          return new Response(JSON.stringify({ error: 'conditions unavailable', detail: String(e) }), {
            status: 502, headers: { 'Content-Type': 'application/json' },
          });
        }
      }
      return res;
    }

    if (url.pathname === '/api/health') {
      return new Response(JSON.stringify({ ok: true, time: new Date().toISOString() }), {
        headers: { 'Content-Type': 'application/json' },
      });
    }

    // Everything else: static files from ./public (index.html).
    if (env.ASSETS) return env.ASSETS.fetch(request);
    return new Response('Static assets binding (ASSETS) is not configured.', { status: 500 });
  },
};
