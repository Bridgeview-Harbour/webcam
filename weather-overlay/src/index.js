/**
 * Bridgeview Harbour Marina — webcam weather overlay
 *
 * Cloudflare Worker that serves the overlay page (public/index.html) and a single
 * aggregated JSON endpoint, GET /api/conditions, built from:
 *
 *   - Davis WeatherLink v2 API  — the marina's weather station (needs API key + secret)
 *   - NWS gridpoint forecast    — Port Henry, NY (office BTV, grid 84,35)
 *   - NWS Burlington "Recreational Forecast" (REC) — Lake Champlain, Southern Waters
 *   - USGS gauge 04294413       — Lake Champlain at Port Henry: water temp, level, wind
 *   - NWS active alerts         — forecast zone NYZ035 (Eastern Essex County)
 *
 * Every upstream source is cached in memory (per Worker isolate) and served stale
 * if the source is temporarily unavailable, so the camera always gets an answer
 * quickly and the upstream APIs are not hammered.
 */

const SITE = {
  name: 'Bridgeview Harbour Marina',
  place: 'Port Henry, NY',
  lat: 44.04264,
  lon: -73.45567,
  tz: 'America/New_York',
  nws: {
    office: 'BTV',
    gridX: 84,
    gridY: 35,
    zone: 'NYZ035',
    recOffice: 'BTV',
    recSection: /Southern Waters/i,
  },
  usgsSite: '04294413',
};

// NWS asks every API client to identify itself.
const USER_AGENT = 'BridgeviewHarbourWebcamOverlay/1.0 (https://www.bridgeviewharbour.com)';

// Cache lifetimes, in seconds.
const TTL = {
  station: 120,      // Davis station reports every minute; 2 min keeps API use low
  lake: 600,         // USGS gauge reports every 15 min
  forecast: 900,     // NWS gridpoint forecast
  lakeForecast: 1800,// REC product is issued a few times a day
  alerts: 300,
};

// ───────────────────────────── caching ─────────────────────────────

const memCache = new Map(); // key -> { expires: ms, value }

async function cached(key, ttlSec, loader) {
  const now = Date.now();
  const hit = memCache.get(key);
  if (hit && hit.expires > now) return hit.value;
  try {
    const value = await loader();
    memCache.set(key, { expires: now + ttlSec * 1000, value });
    return value;
  } catch (err) {
    // Serve the last good value (even if expired) rather than nothing.
    if (hit) return hit.value;
    throw err;
  }
}

