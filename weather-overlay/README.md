# Webcam weather overlay

A lightweight web page for the CamOverlay **HTML Overlay** widget on the marina's
Axis P1488-LE webcam. It shows current conditions from the marina's Davis weather
station, Lake Champlain water temperature and level, the NWS Burlington lake
forecast (waves and wind), and a 4-day forecast for Port Henry.

It runs as a single Cloudflare Worker:

| Path | What it serves |
|------|----------------|
| `/` | The overlay page (`public/index.html`) with the latest conditions already embedded, so the camera's first screenshot has data. |
| `/api/conditions` | One JSON document with every data source combined (open CORS, cached). |
| `/api/health` | Liveness check. |

## Data sources

| Section of the overlay | Source | Refresh |
|------------------------|--------|---------|
| Temperature, feels-like, humidity, dew point, wind, gusts, barometer, rain today | Davis WeatherLink v2 API, station **116112** (Bridgeview Harbour Marina) | 2 min |
| Sky condition and icon, 4-day forecast | NWS gridpoint forecast, office BTV grid 84,35 (Port Henry) | 15 min |
| Lake forecast lines (wind in knots, waves) | NWS Burlington *Recreational Forecast* (product REC), "Southern Waters of Lake Champlain" section | 30 min |
| Water temp, lake level (NGVD29), backup wind | USGS gauge 04294413, Lake Champlain at Port Henry | 10 min |
| Alert banner | NWS active alerts for zone NYZ035 (Eastern Essex County), e.g. Lake Wind Advisory | 5 min |
| Sunrise / sunset | Computed in the Worker for the marina's coordinates | – |

If the Davis station or its API is unavailable, the page says "Station offline"
in the header and falls back to the NWS temperature and the USGS gauge wind, so
the overlay never goes blank. Each source is cached in the Worker and the last
good value is served if an upstream request fails.

## One-time setup

Requirements: Node.js and [wrangler](https://developers.cloudflare.com/workers/wrangler/)
(`npm install -g wrangler`), logged in with `wrangler login` to the
**Bridgeview Harbour Marina** Cloudflare account.

1. Set the WeatherLink v2 credentials as Worker secrets (the key and secret come
   from weatherlink.com, Account, **API Key v2**). Run each command from this
   folder and paste the value when prompted:

   ```bash
   wrangler secret put WEATHERLINK_API_KEY
   ```

   ```bash
   wrangler secret put WEATHERLINK_API_SECRET
   ```

2. Deploy:

   ```bash
   wrangler deploy
   ```

   The output ends with the Worker's URL, for example
   `https://bvh-weather-overlay.<account>.workers.dev`.

3. Check it: open `<worker url>/api/conditions` and confirm `"errors": {}` and a
   populated `station` object. Then open `<worker url>/` to see the panel.

## CamOverlay settings (HTML Overlay widget)

| Setting | Value |
|---------|-------|
| Source URL | `https://<worker url>/` |
| Width / Height | **640 × 880** px at 3840×2160. Any size works: the page scales its text from the width, and 880 is the height where the layout fills the box with no empty space. Keep the ratio roughly 1 : 1.375 (e.g. 560 × 770, 720 × 990). |
| Position | Top Right (or wherever the AccuWeather widget was), offset 10 / 10 |

The page polls `/api/conditions` every 3 minutes on its own; the widget's own
refresh/reload interval can be anything. If CamOverlay composites the page with
transparency you can round the corners by changing `--radius` in `index.html`
(default `0px`, i.e. a solid dark card, which looks right either way).

## Local development

```bash
cp .dev.vars.example .dev.vars   # then fill in the WeatherLink key + secret
wrangler dev
```

Open <http://127.0.0.1:8787/>. Without `.dev.vars` the page still renders with
the NWS and USGS data; only the station section is blank.

In a desktop browser console `renderOverlay(data)` re-renders the page with any
JSON you pass, which is handy for checking how alerts or other conditions look.

## Customizing

- Colors, sizes and fonts: the `:root` block and CSS at the top of `public/index.html`.
- Which lake forecast section is shown (Northern / Broad / Southern Waters), the
  NWS grid point, alert zone and USGS site: the `SITE` block at the top of `src/index.js`.
- Cache lifetimes: the `TTL` block in `src/index.js`.

After editing, run `wrangler deploy` again. Static files are uploaded with the Worker.

## Troubleshooting

- `errors.station` says secrets are not set: run the two `wrangler secret put`
  commands above and redeploy (secrets persist across deploys once set).
- `errors.station` is `HTTP 401/403`: the key or secret is wrong, or the station
  is not on the account that owns the key.
- `errors.lakeForecast`: NWS changed the REC product layout or it is temporarily
  missing; the page simply hides the lake forecast lines until it returns.
- Camera shows a blank or white box: the camera cannot reach the Worker URL from
  its network (check DNS / firewall from the camera's LAN), or the URL has a typo.
