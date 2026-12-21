import { deleteLocalCaptures } from "./helpers/local-captures.ts";
import { afterAll, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { authAdmin, createAuthClient } from "../apps/api/src/auth.ts";
import { pool, one } from "../apps/api/src/db.ts";
import { dispatchAuthEmail } from "../apps/api/src/auth-email.ts";
import type { EmailTransport } from "../apps/api/src/email-transport.ts";
const scope = "offline-auth-smtp-check",
  users: string[] = [],
  addresses: string[] = [];
async function fixture() {
  const email = `auth-smtp-${randomUUID()}@example.test`;
  addresses.push(email);
  await pool.query(
    "insert into private.smtp_auth_routes(recipient,provider_scope,actions,enabled) values($1,$2,array['signup','recovery','email_change'],true)",
    [email, scope],
  );
  const client = createAuthClient();
  const result = await client.auth.signUp({
    email,
    password: "SyntheticAuthSmtp!2026",
  });
  expect(result.error).toBeNull();
  const uid = result.data.user!.id;
  users.push(uid);
  const job = await one(
    pool,
    "select * from private.auth_email_jobs where user_id=$1 and action='signup'",
    [uid],
  );
  expect(job.provider).toBe("smtp");
  return { email, uid, client, job };
}
function sender() {
  const send = vi.fn(async () => ({ messageId: "offline-auth-accepted" }));
  return { kind: "smtp", scope, send } satisfies EmailTransport;
}
it("routes real Auth signup away from Mailpit and accepts it once", async () => {
  const f = await fixture(),
    transport = sender();
  expect(
    await dispatchAuthEmail(
      { kind: "mailpit", scope: "local-auth-v1", send: transport.send },
      f.job.id,
    ),
  ).toBe("idle");
  expect(await dispatchAuthEmail(transport, f.job.id)).toBe("processed");
  expect(await dispatchAuthEmail(transport, f.job.id)).toBe("idle");
  expect(transport.send).toHaveBeenCalledOnce();
  expect(transport.send).toHaveBeenCalledWith(
    expect.objectContaining({
      to: f.email,
      subject: "Verify your Pitchside Physio email",
    }),
    expect.objectContaining({ family: "auth" }),
  );
  const state = await one(
    pool,
    "select status,ciphertext from private.auth_email_deliveries where job_id=$1",
    [f.job.id],
  );
  expect(state.status).toBe("accepted");
  expect(state.ciphertext).toBeNull();
});
it("suppresses an opted-out Auth recipient before any irreversible send", async () => {
  const f = await fixture(),
    transport = sender();
  await pool.query(
    "update private.smtp_auth_routes set enabled=false where recipient=$1",
    [f.email],
  );
  expect(await dispatchAuthEmail(transport, f.job.id)).toBe("suppressed");
  expect(transport.send).not.toHaveBeenCalled();
  expect(
    (
      await one(
        pool,
        "select status from private.auth_email_deliveries where job_id=$1",
        [f.job.id],
      )
    ).status,
  ).toBe("suppressed");
});
it("uses SMTP for real recovery while preserving single-use Auth code semantics", async () => {
  const f = await fixture();
  expect(
    (await authAdmin.auth.admin.updateUserById(f.uid, { email_confirm: true }))
      .error,
  ).toBeNull();
  expect(
    (
      await f.client.auth.resetPasswordForEmail(f.email, {
        redirectTo: "http://localhost:3008/reset-password",
      })
    ).error,
  ).toBeNull();
  const job = await one(
    pool,
    "select * from private.auth_email_jobs where user_id=$1 and action='recovery'",
    [f.uid],
  );
  expect(job.provider).toBe("smtp");
  let proof = "";
  const transport: EmailTransport = {
    kind: "smtp",
    scope,
    send: async (mail) => {
      proof =
        String(mail.html).match(/data-recovery-code[^>]*>(\d{6})</)?.[1] ?? "";
      return { messageId: "offline-recovery-accepted" };
    },
  };
  expect(await dispatchAuthEmail(transport, job.id)).toBe("processed");
  expect(proof).toMatch(/^\d{6}$/);
  expect(
    (
      await f.client.auth.verifyOtp({
        email: f.email,
        token: proof,
        type: "recovery",
      })
    ).error,
  ).toBeNull();
  expect(
    (
      await createAuthClient().auth.verifyOtp({
        email: f.email,
        token: proof,
        type: "recovery",
      })
    ).error,
  ).not.toBeNull();
});
it("keeps a two-address email change local unless both destinations opt in", async () => {
  const f = await fixture();
  expect(
    (await authAdmin.auth.admin.updateUserById(f.uid, { email_confirm: true }))
      .error,
  ).toBeNull();
  expect(
    (
      await f.client.auth.signInWithPassword({
        email: f.email,
        password: "SyntheticAuthSmtp!2026",
      })
    ).error,
  ).toBeNull();
  expect(
    (
      await f.client.auth.updateUser({
        email: `new-${randomUUID()}@example.test`,
      })
    ).error,
  ).toBeNull();
  const j = await one(
    pool,
    "select provider from private.auth_email_jobs where user_id=$1 and action='email_change'",
    [f.uid],
  );
  expect(j.provider).toBe("mailpit");
});
afterAll(async () => {
  await pool.query(
    "delete from private.smtp_auth_routes where recipient=any($1::text[])",
    [addresses],
  );
  await pool.query(
    "delete from private.auth_email_jobs where user_id=any($1::uuid[])",
    [users],
  );
  for (const id of users)
    expect((await authAdmin.auth.admin.deleteUser(id)).error).toBeNull();
  const captures = new Set<string>();
  for (const address of addresses) {
    const response = await fetch(
      "http://127.0.0.1:55424/api/v1/search?" +
        new URLSearchParams({ query: address, limit: "100" }),
    );
    if (!response.ok) throw Error("Synthetic SMTP capture cleanup failed");
    for (const mail of (await response.json()).messages) captures.add(mail.ID);
  }
  await deleteLocalCaptures(captures);
  await pool.end();
});
