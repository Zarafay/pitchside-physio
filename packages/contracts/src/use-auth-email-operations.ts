import { useEffect, useRef, useState } from "react";
import { adminQueueDefinitions } from "@pitchside/contracts/admin-queues";
type Request = (path: string, method?: string, body?: any) => Promise<any>;
export function useAuthEmailOperations(
  request: Request,
  uuid: () => string,
  initialFilter = "attention",
) {
  const [filter, setFilter] = useState(
      adminQueueDefinitions.auth_email.filters.some(
        ([x]) => x === initialFilter,
      )
        ? initialFilter
        : "attention",
    ),
    [query, setQuery] = useState(""),
    [cursor, setCursor] = useState<Record<string, string>>({}),
    [revision, setRevision] = useState(0),
    [result, setResult] = useState<any>(null),
    [busy, setBusy] = useState(false),
    [notice, setNotice] = useState(""),
    [error, setError] = useState("");
  const lock = useRef(false),
    attempt = useRef({ signature: "", id: "" });
  const key = JSON.stringify([filter, query, cursor, revision]);
  const data = result?.key === key ? result.data : null,
    loadError = result?.key === key ? result.error : "";
  useEffect(() => {
    let active = true;
    request(
      `/v1/admin/queues/auth_email?${new URLSearchParams({ filter, q: query, ...cursor })}`,
    )
      .then((data) => {
        if (active) setResult({ key, data });
      })
      .catch((e) => {
        if (active) setResult({ key, error: e.message });
      });
    return () => {
      active = false;
    };
  }, [request, filter, query, cursor, key]);
  async function act(row: any, action: string, reason: string) {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    setError("");
    setNotice("");
    const body = {
        action,
        reason: reason.trim(),
        expected_revision: row.revision,
      },
      signature = JSON.stringify([row.id, body]);
    if (attempt.current.signature !== signature)
      attempt.current = { signature, id: uuid() };
    try {
      const r = await request(`/v1/admin/auth-email/${row.id}`, "POST", {
        ...body,
        request_id: attempt.current.id,
      });
      setNotice(r.message);
      setRevision((x) => x + 1);
    } catch (e: any) {
      setError(e.message);
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }
  return {
    data,
    filter,
    query,
    busy,
    notice,
    error: error || loadError,
    act,
    refresh: () => {
      setNotice("");
      setError("");
      setCursor({});
      setRevision((x) => x + 1);
    },
    search: (q: string, f: string) => {
      setNotice("");
      setError("");
      setQuery(q.trim());
      setFilter(f);
      setCursor({});
    },
    page: (direction: string, value: string) => {
      setNotice("");
      setError("");
      setCursor({ [direction]: value });
    },
  };
}
export function authEmailActions(row: any) {
  if (row.ops_closed_at) return [];
  if (
    ["failed", "ambiguous"].includes(row.status) ||
    ["bounced", "complained", "rejected", "review"].includes(
      row.feedback_status,
    )
  )
    return ["close"];
  return row.can_expedite && Date.parse(row.expires_at) > Date.now()
    ? ["expedite"]
    : [];
}
export const authEmailActionLabels: Record<string, string> = {
  expedite: "Check queued email sooner",
  close: "Close review without resend",
};
export function authEmailExplanation(row: any): string {
  if (row.ops_closed_at)
    return "Review closed without resending. Delivery is not confirmed.";
  const feedback: Record<string, string> = {
    review:
      "Conflicting provider evidence requires review. This email is held and must not be resent.",
    complained:
      "The recipient reported this email as unwanted. Future sends to that address are suppressed.",
    bounced:
      "The provider reported a bounce. A permanent bounce suppresses future sends to that address; this code is not resent.",
    rejected:
      "The provider rejected or could not render this email after accepting it. This code is not resent.",
    delivered:
      "The recipient mail server accepted this email. This does not confirm inbox placement or that it was read.",
    delayed:
      "The provider reported a delivery delay. This code is not resent while the provider handles delivery.",
  };
  if (feedback[row.feedback_status]) return feedback[row.feedback_status];
  if (row.status === "ambiguous")
    return "Provider acceptance is uncertain. This email is held and must not be resent.";
  if (row.status === "failed" && row.error_code === "provider_rejected")
    return "The provider rejected the eligible attempts. This payload was purged; resolve the cause before the member requests a fresh code.";
  if (row.status === "failed" && row.error_code === "preflight")
    return "The worker could not prepare this email within its attempt limit. Check worker and key availability; the member will need a fresh code.";
  const reasons: Record<string, string> = {
    capacity:
      "Waiting for shared email capacity. Checking sooner does not bypass quota.",
    preflight:
      "The worker could not prepare this email. Check worker and key availability.",
    invalid_payload:
      "The encrypted payload could not be validated. It was purged; resolve the cause before the member requests a fresh code.",
    provider_rejected:
      "The provider explicitly rejected the attempt. Only the normal bounded retry remains eligible while the code is valid.",
    acceptance_uncertain:
      "Provider acceptance is uncertain. This email is held and must not be resent.",
    expired: "The code expired. The member needs to request a fresh code.",
    superseded: "A newer request replaced this code.",
    account_unavailable:
      "Account access changed. Pending delivery was suppressed.",
    credential_changed:
      "The credential or destination changed. Pending delivery was suppressed.",
    recipient_suppressed:
      "This address is suppressed following a bounce, complaint or operator decision. Pending delivery was stopped before sending.",
  };
  if (row.status === "accepted")
    return "The provider accepted this email. Inbox delivery is not confirmed.";
  return (
    reasons[row.error_code] ||
    "The normal worker handles delivery, expiry and current credential checks."
  );
}
