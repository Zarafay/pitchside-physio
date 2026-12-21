import { afterEach, expect, it, vi } from "vitest";
import { totp, verifyFixtureTotp } from "./helpers/totp.ts";

// Published RFC 6238 test vector for the mocked provider.
const rfc6238Seed = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
const invalid = { code: "mfa_verification_failed" };
type MFA = Parameters<typeof verifyFixtureTotp>[0];
afterEach(() => vi.restoreAllMocks());

function provider() {
  return {
    challenge: vi
      .fn()
      .mockResolvedValue({ data: { id: "challenge" }, error: null }),
    verify: vi
      .fn()
      .mockResolvedValue({ data: { access_token: "synthetic" }, error: null }),
  };
}
it("generates the code after the challenge response, including a crossed boundary", async () => {
  let now = 59_999;
  vi.spyOn(Date, "now").mockImplementation(() => now);
  const mfa = provider();
  mfa.challenge.mockImplementation(async () => {
    now = 60_001;
    return { data: { id: "fresh" }, error: null };
  });
  await verifyFixtureTotp(mfa as unknown as MFA, "factor", rfc6238Seed);
  expect(mfa.verify).toHaveBeenCalledWith({
    factorId: "factor",
    challengeId: "fresh",
    code: totp(rfc6238Seed, 60_001),
  });
});
it("retries once with a new challenge when verification crosses the TOTP boundary", async () => {
  let now = 59_999;
  vi.spyOn(Date, "now").mockImplementation(() => now);
  const mfa = provider();
  mfa.verify.mockImplementationOnce(async () => {
    now = 60_001;
    return { data: null, error: invalid };
  });
  await expect(
    verifyFixtureTotp(mfa as unknown as MFA, "factor", rfc6238Seed),
  ).resolves.toEqual({ access_token: "synthetic" });
  expect(mfa.challenge).toHaveBeenCalledTimes(2);
  expect(mfa.verify.mock.calls.map(([input]) => input.code)).toEqual([
    totp(rfc6238Seed, 59_999),
    totp(rfc6238Seed, 60_001),
  ]);
});
it("does not retry a rejected code within the same window", async () => {
  vi.spyOn(Date, "now").mockReturnValue(60_001);
  const mfa = provider();
  mfa.verify.mockResolvedValue({ data: null, error: invalid });
  await expect(
    verifyFixtureTotp(mfa as unknown as MFA, "factor", rfc6238Seed),
  ).rejects.toBe(invalid);
  expect(mfa.challenge).toHaveBeenCalledTimes(1);
});
it("does not mask challenge failures or retry verification failures indefinitely", async () => {
  const mfa = provider();
  mfa.challenge.mockResolvedValueOnce({ data: null, error: invalid });
  await expect(
    verifyFixtureTotp(mfa as unknown as MFA, "factor", rfc6238Seed),
  ).rejects.toBe(invalid);
  expect(mfa.verify).not.toHaveBeenCalled();
  let now = 0;
  vi.spyOn(Date, "now").mockImplementation(() => now);
  mfa.verify.mockImplementation(async () => {
    now += 30_000;
    return { data: null, error: invalid };
  });
  await expect(
    verifyFixtureTotp(mfa as unknown as MFA, "factor", rfc6238Seed),
  ).rejects.toBe(invalid);
  expect(mfa.verify).toHaveBeenCalledTimes(2);
});
