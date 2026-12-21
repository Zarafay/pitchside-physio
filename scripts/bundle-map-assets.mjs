import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

// The Nest builder relocates modules and cannot infer dynamically resolved assets.
// Import the five public files as strings so no runtime filesystem is needed.
const require = createRequire(import.meta.url);
const api = fileURLToPath(new URL("../apps/api/src/", import.meta.url));
const leaflet = dirname(require.resolve("leaflet/package.json"));
const assets = {
  picker: join(api, "maps/picker.html"),
  "picker.js": join(api, "maps/picker.js"),
  "picker.css": join(api, "maps/picker.css"),
  "leaflet.js": join(leaflet, "dist/leaflet.js"),
  "leaflet.css": join(leaflet, "dist/leaflet.css"),
};
const entries = Object.entries(assets).map(([key, path]) => [key, readFileSync(path, "utf8")]);
writeFileSync(join(api, "map-assets.generated.ts"),
  "export const assets = new Map<string, string>(" + JSON.stringify(entries) + ");\n");
