import { afterAll, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { authAdmin, createAuthClient } from "../apps/api/src/auth.ts";
import { one, pool } from "../apps/api/src/db.ts";
import { deleteLocalCaptures } from "./helpers/local-captures.ts";

const tag = randomUUID(),
  email = `auth-gateway-${tag}@example.test`,
  next = `auth-gateway-next-${tag}@example.test`;
const password = "AuthGatewaySynthetic!2026";
const captures = new Set<string>();
let uid: string | undefined;
const client = createAuthClient();
async function capture(address: string, subject: string) {
  const deadline = Date.now() + 15000;
  do {
    const response = await fetch(
      "http://127.0.0.1:55424/api/v1/search?" +
        new URLSearchParams({ query: tag, limit: "100" }),
    );
    if (!response.ok) throw Error("Local capture search failed");
    const data = await response.json();
    for (const m of data.messages) {
      captures.add(m.ID);
      if (
        m.Subject === subject &&
        m.To.some((r: any) => r.Address === address)
      ) {
        const full = await fetch(
          "http://127.0.0.1:55424/api/v1/message/" + m.ID,
        ).then((r) => r.json());
        return full;
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  } while (Date.now() < deadline);
  throw Error("Expected Auth email was not captured locally");
}
function code(m: any, attribute: string) {
  const value = m.HTML.match(
    new RegExp(attribute + "[^>]*>\\s*(\\d{6})\\s*<"),
  )?.[1];
  if (!value) throw Error("Expected OTP missing from captured email");
  return value as string;
}
async function accepted(action: string, count: number) {
  const deadline = Date.now() + 5000;
  do {
    const row = await one(
      pool,
      `select count(*)::int n from private.auth_email_jobs j join private.auth_email_deliveries d on d.job_id=j.id
      where j.user_id=$1 and j.action=$2 and d.status='accepted' and d.ciphertext is null`,
      [uid, action],
    );
    if (row!.n === count) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  } while (Date.now() < deadline);
  throw Error("Expected accepted Auth queue receipt missing");
}
afterAll(async () => {
  if (uid) {
    await pool.query("delete from private.auth_email_jobs where user_id=$1", [
      uid,
    ]);
    const result = await authAdmin.auth.admin.deleteUser(uid);
    expect(result.error).toBeNull();
  }
  const all = await fetch(
    "http://127.0.0.1:55424/api/v1/search?" +
      new URLSearchParams({ query: tag, limit: "100" }),
  ).then((r) => r.json());
  for (const m of all.messages) captures.add(m.ID);
  await deleteLocalCaptures(captures);
  await pool.end();
});

it("delivers real Supabase signup through the encrypted hook and restricted background worker", async () => {
  const result = await client.auth.signUp({ email, password });
  expect(result.error).toBeNull();
  uid = result.data.user!.id;
  expect(result.data.session).toBeNull();
  const mail = await capture(email, "Verify your Pitchside Physio email");
  const verified = await client.auth.verifyOtp({
    email,
    token: code(mail, "data-verification-code"),
    type: "signup",
  });
  expect(verified.error).toBeNull();
  expect(verified.data.session).not.toBeNull();
  await accepted("signup", 1);
  expect(
    (await one(
      pool,
      "select count(*)::int n from private.outbox where resource_id=$1",
      [uid],
    ))!.n,
  ).toBe(0);
}, 20000);

it("delivers recovery with a valid web link and single-use mobile code", async () => {
  expect(uid).toBeTruthy();
  expect(
    (
      await client.auth.resetPasswordForEmail(email, {
        redirectTo: "http://localhost:3008/reset-password",
      })
    ).error,
  ).toBeNull();
  const mail = await capture(email, "Reset your Pitchside Physio password");
  const link = mail.HTML.match(
    /href="([^"]*\/auth\/v1\/verify[^"]*)"/,
  )?.[1]?.replaceAll("&amp;", "&");
  const target = new URL(link);
  expect(target.origin).toBe("http://127.0.0.1:55421");
  expect(target.searchParams.get("redirect_to")).toBe(
    "http://localhost:3008/reset-password",
  );
  const proof = code(mail, "data-recovery-code");
  const recovered = await client.auth.verifyOtp({
    email,
    token: proof,
    type: "recovery",
  });
  expect(recovered.error).toBeNull();
  expect(recovered.data.session).not.toBeNull();
  expect(
    (
      await createAuthClient().auth.verifyOtp({
        email,
        token: proof,
        type: "recovery",
      })
    ).error,
  ).not.toBeNull();
  await accepted("recovery", 1);
}, 20000);

it("delivers and verifies both real secure email-change codes", async () => {
  expect(uid).toBeTruthy();
  expect((await client.auth.updateUser({ email: next })).error).toBeNull();
  const old = await capture(
    email,
    "Confirm your Pitchside Physio email change",
  );
  const fresh = await capture(
    next,
    "Confirm your Pitchside Physio email change",
  );
  expect(
    (
      await client.auth.verifyOtp({
        email,
        token: code(old, "data-email-change-code"),
        type: "email_change",
      })
    ).error,
  ).toBeNull();
  expect(
    (await one(pool, "select email from auth.users where id=$1", [uid]))!.email,
  ).toBe(email);
  expect(
    (
      await client.auth.verifyOtp({
        email: next,
        token: code(fresh, "data-email-change-code"),
        type: "email_change",
      })
    ).error,
  ).toBeNull();
  expect(
    (await one(pool, "select email from auth.users where id=$1", [uid]))!.email,
  ).toBe(next);
  await accepted("email_change", 2);
}, 20000);
