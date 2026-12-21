import { afterAll, expect, it } from "vitest";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import type pg from "pg";
import { one, pool } from "../apps/api/src/db.ts";
import { maintainGuestAccess } from "../apps/api/src/guest-support-maintenance.ts";
import { guestSession } from "../apps/api/src/guest-support-access.ts";
import { runtimePool } from "./helpers/runtime-pool.ts";

const runtime = runtimePool();
const hash = (s: string) => createHash("sha256").update(s).digest("hex");
afterAll(async () => {
  await runtime.end();
  await pool.end();
});
async function isolated(fn: (db: pg.PoolClient) => Promise<void>) {
  const db = await runtime.connect();
  try {
    await db.query("begin");
    await db.query("set local statement_timeout='5s'");
    await fn(db);
  } finally {
    await db.query("rollback");
    db.release();
  }
}
async function contact(db: pg.PoolClient) {
  const id = randomUUID();
  await db.query(
    `insert into private.support_contacts(id,request_id,request_hash,event_id,name,email,topic,message,consent_version)
    values($1,$2,repeat('a',64),$3,'Maintenance QA','maintenance@example.test','other','Synthetic maintenance enquiry','test')`,
    [id, randomUUID(), randomUUID()],
  );
  await db.query(
    "insert into private.support_cases(id,contact_id) values($1,$1)",
    [id],
  );
  return id;
}
async function proof(
  db: pg.PoolClient,
  ref: string | null,
  status = "accepted",
) {
  return (await one(
    db,
    `insert into private.guest_support_challenges(request_id,request_hash,contact_id,consent_version,created_at,expires_at,mail_status,verified_at)
    values($1,repeat('a',64),$2,'test',now()-interval '60 days',now()-interval '59 days',$3,case when $2::uuid is null then null else now()-interval '60 days' end) returning *`,
    [randomUUID(), ref, status],
  ))!;
}
async function session(db: pg.PoolClient, q: string, age: string) {
  const secret = randomBytes(32).toString("hex");
  const row = await one(
    db,
    `insert into private.guest_support_sessions(challenge_id,secret_hash,created_at,expires_at)
    values($1,$2,now()-interval '60 days',now()+$3::interval) returning *`,
    [q, hash(secret), age],
  );
  return { ...row, secret };
}

it("retires only expired credentials beyond grace, preserving active access and message attribution", () =>
  isolated(async (db) => {
    const ref = await contact(db),
      expired = await proof(db, ref),
      active = await proof(db, ref),
      grace = await proof(db, ref);
    const old = await session(db, expired.id, "-2 days"),
      live = await session(db, active.id, "30 minutes"),
      recent = await session(db, grace.id, "-30 minutes");
    await db.query(
      "insert into private.guest_support_preferences(contact_id,proof_id) values($1,$2)",
      [ref, expired.id],
    );
    const message = randomUUID();
    await db.query(
      `insert into private.guest_support_messages(id,case_id,author_kind,guest_session_id,request_id,body,request_hash,event_id)
    values($1,$2,'guest',$3,$4,'Preserved guest reply',repeat('a',64),$5)`,
      [message, ref, old.id, randomUUID(), randomUUID()],
    );
    const r = await maintainGuestAccess(db);
    expect(r.sessions_retired).toBe(1);
    expect(
      await one(
        db,
        "select secret_hash,retired_at from private.guest_support_sessions where id=$1",
        [old.id],
      ),
    ).toMatchObject({ secret_hash: null, retired_at: expect.any(Date) });
    for (const s of [live, recent])
      expect(
        (await one(
          db,
          "select secret_hash from private.guest_support_sessions where id=$1",
          [s.id],
        ))!.secret_hash,
      ).toBe(hash(s.secret));
    expect(
      (await guestSession(db, { reference: ref, session_secret: live.secret }))
        .id,
    ).toBe(live.id);
    await expect(
      guestSession(db, { reference: ref, session_secret: old.secret }),
    ).rejects.toMatchObject({ status: 401 });
    expect(
      await one(
        db,
        "select body,guest_session_id from private.guest_support_messages where id=$1",
        [message],
      ),
    ).toEqual({ body: "Preserved guest reply", guest_session_id: old.id });
    expect(
      (await one(
        db,
        "select proof_id from private.guest_support_preferences where contact_id=$1",
        [ref],
      ))!.proof_id,
    ).toBe(expired.id);
    expect((await maintainGuestAccess(db)).sessions_retired).toBe(0);
  }));

