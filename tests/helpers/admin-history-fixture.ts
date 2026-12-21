import { localDemoPassword } from "../../scripts/lib/local-demo.ts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { pool, rows, one, transaction } from "../../apps/api/src/db.ts";
import { authAdmin, createAuthClient } from "../../apps/api/src/auth.ts";
import { findLocalCapture } from "../../apps/api/src/email-evidence.ts";
import { deleteLocalCaptures } from "./local-captures.ts";
import { totp } from "./totp.ts";

export type HistoryFixture = {
  tag: string;
  people: Record<string, { id: string; email: string; token: string }>;
  secret: string;
  org: string;
  jobs: string[];
  bookings: string[];
};
export async function createHistoryFixture(): Promise<HistoryFixture> {
  const fixture = {
    tag: `History QA ${randomUUID()}`,
    people: {} as Record<string, { id: string; email: string; token: string }>,
    secret: "",
    org: randomUUID(),
    jobs: [] as string[],
    bookings: [] as string[],
  };
  try {
    for (const name of ["admin", "subject", "other"]) {
      const email = `history-${name}-${randomUUID()}@example.test`;
      const a = await authAdmin.auth.admin.createUser({
        email,
        password: localDemoPassword(),
        email_confirm: true,
      });
      assert.ifError(a.error);
      const id = a.data.user!.id;
      fixture.people[name] = { id, email, token: "" };
      await pool.query(
        "insert into public.profiles(id,email,full_name,is_admin,is_practitioner,verification_status) values($1,$2,$3,$4,$5,'verified')",
        [
          id,
          email,
          `${fixture.tag} ${name}`,
          name === "admin",
          name !== "admin",
        ],
      );
      const client = createAuthClient();
      const login = await client.auth.signInWithPassword({
        email,
        password: localDemoPassword(),
      });
      assert.ifError(login.error);
      fixture.people[name].token = login.data.session!.access_token;
      if (name === "admin") {
        fixture.people.password = { ...fixture.people.admin };
        const factor = await client.auth.mfa.enroll({
          factorType: "totp",
          friendlyName: "History QA",
        });
        assert.ifError(factor.error);
        fixture.secret = factor.data!.totp.secret;
        const verified = await client.auth.mfa.challengeAndVerify({
          factorId: factor.data!.id,
          code: totp(fixture.secret),
        });
        assert.ifError(verified.error);
        fixture.people.admin.token = verified.data!.access_token;
      }
    }
    const { subject, other } = fixture.people;
    await transaction(async (db) => {
      await db.query(
        "insert into public.organisations(id,name,county) values($1,$2,'Dublin')",
        [fixture.org, fixture.tag],
      );
      await db.query(
        "insert into public.memberships(organisation_id,user_id,role) values($1,$2,'owner'),($1,$3,'finance')",
        [fixture.org, other.id, subject.id],
      );
      // Historical synthetic snapshots exercise cardinality, not payment lifecycles.
      const jobs = await rows(
        db,
        `insert into public.jobs(owner_id,payer_id,title,sport,county,venue,starts_at,ends_at,arrival_at,status,created_at)
      select $1,$1,$2||' request '||n||case when n=1 then ' %_ marker' else '' end,'Other','Dublin','Synthetic history ground',
      '2035-01-01'::timestamptz+n*interval '1 day','2035-01-01'::timestamptz+n*interval '1 day'+interval '2 hours','2035-01-01'::timestamptz+n*interval '1 day','closed',
      '2020-01-01'::timestamptz+(n/3)*interval '1 microsecond' from generate_series(1,53)n returning *`,
        [subject.id, fixture.tag],
      );
      fixture.jobs = jobs.map((j) => j.id);
      for (let i = 0; i < jobs.length; i++) {
        const j = jobs[i];
        const quote = await one(
          db,
          "insert into public.quotes(job_id,practitioner_id,amount,anonymous_label,status,job_version) values($1,$2,17000,'Synthetic history practitioner','accepted',1) returning id",
          [j.id, other.id],
        );
        const b = await one(
          db,
          `insert into public.bookings(job_id,quote_id,requester_id,practitioner_id,payer_id,status,payment_status,fee,starts_at,ends_at,created_at)
        select $1,$2,$3,$4,$5,'cancelled','pending',17000,starts_at,ends_at,created_at from public.jobs where id=$1 returning id`,
          [
            j.id,
            quote!.id,
            subject.id,
            other.id,
            i % 2 ? other.id : subject.id,
          ],
        );
        fixture.bookings.push(b!.id);
      }
      await db.query(
        `insert into public.credentials(user_id,kind,label,status,expires_at,storage_path,review_note,created_at)
      select $1,'qualification',$2||' evidence '||n,(array['pending','approved','rejected','expired'])[(n%4)+1],
      case when n%4=3 then '2000-01-01'::date else '2035-01-01'::date end,'PRIVATE_HISTORY_STORAGE','PRIVATE_HISTORY_NOTE',
      '2020-01-01'::timestamptz+(n/3)*interval '1 microsecond' from generate_series(1,53)n`,
        [subject.id, fixture.tag],
      );
      await db.query(
        "insert into public.credentials(user_id,kind,label) values($1,'qualification',$2)",
        [other.id, `${fixture.tag} FOREIGN_EVIDENCE`],
      );
    });
    return fixture;
  } catch (error) {
    await cleanupHistoryFixture(fixture);
    throw error;
  }
}
export async function cleanupHistoryFixture(f: HistoryFixture) {
  const users = [...new Set(Object.values(f.people).map((p) => p.id))];
  const refs = [...users, ...f.jobs, ...f.bookings, f.org];
  const captures = new Set<string>();
  const events = (
    await rows(
      pool,
      "select id from private.outbox where actor_id=any($1::uuid[]) or resource_id=any($2::uuid[])",
      [users, refs],
    )
  ).map((r) => r.id);
  for (const delivery of await rows(
    pool,
    "select d.* from private.deliveries d join public.notifications n on n.id=d.notification_id where n.event_id=any($1::uuid[]) and d.smtp_message_id is not null",
    [events],
  )) {
    const evidence = await findLocalCapture(delivery);
    if (evidence.outcome === "matched") captures.add(evidence.capture_id);
  }
  await transaction(async (db) => {
    await db.query(
      "delete from private.deliveries where notification_id in(select id from public.notifications where event_id=any($1::uuid[]))",
      [events],
    );
    await db.query(
      "delete from public.notifications where event_id=any($1::uuid[])",
      [events],
    );
    await db.query("delete from private.outbox where id=any($1::uuid[])", [
      events,
    ]);
    await db.query(
      "delete from private.audit where actor_id=any($1::uuid[]) or resource_id=any($2::uuid[])",
      [users, refs],
    );
    await db.query("delete from public.bookings where id=any($1::uuid[])", [
      f.bookings,
    ]);
    await db.query("delete from public.quotes where job_id=any($1::uuid[])", [
      f.jobs,
    ]);
    await db.query("delete from public.jobs where id=any($1::uuid[])", [
      f.jobs,
    ]);
    await db.query(
      "delete from public.credentials where user_id=any($1::uuid[])",
      [users],
    );
    await db.query("delete from public.memberships where organisation_id=$1", [
      f.org,
    ]);
    await db.query("delete from public.organisations where id=$1", [f.org]);
    await db.query("delete from public.profiles where id=any($1::uuid[])", [
      users,
    ]);
  });
  for (const id of users)
    assert.ifError((await authAdmin.auth.admin.deleteUser(id)).error);
  await deleteLocalCaptures(captures);
  return { captures: captures.size };
}
