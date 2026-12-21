import { readSupportCase } from "../apps/api/src/support-cases.ts";
import { readAdminQueue } from "../apps/api/src/admin-queues.ts";
import { beforeAll, afterAll, it, expect } from "vitest";
import { randomUUID, randomBytes } from "node:crypto";
import nodemailer from "nodemailer";
import { pool, one, rows, transaction } from "../apps/api/src/db.ts";
import { submitContact } from "../apps/api/src/public-contact.ts";
import {
  requestGuestChallenge,
  verifyGuestChallenge,
  readGuestSupport,
  closeGuestAccess,
  guestVerificationCode,
} from "../apps/api/src/guest-support-access.ts";
import {
  claimGuestVerificationMail,
  deliverGuestVerificationMail,
  reconcileGuestVerificationMail,
} from "../apps/api/src/guest-support-mail.ts";
import { EmailTransportError } from "../apps/api/src/email-transport.ts";
import { findLocalCapture } from "../apps/api/src/email-evidence.ts";
import { rateLimitKey } from "../apps/api/src/rate-limit.ts";
import {
  createRefundFixture,
  cleanupRefundFixture,
  type RefundFixture,
} from "./helpers/refund-fixture.ts";
import { deleteLocalCaptures } from "./helpers/local-captures.ts";
import { runtimePool } from "./helpers/runtime-pool.ts";
let f: RefundFixture;
const refs: string[] = [],
  challenges: string[] = [],
  keys: string[] = [],
  captures = new Set<string>();
const runtime = runtimePool();
const hashkey = (scope: string, value: string) =>
  keys.push(rateLimitKey(process.env.RATE_LIMIT_SECRET!, scope, value));
