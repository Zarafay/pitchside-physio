import { it, expect } from "vitest";
import { createRequire } from "node:module";
import { resolve, relative, isAbsolute } from "node:path";

it("includes every installed shared contract in the real Expo watch graph", () => {
  // Unit tests can pass while Metro serves a cached version of an unregistered
  // source folder. Exercise the installed Expo configuration and dependency
  // resolution, not a hand-maintained imitation of its workspace list.
  const mobile = resolve("apps/mobile"),
    req = createRequire(resolve(mobile, "package.json"));
  const config = req("expo/metro-config").getDefaultConfig(mobile);
  for (const name of [
    "notification-route",
    "time",
    "policies",
    "support",
    "use-support-cases",
  ]) {
    const source = req.resolve(`@pitchside/contracts/${name}`);
    expect(
      [config.projectRoot, ...config.watchFolders].some((root: string) => {
        const path = relative(root, source);
        return !isAbsolute(path) && path !== ".." && !path.startsWith("../");
      }),
      `${name} must be watched by Metro`,
    ).toBe(true);
  }
});
