# Wanderlane

A Vue 3 + Vite walking-route planner that compares Google walking-route alternatives and estimates which may be less exposed to traffic.

## Run locally

1. Install Node.js 20.19+ (or 22.12+) and npm.
2. Create a Google Maps API key and enable **Maps JavaScript API** and **Directions API** for its Google Cloud project. Billing must be enabled. Restrict the key to your local/deployed website origins.
3. Copy `.env.example` to `.env` and set `VITE_GOOGLE_MAPS_API_KEY`.
4. Install and run:

   ```sh
   npm install
   npm run dev
   ```

Without a key, the app still opens and shows setup guidance in the map area.

## Tailscale

On the configured Mac mini, run:

```sh
npm run serve:tailscale
```

This builds the app, registers the private `/walks` Tailscale Serve route, and
starts the production preview on `127.0.0.1:5177`. Keep the command running
while using the app. Open
[`https://mac-mini-de-antoine.tail6086c9.ts.net/walks/`](https://mac-mini-de-antoine.tail6086c9.ts.net/walks/)
from a device connected to the same tailnet. The route does not replace the
existing portal, inbox, or recipe routes.

## Route ranking and data limits

- Google supplies the candidate walking routes. The app keeps its default route as **Fastest** and picks the highest-scoring Google alternative within the user's extra-time limit as **Quieter streets**.
- The estimate weights available signals: official road-noise contours **50%**, OpenStreetMap road attributes **35%**, and TomTom live road traffic **15%**. Missing signals are excluded and the remaining weights are normalized; missing data never counts as quiet.
- If all three external signals are unavailable, the app shows a clearly labeled, low-confidence fallback based only on road-name clues in Google's directions. That fallback is not presented as measured quietness.
- OpenStreetMap attributes are queried around sampled candidate-route points. They indicate road hierarchy, not measured traffic volume or sound.
- EEA noise-map coverage is incomplete and mostly represents modeled noise from major roads. Its public map service can be unavailable; in those cases the app shows the source as unavailable.
- TomTom traffic is optional. To enable it, add `TOMTOM_TRAFFIC_API_KEY` to `.env`. The key stays on the local server and is not embedded in browser code. Current vehicle speed and road class are only traffic-exposure proxies, not pedestrian noise measurements.
- Each route displays its grade, confidence, and which sources contributed. The grade is a comparative estimate, not a decibel reading or safety guarantee. Google may return no alternate route within the chosen time budget.

Google's walking directions are beta and may miss sidewalks or pedestrian paths. OpenStreetMap data is used under the [ODbL](https://www.openstreetmap.org/copyright); retain required attribution when distributing the app.
