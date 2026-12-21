import type { NextConfig } from "next";
import { httpsOrigin } from "@pitchside/contracts/https-origin";

const external = process.env.API_ORIGIN;
if (process.env.VERCEL === "1" && !external) {
  throw new Error("Set API_ORIGIN to the HTTPS API host before building on Vercel.");
}
const api = external ? httpsOrigin(external, "API_ORIGIN") : "http://127.0.0.1:4100";
const config: NextConfig = {
  poweredByHeader: false,
  // The API hosts the map document and accepts direct conversation upgrades.
  // Only the validated public origins belong in the client bundle.
  env: {
    PITCHSIDE_MAP_ORIGIN: api,
    PITCHSIDE_CHAT_URL: api.replace(/^http/, "ws") + "/api/live/conversation",
  },
  async rewrites() {
    return [{ source: "/api/:path*", destination: api + "/api/:path*" }];
  },
  async headers() {
    return [{
      source: "/:path*",
      headers: [
        { key: "X-Content-Type-Options", value: "nosniff" },
        { key: "Referrer-Policy", value: "same-origin" },
        { key: "X-Frame-Options", value: "DENY" },
      ],
    }];
  },
};
export default config;
