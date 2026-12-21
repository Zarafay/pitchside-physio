import { expect, it, afterAll } from "vitest";
import { randomUUID } from "node:crypto";
import { pool } from "../apps/api/src/db.ts";
import catalog from "../output/planning/notification-event-catalog.v2.json" with { type: "json" };

// Exercise the actual delivery trigger in a rolled-back local transaction.
// Synthetic rows model the boundary *after* audience selection. The lifecycle
// suites test who receives an event. No provider connection is opened here.
it("routes new catalog deliveries once and fences sender, channel and recipient", async () => {
  const db = await pool.connect();
  const scope = "offline-" + randomUUID();
  try {
    await db.query("begin");
    const uid = (await db.query("select id from public.profiles where email='club@example.test'")).rows[0].id;
    await db.query("insert into private.smtp_notification_policy(provider_scope,enabled_after) values($1,now()-interval '1 second')", [scope]);
    const auth = new Set(["auth.verification_requested","auth.password_reset_requested","auth.email_change_requested"]);
    const results = new Map<string, string | null>();
    for (const e of catalog.events) {
      expect(e.channels).toContain("email");
      expect(e.email_template_id).toBeTruthy();
      expect(e.email_subject.trim()).not.toBe("");
      const event = (await db.query("insert into private.outbox(event_type,resource_type,resource_id,recipient_ids,processed_at) values($1,'profile',$2,array[$2::uuid],now()) returning id",[e.event_type,uid])).rows[0].id;
      const id = (await db.query("insert into public.notifications(event_id,user_id,title,body,href,category) values($1,$2,'Synthetic','Synthetic','/dashboard',$3) returning id",[event,uid,e.category])).rows[0].id;
      const insert = "insert into private.deliveries(notification_id,user_id,channel) values($1,$2,'email') on conflict do nothing returning id,email_provider,email_provider_scope";
      const delivery = (await db.query(insert,[id,uid])).rows[0];
      expect((await db.query(insert,[id,uid])).rowCount).toBe(0);
      expect(delivery.email_provider).toBe(auth.has(e.event_type) ? null : "smtp");
      results.set(e.event_type,delivery.email_provider);
      if (auth.has(e.event_type)) continue;
      expect(delivery.email_provider_scope).toBe(scope);
      const token = randomUUID();
      await db.query("update private.deliveries set status='sending',attempts=1,claim_token=$2,claimed_at=now(),lease_expires_at=now()+interval '2 minutes' where id=$1",[delivery.id, token]);
      const gate = (await db.query("select private.catalog_smtp_allowed($1,$2,$3) as ok, private.catalog_smtp_allowed($1,$2,'other') as wrong,private.catalog_smtp_allowed($1,gen_random_uuid(),$3) as stale",[delivery.id,token,scope])).rows[0];
      expect(gate).toEqual({ok:true,wrong:false,stale:false});
    }
    expect(results.size).toBe(catalog.events.length);
    expect([...results.values()].filter(v=>v==='smtp')).toHaveLength(catalog.events.length-auth.size);
    await db.query("update private.smtp_notification_policy set enabled=false");
    const disabled = await db.query("select 1 from private.deliveries where email_provider_scope=$1 and private.catalog_smtp_allowed(id,claim_token,$1)", [scope]);
    expect(disabled.rowCount).toBe(0);
  } finally {
    await db.query("rollback");
    db.release();
  }
}, 60000);
afterAll(()=>pool.end());
