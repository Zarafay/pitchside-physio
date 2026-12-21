import type pg from "pg";

export async function assertRuntimeRole(client: pg.ClientBase) {
  const role = (
    await client.query(`select current_user as name,
    rolsuper,rolcreatedb,rolcreaterole,rolreplication,rolbypassrls
    from pg_roles where rolname=current_user`)
  ).rows[0];
  if (
    role?.name !== "pitchside_api" ||
    role.rolsuper ||
    role.rolcreatedb ||
    role.rolcreaterole ||
    role.rolreplication ||
    role.rolbypassrls
  )
    throw Object.assign(
      new Error(
        "API connections require the restricted Pitchside runtime role.",
      ),
      { code: "UNSAFE_RUNTIME_ROLE" },
    );
}
