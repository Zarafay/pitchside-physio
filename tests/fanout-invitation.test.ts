import { it, expect } from "vitest";
import { randomUUID } from "node:crypto";
import { pool, one, transaction } from "../apps/api/src/db.ts";
import { maintainInvitations } from "../apps/api/src/invitation-lifecycle.ts";
import {
  createRefundFixture,
  cleanupRefundFixture,
} from "./helpers/refund-fixture.ts";
import { pipelineConfiguration } from "./helpers/notification-runtime-provider.ts";
import { outboxQueueSource } from "../apps/api/src/outbox-queue-source.ts";
import { emailQueueSource } from "../apps/api/src/email-queue-source.ts";
import {
  claimOutboxPublication,
  startOutboxPublication,
  finishOutboxPublication,
  consumeOutboxPublication,
  publicationBody,
} from "../apps/api/src/outbox-queue.ts";
import { waitForSharedIPBudget } from "../scripts/test-budget.ts";

it("links a newly created invited account before the existing cursor without duplicating the address or owner email intent", async () => {
  await waitForSharedIPBudget({ api: 10, auth: 8, mfa: 4 });
  const f = await createRefundFixture(),
    tag = randomUUID();
  const target = "00000000-0000-4000-8000-" + tag.slice(-12),
    address = "fanout-invite-" + tag + "@example.test";
  const config = pipelineConfiguration(tag),
    source = outboxQueueSource(config.outbox),
    email = emailQueueSource(config.email);
  let org: any;
  try {
    const owner = f.people.requester.id;
    expect(target < owner).toBe(true);
    org = await one(
      pool,
      "insert into public.organisations(name,county) values('Fanout invitation QA','Dublin') returning id",
    );
    await pool.query(
      "insert into public.memberships(organisation_id,user_id,role) values($1,$2,'owner')",
      [org.id, owner],
    );
    const invite = await one(
      pool,
      "insert into public.organisation_invites(organisation_id,inviter_id,invitee_email,role) values($1,$2,$3,'finance') returning *",
      [org.id, owner, address],
    );
    const event = await one(
      pool,
      `insert into private.outbox(event_type,resource_type,resource_id,actor_id,recipient_ids,metadata,queue_scope)
      values('organisation.invited','organisation',$1,$2,array[$2::uuid],$3,$4) returning id`,
      [
        org.id,
        owner,
        { invitation_id: invite.id, generation: invite.generation },
        source.scope,
      ],
    );
    const batch = async () => {
      const c = await claimOutboxPublication(source, event.id);
      expect(c).toBeTruthy();
      expect(await startOutboxPublication(source, c!)).toBe(true);
      expect(
        await finishOutboxPublication(source, c!, "offline-" + randomUUID()),
      ).toBe(true);
      const body = publicationBody(c!);
      expect(await consumeOutboxPublication(source, body, email)).toBe(
        "applied",
      );
      return body;
    };
    const originalBody = await batch();
    const checkpoint = await one(
      pool,
      "select * from private.outbox where id=$1",
      [event.id],
    );
    expect(checkpoint.fanout_after).toBe(owner);
    expect(checkpoint.processed_at).toBeTruthy();
    const addressBefore = await one(
      pool,
      "select id,status,attempts from private.deliveries where invitation_event_id=$1",
      [event.id],
    );
    expect(addressBefore.status).toBe("queued");
    // Create only this recorded disposable identity; no password/session exists.
    await transaction(async (db) => {
      await db.query("insert into auth.users(id,email) values($1,$2)", [
        target,
        address,
      ]);
      await db.query(
        "insert into public.profiles(id,email,full_name) values($1,$2,'Synthetic invited account')",
        [target, address],
      );
    });
    await maintainInvitations();
    const linked = await one(pool, "select * from private.outbox where id=$1", [
      event.id,
    ]);
    expect(linked.fanout_after).toBeNull();
    expect(linked.processed_at).toBeNull();
    expect(linked.attempts).toBe(checkpoint.attempts + 1);
    expect(await consumeOutboxPublication(source, originalBody, email)).toBe(
      "duplicate",
    );
    await batch();
    expect(
      (
        await pool.query(
          "select user_id from public.notifications where event_id=$1 order by user_id",
          [event.id],
        )
      ).rows.map((x) => x.user_id),
    ).toEqual([target, owner]);
    expect(
      await one(
        pool,
        "select id,status,attempts from private.deliveries where invitation_event_id=$1",
        [event.id],
      ),
    ).toEqual(addressBefore);
    expect(
      (
        await one(
          pool,
          "select count(*)::int count from private.deliveries d join public.notifications n on n.id=d.notification_id where n.event_id=$1 and d.channel='email'",
          [event.id],
        )
      ).count,
    ).toBe(1);
    expect(await claimOutboxPublication(source, event.id)).toBeNull();
  } finally {
    if (org) {
      await pool.query(
        "delete from public.organisation_invites where organisation_id=$1",
        [org.id],
      );
      await pool.query(
        "delete from public.memberships where organisation_id=$1",
        [org.id],
      );
      await pool.query("delete from public.organisations where id=$1", [
        org.id,
      ]);
    }
    await cleanupRefundFixture(f, { resources: org ? [org.id] : [] });
    await pool.query("delete from public.profiles where id=$1", [target]);
    await pool.query("delete from auth.users where id=$1 and email=$2", [
      target,
      address,
    ]);
    await pool.end();
  }
}, 90000);
