<script setup lang="ts">
import { computed, onMounted, ref, watch } from "vue";
import { importLibrary, setOptions } from "@googlemaps/js-api-loader";

type RouteChoice = {
  id: "fastest" | "quieter";
  title: string;
  subtitle: string;
  duration: string;
  distance: string;
  extraMinutes: number;
  routeIndex: number;
  available: boolean;
  score: number | null;
  grade: string;
  confidence: "Low" | "Medium" | "High";
  sources: string;
};

type RoutePoint = { lat: number; lng: number };
type Signal = { score: number; coverage: number; reliability: number };
type RouteEvaluation = {
  osm: Signal | null;
  noise: Signal | null;
  traffic: Signal | null;
  score: number | null;
  confidence: "Low" | "Medium" | "High";
  sources: string;
};

const origin = ref("Louvre Museum, Paris");
const destination = ref("Place des Vosges, Paris");
const detour = ref(10);
const mapElement = ref<HTMLDivElement | null>(null);
const mapStatus = ref<"loading" | "ready" | "missing-key" | "error">("loading");
const routeStatus = ref<"idle" | "loading" | "scoring" | "ready" | "error">("idle");
const routeChoices = ref<RouteChoice[]>([]);
const selectedRoute = ref<RouteChoice["id"]>("fastest");
const routeError = ref("");
let directionsService: google.maps.DirectionsService | undefined;
let directionsRenderer: google.maps.DirectionsRenderer | undefined;
let directionsResult: google.maps.DirectionsResult | undefined;
let routeEvaluations: RouteEvaluation[] = [];

const scoreWeights = { noise: 0.5, osm: 0.35, traffic: 0.15 };

const mapMessage = computed(() => {
  if (mapStatus.value === "missing-key") return "Add a Google Maps key to bring this map to life.";
  if (mapStatus.value === "error") return "The map couldn’t load. Check your API key and enabled APIs.";
  if (mapStatus.value === "loading") return "Loading your map…";
  return "";
});

function routeDurationSeconds(route: google.maps.DirectionsRoute) {
  return route.legs.reduce((total, leg) => total + (leg.duration?.value ?? 0), 0);
}

function formatDuration(seconds: number) {
  const minutes = Math.max(1, Math.round(seconds / 60));
  const hours = Math.floor(minutes / 60);
  const remainingMinutes = minutes % 60;
  if (hours === 0) return `${minutes} min`;
  return remainingMinutes ? `${hours} hr ${remainingMinutes} min` : `${hours} hr`;
}

function routeDistance(route: google.maps.DirectionsRoute) {
  return route.legs.map((leg) => leg.distance?.text).filter(Boolean).join(" + ") || "Distance unavailable";
}

function routeSamples(route: google.maps.DirectionsRoute, maxSamples = 10): RoutePoint[] {
  const path = route.overview_path ?? [];
  if (path.length < 2) return path.map((point) => ({ lat: point.lat(), lng: point.lng() }));
  const samples: RoutePoint[] = [];
  let lastSample = { lat: path[0].lat(), lng: path[0].lng() };
  let distanceSinceSample = 0;
  const spacingMeters = Math.max(120, routeDistanceMeters(route) / maxSamples);

  for (let index = 1; index < path.length; index += 1) {
    const point = { lat: path[index].lat(), lng: path[index].lng() };
    distanceSinceSample += haversineMeters(lastSample, point);
    if (distanceSinceSample >= spacingMeters) {
      samples.push(point);
      lastSample = point;
      distanceSinceSample = 0;
    }
  }
  const end = path[path.length - 1];
  samples.push({ lat: end.lat(), lng: end.lng() });
  return samples.slice(0, maxSamples);
}

function routeDistanceMeters(route: google.maps.DirectionsRoute) {
  return route.legs.reduce((sum, leg) => sum + (leg.distance?.value ?? 0), 0);
}

function haversineMeters(a: RoutePoint, b: RoutePoint) {
  const radians = Math.PI / 180;
  const latDelta = (b.lat - a.lat) * radians;
  const lngDelta = (b.lng - a.lng) * radians;
  const value =
    Math.sin(latDelta / 2) ** 2 +
    Math.cos(a.lat * radians) * Math.cos(b.lat * radians) * Math.sin(lngDelta / 2) ** 2;
  return 6_371_000 * 2 * Math.atan2(Math.sqrt(value), Math.sqrt(1 - value));
}

