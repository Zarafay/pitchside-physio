import { localDemoPassword } from "../scripts/lib/local-demo.ts";
import { waitForSharedIPBudget } from "../scripts/test-budget.ts";
import { beforeAll, afterAll, describe, it, expect, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { pool, one, rows, transaction } from "../apps/api/src/db.ts";
import { authAdmin } from "../apps/api/src/auth.ts";
import {
  processEvents,
  deliverClaimedEmail,
  claimNextEmail,
} from "../apps/api/src/events.ts";
import { maintainInvitations } from "../apps/api/src/invitation-lifecycle.ts";
import { invitationContext } from "../apps/api/src/invitation-context.ts";
import { mobileNotificationRoute } from "../packages/contracts/src/notification-route.ts";
import { findLocalCapture } from "../apps/api/src/email-evidence.ts";
const people: Record<string, any> = {},
  orgs: string[] = [],
  users: string[] = [],
  captures: string[] = [];
const password = localDemoPassword();
const email = () => `invite-${randomUUID()}@example.test`;
let invitedEmail = email(),
  invitation: any,
  externalEvent: any;
async function call(path: string, who = "owner", method = "GET", body?: any) {
  const r = await fetch("http://127.0.0.1:4100/api" + path, {
    method,
    headers: {
      "Content-Type": "application/json",
      ...(people[who]?.token
        ? { Authorization: `Bearer ${people[who].token}` }
        : {}),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: r.status, data: await r.json() };
}
async function account(name: string, address = email(), confirmed = true) {
  const r = await authAdmin.auth.admin.createUser({
    email: address,
    password,
    email_confirm: confirmed,
  });
  expect(r.error).toBeNull();
  users.push(r.data.user!.id);
  people[name] = { id: r.data.user!.id, email: address };
  await pool.query(
    "insert into public.profiles(id,email,full_name,profession) values($1,$2,$3,'Club organiser')",
    [people[name].id, address, `Invitation QA ${name}`],
  );
  if (confirmed) await login(name);
}
async function login(name: string) {
  const r = await call("/auth/login", "", "POST", {
    email: people[name].email,
    password,
    native: true,
  });
  expect(r.status, r.data.error).toBe(200);
  people[name].token = r.data.session.access_token;
}
async function invite(
  address: string,
  role = "finance",
  org = orgs[0],
  who = "owner",
) {
  return call(`/v1/organisations/${org}/invite`, who, "POST", {
    email: address,
    role,
  });
}
async function event(id: string, type = "organisation.invited") {
  return one(
    pool,
    "select * from private.outbox where metadata->>'invitation_id'=$1 and event_type=$2 order by created_at desc,id desc limit 1",
    [id, type],
  );
}
async function fanoutRow(sql: string, args: any[]) {
  // A competing worker may own the outbox row. SKIP LOCKED is expected;
  // wait for the committed result rather than treating a skipped batch as done.
  for (let attempt = 0; attempt < 40; attempt++) {
    await processEvents();
    const result = await one(pool, sql, args);
    if (result) return result;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(
    "Expected invitation fanout did not commit within the bounded wait",
  );
}
async function ownedClaim(eventId: string) {
  const d = await fanoutRow(
    "select * from private.deliveries where invitation_event_id=$1",
    [eventId],
  );
  const token = randomUUID();
  await pool.query(
    "update private.deliveries set status='sending',attempts=1,claim_token=$2,claimed_at=now(),lease_expires_at=now()+interval '60 seconds',smtp_started_at=null,smtp_message_id=null,smtp_recipient=null,smtp_content_hash=null where id=$1",
    [d.id, token],
  );
  return { id: d.id, claim_token: token, attempts: 1 };
}
// Leave room for this functional file regardless of Vitest file ordering.
// Runtime security tests retain their real limits and counters.
beforeAll(() => waitForSharedIPBudget({ api: 150, auth: 15, mfa: 10 }), 65000);
beforeAll(async () => {
  await account("owner");
  await account("other");
  for (const who of ["owner", "other"]) {
    const r = await call("/v1/organisations", who, "POST", {
      name: `Invitation QA ${who}`,
      county: "Dublin",
    });
    expect(r.status).toBe(201);
    orgs.push(r.data.id);
  }
}, 30000);
afterAll(async () => {
  const ds = await rows(
    pool,
    `select d.* from private.deliveries d left join public.notifications n on n.id=d.notification_id join private.outbox e on e.id=coalesce(d.invitation_event_id,n.event_id) where e.resource_id=any($1::uuid[]) and d.smtp_message_id is not null`,
    [orgs],
  );
  for (const d of ds) {
    const evidence = await findLocalCapture(d);
    if (evidence.outcome === "matched") captures.push(evidence.capture_id);
  }
  await transaction(async (db) => {
    const es = (
      await rows(
        db,
        "select id from private.outbox where resource_id=any($1::uuid[]) or actor_id=any($2::uuid[]) for update",
        [orgs, users],
      )
    ).map((e) => e.id);
    await db.query(
      "delete from private.deliveries where notification_id in(select id from public.notifications where event_id=any($1::uuid[])) or invitation_event_id=any($1::uuid[])",
      [es],
    );
    await db.query(
      "delete from public.notifications where event_id=any($1::uuid[])",
      [es],
    );
    await db.query("delete from private.outbox where id=any($1::uuid[])", [es]);
    await db.query(
      "delete from private.audit where resource_id=any($1::uuid[]) or actor_id=any($2::uuid[])",
      [orgs, users],
    );
    await db.query(
      "delete from public.organisation_invites where organisation_id=any($1::uuid[])",
      [orgs],
    );
    await db.query(
      "delete from public.memberships where organisation_id=any($1::uuid[])",
      [orgs],
    );
    await db.query(
      "delete from public.organisations where id=any($1::uuid[])",
      [orgs],
    );
    await db.query("delete from public.profiles where id=any($1::uuid[])", [
      users,
    ]);
  });
  for (const id of users) {
    const r = await authAdmin.auth.admin.deleteUser(id);
    expect(r.error).toBeNull();
  }
  if (captures.length)
    await fetch("http://127.0.0.1:55424/api/v1/messages", {
      method: "DELETE",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ IDs: [...new Set(captures)] }),
    });
  await pool.end();
}, 30000);
describe("Email-bound organisation invitations", () => {
  it("invites a new address without creating a profile or granting access, and deduplicates retries", async () => {
    expect(
      (await invite(invitedEmail, "finance", orgs[0], "other")).status,
    ).toBe(403);
    const r = await invite(`  ${invitedEmail.toUpperCase()}  `);
    expect(r.status, r.data.error).toBe(200);
    invitation = r.data;
    expect((await invite(invitedEmail)).data.id).toBe(invitation.id);
    expect(
      await one(pool, "select id from public.profiles where email=$1", [
        invitedEmail,
      ]),
    ).toBeUndefined();
    externalEvent = await event(invitation.id);
    expect(externalEvent.metadata.invitation_id).toBe(invitation.id);
    expect(JSON.stringify(externalEvent)).not.toContain(invitedEmail);
    expect(
      await rows(
        pool,
        "select id from private.outbox where metadata->>'invitation_id'=$1 and event_type='organisation.invited'",
        [invitation.id],
      ),
    ).toHaveLength(1);
    expect(
      (
        await call(
          `/v1/invitations/${invitation.id}/respond`,
          "other",
          "POST",
          { accept: true },
        )
      ).status,
    ).toBe(404);
  });
  it("captures an address-only email through the fenced queue and creates the later account inbox without a duplicate email", async () => {
    let d = await fanoutRow(
      "select * from private.deliveries where invitation_event_id=$1",
      [externalEvent.id],
    );
    expect(mobileNotificationRoute("/organisation")).toBe("/organisation");
    expect(d.notification_id).toBeNull();
    expect(d.user_id).toBeNull();
    const claim = await claimNextEmail(d.id);
    if (claim) {
      const { default: nodemailer } = await import("nodemailer");
      const smtp = nodemailer.createTransport({
        host: "127.0.0.1",
        port: 55425,
        ignoreTLS: true,
      });
      await deliverClaimedEmail(claim, (mail) => smtp.sendMail(mail));
    }
    for (let n = 0; n < 20; n++) {
      d = await one(pool, "select * from private.deliveries where id=$1", [
        d.id,
      ]);
      if (d.status === "accepted") break;
      await new Promise((r) => setTimeout(r, 100));
    }
    expect(d.status).toBe("accepted");
    expect((await findLocalCapture(d)).outcome).toBe("matched");
    await account("target", invitedEmail, false);
    expect(
      (
        await call("/auth/login", "", "POST", {
          email: invitedEmail,
          password,
          native: true,
        })
      ).status,
    ).toBe(401);
    const confirmed = await authAdmin.auth.admin.updateUserById(
      people.target.id,
      { email_confirm: true },
    );
    expect(confirmed.error).toBeNull();
    await login("target");
    await maintainInvitations();
    await processEvents();
    const list = await call("/v1/organisations", "target");
    expect(list.data.organisations).toEqual([]);
    expect(
      list.data.invitations.find((i: any) => i.id === invitation.id)
        .can_respond,
    ).toBe(true);
    expect(
      await fanoutRow(
        "select 1 from public.notifications where event_id=$1 and user_id=$2",
        [externalEvent.id, people.target.id],
      ),
    ).toBeTruthy();
    expect(
      await rows(
        pool,
        "select id from private.deliveries where invitation_event_id=$1",
        [externalEvent.id],
      ),
    ).toHaveLength(1);
    expect(
      await rows(
        pool,
        "select d.id from private.deliveries d join public.notifications n on n.id=d.notification_id where n.event_id=$1 and n.user_id=$2 and d.channel='email'",
        [externalEvent.id, people.target.id],
      ),
    ).toHaveLength(0);
  });
  it("accepts only the matching verified account and makes responses idempotent without restoring removed access", async () => {
    for (let n = 0; n < 2; n++)
      expect(
        (
          await call(
            `/v1/invitations/${invitation.id}/respond`,
            "target",
            "POST",
            { accept: true },
          )
        ).status,
      ).toBe(200);
    expect(
      (
        await one(
          pool,
          "select role from public.memberships where organisation_id=$1 and user_id=$2",
          [orgs[0], people.target.id],
        )
      )?.role,
    ).toBe("finance");
    expect(
      (
        await call(
          `/v1/invitations/${invitation.id}/respond`,
          "target",
          "POST",
          { accept: false },
        )
      ).status,
    ).toBe(409);
    expect(
      (
        await call(
          `/v1/organisations/${orgs[0]}/members/${people.target.id}`,
          "owner",
          "POST",
          { role: "remove" },
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await call(
          `/v1/invitations/${invitation.id}/respond`,
          "target",
          "POST",
          { accept: true },
        )
      ).status,
    ).toBe(200);
    expect(
      await one(pool, "select 1 from public.memberships where user_id=$1", [
        people.target.id,
      ]),
    ).toBeUndefined();
  });
  it("fences stale resend generations and suppresses expired claimed mail before SMTP", async () => {
    const r = await invite(email());
    expect(r.status).toBe(200);
    const id = r.data.id;
    const old = await event(id),
      claim = await ownedClaim(old.id);
    const url = `/v1/organisations/${orgs[0]}/invitations/${id}/resend`;
    expect((await call(url, "owner", "POST", {})).status).toBe(429);
    await pool.query(
      "update public.organisation_invites set last_sent_at=now()-interval '2 minutes' where id=$1",
      [id],
    );
    expect((await call(url, "owner", "POST", {})).status).toBe(200);
    const send = vi.fn(async () => ({ messageId: "must-not-send" }));
    await deliverClaimedEmail(claim, send);
    expect(send).not.toHaveBeenCalled();
    expect(
      (
        await one(pool, "select status from private.deliveries where id=$1", [
          claim.id,
        ])
      )?.status,
    ).toBe("suppressed");
    const resent = await event(id, "organisation.invite_resent");
    expect(resent.metadata.generation).toBe(2);
    const next = await ownedClaim(resent.id);
    await pool.query(
      "update public.organisation_invites set expires_at=now()-interval '1 second' where id=$1",
      [id],
    );
    await deliverClaimedEmail(next, send);
    expect(send).not.toHaveBeenCalled();
    await maintainInvitations();
    expect(
      (
        await one(
          pool,
          "select status from public.organisation_invites where id=$1",
          [id],
        )
      )?.status,
    ).toBe("expired");
    expect(await event(id, "organisation.invite_expired")).toBeTruthy();
  });
  it("revokes invitations idempotently and rejects wrong owners and retired links", async () => {
    const r = await invite(invitedEmail, "manager");
    expect(r.status).toBe(200);
    const id = r.data.id;
    expect(
      (
        await call(
          `/v1/organisations/${orgs[1]}/invitations/${id}/revoke`,
          "other",
          "POST",
          {},
        )
      ).status,
    ).toBe(404);
    const url = `/v1/organisations/${orgs[0]}/invitations/${id}/revoke`;
    expect((await call(url, "target", "POST", {})).status).toBe(403);
    for (let n = 0; n < 2; n++)
      expect((await call(url, "owner", "POST", {})).status).toBe(200);
    expect(
      (
        await call(`/v1/invitations/${id}/respond`, "target", "POST", {
          accept: true,
        })
      ).status,
    ).toBe(409);
    expect(await invitationContext(pool, await event(id))).toBeNull();
    expect(await event(id, "organisation.invite_revoked")).toBeTruthy();
  });
  it("accepts concurrent invitations into distinct organisations without mixing roles", async () => {
    const a = await invite(invitedEmail, "manager"),
      b = await invite(invitedEmail, "finance", orgs[1], "other");
    expect(a.status).toBe(200);
    expect(b.status).toBe(200);
    const results = await Promise.all(
      [a, b].map((x) =>
        call(`/v1/invitations/${x.data.id}/respond`, "target", "POST", {
          accept: true,
        }),
      ),
    );
    expect(results.map((r) => r.status).sort()).toEqual([200, 200]);
    const memberships = await rows(
      pool,
      "select organisation_id,role from public.memberships where user_id=$1",
      [people.target.id],
    );
    expect(memberships).toHaveLength(2);
    expect(memberships).toEqual(
      expect.arrayContaining([
        { organisation_id: orgs[0], role: "manager" },
        { organisation_id: orgs[1], role: "finance" },
      ]),
    );
  });
  it("invalidates an outstanding invite when the inviter loses owner authority", async () => {
    const r = await invite(email());
    expect(r.status).toBe(200);
    const e = await event(r.data.id),
      claim = await ownedClaim(e.id);
    await pool.query(
      "update public.memberships set role='manager' where organisation_id=$1 and user_id=$2",
      [orgs[0], people.owner.id],
    );
    try {
      const send = vi.fn(async () => ({ messageId: "must-not-send" }));
      await deliverClaimedEmail(claim, send);
      expect(send).not.toHaveBeenCalled();
      await maintainInvitations();
      expect(
        (
          await one(
            pool,
            "select status from public.organisation_invites where id=$1",
            [r.data.id],
          )
        )?.status,
      ).toBe("revoked");
    } finally {
      await pool.query(
        "update public.memberships set role='owner' where organisation_id=$1 and user_id=$2",
        [orgs[0], people.owner.id],
      );
    }
  });
});
