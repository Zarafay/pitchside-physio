import type { Express } from "express";
import { z } from "zod";
import { auditStaffRead } from "./staff-read-audit.ts";
import { verificationActor } from "./verification-access.ts";
import { verificationStaff, user } from "./auth.ts";
import { pool, one, rows, transaction, ensure, type DB } from "./db.ts";
import { uuid } from "./domain.ts";
import { emit, audit, admins } from "./events.ts";

export const informationEvents = new Set([
  "verification.more_information",
  "verification.resubmitted",
]);
export const informationProjection = `(select jsonb_build_object('id',i.id,'question',i.question,'response',i.response,'replacement_id',i.replacement_id,'replacement_label',(select label from public.credentials where id=i.replacement_id),'created_at',i.created_at,'responded_at',i.responded_at) from private.credential_information i where i.credential_id=c.id and i.closed_at is null) as information_request`;

export async function informationContext(
  db: DB,
  event: any,
  recipient: string,
) {
  if (
    !(
      await one(
        db,
        "select private.can_read_verification_notice($1,$2) allowed",
        [event.id, recipient],
      )
    )?.allowed
  )
    return null;

  if (
    !uuid.safeParse(event.metadata?.information_id).success ||
    !Number.isInteger(event.metadata?.review_version)
  )
    return null;
  const i = await one(
    db,
    `select i.*,c.review_version,c.status,p.account_state,p.verification_status from private.credential_information i
    join public.credentials c on c.id=i.credential_id join public.profiles p on p.id=i.user_id
    where i.id=$1 and i.credential_id=$2`,
    [event.metadata?.information_id || null, event.resource_id],
  );
  if (
    !i ||
    i.closed_at ||
    i.account_state !== "active" ||
    i.verification_status === "suspended" ||
    i.review_version !== event.metadata?.review_version ||
    !event.recipient_ids.includes(recipient)
  )
    return null;
  const owner = i.user_id === recipient;
  if (event.event_type === "verification.more_information") {
    if (!owner || i.responded_at || i.status !== "needs_information")
      return null;
  } else {
    if (!i.responded_at || i.status !== "pending") return null;
    if (
      !owner &&
      !(await one(
        db,
        "select 1 from public.profiles where id=$1 and private.has_staff_permission(id,'verification')",
        [recipient],
      ))
    )
      return null;
  }
  return {
    href: owner ? "/profile?section=credentials" : "/verification?filter=pending",
    body:
      event.event_type === "verification.more_information"
        ? "The verification team needs additional information. Open your private credential review to read the request and respond. Approval is still required."
        : owner
          ? "Your response has been submitted for review. It does not approve your credential or change your eligibility."
          : "A practitioner has responded to a verification information request. Read the private review history and check any linked replacement document before deciding.",
  };
}

export async function requestInformation(
  db: DB,
  id: string,
  actor: string,
  version: number,
  question: string,
  sessionId?: string,
) {
  const c = await one(
    db,
    "select * from public.credentials where id=$1 for update",
    [id],
  );
  ensure(c, 404, "Credential not found.");
  await verificationActor(db, actor, c.user_id, sessionId);
  ensure(
    c.review_version === version,
    409,
    "This review changed. Refresh before continuing.",
  );
  ensure(
    ["pending", "rejected"].includes(c.status),
    409,
    "Information can be requested on pending or rejected evidence. An approved credential requires an explicit rejection first.",
  );
  const current = await one(
    db,
    "select * from private.credential_information where credential_id=$1 and closed_at is null",
    [id],
  );
  ensure(
    !current || current.responded_at,
    409,
    "A response is already outstanding.",
  );
  if (current)
    await db.query(
      "update private.credential_information set closed_at=now(),outcome='follow_up' where id=$1",
      [current.id],
    );
  const updated = (await one(
    db,
    "update public.credentials set status='needs_information',review_note=$2,reviewed_by=$3,reviewed_at=clock_timestamp() where id=$1 returning review_version",
    [id, question, actor],
  ))!;
  const i = (await one(
    db,
    "insert into private.credential_information(credential_id,user_id,requested_by,question,requested_version) values($1,$2,$3,$4,$5) returning id",
    [id, c.user_id, actor, question, updated.review_version],
  ))!;
  await emit(
    db,
    "verification.more_information",
    "credential",
    id,
    actor,
    [c.user_id],
    { information_id: i.id, review_version: updated.review_version },
  );
  await audit(db, actor, "credential.information_requested", id, {
    information_id: i.id,
  });
  return { ok: true, id: i.id, review_version: updated.review_version };
}

