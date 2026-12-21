import { expect, it } from "vitest";
import { connection } from "../apps/mobile/src/connection.ts";
import {
  coverDestination,
  selectedCover,
  isInfoPage,
  infoTitles,
} from "../apps/mobile/src/discovery.ts";
import { isMobileDestination } from "../packages/contracts/src/navigation.ts";
import config from "../apps/mobile/eas.json" with { type: "json" };

it.each(["ios", "android"])(
  "uses the web API with separate %s sessions and device registration",
  (platform) => {
    const profile = config.build[platform === "ios" ? "iphone" : "android"];
    const hosted = connection(platform, false);
    expect(hosted.url).toBe("https://pitchside-physio.vercel.app/api");
    expect(hosted.socket).toBe(
      "wss://pitchside-physio.vercel.app/api/live/conversation",
    );
    expect(connection(platform, true, profile.env.EXPO_PUBLIC_API_URL)).toEqual(
      hosted,
    );
    const local = connection(platform, true);
    expect(local.hosted).toBe(false);
    expect(local.sessionKey).not.toBe(hosted.sessionKey);
    expect(local.deviceKey).not.toBe(hosted.deviceKey);
  },
);
it.each([
  "http://localhost:4100/api",
  "https://example.test/api",
  "https://pitchside-physio.vercel.app@invalid.example/api",
  "https://pitchside-physio.vercel.app/api?other",
])("does not send native release session data to %s", (u) => {
  expect(() => connection("ios", false, u)).toThrow();
});
it.each(["fixture", "seasonal", "yearly"] as const)(
  "preserves the %s cover flow through registration",
  (kind) => {
    const target = coverDestination(kind, true);
    const signup = coverDestination(kind, false);
    expect(
      new URL(signup, "https://pitchside.invalid").searchParams.get("next"),
    ).toBe(target);
    expect(isMobileDestination(target)).toBe(true);
    expect(isMobileDestination(signup)).toBe(true);
    expect(selectedCover(kind)).toBe(kind);
  },
);
it("allows exactly the public help pages and valid cover kinds", () => {
  for (const path of Object.keys(infoTitles)) {
    expect(isInfoPage(path)).toBe(true);
    expect(isMobileDestination(path)).toBe(true);
  }
  expect(isInfoPage("constructor")).toBe(false);
  expect(selectedCover(["fixture"])).toBeUndefined();
  expect(selectedCover("admin")).toBeUndefined();
});
