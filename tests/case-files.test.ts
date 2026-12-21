import { beforeAll, beforeEach, afterAll, it, expect } from "vitest";
import { randomUUID } from "node:crypto";
import { pool, one, rows, transaction } from "../apps/api/src/db.ts";
import {
  createRefundFixture,
  paidRefundBooking,
  cleanupRefundFixture,
  type RefundFixture,
} from "./helpers/refund-fixture.ts";
import { waitForSharedIPBudget } from "../scripts/test-budget.ts";
import {
  caseFileStore,
  caseFileHash,
  decodeCaseFile,
  caseFileBucket,
  type CaseFileStore,
} from "../apps/api/src/case-file-storage.ts";
import {
  uploadCaseFile,
  caseFilesView,
  caseFileContext,
  emitCaseFile,
} from "../apps/api/src/case-files.ts";
import {
  processCaseFileClaim,
  recoverCaseFileLeases,
  cleanupCaseFileObjects,
} from "../apps/api/src/case-file-workers.ts";
import { scanDocument, ScanError } from "../apps/api/src/document-scanner.ts";
import { buildAccountExport } from "../apps/api/src/account-export.ts";
import { waitForNotificationCapture } from "./helpers/notification-capture.ts";
let f: RefundFixture, b: any, c: any;
const clean = Buffer.from("%PDF-1.4\nSynthetic private case evidence\n%%EOF");
const paths = new Set<string>();
const input = (extra: any = {}) => ({
  upload_key: randomUUID(),
  request_id: null,
  label: "Private fixture evidence",
  mime: "application/pdf" as const,
  content: clean.toString("base64"),
  ...extra,
});
async function call(
  path: string,
  who = "requester",
  method = "GET",
  body?: any,
) {
  const r = await fetch("http://127.0.0.1:4100/api/v1" + path, {
    method,
    headers: {
      "Content-Type": "application/json",
      ...(who ? { Authorization: "Bearer " + f.people[who].token } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: r.status, data: await r.json() };
}
async function getFile(id: string, who = "requester") {
  const r = await fetch(
    `http://127.0.0.1:4100/api/v1/cases/${c.id}/files/${id}/download`,
    { headers: { Authorization: "Bearer " + f.people[who].token } },
  );
  return {
    status: r.status,
    bytes: Buffer.from(await r.arrayBuffer()),
    cache: r.headers.get("cache-control"),
    disposition: r.headers.get("content-disposition"),
  };
}
const memory = (): CaseFileStore => ({
  put: async () => {},
  get: async () => clean,
  remove: async () => {},
});
async function scannedFixture(options: any = {}) {
  const id = randomUUID(),
    path = `${c.id}/${id}`;
  paths.add(path);
  return one(
    pool,
    `insert into private.case_files(id,case_id,owner_id,upload_key,label,storage_path,sha256,size_bytes,mime,status,uploaded_at,scan_claim,scan_lease_expires_at,scan_attempts,next_scan_at) values($1,$2,$3,$4,'Private scanner fixture',$5,$6,$7,'application/pdf','scanning',clock_timestamp(),$8,clock_timestamp()+interval '60 seconds',$9,clock_timestamp()+interval '1 day') returning *`,
    [
      id,
      c.id,
      f.people.requester.id,
      randomUUID(),
      path,
      options.hash || caseFileHash(clean),
      clean.length,
      randomUUID(),
      options.attempts || 1,
    ],
  );
}
async function untilFile(id: string, status: string) {
  for (let n = 0; n < 80; n++) {
    const row = await one(
      pool,
      "select * from private.case_files where id=$1",
      [id],
    );
    if (row?.status === status) return row;
    await new Promise((r) => setTimeout(r, 250));
  }
  throw Error("File did not reach " + status);
}
beforeAll(async () => {
  await waitForSharedIPBudget({ api: 100, auth: 12, mfa: 3 });
  f = await createRefundFixture();
  f.people.admin.mfa_verified = true;
}, 65000);
beforeEach(async () => {
  const made = await paidRefundBooking(f);
  b = made.b;
  await pool.query(
    "update public.bookings set status='disputed',payment_provider='local_simulator',payout_status='paused' where id=$1",
    [b.id],
  );
  c = await one(
    pool,
    "insert into public.cases(booking_id,reporter_id,category,description) values($1,$2,'dispute','Synthetic private case with supporting files') returning *",
    [b.id, f.people.requester.id],
  );
});
afterAll(async () => {
  if (f) {
    for (const row of await rows(
      pool,
      "select storage_path from private.case_files where owner_id=any($1::uuid[])",
      [[f.people.requester.id, f.people.practitioner.id]],
    ))
      paths.add(row.storage_path);
    await cleanupRefundFixture(f);
  }
  for (const path of paths) await caseFileStore.remove(path);
  await pool.query(
    "delete from private.case_file_cleanup where storage_path=any($1::text[])",
    [[...paths]],
  );
  await pool.end();
}, 30000);
it("uploads, scans and privately downloads reporter evidence through the local API", async () => {
  const sent = await call(`/cases/${c.id}/files`, "requester", "POST", input());
  expect(sent.status).toBe(201);
  const file = await untilFile(sent.data.id, "clean");
  for (const type of ["dispute.file_received", "dispute.file_ready"]) {
    const event = await one(
      pool,
      "select * from private.outbox where resource_id=$1 and event_type=$2",
      [c.id, type],
    );
    expect(
      await caseFileContext(pool, event, f.people.requester.id),
    ).toBeTruthy();
    const capture = await waitForNotificationCapture(
      event.id,
      f.people.requester.id,
    );
    expect(capture.delivery.body).not.toContain(file.label);
  }
  paths.add(file.storage_path);
  const download = await getFile(file.id);
  expect(download.status).toBe(200);
  expect(download.bytes.equals(clean)).toBe(true);
  expect(download.cache).toBe("no-store");
  expect(download.disposition).toContain("attachment;");
  expect((await getFile(file.id, "admin")).status).toBe(200);
  const snapshot = await call(`/cases/${c.id}/evidence`, "admin");
  expect(snapshot.status).toBe(200);
  expect(snapshot.data.supporting_files.review_version).toBe(
    snapshot.data.review_version,
  );
  expect(snapshot.data.supporting_files.files[0].id).toBe(file.id);
  expect(snapshot.data.supporting_files.files[0].owner_name).toBe(
    f.people.requester.full_name,
  );
  expect(JSON.stringify(snapshot.data)).not.toContain(file.storage_path);
  const otherSnapshot = await call(`/cases/${c.id}/evidence`, "practitioner");
  expect(otherSnapshot.data.supporting_files.files).toEqual([]);
  expect(otherSnapshot.data.supporting_files.can_add_report_file).toBe(false);
  expect(otherSnapshot.data.supporting_files.upload_requests).toEqual([]);
  expect((await getFile(file.id, "practitioner")).status).toBe(404);
  expect((await getFile(file.id, "password")).status).toBeGreaterThanOrEqual(
    400,
  );
  expect(
    (await call(`/cases/${c.id}/files`, "practitioner")).data.files,
  ).toEqual([]);
  expect((await call(`/cases/${c.id}/files`, "")).status).toBe(401);
  const raw = await fetch(
    `${process.env.SUPABASE_URL}/storage/v1/object/authenticated/${caseFileBucket}/${file.storage_path}`,
    {
      headers: {
        apikey: process.env.SUPABASE_ANON_KEY!,
        Authorization: "Bearer " + f.people.requester.token,
      },
    },
  );
  expect(raw.status).toBeGreaterThanOrEqual(400);
}, 30000);
it("requires a respondent-owned same-case request for a non-reporter upload", async () => {
  expect(
    (await call(`/cases/${c.id}/files`, "practitioner", "POST", input()))
      .status,
  ).toBe(403);
  const req = await one(
    pool,
    "insert into private.case_evidence_requests(case_id,respondent_id,requested_by,request_key,question,due_at,policy_version) values($1,$2,$3,$4,'Please supply supporting file evidence',clock_timestamp()+interval '72 hours','qa') returning id",
    [c.id, f.people.practitioner.id, f.people.admin.id, randomUUID()],
  );
  const targets = (await call(`/cases/${c.id}/evidence`, "practitioner")).data
    .supporting_files.upload_requests;
  expect(targets.map((x: any) => x.id)).toEqual([req.id]);
  expect(
    (await call(`/cases/${c.id}/evidence`, "requester")).data.supporting_files
      .upload_requests,
  ).toEqual([]);
  expect(
    (
      await call(
        `/cases/${c.id}/files`,
        "practitioner",
        "POST",
        input({ request_id: req.id }),
      )
    ).status,
  ).toBe(201);
  await expect(
    uploadCaseFile(
      f.people.requester,
      c.id,
      input({ request_id: req.id }),
      memory(),
    ),
  ).rejects.toMatchObject({ status: 404 });
});
it("deduplicates exact upload retries and rejects changed bytes or labels", async () => {
  let puts = 0;
  const store = {
      ...memory(),
      put: async () => {
        puts++;
      },
    },
    v = input();
  const first = await uploadCaseFile(f.people.requester, c.id, v, store);
  const retry = await uploadCaseFile(f.people.requester, c.id, v, store);
  expect(retry.id).toBe(first.id);
  expect(retry.replayed).toBe(true);
  expect(puts).toBe(1);
  await expect(
    uploadCaseFile(
      f.people.requester,
      c.id,
      { ...v, label: "Different evidence" },
      store,
    ),
  ).rejects.toMatchObject({ status: 409 });
});
it("keeps failed uploads tracked and queues their private object cleanup", async () => {
  await expect(
    uploadCaseFile(f.people.requester, c.id, input(), {
      ...memory(),
      put: async () => {
        throw Error("offline");
      },
    }),
  ).rejects.toMatchObject({ status: 503 });
  const file = await one(
    pool,
    "select * from private.case_files where case_id=$1",
    [c.id],
  );
  expect(file.status).toBe("failed");
  expect(file.uploaded_at).toBeNull();
  expect(
    await one(
      pool,
      "select storage_path from private.case_file_cleanup where storage_path=$1",
      [file.storage_path],
    ),
  ).toBeTruthy();
});
it("blocks a decision while upload is active and denies acceptance after respondent suspension", async () => {
  let release!: () => void, started!: () => void;
  const ready = new Promise<void>((r) => (started = r)),
    hold = new Promise<void>((r) => (release = r));
  const pending = uploadCaseFile(f.people.requester, c.id, input(), {
    ...memory(),
    put: async () => {
      started();
      await hold;
    },
  });
  void pending.catch(() => {});
  await ready;
  try {
    const version = await one(
      pool,
      "select review_version from public.cases where id=$1",
      [c.id],
    );
    const decided = await call(`/admin/cases/${c.id}`, "admin", "POST", {
      action: "resume",
      resolution: "Synthetic decision after file review",
      review_version: version.review_version,
    });
    expect(decided.status).toBe(409);
    expect(decided.data.error).toContain("supporting-file");
    await pool.query(
      "update public.profiles set verification_status='suspended' where id=$1",
      [f.people.requester.id],
    );
    release();
    await expect(pending).rejects.toMatchObject({ status: 409 });
    expect(
      (
        await one(
          pool,
          "select status from private.case_files where case_id=$1",
          [c.id],
        )
      ).status,
    ).toBe("failed");
  } finally {
    release();
    await pending.catch(() => {});
    await pool.query(
      "update public.profiles set verification_status='verified' where id=$1",
      [f.people.requester.id],
    );
  }
});
it("rejects invalid encoding, mismatched type and oversized files", () => {
  expect(() => decodeCaseFile("not base64", "application/pdf")).toThrow();
  expect(() => decodeCaseFile(clean.toString("base64"), "image/png")).toThrow();
  expect(() =>
    decodeCaseFile(
      Buffer.alloc(10485761).toString("base64"),
      "application/pdf",
    ),
  ).toThrow();
});
it("holds unscanned files and rejects changed storage bytes before scanning", async () => {
  const claim = await scannedFixture();
  expect((await getFile(claim.id)).status).toBe(409);
  await processCaseFileClaim(
    claim,
    async () => ({ status: "clean", engine: "QA scanner" }),
    { ...memory(), get: async () => Buffer.from("different") },
  );
  const file = await one(pool, "select * from private.case_files where id=$1", [
    claim.id,
  ]);
  expect(file.status).toBe("failed");
  expect(file.error_code).toBe("file_integrity_mismatch");
});
it("fences an expired scan result even after the scanner returns clean", async () => {
  const claim = await scannedFixture();
  await processCaseFileClaim(
    claim,
    async () => {
      await pool.query(
        "update private.case_files set scan_lease_expires_at=clock_timestamp()-interval '1 second' where id=$1",
        [claim.id],
      );
      return { status: "clean", engine: "QA scanner" };
    },
    memory(),
  );
  expect(
    (
      await one(pool, "select status from private.case_files where id=$1", [
        claim.id,
      ])
    ).status,
  ).toBe("scanning");
  await recoverCaseFileLeases();
  expect(
    (
      await one(pool, "select status from private.case_files where id=$1", [
        claim.id,
      ])
    ).status,
  ).toBe("queued");
});
it("bounds repeated scanner failures and preserves unavailable state", async () => {
  const claim = await scannedFixture({ attempts: 4 });
  await processCaseFileClaim(
    claim,
    async () => {
      throw new ScanError("scanner_unavailable");
    },
    memory(),
  );
  expect(
    (
      await one(pool, "select status from private.case_files where id=$1", [
        claim.id,
      ])
    ).status,
  ).toBe("failed");
  expect((await getFile(claim.id)).status).toBe(409);
});
it("blocks the harmless antivirus test pattern using the real local scanner", async () => {
  const virus = Buffer.from(
    "X5O!P%@AP[4\\PZX54(P^)7CC)7}$EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*",
  );
  const claim = await scannedFixture();
  await pool.query(
    "update private.case_files set size_bytes=$2,sha256=$3 where id=$1",
    [claim.id, virus.length, caseFileHash(virus)],
  );
  claim.size_bytes = virus.length;
  claim.sha256 = caseFileHash(virus);
  await processCaseFileClaim(claim, scanDocument, {
    ...memory(),
    get: async () => virus,
  });
  expect(
    (
      await one(pool, "select status from private.case_files where id=$1", [
        claim.id,
      ])
    ).status,
  ).toBe("blocked");
  expect((await getFile(claim.id)).status).toBe(409);
}, 30000);
it("binds generic notifications to the current file revision and audience", async () => {
  const claim = await scannedFixture();
  await processCaseFileClaim(
    claim,
    async () => ({ status: "clean", engine: "QA scanner" }),
    memory(),
  );
  const e = await one(
    pool,
    "select * from private.outbox where resource_id=$1 and event_type='dispute.file_ready'",
    [c.id],
  );
  expect(await caseFileContext(pool, e, f.people.requester.id)).toBeTruthy();
  expect(await caseFileContext(pool, e, f.people.practitioner.id)).toBeNull();
  const adminNotice = await caseFileContext(pool, e, f.people.admin.id);
  expect(adminNotice?.body).not.toContain("Private scanner fixture");
  expect(JSON.stringify(e.metadata)).not.toContain(claim.label);
  await pool.query(
    "update private.case_files set revision=revision+1 where id=$1",
    [claim.id],
  );
  expect(await caseFileContext(pool, e, f.people.requester.id)).toBeNull();
});
it("exports only the submitting account file metadata without storage paths", async () => {
  const claim = await scannedFixture();
  const own = JSON.parse(
    (await buildAccountExport(pool, f.people.requester.id)).payload,
  );
  const other = JSON.parse(
    (await buildAccountExport(pool, f.people.practitioner.id)).payload,
  );
  expect(
    own.sections.case_files.find((x: any) => x.id === claim.id),
  ).toBeTruthy();
  expect(
    other.sections.case_files.find((x: any) => x.id === claim.id),
  ).toBeUndefined();
  expect(JSON.stringify(own.sections.case_files)).not.toContain(
    claim.storage_path,
  );
});
it("requires current review version after supporting evidence is processed", async () => {
  const claim = await scannedFixture();
  await processCaseFileClaim(
    claim,
    async () => ({ status: "clean", engine: "QA scanner" }),
    memory(),
  );
  const stale = await call(`/admin/cases/${c.id}`, "admin", "POST", {
    action: "resume",
    resolution: "Synthetic reviewed decision",
    review_version: c.review_version,
  });
  expect(stale.status).toBe(409);
  const live = await one(
    pool,
    "select review_version from public.cases where id=$1",
    [c.id],
  );
  expect(
    (
      await call(`/admin/cases/${c.id}`, "admin", "POST", {
        action: "resume",
        resolution: "Synthetic reviewed decision",
        review_version: live.review_version,
      })
    ).status,
  ).toBe(200);
  await expect(
    uploadCaseFile(f.people.requester, c.id, input(), memory()),
  ).rejects.toMatchObject({ status: 409 });
  const closed = (await call(`/cases/${c.id}/evidence`)).data;
  expect(closed.supporting_files.can_add_report_file).toBe(false);
  expect(closed.supporting_files.upload_requests).toEqual([]);
  const event = await one(
    pool,
    "select * from private.outbox where resource_id=$1 and event_type='dispute.file_ready'",
    [c.id],
  );
  expect(await caseFileContext(pool, event, f.people.requester.id)).toBeNull();
});

it("allows only MFA support to retry a current failed scan and never bypasses a blocked file", async () => {
  const claim = await scannedFixture({ attempts: 4 });
  await caseFileStore.put(claim.storage_path, clean, "application/pdf");
  await processCaseFileClaim(
    claim,
    async () => {
      throw new ScanError("scan_unavailable");
    },
    memory(),
  );
  const failed = await one(
    pool,
    "select * from private.case_files where id=$1",
    [claim.id],
  );
  const endpoint = `/admin/cases/${c.id}/files/${claim.id}/retry`;
  const body = {
    revision: failed.revision,
    reason: "Scanner recovered after local test outage",
  };
  expect((await call(endpoint, "requester", "POST", body)).status).toBe(403);
  expect((await call(endpoint, "password", "POST", body)).status).toBe(403);
  expect(
    (
      await call(endpoint, "admin", "POST", {
        ...body,
        revision: failed.revision - 1,
      })
    ).status,
  ).toBe(409);
  expect((await call(endpoint, "admin", "POST", body)).status).toBe(200);
  expect((await call(endpoint, "admin", "POST", body)).status).toBe(409);
  await untilFile(claim.id, "clean");
  const retryEvent = await one(
    pool,
    "select * from private.outbox where resource_id=$1 and event_type='dispute.file_retry_requested'",
    [c.id],
  );
  await waitForNotificationCapture(retryEvent.id, f.people.requester.id);
  expect((await getFile(claim.id, "admin")).status).toBe(200);
  const blocked = await scannedFixture();
  await processCaseFileClaim(
    blocked,
    async () => ({ status: "blocked", engine: "QA scanner" }),
    memory(),
  );
  expect(
    (
      await call(
        `/admin/cases/${c.id}/files/${blocked.id}/retry`,
        "admin",
        "POST",
        { ...body, revision: blocked.revision + 1 },
      )
    ).status,
  ).toBe(409);
}, 30000);

it("revokes private file access and notifications when the uploader is suspended", async () => {
  const claim = await scannedFixture();
  await caseFileStore.put(claim.storage_path, clean, "application/pdf");
  await processCaseFileClaim(
    claim,
    async () => ({ status: "clean", engine: "QA scanner" }),
    memory(),
  );
  const event = await one(
    pool,
    "select * from private.outbox where resource_id=$1 and event_type='dispute.file_ready'",
    [c.id],
  );
  await pool.query(
    "update public.profiles set verification_status='suspended' where id=$1",
    [f.people.requester.id],
  );
  try {
    expect((await getFile(claim.id)).status).toBe(403);
    expect(
      await caseFileContext(pool, event, f.people.requester.id),
    ).toBeNull();
    expect((await getFile(claim.id, "admin")).status).toBe(200);
  } finally {
    await pool.query(
      "update public.profiles set verification_status='verified' where id=$1",
      [f.people.requester.id],
    );
  }
});

it("does not retain a file when its requested-information scope closes during upload", async () => {
  const req = await one(
    pool,
    "insert into private.case_evidence_requests(case_id,respondent_id,requested_by,request_key,question,due_at,policy_version) values($1,$2,$3,$4,'Please supply supporting file evidence',clock_timestamp()+interval '72 hours','qa') returning id",
    [c.id, f.people.practitioner.id, f.people.admin.id, randomUUID()],
  );
  await expect(
    uploadCaseFile(f.people.practitioner, c.id, input({ request_id: req.id }), {
      ...memory(),
      put: async () => {
        await pool.query(
          "update private.case_evidence_requests set status='withdrawn',withdrawn_at=clock_timestamp() where id=$1",
          [req.id],
        );
      },
    }),
  ).rejects.toMatchObject({ status: 409 });
  const file = await one(
    pool,
    "select * from private.case_files where case_id=$1",
    [c.id],
  );
  expect(file.status).toBe("failed");
  expect(
    await one(
      pool,
      "select 1 from private.case_file_cleanup where storage_path=$1",
      [file.storage_path],
    ),
  ).toBeTruthy();
  expect(
    (await call(`/cases/${c.id}/evidence`, "practitioner")).data
      .supporting_files.upload_requests,
  ).toEqual([]);
});

it("keeps a durable object-cleanup tombstone after its case is deleted", async () => {
  const claim = await scannedFixture();
  await caseFileStore.put(claim.storage_path, clean, "application/pdf");
  await pool.query("delete from public.cases where id=$1", [c.id]);
  expect(
    await one(pool, "select 1 from private.case_files where id=$1", [claim.id]),
  ).toBeUndefined();
  const tombstone = await one(
    pool,
    "select * from private.case_file_cleanup where storage_path=$1",
    [claim.storage_path],
  );
  expect(tombstone).toBeTruthy();
  // Let the actual worker perform the delete, without resetting its claim.
  for (let n = 0; n < 80; n++) {
    const row = await one(
      pool,
      "select status from private.case_file_cleanup where storage_path=$1",
      [claim.storage_path],
    );
    if (row.status === "removed") break;
    await cleanupCaseFileObjects();
    await new Promise((r) => setTimeout(r, 100));
  }
  expect(
    (
      await one(
        pool,
        "select status from private.case_file_cleanup where storage_path=$1",
        [claim.storage_path],
      )
    ).status,
  ).toBe("removed");
  await expect(caseFileStore.get(claim.storage_path)).rejects.toThrow();
}, 30000);