export async function respondInformation(
  db: DB,
  credential: string,
  id: string,
  actor: string,
  response: string,
  replacement: string | null,
) {
  const c = await one(
    db,
    "select * from public.credentials where id=$1 for update",
    [credential],
  );
  ensure(c && c.user_id === actor, 404, "Credential not found.");
  const i = await one(
    db,
    "select * from private.credential_information where id=$1 and credential_id=$2",
    [id, credential],
  );
  ensure(i, 404, "Information request not found.");
  if (
    i.responded_at &&
    i.response === response &&
    i.replacement_id === replacement
  )
    return { ok: true };
  ensure(
    !i.closed_at &&
      !i.responded_at &&
      c.status === "needs_information" &&
      c.review_version === i.requested_version,
    409,
    "This request has already changed. Refresh the review.",
  );
  if (replacement) {
    const r = await one(
      db,
      "select * from public.credentials where id=$1 for share",
      [replacement],
    );
    ensure(
      r && r.id !== c.id && r.user_id === actor && r.kind === c.kind,
      400,
      "Choose your own replacement document of the same credential type.",
    );
  }
  await db.query(
    "update private.credential_information set response=$2,replacement_id=$3,responded_at=now() where id=$1",
    [id, response, replacement],
  );
  const updated = (await one(
    db,
    "update public.credentials set status='pending' where id=$1 returning review_version",
    [credential],
  ))!;
  await emit(
    db,
    "verification.resubmitted",
    "credential",
    credential,
    actor,
    [actor, ...(await admins(db, "verification"))],
    { information_id: id, review_version: updated.review_version },
  );
  await audit(db, actor, "credential.information_responded", credential, {
    information_id: id,
  });
  return { ok: true };
}

export function informationRoutes(app: Express) {
  app.get("/api/v1/credentials/:id/information", async (req, res) => {
    const u = user(req),
      id = uuid.parse(req.params.id),
      page = z.coerce
        .number()
        .int()
        .min(1)
        .max(10000)
        .default(1)
        .parse(req.query.page);
    const c = await one(
      pool,
      "select user_id from public.credentials where id=$1",
      [id],
    );
    ensure(
      c &&
        (c.user_id === u.id ||
          u.is_admin ||
          u.staff_permissions?.includes("verification")),
      404,
      "Credential not found.",
    );
    const result = {
      items: await rows(
        pool,
        `select i.id,i.question,i.response,i.replacement_id,(select label from public.credentials where id=i.replacement_id) as replacement_label,i.created_at,i.responded_at,i.closed_at,i.outcome,i.decision_note from private.credential_information i where i.credential_id=$1 order by i.created_at desc,i.id desc limit 26 offset $2`,
        [id, (page - 1) * 25],
      ),
      page,
    };
    if (c.user_id !== u.id)
      await auditStaffRead(
        u,
        req.authSessionId,
        "credential_history",
        id,
        "verification",
      );
    res.setHeader("Cache-Control", "no-store");
    res.json(result);
  });
  app.post("/api/v1/admin/credentials/:id/information", async (req, res) => {
    const u = verificationStaff(req),
      id = uuid.parse(req.params.id),
      v = z
        .object({
          version: z.number().int().positive(),
          question: z.string().trim().min(10).max(2000),
        })
        .strict()
        .parse(req.body);
    res.json(
      await transaction((db) =>
        requestInformation(
          db,
          id,
          u.id,
          v.version,
          v.question,
          req.authSessionId,
        ),
      ),
    );
  });
  app.post(
    "/api/v1/credentials/:id/information/:request/respond",
    async (req, res) => {
      const u = user(req);
      ensure(u.is_practitioner, 403, "Practitioner access required.");
      const id = uuid.parse(req.params.id),
        rid = uuid.parse(req.params.request),
        v = z
          .object({
            response: z.string().trim().min(10).max(4000),
            replacement_id: uuid.nullable().default(null),
          })
          .strict()
          .parse(req.body);
      res.json(
        await transaction((db) =>
          respondInformation(db, id, rid, u.id, v.response, v.replacement_id),
        ),
      );
    },
  );
}