function osmExposure(highway: string, tags: Record<string, string>) {
  const classes: Record<string, number> = {
    motorway: 100, motorway_link: 95, trunk: 90, trunk_link: 88,
    primary: 82, primary_link: 78, secondary: 68, secondary_link: 64,
    tertiary: 52, tertiary_link: 48, unclassified: 40, residential: 29,
    service: 34, living_street: 12, pedestrian: 8, footway: 6, path: 10,
    cycleway: 12, track: 15, steps: 8,
  };
  let exposure = classes[highway] ?? 50;
  const speed = Number.parseInt(tags.maxspeed ?? "", 10);
  const lanes = Number.parseInt(tags.lanes ?? "", 10);
  if (Number.isFinite(speed) && speed >= 50) exposure += Math.min(12, (speed - 40) * 0.3);
  if (Number.isFinite(lanes) && lanes >= 3) exposure += Math.min(12, (lanes - 2) * 4);
  return Math.min(100, exposure);
}

type OsmWay = { tags?: Record<string, string>; geometry?: Array<{ lat: number; lon: number }> };

function pointToSegmentMeters(point: RoutePoint, start: RoutePoint, end: RoutePoint) {
  const metersPerDegree = 111_320;
  const cosine = Math.cos((point.lat * Math.PI) / 180);
  const x = (longitude: number) => (longitude - point.lng) * metersPerDegree * cosine;
  const y = (latitude: number) => (latitude - point.lat) * metersPerDegree;
  const ax = x(start.lng), ay = y(start.lat);
  const bx = x(end.lng), by = y(end.lat);
  const dx = bx - ax, dy = by - ay;
  const denominator = dx * dx + dy * dy;
  const t = denominator ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / denominator)) : 0;
  return Math.hypot(ax + t * dx, ay + t * dy);
}

async function fetchOsmWays(routes: google.maps.DirectionsRoute[]) {
  const samplePoints = routes.flatMap((route) => routeSamples(route));
  if (!samplePoints.length) return [];
  const uniquePoints = [...new Map(
    samplePoints.map((point) => [`${point.lat.toFixed(4)},${point.lng.toFixed(4)}`, point]),
  ).values()];
  const clauses = uniquePoints
    .map((point) => `way(around:55,${point.lat},${point.lng})["highway"];`)
    .join("\n");
  const query = `[out:json][timeout:10];(${clauses});out tags geom;`;
  const response = await fetch("api/route-data/osm", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8" },
    body: `data=${encodeURIComponent(query)}`,
    signal: AbortSignal.timeout(25_000),
  });
  if (!response.ok) throw new Error(`OpenStreetMap lookup failed (${response.status})`);
  const data = (await response.json()) as { elements?: OsmWay[] };
  return data.elements ?? [];
}

function scoreOsm(route: google.maps.DirectionsRoute, ways: OsmWay[]): Signal | null {
  const samples = routeSamples(route);
  if (!samples.length || !ways.length) return null;
  const matchedExposures: number[] = [];
  for (const point of samples) {
    let closestDistance = 56;
    let closestExposure: number | undefined;
    for (const way of ways) {
      const highway = way.tags?.highway;
      const geometry = way.geometry;
      if (!highway || !geometry || geometry.length < 2) continue;
      for (let index = 1; index < geometry.length; index += 1) {
        const distance = pointToSegmentMeters(
          point,
          { lat: geometry[index - 1].lat, lng: geometry[index - 1].lon },
          { lat: geometry[index].lat, lng: geometry[index].lon },
        );
        if (distance < closestDistance) {
          closestDistance = distance;
          closestExposure = osmExposure(highway, way.tags ?? {});
        }
      }
    }
    if (closestExposure !== undefined) matchedExposures.push(closestExposure);
  }
  if (!matchedExposures.length) return null;
  return {
    score: 100 - matchedExposures.reduce((sum, exposure) => sum + exposure, 0) / matchedExposures.length,
    coverage: matchedExposures.length / samples.length,
    reliability: 0.62,
  };
}

