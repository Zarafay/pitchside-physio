import { localDemoPassword } from "../../scripts/lib/local-demo.ts";
import { expect } from "vitest";
import { createAuthClient } from "../../apps/api/src/auth.ts";
import { pool, rows } from "../../apps/api/src/db.ts";
import { canReceive } from "../../apps/api/src/events.ts";
import { verifyFixtureTotp } from "./totp.ts";
import type { RefundFixture } from "./refund-fixture.ts";

// The requester is deliberately not the owner of the practitioner's transfer
// or bank payout. Notice access must come from the delegated department alone.
export async function enrollFinanceRequester(f: RefundFixture) {
  const client = createAuthClient();
  const login = await client.auth.signInWithPassword({
    email: f.people.requester.email,
    password: localDemoPassword(),
  });
  expect(login.error).toBeNull();
  const passwordToken = login.data.session!.access_token;
  const factor = await client.auth.mfa.enroll({
    factorType: "totp",
    friendlyName: "Delegated finance payout QA",
  });
  expect(factor.error).toBeNull();
  f.people.requester.token = (
    await verifyFixtureTotp(
      client.auth.mfa,
      factor.data!.id,
      factor.data!.totp.secret,
    )
  ).access_token;
  return passwordToken;
}

export async function setRequesterFinance(f: RefundFixture, enabled: boolean) {
  const url = `http://127.0.0.1:4100/api/v1/admin/staff/${f.people.requester.id}`;
  const headers = {
    authorization: `Bearer ${f.people.admin.token}`,
    "content-type": "application/json",
  };
  const current = await fetch(url, { headers });
  expect(current.status).toBe(200);
  const state = await current.json();
  const response = await fetch(url, {
    method: "POST",
    headers,
    body: JSON.stringify({
      expected_revision: state.revision,
      permissions: enabled ? ["finance"] : [],
      reason: enabled ? "role_change" : "access_removed",
    }),
  });
  expect(response.status, await response.text()).toBe(200);
}

export async function removeRequesterStaffFixture(
  f: RefundFixture,
  resources: string[],
) {
  const changes = await rows(
    pool,
    "delete from private.staff_access_changes where user_id=$1 returning id",
    [f.people.requester.id],
  );
  resources.push(...changes.map((x) => x.id));
  await pool.query("delete from private.staff_access where user_id=$1", [
    f.people.requester.id,
  ]);
}

export async function assertFinanceNoticeAccess(
  f: RefundFixture,
  eventId: string,
  delivery: any,
  allowed: boolean,
) {
  const headers = { authorization: `Bearer ${f.people.requester.token}` };
  const direct = await fetch(
    `${process.env.SUPABASE_URL}/rest/v1/notifications?event_id=eq.${eventId}&select=id`,
    {
      headers: { ...headers, apikey: process.env.SUPABASE_ANON_KEY! },
    },
  );
  expect(direct.status).toBe(200);
  expect(await direct.json()).toHaveLength(allowed ? 1 : 0);
  const api = await fetch("http://127.0.0.1:4100/api/v1/notifications", {
    headers,
  });
  expect(api.status).toBe(200);
  expect(JSON.stringify(await api.json()).includes(eventId)).toBe(allowed);
  const d = {
    ...delivery,
    event_id: eventId,
    user_id: f.people.requester.id,
    email: f.people.requester.email,
  };
  for (const channel of ["email", "push"] as const)
    expect(await canReceive(pool, d, channel)).toBe(allowed);
}
