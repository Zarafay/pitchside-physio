import { createHash } from "node:crypto";
import type { Express } from "express";
import { z } from "zod";
import { user } from "./auth.ts";
import { pool, rows, ensure } from "./db.ts";
import { safeJob, manages } from "./domain.ts";

const querySchema = z
  .object({
    q: z.string().trim().max(200).default(""),
    county: z.string().trim().max(100).default(""),
    sport: z.string().trim().max(100).default(""),
    type: z.enum(["", "fixture", "seasonal", "yearly"]).default(""),
    saved: z.enum(["0", "1"]).default("0"),
    cursor: z
      .string()
      .max(512)
      .regex(/^[A-Za-z0-9_-]+$/)
      .optional(),
  })
  .strict();
const cursorSchema = z
  .object({
    at: z.iso.datetime({ precision: 6 }),
    id: z.uuid(),
    scope: z.string().regex(/^[a-f0-9]{64}$/),
  })
  .strict();

/** Register before /jobs/:id. Filter before the bounded keyset page. */
export function opportunitySearchRoutes(app: Express) {
  app.get("/api/v1/jobs/search", async (req, res) => {
    const q = querySchema.parse(req.query);
    const viewer =
      req.user?.verification_status !== "suspended" &&
      !req.user?.admin_mfa_required
        ? req.user
        : undefined;
    if (q.saved === "1") user(req);
    const scope = createHash("sha256")
      .update(
        JSON.stringify([
          viewer?.id ?? null,
          q.q,
          q.county,
          q.sport,
          q.type,
          q.saved,
        ]),
      )
      .digest("hex");
    let cursor: z.infer<typeof cursorSchema> | null = null;
    if (q.cursor) {
      try {
        cursor = cursorSchema.parse(
          JSON.parse(Buffer.from(q.cursor, "base64url").toString("utf8")),
        );
      } catch {
        ensure(false, 400, "Invalid opportunity page.");
      }
      ensure(
        cursor?.scope === scope,
        400,
        "This page belongs to a different search.",
      );
    }
    const limit = 50;
    const list = await rows(
      pool,
      `select j.*,o.name organisation_name,
      to_char(j.starts_at at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') cursor_at,
      exists(select 1 from public.saved_jobs s where s.job_id=j.id and s.user_id=$5) saved
      from public.jobs j left join public.organisations o on o.id=j.organisation_id
      where j.status='open' and j.removed_at is null
      and (case when j.cover_type='fixture' then j.starts_at else j.application_deadline end)>clock_timestamp()
      and ($1='' or concat(j.title,' ',j.sport,' ',j.county,' ',o.name) ilike '%'||$1||'%')
      and ($2='' or j.county=$2) and ($3='' or j.sport=$3) and ($4='' or j.cover_type=$4)
      and (not $6 or exists(select 1 from public.saved_jobs s where s.job_id=j.id and s.user_id=$5))
      and ($7::timestamptz is null or (j.starts_at,j.id)>($7::timestamptz,$8::uuid))
      order by j.starts_at,j.id limit $9`,
      [
        q.q,
        q.county,
        q.sport,
        q.type,
        viewer?.id ?? null,
        q.saved === "1",
        cursor?.at ?? null,
        cursor?.id ?? null,
        limit + 1,
      ],
    );
    const page = list.slice(0, limit),
      last = page.at(-1);
    res.json({
      items: await Promise.all(
        page.map(async ({ cursor_at: _cursorAt, ...j }) => ({
          ...safeJob(j),
          saved: j.saved,
          is_owner: viewer ? await manages(pool, viewer, j) : false,
        })),
      ),
      next_cursor:
        list.length > limit && last
          ? Buffer.from(
              JSON.stringify({
                at: last.cursor_at,
                id: last.id,
                scope,
              }),
            ).toString("base64url")
          : null,
    });
  });
}