async function fetchNoiseSample(point: RoutePoint) {
  const parameters = new URLSearchParams({
    geometry: JSON.stringify({ x: point.lng, y: point.lat, spatialReference: { wkid: 4326 } }),
    geometryType: "esriGeometryPoint",
    sr: "4326",
    tolerance: "5",
    mapExtent: `${point.lng - 0.015},${point.lat - 0.015},${point.lng + 0.015},${point.lat + 0.015}`,
    imageDisplay: "512,512,96",
    returnGeometry: "false",
    layers: "all",
    f: "json",
  });
  const response = await fetch(`api/route-data/noise?${parameters}`, { signal: AbortSignal.timeout(12_000) });
  if (!response.ok) return null;
  const data = (await response.json()) as { results?: Array<{ attributes?: Record<string, unknown> }> };
  const values = (data.results ?? []).flatMap((result) =>
    Object.entries(result.attributes ?? [])
      .filter(([name]) => /lden|noise.?level|decibel|dba/i.test(name))
      .map(([, value]) => Number(value))
      .filter((value) => Number.isFinite(value) && value >= 30 && value <= 100),
  );
  if (!values.length) return null;
  const decibels = values.reduce((sum, value) => sum + value, 0) / values.length;
  return Math.max(0, Math.min(100, ((75 - decibels) / 35) * 100));
}

async function scoreNoise(route: google.maps.DirectionsRoute): Promise<Signal | null> {
  const samples = routeSamples(route, 3);
  if (!samples.length) return null;
  const values = await Promise.all(samples.map((point) => fetchNoiseSample(point).catch(() => null)));
  const covered = values.filter((value): value is number => value !== null);
  if (!covered.length) return null;
  return {
    score: covered.reduce((sum, value) => sum + value, 0) / covered.length,
    coverage: covered.length / samples.length,
    reliability: 0.9,
  };
}

const trafficConfigured = __TOMTOM_TRAFFIC_ENABLED__;

async function fetchTrafficSample(point: RoutePoint) {
  if (!trafficConfigured) return null;
  const response = await fetch("api/route-data/traffic", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(point),
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) return null;
  const data = (await response.json()) as {
    flowSegmentData?: { frc?: string; currentSpeed?: number; confidence?: number };
  };
  const segment = data.flowSegmentData;
  if (!segment) return null;
  const frcExposure: Record<string, number> = {
    FRC0: 100, FRC1: 90, FRC2: 80, FRC3: 65, FRC4: 50, FRC5: 35, FRC6: 25,
  };
  const speedExposure = Math.min(100, ((segment.currentSpeed ?? 0) / 80) * 100);
  const exposure = 0.7 * (frcExposure[segment.frc ?? ""] ?? 50) + 0.3 * speedExposure;
  return { score: 100 - exposure, confidence: segment.confidence ?? 0.5 };
}

async function scoreTraffic(route: google.maps.DirectionsRoute): Promise<Signal | null> {
  if (!trafficConfigured) return null;
  const samples = routeSamples(route, 3);
  const responses = await Promise.all(samples.map((point) => fetchTrafficSample(point).catch(() => null)));
  const covered = responses.filter(
    (value): value is { score: number; confidence: number } => value !== null,
  );
  if (!covered.length) return null;
  return {
    score: covered.reduce((sum, value) => sum + value.score, 0) / covered.length,
    coverage: covered.length / samples.length,
    reliability: covered.reduce((sum, value) => sum + value.confidence, 0) / covered.length * 0.65,
  };
}

function gradeFor(score: number | null) {
  if (score === null) return "—";
  if (score >= 85) return "A";
  if (score >= 70) return "B";
  if (score >= 55) return "C";
  if (score >= 40) return "D";
  return "E";
}

function confidenceFor(value: number): RouteEvaluation["confidence"] {
  if (value >= 0.68) return "High";
  if (value >= 0.42) return "Medium";
  return "Low";
}

function combineSignals(signals: Omit<RouteEvaluation, "score" | "confidence" | "sources">): RouteEvaluation {
  const available = (Object.keys(scoreWeights) as Array<keyof typeof scoreWeights>)
    .flatMap((key) => signals[key] ? [{ key, signal: signals[key]! }] : []);
  const weightedCoverage = available.reduce(
    (sum, { key, signal }) => sum + scoreWeights[key] * signal.coverage,
    0,
  );
  const score = weightedCoverage
    ? available.reduce(
        (sum, { key, signal }) => sum + scoreWeights[key] * signal.coverage * signal.score,
        0,
      ) / weightedCoverage
    : null;
  const confidenceValue = available.reduce(
    (sum, { key, signal }) => sum + scoreWeights[key] * signal.coverage * signal.reliability,
    0,
  );
  const sources = [
    signals.noise ? `Noise map ${Math.round(signals.noise.coverage * 100)}%` : "Noise map unavailable",
    signals.osm ? `OpenStreetMap ${Math.round(signals.osm.coverage * 100)}%` : "OpenStreetMap unavailable",
    signals.traffic ? `Live traffic ${Math.round(signals.traffic.coverage * 100)}%` : trafficConfigured ? "Live traffic unavailable" : "TomTom key not set",
  ].join(" · ");
  return {
    ...signals,
    score: score === null ? null : Math.round(score),
    confidence: confidenceFor(confidenceValue),
    sources,
  };
}

