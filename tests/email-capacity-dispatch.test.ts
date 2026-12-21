import { beforeAll, afterAll, it, expect, vi } from "vitest";
import { randomInt, randomUUID } from "node:crypto";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs";
import { parse } from "dotenv";
import { pool, one, transaction } from "../apps/api/src/db.ts";
import { claimNextEmail, deliverClaimedEmail, recoverExpiredEmailClaims } from "../apps/api/src/events.ts";
import { createSesEmailTransport } from "../apps/api/src/ses-email.ts";
import { EmailTransportError } from "../apps/api/src/email-transport.ts";
import { emailQueueSource } from "../apps/api/src/email-queue-source.ts";
import { claimEmailPublication, startEmailPublication, finishEmailPublication, consumeEmailPublication, emailPublicationBody } from "../apps/api/src/email-queue.ts";
import { createRefundFixture, cleanupRefundFixture, type RefundFixture } from "./helpers/refund-fixture.ts";

let f: RefundFixture;
const scopes: string[] = [];
beforeAll(async () => { f = await createRefundFixture(); });
afterAll(async () => {
  await cleanupRefundFixture(f);
  await pool.query("delete from private.email_capacity_admissions where account_id=any($1::text[])", [scopes]);
  await pool.query("delete from private.email_capacity_limits where account_id=any($1::text[])", [scopes]);
  await pool.end();
});
async function setup(enabled = true) {
  const accountId = String(randomInt(100000000000, 999999999999));
  scopes.push(accountId);
  await pool.query(`insert into private.email_capacity_limits(account_id,region,enabled,max_per_second,max_per_day,auth_reserved_second,essential_reserved_second,auth_reserved_day,essential_reserved_day,observed_max_second,observed_max_day,observed_sent_day,observed_at,valid_until) values($1,'eu-west-1',$2,1000,10,1,1,2,3,1000,10,0,clock_timestamp(),clock_timestamp()+interval '10 minutes')`, [accountId, enabled]);
  const config = {accountId,region:"eu-west-1",configurationSet:"capacity-dispatch"};
  const scope = JSON.stringify([config.region,accountId,config.configurationSet,"pitchsidephysio.ie"]);
  return {config,scope};
}
async function delivery(scope: string, event = "preferences.changed", queueScope: string | null = null) {
  return transaction(async db => {
    const e = await one(db,"insert into private.outbox(event_type,resource_type,resource_id,recipient_ids,processed_at) values($1,'profile',$2,$3,now()) returning id",[event,f.people.requester.id,[f.people.requester.id]]);
    f.events.push(e.id);
    const n = await one(db,"insert into public.notifications(event_id,user_id,title,body,href,category) values($1,$2,'Capacity dispatch QA','Synthetic local-only message','/profile','SECURITY') returning id",[e.id,f.people.requester.id]);
    return one(db,"insert into private.deliveries(notification_id,user_id,channel,email_provider,email_provider_scope,email_queue_scope) values($1,$2,'email','ses',$3,$4) returning *",[n.id,f.people.requester.id,scope,queueScope]);
  });
}
const state = (id: string) => one(pool,"select * from private.deliveries where id=$1",[id]);
const charges = async (account: string) => Number((await one(pool,"select count(*) n from private.email_capacity_admissions where account_id=$1",[account])).n);
const due = (id: string) => pool.query("update private.deliveries set next_attempt_at=clock_timestamp()-interval '1 second' where id=$1",[id]);
const transport = (scope: string, send = vi.fn(async () => ({messageId:"offline-capacity"}))) => ({kind:"ses" as const,scope,send});
async function send(d: any, t: ReturnType<typeof transport>) {
  const claim = await claimNextEmail(d.id,"ses");
  expect(claim).not.toBeNull();
  await deliverClaimedEmail(claim!,t);
  return claim!;
}

it("commits quota receipt and provider boundary before intercepted SES SDK IO", async () => {
  const s = await setup(), d = await delivery(s.scope);
  let calls = 0;
  const t = createSesEmailTransport(s.config, {
    credentials:{accessKeyId:"OFFLINE_TEST_KEY",secretAccessKey:"offline-synthetic-secret"},
    requestHandler:{handle:async (request: any) => {
      if (request.hostname.startsWith("sts.")) return {response:{statusCode:200,headers:{"content-type":"text/xml"},body:Buffer.from(`<GetCallerIdentityResponse><GetCallerIdentityResult><Account>${s.config.accountId}</Account><Arn>arn:aws:iam::${s.config.accountId}:role/offline</Arn></GetCallerIdentityResult></GetCallerIdentityResponse>`)}};
      calls++;
      expect(await charges(s.config.accountId)).toBe(1);
      expect((await state(d.id)).smtp_started_at).not.toBeNull();
      expect((await one(pool,"select count(*) n from private.email_provider_attempts where delivery_id=$1",[d.id])).n).toBe("1");
      return {response:{statusCode:200,headers:{"content-type":"application/json"},body:Buffer.from('{"MessageId":"offline-capacity-sdk"}')}};
    }},
  });
  try {
    const c = (await claimNextEmail(d.id,"ses"))!;
    await Promise.all([deliverClaimedEmail(c,t),deliverClaimedEmail(c,t)]);
    await deliverClaimedEmail(c,t);
    expect(calls).toBe(1);
    expect((await state(d.id)).status).toBe("accepted");
  } finally { t.close(); }
});

