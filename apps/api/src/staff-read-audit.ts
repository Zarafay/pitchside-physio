import {
  administratorSession,
  departmentSession,
  liveWorkspaceSession,
} from "./workspace-session.ts";
import type { AdminQueue } from "@pitchside/contracts/admin-queues";
import { ensure, one, transaction } from "./db.ts";
import type { User } from "./auth.ts";

// Call after a protected read, before returning its result. Grant/revoke locks
// this same profile, so access is rechecked and the read receipt commits before
// a concurrent revocation can finish. Never log search terms or case content.
export async function auditStaffRead(
  u: User,
  sessionId: string | undefined,
  scope:
    | "admin_directory"
    | "admin_bulk_history"
    | "admin_marketplace_settings"
    | "admin_directory_export"
    | "admin_account_summary"
    | "admin_history"
    | "admin_overview"
    | "admin_analytics"
    | "admin_policy_pages"
    | "admin_articles"
    | "admin_editorial_changes"
    | "admin_flags"
    | "admin_flag_assignees"
    | "admin_flag_history"
    | "admin_jobs"
    | "admin_queue_counts"
    | `admin_queue.${AdminQueue}`
    | "admin_privacy_queue"
    | "admin_message_queue"
    | "admin_message_evidence"
    | "admin_staff_invitations"
    | "staff_access"
    | "staff_access_history"
    | "support_case"
    | "support_history"
    | "support_queue"
    | "support_assignees"
    | "guest_messages"
    | "student_verification_queue"
    | "verification_queue"
    | "credential_history"
    | "credential_document"
    | "finance_queue"
    | "finance_bookings"
    | "finance_ledger"
    | "finance_summary"
    | "finance_disputes"
    | "finance_refunds"
    | "finance_cancellation"
    | "finance_recovery"
    | "finance_balances"
    | "finance_connect_history"
    | "finance_advert_orders"
    | "finance_advert_recovery"
    | "finance_advert_refund_recovery"
    | "finance_advert_events",
  resourceId: string | null,
  permission: "admin" | "support" | "verification" | "finance",
) {
  ensure(
    sessionId &&
      (permission === "admin"
        ? administratorSession(u)
        : departmentSession(u, permission)),
    403,
    "Staff verification required.",
  );
  await transaction(async (db) => {
    const p = await one(
      db,
      "select * from public.profiles where id=$1 for share",
      [u.id],
    );
    ensure(
      p?.account_state === "active" && p.verification_status !== "suspended",
      403,
      "Staff access changed.",
    );
    ensure(
      await liveWorkspaceSession(db, sessionId, u.id),
      403,
      "Staff verification required.",
    );
    const allowed =
      permission === "admin"
        ? p.is_admin
        : (
            await one(
              db,
              "select private.has_staff_permission($1,$2) allowed",
              [u.id, permission],
            )
          )?.allowed;
    ensure(allowed, 403, "Staff access changed.");
    await db.query(
      "insert into private.audit(actor_id,event,resource_id,detail) values($1,'staff.protected_read',$2,$3)",
      [u.id, resourceId, { scope, permission, outcome: "allowed" }],
    );
    if (scope === "admin_message_evidence") {
      // Preserve the existing evidence-view receipt, but commit it only after
      // the same fresh authorization as the generic protected-read receipt.
      ensure(resourceId, 500, "Evidence receipt target required.");
      await db.query(
        "insert into private.audit(actor_id,event,resource_id,detail) values($1,'message.report_evidence_viewed',$2,'{}')",
        [u.id, resourceId],
      );
    }
  });
}