async function evaluateRoutes(result: google.maps.DirectionsResult) {
  const routes = result.routes;
  let ways: OsmWay[] = [];
  try {
    ways = await fetchOsmWays(routes);
  } catch (error) {
    console.warn("OpenStreetMap route scoring unavailable", error);
  }
  return Promise.all(routes.map(async (route) => {
    const [noise, traffic] = await Promise.all([
      scoreNoise(route).catch(() => null),
      scoreTraffic(route).catch(() => null),
    ]);
    const evaluation = combineSignals({ osm: scoreOsm(route, ways), noise, traffic });
    if (evaluation.score !== null) return evaluation;

    // Keep a clearly disclosed low-confidence fallback so alternatives can
    // still be compared when public datasets are unreachable.
    const steps = route.legs.flatMap((leg) => leg.steps);
    const majorRoadPattern =
      /\b(?:boulevard|avenue|quai|highway|motorway|autoroute|expressway|trunk|main road|route nationale|nationale)\b/i;
    const distance = steps.reduce((sum, step) => sum + (step.distance?.value ?? 0), 0);
    const majorDistance = steps.reduce(
      (sum, step) => sum + (majorRoadPattern.test(step.instructions ?? "") ? step.distance?.value ?? 0 : 0),
      0,
    );
    return {
      ...evaluation,
      score: Math.round(Math.max(35, 70 - (distance ? (majorDistance / distance) * 30 : 10))),
      confidence: "Low" as const,
      sources: "Google step-name proxy only · external sources unavailable",
    };
  }));
}

function buildRouteChoices(result: google.maps.DirectionsResult) {
  const fastest = result.routes[0];
  if (!fastest) {
    routeChoices.value = [];
    routeStatus.value = "error";
    routeError.value = "No walking route was found for those locations.";
    return;
  }

  const fastestSeconds = routeDurationSeconds(fastest);
  const noSignals = combineSignals({ osm: null, noise: null, traffic: null });
  const fastestEvaluation = routeEvaluations[0] ?? noSignals;
  const fastestChoice: RouteChoice = {
    id: "fastest",
    title: "Fastest",
    subtitle: "Google Maps’ default walking route",
    duration: formatDuration(fastestSeconds),
    distance: routeDistance(fastest),
    extraMinutes: 0,
    routeIndex: 0,
    available: true,
    ...fastestEvaluation,
    grade: gradeFor(fastestEvaluation.score),
  };

  const alternativesWithinLimit = result.routes
    .map((route, routeIndex) => ({
      route,
      routeIndex,
      durationSeconds: routeDurationSeconds(route),
    }))
    .filter(({ routeIndex, durationSeconds }) =>
      routeIndex > 0 && durationSeconds <= fastestSeconds + Number(detour.value) * 60,
    );
  const quietestAlternative = [...alternativesWithinLimit].sort((a, b) => {
    const scoreA = routeEvaluations[a.routeIndex]?.score;
    const scoreB = routeEvaluations[b.routeIndex]?.score;
    if (scoreA !== null && scoreA !== undefined && scoreB !== null && scoreB !== undefined && scoreA !== scoreB) {
      return scoreB - scoreA;
    }
    if (scoreA !== null && scoreA !== undefined && (scoreB === null || scoreB === undefined)) return -1;
    if (scoreB !== null && scoreB !== undefined && (scoreA === null || scoreA === undefined)) return 1;
    return a.durationSeconds - b.durationSeconds;
  })[0];

  const quietEvaluation = quietestAlternative
    ? routeEvaluations[quietestAlternative.routeIndex] ?? noSignals
    : noSignals;
  const quietChoice: RouteChoice = quietestAlternative
    ? {
        id: "quieter",
        title: "Quieter streets",
        subtitle: "Highest-scoring alternative within your time limit",
        duration: formatDuration(quietestAlternative.durationSeconds),
        distance: routeDistance(quietestAlternative.route),
        extraMinutes: Math.max(
          0,
          Math.round((quietestAlternative.durationSeconds - fastestSeconds) / 60),
        ),
        routeIndex: quietestAlternative.routeIndex,
        available: true,
        ...quietEvaluation,
        grade: gradeFor(quietEvaluation.score),
      }
    : {
        id: "quieter",
        title: "Quieter streets",
        subtitle: "No distinct alternative found — using the fastest route",
        duration: fastestChoice.duration,
        distance: fastestChoice.distance,
        extraMinutes: 0,
        routeIndex: 0,
        available: true,
        score: fastestChoice.score,
        grade: fastestChoice.grade,
        confidence: fastestChoice.confidence,
        sources: fastestChoice.sources,
      };

  routeChoices.value = [fastestChoice, quietChoice];
  directionsRenderer?.setRouteIndex(selectedRoute.value === "quieter" ? quietChoice.routeIndex : 0);
  routeStatus.value = "ready";
  routeError.value = "";
}

