import { localDemoPassword } from "../scripts/lib/local-demo.ts";
import { deleteLocalCaptures } from "./helpers/local-captures.ts";
import { beforeAll, afterAll, describe, it, expect, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { pool, rows, one, transaction } from "../apps/api/src/db.ts";
import { authAdmin, createAuthClient } from "../apps/api/src/auth.ts";
import { waitForSharedIPBudget } from "../scripts/test-budget.ts";
import {
  processEvents,
  deliverEmails,
  deliverClaimedEmail,
} from "../apps/api/src/events.ts";
import { ownershipContext } from "../apps/api/src/ownership-context.ts";
import { maintainOwnership } from "../apps/api/src/ownership-lifecycle.ts";
import { findLocalCapture } from "../apps/api/src/email-evidence.ts";
const password = localDemoPassword(),
  users: string[] = [],
  orgs: string[] = [],
  jobs: string[] = [];
let outsider: any;
async function account(name: string) {
  const email = `handover-${randomUUID()}@example.test`;
  const a = await authAdmin.auth.admin.createUser({
    email,
    password,
    email_confirm: true,
  });
  expect(a.error).toBeNull();
  const id = a.data.user!.id;
  users.push(id);
  await pool.query(
    "insert into public.profiles(id,email,full_name) values($1,$2,$3)",
    [id, email, `Handover QA ${name}`],
  );
  const login = await createAuthClient().auth.signInWithPassword({
    email,
    password,
  });
  expect(login.error).toBeNull();
  return { id, email, token: login.data.session!.access_token };
}
async function fixture() {
  const owner = await account("owner"),
    target = await account("target"),
    other = await account("other");
  const org = (await one(
    pool,
    "insert into public.organisations(name,county) values('Handover QA club','Dublin') returning id",
  ))!.id;
  orgs.push(org);
  for (const [p, role] of [
    [owner, "owner"],
    [target, "finance"],
    [other, "manager"],
  ] as const)
    await pool.query(
      "insert into public.memberships(organisation_id,user_id,role) values($1,$2,$3)",
      [org, p.id, role],
    );
  return { owner, target, other, org };
}
async function call(path: string, who: any, method = "POST", body: any = {}) {
  const r = await fetch("http://127.0.0.1:4100/api/v1" + path, {
    method,
    headers: {
      "Content-Type": "application/json",
      ...(who ? { Authorization: `Bearer ${who.token}` } : {}),
    },
    ...(method === "GET" ? {} : { body: JSON.stringify(body) }),
  });
  return { status: r.status, data: await r.json() };
}
async function propose(f: any, target = f.target, secret = password) {
  return call(`/organisations/${f.org}/ownership`, f.owner, "POST", {
    target_id: target.id,
    password: secret,
  });
}
async function respond(
  f: any,
  r: any,
  action: string,
  who = f.target,
  secret = password,
) {
  return call(
    `/organisations/${f.org}/ownership/${r.id}/${action}`,
    who,
    "POST",
    action === "accept" ? { password: secret } : {},
  );
}
async function roles(f: any) {
  return rows(
    pool,
    "select user_id,role from public.memberships where organisation_id=$1 order by user_id",
    [f.org],
  );
}
async function event(f: any, type: string) {
  return one(
    pool,
    "select * from private.outbox where resource_id=$1 and event_type=$2 order by created_at desc limit 1",
    [f.org, "organisation.ownership_" + type],
  );
}
beforeAll(() => waitForSharedIPBudget({ api: 170, auth: 15, mfa: 10 }), 65000);
beforeAll(async () => {
  outsider = await account("outsider");
}, 30000);
afterAll(async () => {
  const captures = new Set<string>();
  for (const d of await rows(
    pool,
    "select d.* from private.deliveries d join public.notifications n on n.id=d.notification_id join private.outbox e on e.id=n.event_id where (e.resource_id=any($1::uuid[]) or e.resource_id=any($2::uuid[]) or e.actor_id=any($2::uuid[]) or e.recipient_ids && $2::uuid[]) and d.smtp_message_id is not null",
    [orgs, users],
  )) {
    const ev = await findLocalCapture(d);
    if (ev.outcome === "matched") captures.add(ev.capture_id);
  }
  await transaction(async (db) => {
    const es = (
      await rows(
        db,
        "select id from private.outbox where resource_id=any($1::uuid[]) or actor_id=any($2::uuid[]) or recipient_ids && $2::uuid[] for update",
        [[...orgs, ...jobs, ...users], users],
      )
    ).map((e) => e.id);
    await db.query(
      "delete from private.deliveries where notification_id in(select id from public.notifications where event_id=any($1::uuid[]))",
      [es],
    );
    await db.query(
      "delete from public.notifications where event_id=any($1::uuid[])",
      [es],
    );
    await db.query("delete from private.outbox where id=any($1::uuid[])", [es]);
    await db.query(
      "delete from private.audit where actor_id=any($1::uuid[]) or resource_id=any($2::uuid[])",
      [users, [...orgs, ...jobs]],
    );
    await db.query("delete from public.bookings where job_id=any($1::uuid[])", [
      jobs,
    ]);
    await db.query("delete from public.quotes where job_id=any($1::uuid[])", [
      jobs,
    ]);
    await db.query("delete from public.jobs where id=any($1::uuid[])", [jobs]);
    await db.query(
      "delete from private.ownership_requests where organisation_id=any($1::uuid[])",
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
  for (const id of users)
    expect((await authAdmin.auth.admin.deleteUser(id)).error).toBeNull();
  await deleteLocalCaptures(captures);
  await pool.end();
}, 30000);
describe("Explicit club ownership handover", () => {
  it("denies unrelated and non-owner users and requires the current password without leaking a new session", async () => {
    const f = await fixture(),
      path = `/organisations/${f.org}/ownership`,
      body = { target_id: f.target.id, password };
    for (const u of [null, outsider, f.target, f.other])
      expect((await call(path, u, "POST", body)).status).toBe(u ? 403 : 401);
    expect((await propose(f, f.target, "wrong-password")).status).toBe(403);
    expect((await propose(f, outsider)).status).toBe(409);
    expect((await propose(f, f.owner)).status).toBe(409);
    expect(
      (await call(path, f.owner, "POST", { target_id: f.target.id })).status,
    ).toBe(400);
    expect(
      await rows(
        pool,
        "select 1 from private.ownership_requests where organisation_id=$1",
        [f.org],
      ),
    ).toHaveLength(0);
    expect(
      await rows(pool, "select 1 from auth.sessions where user_id=$1", [
        f.owner.id,
      ]),
    ).toHaveLength(1);
    expect((await call("/me", f.owner, "GET")).status).toBe(200);
    const denial = await transaction(async (db) => {
      await db.query("set local role authenticated");
      try {
        await db.query("select * from private.ownership_requests");
        return false;
      } catch {
        return true;
      }
    }).catch(() => true);
    expect(denial).toBe(true);
  });
  it("deduplicates proposals, exposes them only to the two parties/current owner and captures both security emails", async () => {
    const f = await fixture(),
      before = await roles(f),
      r = await propose(f);
    expect(r.status, r.data.error).toBe(200);
    expect((await propose(f)).data.id).toBe(r.data.id);
    expect(await roles(f)).toEqual(before);
    const notices = await call("/organisations", f.target, "GET");
    expect(notices.data.organisations[0].ownership_requests[0]).toMatchObject({
      is_target: true,
      can_accept: true,
      status: "pending",
    });
    expect(
      (await call("/organisations", f.other, "GET")).data.organisations[0]
        .ownership_requests,
    ).toEqual([]);
    const e = await event(f, "requested");
    expect(JSON.stringify(e)).not.toContain(password);
    expect(JSON.stringify(e)).not.toContain(f.target.email);
    expect(
      await rows(
        pool,
        "select 1 from private.outbox where resource_id=$1 and event_type='organisation.ownership_requested'",
        [f.org],
      ),
    ).toHaveLength(1);
    let accepted: any[] = [];
    for (let i = 0; i < 40; i++) {
      await processEvents();
      await deliverEmails();
      accepted = await rows(
        pool,
        "select d.* from private.deliveries d join public.notifications n on n.id=d.notification_id where n.event_id=$1 and d.channel='email' and d.status='accepted'",
        [e.id],
      );
      if (accepted.length === 2) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    expect(accepted).toHaveLength(2);
    for (const d of accepted)
      expect((await findLocalCapture(d)).outcome).toBe("matched");
    expect(await ownershipContext(pool, e, outsider.id)).toBeNull();
  });
  it("atomically accepts once under retries while preserving the original payer and poster completion authority", async () => {
    const f = await fixture();
    const j = await one(
      pool,
      "insert into public.jobs(owner_id,payer_id,organisation_id,title,sport,county,venue,starts_at,ends_at,arrival_at,status) values($1,$2,$3,'Handover booked fixture','Rugby','Dublin','Synthetic ground',now()-interval '3 days',now()-interval '3 days'+interval '2 hours',now()-interval '3 days','reserved') returning id",
      [f.owner.id, f.other.id, f.org],
    );
    jobs.push(j!.id);
    const q = await one(
      pool,
      "insert into public.quotes(job_id,practitioner_id,amount,anonymous_label,job_version) values($1,$2,12000,'Practitioner A',1) returning id",
      [j!.id, outsider.id],
    );
    const b = await one(
      pool,
      "insert into public.bookings(job_id,quote_id,requester_id,payer_id,practitioner_id,fee,starts_at,ends_at,status,payment_status,identity_revealed_at) select id,$2,$3,$4,$5,12000,starts_at,ends_at,'confirmed','paid',now() from public.jobs where id=$1 returning id",
      [j!.id, q!.id, f.owner.id, f.other.id, outsider.id],
    );
    const r = (await propose(f)).data;
    expect((await respond(f, r, "accept", f.other)).status).toBe(404);
    expect(
      (await respond(f, r, "accept", f.target, "wrong-password")).status,
    ).toBe(403);
    const result = await Promise.all([
      respond(f, r, "accept"),
      respond(f, r, "accept"),
    ]);
    expect(result.map((r) => r.status)).toEqual([200, 200]);
    const access = await roles(f);
    expect(access).toEqual(
      expect.arrayContaining([
        { user_id: f.owner.id, role: "manager" },
        { user_id: f.target.id, role: "owner" },
      ]),
    );
    expect(access.filter((m) => m.role === "owner")).toHaveLength(1);
    const oldView = await call(`/bookings/${b!.id}`, f.owner, "GET"),
      newView = await call(`/bookings/${b!.id}`, f.target, "GET");
    expect(oldView.data.can_complete).toBe(true);
    expect(newView.data.can_complete).toBe(false);
    expect(newView.data.is_payer).toBe(false);
    expect(
      await one(
        pool,
        "select requester_id,payer_id from public.bookings where id=$1",
        [b!.id],
      ),
    ).toEqual({ requester_id: f.owner.id, payer_id: f.other.id });
    expect(
      await rows(
        pool,
        "select 1 from private.outbox where resource_id=$1 and event_type='organisation.ownership_accepted'",
        [f.org],
      ),
    ).toHaveLength(1);
    expect(
      (
        await call(
          `/organisations/${f.org}/members/${f.other.id}`,
          f.owner,
          "POST",
          { role: "remove" },
        )
      ).status,
    ).toBe(403);
    await pool.query(
      "update public.memberships set role='manager' where organisation_id=$1 and user_id=$2",
      [f.org, f.target.id],
    );
    expect((await respond(f, r, "accept")).status).toBe(200);
    expect((await roles(f)).find((m) => m.user_id === f.target.id)!.role).toBe(
      "manager",
    );
    expect(
      await rows(pool, "select 1 from auth.sessions where user_id=$1", [
        f.target.id,
      ]),
    ).toHaveLength(1);
  });
  it("keeps cancellation and decline idempotent and does not allow old links to accept a replacement request", async () => {
    const f = await fixture(),
      before = await roles(f),
      a = (await propose(f)).data;
    for (let i = 0; i < 2; i++)
      expect((await respond(f, a, "decline")).status).toBe(200);
    const b = (await propose(f)).data;
    expect(b.id).not.toBe(a.id);
    expect((await respond(f, a, "accept")).status).toBe(409);
    for (let i = 0; i < 2; i++)
      expect((await respond(f, b, "cancel", f.owner)).status).toBe(200);
    expect((await respond(f, b, "accept")).status).toBe(409);
    expect(await roles(f)).toEqual(before);
    expect((await respond(f, b, "cancel", f.other)).status).toBe(403);
  });
  it("invalidates consent after a role round-trip or leave/rejoin instead of accepting matching role text", async () => {
    for (const kind of ["role", "rejoin"]) {
      const f = await fixture(),
        r = (await propose(f)).data;
      if (kind === "role")
        await pool.query(
          "update public.memberships set role='manager' where organisation_id=$1 and user_id=$2;",
          [f.org, f.target.id],
        );
      else
        await pool.query(
          "delete from public.memberships where organisation_id=$1 and user_id=$2",
          [f.org, f.target.id],
        );
      if (kind === "role")
        await pool.query(
          "update public.memberships set role='finance' where organisation_id=$1 and user_id=$2",
          [f.org, f.target.id],
        );
      else
        await pool.query(
          "insert into public.memberships(organisation_id,user_id,role) values($1,$2,'finance')",
          [f.org, f.target.id],
        );
      expect((await respond(f, r, "accept")).status).toBe(409);
      await maintainOwnership();
      expect(
        (await one(
          pool,
          "select status from private.ownership_requests where id=$1",
          [r.id],
        ))!.status,
      ).toBe("revoked");
      expect(
        await ownershipContext(pool, await event(f, "requested"), f.target.id),
      ).toBeNull();
    }
  });
  it("expires pending handovers and suppresses a claimed action email after cancellation", async () => {
    const f = await fixture(),
      r = (await propose(f)).data,
      e = await event(f, "requested");
    let d: any;
    for (let i = 0; i < 30; i++) {
      await processEvents();
      d = await one(
        pool,
        "select d.* from private.deliveries d join public.notifications n on n.id=d.notification_id where n.event_id=$1 and d.user_id=$2 and d.channel='email'",
        [e.id, f.target.id],
      );
      if (d) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(d).toBeTruthy();
    const token = randomUUID();
    await pool.query(
      "update private.deliveries set status='sending',attempts=1,claim_token=$2,claimed_at=now(),lease_expires_at=now()+interval '60 seconds',smtp_started_at=null where id=$1",
      [d.id, token],
    );
    expect((await respond(f, r, "cancel", f.owner)).status).toBe(200);
    const send = vi.fn(async () => ({ messageId: "must-not-send" }));
    await deliverClaimedEmail(
      { id: d.id, claim_token: token, attempts: 1 },
      send,
    );
    expect(send).not.toHaveBeenCalled();
    expect(
      (await one(pool, "select status from private.deliveries where id=$1", [
        d.id,
      ]))!.status,
    ).toBe("suppressed");
    const next = (await propose(f)).data;
    await pool.query(
      "update private.ownership_requests set created_at=now()-interval '2 days',expires_at=now()-interval '1 second' where id=$1",
      [next.id],
    );
    await maintainOwnership();
    expect(
      (await one(
        pool,
        "select status from private.ownership_requests where id=$1",
        [next.id],
      ))!.status,
    ).toBe("expired");
    expect(await event(f, "expired")).toBeTruthy();
    expect((await respond(f, next, "accept")).status).toBe(409);
  });
  it("rolls back both roles and request status if the accepted event cannot commit", async () => {
    const f = await fixture(),
      r = (await propose(f)).data,
      before = await roles(f),
      name = "qa_ownership_" + randomUUID().replaceAll("-", "");
    await pool.query(
      `alter table private.outbox add constraint ${name} check(not(event_type='organisation.ownership_accepted' and resource_id='${f.org}'::uuid)) not valid`,
    );
    try {
      expect((await respond(f, r, "accept")).status).toBe(500);
      expect(await roles(f)).toEqual(before);
      expect(
        (await one(
          pool,
          "select status from private.ownership_requests where id=$1",
          [r.id],
        ))!.status,
      ).toBe("pending");
      expect(await event(f, "accepted")).toBeUndefined();
    } finally {
      await pool.query(`alter table private.outbox drop constraint ${name}`);
    }
    expect((await respond(f, r, "accept")).status).toBe(200);
  });
  it("serializes competing targets and accept-versus-cancel to one authoritative outcome", async () => {
    const f = await fixture(),
      r = await Promise.all([propose(f), propose(f, f.other)]);
    expect(r.map((x) => x.status).sort()).toEqual([200, 409]);
    const winner = r.find((x) => x.status === 200)!.data;
    const row = await one(
        pool,
        "select target_id from private.ownership_requests where id=$1",
        [winner.id],
      ),
      who = row!.target_id === f.target.id ? f.target : f.other;
    const [accept, cancel] = await Promise.all([
      respond(f, winner, "accept", who),
      respond(f, winner, "cancel", f.owner),
    ]);
    const final = await one(
      pool,
      "select status from private.ownership_requests where id=$1",
      [winner.id],
    );
    if (final!.status === "accepted") {
      expect(accept.status).toBe(200);
      expect(cancel.status).toBe(403);
      expect((await roles(f)).find((m) => m.role === "owner")!.user_id).toBe(
        who.id,
      );
    } else {
      expect(final!.status).toBe("revoked");
      expect(cancel.status).toBe(200);
      expect(accept.status).toBe(409);
      expect((await roles(f)).find((m) => m.role === "owner")!.user_id).toBe(
        f.owner.id,
      );
    }
  });
  it("denies suspended parties and incomplete admin MFA, and invalidates a changed owner revision", async () => {
    const f = await fixture(),
      r = (await propose(f)).data;
    await pool.query("update public.profiles set is_admin=true where id=$1", [
      f.owner.id,
    ]);
    expect((await propose(f)).status).toBe(403);
    await pool.query("update public.profiles set is_admin=false where id=$1", [
      f.owner.id,
    ]);
    await pool.query(
      "update public.profiles set verification_status='suspended' where id=$1",
      [f.target.id],
    );
    expect((await respond(f, r, "accept")).status).toBe(403);
    expect(
      await ownershipContext(pool, await event(f, "requested"), f.owner.id),
    ).toBeNull();
    await maintainOwnership();
    await pool.query(
      "update public.profiles set verification_status='pending' where id=$1",
      [f.target.id],
    );
    expect((await respond(f, r, "accept")).status).toBe(409);
    const next = (await propose(f)).data;
    await pool.query(
      "update public.memberships set role='manager' where organisation_id=$1 and user_id=$2",
      [f.org, f.owner.id],
    );
    await pool.query(
      "update public.memberships set role='owner' where organisation_id=$1 and user_id=$2",
      [f.org, f.owner.id],
    );
    expect((await respond(f, next, "accept")).status).toBe(409);
  });
  it("retains a shared password-attempt budget across route casing without blocking cancellation", async () => {
    const f = await fixture(),
      r = (await propose(f)).data;
    for (let i = 0; i < 4; i++)
      expect((await propose(f, f.target, "wrong-password")).status).toBe(403);
    expect(
      (
        await call(`/ORGANISATIONS/${f.org}/OWNERSHIP/`, f.owner, "POST", {
          target_id: f.target.id,
          password,
        })
      ).status,
    ).toBe(429);
    expect((await respond(f, r, "cancel", f.owner)).status).toBe(200);
    expect((await call("/me", f.owner, "GET")).status).toBe(200);
  });
});
