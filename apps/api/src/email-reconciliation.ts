import { audit } from "./events.ts";
import { ensure, one, pool, transaction } from "./db.ts";
import {
  findLocalCapture,
  type CaptureEvidence,
  type EmailSnapshot,
} from "./email-evidence.ts";

const messages = {
  matched:
    "Matching email found in local mail capture. This confirms local capture only.",
  not_found:
    "No matching local capture found. Delivery remains held; no email was resent.",
  mismatch:
    "Capture evidence does not match this attempt. Delivery remains held.",
  multiple: "Multiple matching captures require review. Delivery remains held.",
  unavailable:
    "Local mail capture could not be checked. Delivery remains held; try again later.",
  legacy:
    "This older attempt has no evidence snapshot. Delivery remains held for manual review.",
  already_resolved:
    "This delivery has already been reconciled with local capture.",
};
function result(outcome: keyof typeof messages) {
  return {
    outcome,
    status: ["matched", "already_resolved"].includes(outcome)
      ? "accepted"
      : "ambiguous",
    message: messages[outcome],
  };
}
function check(d: any) {
  ensure(d, 404, "Delivery not found.");
  ensure(
    d.channel === "email" &&
      (d.email_provider === null || d.email_provider === "mailpit"),
    409,
    "Only local email delivery can be reconciled with local capture.",
  );
  ensure(
    d.status === "ambiguous" || (d.status === "accepted" && d.capture_id),
    409,
    "Only held email can be reconciled.",
  );
}

// Caller authenticates an MFA-verified administrator. Injection is test-only;
// the HTTP command always uses the local adapter and accepts only a delivery ID.
export async function reconcileLocalEmail(
  id: string,
  actor: string,
  lookup: (
    snapshot: EmailSnapshot,
  ) => Promise<CaptureEvidence> = findLocalCapture,
) {
  const snapshot = await one(
    pool,
    "select * from private.deliveries where id=$1",
    [id],
  );
  check(snapshot);
  if (snapshot.capture_id) return result("already_resolved");
  let evidence: CaptureEvidence | { outcome: "legacy" };
  if (
    !snapshot.smtp_message_id ||
    !snapshot.smtp_recipient ||
    !snapshot.smtp_content_hash
  )
    evidence = { outcome: "legacy" };
  else {
    try {
      evidence = await lookup(snapshot);
    } catch {
      evidence = { outcome: "unavailable" };
    }
  }
  // Do not hold a database transaction/row lock while waiting for Mailpit.
  return transaction(async (db) => {
    const d = await one(
      db,
      "select * from private.deliveries where id=$1 for update",
      [id],
    );
    check(d);
    if (d.capture_id) return result("already_resolved");
    ensure(
      d.smtp_message_id === snapshot.smtp_message_id &&
        d.smtp_recipient === snapshot.smtp_recipient &&
        d.smtp_content_hash === snapshot.smtp_content_hash,
      409,
      "Delivery attempt changed during lookup. Check its current status.",
    );
    if (evidence.outcome === "matched") {
      await db.query(
        "update private.deliveries set status='accepted',provider_id=smtp_message_id,capture_id=$2,reconciled_at=clock_timestamp(),reconciled_by=$3,error=null,claim_token=null,lease_expires_at=null where id=$1",
        [id, evidence.capture_id, actor],
      );
      await audit(db, actor, "delivery.reconciled", id, {
        source: "local_mailpit",
        capture_id: evidence.capture_id,
        message_id: d.smtp_message_id,
      });
    } else {
      await audit(db, actor, "delivery.reconciliation_checked", id, {
        source: "local_mailpit",
        outcome: evidence.outcome,
      });
    }
    return result(evidence.outcome);
  });
}