function selectRoute(choice: RouteChoice) {
  if (!choice.available || !directionsRenderer) return;
  selectedRoute.value = choice.id;
  directionsRenderer.setRouteIndex(choice.routeIndex);
}

async function loadMap() {
  const key = import.meta.env.VITE_GOOGLE_MAPS_API_KEY;
  if (!key) {
    mapStatus.value = "missing-key";
    return;
  }

  try {
    setOptions({ key, v: "weekly" });
    const [{ Map }, { DirectionsService, DirectionsRenderer }] = await Promise.all([
      importLibrary("maps") as Promise<google.maps.MapsLibrary>,
      importLibrary("routes") as Promise<google.maps.RoutesLibrary>,
    ]);

    if (!mapElement.value) return;
    const map = new Map(mapElement.value, {
      center: { lat: 48.859, lng: 2.356 },
      zoom: 14,
      mapTypeControl: false,
      streetViewControl: false,
      fullscreenControl: false,
      clickableIcons: false,
      gestureHandling: "greedy",
      mapId: "WANDERLANE_MAP",
    });
    directionsService = new DirectionsService();
    directionsRenderer = new DirectionsRenderer({
      map,
      suppressMarkers: false,
      preserveViewport: false,
      polylineOptions: {
        strokeColor: "#377a60",
        strokeOpacity: 0.9,
        strokeWeight: 6,
      },
    });
    mapStatus.value = "ready";
    await findRoute();
  } catch (error) {
    console.error("Google Maps failed to load", error);
    mapStatus.value = "error";
  }
}

async function findRoute() {
  if (!directionsService || !directionsRenderer) return;
  routeStatus.value = "loading";
  routeError.value = "";
  routeChoices.value = [];
  routeEvaluations = [];
  try {
    const result = await directionsService.route({
      origin: origin.value,
      destination: destination.value,
      travelMode: google.maps.TravelMode.WALKING,
      provideRouteAlternatives: true,
    });
    directionsResult = result;
    directionsRenderer.setDirections(result);
    selectedRoute.value = "fastest";
    routeStatus.value = "scoring";
    routeEvaluations = await evaluateRoutes(result);
    buildRouteChoices(result);
  } catch (error) {
    console.error("Could not calculate walking route", error);
    routeStatus.value = "error";
    routeError.value = "We couldn’t find a walking route. Try a nearby address or place.";
  }
}

watch(detour, () => {
  if (directionsResult && routeEvaluations.length === directionsResult.routes.length) {
    buildRouteChoices(directionsResult);
  }
});

onMounted(loadMap);
</script>