it("purges settled snapshots but holds unresolved, active and recently reconciled delivery evidence", () =>
  isolated(async (db) => {
    const ref = await contact(db);
    const cases = [
      { status: "accepted", purge: true },
      { status: "suppressed", purge: true },
      { status: "ambiguous", purge: false },
      { status: "failed", purge: false },
      { status: "ambiguous", closed: "-40 days", purge: true },
      { status: "failed", closed: "-1 day", purge: false },
      { status: "accepted", reconciled: "-1 day", purge: false },
      { status: "sending", purge: false },
    ];
    const ids: any[] = [];
    for (const c of cases) {
      const q = await proof(db, ref, c.status);
      await db.query(
        `update private.guest_support_challenges set smtp_message_id='synthetic-code',smtp_content_hash=repeat('b',64),send_started_at=now()-interval '60 days',
      ops_closed_at=case when $2::text is null then null else now()+$2::interval end,
      ops_reconciled_at=case when $3::text is null then null else now()+$3::interval end where id=$1`,
        [q.id, c.closed ?? null, c.reconciled ?? null],
      );
      const d = await one(
        db,
        `insert into private.guest_support_deliveries(case_id,event_id,purpose,preference_version,proof_id,status,created_at,expires_at,smtp_started_at,smtp_message_id,smtp_recipient,smtp_content_hash,ops_closed_at,ops_reconciled_at)
      values($1,$2,'status',1,$3,$4,now()-interval '60 days',now()-interval '59 days',now()-interval '60 days','synthetic-update','maintenance@example.test',repeat('b',64),
      case when $5::text is null then null else now()+$5::interval end,case when $6::text is null then null else now()+$6::interval end) returning id`,
        [
          ref,
          randomUUID(),
          q.id,
          c.status,
          c.closed ?? null,
          c.reconciled ?? null,
        ],
      );
      ids.push({ ...c, q: q.id, d: d!.id });
    }
    const r = await maintainGuestAccess(db);
    expect(r).toMatchObject({
      code_snapshots_removed: 3,
      update_snapshots_removed: 3,
    });
    for (const x of ids) {
      const q = await one(
        db,
        "select smtp_message_id,snapshot_removed_at,verified_at from private.guest_support_challenges where id=$1",
        [x.q],
      );
      const d = await one(
        db,
        "select smtp_recipient,snapshot_removed_at,status from private.guest_support_deliveries where id=$1",
        [x.d],
      );
      expect(q!.smtp_message_id).toBe(x.purge ? null : "synthetic-code");
      expect(d!.smtp_recipient).toBe(
        x.purge ? null : "maintenance@example.test",
      );
      expect(!!q!.snapshot_removed_at).toBe(x.purge);
      expect(!!d!.snapshot_removed_at).toBe(x.purge);
      expect(q!.verified_at).not.toBeNull();
      expect(d!.status).toBe(x.status);
    }
    expect(await maintainGuestAccess(db)).toMatchObject({
      code_snapshots_removed: 0,
      update_snapshots_removed: 0,
    });
  }));

it("bounds decoy cleanup to 100 and preserves real contact proofs and unexpired decoys", () =>
  isolated(async (db) => {
    const ref = await contact(db),
      real = await proof(db, ref, "suppressed");
    await db.query(`insert into private.guest_support_challenges(request_id,request_hash,consent_version,created_at,expires_at,mail_status)
    select gen_random_uuid(),repeat('a',64),'test',now()-interval '20 days',now()-interval '19 days','suppressed' from generate_series(1,101)`);
    const fresh = await one(
      db,
      `insert into private.guest_support_challenges(request_id,request_hash,consent_version,expires_at,mail_status)
    values($1,repeat('a',64),'test',now()+interval '10 minutes','suppressed') returning id`,
      [randomUUID()],
    );
    expect((await maintainGuestAccess(db)).unknown_requests_removed).toBe(100);
    expect((await maintainGuestAccess(db)).unknown_requests_removed).toBe(1);
    expect((await maintainGuestAccess(db)).unknown_requests_removed).toBe(0);
    for (const id of [real.id, fresh!.id])
      expect(
        await one(
          db,
          "select id from private.guest_support_challenges where id=$1",
          [id],
        ),
      ).toBeTruthy();
  }));

it("does not grant unrestricted retirement, deletion or policy changes to the runtime", async () => {
  for (const sql of [
    "delete from private.guest_support_sessions where false",
    "delete from private.guest_support_challenges where false",
    "update private.guest_support_sessions set retired_at=now(),secret_hash=null where false",
    "update private.guest_maintenance_policy set snapshot_days=7 where false",
    "update private.guest_support_deliveries set snapshot_removed_at=null where false",
  ])
    await expect(runtime.query(sql)).rejects.toMatchObject({ code: "42501" });
  for (const role of ["anon", "authenticated"]) {
    expect(
      (await one(
        pool,
        "select has_function_privilege($1,'private.maintain_guest_access()','EXECUTE') allowed",
        [role],
      ))!.allowed,
    ).toBe(false);
    expect(
      (await one(
        pool,
        "select has_table_privilege($1,'private.guest_maintenance_policy','SELECT') allowed",
        [role],
      ))!.allowed,
    ).toBe(false);
  }
});

it("a competing sweep skips without claiming completion or changing counters", async () => {
  const holder = await pool.connect();
  try {
    await holder.query("begin");
    await holder.query(
      "select pg_advisory_xact_lock(hashtextextended('guest-technical-maintenance:v1',0))",
    );
    const before = await one(
      runtime,
      "select * from private.guest_maintenance_policy",
    );
    expect(await maintainGuestAccess(runtime)).toEqual({ skipped: true });
    expect(
      await one(runtime, "select * from private.guest_maintenance_policy"),
    ).toEqual(before);
  } finally {
    await holder.query("rollback");
    holder.release();
  }
});

