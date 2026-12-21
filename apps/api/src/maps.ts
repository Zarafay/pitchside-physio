import type { Express } from "express";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { origins } from "./origins.ts";
const require = createRequire(import.meta.url);
const leaflet = dirname(require.resolve("leaflet/package.json"));
const assets = new Map([
  ["picker", fileURLToPath(new URL("./maps/picker.html", import.meta.url))],
  ["picker.js", fileURLToPath(new URL("./maps/picker.js", import.meta.url))],
  ["picker.css", fileURLToPath(new URL("./maps/picker.css", import.meta.url))],
  ["leaflet.js", join(leaflet, "dist/leaflet.js")],
  ["leaflet.css", join(leaflet, "dist/leaflet.css")],
]);
// Public, fixed assets only. No account/session data enters the map document.
export function mapRoutes(app: Express) {
  app.get("/api/v1/maps/:asset", (req, res) => {
    const file = assets.get(req.params.asset);
    if (!file) return res.sendStatus(404);
    res.removeHeader("X-Frame-Options");
    res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
    res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
    res.setHeader(
      "Cache-Control",
      req.params.asset === "picker" ? "no-store" : "public, max-age=3600",
    );
    res.setHeader(
      "Content-Security-Policy",
      `default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src https://tile.openstreetmap.org data:; connect-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'self' ${origins().browsers.join(" ")}`,
    );
    if (req.params.asset === "picker") {
      let html = readFileSync(file, "utf8");
      // The document is fresh, while asset URLs are content-versioned. A cached
      // editor must never be reused for a newer read-only/detail map contract.
      for (const name of ["picker.js", "picker.css"]) {
        const version = createHash("sha256")
          .update(readFileSync(assets.get(name)!))
          .digest("hex")
          .slice(0, 16);
        html = html.replace(`"${name}"`, `"${name}?v=${version}"`);
      }
      return res.type("html").send(html);
    }
    res.sendFile(file);
  });
}
