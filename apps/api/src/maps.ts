import type { Express } from "express";
import { assets } from "./map-assets.generated.ts";
import { createHash } from "node:crypto";
import { origins } from "./origins.ts";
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
      let html = file;
      // The document is fresh, while asset URLs are content-versioned. A cached
      // editor must never be reused for a newer read-only/detail map contract.
      for (const name of ["picker.js", "picker.css"]) {
        const version = createHash("sha256")
          .update(assets.get(name)!)
          .digest("hex")
          .slice(0, 16);
        html = html.replace(`"${name}"`, `"${name}?v=${version}"`);
      }
      return res.type("html").send(html);
    }
    res.type(req.params.asset.endsWith(".css") ? "css" : "js").send(file);
  });
}
