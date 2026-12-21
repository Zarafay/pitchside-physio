import type { NextConfig } from "next";
import { httpsOrigin } from "@pitchside/contracts/https-origin";

const external = process.env.API_ORIGIN;
const hosted = process.env.VERCEL === "1";
const api = external ? httpsOrigin(external, "API_ORIGIN") : "http://127.0.0.1:4100";
const config: NextConfig = {
  poweredByHeader: false,
  // The Vercel service router serves HTML at /_next/image. Use the public files directly.
  images: { unoptimized: hosted },
  // The API hosts the map document and accepts direct conversation upgrades.
  // Only the validated public origins belong in the client bundle.
  env: {
    NEXT_PUBLIC_PITCHSIDE_HOSTED: hosted ? "1" : "0",
    PITCHSIDE_MAP_ORIGIN: hosted ? "" : api,
    PITCHSIDE_CHAT_URL: hosted ? "" : api.replace(/^http/, "ws") + "/api/live/conversation",
  },
  async rewrites() {
    return hosted ? [] : [{ source: "/api/:path*", destination: api + "/api/:path*" }];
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