it("defers unavailable quota without a boundary, charge, or failure-budget consumption", async () => {
  const s = await setup(false), d = await delivery(s.scope), t = transport(s.scope);
  await send(d,t);
  const row = await state(d.id);
  expect(row).toMatchObject({status:"queued",attempts:1,email_capacity_deferrals:1,smtp_started_at:null,claim_token:null,error:"EMAIL_CAPACITY_QUOTA_UNAVAILABLE"});
  expect(row.next_attempt_at.getTime()).toBeGreaterThan(Date.now());
  expect(t.send).not.toHaveBeenCalled();
  expect(await charges(s.config.accountId)).toBe(0);
  expect(await claimNextEmail(d.id,"ses")).toBeNull();
});

it("keeps every deferred queue pointer spent across eight waits then sends once from a fresh pointer", async () => {
  const s = await setup(false), q = emailQueueSource({...s.config,queueName:`capacity-${randomUUID()}`,publisherRole:"offline-pub",consumerRole:"offline-sub"}), d = await delivery(s.scope,"preferences.changed",q.scope), t = transport(s.scope);
  const old: string[] = [];
  for(let i=0;i<8;i++) {
    await due(d.id);
    const p = (await claimEmailPublication(q,d.id))!;
    expect(p).not.toBeNull();
    expect(await startEmailPublication(q,p)).toBe(true);
    expect(await finishEmailPublication(q,p,`offline-${i}`)).toBe(true);
    const body = emailPublicationBody(p); old.push(body);
    expect(await consumeEmailPublication(q,body,t)).toBe("applied");
    expect((await state(d.id))).toMatchObject({attempts:i+1,email_capacity_deferrals:i+1,status:"queued"});
    expect(await consumeEmailPublication(q,body,t)).toBe("duplicate");
  }
  expect(t.send).not.toHaveBeenCalled();
  await pool.query("update private.email_capacity_limits set enabled=true where account_id=$1",[s.config.accountId]);
  await due(d.id);
  const p = (await claimEmailPublication(q,d.id))!;
  expect(await startEmailPublication(q,p)).toBe(true);
  expect(await finishEmailPublication(q,p,"offline-ready")).toBe(true);
  expect(await consumeEmailPublication(q,emailPublicationBody(p),t)).toBe("applied");
  for(const body of old) expect(await consumeEmailPublication(q,body,t)).toBe("duplicate");
  expect(t.send).toHaveBeenCalledTimes(1);
  expect(await charges(s.config.accountId)).toBe(1);
  expect(await state(d.id)).toMatchObject({attempts:9,email_capacity_deferrals:8,status:"accepted"});
});

it("uses authoritative discovery classification and preserves essential and Auth reserves", async () => {
  const s = await setup(), t = transport(s.scope);
  for(let i=0;i<6;i++) await send(await delivery(s.scope,"job.match_found"),t);
  expect(t.send).toHaveBeenCalledTimes(5);
  for(let i=0;i<4;i++) await send(await delivery(s.scope),t);
  expect(t.send).toHaveBeenCalledTimes(8);
  expect(await charges(s.config.accountId)).toBe(8);
  // Auth's two slots remain unconsumed. This is not an Auth ingress test.
});

it("rechecks quota after preparation and suppresses opted-out mail before charging", async () => {
  const s = await setup(), d = await delivery(s.scope), t = transport(s.scope);
  await deliverClaimedEmail((await claimNextEmail(d.id,"ses"))!,{...t,prepare:async()=>{await pool.query("update private.email_capacity_limits set enabled=false where account_id=$1",[s.config.accountId]);}});
  expect((await state(d.id)).status).toBe("queued");
  await pool.query("update private.email_capacity_limits set enabled=true where account_id=$1",[s.config.accountId]);
  const other = await delivery(s.scope);
  await pool.query("update public.notifications set category='DISCOVERY' where id=$1",[other.notification_id]);
  await pool.query("update public.profiles set notifications=jsonb_set(notifications,'{discovery}','false') where id=$1",[f.people.requester.id]);
  try {
    await send(other,t);
    expect((await state(other.id)).status).toBe("suppressed");
    expect(t.send).not.toHaveBeenCalled();
    expect(await charges(s.config.accountId)).toBe(0);
  } finally { await pool.query("update public.profiles set notifications=jsonb_set(notifications,'{discovery}','true') where id=$1",[f.people.requester.id]); }
});

it("keeps ambiguous attempts charged and never automatically reclaims them", async () => {
  const s = await setup(), d = await delivery(s.scope), t = transport(s.scope,vi.fn(async()=>{throw new Error("uncertain offline response");}));
  const c = await send(d,t);
  await deliverClaimedEmail(c,t);
  expect((await state(d.id)).status).toBe("ambiguous");
  expect(await charges(s.config.accountId)).toBe(1);
  expect(await claimNextEmail(d.id,"ses")).toBeNull();
  expect(t.send).toHaveBeenCalledTimes(1);
});

