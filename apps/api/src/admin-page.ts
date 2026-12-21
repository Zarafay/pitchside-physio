import { createHash } from "node:crypto";
import { z } from "zod";
import { adminQueuePageSize } from "@pitchside/contracts/admin-queues";
import { one, rows, ensure, type DB } from "./db.ts";

// Callers supply fixed SQL and a read-only repeatable-read transaction.
export type AdminPageSource = {
  sql: string;
  filters?: Record<string, string>;
  newest?: boolean;
  textId?: boolean;
  parameters?: unknown[];
};
export const adminPageQuery = z
  .object({
    q: z.string().trim().max(160).default(""),
    filter: z.string().max(40).optional(),
    after: z.string().max(8192).optional(),
    before: z.string().max(8192).optional(),
  })
  .strict();
const cursorShape = z
  .object({
    v: z.literal(1),
    scope: z.string().length(64),
    time: z.iso.datetime({ precision: 6 }),
    id: z.string().min(1).max(4096),
  })
  .strict();
const timestamp = `to_char(queue_time at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
export async function readAdminPage(
  db: DB,
  source: AdminPageSource,
  allowedFilters: readonly (readonly [string, string])[],
  scopeParts: string[],
  input: unknown,
) {
  const v = adminPageQuery.parse(input);
  ensure(!(v.after && v.before), 400, "Use one cursor direction.");
  const filter = v.filter ?? allowedFilters[0][0];
  ensure(
    allowedFilters.some(([key]) => key === filter),
    400,
    "Choose a valid queue filter.",
  );
  const scope = createHash("sha256")
    .update(JSON.stringify([...scopeParts, filter, v.q]))
    .digest("hex");
  const raw = v.after ?? v.before;
  let cursor: z.infer<typeof cursorShape> | null = null;
  if (raw) {
    try {
      ensure(/^[A-Za-z0-9_-]+$/.test(raw), 400, "Invalid queue cursor.");
      cursor = cursorShape.parse(
        JSON.parse(Buffer.from(raw, "base64url").toString("utf8")),
      );
    } catch {
      ensure(false, 400, "Invalid queue cursor.");
    }
    ensure(
      cursor.scope === scope,
      400,
      "This cursor belongs to a different queue or filter.",
    );
    if (!source.textId) z.uuid().parse(cursor.id);
  }
  const where = `($1='' or search_text ilike $2) and (${source.filters?.[filter] ?? "true"})`;
  const params = [v.q, `%${v.q.replace(/[\\%_]/g, "\\$&")}%`];
  const base = [...params, ...(source.parameters ?? [])];
  const position = base.length + 1;
  const id = source.textId ? 'id collate "C"' : "id";
  const cast = source.textId ? "text" : "uuid";
  const forward = source.newest ? "<" : ">";
  const backwards = source.newest ? ">" : "<";
  const compare = v.before ? backwards : forward;
  const desc = !!source.newest !== !!v.before;
  const boundary = cursor
    ? `and (queue_time,${id}) ${compare} ($${position}::timestamptz,$${position + 1}::${cast})`
    : "";
  let items = await rows(
    db,
    `with queue as (${source.sql}) select *,${timestamp} cursor_time from queue where ${where} ${boundary} order by queue_time ${desc ? "desc" : "asc"},${id} ${desc ? "desc" : "asc"} limit ${adminQueuePageSize}`,
    [...base, ...(cursor ? [cursor.time, cursor.id] : [])],
  );
  if (v.before) items.reverse();
  const first = items[0],
    last = items.at(-1);
  const counts = await one(
    db,
    `with queue as (${source.sql}) select count(*)::int total,
      coalesce(bool_or((queue_time,${id}) ${backwards} ($${position}::timestamptz,$${position + 1}::${cast})),false) has_previous,
      coalesce(bool_or((queue_time,${id}) ${forward} ($${position + 2}::timestamptz,$${position + 3}::${cast})),false) has_next
      from queue where ${where}`,
    [
      ...base,
      first?.cursor_time ?? null,
      first?.id ?? null,
      last?.cursor_time ?? null,
      last?.id ?? null,
    ],
  );
  const encode = (row: any) =>
    Buffer.from(
      JSON.stringify({ v: 1, scope, time: row.cursor_time, id: row.id }),
    ).toString("base64url");
  return {
    items: items.map(
      ({ queue_time, cursor_time, search_text, ...item }) => item,
    ),
    total: counts.total,
    page_size: adminQueuePageSize,
    previous_cursor: counts.has_previous ? encode(first) : null,
    next_cursor: counts.has_next ? encode(last) : null,
    reset_required: !!cursor && !items.length,
    filter,
    order: source.newest ? "newest_first" : "oldest_first",
  };
}