it("skips locked credentials, retries after unlock and rolls back both redaction and accounting", async () => {
  const setup = await pool.connect(),
    holder = await pool.connect(),
    sweep = await runtime.connect();
  let q: any, s: any;
  try {
    // Keep the real background sweep out across the deliberate rollback below.
    await sweep.query(
      "select pg_advisory_lock(hashtextextended('guest-technical-maintenance:v1',0))",
    );
    await setup.query("begin");
    q = await proof(setup, null, "suppressed");
    s = await session(setup, q.id, "-2 days");
    await setup.query("commit");
    await holder.query("begin");
    await holder.query(
      "select id from private.guest_support_sessions where id=$1 for update",
      [s.id],
    );
    await sweep.query("begin");
    await sweep.query("set local statement_timeout='2s'");
    expect((await maintainGuestAccess(sweep)).sessions_retired).toBe(0);
    await holder.query("rollback");
    const before = await one(
      sweep,
      "select sessions_retired from private.guest_maintenance_policy",
    );
    expect((await maintainGuestAccess(sweep)).sessions_retired).toBe(1);
    expect(
      (await one(
        sweep,
        "select secret_hash from private.guest_support_sessions where id=$1",
        [s.id],
      ))!.secret_hash,
    ).toBeNull();
    await sweep.query("rollback");
    expect(
      (await one(
        runtime,
        "select secret_hash from private.guest_support_sessions where id=$1",
        [s.id],
      ))!.secret_hash,
    ).toBe(hash(s.secret));
    expect(
      await one(
        runtime,
        "select sessions_retired from private.guest_maintenance_policy",
      ),
    ).toEqual(before);
  } finally {
    await setup.query("rollback");
    await holder.query("rollback");
    await sweep.query("rollback");
    if (q)
      await setup.query(
        "delete from private.guest_support_challenges where id=$1",
        [q.id],
      );
    await sweep.query(
      "select pg_advisory_unlock(hashtextextended('guest-technical-maintenance:v1',0))",
    );
    setup.release();
    holder.release();
    sweep.release();
  }
});

it("bounds credential and both snapshot phases independently without deleting proof or delivery receipts", () =>
  isolated(async (db) => {
    const ref = await contact(db);
    await db.query(
      `insert into private.guest_support_challenges(request_id,request_hash,contact_id,consent_version,created_at,expires_at,verified_at,mail_status,smtp_message_id,smtp_content_hash)
    select gen_random_uuid(),repeat('a',64),$1,'test',now()-interval '60 days',now()-interval '59 days',now()-interval '60 days','accepted','test-code',repeat('b',64) from generate_series(1,101)`,
      [ref],
    );
    await db.query(
      `insert into private.guest_support_sessions(challenge_id,secret_hash,created_at,expires_at)
    select id,md5(id::text)||md5(id::text),now()-interval '60 days',now()-interval '59 days' from private.guest_support_challenges where contact_id=$1`,
      [ref],
    );
    await db.query(
      `insert into private.guest_support_deliveries(case_id,event_id,purpose,preference_version,proof_id,status,created_at,expires_at,smtp_recipient)
    select $1,gen_random_uuid(),'status',1,id,'accepted',now()-interval '60 days',now()-interval '59 days','maintenance@example.test' from private.guest_support_challenges where contact_id=$1`,
      [ref],
    );
    expect(await maintainGuestAccess(db)).toMatchObject({
      sessions_retired: 100,
      code_snapshots_removed: 100,
      update_snapshots_removed: 100,
    });
    expect(await maintainGuestAccess(db)).toMatchObject({
      sessions_retired: 1,
      code_snapshots_removed: 1,
      update_snapshots_removed: 1,
    });
    expect(await maintainGuestAccess(db)).toMatchObject({
      sessions_retired: 0,
      code_snapshots_removed: 0,
      update_snapshots_removed: 0,
    });
    expect(
      await one(
        db,
        `select (select count(*)::int from private.guest_support_challenges where contact_id=$1) proofs,
    (select count(*)::int from private.guest_support_deliveries where case_id=$1) receipts`,
        [ref],
      ),
    ).toEqual({ proofs: 101, receipts: 101 });
  }));

it("cannot refill a removed snapshot through the runtime's normal delivery update grant", () =>
  isolated(async (db) => {
    const ref = await contact(db),
      q = await proof(db, ref);
    await db.query(
      "update private.guest_support_challenges set smtp_message_id='old',smtp_content_hash=repeat('b',64) where id=$1",
      [q.id],
    );
    expect((await maintainGuestAccess(db)).code_snapshots_removed).toBe(1);
    await expect(
      db.query(
        "update private.guest_support_challenges set smtp_message_id='restored' where id=$1",
        [q.id],
      ),
    ).rejects.toMatchObject({ code: "23514" });
  }));
