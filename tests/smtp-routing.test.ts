import { runtimePool } from "./helpers/runtime-pool.ts";
import { afterAll, expect, it, vi } from "vitest";
import { pool, one, transaction } from "../apps/api/src/db.ts";
import {
  emit,
  fanoutEventBatch,
  claimNextEmail,
  deliverClaimedEmail,
} from "../apps/api/src/events.ts";
import {
  EmailTransportError,
  type EmailTransport,
} from "../apps/api/src/email-transport.ts";
const runtime = runtimePool();
const scope = "offline-smtp-routing-test";
const events: string[] = [];
let uid: string;
async function fixture(
  options: { enabled?: boolean; future?: boolean; type?: string } = {},
) {
  return transaction(async (db) => {
    uid = (await one(
      db,
      "select id from public.profiles where email='club@example.test'",
    ))!.id;
    await db.query(
      `insert into private.smtp_routes(user_id,recipient,provider_scope,enabled,event_types,enabled_after)
      values($1,'club@example.test',$2,$3,array['preferences.changed'],clock_timestamp()+($4*interval '1 hour'))
      on conflict(user_id) do update set enabled=excluded.enabled,enabled_after=excluded.enabled_after`,
      [uid, scope, options.enabled ?? true, options.future ? 1 : -1],
    );
    await emit(db, options.type ?? "preferences.changed", "profile", uid, uid, [
      uid,
    ]);
    const e = await one(
      db,
      "select * from private.outbox where resource_id=$1 and processed_at is null order by created_at desc limit 1",
      [uid],
    );
    events.push(e.id);
    await fanoutEventBatch(db, [e]);
    const d = await one(
      db,
      `select d.* from private.deliveries d join public.notifications n on n.id=d.notification_id where n.event_id=$1 and d.channel='email'`,
      [e.id],
    );
    // Keep background workers away from the offline fixture until explicitly claimed.
    await db.query(
      "update private.deliveries set next_attempt_at=now()+interval '1 hour' where id=$1",
      [d.id],
    );
    return d;
  });
}
async function claim(d: any) {
  await pool.query(
    "update private.deliveries set next_attempt_at=now() where id=$1",
    [d.id],
  );
  return (await claimNextEmail(d.id, "smtp"))!;
}
function sender() {
  const send = vi.fn(async () => ({ messageId: "offline-smtp-accepted" }));
  return { kind: "smtp", scope, send } satisfies EmailTransport;
}
const state = (id: string) =>
  one(pool, "select * from private.deliveries where id=$1", [id]);
it("routes a newly generated event atomically and prevents Mailpit from claiming it", async () => {
  const d = await fixture();
  expect(d.email_provider).toBe("smtp");
  expect(d.email_provider_scope).toBe(scope);
  await pool.query(
    "update private.deliveries set next_attempt_at=now() where id=$1",
    [d.id],
  );
  expect(await claimNextEmail(d.id)).toBeNull();
  const c = await claimNextEmail(d.id, "smtp");
  expect(c).not.toBeNull();
  const transport = sender();
  await deliverClaimedEmail(c!, transport);
  await deliverClaimedEmail(c!, transport);
  expect(transport.send).toHaveBeenCalledOnce();
  expect(transport.send).toHaveBeenCalledWith(
    expect.objectContaining({
      to: "club@example.test",
      subject: expect.any(String),
    }),
    expect.any(Object),
  );
  expect((await state(d.id)).status).toBe("accepted");
});
it("keeps disabled routes and older events on local capture", async () => {
  expect((await fixture({ enabled: false })).email_provider).toBeNull();
  expect((await fixture({ future: true })).email_provider).toBeNull();
});
it("rechecks route revocation before sending an already queued notification", async () => {
  const d = await fixture(),
    c = await claim(d),
    transport = sender();
  await pool.query(
    "update private.smtp_routes set enabled=false where user_id=$1",
    [uid],
  );
  await deliverClaimedEmail(c, transport);
  expect(transport.send).not.toHaveBeenCalled();
  expect((await state(d.id)).status).toBe("suppressed");
});
it("holds an uncertain SMTP acceptance without an automatic duplicate", async () => {
  const d = await fixture(),
    c = await claim(d),
    transport = sender();
  transport.send.mockRejectedValue(new EmailTransportError("ambiguous"));
  await deliverClaimedEmail(c, transport);
  expect((await state(d.id)).status).toBe("ambiguous");
  expect(await claimNextEmail(d.id, "smtp")).toBeNull();
  expect(transport.send).toHaveBeenCalledOnce();
});
afterAll(async () => {
  await transaction(async (db) => {
    if (uid)
      await db.query(
        "delete from private.smtp_routes where user_id=$1 and provider_scope=$2",
        [uid, scope],
      );
    const related = await db.query(
      "select id from private.outbox where resource_id in(select d.id from private.deliveries d join public.notifications n on n.id=d.notification_id where n.event_id=any($1::uuid[]))",
      [events],
    );
    events.push(...related.rows.map((r) => r.id));
    await db.query(
      "delete from private.deliveries where notification_id in(select id from public.notifications where event_id=any($1::uuid[]))",
      [events],
    );
    await db.query(
      "delete from public.notifications where event_id=any($1::uuid[])",
      [events],
    );
    await db.query("delete from private.outbox where id=any($1::uuid[])", [
      events,
    ]);
  });
  await runtime.end();
  await pool.end();
});

it("validates the opted-in route through the restricted runtime role without edit permission", async () => {
  const d = await fixture();
  {
    const db = runtime;
    const result = await one(
      db,
      "select private.current_smtp_route($1,$2,$3,$4) allowed",
      [d.notification_id, uid, "club@example.test", scope],
    );
    expect(result.allowed).toBe(true);
    const permissions = await one(
      db,
      "select has_table_privilege(current_user,'private.smtp_routes','UPDATE') editable",
    );
    expect(permissions.editable).toBe(false);
  }
});
