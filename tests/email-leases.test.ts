import { localDemoAdminEmail } from "../scripts/lib/local-demo.ts";
import { afterAll, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { pool, one, transaction } from "../apps/api/src/db.ts";
import { reconcileLocalEmail } from "../apps/api/src/email-reconciliation.ts";
import {
  claimNextEmail,
  deliverClaimedEmail,
  recoverExpiredEmailClaims,
} from "../apps/api/src/events.ts";

const events: string[] = [],
  deliveries: string[] = [];
async function fixture(attempts = 1, eventType = "preferences.changed") {
  return transaction(async (db) => {
    const user = await one(
      db,
      "select id from public.profiles where email=$1",
      [
        eventType.startsWith("ops.")
          ? localDemoAdminEmail
          : "club@example.test",
      ],
    );
    const event = await one(
      db,
      "insert into private.outbox(event_type,resource_type,resource_id,recipient_ids,processed_at) values($1,'profile',$2,$3,now()) returning id",
      [eventType, user.id, [user.id]],
    );
    events.push(event.id);
    const note = await one(
      db,
      "insert into public.notifications(event_id,user_id,title,body,href,category) values($1,$2,'Synthetic lease check','Local worker test','/profile','SECURITY') returning id",
      [event.id, user.id],
    );
    const delivery = await one(
      db,
      "insert into private.deliveries(notification_id,user_id,channel,status,attempts,claim_token,claimed_at,lease_expires_at) values($1,$2,'email','sending',$3,gen_random_uuid(),now(),now()+interval '60 seconds') returning id,attempts,claim_token",
      [note.id, user.id, attempts],
    );
    deliveries.push(delivery.id);
    return delivery;
  });
}
async function expire(id: string) {
  await pool.query(
    "update private.deliveries set lease_expires_at=now()-interval '1 second' where id=$1",
    [id],
  );
}
async function state(id: string) {
  return one(pool, "select * from private.deliveries where id=$1", [id]);
}
async function incidents(id: string) {
  return (
    await pool.query(
      "select id from private.outbox where event_type='ops.delivery_dead_letter' and resource_id=$1",
      [id],
    )
  ).rows;
}
afterAll(async () => {
  await transaction(async (db) => {
    await db.query(
      "delete from private.audit where resource_id=any($1::uuid[])",
      [deliveries],
    );
    const all = (
      await db.query(
        "select id from private.outbox where id=any($1::uuid[]) or resource_id=any($2::uuid[]) for update",
        [events, deliveries],
      )
    ).rows.map((x) => x.id);
    await db.query(
      "delete from private.deliveries where notification_id in(select id from public.notifications where event_id=any($1::uuid[]))",
      [all],
    );
    await db.query(
      "delete from public.notifications where event_id=any($1::uuid[])",
      [all],
    );
    await db.query("delete from private.outbox where id=any($1::uuid[])", [
      all,
    ]);
  });
  await pool.end();
});

describe("Email claim ownership and crash recovery", () => {
  it("does not reclaim a live send or allow a duplicate invocation to start SMTP twice", async () => {
    const d = await fixture();
    let started!: () => void, release!: (value: { messageId: string }) => void;
    const entered = new Promise<void>((r) => (started = r));
    const send = vi.fn(async () => {
      started();
      return new Promise<{ messageId: string }>((r) => (release = r));
    });
    const running = deliverClaimedEmail(d, send);
    await entered;
    try {
      await recoverExpiredEmailClaims();
      expect((await state(d.id)).status).toBe("sending");
      expect(await claimNextEmail(d.id)).toBeNull();
      await deliverClaimedEmail(d, send);
      expect(send).toHaveBeenCalledTimes(1);
    } finally {
      release({ messageId: "synthetic-live-lease" });
      await running;
    }
    const result = await state(d.id);
    expect(result.status).toBe("accepted");
    expect(result.claim_token).toBeNull();
  });

  it("requeues only expired pre-SMTP work with bounded delay and invalidates its old token", async () => {
    const d = await fixture();
    await expire(d.id);
    await recoverExpiredEmailClaims();
    const result = await state(d.id);
    expect(result.status).toBe("queued");
    expect(result.claim_token).toBeNull();
    expect(result.smtp_started_at).toBeNull();
    expect(new Date(result.next_attempt_at).getTime()).toBeGreaterThan(
      Date.now(),
    );
    const send = vi.fn(async () => ({ messageId: "must-not-send" }));
    await deliverClaimedEmail(d, send);
    expect(send).not.toHaveBeenCalled();
    expect(await incidents(d.id)).toHaveLength(0);
  });

  it("holds expired SMTP work and fences a late success without automatically sending again", async () => {
    const d = await fixture();
    let started!: () => void, release!: (value: { messageId: string }) => void;
    const entered = new Promise<void>((r) => (started = r));
    const send = vi.fn(async () => {
      started();
      return new Promise<{ messageId: string }>((r) => (release = r));
    });
    const running = deliverClaimedEmail(d, send);
    await entered;
    try {
      await expire(d.id);
      await recoverExpiredEmailClaims();
    } finally {
      release({ messageId: "late-provider-acceptance" });
      await running;
    }
    await recoverExpiredEmailClaims();
    await deliverClaimedEmail(d, send);
    const result = await state(d.id);
    expect(result.status).toBe("ambiguous");
    expect(result.provider_id).toBeNull();
    expect(result.claim_token).toBeNull();
    expect(send).toHaveBeenCalledTimes(1);
    expect(await incidents(d.id)).toHaveLength(1);
  });

  it("rejects a stale ownership token without disturbing the new owner's attempt", async () => {
    const old = await fixture(),
      token = randomUUID();
    await pool.query(
      "update private.deliveries set claim_token=$2 where id=$1",
      [old.id, token],
    );
    const send = vi.fn(async () => ({ messageId: "new-owner" }));
    await deliverClaimedEmail(old, send);
    expect(send).not.toHaveBeenCalled();
    expect((await state(old.id)).claim_token).toBe(token);
    await deliverClaimedEmail({ ...old, claim_token: token }, send);
    expect(send).toHaveBeenCalledTimes(1);
    expect((await state(old.id)).status).toBe("accepted");
  });

  it("stops expired preflight attempts after six claims and creates one operator incident", async () => {
    const d = await fixture(6);
    await expire(d.id);
    await recoverExpiredEmailClaims();
    await recoverExpiredEmailClaims();
    expect((await state(d.id)).status).toBe("failed");
    expect(await incidents(d.id)).toHaveLength(1);
  });

  it("does not create an endless incident-email failure loop", async () => {
    const d = await fixture(6, "ops.delivery_dead_letter");
    await deliverClaimedEmail(d, async () => {
      throw Object.assign(new Error("synthetic rejection"), {
        responseCode: 550,
      });
    });
    expect((await state(d.id)).status).toBe("failed");
    expect(await incidents(d.id)).toHaveLength(0);
  });

  it("keeps unavailable evidence held and audits the check without storing provider details", async () => {
    const d = await fixture();
    await deliverClaimedEmail(d, async () => {
      throw new Error("uncertain SMTP");
    });
    const actor = (await one(
      pool,
      "select id from public.profiles where is_admin limit 1",
    ))!.id;
    const lookup = vi.fn(async () => {
      throw new Error("private mailbox response");
    });
    expect(await reconcileLocalEmail(d.id, actor, lookup)).toMatchObject({
      outcome: "unavailable",
      status: "ambiguous",
    });
    expect((await state(d.id)).status).toBe("ambiguous");
    const recorded = await one(
      pool,
      "select detail from private.audit where resource_id=$1 and event='delivery.reconciliation_checked'",
      [d.id],
    );
    expect(recorded?.detail).toEqual({
      source: "local_mailpit",
      outcome: "unavailable",
    });
  });

  it("rejects evidence if the attempt changed during lookup without holding a database lock over IO", async () => {
    const d = await fixture();
    await deliverClaimedEmail(d, async () => {
      throw new Error("uncertain SMTP");
    });
    const actor = (await one(
      pool,
      "select id from public.profiles where is_admin limit 1",
    ))!.id;
    const lookup = vi.fn(async () => {
      await transaction(async (db) => {
        await db.query("set local lock_timeout='1s'");
        await db.query(
          "update private.deliveries set smtp_message_id=$2 where id=$1",
          [d.id, `${randomUUID()}@local.pitchsidephysio.test`],
        );
      });
      return { outcome: "matched" as const, capture_id: "stale-evidence" };
    });
    await expect(
      reconcileLocalEmail(d.id, actor, lookup),
    ).rejects.toMatchObject({ status: 409 });
    expect((await state(d.id)).status).toBe("ambiguous");
    expect(
      await one(pool, "select id from private.audit where resource_id=$1", [
        d.id,
      ]),
    ).toBeUndefined();
  });
});
