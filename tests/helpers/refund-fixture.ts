import { localDemoPassword } from "../../scripts/lib/local-demo.ts";
import { randomUUID } from "node:crypto";
import { pool, one, rows, transaction } from "../../apps/api/src/db.ts";
import { authAdmin, createAuthClient } from "../../apps/api/src/auth.ts";
import { verifyFixtureTotp } from "./totp.ts";
import { findLocalCapture } from "../../apps/api/src/email-evidence.ts";
import { deleteLocalCaptures } from "./local-captures.ts";
import {
  providerProbeKey,
  providerOperations,
} from "../../apps/api/src/provider-probe-health.ts";
export type RefundFixture = {
  tag: string;
  people: Record<string, any>;
  jobs: string[];
  bookings: string[];
  events: string[];
  slot: number;
};
export async function createRefundFixture(): Promise<RefundFixture> {
  const f: RefundFixture = {
    tag: randomUUID(),
    people: {},
    jobs: [],
    bookings: [],
    events: [],
    slot: 900,
  };
  try {
    for (const name of ["requester", "practitioner", "admin"]) {
      const email = `refund-${name}-${f.tag}@example.test`,
        password = localDemoPassword();
      const a = await authAdmin.auth.admin.createUser({
        email,
        password,
        email_confirm: true,
      });
      if (a.error) throw a.error;
      const id = a.data.user!.id;
      f.people[name] = { id, email };
      const actor = await one(
        pool,
        "insert into public.profiles(id,email,full_name,is_admin,is_practitioner,verification_status) values($1,$2,$3,$4,$5,'verified') returning *",
        [
          id,
          email,
          `Refund QA ${name}`,
          name === "admin",
          name === "practitioner",
        ],
      );
      const client = createAuthClient(),
        login = await client.auth.signInWithPassword({ email, password });
      if (login.error) throw login.error;
      let token = login.data.session!.access_token;
      if (name === "admin") {
        f.people.password = { id, token };
        const m = await client.auth.mfa.enroll({
          factorType: "totp",
          friendlyName: "Refund QA",
        });
        if (m.error) throw m.error;
        f.people.secret = m.data!.totp.secret;
        const v = await verifyFixtureTotp(
          client.auth.mfa,
          m.data!.id,
          m.data!.totp.secret,
        );
        token = v.access_token;
      }
      f.people[name] = { ...actor, token, email };
    }
    return f;
  } catch (error) {
    try {
      await cleanupRefundFixture(f);
    } catch (cleanupError) {
      throw new AggregateError(
        [error, cleanupError],
        "Fixture creation and cleanup failed",
      );
    }
    throw error;
  }
}
export async function paidRefundBooking(f: RefundFixture) {
  const result = await transaction(async (db) => {
    const j = (await one(
      db,
      "insert into public.jobs(owner_id,payer_id,title,sport,county,venue,starts_at,arrival_at,ends_at,status) values($1,$1,$2,'Rugby','Dublin','Synthetic refund ground',now()+($3*interval '1 day'),now()+($3*interval '1 day')-interval '30 minutes',now()+($3*interval '1 day')+interval '2 hours','filled') returning *",
      [f.people.requester.id, `Refund QA ${f.tag}`, ++f.slot],
    ))!;
    const q = (await one(
      db,
      "insert into public.quotes(job_id,practitioner_id,amount,anonymous_label,status,job_version) values($1,$2,16000,'Synthetic practitioner','accepted',1) returning id",
      [j.id, f.people.practitioner.id],
    ))!;
    const b = (await one(
      db,
      "insert into public.bookings(job_id,quote_id,requester_id,practitioner_id,payer_id,status,payment_status,payment_provider,fee,platform_fee,starts_at,ends_at,identity_revealed_at) select id,$2,$3,$4,$3,'confirmed','paid','stripe_test',16000,1500,arrival_at,ends_at,now() from public.jobs where id=$1 returning *",
      [j.id, q.id, f.people.requester.id, f.people.practitioner.id],
    ))!;
    const a = (await one(
      db,
      "insert into private.payment_attempts(booking_id,provider_object_id,amount,currency,status) values($1,$2,17500,'eur','succeeded') returning *",
      [b.id, `pi_refund_${randomUUID().replaceAll("-", "")}`],
    ))!;
    await db.query(
      "insert into public.payments(booking_id,payer_id,kind,amount,status,provider,idempotency_key) values($1,$2,'fixture',17500,'paid','stripe_test',$3)",
      [b.id, b.payer_id, `stripe_test:${a.provider_object_id}:captured`],
    );
    return { j, b, a };
  });
  f.jobs.push(result.j.id);
  f.bookings.push(result.b.id);
  return result;
}
export async function cleanupRefundFixture(
  f: RefundFixture,
  extra: {
    users?: string[];
    organisations?: string[];
    resources?: string[];
    providerProbeScopes?: string[];
  } = {},
) {
  const probeKeys = (extra.providerProbeScopes || []).flatMap((scope) =>
    (["work-queue", "ses-feedback"] as const).flatMap((family) =>
      (["publisher", "consumer"] as const).flatMap((role) =>
        providerOperations.map((operation) =>
          providerProbeKey({ family, scope, role, operation }),
        ),
      ),
    ),
  );
  const probeIncidents = probeKeys.length
    ? (
        await rows(
          pool,
          "select id from private.operational_incidents where kind='ops.provider_outage' and source_key=any($1::text[])",
          [probeKeys],
        )
      ).map((r) => r.id)
    : [];
  const us = [
      ...new Set([
        ...["requester", "practitioner", "admin"]
          .map((n) => f.people[n]?.id)
          .filter(Boolean),
        ...(extra.users || []),
      ]),
    ],
    captures = new Set<string>();
  await transaction(async (db) => {
    await db.query(
      "select id from private.provider_events where id=any($1::text[]) order by id for update",
      [f.events],
    );
    await db.query(
      "select id from public.bookings where id=any($1::uuid[]) order by id for update",
      [f.bookings],
    );
    await db.query(
      "select id from public.jobs where id=any($1::uuid[]) order by id for update",
      [f.jobs],
    );
    const conversations = (
      await rows(
        db,
        "select id from public.conversations where job_id=any($1::uuid[]) or booking_id=any($2::uuid[])",
        [f.jobs, f.bookings],
      )
    ).map((r) => r.id);
    const requests = (
        await rows(
          db,
          "select id from private.refund_requests where booking_id=any($1::uuid[])",
          [f.bookings],
        )
      ).map((r) => r.id),
      cases = (
        await rows(
          db,
          "select id from public.cases where booking_id=any($1::uuid[])",
          [f.bookings],
        )
      ).map((r) => r.id),
      resources = [
        ...us,
        ...(
          await rows(
            db,
            "select id from private.account_status_changes where user_id=any($1::uuid[]) or actor_id=any($1::uuid[])",
            [us],
          )
        ).map((r) => r.id),
        ...(extra.organisations || []),
        ...(extra.resources || []),
        ...probeIncidents,
        ...f.bookings,
        ...f.jobs,
        ...conversations,
        ...(
          await rows(
            db,
            "select id from public.credentials where user_id=any($1::uuid[])",
            [us],
          )
        ).map((r) => r.id),
        ...requests,
        ...cases,
        ...(
          await rows(
            db,
            "select id from private.payment_cancellations where booking_id=any($1::uuid[])",
            [f.bookings],
          )
        ).map((r) => r.id),
      ];
    // Fanout owns outbox rows before inserting notifications. Include events
    // merely addressed to a fixture account in the lock set, but do not delete
    // those other resources' events or their other recipients' notifications.
    await db.query(
      "select id from private.outbox where resource_id=any($1::uuid[]) or actor_id=any($2::uuid[]) or metadata->>'provider_event_id'=any($3::text[]) or recipient_ids && $2::uuid[] order by id for update",
      [resources, us, f.events],
    );
    // Eligibility and SMTP preparation own profiles before state/delivery rows.
    await db.query(
      "select id from public.profiles where id=any($1::uuid[]) order by id for update",
      [us],
    );
    const es = (
      await rows(
        db,
        "select id from private.outbox where resource_id=any($1::uuid[]) or actor_id=any($2::uuid[]) or metadata->>'provider_event_id'=any($3::text[])",
        [resources, us, f.events],
      )
    ).map((r) => r.id);
    // Finalization owns delivery -> provider-health rows. Preserve that order
    // while removing fixture observations so an in-flight response can finish.
    await db.query(
      "select d.id from private.deliveries d join public.notifications n on n.id=d.notification_id where n.event_id=any($1::uuid[]) or n.user_id=any($2::uuid[]) order by d.id for update of d",
      [es, us],
    );
    // Remove only a health watermark whose latest observation belongs to this
    // disposable fixture. A newer observation from another fixture is retained.
    await db.query(
      "delete from private.email_provider_health h using private.email_provider_attempts a,private.deliveries d,public.notifications n where h.source_revision=a.observation_revision and a.delivery_id=d.id and d.notification_id=n.id and (n.event_id=any($1::uuid[]) or n.user_id=any($2::uuid[]))",
      [es, us],
    );
    for (const d of await rows(
      db,
      "select d.* from private.deliveries d join public.notifications n on n.id=d.notification_id where (n.event_id=any($1::uuid[]) or n.user_id=any($2::uuid[])) and d.smtp_message_id is not null",
      [es, us],
    )) {
      const c = await findLocalCapture(d);
      if (c.outcome === "matched") captures.add(c.capture_id);
    }
    await db.query(
      "delete from private.deliveries where notification_id in(select id from public.notifications where event_id=any($1::uuid[]) or user_id=any($2::uuid[]))",
      [es, us],
    );
    await db.query(
      "delete from public.notifications where event_id=any($1::uuid[]) or user_id=any($2::uuid[])",
      [es, us],
    );
    await db.query("delete from private.outbox where id=any($1::uuid[])", [es]);
    await db.query(
      "delete from private.audit where resource_id=any($1::uuid[]) or actor_id=any($2::uuid[])",
      [resources, us],
    );
    await db.query(
      "delete from private.provider_events where id=any($1::text[])",
      [f.events],
    );
    await db.query(
      "delete from private.provider_refunds where attempt_id in(select id from private.payment_attempts where booking_id=any($1::uuid[]))",
      [f.bookings],
    );
    await db.query(
      "delete from private.refund_requests where booking_id=any($1::uuid[])",
      [f.bookings],
    );
    await db.query(
      "delete from public.cases where booking_id=any($1::uuid[])",
      [f.bookings],
    );
    await db.query(
      "delete from private.payment_attempts where booking_id=any($1::uuid[])",
      [f.bookings],
    );
    await db.query(
      "delete from public.payments where booking_id=any($1::uuid[])",
      [f.bookings],
    );
    await db.query(
      "delete from public.messages where conversation_id=any($1::uuid[])",
      [conversations],
    );
    await db.query(
      "delete from public.conversations where id=any($1::uuid[])",
      [conversations],
    );
    await db.query("delete from public.bookings where id=any($1::uuid[])", [
      f.bookings,
    ]);
    await db.query("delete from public.quotes where job_id=any($1::uuid[])", [
      f.jobs,
    ]);
    await db.query(
      "delete from public.applications where job_id=any($1::uuid[])",
      [f.jobs],
    );
    await db.query("delete from public.jobs where id=any($1::uuid[])", [
      f.jobs,
    ]);
    await db.query(
      "delete from public.organisations where id=any($1::uuid[])",
      [extra.organisations || []],
    );
    if (probeKeys.length) {
      await db.query(
        "delete from private.operational_incidents where id=any($1::uuid[])",
        [probeIncidents],
      );
      await db.query(
        "delete from private.provider_probe_health where source_key=any($1::text[])",
        [probeKeys],
      );
    }
    await db.query(
      "delete from public.credentials where user_id=any($1::uuid[])",
      [us],
    );
    await db.query(
      "delete from private.account_status_changes where user_id=any($1::uuid[]) or actor_id=any($1::uuid[])",
      [us],
    );
    await db.query(
      "delete from private.editorial_changes where actor_id=any($1::uuid[])",
      [us],
    );
    await db.query("delete from public.profiles where id=any($1::uuid[])", [
      us,
    ]);
  });
  for (const id of us) {
    const r = await authAdmin.auth.admin.deleteUser(id);
    if (r.error) throw r.error;
  }
  await deleteLocalCaptures(captures);
  return { removed_users: us.length, removed_captures: captures.size };
}
