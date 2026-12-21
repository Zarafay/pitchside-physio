import pg from "pg";
import fs from "node:fs";
import { parse } from "dotenv";
import {
  processDocumentClaim,
  hashDocument,
} from "../apps/api/src/document-quarantine.ts";
import { beforeAll, beforeEach, afterAll, it, expect } from "vitest";
import { randomUUID } from "node:crypto";
import { pool, one, rows, transaction } from "../apps/api/src/db.ts";
import { authAdmin, createAuthClient } from "../apps/api/src/auth.ts";
import {
  createRefundFixture,
  cleanupRefundFixture,
  type RefundFixture,
} from "./helpers/refund-fixture.ts";
import { deleteLocalCaptures } from "./helpers/local-captures.ts";
import { waitForNotificationCapture } from "./helpers/notification-capture.ts";
import { waitForSharedIPBudget } from "../scripts/test-budget.ts";
import { refreshVerification } from "../apps/api/src/eligibility-review.ts";
import {
  credentialTransitionContext,
  credentialEligibilityView,
  currentRequiredEvidence,
} from "../apps/api/src/credential-eligibility.ts";
import { canReceive } from "../apps/api/src/events.ts";
import { scheduleCredentials } from "../apps/api/src/credential-notifications.ts";
import { eligible } from "../apps/api/src/domain.ts";
import { buildAccountExport } from "../apps/api/src/account-export.ts";
import { mobileNotificationRoute } from "../packages/contracts/src/notification-route.ts";
const runtime = new pg.Pool({
  connectionString: parse(fs.readFileSync(".env.local")).DATABASE_URL,
});
let f: RefundFixture, u: any, insurance: any, qualification: any;
const people: any[] = [];
const password = "EligibilitySynthetic!2026";
const state = (db = pool) =>
  one(
    db,
    "select * from private.credential_eligibility_state where user_id=$1",
    [u.id],
  );
const events = () =>
  rows(
    pool,
    "select * from private.outbox where resource_type='credential_eligibility' and resource_id=$1 order by created_at,id",
    [u.id],
  );
