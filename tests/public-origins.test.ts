import { afterEach, expect, it, vi } from "vitest";
import { authRedirect, conversationOrigin, origins, resolveOrigins, webLink } from "../apps/api/src/origins.ts";
import { httpsOrigin } from "@pitchside/contracts/https-origin";

const site = "https://physio.example.test";
afterEach(() => vi.unstubAllEnvs());
function hosted() {
  vi.stubEnv("APP_ENV", "production");
  vi.stubEnv("WEB_ORIGIN", site + "/");
}
it("keeps development isolated and requires an explicit production origin", () => {
  vi.stubEnv("APP_ENV", "local");
  vi.stubEnv("WEB_ORIGIN", undefined);
  expect(webLink("/support")).toBe("http://localhost:3008/support");
  expect(origins().secure).toBe(false);
  expect(conversationOrigin(site)).toBeNull();
  expect(() => resolveOrigins("local", site)).toThrow();
  expect(() => resolveOrigins("production")).toThrow();
});
it.each(["http://api.example.test", "https://localhost", "https://127.0.0.1",
  "https://api.example.test/api", "https://u@api.example.test",
  "https://api.example.test?x", "https://api.example.test#x",
  "https://*.example.test", "https://[::1]", "https://api.example.test\\other",
])("rejects a noncanonical origin %s", (input) => {
  expect(() => httpsOrigin(input, "API_ORIGIN")).toThrow();
});
it("uses the website for mail, secure cookies and browser trust", () => {
  hosted();
  expect(origins().secure).toBe(true);
  expect(origins().browsers).toEqual([site]);
  expect(conversationOrigin(site)).toBe(site);
  expect(conversationOrigin("http://localhost:3008")).toBeNull();
  expect(conversationOrigin(undefined)).toBe("native");
  for (const path of ["/verify-email", "/reset-password", "/settings", "/support", "/messages?thread=example"])
    expect(webLink(path)).toBe(site + path);
  for (const bad of ["//outside.example.test", "/\\outside", "/\n", "relative"])
    expect(() => webLink(bad)).toThrow();
});
it("limits auth links to trusted browser and mobile destinations", () => {
  hosted();
  expect(authRedirect(site + "/reset-password")).toBe(site + "/reset-password");
  expect(authRedirect("pitchside://auth/callback")).toBe("pitchside://auth/callback");
  for (const bad of [site + ".untrusted.test", "https://u@physio.example.test",
    "http://localhost:3008/reset-password", "pitchside://auth:99/callback", "pitchside://auth/elsewhere"])
    expect(() => authRedirect(bad)).toThrow();
});
