import { afterAll, expect, it } from "vitest";
import { pool } from "../apps/api/src/db.ts";

afterAll(() => pool.end());
it("survives a disconnected checked-out connection between queries and replaces it", async () => {
  const client = await pool.connect();
  try {
    const pid = (await client.query("select pg_backend_pid() pid")).rows[0].pid;
    const closed = new Promise<string | undefined>((resolve) =>
      client.once("error", (error: any) => resolve(error.code)),
    );
    // Terminate only this test-owned connection, never another runtime's PID.
    expect(
      (await pool.query("select pg_terminate_backend($1) closed", [pid]))
        .rows[0].closed,
    ).toBe(true);
    expect(await closed).toBe("57P01");
    await expect(client.query("select 1")).rejects.toThrow();
  } finally {
    client.release(true);
  }
  expect((await pool.query("select 1 ok")).rows[0].ok).toBe(1);
});
