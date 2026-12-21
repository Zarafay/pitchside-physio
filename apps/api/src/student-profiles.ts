import type { Express } from "express";
import { z } from "zod";
import { pool, one, rows, transaction, ensure, type DB } from "./db.ts";
import { user, verificationStaff } from "./auth.ts";
import { audit, emit, admins } from "./events.ts";
import { verificationActor } from "./verification-access.ts";
import { auditStaffRead } from "./staff-read-audit.ts";
const fields = [
  "institution",
  "course",
  "study_year",
  "completed_training",
  "experience_competence",
] as const;
const input = z
  .object({
    expected_user_id: z.uuid(),
    expected_revision: z.number().int().min(0),
    institution: z.string().trim().min(2).max(160),
    course: z.string().trim().min(2).max(160),
    study_year: z.number().int().min(1).max(12),
    completed_training: z.string().trim().min(3).max(3000),
    experience_competence: z.string().trim().min(10).max(3000),
  })
  .strict();
const reviewInput = z
  .object({
    expected_revision: z.number().int().positive(),
    status: z.enum(["reviewed", "needs_information"]),
    note: z.string().trim().min(10).max(2000),
  })
  .strict();
function requireStudent(p: any) {
  ensure(
    p?.account_state === "active" &&
      p.is_practitioner &&
      p.profession.toLowerCase().includes("student") &&
      p.verification_status !== "suspended",
    403,
    "An active student practitioner account is required.",
  );
}
export async function studentProfile(db: DB, id: string) {
  const record = await one(
    db,
    "select * from private.student_profiles where user_id=$1",
    [id],
  );
  const history = await rows(
    db,
    "select revision,action,document->>'review_note' review_note,created_at from private.student_profile_history where user_id=$1 order by revision desc limit 20",
    [id],
  );
  return {
    user_id: id,
    revision: 0,
    institution: "",
    course: "",
    study_year: 1,
    completed_training: "",
    experience_competence: "",
    status: "not_submitted",
    review_note: "",
    ...record,
    history,
  };
}
async function recordChange(
  db: DB,
  record: any,
  actor: string,
  action: "submitted" | "reviewed" | "more_information",
) {
  // Keep reviewer identity only in the nullable FK, never inside the snapshot.
  const document = Object.fromEntries(
    [
      ...fields,
      "revision",
      "status",
      "review_note",
      "reviewed_at",
      "updated_at",
    ].map((key) => [key, record[key]]),
  );
  const h = await one(
    db,
    "insert into private.student_profile_history(user_id,revision,action,document,actor_id) values($1,$2,$3,$4,$5) returning id",
    [record.user_id, record.revision, action, JSON.stringify(document), actor],
  );
  await audit(db, actor, "student_profile." + action, record.user_id, {
    revision: record.revision,
  });
  await emit(
    db,
    "student_profile." + action,
    "student_profile_change",
    h.id,
    actor,
    [
      record.user_id,
      ...(action === "submitted" ? await admins(db, "verification") : []),
    ],
  );
}
export async function saveStudentProfile(db: DB, id: string, body: unknown) {
  const v = input.parse(body);
  ensure(
    v.expected_user_id === id,
    409,
    "Your account changed. Reopen student information.",
  );
  requireStudent(
    await one(db, "select * from public.profiles where id=$1 for update", [id]),
  );
  const current = await one(
    db,
    "select * from private.student_profiles where user_id=$1 for update",
    [id],
  );
  ensure(
    v.expected_revision === (current?.revision ?? 0),
    409,
    "Student information changed elsewhere. Reload before saving.",
  );
  if (
    current &&
    current.status !== "needs_information" &&
    fields.every((k) => current[k] === v[k])
  )
    return { ...(await studentProfile(db, id)), unchanged: true };
  const record = await one(
    db,
    `insert into private.student_profiles(user_id,institution,course,study_year,completed_training,experience_competence) values($1,$2,$3,$4,$5,$6)
 on conflict(user_id) do update set institution=excluded.institution,course=excluded.course,study_year=excluded.study_year,completed_training=excluded.completed_training,experience_competence=excluded.experience_competence,revision=student_profiles.revision+1,status='pending',review_note='',reviewed_by=null,reviewed_at=null,updated_at=clock_timestamp() returning *`,
    [id, ...fields.map((k) => v[k])],
  );
  await recordChange(db, record, id, "submitted");
  return studentProfile(db, id);
}
export async function reviewStudentProfile(
  db: DB,
  id: string,
  actor: string,
  body: unknown,
  sessionId?: string,
) {
  const v = reviewInput.parse(body);
  const people = await rows(
    db,
    "select * from public.profiles where id=any($1::uuid[]) order by id for update",
    [[id, actor]],
  );
  requireStudent(people.find((p) => p.id === id));
  await verificationActor(db, actor, id, sessionId);
  const current = await one(
    db,
    "select * from private.student_profiles where user_id=$1 for update",
    [id],
  );
  ensure(current, 404, "Student information not submitted.");
  ensure(
    current.revision === v.expected_revision,
    409,
    "Student information changed. Reload before reviewing.",
  );
  ensure(
    current.status === "pending",
    409,
    "Only pending student information can be reviewed.",
  );
  const record = await one(
    db,
    `update private.student_profiles set status=$2,review_note=$3,reviewed_by=$4,reviewed_at=clock_timestamp(),revision=revision+1,updated_at=clock_timestamp() where user_id=$1 returning *`,
    [id, v.status, v.note, actor],
  );
  await recordChange(
    db,
    record,
    actor,
    v.status === "reviewed" ? "reviewed" : "more_information",
  );
  return studentProfile(db, id);
}
export function studentProfileRoutes(app: Express) {
  app.get("/api/v1/me/student-profile", async (req, res) => {
    const u = user(req);
    requireStudent(u);
    res.json(await studentProfile(pool, u.id));
  });
  app.patch("/api/v1/me/student-profile", async (req, res) => {
    const u = user(req);
    res.json(await transaction((db) => saveStudentProfile(db, u.id, req.body)));
  });
  app.get("/api/v1/admin/student-profiles", async (req, res) => {
    const u = verificationStaff(req),
      q = z
        .object({
          status: z
            .enum(["pending", "reviewed", "needs_information", "all"])
            .default("pending"),
          account: z.uuid().optional(),
          page: z.coerce.number().int().min(1).max(10000).default(1),
        })
        .strict()
        .parse(req.query);
    const result = await transaction(async (db) => {
      await db.query(
        "set transaction isolation level repeatable read, read only",
      );
      const where =
        "from private.student_profiles s join public.profiles p on p.id=s.user_id where p.account_state='active' and p.is_practitioner and p.verification_status<>'suspended' and p.profession ilike '%student%' and ($1='all' or s.status=$1) and ($2::uuid is null or s.user_id=$2)";
      const args = [q.status, q.account ?? null],
        total = (await one(db, "select count(*)::int n " + where, args)).n,
        page = Math.min(q.page, Math.max(1, Math.ceil(total / 25)));
      return {
        items: await rows(
          db,
          "select s.*,p.full_name,p.profession,(s.user_id<>$4::uuid) can_review " +
            where +
            " order by s.updated_at,s.user_id limit 25 offset $3",
          [...args, (page - 1) * 25, u.id],
        ),
        total,
        page,
        page_size: 25,
      };
    });
    await auditStaffRead(
      u,
      req.authSessionId,
      "student_verification_queue",
      q.account ?? null,
      "verification",
    );
    res.json(result);
  });
  app.post("/api/v1/admin/student-profiles/:id/review", async (req, res) => {
    const u = verificationStaff(req),
      id = z.uuid().parse(req.params.id);
    res.json(
      await transaction((db) =>
        reviewStudentProfile(db, id, u.id, req.body, req.authSessionId),
      ),
    );
  });
}