async function fetchJson(url, init = {}, timeoutMs = 10000) {
  const res = await fetch(url, {
    ...init,
    headers: {
      'User-Agent': USER_AGENT,
      Accept: 'application/json, */*;q=0.8',
      ...(init.headers || {}),
    },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} from ${new URL(url).host}`);
  return res.json();
}

// ───────────────────────────── helpers ─────────────────────────────

const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const round = (v, places = 0) => (v == null ? null : Math.round(v * 10 ** places) / 10 ** places);

function localTime(isoOrDate) {
  if (!isoOrDate) return null;
  const d = isoOrDate instanceof Date ? isoOrDate : new Date(isoOrDate);
  if (Number.isNaN(d.getTime())) return null;
  return new Intl.DateTimeFormat('en-US', {
    timeZone: SITE.tz, hour: 'numeric', minute: '2-digit',
  }).format(d);
}

function localWeekday(iso) {
  return new Intl.DateTimeFormat('en-US', { timeZone: SITE.tz, weekday: 'short' }).format(new Date(iso));
}

function localDateParts(d = new Date()) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: SITE.tz, year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(d);
  const get = (t) => Number(parts.find((p) => p.type === t).value);
  return { y: get('year'), m: get('month'), d: get('day') };
}

const COMPASS = ['N', 'NNE', 'NE', 'ENE', 'E', 'ESE', 'SE', 'SSE', 'S', 'SSW', 'SW', 'WSW', 'W', 'WNW', 'NW', 'NNW'];
function compass(deg) {
  if (deg == null) return null;
  return COMPASS[Math.round((((deg % 360) + 360) % 360) / 22.5) % 16];
}

/** NWS icon URL -> { period: 'day'|'night', code: 'sct', codes: [...] } */
function parseIcon(url) {
  if (!url) return null;
  const m = url.match(/\/icons\/land\/(day|night)\/([^?]+)/);
  if (!m) return null;
  const codes = m[2].split('/').map((seg) => seg.split(',')[0]);
  return { period: m[1], code: codes[0], codes };
}

// ───────────────────────────── sources ─────────────────────────────

/** Davis WeatherLink v2: current conditions for the marina station. */
async function loadStation(env) {
  const key = env.WEATHERLINK_API_KEY;
  const secret = env.WEATHERLINK_API_SECRET;
  const id = env.WEATHERLINK_STATION_ID;
  if (!key || !secret) {
    throw new Error('WeatherLink secrets not set (wrangler secret put WEATHERLINK_API_KEY / WEATHERLINK_API_SECRET)');
  }
  const url = `https://api.weatherlink.com/v2/current/${encodeURIComponent(id)}?api-key=${encodeURIComponent(key)}`;
  const data = await fetchJson(url, { headers: { 'X-Api-Secret': secret } });

  const sensors = Array.isArray(data.sensors) ? data.sensors : [];
  const find = (pred) => {
    for (const s of sensors) {
      const d = s && Array.isArray(s.data) ? s.data[0] : null;
      if (d && pred(d)) return d;
    }
    return null;
  };
  const iss = find((d) => 'temp' in d && 'wind_speed_last' in d); // ISS / outdoor sensor suite
  const baro = find((d) => 'bar_sea_level' in d);                  // barometer
  const air = find((d) => 'aqi_val' in d || 'aqi_nowcast_val' in d); // AirLink, if present
  if (!iss) throw new Error('WeatherLink response has no outdoor sensor data');

  const temp = num(iss.temp);
  const windChill = num(iss.wind_chill);
  const heatIndex = num(iss.heat_index);
  let feels = temp;
  if (temp != null) {
    if (temp <= 50 && windChill != null) feels = windChill;
    else if (temp >= 80 && heatIndex != null) feels = heatIndex;
  }

  const observedAt = iss.ts ? new Date(iss.ts * 1000).toISOString() : null;
  return {
    observedAt,
    observedAtLocal: localTime(observedAt),
    tempF: round(temp),
    feelsLikeF: round(feels),
    humidity: round(num(iss.hum)),
    dewPointF: round(num(iss.dew_point)),
    // 2-minute average wind (what NWS reports as "sustained"), plus 10-minute peak gust.
    windMph: round(num(iss.wind_speed_avg_last_2_min) ?? num(iss.wind_speed_last)),
    windDir: round(num(iss.wind_dir_scalar_avg_last_2_min) ?? num(iss.wind_dir_last)),
    windGustMph: round(num(iss.wind_speed_hi_last_10_min)),
    windGustDir: round(num(iss.wind_dir_at_hi_speed_last_10_min)),
    windLastMph: round(num(iss.wind_speed_last)),
    windLastDir: round(num(iss.wind_dir_last)),
    pressureIn: baro ? round(num(baro.bar_sea_level), 2) : null,
    pressureTrend: baro ? round(num(baro.bar_trend), 3) : null, // inHg change over the last 3 h
    rainTodayIn: round(num(iss.rainfall_daily_in), 2),
    rainRateInHr: round(num(iss.rain_rate_last_in), 2),
    rainLast24In: round(num(iss.rainfall_last_24_hr_in), 2),
    rainStormIn: round(num(iss.rain_storm_in), 2),
    uvIndex: round(num(iss.uv_index), 1),
    solarRad: round(num(iss.solar_rad)),
    aqi: air
      ? { value: round(num(air.aqi_nowcast_val) ?? num(air.aqi_val)), desc: air.aqi_nowcast_desc || air.aqi_desc || null }
      : null,
  };
}

/** NWS 7-day forecast for the marina's grid point, grouped into days. */
async function loadForecast() {
  const { office, gridX, gridY } = SITE.nws;
  const data = await fetchJson(
    `https://api.weather.gov/gridpoints/${office}/${gridX},${gridY}/forecast`,
    { headers: { Accept: 'application/geo+json' } },
  );
  const props = data.properties || {};
  const periods = (props.periods || []).map((p) => ({
    number: p.number,
    name: p.name,
    start: p.startTime,
    end: p.endTime,
    isDaytime: !!p.isDaytime,
    tempF: num(p.temperature),
    windSpeed: p.windSpeed || null,      // e.g. "9 to 24 mph"
    windDir: p.windDirection || null,    // e.g. "N"
    short: p.shortForecast || null,
    icon: parseIcon(p.icon),
    pop: num(p.probabilityOfPrecipitation && p.probabilityOfPrecipitation.value),
  }));

  const days = [];
  for (const p of periods) {
    const date = p.start.slice(0, 10); // startTime carries the local offset
    let day = days.find((d) => d.date === date);
    if (!day) {
      day = { date, label: localWeekday(p.start), hiF: null, loF: null, icon: null, short: null, windSpeed: null, windDir: null, pop: null };
      days.push(day);
    }
    if (p.isDaytime) {
      day.hiF = p.tempF;
      day.icon = p.icon; day.short = p.short; day.windSpeed = p.windSpeed; day.windDir = p.windDir; day.pop = p.pop;
    } else {
      day.loF = p.tempF;
      if (!day.icon) { day.icon = p.icon; day.short = p.short; day.windSpeed = p.windSpeed; day.windDir = p.windDir; day.pop = p.pop; }
    }
  }
  if (days.length) days[0].label = 'Today';

  return {
    updated: props.updateTime || null,
    updatedLocal: localTime(props.updateTime),
    now: periods[0] || null,
    periods,
    days: days.slice(0, 6),
  };
}

/**
 * NWS Burlington Recreational Forecast (product REC) — the Lake Champlain
 * marine-style forecast. We keep the "Southern Waters" section (Port Henry).
 */
async function loadLakeForecast() {
  const list = await fetchJson(`https://api.weather.gov/products/types/REC/locations/${SITE.nws.recOffice}`);
  const latest = (list['@graph'] || [])[0];
  if (!latest || !latest['@id']) throw new Error('No REC product available');
  const product = await fetchJson(latest['@id']);
  const text = (product.productText || '').replace(/\r/g, '');

  const section = text.split('&&').find((s) => SITE.nws.recSection.test(s));
  if (!section) throw new Error('Southern Waters section not found in REC product');

  const titleMatch = section.match(/\.The Forecast for the ([^.]+?),/i);
  const periods = [];
  for (const chunk of section.split(/\n(?=\.)/)) {
    const m = chunk.match(/^\.([A-Z][A-Z ]+?)\.\.\.([\s\S]*)$/);
    if (!m) continue;
    const name = m[1].trim();
    const body = m[2].split(/\n\s*\n/)[0].replace(/\s+/g, ' ').trim();
    const sentences = body.split(/\.\s+|\.$/).map((s) => s.trim()).filter(Boolean);
    const wind = sentences.find((s) => /wind/i.test(s)) || null;
    const waves = sentences.find((s) => /^waves/i.test(s)) || null;
    const sky = sentences.find((s) => !/wind|^waves/i.test(s)) || null;
    periods.push({
      name,
      title: name.toLowerCase().replace(/\b\w/g, (c) => c.toUpperCase()),
      wind, waves, sky, text: body,
    });
  }
  if (!periods.length) throw new Error('No forecast periods parsed from REC product');

  return {
    area: titleMatch ? titleMatch[1] : 'Southern Waters of Lake Champlain',
    issued: product.issuanceTime || latest.issuanceTime || null,
    issuedLocal: localTime(product.issuanceTime || latest.issuanceTime),
    periods,
  };
}

/** USGS instantaneous values for Lake Champlain at Port Henry. */
async function loadLake() {
  const params = '00010,62614,00035,00036,61728'; // water temp C, level NGVD29 ft, wind mph, wind dir, gust mph
  const url = `https://waterservices.usgs.gov/nwis/iv/?format=json&sites=${SITE.usgsSite}&parameterCd=${params}&siteStatus=all`;
  const data = await fetchJson(url);
  const out = {
    site: SITE.usgsSite, siteName: 'USGS Lake Champlain at Port Henry',
    observedAt: null, observedAtLocal: null,
    waterTempF: null, levelFt: null, levelDatum: 'NGVD29',
    windMph: null, windDir: null, windGustMph: null,
  };
  for (const ts of (data.value && data.value.timeSeries) || []) {
    const code = ts.variable && ts.variable.variableCode && ts.variable.variableCode[0] && ts.variable.variableCode[0].value;
    const vals = (ts.values && ts.values[0] && ts.values[0].value) || [];
    const last = vals[vals.length - 1];
    if (!last || last.value == null) continue;
    const v = Number(last.value);
    if (!Number.isFinite(v) || v <= -999) continue; // USGS uses -999999 for missing
    if (!out.observedAt || new Date(last.dateTime) > new Date(out.observedAt)) {
      out.observedAt = new Date(last.dateTime).toISOString();
    }
    if (code === '00010') out.waterTempF = round(v * 9 / 5 + 32);
    else if (code === '62614') out.levelFt = round(v, 2);
    else if (code === '00035') out.windMph = round(v);
    else if (code === '00036') out.windDir = round(v);
    else if (code === '61728') out.windGustMph = round(v);
  }
  if (out.waterTempF == null && out.levelFt == null) throw new Error('USGS returned no usable values');
  out.observedAtLocal = localTime(out.observedAt);
  return out;
}

const SEVERITY_RANK = { Extreme: 0, Severe: 1, Moderate: 2, Minor: 3, Unknown: 4 };

/** Active NWS alerts for the marina's forecast zone. */
async function loadAlerts() {
  const data = await fetchJson(
    `https://api.weather.gov/alerts/active/zone/${SITE.nws.zone}`,
    { headers: { Accept: 'application/geo+json' } },
  );
  return (data.features || [])
    .map((f) => f.properties || {})
    .map((p) => ({
      event: p.event || 'Weather Alert',
      headline: p.headline || null,
      severity: p.severity || 'Unknown',
      onset: p.onset || null,
      ends: p.ends || p.expires || null,
      endsLocal: localTime(p.ends || p.expires),
    }))
    .sort((a, b) => (SEVERITY_RANK[a.severity] ?? 9) - (SEVERITY_RANK[b.severity] ?? 9));
}

// ───────────────────────────── sun ─────────────────────────────

/**
 * Sunrise / sunset for today's local date (NOAA "sunrise equation", ±1–2 min).
 */
function sunTimes(now = new Date()) {
  const { y, m, d } = localDateParts(now);
  const rad = Math.PI / 180;
  const jDate = Date.UTC(y, m - 1, d) / 86400000 + 2440587.5; // 0h UT on the local date
  const n = Math.ceil(jDate - 2451545.0 + 0.0008);
  const jStar = n - SITE.lon / 360;                                  // mean solar noon (lon east-positive)
  const M = ((357.5291 + 0.98560028 * jStar) % 360 + 360) % 360;    // solar mean anomaly
  const C = 1.9148 * Math.sin(M * rad) + 0.02 * Math.sin(2 * M * rad) + 0.0003 * Math.sin(3 * M * rad);
  const lambda = ((M + C + 180 + 102.9372) % 360 + 360) % 360;      // ecliptic longitude
  const jTransit = 2451545.0 + jStar + 0.0053 * Math.sin(M * rad) - 0.0069 * Math.sin(2 * lambda * rad);
  const sinDec = Math.sin(lambda * rad) * Math.sin(23.4397 * rad);
  const cosDec = Math.sqrt(1 - sinDec * sinDec);
  const cosOmega = (Math.sin(-0.833 * rad) - Math.sin(SITE.lat * rad) * sinDec) / (Math.cos(SITE.lat * rad) * cosDec);
  if (cosOmega < -1 || cosOmega > 1) return { sunrise: null, sunset: null };
  const omega = Math.acos(cosOmega) / rad;
  const toDate = (j) => new Date((j - 2440587.5) * 86400000);
  return { sunrise: toDate(jTransit - omega / 360), sunset: toDate(jTransit + omega / 360) };
}

// ───────────────────────────── assembly ─────────────────────────────

async function buildConditions(env) {
  const results = await Promise.allSettled([
    cached('station', TTL.station, () => loadStation(env)),
    cached('forecast', TTL.forecast, loadForecast),
    cached('lakeForecast', TTL.lakeForecast, loadLakeForecast),
    cached('lake', TTL.lake, loadLake),
    cached('alerts', TTL.alerts, loadAlerts),
  ]);
  const errors = {};
  const pick = (i, name) => {
    const r = results[i];
    if (r.status === 'fulfilled') return r.value;
    errors[name] = r.reason instanceof Error ? r.reason.message : String(r.reason);
    return null;
  };
  const station = pick(0, 'station');
  const forecast = pick(1, 'forecast');
  const lakeForecast = pick(2, 'lakeForecast');
  const lake = pick(3, 'lake');
  const alerts = pick(4, 'alerts') || [];

  const now = new Date();
  const sun = sunTimes(now);
  const isDay = sun.sunrise && sun.sunset ? now >= sun.sunrise && now <= sun.sunset : true;

  return {
    generatedAt: now.toISOString(),
    generatedAtLocal: localTime(now),
    site: { name: SITE.name, place: SITE.place, lat: SITE.lat, lon: SITE.lon, tz: SITE.tz },
    station,
    forecast,
    lakeForecast,
    lake,
    alerts,
    sun: {
      sunrise: sun.sunrise ? sun.sunrise.toISOString() : null,
      sunset: sun.sunset ? sun.sunset.toISOString() : null,
      sunriseLocal: localTime(sun.sunrise),
      sunsetLocal: localTime(sun.sunset),
      isDay,
    },
    errors,
  };
}

// ───────────────────────────── HTTP ─────────────────────────────

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
};

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...CORS },
  });
}

/** Serve the overlay page with the current conditions embedded, so the very
 *  first screenshot the camera takes already has data in it. */
async function renderPage(request, env) {
  const assetUrl = new URL('/index.html', request.url);
  const asset = await env.ASSETS.fetch(new Request(assetUrl.toString(), { method: 'GET' }));
  if (!asset.ok) return new Response('index.html missing from assets', { status: 500 });
  let html = await asset.text();

  let data = null;
  try { data = await buildConditions(env); } catch (err) { console.error('buildConditions failed:', err && err.message); }
  const payload = JSON.stringify(data).replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
  html = html.replace('/*__DATA__*/null', payload);

  return new Response(html, {
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
    },
  });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;

    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return new Response('Method not allowed', { status: 405 });
    }

    try {
      if (path === '/api/conditions') return jsonResponse(await buildConditions(env));
      if (path === '/api/health') return jsonResponse({ ok: true, time: new Date().toISOString() });
      if (path === '/' || path === '/index.html') return renderPage(request, env);
      return env.ASSETS.fetch(request);
    } catch (err) {
      console.error(`${request.method} ${path} failed:`, err && err.message);
      return jsonResponse({ error: 'Internal error' }, 500);
    }
  },
};