it("counts explicit provider failures after repeated quota waits toward the six-failure limit", async () => {
  const s = await setup(false), d = await delivery(s.scope), t = transport(s.scope,vi.fn(async()=>{throw new EmailTransportError("retryable");}));
  for(let i=0;i<7;i++) { await due(d.id); await send(d,t); }
  await pool.query("update private.email_capacity_limits set enabled=true,max_per_day=100,observed_max_day=100 where account_id=$1",[s.config.accountId]);
  for(let i=0;i<6;i++) { await due(d.id); await send(d,t); }
  expect(t.send).toHaveBeenCalledTimes(6);
  expect(await state(d.id)).toMatchObject({status:"failed",attempts:13,email_capacity_deferrals:7});
  expect(await charges(s.config.accountId)).toBe(6);
});

it("executes the same enforced send path with the real restricted runtime login", async () => {
  const s = await setup(), d = await delivery(s.scope);
  const env: NodeJS.ProcessEnv = {...process.env,...parse(fs.readFileSync('.env.local'))};
  delete env.PITCHSIDE_DB_CONTEXT;
  const code = `import {pool,requireRuntimeDatabaseContext} from './apps/api/src/db.ts';import {claimNextEmail,deliverClaimedEmail} from './apps/api/src/events.ts';requireRuntimeDatabaseContext();const c=await claimNextEmail(${JSON.stringify(d.id)},'ses');if(!c)throw Error('missing claim');await deliverClaimedEmail(c,{kind:'ses',scope:${JSON.stringify(s.scope)},send:async()=>({messageId:'restricted-offline'})});await pool.end();`;
  await promisify(execFile)(process.execPath,['--import','tsx','--input-type=module','-e',code],{env,timeout:20000});
  expect((await state(d.id)).status).toBe("accepted");
  expect(await charges(s.config.accountId)).toBe(1);
});

for (const boundary of ["before_commit", "after_commit"] as const)
  it(`survives SIGKILL ${boundary} without recycling a committed charge`, async () => {
    const s = await setup(), d = await delivery(s.scope);
    const blocker = await pool.connect();
    await blocker.query("begin");
    if (boundary === "before_commit")
      await blocker.query("lock table private.email_provider_attempts in access exclusive mode");
    const env: NodeJS.ProcessEnv = {...process.env,...parse(fs.readFileSync('.env.local'))};
    delete env.PITCHSIDE_DB_CONTEXT;
    const code = `import {pool,requireRuntimeDatabaseContext} from './apps/api/src/db.ts';import {claimNextEmail,deliverClaimedEmail} from './apps/api/src/events.ts';requireRuntimeDatabaseContext();const c=await claimNextEmail(${JSON.stringify(d.id)},'ses');if(!c)throw Error('missing claim');await deliverClaimedEmail(c,{kind:'ses',scope:${JSON.stringify(s.scope)},send:async()=>{process.stdout.write('BOUNDARY_COMMITTED');setInterval(()=>{},1000);await new Promise(()=>{});return {messageId:'unreachable'};}});await pool.end();`;
    const child = spawn(process.execPath,['--import','tsx','--input-type=module','-e',code],{env,stdio:['ignore','pipe','pipe']});
    let output = '';
    child.stdout.on('data',chunk => {output+=chunk.toString();});
    const ended = new Promise<void>(resolve => child.once('exit',()=>resolve()));
    try {
      if (boundary === "before_commit") {
        await expect.poll(async()=>Number((await one(pool,"select count(*) n from pg_stat_activity where application_name='pitchside-runtime' and wait_event_type='Lock' and query like 'insert into private.email_provider_attempts%'")).n),{timeout:8000,interval:25}).toBe(1);
        expect(await charges(s.config.accountId)).toBe(0);
      } else {
        await expect.poll(()=>output,{timeout:8000,interval:25}).toBe('BOUNDARY_COMMITTED');
        expect(await charges(s.config.accountId)).toBe(1);
      }
      expect(child.exitCode).toBeNull();
      child.kill('SIGKILL');
      await ended;
    } finally {
      if(child.exitCode===null && child.signalCode===null) child.kill('SIGKILL');
      await ended;
      await blocker.query('rollback');
      blocker.release();
    }
    await pool.query("update private.deliveries set lease_expires_at=clock_timestamp()-interval '1 second' where id=$1",[d.id]);
    await recoverExpiredEmailClaims();
    const row = await state(d.id);
    expect(row.status).toBe(boundary==='before_commit'?'queued':'ambiguous');
    expect(await charges(s.config.accountId)).toBe(boundary==='before_commit'?0:1);
    const t=transport(s.scope);
    await due(d.id);
    if(boundary==='before_commit') {await send(d,t);expect(t.send).toHaveBeenCalledTimes(1);}
    else expect(await claimNextEmail(d.id,'ses')).toBeNull();
    expect(await charges(s.config.accountId)).toBe(1);
  },20000);
