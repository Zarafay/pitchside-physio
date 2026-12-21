import { existsSync, readFileSync } from "node:fs";
import { parse } from "dotenv";

// Seed and integration tooling only. Never import this module in a client.
const path = ".env.demo.local";
const settings = existsSync(path) ? parse(readFileSync(path)) : {};

export function localDemoPassword(): string {
  const value = process.env.LOCAL_DEMO_PASSWORD || settings.LOCAL_DEMO_PASSWORD;
  if (!value || value.length < 16)
    throw new Error(
      "Set LOCAL_DEMO_PASSWORD (at least 16 characters) in .env.demo.local or the process environment before seeding or running integration tests.",
    );
  return value;
}

export const localDemoAdminEmail = (
  process.env.LOCAL_DEMO_ADMIN_EMAIL ||
  settings.LOCAL_DEMO_ADMIN_EMAIL ||
  "admin@example.test"
).trim().toLowerCase();