async function mutate(id: string, status: string) {
  return transaction(async (db) => {
    await db.query("update public.credentials set status=$2 where id=$1", [
      id,
      status,
    ]);
    await refreshVerification(db, u.id, f.people.admin.id);
  });
}
async function api(path: string, who: any = u, body?: any) {
  const r = await fetch("http://127.0.0.1:4100/api/v1" + path, {
    method: body ? "POST" : "GET",
    headers: {
      "Content-Type": "application/json",
      ...(who?.token ? { Authorization: "Bearer " + who.token } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: r.status, data: await r.json() };
}
beforeAll(async () => {
  await waitForSharedIPBudget();
  f = await createRefundFixture();
}, 65000);
beforeEach(async () => {
  const email = `eligibility-${f.tag}-${people.length}@example.test`;
  const a = await authAdmin.auth.admin.createUser({
    email,
    password,
    email_confirm: true,
  });
  expect(a.error).toBeNull();
  u = { id: a.data.user!.id, email };
  people.push(u);
  await pool.query(
    "insert into public.profiles(id,email,full_name,is_practitioner,profession,verification_status) values($1,$2,'Eligibility QA',true,'Physiotherapist','verified')",
    [u.id, email],
  );
  for (const kind of ["qualification", "insurance"]) {
    const c = await one(
      pool,
      "insert into public.credentials(user_id,kind,label,status,expires_at) values($1,$2,'PRIVATE EVIDENCE LABEL','approved','2035-01-01') returning *",
      [u.id, kind],
    );
    if (kind === "qualification") qualification = c;
    else insurance = c;
  }
  await transaction((db) => refreshVerification(db, u.id));
});
afterAll(async () => {
  const ids = people.map((p) => p.id);
  await transaction(async (db) => {
    await db.query(
      "select id from public.profiles where id=any($1::uuid[]) order by id for no key update",
      [ids],
    );
    const es = await rows(
      db,
      "select id from private.outbox where recipient_ids && $1::uuid[] for update",
      [ids],
    );
    const eventIds = es.map((e) => e.id);
    await db.query(
      "delete from private.deliveries where notification_id in(select id from public.notifications where event_id=any($1::uuid[]))",
      [eventIds],
    );
    await db.query(
      "delete from public.notifications where event_id=any($1::uuid[])",
      [eventIds],
    );
    await db.query("delete from private.outbox where id=any($1::uuid[])", [
      eventIds,
    ]);
    await db.query(
      "delete from private.audit where resource_id=any($1::uuid[]) or resource_id in(select id from public.credentials where user_id=any($1::uuid[]))",
      [ids],
    );
    await db.query(
      "delete from public.credentials where user_id=any($1::uuid[])",
      [ids],
    );
    await db.query(
      "delete from private.account_status_changes where user_id=any($1::uuid[])",
      [ids],
    );
    await db.query("delete from public.profiles where id=any($1::uuid[])", [
      ids,
    ]);
  });
  for (const p of people)
    expect((await authAdmin.auth.admin.deleteUser(p.id)).error).toBeNull();
  const mail = await fetch(
    "http://127.0.0.1:55424/api/v1/search?" +
      new URLSearchParams({ query: "eligibility-", limit: "500" }),
  ).then((r) => r.json());
  const emails = new Set(people.map((p) => p.email));
  await deleteLocalCaptures(
    mail.messages
      .filter((m: any) => (m.To ?? []).some((t: any) => emails.has(t.Address)))
      .map((m: any) => m.ID),
  );
  await cleanupRefundFixture(f);
  await runtime.end();
  await pool.end();
}, 30000);
it("records one restriction for a lost kind and ignores repeated evaluation", async () => {
  await mutate(insurance.id, "rejected");
  await transaction((db) => refreshVerification(db, u.id));
  expect((await state()).valid_kinds).toEqual(["qualification"]);
  expect((await events()).map((e) => e.event_type)).toEqual([
    "eligibility.restricted",
  ]);
  expect(
    (
      await one(
        pool,
        "select verification_status from public.profiles where id=$1",
        [u.id],
      )
    ).verification_status,
  ).toBe("needs_information");
});
it("records restoration of previously valid evidence without promising every booking is eligible", async () => {
  await mutate(insurance.id, "rejected");
  await mutate(insurance.id, "approved");
  const es = await events();
  expect(es.map((e) => e.event_type)).toEqual([
    "eligibility.restricted",
    "credential.restored",
  ]);
  expect(es[1].metadata.changed_kinds).toEqual(["insurance"]);
  expect(
    (await credentialTransitionContext(pool, es[1], u.id))?.body,
  ).toContain("Each opportunity");
});
it("does not describe first approval as restoration", async () => {
  await pool.query(
    "delete from private.credential_eligibility_state where user_id=$1",
    [u.id],
  );
  await pool.query(
    "update public.credentials set status='pending' where user_id=$1",
    [u.id],
  );
  await transaction((db) => refreshVerification(db, u.id));
  await mutate(qualification.id, "approved");
  await mutate(insurance.id, "approved");
  expect(await events()).toEqual([]);
});
it("keeps an approved replacement current when old evidence expires", async () => {
  await pool.query(
    "insert into public.credentials(user_id,kind,label,status,expires_at) values($1,'insurance','Replacement','approved','2036-01-01')",
    [u.id],
  );
  await pool.query(
    "update public.credentials set expires_at=(clock_timestamp() at time zone 'Europe/Dublin')::date-1 where id=$1",
    [insurance.id],
  );
  await transaction((db) => scheduleCredentials(db, insurance.id));
  expect((await state()).valid_kinds).toEqual(["insurance", "qualification"]);
  expect(await events()).toEqual([]);
});
it("serializes concurrent repeated refreshes to one transition", async () => {
  await pool.query(
    "update public.credentials set status='rejected' where id=$1",
    [insurance.id],
  );
  await Promise.all(
    Array.from({ length: 4 }, () =>
      transaction((db) => refreshVerification(db, u.id)),
    ),
  );
  expect(await events()).toHaveLength(1);
  expect((await state()).revision).toBe(2);
});
it("commits independent concurrent credential losses without losing transition memory", async () => {
  await Promise.all([
    mutate(insurance.id, "rejected"),
    mutate(qualification.id, "rejected"),
  ]);
  const s = await state();
  expect(s.valid_kinds).toEqual([]);
  expect(s.ever_valid_kinds).toEqual(["insurance", "qualification"]);
  const es = await events();
  expect(es).toHaveLength(2);
  expect(es.flatMap((e) => e.metadata.changed_kinds).sort()).toEqual([
    "insurance",
    "qualification",
  ]);
});
it("rolls back the credential decision, profile, state and audit if outbox insertion fails", async () => {
  const name = "qa_eligibility_outbox_failure";
  await pool.query(
    `alter table private.outbox add constraint ${name} check(not(resource_id='${u.id}'::uuid and event_type='eligibility.restricted')) not valid`,
  );
  try {
    await expect(mutate(insurance.id, "rejected")).rejects.toThrow();
  } finally {
    await pool.query(`alter table private.outbox drop constraint ${name}`);
  }
  expect((await state()).revision).toBe(1);
  expect(
    (
      await one(pool, "select status from public.credentials where id=$1", [
        insurance.id,
      ])
    ).status,
  ).toBe("approved");
  expect(await events()).toEqual([]);
  expect(
    await one(
      pool,
      "select 1 from private.audit where resource_id=$1 and event='eligibility.restricted'",
      [u.id],
    ),
  ).toBeUndefined();
});
it("suppresses obsolete revisions for both email and push", async () => {
  await mutate(insurance.id, "rejected");
  const old = (await events())[0];
  await mutate(insurance.id, "approved");
  expect(await credentialTransitionContext(pool, old, u.id)).toBeNull();
  for (const channel of ["email", "push"] as const)
    expect(
      await canReceive(
        pool,
        { event_id: old.id, user_id: u.id, email: u.email },
        channel,
      ),
    ).toBe(false);
});
it("checks live expiry even before the scheduler updates its stored snapshot", async () => {
  await mutate(insurance.id, "rejected");
  await mutate(insurance.id, "approved");
  const e = (await events())[1];
  await pool.query(
    "update public.credentials set expires_at=(clock_timestamp() at time zone 'Europe/Dublin')::date-1 where id=$1",
    [insurance.id],
  );
  expect(await credentialTransitionContext(pool, e, u.id)).toBeNull();
});
it("limits notices to the owner and rejects suspended recipients", async () => {
  await mutate(insurance.id, "rejected");
  const e = (await events())[0];
  expect(e.recipient_ids).toEqual([u.id]);
  expect(
    await credentialTransitionContext(pool, e, f.people.admin.id),
  ).toBeNull();
  await pool.query(
    "update public.profiles set verification_status='suspended' where id=$1",
    [u.id],
  );
  expect(await credentialTransitionContext(pool, e, u.id)).toBeNull();
  for (const channel of ["email", "push"] as const)
    expect(
      await canReceive(
        pool,
        { event_id: e.id, user_id: u.id, email: u.email },
        channel,
      ),
    ).toBe(false);
});
it("clears transition memory on account closure and refuses its late re-creation", async () => {
  await mutate(insurance.id, "rejected");
  const e = (await events())[0];
  await pool.query(
    "update public.profiles set account_state='closed' where id=$1",
    [u.id],
  );
  expect(await state()).toBeUndefined();
  await transaction((db) => refreshVerification(db, u.id));
  expect(await state()).toBeUndefined();
  expect(await credentialTransitionContext(pool, e, u.id)).toBeNull();
  await expect(
    runtime.query(
      "insert into private.credential_eligibility_state(user_id,valid_kinds,ever_valid_kinds,policy_version) values($1,'{}','{}','test')",
      [u.id],
    ),
  ).rejects.toThrow();
});
it("returns current private checks through the real API and never exposes them in an incomplete admin session", async () => {
  const login = await createAuthClient().auth.signInWithPassword({
    email: u.email,
    password,
  });
  u.token = login.data.session!.access_token;
  await pool.query(
    "update public.credentials set status='rejected' where id=$1",
    [insurance.id],
  );
  const me = await api("/me");
  expect(me.status).toBe(200);
  expect(
    me.data.credential_eligibility.checks.find(
      (c: any) => c.kind === "insurance",
    ).current,
  ).toBe(false);
  expect(me.data.credential_eligibility.independent_role_checks_pass).toBe(
    false,
  );
  expect(
    (await api("/me", f.people.password)).data.credential_eligibility,
  ).toBeUndefined();
  expect((await api("/me", null)).status).toBe(401);
});
it("keeps current-day evidence distinct from future booking-end eligibility", async () => {
  await pool.query(
    "update public.credentials set expires_at=(clock_timestamp() at time zone 'Europe/Dublin')::date+1 where id=$1",
    [insurance.id],
  );
  const p = await one(pool, "select * from public.profiles where id=$1", [
    u.id,
  ]);
  const v = await credentialEligibilityView(pool, p);
  expect(v?.independent_role_checks_pass).toBe(true);
  expect(
    await eligible(pool, p, {
      profession: "Physiotherapist",
      arrival_at: new Date(Date.now() + 3 * 86400000).toISOString(),
      ends_at: new Date(Date.now() + 4 * 86400000).toISOString(),
    }),
  ).toBe(false);
});
it("keeps student independent-booking restrictions explicit", async () => {
  await pool.query(
    "update public.profiles set profession='Student' where id=$1",
    [u.id],
  );
  const v = await credentialEligibilityView(
    pool,
    await one(pool, "select * from public.profiles where id=$1", [u.id]),
  );
  expect(v?.independent_role_checks_pass).toBe(false);
  expect(v?.summary).toContain("student");
});
it("preserves account-restoration review requirements without inventing a credential restoration", async () => {
  expect(
    (
      await api(`/admin/users/${u.id}/status`, f.people.admin, {
        suspended: true,
        reason: "Synthetic account status review",
      })
    ).status,
  ).toBe(200);
  expect(
    (
      await api(`/admin/users/${u.id}/status`, f.people.admin, {
        suspended: false,
        reason: "Synthetic account status restore",
      })
    ).status,
  ).toBe(200);
  const v = await credentialEligibilityView(
    pool,
    await one(pool, "select * from public.profiles where id=$1", [u.id]),
  );
  expect(v?.independent_role_checks_pass).toBe(false);
  expect(v?.summary).toContain("verification review");
  expect(await events()).toEqual([]);
});
it("keeps snapshot ownership immutable to runtime and private from browser roles", async () => {
  for (const role of ["anon", "authenticated"]) {
    const db = await pool.connect();
    try {
      await db.query("begin");
      await db.query(`set local role ${role}`);
      await expect(
        db.query("select * from private.credential_eligibility_state"),
      ).rejects.toMatchObject({ code: "42501" });
    } finally {
      await db.query("rollback");
      db.release();
    }
  }
  const db = await runtime.connect();
  try {
    await db.query("begin");
    expect(await state(db as any)).toBeTruthy();
    await expect(
      db.query(
        "update private.credential_eligibility_state set user_id=$2 where user_id=$1",
        [u.id, f.people.requester.id],
      ),
    ).rejects.toMatchObject({ code: "42501" });
  } finally {
    await db.query("rollback");
    db.release();
  }
});
it("exports only the requesting account transition memory", async () => {
  const own = JSON.parse((await buildAccountExport(pool, u.id)).payload);
  expect(own.sections.credential_eligibility).toHaveLength(1);
  expect(own.sections.credential_eligibility[0].valid_kinds).toEqual([
    "insurance",
    "qualification",
  ]);
  const other = JSON.parse(
    (await buildAccountExport(pool, f.people.requester.id)).payload,
  );
  expect(other.sections.credential_eligibility).toEqual([]);
});
it("expires evidence once and keeps evidence valid through the Irish calendar day", async () => {
  await pool.query(
    "update public.credentials set expires_at=(clock_timestamp() at time zone 'Europe/Dublin')::date where id=$1",
    [insurance.id],
  );
  expect(await currentRequiredEvidence(pool, u.id)).toContain("insurance");
  await pool.query(
    "update public.credentials set expires_at=expires_at-1 where id=$1",
    [insurance.id],
  );
  await transaction((db) => scheduleCredentials(db, insurance.id));
  await transaction((db) => scheduleCredentials(db, insurance.id));
  expect((await events()).map((e) => e.event_type)).toEqual([
    "eligibility.restricted",
  ]);
});
it("delivers exact generic local notices for loss and recovery with shared profile navigation", async () => {
  await mutate(insurance.id, "rejected");
  const first = (await events())[0];
  const a = await waitForNotificationCapture(first.id, u.id);
  expect(a.delivery.body).not.toContain("PRIVATE EVIDENCE");
  expect(a.delivery.href).toBe("/profile?section=credentials");
  await mutate(insurance.id, "approved");
  const second = (await events())[1];
  const b = await waitForNotificationCapture(second.id, u.id);
  expect(b.delivery.body).toContain("current again");
  expect(b.delivery.body).not.toContain("PRIVATE EVIDENCE");
  expect(mobileNotificationRoute(b.delivery.href)).toBe(
    "/profile?section=credentials",
  );
});
it("uses the restricted API review path and does not notify on an unchanged approval", async () => {
  expect(
    (
      await api(`/admin/credentials/${insurance.id}`, f.people.password, {
        status: "rejected",
        note: "Synthetic decision denied",
      })
    ).status,
  ).toBe(403);
  expect(
    (
      await api(`/admin/credentials/${insurance.id}`, f.people.admin, {
        status: "rejected",
        note: "Synthetic decision",
      })
    ).status,
  ).toBe(200);
  expect((await events()).map((e) => e.event_type)).toEqual([
    "eligibility.restricted",
  ]);
  expect(
    (
      await api(`/admin/credentials/${insurance.id}`, f.people.admin, {
        status: "approved",
        note: "Synthetic renewed evidence review",
      })
    ).status,
  ).toBe(200);
  expect(
    (
      await api(`/admin/credentials/${insurance.id}`, f.people.admin, {
        status: "approved",
        note: "Synthetic unchanged approval",
      })
    ).status,
  ).toBe(200);
  expect(await events()).toHaveLength(2);
});

it("restores approved evidence after a clean safety recheck while keeping new uploads unapproved", async () => {
  const bytes = Buffer.from("Synthetic unchanged evidence");
  const path = "synthetic-eligibility/" + randomUUID();
  await pool.query(
    "update public.credentials set storage_path=$2 where id=$1",
    [insurance.id, path],
  );
  await pool.query(
    "insert into private.document_scans(credential_id,storage_path,status,sha256,size_bytes,error_code) values($1,$2,'failed',$3,$4,'document_integrity_mismatch')",
    [insurance.id, path, hashDocument(bytes), bytes.length],
  );
  await transaction((db) => refreshVerification(db, u.id));
  expect((await state()).valid_kinds).toEqual(["qualification"]);
  expect(
    (
      await api(`/admin/credentials/${insurance.id}/rescan`, f.people.admin, {
        reason: "Synthetic evidence restored and checked",
      })
    ).status,
  ).toBe(200);
  const claim = await one(
    pool,
    "update private.document_scans set status='scanning',attempts=1,claim_token=gen_random_uuid(),lease_expires_at=clock_timestamp()+interval '1 minute' where credential_id=$1 returning *",
    [insurance.id],
  );
  await processDocumentClaim(
    claim,
    async () => ({ status: "clean", engine: "synthetic-clean-check" }),
    async () => bytes,
  );
  expect((await state()).valid_kinds).toEqual(["insurance", "qualification"]);
  expect((await events()).map((e) => e.event_type)).toEqual([
    "eligibility.restricted",
    "credential.restored",
  ]);
  expect(
    (
      await one(
        pool,
        "select verification_status from public.profiles where id=$1",
        [u.id],
      )
    ).verification_status,
  ).toBe("verified");
});
it("invalidates old policy notices and establishes a new silent baseline", async () => {
  await mutate(insurance.id, "rejected");
  const e = (await events())[0];
  await pool.query(
    "update private.credential_eligibility_state set policy_version='previous-policy' where user_id=$1",
    [u.id],
  );
  expect(await credentialTransitionContext(pool, e, u.id)).toBeNull();
  await transaction((db) => refreshVerification(db, u.id));
  expect((await state()).revision).toBe(3);
  expect(await events()).toHaveLength(1);
  expect(await credentialTransitionContext(pool, e, u.id)).toBeNull();
});
