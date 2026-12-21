import type { DB } from "../../apps/api/src/db.ts";
// Identifiers come only from pg_catalog, but are still quoted as identifiers.
const identifier = (value: string) => '"' + value.replaceAll('"', '""') + '"';
const literal = (value: string) => "'" + value.replaceAll("'", "''") + "'";
export const backupSchemas = ["public", "private", "auth", "storage"] as const;
const schemas = backupSchemas.map(literal).join(",");
const hash = (value: string) =>
  `encode(sha256(convert_to((${value})::text,'UTF8')),'hex')`;
const aggregate = (value: string) =>
  hash(
    `coalesce(string_agg((${value})::text,'' order by (${value})::text),'')`,
  );
const acl = (value: string) =>
  `(select jsonb_agg(document order by document::text) from (select jsonb_build_array(pg_get_userbyid(x.grantor),case when x.grantee=0 then 'PUBLIC' else pg_get_userbyid(x.grantee) end,x.privilege_type,x.is_grantable) document from aclexplode(case when cardinality(${value})>0 then ${value} else null::aclitem[] end) x) grants)`;
export async function backupRelations(db: DB) {
  return (
    await db.query(
      `select n.nspname schema,c.relname name from pg_class c join pg_namespace n on n.oid=c.relnamespace where n.nspname in(${schemas}) and c.relkind in('r','p','m') order by n.nspname,c.relname`,
    )
  ).rows as { schema: string; name: string }[];
}
export function backupManifestSQL(
  relations: { schema: string; name: string }[],
) {
  if (!relations.length) throw Error("No backup relations found");
  const counts = relations
    .map((r) => {
      const table = identifier(r.schema) + "." + identifier(r.name),
        key = literal(r.schema + "." + r.name);
      return `select ${key} relation,count(*)::text rows,${aggregate(hash("to_jsonb(t)"))} data_sha256 from only ${table} t`;
    })
    .join(" union all ");
  return `with relation_rows as (${counts}),
 relation_metadata as (
 select n.nspname||'.'||c.relname relation,
 jsonb_build_object('kind',c.relkind,'owner',pg_get_userbyid(c.relowner),'rls',c.relrowsecurity,'force_rls',c.relforcerowsecurity,'replica_identity',c.relreplident,'options',c.reloptions,'persistence',c.relpersistence,'partition',pg_get_expr(c.relpartbound,c.oid,true),
 'columns',(select jsonb_agg(jsonb_build_array(a.attname,format_type(a.atttypid,a.atttypmod),a.attnotnull,a.attidentity,a.attgenerated,pg_get_expr(d.adbin,d.adrelid,true),${acl("a.attacl")},a.attstorage,a.attcompression,cn.nspname||'.'||co.collname) order by a.attnum) from pg_attribute a left join pg_attrdef d on d.adrelid=a.attrelid and d.adnum=a.attnum left join pg_collation co on co.oid=a.attcollation left join pg_namespace cn on cn.oid=co.collnamespace where a.attrelid=c.oid and a.attnum>0 and not a.attisdropped),
 'constraints',(select jsonb_agg(jsonb_build_array(conname,pg_get_constraintdef(oid,true),convalidated,condeferrable,condeferred) order by conname) from pg_constraint where conrelid=c.oid),
 'acl',${acl("coalesce(c.relacl,acldefault('r',c.relowner))")},
 'indexes',(select jsonb_agg(jsonb_build_array(pg_get_indexdef(i.indexrelid),i.indisvalid,i.indisready) order by ci.relname) from pg_index i join pg_class ci on ci.oid=i.indexrelid where i.indrelid=c.oid),
 'policies',(select jsonb_agg(jsonb_build_array(policyname,permissive,roles,cmd,qual,with_check) order by policyname) from pg_policies where schemaname=n.nspname and tablename=c.relname),
 'triggers',(select jsonb_agg(jsonb_build_array(tgname,pg_get_triggerdef(oid,true),tgenabled,tgdeferrable,tginitdeferred) order by tgname) from pg_trigger where tgrelid=c.oid and not tgisinternal),
 'parents',(select jsonb_agg(pn.nspname||'.'||pc.relname order by pn.nspname,pc.relname) from pg_inherits i join pg_class pc on pc.oid=i.inhparent join pg_namespace pn on pn.oid=pc.relnamespace where i.inhrelid=c.oid),
 'view',case when c.relkind in('v','m') then pg_get_viewdef(c.oid,true) else null end) document
 from pg_class c join pg_namespace n on n.oid=c.relnamespace where n.nspname in(${schemas}) and c.relkind in('r','p','m','v')
 ), functions as (
 select jsonb_build_array(n.nspname,p.proname,pg_get_function_identity_arguments(p.oid),pg_get_userbyid(p.proowner),pg_get_functiondef(p.oid),${acl("coalesce(p.proacl,acldefault('f',p.proowner))")},p.proleakproof,p.proparallel) document
 from pg_proc p join pg_namespace n on n.oid=p.pronamespace where n.nspname in(${schemas}) and p.prokind in('f','p')
 ), sequences as (
 select jsonb_build_array(n.nspname,c.relname,pg_get_userbyid(c.relowner),${acl("coalesce(c.relacl,acldefault('S',c.relowner))")},format_type(s.seqtypid,null),s.seqstart::text,s.seqincrement::text,s.seqmin::text,s.seqmax::text,s.seqcache::text,s.seqcycle,
 (select jsonb_agg(jsonb_build_array(rn.nspname,rc.relname,a.attname,d.deptype) order by rn.nspname,rc.relname,a.attname) from pg_depend d join pg_class rc on rc.oid=d.refobjid join pg_namespace rn on rn.oid=rc.relnamespace join pg_attribute a on a.attrelid=rc.oid and a.attnum=d.refobjsubid where d.objid=c.oid and d.classid='pg_class'::regclass and d.refclassid='pg_class'::regclass and d.deptype in('a','i'))) document
 from pg_sequence s join pg_class c on c.oid=s.seqrelid join pg_namespace n on n.oid=c.relnamespace where n.nspname in(${schemas})
 ), types as (
 select jsonb_build_array(n.nspname,t.typname,t.typtype,pg_get_userbyid(t.typowner),${acl("coalesce(t.typacl,acldefault('T',t.typowner))")},t.typnotnull,format_type(t.typbasetype,t.typtypmod),t.typdefault,
 (select jsonb_agg(enumlabel order by enumsortorder) from pg_enum where enumtypid=t.oid),
 (select jsonb_agg(jsonb_build_array(conname,pg_get_constraintdef(oid,true)) order by conname) from pg_constraint where contypid=t.oid)) document
 from pg_type t join pg_namespace n on n.oid=t.typnamespace where n.nspname in(${schemas}) and t.typtype in('e','d')
 ), namespaces as (
 select jsonb_build_array(nspname,pg_get_userbyid(nspowner),${acl("coalesce(nspacl,acldefault('n',nspowner))")}) document from pg_namespace where nspname in(${schemas})
 )
 select jsonb_build_object(
 'version',1,'schemas',jsonb_build_array(${schemas}),
 'relations',(select jsonb_agg(jsonb_build_object('relation',m.relation,'rows',r.rows,'data_sha256',r.data_sha256,'schema_sha256',${hash("m.document")}) order by m.relation) from relation_metadata m left join relation_rows r using(relation)),
 'functions',(select jsonb_build_object('count',count(*),'sha256',${aggregate(hash("document"))}) from functions),
 'sequences',(select jsonb_build_object('count',count(*),'sha256',${aggregate(hash("document"))}) from sequences),
 'types',(select jsonb_build_object('count',count(*),'sha256',${aggregate(hash("document"))}) from types),
 'namespace_sha256',(select ${aggregate(hash("document"))} from namespaces),
 'extensions',(select jsonb_agg(jsonb_build_array(e.extname,e.extversion,n.nspname) order by e.extname) from pg_extension e join pg_namespace n on n.oid=e.extnamespace)) manifest`;
}
export async function readBackupManifest(db: DB, sql?: string) {
  // Caller owns a transaction. Stable rendering excludes session timezone and
  // search_path differences from function/default/index and row digests.
  await db.query("set local timezone='UTC'");
  await db.query("set local search_path=pg_catalog");
  return (await db.query(sql ?? backupManifestSQL(await backupRelations(db))))
    .rows[0].manifest;
}
export function backupManifestDifferences(
  expected: any,
  actual: any,
): string[] {
  const differences: string[] = [];
  if (expected?.version !== actual?.version)
    differences.push("manifest.version");
  for (const key of [
    "schemas",
    "functions",
    "sequences",
    "types",
    "namespace_sha256",
    "extensions",
  ])
    if (JSON.stringify(expected?.[key]) !== JSON.stringify(actual?.[key]))
      differences.push("manifest." + key);
  const a = new Map<string, any>(
      (expected?.relations ?? []).map((r: any) => [r.relation, r]),
    ),
    b = new Map<string, any>(
      (actual?.relations ?? []).map((r: any) => [r.relation, r]),
    );
  for (const name of new Set([...a.keys(), ...b.keys()]))
    if (JSON.stringify(a.get(name)) !== JSON.stringify(b.get(name)))
      differences.push("relation:" + name);
  return differences;
}
