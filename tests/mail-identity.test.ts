import { afterEach, expect, it, vi } from "vitest";
import { mailAddress, mailSender } from "../apps/api/src/mail-identity.ts";

afterEach(() => vi.unstubAllEnvs());

it("keeps local capture synthetic and requires an explicit hosted sender", () => {
  vi.stubEnv("MAIL_FROM_ADDRESS", undefined);
  vi.stubEnv("APP_ENV", "local");
  expect(mailAddress()).toBe("support@example.test");
  vi.stubEnv("APP_ENV", "production");
  expect(() => mailAddress()).toThrow(/MAIL_FROM_ADDRESS/);
  vi.stubEnv("MAIL_FROM_ADDRESS", "contact@example.test");
  expect(mailSender()).toBe("Pitchside Physio <contact@example.test>");
});

it("rejects additional headers and HTML in the sender", () => {
  for (const invalid of ["a@example.test\r\nCc: b@example.test", "<a@example.test>"]) {
    vi.stubEnv("MAIL_FROM_ADDRESS", invalid);
    expect(() => mailAddress()).toThrow(/MAIL_FROM_ADDRESS/);
  }
});