const ip = () => `guest-qa-${randomUUID()}`;
const secret = () => randomBytes(32).toString("hex");
beforeAll(async () => {
  f = await createRefundFixture();
});
afterAll(async () => {
  const qs = await rows(
    pool,
    "select q.*,c.email smtp_recipient from private.guest_support_challenges q left join private.support_contacts c on c.id=q.contact_id where q.id=any($1::uuid[]) or q.contact_id=any($2::uuid[])",
    [challenges, refs],
  );
  for (const q of qs) {
    if (q.smtp_message_id) {
      const e = await findLocalCapture(q);
      if (e.outcome === "matched") captures.add(e.capture_id);
    }
  }
  if (f) await cleanupRefundFixture(f, { resources: refs });
  await pool.query(
    "delete from private.support_contacts where id=any($1::uuid[])",
    [refs],
  );
  await pool.query(
    "delete from private.guest_support_challenges where id=any($1::uuid[])",
    [challenges],
  );
  await pool.query(
    "delete from private.rate_limit_buckets where key_hash=any($1::text[])",
    [keys],
  );
  await deleteLocalCaptures(captures);
  await runtime.end();
  await pool.end();
}, 30_000);
async function contact(email = `guest-${randomUUID()}@example.test`) {
  const address = ip();
  hashkey("contact:ip:v1", address);
  hashkey("contact:email:v1", email);
  const r = await submitContact(
    {
      request_id: randomUUID(),
      name: "Synthetic Guest",
      email,
      topic: "other",
      message: "PRIVATE guest enquiry, not for an unverified reader",
      consent: true,
    },
    address,
  );
  refs.push(r.reference);
  return { reference: r.reference, email };
}
async function challenge(c: any, overrides: any = {}, address = ip()) {
  const v = { ...c, request_id: randomUUID(), consent: true, ...overrides };
  hashkey("guest-support:request-ip:v1", address);
  hashkey("guest-support:request-email:v1", v.email.toLowerCase());
  const r = await requestGuestChallenge(v, address);
  challenges.push(r.challenge_id);
  return { ...r, input: v };
}
async function verify(
  id: string,
  session_secret = secret(),
  code = guestVerificationCode(id),
  address = ip(),
) {
  hashkey("guest-support:verify-ip:v1", address);
  return {
    ...(await verifyGuestChallenge(
      { challenge_id: id, code, session_secret },
      address,
    )),
    session_secret,
  };
}
async function api(path: string, body: any) {
  const r = await fetch("http://127.0.0.1:4100/api/v1/guest-support/" + path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: r.status, data: await r.json() };
}
async function capturedCode(id: string) {
  for (let n = 0; n < 50; n++) {
    const q = await one(
      pool,
      "select q.*,c.email smtp_recipient from private.guest_support_challenges q join private.support_contacts c on c.id=q.contact_id where q.id=$1",
      [id],
    );
    if (q?.smtp_message_id) {
      const found = await findLocalCapture(q);
      if (found.outcome === "matched") {
        captures.add(found.capture_id);
        const m = await (
          await fetch(
            `http://127.0.0.1:55424/api/v1/message/${found.capture_id}`,
          )
        ).json();
        expect(m.Text).not.toContain("PRIVATE guest enquiry");
        return m.Text.match(/code is (\d{8})/)[1];
      }
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw Error("No exact guest verification capture");
}
it("uses actual anonymous HTTP, runtime grants and local SMTP to verify exactly one enquiry without creating an account", async () => {
  const c = await contact(f.people.requester.email);
  const users = (await one(pool, "select count(*)::int n from auth.users")).n;
  hashkey("guest-support:request-email:v1", c.email);
  hashkey("guest-support:request-ip:v1", "127.0.0.1");
  hashkey("guest-support:verify-ip:v1", "127.0.0.1");
  const r = await api("challenge", {
    ...c,
    request_id: randomUUID(),
    consent: true,
  });
  expect(r.status).toBe(200);
  challenges.push(r.data.challenge_id);
  const code = await capturedCode(r.data.challenge_id),
    session_secret = secret();
  expect(
    (await api("read", { reference: c.reference, session_secret })).status,
  ).toBe(401);
  expect(
    (
      await api("verify", {
        challenge_id: r.data.challenge_id,
        code,
        session_secret,
      })
    ).status,
  ).toBe(200);
  const own = await api("read", { reference: c.reference, session_secret });
  expect(own.status).toBe(200);
  expect(own.data.message).toContain("PRIVATE guest enquiry");
  expect(
    await readSupportCase(pool, c.reference, {
      ...f.people.admin,
      mfa_verified: true,
    }),
  ).toMatchObject({ contact: { email_verified_at: expect.anything() } });
  const queue = await readAdminQueue("contacts", { q: c.reference });
  expect(queue.items[0].email_verified_at).toBeTruthy();
  for (const key of [
    "email",
    "assigned_to",
    "assignee",
    "request_hash",
    "secret_hash",
    "actor_id",
    "reason",
  ])
    expect(own.data).not.toHaveProperty(key);
  expect((await one(pool, "select count(*)::int n from auth.users")).n).toBe(
    users,
  );
  expect(
    (await api("close", { reference: c.reference, session_secret })).data,
  ).toEqual({ closed: true });
  expect(
    (await api("read", { reference: c.reference, session_secret })).status,
  ).toBe(401);
}, 20_000);
it("returns the same public shape for unknown reference or wrong address and never queues their email", async () => {
  const c = await contact();
  const unknown = await challenge({ ...c, reference: randomUUID() });
  const wrong = await challenge({
    ...c,
    email: `wrong-${randomUUID()}@example.test`,
  });
  for (const x of [unknown, wrong]) {
    expect(Object.keys(x).sort()).toEqual([
      "challenge_id",
      "expires_in",
      "input",
    ]);
    const row = await one(
      pool,
      "select contact_id,mail_status from private.guest_support_challenges where id=$1",
      [x.challenge_id],
    );
    expect(row).toEqual({ contact_id: null, mail_status: "suppressed" });
    await expect(verify(x.challenge_id)).rejects.toMatchObject({ status: 401 });
  }
});
it("retries an identical request once and rejects changed input for its receipt", async () => {
  const c = await contact(),
    request_id = randomUUID();
  const a = await challenge(c, { request_id }),
    b = await challenge(c, { request_id });
  expect(a.challenge_id).toBe(b.challenge_id);
  await expect(
    challenge(c, { request_id, reference: randomUUID() }),
  ).rejects.toMatchObject({ status: 409 });
  expect(
    (
      await one(
        pool,
        "select count(*)::int n from private.guest_support_challenges where request_id=$1",
        [request_id],
      )
    ).n,
  ).toBe(1);
});
it("supersedes unverified codes while preserving an already verified short-lived session", async () => {
  const c = await contact(),
    a = await challenge(c),
    b = await challenge(c);
  await expect(verify(a.challenge_id)).rejects.toMatchObject({ status: 401 });
  const s = await verify(b.challenge_id);
  const next = await challenge(c);
  expect(next.challenge_id).not.toBe(b.challenge_id);
  expect(
    (
      await readGuestSupport({
        reference: c.reference,
        session_secret: s.session_secret,
      })
    ).id,
  ).toBe(c.reference);
});
it("persists five wrong attempts, blocks the correct code afterward, and enforces an independent verification IP budget", async () => {
  const c = await contact(),
    q = await challenge(c),
    wrong =
      guestVerificationCode(q.challenge_id) === "00000000"
        ? "11111111"
        : "00000000";
  for (let n = 0; n < 5; n++)
    await expect(verify(q.challenge_id, secret(), wrong)).rejects.toMatchObject(
      { status: 401 },
    );
  expect(
    (
      await one(
        pool,
        "select failed_attempts from private.guest_support_challenges where id=$1",
        [q.challenge_id],
      )
    ).failed_attempts,
  ).toBe(5);
  await expect(verify(q.challenge_id)).rejects.toMatchObject({ status: 401 });
  const address = ip();
  for (let n = 0; n < 10; n++)
    await expect(
      verify(randomUUID(), secret(), "00000000", address),
    ).rejects.toMatchObject({ status: 401 });
  await expect(
    verify(randomUUID(), secret(), "00000000", address),
  ).rejects.toMatchObject({ status: 429 });
});
it("rate limits email resends and request IPs even for nonexistent contacts", async () => {
  const c = {
    reference: randomUUID(),
    email: `absent-${randomUUID()}@example.test`,
  };
  for (let n = 0; n < 3; n++) await challenge(c);
  await expect(challenge(c)).rejects.toMatchObject({ status: 429 });
  const address = ip();
  for (let n = 0; n < 5; n++)
    await challenge(
      { ...c, email: `absent-${randomUUID()}@example.test` },
      {},
      address,
    );
  await expect(
    challenge(
      { ...c, email: `absent-${randomUUID()}@example.test` },
      {},
      address,
    ),
  ).rejects.toMatchObject({ status: 429 });
});
it("binds replay to the original secret, rejects other enquiries, and revokes access idempotently", async () => {
  const c = await contact(),
    other = await contact(),
    q = await challenge(c),
    token = secret();
  const a = await verify(q.challenge_id, token),
    b = await verify(q.challenge_id, token);
  expect(a).toEqual(b);
  await expect(verify(q.challenge_id, secret())).rejects.toMatchObject({
    status: 401,
  });
  await expect(
    readGuestSupport({ reference: other.reference, session_secret: token }),
  ).rejects.toMatchObject({ status: 401 });
  await closeGuestAccess({ reference: c.reference, session_secret: token });
  await closeGuestAccess({ reference: c.reference, session_secret: token });
  await expect(verify(q.challenge_id, token)).rejects.toMatchObject({
    status: 401,
  });
  await expect(
    readGuestSupport({ reference: c.reference, session_secret: token }),
  ).rejects.toMatchObject({ status: 401 });
});
it("rejects expired codes/sessions and rechecks code expiry after a row-lock wait", async () => {
  const c = await contact(),
    q = await challenge(c);
  await pool.query(
    "update private.guest_support_challenges set created_at=clock_timestamp()-interval '2 hours',expires_at=clock_timestamp()-interval '1 hour' where id=$1",
    [q.challenge_id],
  );
  await expect(verify(q.challenge_id)).rejects.toMatchObject({ status: 401 });
  const next = await challenge(c),
    s = await verify(next.challenge_id);
  await pool.query(
    "update private.guest_support_sessions set created_at=clock_timestamp()-interval '2 hours',expires_at=clock_timestamp()-interval '1 hour' where challenge_id=$1",
    [next.challenge_id],
  );
  await expect(
    readGuestSupport({
      reference: c.reference,
      session_secret: s.session_secret,
    }),
  ).rejects.toMatchObject({ status: 401 });
  const last = await challenge(c);
  const db = await pool.connect();
  await db.query("begin");
  try {
    await db.query(
      "update private.guest_support_challenges set expires_at=clock_timestamp()+interval '0.1 seconds' where id=$1",
      [last.challenge_id],
    );
    const pending = verify(last.challenge_id).then(
      () => false,
      (e) => e.status === 401,
    );
    await new Promise((r) => setTimeout(r, 200));
    await db.query("commit");
    expect(await pending).toBe(true);
  } finally {
    await db.query("rollback");
    db.release();
  }
});
async function claimed(c: any) {
  const token = randomUUID();
  const row = await one(
    pool,
    `insert into private.guest_support_challenges(request_id,request_hash,contact_id,consent_version,expires_at,mail_status,mail_attempts,claim_token,lease_expires_at) values($1,$2,$3,'test-proof',clock_timestamp()+interval '10 minutes','sending',1,$4,clock_timestamp()+interval '60 seconds') returning id,claim_token,mail_attempts`,
    [randomUUID(), secret(), c.reference, token],
  );
  challenges.push(row.id);
  return row;
}
it("retries explicit rejection but fences ambiguous SMTP acceptance and stale claims", async () => {
  const c = await contact(),
    a = await claimed(c);
  await deliverGuestVerificationMail(a, async () => {
    throw new EmailTransportError("retryable");
  });
  expect(
    (
      await one(
        pool,
        "select mail_status from private.guest_support_challenges where id=$1",
        [a.id],
      )
    ).mail_status,
  ).toBe("queued");
  const b = await claimed(c);
  await deliverGuestVerificationMail(b, async () => {
    throw Error("SECRET provider body must never be persisted");
  });
  expect(
    (
      await one(
        pool,
        "select mail_status from private.guest_support_challenges where id=$1",
        [b.id],
      )
    ).mail_status,
  ).toBe("ambiguous");
  expect(await claimGuestVerificationMail(b.id)).toBeNull();
  let sent = false;
  await deliverGuestVerificationMail(
    { ...a, claim_token: randomUUID() },
    async () => {
      sent = true;
    },
  );
  expect(sent).toBe(false);
});
it("reconciles an actually accepted but ambiguous SMTP attempt using exact local evidence", async () => {
  const c = await contact(),
    a = await claimed(c);
  const smtp = nodemailer.createTransport({
    host: "127.0.0.1",
    port: 55425,
    secure: false,
    ignoreTLS: true,
  });
  try {
    await deliverGuestVerificationMail(a, async (mail) => {
      await smtp.sendMail(mail);
      throw new EmailTransportError("ambiguous");
    });
  } finally {
    smtp.close();
  }
  expect(await reconcileGuestVerificationMail(a.id)).toBe(true);
  expect(
    (
      await one(
        pool,
        "select mail_status from private.guest_support_challenges where id=$1",
        [a.id],
      )
    ).mail_status,
  ).toBe("accepted");
  await capturedCode(a.id);
});
it("suppresses expired or revoked proofs before SMTP and never blindly replays a crashed sending attempt", async () => {
  const c = await contact(),
    a = await claimed(c);
  await pool.query(
    "update private.guest_support_challenges set revoked_at=clock_timestamp() where id=$1",
    [a.id],
  );
  let sent = false;
  await deliverGuestVerificationMail(a, async () => {
    sent = true;
  });
  expect(sent).toBe(false);
  const b = await claimed(c);
  await pool.query(
    "update private.guest_support_challenges set send_started_at=clock_timestamp(),lease_expires_at=clock_timestamp()-interval '1 second' where id=$1",
    [b.id],
  );
  expect(await claimGuestVerificationMail(b.id)).toBeNull();
  expect(
    (
      await one(
        pool,
        "select mail_status from private.guest_support_challenges where id=$1",
        [b.id],
      )
    ).mail_status,
  ).toBe("ambiguous");
});
it("keeps challenge/session secrets private and restricts the runtime to scoped state changes", async () => {
  const c = await contact(),
    q = await challenge(c),
    s = await verify(q.challenge_id);
  const row = await one(
    runtime,
    "select secret_hash from private.guest_support_sessions where challenge_id=$1",
    [q.challenge_id],
  );
  expect(row.secret_hash).not.toBe(s.session_secret);
  expect(row.secret_hash).toHaveLength(64);
  await expect(
    runtime.query(
      "delete from private.guest_support_sessions where challenge_id=$1",
      [q.challenge_id],
    ),
  ).rejects.toMatchObject({ code: "42501" });
  await expect(
    runtime.query(
      "update private.guest_support_challenges set contact_id=$2 where id=$1",
      [q.challenge_id, c.reference],
    ),
  ).rejects.toMatchObject({ code: "42501" });
  for (const role of ["anon", "authenticated"])
    await expect(
      transaction(async (db) => {
        await db.query(`set local role ${role}`);
        await db.query("select * from private.guest_support_sessions");
      }),
    ).rejects.toMatchObject({ code: "42501" });
});
