import { localDemoPassword } from "../scripts/lib/local-demo.ts";
import { beforeAll, afterAll, it, expect } from "vitest";
import { randomUUID } from "node:crypto";
import { pool, one, rows, transaction } from "../apps/api/src/db.ts";
import { authAdmin } from "../apps/api/src/auth.ts";
import {
  processEvents,
  deliverEmails,
  canReceive,
} from "../apps/api/src/events.ts";
import {
  staffInvitationContext,
  maintainStaffInvitations,
} from "../apps/api/src/staff-invitation-notifications.ts";
import { findLocalCapture } from "../apps/api/src/email-evidence.ts";
import {
  createRefundFixture,
  cleanupRefundFixture,
  type RefundFixture,
} from "./helpers/refund-fixture.ts";
import { cleanupStaffInvitations } from "./helpers/staff-invitation-cleanup.ts";
import { waitForSharedIPBudget } from "../scripts/test-budget.ts";
import { mobileNotificationRoute } from "@pitchside/contracts/notification-route";
let f: RefundFixture;
const ids: string[] = [],
  users: string[] = [];
async function call(path: string, body?: any, who = "admin") {
  const r = await fetch("http://127.0.0.1:4100/api/v1/" + path, {
    method: body ? "POST" : "GET",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${f.people[who].token}`,
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: r.status, data: await r.json() };
}
async function invite(email = f.people.practitioner.email) {
  const id = randomUUID();
  ids.push(id);
  const r = await call("admin/staff-invitations", {
    request_id: id,
    email,
    permissions: ["support"],
    reason: "Private onboarding approval note must not appear in email",
  });
  expect(r.status, JSON.stringify(r.data)).toBe(201);
  return r.data;
}
async function act(i: any, action: string, who = "admin") {
  const r = await call(
    `${who === "admin" ? "admin" : "me"}/staff-invitations/${i.id}/${action}`,
    {
      revision: i.revision,
      ...(who === "admin"
        ? { reason: "Synthetic invitation lifecycle decision" }
        : {}),
    },
    who,
  );
  expect(r.status, JSON.stringify(r.data)).toBe(200);
  return { ...i, ...r.data };
}
const event = (i: any, action: string) =>
  one(
    pool,
    "select o.* from private.outbox o join private.staff_invitation_history h on h.id=o.resource_id where h.invitation_id=$1 and h.revision=$2 and h.action=$3",
    [i.id, i.revision, action],
  );
async function capture(i: any, action: string) {
  const e = await event(i, action);
  expect(e).toBeTruthy();
  let delivery: any;
  await expect
    .poll(
      async () => {
        await processEvents();
        await deliverEmails();
        delivery = await one(
          pool,
          "select * from private.deliveries where staff_invitation_id=$1 and invitation_event_id=$2",
          [i.id, e.id],
        );
        if (delivery?.status !== "accepted")
          return delivery?.status || "missing";
        return (await findLocalCapture(delivery)).outcome;
      },
      { timeout: 15000, interval: 100 },
    )
    .toBe("matched");
  expect(delivery.smtp_recipient).toBe(i.email);
  const context = await staffInvitationContext(pool, e);
  expect(context.body).not.toContain("Private onboarding");
  expect(context.href).toBe("/staff-invitations");
  return { e, delivery };
}
beforeAll(async () => {
  await waitForSharedIPBudget({ api: 120, auth: 6, mfa: 4 });
  f = await createRefundFixture();
}, 65000);
afterAll(async () => {
  if (f) {
    await pool.query("update public.profiles set is_admin=true where id=$1", [
      f.people.admin.id,
    ]);
    await cleanupStaffInvitations(ids);
    const changes = await rows(
      pool,
      "delete from private.staff_access_changes where user_id=any($1::uuid[]) returning id",
      [[f.people.practitioner.id, ...users]],
    );
    await pool.query(
      "delete from private.staff_access where user_id=any($1::uuid[])",
      [[f.people.practitioner.id, ...users]],
    );
    await cleanupRefundFixture(f, {
      users,
      resources: [...ids, ...changes.map((x) => x.id)],
    });
  }
  await pool.end();
}, 30000);
it("captures a queued address email once, projects each inbox safely and maps web/app routes", async () => {
  let i = await invite();
  const { e } = await capture(i, "created");
  await processEvents();
  const notes = await rows(
    pool,
    "select * from public.notifications where event_id=$1 and user_id=any($2::uuid[])",
    [e.id, [f.people.admin.id, f.people.practitioner.id]],
  );
  expect(notes).toHaveLength(2);
  for (const n of notes) {
    expect(n.body).not.toContain(i.reason);
    expect(n.href).toBe(
      n.user_id === f.people.admin.id
        ? "/admin?tab=staff_invitations"
        : "/staff-invitations",
    );
  }
  expect(
    (
      await one(
        pool,
        "select count(*)::int n from private.deliveries d join public.notifications n on n.id=d.notification_id where n.event_id=$1 and n.user_id=$2 and d.channel='email'",
        [e.id, f.people.practitioner.id],
      )
    ).n,
  ).toBe(0);
  expect(mobileNotificationRoute("/staff-invitations")).toBe(
    "/staff-invitations",
  );
  expect(mobileNotificationRoute("/admin?tab=staff_invitations")).toBe(
    "/admin/staff-invitations",
  );
  i = await act(i, "revoked");
  await capture(i, "revoked");
}, 30000);
it("captures resend, suppresses old notices at send and inbox/RLS boundaries, then captures decline", async () => {
  let i = await invite();
  const old = await capture(i, "created");
  const note = await one(
    pool,
    "select id from public.notifications where event_id=$1 and user_id=$2",
    [old.e.id, f.people.practitioner.id],
  );
  await pool.query(
    "update private.staff_invitations set updated_at=now()-interval '2 minutes' where id=$1",
    [i.id],
  );
  i = await act(i, "resent");
  await capture(i, "resent");
  expect(await staffInvitationContext(pool, old.e)).toBeNull();
  expect(
    await canReceive(pool, {
      ...old.delivery,
      event_id: old.e.id,
      email: i.email,
    }),
  ).toBe(false);
  expect(
    (await call("notifications/" + note.id, undefined, "practitioner")).status,
  ).toBe(404);
  await transaction(async (db) => {
    await db.query("select set_config('request.jwt.claim.sub',$1,true)", [
      f.people.practitioner.id,
    ]);
    expect(
      (
        await one(db, "select public.can_read_notification($1) allowed", [
          note.id,
        ])
      ).allowed,
    ).toBe(false);
  });
  i = await act(i, "declined", "practitioner");
  await capture(i, "declined");
}, 30000);
it("persists expiry once and can resend a persisted expired invitation", async () => {
  let i = await invite();
  await pool.query(
    "update private.staff_invitations set expires_at=now()-interval '1 minute' where id=$1",
    [i.id],
  );
  await Promise.all([maintainStaffInvitations(), maintainStaffInvitations()]);
  i = await one(pool, "select * from private.staff_invitations where id=$1", [
    i.id,
  ]);
  expect(i.status).toBe("expired");
  expect(i.revision).toBe(2);
  await capture(i, "expired");
  await maintainStaffInvitations();
  expect(
    (
      await one(
        pool,
        "select count(*)::int n from private.staff_invitation_history where invitation_id=$1 and action='expired'",
        [i.id],
      )
    ).n,
  ).toBe(1);
  await pool.query(
    "update private.staff_invitations set updated_at=now()-interval '2 minutes' where id=$1",
    [i.id],
  );
  i = await act(i, "resent");
  await capture(i, "resent");
  await act(i, "revoked");
}, 30000);
it("revokes pending invitations when inviter authority is removed", async () => {
  let i = await invite();
  const e = await event(i, "created");
  try {
    await pool.query("update public.profiles set is_admin=false where id=$1", [
      f.people.admin.id,
    ]);
    expect(await staffInvitationContext(pool, e)).toBeNull();
    await maintainStaffInvitations();
    i = await one(pool, "select * from private.staff_invitations where id=$1", [
      i.id,
    ]);
    expect(i.status).toBe("revoked");
    await capture(i, "revoked");
  } finally {
    await pool.query("update public.profiles set is_admin=true where id=$1", [
      f.people.admin.id,
    ]);
  }
}, 30000);
it("does not retarget a bound email or expose invitations to another account", async () => {
  const i = await invite(),
    e = await event(i, "created");
  expect(
    await staffInvitationContext(pool, e, f.people.requester.id),
  ).toBeNull();
  try {
    await pool.query("update public.profiles set email=$2 where id=$1", [
      f.people.practitioner.id,
      `changed-${randomUUID()}@example.test`,
    ]);
    expect(await staffInvitationContext(pool, e)).toBeNull();
    expect(
      await staffInvitationContext(pool, e, f.people.practitioner.id),
    ).toBeNull();
  } finally {
    await pool.query("update public.profiles set email=$2 where id=$1", [
      f.people.practitioner.id,
      f.people.practitioner.email,
    ]);
  }
  await act(i, "revoked");
});
it("binds a later verified account, replays its inbox without duplicating address delivery, and accepts with MFA still required", async () => {
  const address = `staff-late-${randomUUID()}@example.test`;
  let i = await invite(address);
  const initial = await capture(i, "created");
  const account = await authAdmin.auth.admin.createUser({
    email: address,
    password: localDemoPassword(),
    email_confirm: false,
  });
  expect(account.error).toBeNull();
  const uid = account.data.user!.id;
  users.push(uid);
  await pool.query(
    "insert into public.profiles(id,email,full_name) values($1,$2,'Synthetic late staff member')",
    [uid, address],
  );
  await maintainStaffInvitations();
  expect(
    (
      await one(
        pool,
        "select invitee_id from private.staff_invitations where id=$1",
        [i.id],
      )
    ).invitee_id,
  ).toBeNull();
  await authAdmin.auth.admin.updateUserById(uid, { email_confirm: true });
  await maintainStaffInvitations();
  expect(
    (
      await one(
        pool,
        "select invitee_id from private.staff_invitations where id=$1",
        [i.id],
      )
    ).invitee_id,
  ).toBe(uid);
  await processEvents();
  expect(
    await one(
      pool,
      "select id from public.notifications where event_id=$1 and user_id=$2",
      [initial.e.id, uid],
    ),
  ).toBeTruthy();
  expect(
    (
      await rows(
        pool,
        "select id from private.deliveries where invitation_event_id=$1",
        [initial.e.id],
      )
    ).map((x) => x.id),
  ).toEqual([initial.delivery.id]);
  const login = await fetch("http://127.0.0.1:4100/api/auth/login", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      email: address,
      password: localDemoPassword(),
      native: true,
    }),
  });
  expect(login.status).toBe(200);
  f.people.late = {
    id: uid,
    email: address,
    token: (await login.json()).session.access_token,
  };
  i = await act(i, "accepted", "late");
  await capture(i, "accepted");
  const me = await call("me", undefined, "late");
  expect(me.data.admin_mfa_required).toBe(true);
  expect(
    (await call("admin/staff-invitations", undefined, "late")).status,
  ).toBe(403);
}, 30000);
