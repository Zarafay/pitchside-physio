import { offlineFeedbackQueue } from "./helpers/ses-feedback-queue.ts";
import { bindSesResponse } from "../apps/api/src/ses-feedback.ts";
import { providerProbeKey } from "../apps/api/src/provider-probe-health.ts";
import { afterAll, expect, it } from "vitest";
import { createHash, randomInt, randomUUID } from "node:crypto";
import { pool, one, transaction } from "../apps/api/src/db.ts";
import { dispatchAuthEmail } from "../apps/api/src/auth-email.ts";
import { applySesFeedback } from "../apps/api/src/ses-feedback.ts";
import { feedbackSource } from "../apps/api/src/ses-feedback-source.ts";
import { EmailTransportError } from "../apps/api/src/email-transport.ts";
import { runtimePool } from "./helpers/runtime-pool.ts";
import {
  authEmailActions,
  authEmailExplanation,
} from "../packages/contracts/src/use-auth-email-operations.ts";
const runtime = runtimePool();
const users: string[] = [],
  accounts: string[] = [],
  queues: string[] = [],
  scopes: string[] = [],
  notificationEvents: string[] = [];
afterAll(async () => {
  await pool.query(
    "delete from private.auth_email_jobs where user_id=any($1::uuid[])",
    [users],
  );
  await pool.query(
    "delete from private.email_feedback_holds where queue_arn=any($1::text[])",
    [queues],
  );
  await pool.query(
    "delete from private.email_suppressions where email=any($1::text[])",
    [
      users.flatMap((id) => [
        `auth-feedback-${id}@example.test`,
        `auth-feedback-new-${id}@example.test`,
      ]),
    ],
  );
  await pool.query(
    "delete from private.email_capacity_admissions where account_id=any($1::text[])",
    [accounts],
  );
  await pool.query(
    "delete from private.email_capacity_limits where account_id=any($1::text[])",
    [accounts],
  );
  await pool.query(
    "delete from private.deliveries where notification_id in(select id from public.notifications where event_id=any($1::uuid[]))",
    [notificationEvents],
  );
  await pool.query(
    "delete from public.notifications where event_id=any($1::uuid[])",
    [notificationEvents],
  );
  await pool.query("delete from private.outbox where id=any($1::uuid[])", [
    notificationEvents,
  ]);
  await pool.query(
    "delete from private.provider_probe_health where source_key=any($1::text[])",
    [
      scopes.flatMap((scope) =>
        (["preflight", "receive", "acknowledge"] as const).map((operation) =>
          providerProbeKey({
            family: "ses-feedback",
            scope,
            role: "consumer",
            operation,
          }),
        ),
      ),
    ],
  );
  await pool.query("delete from auth.users where id=any($1::uuid[])", [users]);
  await runtime.end();
  await pool.end();
});
async function fixture(action = "signup") {
  const user = randomUUID(),
    account = String(randomInt(100000000000, 999999999999));
  users.push(user);
  accounts.push(account);
  const source = feedbackSource({
    region: "eu-west-1",
    accountId: account,
    configurationSet: "auth-offline",
    topicName: "auth-offline",
    queueName: "auth-offline",
  });
  queues.push(source.queueArn);
  scopes.push(source.scope);
  const email = `auth-feedback-${user}@example.test`,
    newEmail = `auth-feedback-new-${user}@example.test`;
  const hash = createHash("sha256").update(user).digest("hex");
  await transaction(async (db) => {
    await db.query(
      "insert into auth.users(id,email,aud,role) values($1,$2,'authenticated','authenticated')",
      [user, email],
    );
    await db.query("select private.enqueue_auth_email($1)", [
      {
        user: { id: user, email, new_email: newEmail },
        email_data: {
          email_action_type: action,
          token: "123456",
          token_new: "654321",
          token_hash: hash,
          token_hash_new: hash + "x",
        },
      },
    ]);
    await db.query(
      "update auth.users set confirmation_token=$2,recovery_token=$2,email_change=$3,email_change_token_current=$4,email_change_token_new=$2 where id=$1",
      [user, hash, newEmail, hash + "x"],
    );
    await db.query(
      "update private.auth_email_jobs set provider='ses',provider_scope=$2 where user_id=$1",
      [user, source.scope],
    );
    await db.query(
      `insert into private.email_capacity_limits(account_id,region,enabled,max_per_second,max_per_day,auth_reserved_second,essential_reserved_second,auth_reserved_day,essential_reserved_day,observed_max_second,observed_max_day,observed_sent_day,observed_at,valid_until) values($1,'eu-west-1',true,1000,100000,0,0,0,0,1000,100000,0,clock_timestamp(),clock_timestamp()+interval '10 minutes')`,
      [account],
    );
  });
  const j = await one(
    pool,
    "select * from private.auth_email_jobs where user_id=$1",
    [user],
  );
  const c = (
    await one(runtime, "select private.claim_auth_email('ses',$1,$2) c", [
      source.scope,
      j.id,
    ])
  ).c;
  return { user, source, email, newEmail, j, c, d: c.deliveries[0] };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
const start = async (f: Fixture) =>
  (
    await one(runtime, "select private.start_auth_email($1,$2) r", [
      f.j.id,
      f.c.claim_token,
    ])
  ).r;
const state = (f: Fixture) =>
  one(pool, "select * from private.auth_email_deliveries where id=$1", [
    f.d.id,
  ]);
const finish = async (f: Fixture, outcome: string, pid: string | null = null) =>
  (
    await one(
      runtime,
      "select private.finish_auth_email($1,$2,$3,$4,$5,$6) ok",
      [f.j.id, f.c.claim_token, f.d.id, f.d.attempt_token, outcome, pid],
    )
  ).ok;
function receipt(
  f: Fixture,
  type = "Delivery",
  pid = `ses-${randomUUID()}`,
  mutate?: (e: any) => void,
) {
  const now = new Date().toISOString();
  const e: any = {
    eventType: type,
    mail: {
      timestamp: now,
      messageId: pid,
      source: "support@example.test",
      sourceArn: f.source.identityArn,
      sendingAccountId: f.source.accountId,
      destination: [f.email],
      tags: {
        pitchside_family: ["auth"],
        pitchside_delivery: [f.d.id],
        pitchside_attempt: [f.d.attempt_token],
        "ses:configuration-set": [f.source.configurationSet],
      },
    },
  };
  if (type === "Delivery")
    e.delivery = { timestamp: now, recipients: [f.email] };
  if (type === "DeliveryDelay")
    e.deliveryDelay = {
      timestamp: now,
      delayedRecipients: [{ emailAddress: f.email }],
    };
  if (type === "Bounce")
    e.bounce = {
      timestamp: now,
      bounceType: "Permanent",
      bouncedRecipients: [{ emailAddress: f.email }],
    };
  if (type === "Complaint")
    e.complaint = {
      timestamp: now,
      complainedRecipients: [{ emailAddress: f.email }],
    };
  mutate?.(e);
  return {
    id: randomUUID(),
    body: JSON.stringify({
      Type: "Notification",
      MessageId: randomUUID(),
      TopicArn: f.source.topicArn,
      Message: JSON.stringify(e),
    }),
  };
}
it("journals the admitted recipient digest atomically using the restricted runtime", async () => {
  const f = await fixture();
  expect((await start(f)).outcome).toBe("started");
  const a = await one(
    runtime,
    "select * from private.auth_email_attempts where id=$1",
    [f.d.attempt_token],
  );
  expect(a.recipient_digest).toEqual(
    createHash("sha256").update(f.email).digest(),
  );
  expect(a.claim_token).toBe(f.c.claim_token);
  expect(JSON.stringify(a)).not.toContain(f.email);
  expect(await start(f)).toEqual({ outcome: "invalid" });
  expect(
    Number(
      (
        await one(
          pool,
          "select count(*) n from private.auth_email_attempts where delivery_id=$1",
          [f.d.id],
        )
      ).n,
    ),
  ).toBe(1);
});
it.each([
  ["Send", "accepted"],
  ["Delivery", "delivered"],
  ["DeliveryDelay", "delayed"],
  ["Bounce", "bounced"],
  ["Complaint", "complained"],
  ["Reject", "rejected"],
  ["Rendering Failure", "rejected"],
])(
  "reconciles %s before the HTTP response without a resend",
  async (type, status) => {
    const f = await fixture();
    await start(f);
    const pid = `ses-${randomUUID()}`,
      m = receipt(f, type, pid);
    expect(await applySesFeedback(f.source, m)).toBe("applied");
    expect(await applySesFeedback(f.source, m)).toBe("duplicate");
    expect(await finish(f, "accepted", pid)).toBe(true);
    expect(await state(f)).toMatchObject({
      status: "accepted",
      feedback_status: status,
      provider_id: pid,
      ciphertext: null,
      binding_digest: null,
    });
    expect(
      (
        await one(runtime, "select private.claim_auth_email('ses',$1,$2) c", [
          f.source.scope,
          f.j.id,
        ])
      ).c,
    ).toBeNull();
  },
);
it("reconciles an unknown send after the lease expires and binds a late response", async () => {
  const f = await fixture();
  await start(f);
  await pool.query(
    "update private.auth_email_jobs set lease_expires_at=clock_timestamp()-interval '1 second' where id=$1",
    [f.j.id],
  );
  const pid = `ses-${randomUUID()}`;
  expect(await finish(f, "accepted", pid)).toBe(false);
  expect((await state(f)).status).toBe("sending");
  await runtime.query("select private.maintain_auth_email()");
  expect((await state(f)).status).toBe("ambiguous");
  expect(await applySesFeedback(f.source, receipt(f, "Delivery", pid))).toBe(
    "applied",
  );
  expect((await state(f)).feedback_status).toBe("delivered");
});
it("does not downgrade bounce/complaint when delivery and send arrive later", async () => {
  const f = await fixture();
  await start(f);
  const pid = `ses-${randomUUID()}`;
  for (const kind of [
    "Delivery",
    "Bounce",
    "Send",
    "Complaint",
    "DeliveryDelay",
    "Delivery",
  ])
    expect(await applySesFeedback(f.source, receipt(f, kind, pid))).toBe(
      "applied",
    );
  expect((await state(f)).feedback_status).toBe("complained");
  expect(
    (
      await one(
        pool,
        "select reason from private.email_suppressions where email=$1",
        [f.email],
      )
    ).reason,
  ).toBe("ses_complaint");
});
it("holds contradictory rejection/feedback and stops the retry", async () => {
  const f = await fixture();
  await start(f);
  await finish(f, "retryable");
  expect((await state(f)).status).toBe("queued");
  await applySesFeedback(f.source, receipt(f));
  expect(await state(f)).toMatchObject({
    status: "ambiguous",
    feedback_status: "review",
    ciphertext: null,
  });
});
it("holds contradictory HTTP rejection arriving after a receipt", async () => {
  const f = await fixture();
  await start(f);
  await applySesFeedback(f.source, receipt(f));
  expect(await finish(f, "failed")).toBe(false);
  expect((await state(f)).feedback_status).toBe("review");
});
it("keeps review sticky for conflicting provider identities", async () => {
  const f = await fixture();
  await start(f);
  const pid = `ses-${randomUUID()}`;
  await finish(f, "accepted", pid);
  expect(await applySesFeedback(f.source, receipt(f))).toBe("held");
  await applySesFeedback(f.source, receipt(f, "Delivery", pid));
  expect(await state(f)).toMatchObject({
    status: "ambiguous",
    feedback_status: "review",
  });
});
it.each(["family", "recipient", "scope", "time", "attempt"])(
  "holds mismatched %s evidence without changing delivery",
  async (kind) => {
    const f = await fixture();
    await start(f);
    const m = receipt(f, "Send", undefined, (e) => {
      if (kind === "family") e.mail.tags.pitchside_family = ["unknown"];
      if (kind === "recipient")
        e.mail.destination = ["someone-else@example.test"];
      if (kind === "scope") e.mail.sendingAccountId = "000000000000";
      if (kind === "time") e.mail.timestamp = "2001-01-01T00:00:00.000Z";
      if (kind === "attempt") e.mail.tags.pitchside_attempt = [randomUUID()];
    });
    expect(await applySesFeedback(f.source, m)).toBe("held");
    expect(await state(f)).toMatchObject({
      status: "sending",
      feedback_status: null,
    });
  },
);
it("recognizes a changed SNS receipt as a conflict", async () => {
  const f = await fixture();
  await start(f);
  const m = receipt(f, "Send");
  await applySesFeedback(f.source, m);
  const envelope = JSON.parse(m.body),
    event = JSON.parse(envelope.Message);
  event.eventType = "Reject";
  envelope.Message = JSON.stringify(event);
  expect(
    await applySesFeedback(f.source, { ...m, body: JSON.stringify(envelope) }),
  ).toBe("held");
  expect((await state(f)).feedback_status).toBe("review");
});
it("suppresses only the affected email-change recipient before quota admission", async () => {
  const f = await fixture("email_change");
  await pool.query(
    "insert into private.email_suppressions(email,reason) values($1,'ses_hard_bounce')",
    [f.newEmail],
  );
  const admitted = await start(f);
  expect(admitted.deliveries).toHaveLength(1);
  expect(admitted.deliveries[0].id).toBe(f.d.id);
  const ds = (
    await pool.query(
      "select * from private.auth_email_deliveries where job_id=$1 order by ordinal",
      [f.j.id],
    )
  ).rows;
  expect(ds[1]).toMatchObject({
    status: "suppressed",
    invalidated_reason: "recipient_suppressed",
    ciphertext: null,
  });
  expect(
    Number(
      (
        await one(
          pool,
          "select count(*) n from private.email_capacity_admissions where account_id=$1",
          [f.source.accountId],
        )
      ).n,
    ),
  ).toBe(1);
});
it("binds feedback to the original recipient after the Auth address changes", async () => {
  const f = await fixture();
  await start(f);
  await pool.query("update auth.users set email=$2 where id=$1", [
    f.user,
    f.newEmail,
  ]);
  expect(await applySesFeedback(f.source, receipt(f, "Complaint"))).toBe(
    "applied",
  );
  expect(
    await one(pool, "select 1 from private.email_suppressions where email=$1", [
      f.email,
    ]),
  ).toBeTruthy();
  expect(
    await one(pool, "select 1 from private.email_suppressions where email=$1", [
      f.newEmail,
    ]),
  ).toBeUndefined();
  expect((await state(f)).invalidated_reason).toBe("credential_changed");
});
it("keeps transient bounces reviewable without permanently suppressing the address", async () => {
  const f = await fixture();
  await start(f);
  await applySesFeedback(
    f.source,
    receipt(f, "Bounce", undefined, (e) => (e.bounce.bounceType = "Transient")),
  );
  const d = await state(f);
  expect(authEmailActions(d)).toEqual(["close"]);
  expect(authEmailExplanation(d)).toContain("bounce");
  expect(
    await one(pool, "select 1 from private.email_suppressions where email=$1", [
      f.email,
    ]),
  ).toBeUndefined();
});
it("reopens closed review on new adverse evidence but not duplicate receipts", async () => {
  const f = await fixture();
  await start(f);
  const pid = `ses-${randomUUID()}`,
    m = receipt(f, "Bounce", pid);
  await applySesFeedback(f.source, m);
  await pool.query(
    "update private.auth_email_deliveries set ops_closed_at=clock_timestamp() where id=$1",
    [f.d.id],
  );
  await applySesFeedback(f.source, m);
  expect((await state(f)).ops_closed_at).not.toBeNull();
  await applySesFeedback(f.source, receipt(f, "Complaint", pid));
  expect((await state(f)).ops_closed_at).toBeNull();
});
it("denies raw runtime journal writes and browser feedback execution", async () => {
  const f = await fixture();
  await start(f);
  await applySesFeedback(f.source, receipt(f));
  for (const table of ["auth_email_attempts", "auth_email_receipts"])
    await expect(
      runtime.query(`delete from private.${table} where false`),
    ).rejects.toMatchObject({ code: "42501" });
  await expect(
    runtime.query("select private.mark_auth_email_feedback_review($1)", [
      f.d.id,
    ]),
  ).rejects.toMatchObject({ code: "42501" });
  for (const role of ["anon", "authenticated", "supabase_auth_admin"])
    await expect(
      transaction(async (db) => {
        await db.query(`set local role ${role}`);
        await db.query(
          "select private.apply_auth_email_feedback('a','b','c','d','{}')",
        );
      }),
    ).rejects.toMatchObject({ code: "42501" });
  await expect(
    pool.query(
      "update private.auth_email_attempts set recipient_digest=decode(repeat('00',32),'hex') where id=$1",
      [f.d.attempt_token],
    ),
  ).rejects.toThrow("immutable");
  await expect(
    pool.query(
      "update private.auth_email_receipts set event_type='Send' where attempt_id=$1",
      [f.d.attempt_token],
    ),
  ).rejects.toThrow("immutable");
});
it("adds Auth family metadata to actual dispatch while preserving the send fence", async () => {
  const f = await fixture();
  // Release the fixture's unsent claim so dispatch uses its own restricted claim.
  await pool.query(
    "update private.auth_email_jobs set lease_expires_at=clock_timestamp()-interval '1 second' where id=$1",
    [f.j.id],
  );
  await runtime.query("select private.maintain_auth_email()");
  await pool.query(
    "update private.auth_email_jobs set next_attempt_at=clock_timestamp()-interval '1 second' where id=$1",
    [f.j.id],
  );
  let sent = 0;
  await dispatchAuthEmail({
    kind: "ses",
    scope: f.source.scope,
    prepare: async (a) => expect(a.family).toBe("auth"),
    send: async (mail, a) => {
      sent++;
      expect(a.family).toBe("auth");
      expect(mail.to).toBe(f.email);
      expect(
        await one(
          pool,
          "select id from private.auth_email_attempts where id=$1",
          [a.claimToken],
        ),
      ).toBeTruthy();
      throw new EmailTransportError("ambiguous");
    },
  });
  expect(sent).toBe(1);
  expect((await state(f)).status).toBe("ambiguous");
});
async function notification(f: Fixture) {
  return transaction(async (db) => {
    await db.query(
      "insert into public.profiles(id,email,full_name) values($1,$2,'Synthetic feedback recipient')",
      [f.user, f.email],
    );
    const e = await one(
      db,
      "insert into private.outbox(event_type,resource_type,resource_id,recipient_ids,processed_at) values('preferences.changed','profile',$1,$2,now()) returning id",
      [f.user, [f.user]],
    );
    notificationEvents.push(e.id);
    const n = await one(
      db,
      "insert into public.notifications(event_id,user_id,title,body,href,category) values($1,$2,'Synthetic feedback','Local only','/profile','SECURITY') returning id",
      [e.id, f.user],
    );
    const id = randomUUID(),
      attempt = randomUUID();
    await db.query(
      "insert into private.deliveries(id,notification_id,user_id,channel,status,email_provider,email_provider_scope,email_attempt_token) values($1,$2,$3,'email','ambiguous','ses',$4,$5)",
      [id, n.id, f.user, f.source.scope, attempt],
    );
    await db.query(
      "insert into private.email_provider_attempts(id,delivery_id,provider_scope,recipient,content_hash) values($1,$2,$3,$4,repeat('0',64))",
      [attempt, id, f.source.scope, f.email],
    );
    return { id, attempt };
  });
}
const notificationReceipt = (
  f: Fixture,
  n: { id: string; attempt: string },
  pid: string,
) => {
  const m = receipt(f, "Send", pid),
    env = JSON.parse(m.body),
    e = JSON.parse(env.Message);
  delete e.mail.tags.pitchside_family;
  e.mail.tags.pitchside_delivery = [n.id];
  e.mail.tags.pitchside_attempt = [n.attempt];
  env.Message = JSON.stringify(e);
  return { ...m, body: JSON.stringify(env) };
};
it.each(["auth-first", "notification-first", "simultaneous"])(
  "fences provider IDs across Auth and notifications: %s",
  async (order) => {
    const f = await fixture();
    await start(f);
    const n = await notification(f),
      pid = `ses-${randomUUID()}`;
    const auth = () => finish(f, "accepted", pid),
      normal = () =>
        transaction(async (db) => {
          await db.query(
            "select id from private.deliveries where id=$1 for update",
            [n.id],
          );
          return bindSesResponse(db, n.id, n.attempt, pid);
        });
    const outcomes =
      order === "simultaneous"
        ? await Promise.all([auth(), normal()])
        : order === "auth-first"
          ? [await auth(), await normal()]
          : [await normal(), await auth()];
    expect(outcomes.filter(Boolean)).toHaveLength(1);
    const bound = await one(
      pool,
      "select (select count(*) from private.auth_email_attempts where provider_scope=$1 and provider_id=$2)+(select count(*) from private.email_provider_attempts where provider_scope=$1 and provider_id=$2) n",
      [f.source.scope, pid],
    );
    expect(Number(bound.n)).toBe(1);
  },
);
it.each(["auth-first", "notification-first"])(
  "rejects cross-family reuse of a committed SNS receipt: %s",
  async (order) => {
    const f = await fixture();
    await start(f);
    const n = await notification(f);
    const auth = receipt(f, "Send"),
      normal = notificationReceipt(f, n, `ses-${randomUUID()}`),
      env = JSON.parse(normal.body);
    env.MessageId = JSON.parse(auth.body).MessageId;
    normal.body = JSON.stringify(env);
    const [first, second] =
      order === "auth-first" ? [auth, normal] : [normal, auth];
    expect(await applySesFeedback(f.source, first)).toBe("applied");
    expect(await applySesFeedback(f.source, second)).toBe("held");
  },
);
it("routes Auth through the source-verified SDK queue consumer and acknowledges committed evidence only", async () => {
  const f = await fixture();
  await start(f);
  const valid = receipt(f),
    invalid = receipt(
      f,
      "Send",
      undefined,
      (e) => (e.mail.tags.pitchside_family = ["invalid"]),
    );
  const q = offlineFeedbackQueue(f.source, [valid, invalid], {
    beforeDelete: async () => {
      expect((await state(f)).feedback_status).toBe("delivered");
      expect(
        Number(
          (
            await one(
              pool,
              "select count(*) n from private.auth_email_receipts where attempt_id=$1",
              [f.d.attempt_token],
            )
          ).n,
        ),
      ).toBe(1);
    },
  });
  try {
    expect(await q.worker.poll()).toEqual({
      applied: 1,
      duplicate: 0,
      held: 1,
      acknowledged: 1,
      failed: 0,
    });
    expect(q.acks).toEqual([`handle-${valid.id}`]);
    expect(await q.worker.poll()).toMatchObject({
      duplicate: 1,
      held: 1,
      acknowledged: 1,
    });
  } finally {
    q.worker.close();
  }
});
it("rejects a mismatched queue owner before it can consume Auth evidence", async () => {
  const f = await fixture();
  await start(f);
  const q = offlineFeedbackQueue(f.source, [receipt(f)], {
    account: "000000000000",
  });
  try {
    await expect(q.worker.poll()).rejects.toThrow("account mismatch");
    expect(q.calls).not.toContain("ReceiveMessage");
    expect((await state(f)).feedback_status).toBeNull();
  } finally {
    q.worker.close();
  }
});
it("applies normalized feedback with actual restricted SQL credentials", async () => {
  const f = await fixture();
  await start(f);
  const m = receipt(f, "Send"),
    env = JSON.parse(m.body),
    e = JSON.parse(env.Message);
  const normalized = {
    family: "auth",
    messageId: env.MessageId,
    attempt: f.d.attempt_token,
    delivery: f.d.id,
    providerId: e.mail.messageId,
    eventType: "Send",
    occurred: e.mail.timestamp,
    mailTime: e.mail.timestamp,
    recipient: f.email,
    bounceType: null,
  };
  expect(
    (
      await one(
        runtime,
        "select private.apply_auth_email_feedback($1,$2,$3,$4,$5) outcome",
        [
          f.source.scope,
          f.source.topicArn,
          f.source.queueArn,
          m.id,
          normalized,
        ],
      )
    ).outcome,
  ).toBe("applied");
  expect((await state(f)).feedback_status).toBe("accepted");
});
