import { localDemoPassword } from "../scripts/lib/local-demo.ts";
import { deleteLocalCaptures } from "./helpers/local-captures.ts";
import { beforeAll, afterAll, describe, it, expect } from "vitest";
import { randomUUID } from "node:crypto";
import { authAdmin, createAuthClient } from "../apps/api/src/auth.ts";
import { pool, one, rows, transaction } from "../apps/api/src/db.ts";
import { waitForSharedIPBudget } from "../scripts/test-budget.ts";
import { processEvents, deliverEmails } from "../apps/api/src/events.ts";
import { findLocalCapture } from "../apps/api/src/email-evidence.ts";
import { lockOrganisation } from "../apps/api/src/organisation-lock.ts";
import { postingOrganisation } from "../apps/api/src/organisation-context.ts";

const people: Record<string, any> = {},
  users: string[] = [],
  orgs: string[] = [],
  jobs: string[] = [];
const job = {
  title: "Organisation context fixture",
  sport: "Other",
  county: "Dublin",
  venue: "Synthetic test ground",
  description: "Synthetic organisation context test fixture",
  starts_at: new Date(Date.now() + 86400000 * 90).toISOString(),
  ends_at: new Date(Date.now() + 86400000 * 90 + 7200000).toISOString(),
  arrival_at: new Date(Date.now() + 86400000 * 90 - 1800000).toISOString(),
};
async function call(path: string, who = "owner", method = "GET", body?: any) {
  const r = await fetch("http://127.0.0.1:4100/api/v1" + path, {
    method,
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${people[who]?.token || ""}`,
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const data = await r.json();
  if (method === "POST" && path === "/jobs" && r.status === 201)
    jobs.push(data.id);
  if (method === "POST" && path === "/organisations" && r.status === 201)
    orgs.push(data.id);
  return { status: r.status, data };
}
beforeAll(() => waitForSharedIPBudget({ api: 150, auth: 15, mfa: 10 }), 65000);
beforeAll(async () => {
  for (const name of [
    "owner",
    "colleague",
    "outsider",
    "capacity",
    "limited",
  ]) {
    const email = `context-${name}-${randomUUID()}@example.test`,
      password = localDemoPassword();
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
      [id, email, `Context QA ${name}`],
    );
    const login = await createAuthClient().auth.signInWithPassword({
      email,
      password,
    });
    expect(login.error).toBeNull();
    people[name] = { id, email, token: login.data.session!.access_token };
  }
}, 30000);
afterAll(async () => {
  const captures = new Set<string>();
  for (const d of await rows(
    pool,
    "select d.* from private.deliveries d left join public.notifications n on n.id=d.notification_id join private.outbox e on e.id=coalesce(d.invitation_event_id,n.event_id) where e.actor_id=any($1::uuid[]) and d.smtp_message_id is not null",
    [users],
  )) {
    const evidence = await findLocalCapture(d);
    if (evidence.outcome === "matched") captures.add(evidence.capture_id);
  }
  await transaction(async (db) => {
    const es = (
      await rows(
        db,
        "select id from private.outbox where actor_id=any($1::uuid[]) or resource_id=any($2::uuid[]) for update",
        [users, [...orgs, ...jobs]],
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
      "delete from private.audit where actor_id=any($1::uuid[]) or resource_id=any($2::uuid[])",
      [users, [...jobs, ...orgs]],
    );
    await db.query("delete from public.jobs where id=any($1::uuid[])", [jobs]);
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
  for (const id of users)
    expect((await authAdmin.auth.admin.deleteUser(id)).error).toBeNull();
  await deleteLocalCaptures(captures);
  await pool.end();
}, 30000);

describe("Explicit organisation posting and membership isolation", () => {
  it("creates multiple teams and returns minimal per-team contexts without an arbitrary default", async () => {
    for (const suffix of ["Alpha", "Beta"]) {
      const r = await call("/organisations", "owner", "POST", {
        name: `Context QA ${suffix}`,
        county: "Dublin",
      });
      expect(r.status, r.data.error).toBe(201);
    }
    await pool.query(
      "insert into public.memberships values($1,$3,'manager'),($2,$3,'finance')",
      [orgs[0], orgs[1], people.colleague.id],
    );
    const contexts = await call("/organisations/contexts", "colleague");
    expect(contexts.data.map((o: any) => [o.id, o.role, o.can_post])).toEqual([
      [orgs[0], "manager", true],
      [orgs[1], "finance", false],
    ]);
    for (const o of contexts.data)
      expect(Object.keys(o).sort()).toEqual([
        "can_post",
        "county",
        "id",
        "name",
        "role",
      ]);
    const me = await call("/me");
    expect(me.data.organisation).toBeNull();
    expect(me.data.organisations).toHaveLength(2);
    expect((await call("/organisations/contexts", "outsider")).data).toEqual(
      [],
    );
    expect((await call("/organisations/contexts", "anonymous")).status).toBe(
      401,
    );
  });
  it("commits a creator-only organisation inbox and captured email with the team route", async () => {
    const events = await rows(
      pool,
      "select id from private.outbox where event_type='organisation.created' and resource_id=any($1::uuid[])",
      [orgs],
    );
    expect(events).toHaveLength(2);
    for (let n = 0; n < 40; n++) {
      await processEvents();
      await deliverEmails();
      const ds = await rows(
        pool,
        "select d.* from private.deliveries d join public.notifications n on n.id=d.notification_id where n.event_id=any($1::uuid[]) and d.channel='email'",
        [events.map((e) => e.id)],
      );
      if (ds.length === 2 && ds.every((d) => d.status === "accepted")) {
        for (const d of ds) {
          expect(d.user_id).toBe(people.owner.id);
          expect((await findLocalCapture(d)).outcome).toBe("matched");
        }
        const notices = await rows(
          pool,
          "select * from public.notifications where event_id=any($1::uuid[])",
          [events.map((e) => e.id)],
        );
        expect(notices).toHaveLength(2);
        for (const n of notices) {
          expect(n.user_id).toBe(people.owner.id);
          expect(n.href).toBe("/organisation");
        }
        return;
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error("Organisation email did not reach local capture");
  });
  it("requires explicit multi-team context and binds each request and payer to that choice", async () => {
    expect((await call("/jobs", "owner", "POST", job)).status).toBe(409);
    for (const organisation_id of [orgs[0], orgs[1], null]) {
      const r = await call("/jobs", "owner", "POST", {
        ...job,
        organisation_id,
      });
      expect(r.status, r.data.error).toBe(201);
      const persisted = await one(
        pool,
        "select organisation_id,owner_id,payer_id from public.jobs where id=$1",
        [r.data.id],
      );
      expect(persisted).toEqual({
        organisation_id,
        owner_id: people.owner.id,
        payer_id: people.owner.id,
      });
    }
    const colleague = await call("/jobs?mine=1", "colleague");
    expect(colleague.data.map((j: any) => j.id)).toContain(jobs[0]);
    expect(colleague.data.map((j: any) => j.id)).not.toContain(jobs[1]);
    expect(colleague.data.map((j: any) => j.id)).not.toContain(jobs[2]);
  });
  it("checks the selected team role and rejects cross-team changes without moving payment responsibility", async () => {
    expect(
      (
        await call("/jobs", "colleague", "POST", {
          ...job,
          organisation_id: orgs[1],
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await call("/jobs", "outsider", "POST", {
          ...job,
          organisation_id: orgs[0],
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await call("/jobs", "owner", "POST", {
          ...job,
          organisation_id: randomUUID(),
        })
      ).status,
    ).toBe(403);
    for (const context of [orgs[0], null])
      expect(
        (
          await call("/jobs", "colleague", "POST", {
            ...job,
            organisation_id: context,
          })
        ).status,
      ).toBe(201);
    expect(
      (
        await call(`/jobs/${jobs[1]}`, "colleague", "PATCH", {
          title: "Unauthorised team update",
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await call(`/jobs/${jobs[0]}`, "owner", "PATCH", {
          organisation_id: orgs[1],
        })
      ).status,
    ).toBe(409);
    expect(
      (
        await call(`/jobs/${jobs[0]}`, "owner", "PATCH", {
          organisation_id: null,
        })
      ).status,
    ).toBe(409);
    const unchanged = await one(
      pool,
      "select organisation_id,payer_id from public.jobs where id=$1",
      [jobs[0]],
    );
    expect(unchanged).toEqual({
      organisation_id: orgs[0],
      payer_id: people.owner.id,
    });
  });
  it("rechecks role after waiting for a concurrent membership revocation", async () => {
    const db = await pool.connect(),
      contender = await pool.connect();
    let posting: Promise<any> | undefined;
    try {
      await db.query("begin");
      await lockOrganisation(db, orgs[0]);
      await db.query(
        "update public.memberships set role='finance' where organisation_id=$1 and user_id=$2",
        [orgs[0], people.colleague.id],
      );
      // Start the actual posting authorization on a second connection while the
      // revocation owns the shared org lock. Commit first; it must see finance.
      await contender.query("begin");
      const pid = (await one(contender, "select pg_backend_pid() as pid"))!.pid;
      posting = postingOrganisation(
        contender,
        people.colleague.id,
        orgs[0],
      ).then(
        () => ({ allowed: true }),
        (e) => ({ allowed: false, message: e.message }),
      );
      let blocked = false;
      for (let attempt = 0; attempt < 40; attempt++) {
        blocked = (await one(
          db,
          "select cardinality(pg_blocking_pids($1))>0 as blocked",
          [pid],
        ))!.blocked;
        if (blocked) break;
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      expect(blocked).toBe(true);
      await db.query("commit");
      expect(await posting).toMatchObject({
        allowed: false,
        message:
          "Current owner or manager access is required to post for this organisation.",
      });
    } finally {
      await db.query("rollback");
      db.release();
      if (posting) await posting;
      await contender.query("rollback");
      contender.release();
    }
  });
  it("preserves single-team legacy clients and explicit personal choice", async () => {
    let r = await call("/jobs", "outsider", "POST", job);
    expect(r.status).toBe(201);
    expect(
      (await one(pool, "select organisation_id from public.jobs where id=$1", [
        r.data.id,
      ]))!.organisation_id,
    ).toBeNull();
    await pool.query("insert into public.memberships values($1,$2,'manager')", [
      orgs[1],
      people.outsider.id,
    ]);
    expect((await call("/me", "outsider")).data.organisation.id).toBe(orgs[1]);
    r = await call("/jobs", "outsider", "POST", job);
    expect(r.status).toBe(201);
    expect(
      (await one(pool, "select organisation_id from public.jobs where id=$1", [
        r.data.id,
      ]))!.organisation_id,
    ).toBe(orgs[1]);
    r = await call("/jobs", "outsider", "POST", {
      ...job,
      organisation_id: null,
    });
    expect(r.status).toBe(201);
    expect(
      (await one(pool, "select organisation_id from public.jobs where id=$1", [
        r.data.id,
      ]))!.organisation_id,
    ).toBeNull();
  });
  it("saves team cover without an end or description, then accepts a confirmed finish", async () => {
    const result = await call("/jobs", "owner", "POST", {
      ...job,
      organisation_id: orgs[0],
      ends_at: null,
      description: undefined,
      duties: ["Taping"],
      venue_latitude: 53.33,
      venue_longitude: -6.22,
    });
    expect(result.status, result.data.error).toBe(201);
    const path = "/jobs/" + result.data.id;
    const saved = (await call(path)).data;
    expect(saved).toMatchObject({
      organisation_id: orgs[0],
      description: "",
      duties: ["Taping"],
      end_estimated: true,
      ends_at: new Date(Date.parse(job.starts_at) + 3 * 3600000).toISOString(),
      arrival_at: job.arrival_at,
      venue_latitude: 53.33,
      venue_longitude: -6.22,
    });
    const edit = await call(path, "owner", "PATCH", { description: "" });
    expect(edit.data.end_estimated).toBe(true);
    const confirmed = await call(path, "owner", "PATCH", {
      ends_at: job.ends_at,
    });
    expect(confirmed.data).toMatchObject({
      ends_at: job.ends_at,
      end_estimated: false,
    });
    expect(
      (
        await call("/venues/search", "anonymous", "POST", {
          venue: "Public stadium",
          county: "Dublin",
        })
      ).status,
    ).toBe(401);
  });
  it("serializes concurrent team creation at the account membership limit", async () => {
    for (let i = 0; i < 19; i++) {
      const o = await one(
        pool,
        "insert into public.organisations(name,county) values($1,'Dublin') returning id",
        [`Capacity QA ${i}`],
      );
      orgs.push(o.id);
      await pool.query(
        "insert into public.memberships values($1,$2,'finance')",
        [o.id, people.capacity.id],
      );
    }
    const result = await Promise.all(
      ["A", "B"].map((s) =>
        call("/organisations", "capacity", "POST", {
          name: `Capacity final ${s}`,
          county: "Dublin",
        }),
      ),
    );
    expect(result.map((r) => r.status).sort()).toEqual([201, 409]);
    expect(
      await rows(pool, "select 1 from public.memberships where user_id=$1", [
        people.capacity.id,
      ]),
    ).toHaveLength(20);
    expect((await call("/organisations", "capacity")).data.can_create).toBe(
      false,
    );
    expect(
      await rows(
        pool,
        "select 1 from private.outbox where actor_id=$1 and event_type='organisation.created'",
        [people.capacity.id],
      ),
    ).toHaveLength(1);
  });
  it("limits account creation attempts across route casing while keeping team reads available", async () => {
    for (let i = 0; i < 5; i++)
      expect((await call("/organisations", "limited", "POST", {})).status).toBe(
        400,
      );
    expect((await call("/ORGANISATIONS/", "limited", "POST", {})).status).toBe(
      429,
    );
    expect((await call("/organisations/contexts", "limited")).status).toBe(200);
    expect(
      await rows(pool, "select 1 from public.memberships where user_id=$1", [
        people.limited.id,
      ]),
    ).toHaveLength(0);
  });
});
