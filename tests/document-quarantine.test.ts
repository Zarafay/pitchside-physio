import { localDemoPassword } from "../scripts/lib/local-demo.ts";
import { waitForSharedIPBudget } from "../scripts/test-budget.ts";
import { beforeAll, afterAll, describe, it, expect, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { pool, one, rows, transaction } from "../apps/api/src/db.ts";
import { authAdmin, createAuthClient } from "../apps/api/src/auth.ts";
import {
  scanDocument,
  validateEngine,
  ScanError,
} from "../apps/api/src/document-scanner.ts";
import {
  processDocumentClaim,
  hashDocument,
  claimDocument,
  type DocumentClaim,
} from "../apps/api/src/document-quarantine.ts";
import { processEvents, deliverEmails } from "../apps/api/src/events.ts";
import { findLocalCapture } from "../apps/api/src/email-evidence.ts";
import { totp } from "./helpers/totp.ts";
const users: string[] = [],
  credentials: string[] = [],
  paths: string[] = [];
const people: Record<string, any> = {};
const clean = Buffer.from(
  "%PDF-1.4\nSynthetic local document for quarantine verification.\n%%EOF",
);
// EICAR is a harmless standard antivirus test pattern, not executable malware.
const eicar = Buffer.from(
  "X5O!P%@AP[4\\PZX54(P^)7CC)7}$EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*",
);
async function call(path: string, who = "owner", method = "GET", body?: any) {
  const r = await fetch("http://127.0.0.1:4100/api" + path, {
    method,
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${people[who]?.token || ""}`,
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: r.status, data: await r.json() };
}
async function document(id: string, who = "owner") {
  const r = await fetch(
    `http://127.0.0.1:4100/api/v1/credentials/${id}/document`,
    { headers: { Authorization: `Bearer ${people[who]?.token || ""}` } },
  );
  return {
    status: r.status,
    bytes: Buffer.from(await r.arrayBuffer()),
    type: r.headers.get("content-type"),
  };
}
async function fixture(bytes = clean) {
  const path = `${people.owner.id}/${randomUUID()}`;
  paths.push(path);
  expect(
    (
      await authAdmin.storage
        .from("credentials")
        .upload(path, bytes, { contentType: "application/pdf" })
    ).error,
  ).toBeNull();
  const c = await transaction(async (db) => {
    const c = await one(
      db,
      "insert into public.credentials(user_id,kind,label,storage_path) values($1,'qualification','Synthetic quarantine evidence',$2) returning *",
      [people.owner.id, path],
    );
    await db.query(
      "insert into private.document_scans(credential_id,storage_path,sha256,size_bytes,mime,next_attempt_at) values($1,$2,$3,$4,'application/pdf',now()+interval '1 hour')",
      [c!.id, path, hashDocument(bytes), bytes.length],
    );
    return c!;
  });
  credentials.push(c.id);
  return c;
}
async function claim(id: string, attempts = 1): Promise<DocumentClaim> {
  return (await one(
    pool,
    "update private.document_scans set status='scanning',attempts=$3,claim_token=$2,lease_expires_at=now()+interval '60 seconds' where credential_id=$1 returning *",
    [id, randomUUID(), attempts],
  ))!;
}
async function state(id: string) {
  return one(
    pool,
    "select * from private.document_scans where credential_id=$1",
    [id],
  );
}
// Leave room for this functional file regardless of Vitest file ordering.
// Runtime security tests retain their real limits and counters.
beforeAll(() => waitForSharedIPBudget({ api: 150, auth: 15, mfa: 10 }), 65000);
beforeAll(async () => {
  for (const role of ["owner", "other", "admin"]) {
    const email = `document-${randomUUID()}@example.test`,
      password = localDemoPassword();
    const r = await authAdmin.auth.admin.createUser({
      email,
      password,
      email_confirm: true,
    });
    expect(r.error).toBeNull();
    const id = r.data.user!.id;
    users.push(id);
    await pool.query(
      "insert into public.profiles(id,email,full_name,profession,is_practitioner,is_admin) values($1,$2,$3,'Physiotherapist',$4,$5)",
      [id, email, `Document QA ${role}`, role !== "admin", role === "admin"],
    );
    const signed = await createAuthClient().auth.signInWithPassword({
      email,
      password,
    });
    expect(signed.error).toBeNull();
    people[role] = { id, email, token: signed.data.session!.access_token };
  }
  people.adminPassword = { ...people.admin };
  const factor = await call("/auth/mfa/enroll", "admin", "POST", {
    name: "Document QA authenticator",
  });
  expect(factor.status).toBe(201);
  const verified = await call("/auth/mfa/verify", "admin", "POST", {
    factor_id: factor.data.id,
    code: totp(factor.data.secret),
    native: true,
  });
  expect(verified.status).toBe(200);
  people.admin.token = verified.data.session.access_token;
}, 30000);
afterAll(async () => {
  // Stop future operator-event selection before collecting fixture evidence.
  await pool.query(
    "update public.profiles set is_admin=false,verification_status='suspended' where id=any($1::uuid[])",
    [users],
  );
  const captures: string[] = [];
  const ds = await rows(
    pool,
    "select d.* from private.deliveries d join public.notifications n on n.id=d.notification_id join private.outbox e on e.id=n.event_id where (e.resource_id=any($1::uuid[]) or d.user_id=any($2::uuid[])) and d.smtp_message_id is not null",
    [credentials, users],
  );
  for (const d of ds) {
    const e = await findLocalCapture(d);
    if (e.outcome === "matched") captures.push(e.capture_id);
  }
  await transaction(async (db) => {
    const es = (
      await rows(
        db,
        "select id from private.outbox where resource_id=any($1::uuid[]) or actor_id=any($2::uuid[]) for update",
        [[...credentials, ...users], users],
      )
    ).map((e) => e.id);
    // Fanout takes a foreign-key key-share lock on its recipient profile.
    // Lock after the owned outbox rows (the worker's order), then delete every
    // notification addressed to these temporary users in this transaction.
    await db.query(
      "select id from public.profiles where id=any($1::uuid[]) order by id for update",
      [users],
    );
    await db.query(
      "delete from private.deliveries where notification_id in(select id from public.notifications where event_id=any($1::uuid[])) or user_id=any($2::uuid[])",
      [es, users],
    );
    await db.query(
      "delete from public.notifications where event_id=any($1::uuid[]) or user_id=any($2::uuid[])",
      [es, users],
    );
    await db.query("delete from private.outbox where id=any($1::uuid[])", [es]);
    await db.query(
      "delete from private.audit where resource_id=any($1::uuid[]) or actor_id=any($2::uuid[])",
      [[...credentials, ...users], users],
    );
    await db.query("delete from public.credentials where id=any($1::uuid[])", [
      credentials,
    ]);
    await db.query("delete from public.profiles where id=any($1::uuid[])", [
      users,
    ]);
  });
  if (paths.length)
    expect(
      (await authAdmin.storage.from("credentials").remove(paths)).error,
    ).toBeNull();
  for (const id of users)
    expect((await authAdmin.auth.admin.deleteUser(id)).error).toBeNull();
  if (captures.length)
    await fetch("http://127.0.0.1:55424/api/v1/messages", {
      method: "DELETE",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ IDs: captures }),
    });
  await pool.end();
}, 30000);
describe("Private document quarantine with local ClamAV", () => {
  it("uses the real local scanner and rejects stale or malformed engine evidence", async () => {
    expect((await scanDocument(clean)).status).toBe("clean");
    expect((await scanDocument(eicar)).status).toBe("blocked");
    expect(() => validateEngine("OK")).toThrow(ScanError);
    expect(() =>
      validateEngine("ClamAV 1.4.6/1/Mon Jan 1 00:00:00 2024"),
    ).toThrow("scanner_signatures_stale");
  });
  it("validates canonical base64 and MIME, then durably queues a private uploaded object", async () => {
    const payload = {
      kind: "qualification",
      label: "Synthetic uploaded evidence",
      expires_at: null,
      filename: "evidence.pdf",
      content: clean.toString("base64"),
      mime: "application/pdf",
    };
    expect(
      (
        await call("/v1/credentials", "owner", "POST", {
          ...payload,
          content: payload.content + "!",
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await call("/v1/credentials", "owner", "POST", {
          ...payload,
          mime: "image/png",
        })
      ).status,
    ).toBe(400);
    expect(
      (await call("/v1/credentials", "admin", "POST", payload)).status,
    ).toBe(403);
    const r = await call("/v1/credentials", "owner", "POST", payload);
    expect(r.status, r.data.error).toBe(201);
    credentials.push(r.data.id);
    const s = await state(r.data.id);
    paths.push(s!.storage_path);
    expect(s!.sha256).toBe(hashDocument(clean));
    expect(s!.size_bytes).toBe(clean.length);
    expect(r.data.scan_status).toBe("queued");
    expect(
      await one(
        pool,
        "select id from private.outbox where resource_id=$1 and event_type='document.received'",
        [r.data.id],
      ),
    ).toBeTruthy();
  });
  it("blocks download and approval while quarantined, including MFA and cross-account denial", async () => {
    const c = await fixture();
    for (const who of ["owner", "admin"])
      expect((await document(c.id, who)).status).toBe(409);
    expect((await document(c.id, "other")).status).toBe(404);
    expect((await document(c.id, "adminPassword")).status).toBe(403);
    expect(
      (
        await call(`/v1/admin/credentials/${c.id}`, "admin", "POST", {
          status: "approved",
          note: "Synthetic review",
        })
      ).status,
    ).toBe(409);
    for (const who of ["owner", "other", "adminPassword"])
      expect(
        (
          await call(`/v1/admin/credentials/${c.id}/rescan`, who, "POST", {
            reason: "Synthetic retry denial check",
          })
        ).status,
      ).toBe(403);
    const direct = await fetch(
      `${process.env.SUPABASE_URL}/storage/v1/object/authenticated/credentials/${c.storage_path}`,
      {
        headers: {
          apikey: process.env.SUPABASE_ANON_KEY!,
          Authorization: `Bearer ${people.owner.token}`,
        },
      },
    );
    expect(direct.ok).toBe(false);
  });
  it("allows only a clean, hash-matching document to be downloaded and approved, with one review-ready event", async () => {
    const c = await fixture(),
      owned = await claim(c.id);
    await processDocumentClaim(owned);
    await processDocumentClaim(owned);
    expect((await state(c.id))!.status).toBe("clean");
    const d = await document(c.id);
    expect(d.status).toBe(200);
    expect(d.bytes.equals(clean)).toBe(true);
    expect(d.type).toContain("application/octet-stream");
    expect(
      (
        await call(`/v1/admin/credentials/${c.id}`, "admin", "POST", {
          status: "approved",
          note: "Synthetic review after safety check",
        })
      ).status,
    ).toBe(200);
    expect(
      await rows(
        pool,
        "select id from private.outbox where resource_id=$1 and event_type='verification.submitted'",
        [c.id],
      ),
    ).toHaveLength(1);
  });
  it("quarantines a scanner-positive storage fixture and refuses a reviewer override", async () => {
    // Direct storage fixture exercises the worker; the public upload endpoint
    // separately rejects this plain-text file because it is not a PDF/image.
    const c = await fixture(eicar);
    await processDocumentClaim(await claim(c.id));
    expect((await state(c.id))!.status).toBe("blocked");
    expect((await document(c.id, "admin")).status).toBe(409);
    expect(
      (
        await call(`/v1/admin/credentials/${c.id}`, "admin", "POST", {
          status: "approved",
          note: "Attempt to override blocked file",
        })
      ).status,
    ).toBe(409);
    expect(
      (
        await call(`/v1/admin/credentials/${c.id}/rescan`, "admin", "POST", {
          reason: "Attempt to retry blocked file",
        })
      ).status,
    ).toBe(409);
    expect(
      (await one(pool, "select status from public.credentials where id=$1", [
        c.id,
      ]))!.status,
    ).toBe("rejected");
  });
  it("bounds scanner failures and supports an audited MFA administrator retry without accepting stale results", async () => {
    const c = await fixture();
    const failed = async () => {
      throw new ScanError("scanner_unavailable");
    };
    await processDocumentClaim(await claim(c.id), failed);
    expect((await state(c.id))!.status).toBe("queued");
    const old = await claim(c.id, 4);
    await processDocumentClaim(old, failed);
    expect((await state(c.id))!.status).toBe("failed");
    expect(
      (
        await call(`/v1/admin/credentials/${c.id}/rescan`, "admin", "POST", {
          reason: "Scanner restored after synthetic outage",
        })
      ).status,
    ).toBe(200);
    expect((await state(c.id))!.status).toBe("queued");
    const spy = vi.fn(async () => ({
      status: "clean" as const,
      engine: "stale claim",
    }));
    await processDocumentClaim(old, spy);
    expect(spy).not.toHaveBeenCalled();
    expect(
      await rows(
        pool,
        "select id from private.outbox where resource_id=$1 and event_type='document.scan_failed'",
        [c.id],
      ),
    ).toHaveLength(1);
    expect(
      await rows(
        pool,
        "select id from private.audit where resource_id=$1 and event='document.scan_retry_requested'",
        [c.id],
      ),
    ).toHaveLength(1);
    await pool.query(
      "update private.document_scans set next_attempt_at=now()+interval '1 hour' where credential_id=$1",
      [c.id],
    );
  });
  it("rejects changed bytes before scanning and revokes clean status when download integrity changes", async () => {
    const c = await fixture(),
      spy = vi.fn(scanDocument);
    await processDocumentClaim(await claim(c.id), spy, async () =>
      Buffer.from("tampered"),
    );
    expect(spy).not.toHaveBeenCalled();
    expect((await state(c.id))!.error_code).toBe("document_integrity_mismatch");
    const good = await fixture();
    await processDocumentClaim(await claim(good.id));
    expect(
      (
        await authAdmin.storage
          .from("credentials")
          .update(
            good.storage_path,
            Buffer.from("%PDF-1.4\nChanged after scan"),
            { contentType: "application/pdf" },
          )
      ).error,
    ).toBeNull();
    expect((await document(good.id)).status).toBe(409);
    expect((await state(good.id))!.status).toBe("failed");
  });
  it("recovers expired scan leases without letting an old result clear quarantine", async () => {
    const c = await fixture(),
      old = await claim(c.id);
    await pool.query(
      "update private.document_scans set lease_expires_at=now()-interval '1 second' where credential_id=$1",
      [c.id],
    );
    const spy = vi.fn(scanDocument);
    await processDocumentClaim(old, spy);
    expect(spy).not.toHaveBeenCalled();
    await claimDocument();
    expect((await state(c.id))!.status).toBe("queued");
    expect((await state(c.id))!.claim_token).toBeNull();
    await pool.query(
      "update private.document_scans set next_attempt_at=now()+interval '1 hour' where credential_id=$1",
      [c.id],
    );
  });
  it("captures private document lifecycle notifications locally without document bytes or paths", async () => {
    let found: any;
    for (let i = 0; i < 40; i++) {
      await processEvents();
      await deliverEmails();
      found = await one(
        pool,
        "select d.* from private.deliveries d join public.notifications n on n.id=d.notification_id join private.outbox e on e.id=n.event_id where e.resource_id=any($1::uuid[]) and e.event_type='document.upload_rejected' and d.user_id=$2 and d.channel='email' and d.status='accepted'",
        [credentials, people.owner.id],
      );
      if (found) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    expect(found).toBeTruthy();
    expect((await findLocalCapture(found)).outcome).toBe("matched");
    const es = await rows(
      pool,
      "select metadata from private.outbox where resource_id=any($1::uuid[])",
      [credentials],
    );
    expect(JSON.stringify(es)).not.toContain("storage_path");
    expect(JSON.stringify(es)).not.toContain(clean.toString("base64"));
  }, 20000);
});
