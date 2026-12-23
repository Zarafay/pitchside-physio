import { liveWorkspaceSession } from "./workspace-session.ts";
import { isOperationsAlert } from "./operations-alerts.ts";
import {
  notificationWorkClassShape,
  type NotificationWorkClass,
} from "./notification-work-class.ts";
import { createHash } from "node:crypto";
import { pool, one, rows, transaction, type DB, ensure } from "./db.ts";
import { canReceive, emit, admins } from "./events.ts";
import {
  PushTransportError,
  type PushTransport,
  type PushAttempt,
} from "./push-transport.ts";
const hash = (s: string) => createHash("sha256").update(s).digest("hex");
const scopeValid = (s: string) =>
  typeof s === "string" && s.length > 0 && s.length <= 2048;
async function context(db: DB, deliveryId: string) {
  return one(
    db,
    `select d.id,d.channel,d.status,d.user_id,d.push_expires_at,n.id notification_id,n.event_id,n.category,p.email,p.notifications,p.is_admin,p.account_state,p.verification_status from private.deliveries d join public.notifications n on n.id=d.notification_id join public.profiles p on p.id=d.user_id where d.id=$1 and n.user_id=d.user_id`,
    [deliveryId],
  );
}
async function fresh(db: DB, expiresAt: unknown) {
  return !!(
    await one(db, "select $1::timestamptz>clock_timestamp() fresh", [expiresAt])
  )?.fresh;
}
async function eligible(db: DB, c: any) {
  return (
    c?.channel === "push" &&
    c.account_state === "active" &&
    c.verification_status !== "suspended" &&
    c.notifications?.push === true &&
    (await canReceive(db, c, "push"))
  );
}
async function boundDevice(
  db: DB,
  id: string,
  userId: string,
  sessionId?: string,
  tokenHash?: string,
) {
  const d = await one(
    db,
    `select d.* from private.device_tokens d where d.id=$1 and d.user_id=$2 and d.enabled and d.permission='granted' and d.expires_at>clock_timestamp()`,
    [id, userId],
  );
  if (
    !d ||
    !d.session_id ||
    (sessionId && d.session_id !== sessionId) ||
    (tokenHash && hash(d.token) !== tokenHash)
  )
    return null;
  const auth = await one(
    db,
    "select * from private.active_auth_session($1,$2)",
    [d.session_id, userId],
  );
  if (!auth) return null;
  const p = await one(
    db,
    `select p.is_admin or exists(select 1 from private.staff_access a
      where a.user_id=p.id and cardinality(a.permissions)>0) privileged
      from public.profiles p where p.id=$1`,
    [userId],
  );
  if (
    !p ||
    (p.privileged && !(await liveWorkspaceSession(db, d.session_id, userId)))
  )
    return null;
  return d;
}
export async function summarizePush(db: DB, id: string) {
  const parent = await one(
    db,
    "select id,status from private.deliveries where id=$1 for update",
    [id],
  );
  const jobs = await rows(
    db,
    "select status,attempts,feedback_status,error from private.push_jobs where delivery_id=$1",
    [id],
  );
  const statuses = jobs.map((j) => j.status);
  const status = statuses.includes("ambiguous")
    ? "ambiguous"
    : statuses.includes("failed")
      ? "failed"
      : statuses.includes("sending")
        ? "sending"
        : statuses.includes("queued")
          ? "queued"
          : statuses.includes("accepted")
            ? "accepted"
            : "suppressed";
  await db.query(
    "update private.deliveries set status=$2,attempts=$3,error=$4 where id=$1 and channel='push'",
    [
      id,
      status,
      Math.max(0, ...jobs.map((j) => j.attempts)),
      status === "ambiguous"
        ? jobs.some((j) => j.feedback_status === "review")
          ? "PUSH_FEEDBACK_REVIEW"
          : "PUSH_ACCEPTANCE_UNCERTAIN"
        : status === "failed"
          ? jobs.some((j) => j.feedback_status === "failed")
            ? "PUSH_PROVIDER_DELIVERY_FAILED"
            : "PUSH_DEVICE_FAILURE"
          : status === "suppressed" &&
              jobs.some((j) => j.error === "PUSH_EXPIRED")
            ? "PUSH_EXPIRED"
            : null,
    ],
  );
  if (
    ["failed", "ambiguous"].includes(status) &&
    !["failed", "ambiguous"].includes(parent?.status)
  ) {
    const source = await one(
      db,
      "select o.event_type from private.deliveries d join public.notifications n on n.id=d.notification_id join private.outbox o on o.id=n.event_id where d.id=$1",
      [id],
    );
    if (source && !isOperationsAlert(source.event_type))
      await emit(
        db,
        "ops.delivery_dead_letter",
        "operations",
        id,
        null,
        await admins(db),
        { stage: "push", outcome: status },
      );
  }
}
async function planLockedPush(
  db: DB,
  parent: any,
  scope: string,
): Promise<string[]> {
  const deliveryId = parent?.id;
  ensure(parent, 404, "Push delivery not found");
  const previous = await rows(
    db,
    "select id,provider_scope from private.push_jobs where delivery_id=$1",
    [deliveryId],
  );
  ensure(
    previous.every((j) => j.provider_scope === scope),
    409,
    "Push provider binding changed",
  );
  if (parent.status !== "unsupported") return previous.map((j) => j.id);
  if (!(await fresh(db, parent.push_expires_at))) {
    await db.query(
      "update private.deliveries set status='suppressed',error='PUSH_EXPIRED' where id=$1",
      [deliveryId],
    );
    return [];
  }
  const c = await context(db, deliveryId);
  if (await eligible(db, c)) {
    const devices = await rows(
      db,
      "select id from private.device_tokens where user_id=$1 and enabled order by id limit 20",
      [c.user_id],
    );
    for (const candidate of devices) {
      const d = await boundDevice(db, candidate.id, c.user_id);
      if (!d) continue;
      await db.query(
        "insert into private.push_jobs(delivery_id,device_id,user_id,session_id,token_hash,provider_scope) values($1,$2,$3,$4,$5,$6) on conflict do nothing",
        [deliveryId, d.id, c.user_id, d.session_id, hash(d.token), scope],
      );
    }
  }
  await summarizePush(db, deliveryId);
  return (
    await rows(db, "select id from private.push_jobs where delivery_id=$1", [
      deliveryId,
    ])
  ).map((j) => j.id);
}
// Explicit internal boundaries; local runtime does not activate SNS.
export async function planPush(deliveryId: string, scope: string) {
  ensure(scopeValid(scope), 400, "Invalid push transport scope");
  return transaction(async (db) =>
    planLockedPush(
      db,
      await one(
        db,
        "select * from private.deliveries where id=$1 and channel='push' for update",
        [deliveryId],
      ),
      scope,
    ),
  );
}
export async function planNextPush(
  scope: string,
  workClass?: NotificationWorkClass,
) {
  notificationWorkClassShape.optional().parse(workClass);
  ensure(scopeValid(scope), 400, "Invalid push transport scope");
  return transaction(async (db) => {
    const parent = await one(
      db,
      `select d.* from private.deliveries d left join private.push_plan_failures f on f.delivery_id=d.id
       where d.channel='push' and d.status='unsupported' and d.push_expires_at>statement_timestamp()
       and (f.delivery_id is null or (f.attempts<6 and f.next_attempt_at<=statement_timestamp()))
       and ($1::text is null or exists(select 1 from public.notifications n join private.outbox o on o.id=n.event_id where n.id=d.notification_id and private.notification_work_class(o.event_type)=$1))
       order by d.push_expires_at,d.id for update of d skip locked limit 1`,
      [workClass ?? null],
    );
    if (!parent) return null;
    // Keep the parent lock outside the savepoint. Partial device work and its
    // summaries roll back together before recording a redacted retry receipt.
    await db.query("savepoint push_plan");
    try {
      const jobs = await planLockedPush(db, parent, scope);
      await db.query("release savepoint push_plan");
      return {
        deliveryId: parent.id as string,
        jobs,
        outcome: "planned" as const,
      };
    } catch {
      await db.query("rollback to savepoint push_plan");
      const failure = await one(
        db,
        `insert into private.push_plan_failures(delivery_id,attempts,next_attempt_at)
        values($1,1,clock_timestamp()+interval '5 seconds')
        on conflict(delivery_id) do update set attempts=push_plan_failures.attempts+1,
        next_attempt_at=clock_timestamp()+make_interval(secs=>least(60,5*power(2,push_plan_failures.attempts))::int),
        updated_at=clock_timestamp() returning attempts`,
        [parent.id],
      );
      const expired = !(await fresh(db, parent.push_expires_at));
      const terminal = failure.attempts >= 6;
      await db.query(
        "update private.deliveries set status=$2,error=$3,attempts=$4 where id=$1",
        [
          parent.id,
          expired ? "suppressed" : terminal ? "failed" : "unsupported",
          expired
            ? "PUSH_EXPIRED"
            : terminal
              ? "PUSH_PLANNING_FAILED"
              : "PUSH_PLANNING_RETRY",
          failure.attempts,
        ],
      );
      if (terminal && !expired) {
        const source = await one(
          db,
          "select o.event_type from public.notifications n join private.outbox o on o.id=n.event_id where n.id=$1",
          [parent.notification_id],
        );
        if (source && !isOperationsAlert(source.event_type))
          await emit(
            db,
            "ops.delivery_dead_letter",
            "operations",
            parent.id,
            null,
            await admins(db),
            { stage: "push_planning", outcome: "failed" },
          );
      }
      await db.query("release savepoint push_plan");
      return {
        deliveryId: parent.id as string,
        jobs: [] as string[],
        outcome: expired
          ? ("expired" as const)
          : terminal
            ? ("failed" as const)
            : ("retrying" as const),
      };
    }
  });
}
export async function expireUnplannedPush(limit = 100) {
  ensure(
    Number.isInteger(limit) && limit >= 1 && limit <= 100,
    400,
    "Invalid push expiry batch size",
  );
  return transaction(async (db) => {
    const result = await db.query(
      `with due as (
      select id from private.deliveries where channel='push' and status='unsupported' and push_expires_at<=clock_timestamp()
      order by push_expires_at,id for update skip locked limit $1
    ) update private.deliveries d set status='suppressed',error='PUSH_EXPIRED' from due where d.id=due.id returning d.id`,
      [limit],
    );
    return result.rowCount ?? 0;
  });
}
export async function claimPush(
  scope: string,
  jobId?: string,
  workClass?: NotificationWorkClass,
): Promise<PushAttempt | undefined> {
  notificationWorkClassShape.optional().parse(workClass);
  ensure(scopeValid(scope), 400, "Invalid push transport scope");
  return transaction(async (db) => {
    const candidates = await rows(
      db,
      "select j.id,j.delivery_id from private.push_jobs j where provider_scope=$1 and ($2::uuid is null or j.id=$2) and status='queued' and next_attempt_at<=clock_timestamp() and attempts<6 and ($3::text is null or exists(select 1 from private.deliveries d join public.notifications n on n.id=d.notification_id join private.outbox o on o.id=n.event_id where d.id=j.delivery_id and private.notification_work_class(o.event_type)=$3)) order by next_attempt_at,j.id limit 40",
      [scope, jobId ?? null, workClass ?? null],
    );
    for (const candidate of candidates) {
      // Parent -> child is shared with account closure's cascading deletion.
      if (
        !(await one(
          db,
          "select id from private.deliveries where id=$1 for update skip locked",
          [candidate.delivery_id],
        ))
      )
        continue;
      const j = await one(
        db,
        "select * from private.push_jobs where id=$1 and provider_scope=$2 and status='queued' and next_attempt_at<=clock_timestamp() and attempts<6 for update skip locked",
        [candidate.id, scope],
      );
      if (!j) continue;
      const r = await one(
        db,
        "update private.push_jobs set status='sending',attempts=attempts+1,claim_token=gen_random_uuid(),lease_expires_at=clock_timestamp()+interval '60 seconds',preparing_at=null,started_at=null,device_revision=null,error=null,updated_at=clock_timestamp() where id=$1 returning id,claim_token",
        [j.id],
      );
      await summarizePush(db, j.delivery_id);
      return { jobId: r.id, claimToken: r.claim_token };
    }
  });
}
async function finish(
  a: PushAttempt,
  scope: string,
  outcome:
    | "accepted"
    | "suppressed"
    | "retryable"
    | "permanent"
    | "ambiguous"
    | "invalid_token"
    | "expired",
  messageId?: string,
) {
  await transaction(async (db) => {
    const target = await one(
      db,
      "select * from private.push_jobs where id=$1 and claim_token=$2 and provider_scope=$3 and status='sending'",
      [a.jobId, a.claimToken, scope],
    );
    if (!target) return;
    if (outcome === "invalid_token") {
      await db.query("select id from public.profiles where id=$1 for share", [
        target.user_id,
      ]);
      await db.query(
        "select id from private.device_tokens where id=$1 for update",
        [target.device_id],
      );
    }
    if (
      !(await one(
        db,
        "select id from private.deliveries where id=$1 for update",
        [target.delivery_id],
      ))
    )
      return;
    const j = await one(
      db,
      "select * from private.push_jobs where id=$1 and claim_token=$2 and provider_scope=$3 and status='sending' for update",
      [a.jobId, a.claimToken, scope],
    );
    if (!j) return;
    const status =
      outcome === "expired"
        ? "suppressed"
        : outcome === "retryable"
          ? j.attempts < 6
            ? "queued"
            : "failed"
          : outcome === "permanent" || outcome === "invalid_token"
            ? "failed"
            : outcome;
    if (outcome === "invalid_token")
      await db.query(
        "update private.device_tokens set enabled=false,session_id=null,revision=revision+1,updated_at=clock_timestamp() where id=$1 and user_id=$2 and session_id=$3 and revision=$4 and encode(sha256(convert_to(token,'UTF8')),'hex')=$5",
        [j.device_id, j.user_id, j.session_id, j.device_revision, j.token_hash],
      );
    if (j.started_at && outcome !== "suppressed")
      await db.query(
        "update private.push_attempts set outcome=$2,provider_id=$3,finished_at=clock_timestamp() where id=$1 and outcome is null",
        [a.claimToken, outcome, messageId ?? null],
      );
    await db.query(
      "update private.push_jobs set status=$2,provider_id=$3,error=$4,claim_token=null,lease_expires_at=null,next_attempt_at=clock_timestamp()+make_interval(secs=>least(900,30*power(2,attempts-1))::integer),updated_at=clock_timestamp() where id=$1",
      [
        j.id,
        status,
        messageId ?? null,
        ["accepted", "suppressed"].includes(outcome)
          ? null
          : `PUSH_${outcome.toUpperCase()}`,
      ],
    );
    await summarizePush(db, j.delivery_id);
  });
}
export async function deliverPush(a: PushAttempt, t: PushTransport) {
  let started = false;
  try {
    const j = await one(
      pool,
      "update private.push_jobs set preparing_at=clock_timestamp() where id=$1 and claim_token=$2 and provider_scope=$3 and status='sending' and lease_expires_at>clock_timestamp() and started_at is null and preparing_at is null returning *",
      [a.jobId, a.claimToken, t.scope],
    );
    if (!j) return;
    let c = await context(pool, j.delivery_id),
      d = await boundDevice(
        pool,
        j.device_id,
        j.user_id,
        j.session_id,
        j.token_hash,
      );
    if (c && !(await fresh(pool, c.push_expires_at))) {
      await finish(a, t.scope, "expired");
      return;
    }
    if (!d || !(await eligible(pool, c))) {
      await finish(a, t.scope, "suppressed");
      return;
    }
    if (!(await fresh(pool, c.push_expires_at))) {
      await finish(a, t.scope, "expired");
      return;
    }
    // Persist revision before endpoint checks so an invalid old token cannot revoke a newer one.
    await pool.query(
      "update private.push_jobs set device_revision=$3 where id=$1 and claim_token=$2 and started_at is null",
      [j.id, a.claimToken, d.revision],
    );
    const prepared = await t.prepare(
      { platform: d.platform, token: d.token },
      a,
    );
    let expiredDuringPreparation = false;
    const notice = await transaction(async (db) => {
      // Match profile/session/device lock order used by account closure and registration.
      await db.query("select id from public.profiles where id=$1 for share", [
        j.user_id,
      ]);
      if (
        !(
          await one(db, "select private.lock_device_session($1,$2) active", [
            j.session_id,
            j.user_id,
          ])
        )?.active
      )
        return null;
      await db.query(
        "select id from private.device_tokens where id=$1 for share",
        [j.device_id],
      );
      if (
        !(await one(
          db,
          "select id from private.deliveries where id=$1 for update",
          [j.delivery_id],
        ))
      )
        return null;
      const current = await one(
        db,
        "select * from private.push_jobs where id=$1 and claim_token=$2 and provider_scope=$3 and status='sending' and started_at is null and lease_expires_at>clock_timestamp() for update",
        [a.jobId, a.claimToken, t.scope],
      );
      if (!current) return null;
      const latest = await boundDevice(
          db,
          j.device_id,
          j.user_id,
          j.session_id,
          j.token_hash,
        ),
        ctx = await context(db, j.delivery_id);
      if (
        !latest ||
        latest.revision !== d.revision ||
        !(await eligible(db, ctx))
      )
        return null;
      if (!(await fresh(db, ctx.push_expires_at))) {
        expiredDuringPreparation = true;
        return null;
      }
      await db.query(
        "insert into private.push_attempts(id,job_id,device_revision,endpoint) values($1,$2,$3,$4)",
        [a.claimToken, j.id, d.revision, prepared.endpoint],
      );
      await db.query(
        "update private.push_jobs set started_at=clock_timestamp(),updated_at=clock_timestamp() where id=$1",
        [j.id],
      );
      return {
        notificationId: ctx.notification_id,
        recipientId: j.user_id,
        expiresAt: new Date(ctx.push_expires_at).getTime(),
      };
    });
    if (!notice) {
      await finish(
        a,
        t.scope,
        expiredDuringPreparation ? "expired" : "suppressed",
      );
      return;
    }
    started = true;
    const result = await t.send(notice, a);
    if (!result.messageId || result.messageId.length > 256)
      throw new PushTransportError("ambiguous");
    await finish(a, t.scope, "accepted", result.messageId);
  } catch (e) {
    const outcome =
      e instanceof PushTransportError
        ? e.outcome
        : started
          ? "ambiguous"
          : "retryable";
    await finish(a, t.scope, outcome);
  }
}
export async function recoverPushClaims(scope: string) {
  return transaction(async (db) => {
    const candidates = await rows(
      db,
      "select id,delivery_id from private.push_jobs where provider_scope=$1 and status='sending' and lease_expires_at<=clock_timestamp() order by delivery_id,id limit 100",
      [scope],
    );
    let recovered = 0;
    for (const candidate of candidates) {
      if (
        !(await one(
          db,
          "select id from private.deliveries where id=$1 for update skip locked",
          [candidate.delivery_id],
        ))
      )
        continue;
      const j = await one(
        db,
        "select * from private.push_jobs where id=$1 and provider_scope=$2 and status='sending' and lease_expires_at<=clock_timestamp() for update skip locked",
        [candidate.id, scope],
      );
      if (!j) continue;
      const status = j.started_at
        ? "ambiguous"
        : j.attempts < 6
          ? "queued"
          : "failed";
      if (j.started_at)
        await db.query(
          "update private.push_attempts set outcome='ambiguous',finished_at=clock_timestamp() where id=$1 and outcome is null",
          [j.claim_token],
        );
      await db.query(
        "update private.push_jobs set status=$2,error=$3,claim_token=null,lease_expires_at=null,next_attempt_at=clock_timestamp(),updated_at=clock_timestamp() where id=$1",
        [
          j.id,
          status,
          j.started_at ? "PUSH_ACCEPTANCE_UNCERTAIN" : "PUSH_LEASE_EXPIRED",
        ],
      );
      await summarizePush(db, j.delivery_id);
      recovered++;
    }
    return recovered;
  });
}
