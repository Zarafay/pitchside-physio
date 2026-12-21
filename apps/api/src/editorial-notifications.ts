import type { Express } from "express";
import { z } from "zod";
import { one, rows, pool, transaction, ensure, type DB } from "./db.ts";
import { admin } from "./auth.ts";
import { auditStaffRead } from "./staff-read-audit.ts";
import { emit } from "./events.ts";
import {
  editorialEventTypes,
  editorialActions,
  editorialSurfaces,
  editorialEditorPath,
  type EditorialSurface,
  type EditorialAction,
} from "@pitchside/contracts/editorial";
export const editorialEvents = new Set(editorialEventTypes);
export async function recordEditorialChange(
  db: DB,
  surface: EditorialSurface,
  subject: string,
  revision: number,
  action: EditorialAction,
  actorId: string,
  historyId: string | null = null,
) {
  const audience = await rows(
    db,
    "select id from public.profiles where is_admin and account_state='active' and verification_status<>'suspended' order by id",
  );
  const ids = audience.map((p) => p.id);
  ensure(ids.includes(actorId), 403, "Current administrator access required.");
  const receipt = await one(
    db,
    "insert into private.editorial_changes(surface,subject_key,revision,action,history_id,actor_id,recipient_ids) values($1,$2,$3,$4,$5,$6,$7) on conflict(surface,subject_key,revision) do nothing returning id",
    [surface, subject, revision, action, historyId, actorId, ids],
  );
  if (!receipt) return false;
  await emit(
    db,
    `editorial.${surface}_${action}`,
    "editorial_change",
    receipt.id,
    actorId,
    ids,
  );
  return receipt.id as string;
}
export async function editorialNoticeContext(
  db: DB,
  event: any,
  viewer: string,
) {
  if (
    !editorialEvents.has(event.event_type) ||
    event.resource_type !== "editorial_change"
  )
    return null;
  const change = await one(
    db,
    `select c.id,c.surface,c.action,c.revision from private.outbox o join private.editorial_changes c on c.id=o.resource_id where o.id=$1 and o.resource_id=$2 and o.event_type=$3 and private.can_read_editorial_notice(o.id,$4)`,
    [event.id, event.resource_id, event.event_type, viewer],
  );
  if (!change) return null;
  return {
    href: `/admin?tab=content_changes&change=${change.id}`,
    body: `${editorialSurfaces[change.surface as EditorialSurface]}: ${editorialActions[change.action as EditorialAction].toLowerCase()} at revision ${change.revision}. This records a completed change; open the protected workspace to review the current version.`,
  };
}
const projection =
  "c.id,c.surface,c.subject_key,c.revision,c.action,c.created_at,p.full_name actor_name";
export function editorialRoutes(app: Express) {
  app.get("/api/v1/admin/content-changes", async (req, res) => {
    const actor = admin(req),
      q = z
        .object({
          page: z.coerce.number().int().min(1).max(10000).default(1),
          surface: z
            .enum(["all", "content", "policy", "article"])
            .default("all"),
        })
        .strict()
        .parse(req.query);
    const result = await transaction(async (db) => {
      await db.query(
        "set transaction isolation level repeatable read, read only",
      );
      const from =
        "from private.editorial_changes c left join public.profiles p on p.id=c.actor_id where ($1='all' or c.surface=$1) and private.editorial_source_exists(c.id)";
      const total = (
          await one(db, `select count(*)::int n ${from}`, [q.surface])
        ).n,
        page = Math.min(q.page, Math.max(1, Math.ceil(total / 25)));
      return {
        items: await rows(
          db,
          `select ${projection} ${from} order by c.created_at desc,c.id limit 25 offset $2`,
          [q.surface, (page - 1) * 25],
        ),
        page,
        total,
        page_size: 25,
      };
    });
    await auditStaffRead(
      actor,
      req.authSessionId,
      "admin_editorial_changes",
      null,
      "admin",
    );
    res.setHeader("Cache-Control", "no-store");
    res.json(result);
  });
  app.get("/api/v1/admin/content-changes/:id", async (req, res) => {
    const actor = admin(req),
      id = z.uuid().parse(req.params.id);
    const result = await transaction(async (db) => {
      await db.query(
        "set transaction isolation level repeatable read, read only",
      );
      const c = await one(
        db,
        `select ${projection} from private.editorial_changes c left join public.profiles p on p.id=c.actor_id where c.id=$1 and private.editorial_source_exists(c.id)`,
        [id],
      );
      ensure(c, 404, "Content change not found");
      const current =
        c.surface === "content"
          ? await one(
              db,
              "select revision,published_at from private.site_content where id",
            )
          : c.surface === "policy"
            ? await one(
                db,
                "select revision,published_revision,published_at,published is not null is_published from private.policy_pages where slug=$1",
                [c.subject_key],
              )
            : await one(
                db,
                "select revision,published_revision,published_at,published is not null is_published from private.articles where id=$1",
                [c.subject_key],
              );
      return {
        ...c,
        current,
        editor_href: editorialEditorPath(c.surface, c.subject_key),
      };
    });
    await auditStaffRead(
      actor,
      req.authSessionId,
      "admin_editorial_changes",
      id,
      "admin",
    );
    res.setHeader("Cache-Control", "no-store");
    res.json(result);
  });
}
