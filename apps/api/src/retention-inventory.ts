import { createHash } from "node:crypto";
import type { Pool } from "pg";
// Metadata only. This never reads account rows, decides a retention period, or
// executes erasure. FK association is not proof of data ownership.
const digest = (value: unknown) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");
export async function readRetentionInventory(pool: Pool) {
  const client = await pool.connect();
  try {
    await client.query("begin isolation level repeatable read read only");
    await client.query("set local statement_timeout = '20s'");
    const { rows: columns } = await client.query(`
    select n.nspname||'.'||c.relname as relation,a.attname as column,
      format_type(a.atttypid,a.atttypmod) as type,a.attnotnull as required,
      c.relrowsecurity as rls,a.attnum as ordinal
    from pg_class c join pg_namespace n on n.oid=c.relnamespace
    join pg_attribute a on a.attrelid=c.oid and a.attnum>0 and not a.attisdropped
    where n.nspname in ('public','private') and c.relkind in ('r','p')
      and not exists(select 1 from pg_depend d where d.classid='pg_class'::regclass
        and d.objid=c.oid and d.deptype='e')
    order by n.nspname,c.relname,a.attnum`);
    const { rows: foreignKeys } = await client.query(`
    select n.nspname||'.'||c.relname as relation,k.conname as name,
      rn.nspname||'.'||rc.relname as referenced_relation,
      array(select a.attname::text from unnest(k.conkey) with ordinality x(num,pos)
        join pg_attribute a on a.attrelid=k.conrelid and a.attnum=x.num order by x.pos) as columns,
      array(select a.attname::text from unnest(k.confkey) with ordinality x(num,pos)
        join pg_attribute a on a.attrelid=k.confrelid and a.attnum=x.num order by x.pos) as referenced_columns,
      case k.confdeltype when 'a' then 'NO ACTION' when 'r' then 'RESTRICT'
        when 'c' then 'CASCADE' when 'n' then 'SET NULL' when 'd' then 'SET DEFAULT' end as on_delete
    from pg_constraint k join pg_class c on c.oid=k.conrelid
    join pg_namespace n on n.oid=c.relnamespace
    join pg_class rc on rc.oid=k.confrelid join pg_namespace rn on rn.oid=rc.relnamespace
    where k.contype='f' and n.nspname in ('public','private')
    order by n.nspname,c.relname,k.conname`);
    // pg_attribute.attname is PostgreSQL name, whose array OID is not parsed
    // by node-postgres by default. The casts above produce text[]; fail closed
    // rather than silently classifying linked UUID fields as unlinked.
    for (const key of foreignKeys) {
      if (
        !Array.isArray(key.columns) ||
        !Array.isArray(key.referenced_columns) ||
        key.columns.length === 0 ||
        key.columns.length !== key.referenced_columns.length ||
        !key.columns.every((name: unknown) => typeof name === "string") ||
        !key.referenced_columns.every((name: unknown) => typeof name === "string")
      ) throw new Error("Invalid foreign-key column metadata");
    }
    const { rows: functions } = await client.query(`
    select p.oid::regprocedure::text as signature,pg_get_functiondef(p.oid) as definition
    from pg_proc p join pg_namespace n on n.oid=p.pronamespace
    where n.nspname='private' and p.proname in ('freeze_closing_account','finish_account_closure')
    order by signature`);
    const { rows: migrations } = await client.query(
      "select * from private.applied_migrations order by name",
    );
    await client.query("commit");

    // Shortest reverse-FK paths describe associations with a subject. An actor
    // reference and a payer reference deliberately get the same review status:
    // neither permits deleting another participant's shared record.
    const paths = new Map<string, any[]>([
      ["public.profiles", []],
      ["auth.users", []],
    ]);
    const queue = [...paths.keys()];
    for (let i = 0; i < queue.length; i++) {
      const parent = queue[i];
      for (const fk of foreignKeys.filter(
        (f) => f.referenced_relation === parent,
      )) {
        if (paths.has(fk.relation)) continue;
        paths.set(fk.relation, [fk, ...paths.get(parent)!]);
        queue.push(fk.relation);
      }
    }
    const tables = [...new Set(columns.map((c) => c.relation))].map(
      (relation) => {
        const fields = columns.filter((c) => c.relation === relation);
        const keys = foreignKeys.filter((f) => f.relation === relation);
        const linked = new Set(keys.flatMap((k) => k.columns));
        return {
          relation,
          rls: fields[0].rls,
          columns: fields.map(({ column, type, required, ordinal }) => ({
            column,
            type,
            required,
            ordinal,
          })),
          foreign_keys: keys,
          shortest_account_association: paths.get(relation) ?? null,
          // Includes harmless configuration text. It is an inspection shortlist,
          // not an assertion that every listed field contains personal data.
          unstructured_candidates: fields
            .filter((c) =>
              /^(text|character varying|jsonb?|bytea)(\[\])?/.test(c.type),
            )
            .map((c) => c.column),
          unlinked_uuid_candidates: fields
            .filter((c) => /^uuid/.test(c.type) && !linked.has(c.column))
            .map((c) => c.column),
          erasure_decision: "unreviewed",
        };
      },
    );
    const schema = { tables, foreign_keys: foreignKeys };
    const report = {
      generated_at: new Date().toISOString(),
      local_only: true,
      read_only: true,
      account_rows_read: false,
      scope:
        "Application-owned public/private tables; external surfaces need separate evidence",
      schema_sha256: digest(schema),
      migration_count: migrations.length,
      migration_manifest_sha256: digest(migrations),
      counts: {
        tables: tables.length,
        foreign_keys: foreignKeys.length,
        account_associated_tables: tables.filter(
          (t) => t.shortest_account_association !== null,
        ).length,
        tables_without_fk_account_path: tables.filter(
          (t) => t.shortest_account_association === null,
        ).length,
        tables_with_unstructured_candidates: tables.filter(
          (t) => t.unstructured_candidates.length,
        ).length,
      },
      caveats: [
        "No FK path does not mean no personal data: recipient arrays, JSON, content and polymorphic identifiers need explicit review.",
        "A reverse FK path proves association, not ownership or permission to purge shared financial or participant records.",
        "CASCADE, SET NULL and closure function presence do not prove erasure coverage.",
        "Auth, object storage, email/push/provider copies, logs and backup restoration are outside this application schema inventory.",
        "No retention period or statutory exception is inferred. Every erasure decision remains unreviewed.",
      ],
      closure_functions: functions.map((f) => ({
        signature: f.signature,
        sha256: digest(f.definition),
      })),
      ...schema,
    };
    return report;
  } catch (error) {
    await client.query("rollback");
    throw error;
  } finally {
    client.release();
  }
}
