import type pg from "pg";

export async function assertProjectDatabase(
  client: pg.ClientBase,
  bootstrap = false,
  identity = "pitchside-physio-local-v1",
) {
  const table = (
    await client.query("select to_regclass('private.runtime_identity') as id")
  ).rows[0].id;
  if (table) {
    const marker = await client.query(
      "select project_key from private.runtime_identity where singleton",
    );
    if (marker.rows[0]?.project_key === identity) return;
  } else if (bootstrap) {
    // Explicit migration runs can initialise an empty DB or upgrade this
    // project's earlier schema. Never adopt an unrelated populated schema.
    const schema = (
      await client.query(
        "select to_regclass('public.profiles') as profiles,to_regclass('public.jobs') as jobs,to_regclass('private.applied_migrations') as migrations",
      )
    ).rows[0];
    if (!schema.profiles && !schema.jobs) return;
    if (
      schema.migrations &&
      (
        await client.query(
          "select 1 from private.applied_migrations where name='202612020001_core.sql'",
        )
      ).rowCount
    )
      return;
  }
  throw Object.assign(
    new Error(
      "Database identity does not match Pitchside. Business queries are blocked.",
    ),
    { code: "WRONG_PROJECT_DATABASE" },
  );
}