<template>
  <main class="app-shell">
    <header class="topbar">
      <a class="brand" href="#" aria-label="Wanderlane home">
        <span class="brand-mark"><span></span><span></span><span></span></span>
        <span>wanderlane</span>
      </a>
      <div class="topbar-note"><span class="sun-icon">✳</span> The scenic route is the point.</div>
      <button class="profile-button" aria-label="Your profile">A</button>
    </header>

    <section class="workspace">
      <aside class="planner">
        <div class="eyebrow"><span class="eyebrow-dot"></span> WALK YOUR OWN WAY</div>
        <h1>Take the<br /><em>better way.</em></h1>
        <p class="intro">Good walks aren’t always the quickest. Find a route with a little more soul.</p>

        <form class="route-form" @submit.prevent="findRoute">
          <label class="location-row">
            <span class="location-icon start-dot"></span>
            <span class="location-field">
              <span class="field-label">STARTING FROM</span>
              <input v-model="origin" aria-label="Starting location" placeholder="Enter a starting place" />
            </span>
            <span class="field-action">↕</span>
          </label>
          <div class="route-connector"></div>
          <label class="location-row destination-row">
            <span class="location-icon end-pin">⌖</span>
            <span class="location-field">
              <span class="field-label">HEADED TO</span>
              <input v-model="destination" aria-label="Destination" placeholder="Where do you want to go?" />
            </span>
          </label>
          <button class="find-button" type="submit" :disabled="routeStatus === 'loading' || routeStatus === 'scoring'">
            <span>
              {{ routeStatus === "loading" ? "Finding routes…" : routeStatus === "scoring" ? "Scoring route data…" : "Find my better route" }}
            </span>
            <span class="button-arrow">↗</span>
          </button>
        </form>

        <section class="preferences">
          <div class="section-heading">
            <span>CHOOSE YOUR ROUTE</span>
            <span class="sparkle">✳</span>
          </div>
          <div v-if="routeChoices.length" class="route-options" role="group" aria-label="Walking route options">
            <button
              v-for="choice in routeChoices"
              :key="choice.id"
              class="route-option"
              :class="{
                active: selectedRoute === choice.id,
                unavailable: !choice.available,
              }"
              type="button"
              :disabled="!choice.available"
              @click="selectRoute(choice)"
            >
              <span class="option-radio"><span></span></span>
              <span class="option-copy">
                <strong>{{ choice.title }}</strong>
                <small>{{ choice.subtitle }}</small>
                <small v-if="choice.available">{{ choice.distance }} · {{ choice.duration }}<template v-if="choice.extraMinutes"> · +{{ choice.extraMinutes }} min</template></small>
                <small v-else>{{ choice.distance }}</small>
                <small v-if="choice.available">
                  Grade {{ choice.grade }} · {{ choice.score === null ? "No data score" : `${choice.score}/100` }} · {{ choice.confidence }} confidence
                </small>
                <small v-if="choice.available">{{ choice.sources }}</small>
              </span>
              <span v-if="choice.available" class="grade-badge" :class="`grade-${choice.grade.toLowerCase()}`">
                {{ choice.grade }}
              </span>
              <span v-else class="option-arrow" aria-hidden="true">〰</span>
            </button>
          </div>
          <p v-else class="options-empty">
            {{ routeStatus === "loading" ? "Finding walking routes…" : routeStatus === "scoring" ? "Checking map, noise, and traffic data…" : "Enter two places to compare route options." }}
          </p>
          <p class="quietness-note">
            Grade combines noise maps (50%), OpenStreetMap roads (35%), and live traffic (15%). Missing sources are excluded, not treated as quiet. The grade is a relative estimate—not a measured sound level.
          </p>

          <div class="detour-heading">
            <span>MAX EXTRA TIME FOR QUIETER ROUTE</span>
            <strong>+{{ detour }} min</strong>
          </div>
          <input v-model="detour" class="range" type="range" min="0" max="30" step="5" aria-label="Maximum extra walking time" />
          <div class="range-labels"><span>Keep it close</span><span>Let’s wander</span></div>
        </section>

        <p v-if="routeError" class="route-error" role="alert">{{ routeError }}</p>

        <div class="side-footnote">
          <span class="footnote-icon">✳</span>
          <span><strong>More than a line on a map.</strong><br />A little fresh air, a little discovery.</span>
        </div>
      </aside>

      <section class="map-panel" aria-label="Walking route map">
        <div ref="mapElement" class="map-canvas"></div>
        <div v-if="mapMessage" class="map-message">
          <div class="map-message-icon">⌖</div>
          <strong>{{ mapMessage }}</strong>
          <span v-if="mapStatus === 'missing-key'">Copy <code>.env.example</code> to <code>.env</code> and add your key.</span>
          <span v-else-if="mapStatus === 'error'">See the setup notes in the README.</span>
        </div>
        <div class="map-top-card">
          <span class="map-card-icon">☼</span>
          <span><strong>Room for a little wonder</strong><small>Choose your pace. We’ll find the path.</small></span>
        </div>
        <div class="map-legend"><span class="legend-line"></span> SELECTED WALK <span class="legend-dot"></span> ROUTE CHOICE</div>
        <div class="map-attribution">
          Map data © Google · <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noreferrer">© OpenStreetMap contributors</a>
        </div>
      </section>
    </section>
    <footer class="mobile-footer"><span>WANDERLANE</span><span>FIND THE GOOD WAY</span></footer>
  </main>
</template>
