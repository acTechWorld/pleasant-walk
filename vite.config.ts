import { defineConfig, loadEnv, type Connect } from "vite";
import vue from "@vitejs/plugin-vue";

function routeDataProxy(server: Connect.Server, tomtomKey: string) {
  server.use(async (request, response, next) => {
    const pathname = request.url?.split("?")[0];
    if (!pathname?.startsWith("/api/route-data/")) {
      next();
      return;
    }

    try {
      if (pathname === "/api/route-data/osm" && request.method === "POST") {
        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(Buffer.from(chunk));
        const body = Buffer.concat(chunks).toString("utf8");
        let upstreamResponse: Response | undefined;
        for (const endpoint of [
          "https://overpass-api.de/api/interpreter",
          "https://overpass.osm.ch/api/interpreter",
        ]) {
          try {
            const candidate = await fetch(endpoint, {
              method: "POST",
              headers: {
                "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8",
                "User-Agent": "Wanderlane/0.1 (walking route scoring prototype)",
              },
              body,
              signal: AbortSignal.timeout(10_000),
            });
            if (candidate.ok && candidate.headers.get("content-type")?.includes("json")) {
              upstreamResponse = candidate;
              break;
            }
          } catch {
            // Try the next Overpass mirror.
          }
        }
        if (!upstreamResponse) {
          response.writeHead(503, { "Content-Type": "application/json" });
          response.end(JSON.stringify({ error: "OpenStreetMap route data is temporarily unavailable." }));
          return;
        }
        response.writeHead(200, {
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": "no-store",
        });
        response.end(await upstreamResponse.text());
        return;
      }

      if (pathname === "/api/route-data/noise" && request.method === "GET") {
        const query = request.url?.split("?")[1] ?? "";
        const upstream = await fetch(
          `https://noise.discomap.eea.europa.eu/arcgis/rest/services/Noise/Noise_Dyna_LAEA/MapServer/identify?${query}`,
          { signal: AbortSignal.timeout(10_000) },
        );
        if (!upstream.ok) {
          response.writeHead(upstream.status, { "Content-Type": "application/json" });
          response.end(JSON.stringify({ error: "Regional noise map unavailable." }));
          return;
        }
        response.writeHead(200, {
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": "no-store",
        });
        response.end(await upstream.text());
        return;
      }

      if (pathname === "/api/route-data/traffic" && request.method === "POST") {
        if (!tomtomKey) {
          response.writeHead(503, { "Content-Type": "application/json" });
          response.end(JSON.stringify({ error: "TomTom traffic key is not configured." }));
          return;
        }
        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(Buffer.from(chunk));
        const point = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
          lat?: number;
          lng?: number;
        };
        if (!Number.isFinite(point.lat) || !Number.isFinite(point.lng)) {
          response.writeHead(400).end("Invalid route sample.");
          return;
        }
        const params = new URLSearchParams({
          key: tomtomKey,
          point: `${point.lat},${point.lng}`,
          unit: "kmph",
        });
        const upstream = await fetch(
          `https://api.tomtom.com/traffic/services/4/flowSegmentData/absolute/10/json?${params}`,
          { signal: AbortSignal.timeout(8_000) },
        );
        response.writeHead(upstream.status, {
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": "no-store",
        });
        response.end(await upstream.text());
        return;
      }

      response.writeHead(405, { Allow: "GET, POST" }).end();
    } catch {
      response.writeHead(502, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ error: "Route data source request failed." }));
    }
  });
}

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, ".", "");
  const proxyPlugin = {
    name: "route-data-proxy",
    configureServer(server: { middlewares: Connect.Server }) {
      routeDataProxy(server.middlewares, env.TOMTOM_TRAFFIC_API_KEY ?? "");
    },
    configurePreviewServer(server: { middlewares: Connect.Server }) {
      routeDataProxy(server.middlewares, env.TOMTOM_TRAFFIC_API_KEY ?? "");
    },
  };

  return {
    base: "./",
    plugins: [vue(), proxyPlugin],
    define: {
      __TOMTOM_TRAFFIC_ENABLED__: JSON.stringify(Boolean(env.TOMTOM_TRAFFIC_API_KEY)),
    },
    server: {
      allowedHosts: ["mac-mini-de-antoine.tail6086c9.ts.net"],
    },
  };
});
