import { one, transaction, type DB } from "./db.ts";

// A restricted database capability, never a general-purpose DELETE grant.
export async function maintainGuestAccess(db?: DB): Promise<any> {
  if (db)
    return (await one(db, "select private.maintain_guest_access() result"))!
      .result;
  return transaction(async (connection) => {
    await connection.query(
      "select set_config('lock_timeout','500ms',true),set_config('statement_timeout','3000ms',true)",
    );
    return maintainGuestAccess(connection);
  });
}
