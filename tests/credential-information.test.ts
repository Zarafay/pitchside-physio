import { localDemoPassword } from "../scripts/lib/local-demo.ts";
import pg from "pg";
import fs from "node:fs";
import { parse } from "dotenv";
import { beforeAll, afterAll, describe, it, expect, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { pool, one, rows, transaction, type DB } from "../apps/api/src/db.ts";
import { authAdmin, createAuthClient } from "../apps/api/src/auth.ts";
import {
  requestInformation,
  respondInformation,
  informationContext,
} from "../apps/api/src/credential-information.ts";
import {
  processEvents,
  deliverEmails,
  deliverClaimedEmail,
} from "../apps/api/src/events.ts";
import { buildAccountExport } from "../apps/api/src/account-export.ts";
import { findLocalCapture } from "../apps/api/src/email-evidence.ts";
import { deleteLocalCaptures } from "./helpers/local-captures.ts";
import { totp } from "./helpers/totp.ts";
import { waitForSharedIPBudget } from "../scripts/test-budget.ts";
const people: Record<string, any> = {},
  users: string[] = [],
  credentials: string[] = [],
  org = randomUUID();
const question =
    "PRIVATE QUESTION: Explain the issuing organisation and validity.",
  response =
    "PRIVATE ANSWER: The qualification was issued by the synthetic QA organisation.";
async function call(path: string, who = "admin", method = "GET", body?: any) {
  const r = await fetch(`http://127.0.0.1:4100/api/v1${path}`, {
    method,
    headers: {
      "Content-Type": "application/json",
      ...(people[who] ? { Authorization: `Bearer ${people[who].token}` } : {}),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: r.status, data: await r.json() };
}
async function credential(
  db: DB = pool,
  owner = people.subject.id,
  status = "pending",
  extra = "",
) {
  const c = (await one(
    db,
    `insert into public.credentials(user_id,kind,label,status,expires_at) values($1,'qualification',$2,$3,'2035-01-01') returning *`,
    [owner, `Information QA ${extra} ${randomUUID()}`, status],
  ))!;
  if (db === pool) credentials.push(c.id);
  return c;
}
async function ask(c: any, who = "admin") {
  return call(`/admin/credentials/${c.id}/information`, who, "POST", {
    version: c.review_version,
    question,
  });
}
async function answer(c: any, i: any, who = "subject", extra = {}) {
  return call(`/credentials/${c.id}/information/${i.id}/respond`, who, "POST", {
    response,
    ...extra,
  });
}
async function current(id: string) {
  return (await one(pool, "select * from public.credentials where id=$1", [
    id,
  ]))!;
}
async function event(id: string, type: string) {
  return (await one(
    pool,
    "select * from private.outbox where resource_id=$1 and event_type=$2 order by created_at desc limit 1",
    [id, type],
  ))!;
}
async function local(fn: (db: DB, c: any) => Promise<void>) {
  const db = await pool.connect();
  await db.query("begin");
  try {
    await fn(db, await credential(db));
  } finally {
    await db.query("rollback");
    db.release();
  }
}
beforeAll(() => waitForSharedIPBudget({ api: 220, auth: 10, mfa: 5 }), 65000);
beforeAll(async () => {
  for (const name of ["admin", "subject", "other", "club"]) {
    const email = `information-${name}-${randomUUID()}@example.test`,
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
      "insert into public.profiles(id,email,full_name,is_admin,is_practitioner,verification_status) values($1,$2,$3,$4,$5,'pending')",
      [
        id,
        email,
        `Information QA ${name}`,
        name === "admin",
        ["subject", "other"].includes(name),
      ],
    );
    const client = createAuthClient(),
      l = await client.auth.signInWithPassword({ email, password });
    expect(l.error).toBeNull();
    let token = l.data.session!.access_token;
    if (name === "admin") {
      people.password = { id, email, token };
      const f = await client.auth.mfa.enroll({
        factorType: "totp",
        friendlyName: "Information QA",
      });
      expect(f.error).toBeNull();
      const v = await client.auth.mfa.challengeAndVerify({
        factorId: f.data!.id,
        code: totp(f.data!.totp.secret),
      });
      expect(v.error).toBeNull();
      token = v.data!.access_token;
    }
    people[name] = { id, email, token };
  }
  await pool.query(
    "insert into public.organisations(id,name,county) values($1,'Information QA club','Dublin')",
    [org],
  );
  await pool.query(
    "insert into public.memberships(organisation_id,user_id,role) values($1,$2,'owner')",
    [org, people.club.id],
  );
}, 30000);
afterAll(async () => {
  const captures = new Set<string>();
  await transaction(async (db) => {
    const ids = (
      await rows(
        db,
        "select id from private.outbox where actor_id=any($1::uuid[]) or resource_id=any($2::uuid[]) for update",
        [users, credentials],
      )
    ).map((e) => e.id);
    for (const d of await rows(
      db,
      "select d.* from private.deliveries d join public.notifications n on n.id=d.notification_id where n.event_id=any($1::uuid[]) and d.smtp_message_id is not null",
      [ids],
    )) {
      const e = await findLocalCapture(d);
      if (e.outcome === "matched") captures.add(e.capture_id);
    }
    await db.query(
      "delete from private.deliveries where notification_id in(select id from public.notifications where event_id=any($1::uuid[]))",
      [ids],
    );
    await db.query(
      "delete from public.notifications where event_id=any($1::uuid[])",
      [ids],
    );
    await db.query("delete from private.outbox where id=any($1::uuid[])", [
      ids,
    ]);
    await db.query(
      "delete from private.audit where actor_id=any($1::uuid[]) or resource_id=any($2::uuid[])",
      [users, credentials],
    );
    await db.query(
      "delete from public.credentials where user_id=any($1::uuid[])",
      [users],
    );
    await db.query("delete from public.memberships where organisation_id=$1", [
      org,
    ]);
    await db.query("delete from public.organisations where id=$1", [org]);
    await db.query("delete from public.profiles where id=any($1::uuid[])", [
      users,
    ]);
  });
  for (const id of users)
    expect((await authAdmin.auth.admin.deleteUser(id)).error).toBeNull();
  await deleteLocalCaptures(captures);
  await pool.end();
}, 30000);

describe("private credential information lifecycle", () => {
  it("requires current MFA admin and denies guest, other practitioner, owner, manager and finance roles", async () => {
    const c = await credential();
    for (const who of ["guest", "password", "subject", "other"])
      expect((await ask(c, who)).status).toBe(who === "guest" ? 401 : 403);
    const i = (await ask(c)).data;
    for (const role of ["owner", "manager", "finance"]) {
      await pool.query(
        "update public.memberships set role=$2 where organisation_id=$1",
        [org, role],
      );
      expect((await ask(c, "club")).status).toBe(403);
      expect(
        (await call(`/credentials/${c.id}/information`, "club")).status,
      ).toBe(404);
      expect((await answer(c, i, "club")).status).toBe(403);
    }
    expect(
      (await call(`/credentials/${c.id}/information`, "other")).status,
    ).toBe(404);
    expect((await answer(c, i, "other")).status).toBe(404);
    expect(
      (await call(`/credentials/${c.id}/information`, "password")).status,
    ).toBe(403);
    expect(
      (await call(`/credentials/${c.id}/information`, "guest")).status,
    ).toBe(401);
  });
  it("records request, own response, final decision and private history without autoapproval", async () => {
    const c = await credential(),
      before = (await one(
        pool,
        "select verification_status from public.profiles where id=$1",
        [people.subject.id],
      ))!.verification_status;
    const asked = await ask(c);
    expect(asked.status).toBe(200);
    const i = asked.data;
    expect((await current(c.id)).status).toBe("needs_information");
    const own = await call("/credentials", "subject");
    expect(
      own.data.find((x: any) => x.id === c.id).information_request.question,
    ).toBe(question);
    const queue = await call(
      `/admin/credentials?filter=needs_information&q=${encodeURIComponent(c.label)}`,
    );
    expect(queue.data.items).toHaveLength(1);
    expect(
      (
        await call(`/admin/credentials/${c.id}`, "admin", "POST", {
          status: "approved",
          note: "Checked evidence",
          version: i.review_version,
        })
      ).status,
    ).toBe(409);
    expect((await answer(c, i)).status).toBe(200);
    expect((await current(c.id)).status).toBe("pending");
    expect(
      (await one(
        pool,
        "select verification_status from public.profiles where id=$1",
        [people.subject.id],
      ))!.verification_status,
    ).toBe(before);
    expect(
      (
        await call(`/admin/credentials/${c.id}`, "admin", "POST", {
          status: "approved",
          note: "Checked evidence",
          version: i.review_version,
        })
      ).status,
    ).toBe(409);
    expect(
      (
        await call(`/admin/credentials/${c.id}`, "admin", "POST", {
          status: "approved",
          note: "Final synthetic review accepted",
          version: (await current(c.id)).review_version,
        })
      ).status,
    ).toBe(200);
    const h = await call(`/credentials/${c.id}/information`, "subject");
    expect(h.data.items[0]).toMatchObject({
      question,
      response,
      outcome: "approved",
      decision_note: "Final synthetic review accepted",
    });
    expect((await current(c.id)).status).toBe("approved");
  });
  it("serializes simultaneous requests and duplicate replies without duplicate outbox events", async () => {
    const c = await credential();
    const result = await Promise.all([ask(c), ask(c)]);
    expect(result.map((r) => r.status).sort()).toEqual([200, 409]);
    const i = result.find((r) => r.status === 200)!.data;
    const replies = await Promise.all([answer(c, i), answer(c, i)]);
    expect(replies.map((r) => r.status)).toEqual([200, 200]);
    expect(
      (
        await rows(
          pool,
          "select event_type from private.outbox where resource_id=$1",
          [c.id],
        )
      )
        .map((e) => e.event_type)
        .sort(),
    ).toEqual(["verification.more_information", "verification.resubmitted"]);
    expect(
      (
        await answer(c, i, "subject", {
          response: "A different attempted response",
        })
      ).status,
    ).toBe(409);
  });
  it("keeps prior exchanges when a reviewer follows up and rejects outstanding requests explicitly", async () => {
    const c = await credential(),
      i = (await ask(c)).data;
    await answer(c, i);
    const next = await ask(await current(c.id));
    expect(next.status).toBe(200);
    expect(
      (
        await answer(c, i, "subject", {
          response: "Old request changed answer",
        })
      ).status,
    ).toBe(409);
    expect(
      (
        await call(`/admin/credentials/${c.id}`, "admin", "POST", {
          status: "rejected",
          note: "Replacement is required",
          version: next.data.review_version,
        })
      ).status,
    ).toBe(200);
    expect((await answer(c, next.data)).status).toBe(409);
    const history = (await call(`/credentials/${c.id}/information`)).data.items;
    expect(history.map((x: any) => x.outcome)).toEqual([
      "rejected",
      "follow_up",
    ]);
    expect(
      await informationContext(
        pool,
        await event(c.id, "verification.more_information"),
        people.subject.id,
      ),
    ).toBeNull();
  });
  it("accepts only own same-kind replacement and still requires independent scan and expiry approval", async () => {
    const c = await credential(),
      i = (await ask(c)).data,
      foreign = await credential(pool, people.other.id),
      wrong = await credential();
    await pool.query(
      "update public.credentials set kind='insurance' where id=$1",
      [wrong.id],
    );
    for (const id of [c.id, foreign.id, wrong.id, randomUUID()])
      expect(
        (await answer(c, i, "subject", { replacement_id: id })).status,
      ).toBe(400);
    const replacement = await credential();
    await pool.query(
      "update public.credentials set storage_path='QUARANTINED_INFORMATION_QA' where id=$1",
      [replacement.id],
    );
    expect(
      (await answer(c, i, "subject", { replacement_id: replacement.id }))
        .status,
    ).toBe(200);
    expect((await current(replacement.id)).status).toBe("pending");
    expect(
      (
        await call(`/admin/credentials/${replacement.id}`, "admin", "POST", {
          status: "approved",
          note: "Must not bypass scan",
        })
      ).status,
    ).toBe(409);
    await pool.query(
      "update public.credentials set storage_path=null,expires_at='2000-01-01' where id=$1",
      [replacement.id],
    );
    expect(
      (
        await call(`/admin/credentials/${replacement.id}`, "admin", "POST", {
          status: "approved",
          note: "Must not bypass expiry",
        })
      ).status,
    ).toBe(400);
  });
  it("rejects empty, oversized, malformed and approved-document information requests", async () => {
    const c = await credential();
    for (const body of [
      { version: 1, question: "short" },
      { version: 1, question: " ".repeat(20) },
      { version: 1, question: "x".repeat(2001) },
      { question },
      { version: 1, question, unexpected: true },
    ])
      expect(
        (
          await call(
            `/admin/credentials/${c.id}/information`,
            "admin",
            "POST",
            body,
          )
        ).status,
      ).toBe(400);
    expect(
      (await ask(await credential(pool, people.subject.id, "approved"))).status,
    ).toBe(409);
    expect(
      (await ask(await credential(pool, people.subject.id, "expired"))).status,
    ).toBe(409);
    expect(
      (await call(`/credentials/${c.id}/information?page=0`, "subject")).status,
    ).toBe(400);
  });
  it("rolls back the review, history and version if outbox persistence fails", () =>
    local(async (db, c) => {
      await db.query(
        `alter table private.outbox add constraint qa_information_failure check(resource_id<>'${c.id}'::uuid) not valid`,
      );
      await db.query("savepoint attempt");
      await expect(
        requestInformation(db, c.id, people.admin.id, 1, question),
      ).rejects.toThrow();
      await db.query("rollback to savepoint attempt");
      expect(
        await one(
          db,
          "select status,review_version from public.credentials where id=$1",
          [c.id],
        ),
      ).toEqual({ status: "pending", review_version: 1 });
      expect(
        await one(
          db,
          "select 1 from private.credential_information where credential_id=$1",
          [c.id],
        ),
      ).toBeUndefined();
    }));
  it("rechecks exact request generation, owner, admin status and closure before delivery", () =>
    local(async (db, c) => {
      const i = await requestInformation(
          db,
          c.id,
          people.admin.id,
          1,
          question,
        ),
        e = (await one(
          db,
          "select * from private.outbox where resource_id=$1",
          [c.id],
        ))!;
      expect((await informationContext(db, e, people.subject.id))?.href).toBe(
        "/profile?section=credentials",
      );
      expect(await informationContext(db, e, people.other.id)).toBeNull();
      expect(
        await informationContext(
          db,
          { ...e, metadata: { information_id: "invalid" } },
          people.subject.id,
        ),
      ).toBeNull();
      await respondInformation(
        db,
        c.id,
        i.id,
        people.subject.id,
        response,
        null,
      );
      expect(await informationContext(db, e, people.subject.id)).toBeNull();
      const replied = (await one(
        db,
        "select * from private.outbox where resource_id=$1 and event_type='verification.resubmitted'",
        [c.id],
      ))!;
      expect(
        (await informationContext(db, replied, people.admin.id))?.href,
      ).toContain("/verification");
      await db.query("update public.profiles set is_admin=false where id=$1", [
        people.admin.id,
      ]);
      expect(await informationContext(db, replied, people.admin.id)).toBeNull();
      await db.query(
        "update public.profiles set account_state='closing' where id=$1",
        [people.subject.id],
      );
      expect(
        await informationContext(db, replied, people.subject.id),
      ).toBeNull();
    }));
  it("guards closing-account writes at the restricted database role and removes history with credentials", async () => {
    const c = await credential();
    await ask(c);
    const runtime = new pg.Pool({
      connectionString: parse(fs.readFileSync(".env.local")).DATABASE_URL,
    });
    try {
      await pool.query(
        "update public.profiles set account_state='closing' where id=$1",
        [people.subject.id],
      );
      await expect(
        runtime.query(
          "update private.credential_information set response='Late response',responded_at=now() where credential_id=$1",
          [c.id],
        ),
      ).rejects.toMatchObject({ code: "23514" });
      await pool.query("delete from public.credentials where id=$1", [c.id]);
      expect(
        await one(
          pool,
          "select 1 from private.credential_information where credential_id=$1",
          [c.id],
        ),
      ).toBeUndefined();
    } finally {
      await pool.query(
        "update public.profiles set account_state='active' where id=$1",
        [people.subject.id],
      );
      await runtime.end();
    }
  });
  it("keeps the private table inaccessible to direct authenticated and anonymous database clients", () =>
    local(async (db) => {
      for (const role of ["anon", "authenticated"]) {
        await db.query("savepoint privacy");
        await db.query(`set local role ${role}`);
        await expect(
          db.query("select * from private.credential_information"),
        ).rejects.toMatchObject({ code: "42501" });
        await db.query("rollback to savepoint privacy");
      }
    }));
  it("includes only own review correspondence in account exports", () =>
    local(async (db, c) => {
      const i = await requestInformation(
        db,
        c.id,
        people.admin.id,
        1,
        question,
      );
      await respondInformation(
        db,
        c.id,
        i.id,
        people.subject.id,
        response,
        null,
      );
      const own = JSON.parse(
          (await buildAccountExport(db, people.subject.id)).payload,
        ),
        other = JSON.parse(
          (await buildAccountExport(db, people.other.id)).payload,
        );
      expect(
        own.sections.credential_information.find((r: any) => r.id === i.id),
      ).toMatchObject({ question, response });
      expect(JSON.stringify(other)).not.toContain(question);
      expect(JSON.stringify(own.sections.credential_information)).not.toContain(
        "requested_by",
      );
    }));
  it("paginates history without dropping tied timestamps", async () => {
    const c = await credential();
    await pool.query(
      "insert into private.credential_information(credential_id,user_id,requested_by,question,requested_version,closed_at,outcome,created_at) select $1,$2,$3,'Historical QA request '||n,1,now(),'follow_up','2020-01-01'::timestamptz from generate_series(1,51)n",
      [c.id, people.subject.id, people.admin.id],
    );
    const ids = [];
    for (const page of [1, 2, 3]) {
      const h = await call(
        `/credentials/${c.id}/information?page=${page}`,
        "subject",
      );
      expect(h.status).toBe(200);
      expect(h.data.items.length).toBe(page < 3 ? 26 : 1);
      ids.push(...h.data.items.slice(0, 25).map((i: any) => i.id));
    }
    expect(new Set(ids).size).toBe(51);
  });
  it("suppresses an already claimed information email after the practitioner responds", async () => {
    const c = await credential(),
      i = (await ask(c)).data,
      e = await event(c.id, "verification.more_information");
    let d: any;
    await transaction(async (db) => {
      await db.query(
        "update private.outbox set processed_at=now() where id=$1",
        [e.id],
      );
      const n = (await one(
        db,
        "insert into public.notifications(event_id,user_id,title,body,href,category) values($1,$2,'Information request','Review information','/profile','SERVICE') on conflict(event_id,user_id) do update set event_id=excluded.event_id returning id",
        [e.id, people.subject.id],
      ))!;
      d = await one(
        db,
        "insert into private.deliveries(notification_id,user_id,channel,status,attempts,claim_token,claimed_at,lease_expires_at) values($1,$2,'email','sending',1,$3,now(),now()+interval '60 seconds') on conflict(notification_id,channel,delivery_role) do update set status='sending',attempts=1,claim_token=excluded.claim_token,claimed_at=now(),lease_expires_at=excluded.lease_expires_at returning *",
        [n.id, people.subject.id, randomUUID()],
      );
    });
    await answer(c, i);
    const send = vi.fn();
    await deliverClaimedEmail(d, send);
    expect(send).not.toHaveBeenCalled();
    expect(
      (await one(pool, "select status from private.deliveries where id=$1", [
        d.id,
      ]))!.status,
    ).toBe("suppressed");
  });
  it("delivers request and response notices through inbox and local SMTP without private explanation", async () => {
    const c = await credential(),
      i = (await ask(c)).data;
    async function delivered(type: string, who: string) {
      const e = await event(c.id, type);
      let d: any;
      for (let n = 0; n < 30; n++) {
        await processEvents();
        await deliverEmails();
        d = await one(
          pool,
          "select d.*,n.body,n.href from private.deliveries d join public.notifications n on n.id=d.notification_id where n.event_id=$1 and d.user_id=$2 and d.channel='email'",
          [e.id, people[who].id],
        );
        if (d?.status === "accepted") break;
      }
      expect(d?.status).toBe("accepted");
      expect(d.body).not.toContain("PRIVATE");
      expect((await findLocalCapture(d)).outcome).toBe("matched");
      return d;
    }
    expect(
      (await delivered("verification.more_information", "subject")).href,
    ).toBe("/profile?section=credentials");
    await answer(c, i);
    expect((await delivered("verification.resubmitted", "admin")).href).toBe(
      "/verification?filter=pending",
    );
    expect((await delivered("verification.resubmitted", "subject")).href).toBe(
      "/profile?section=credentials",
    );
    expect(
      JSON.stringify(
        await rows(
          pool,
          "select metadata from private.outbox where resource_id=$1",
          [c.id],
        ),
      ),
    ).not.toContain("PRIVATE");
  }, 30000);
});
