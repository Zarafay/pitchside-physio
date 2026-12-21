"use client";
import { useState } from "react";
import { irelandToUTC } from "@pitchside/contracts/time";
const when = (s: string) =>
  new Date(s).toLocaleString("en-IE", {
    timeZone: "Europe/Dublin",
    dateStyle: "medium",
    timeStyle: "short",
  });
export function AdvertPeriod({
  job,
  request,
  action,
  busy,
}: {
  job: any;
  request: (path: string, method?: string, body?: any) => Promise<any>;
  action: (fn: () => Promise<any>) => Promise<void>;
  busy: boolean;
}) {
  const [deadline, setDeadline] = useState("");
  const canSimulate =
    job.advert_checkout?.available === true &&
    job.advert_checkout?.mode === "local_simulator";
  if (job.cover_type === "fixture") return null;
  return (
    <section className="stack" aria-label="Advertisement period">
      {job.application_deadline && (
        <p>
          Applications close: <strong>{when(job.application_deadline)}</strong>{" "}
          (Ireland time).
        </p>
      )}
      {job.advert_expires_at && (
        <p className="small muted">
          Paid period ends: {when(job.advert_expires_at)} (Ireland time).
          Existing applications are retained.
        </p>
      )}
      {job.is_owner &&
        !canSimulate &&
        (job.status === "awaiting_payment" || job.can_renew_advert) && (
          <p className="notice" role="status">
            Advert payment is unavailable. Your advert has not been published.
            Try again later or contact support.
          </p>
        )}
      {job.is_owner &&
        canSimulate &&
        (job.status === "awaiting_payment" || job.can_renew_advert) && (
          <>
            <p className="notice">
              Local payment simulation: €
              {(job.advert_policy.price_minor / 100).toFixed(2)} for{" "}
              {job.advert_policy.duration_days} days. Provisional policy; no
              money is charged. Applications close at the earlier of your
              cutoff, the paid period end or the role end.
            </p>
            {job.can_renew_advert && (
              <label>
                New application cutoff (optional, Ireland time)
                <input
                  type="datetime-local"
                  value={deadline}
                  onChange={(e) => setDeadline(e.target.value)}
                />
                <span className="small muted">
                  Leave blank to use the new paid period, capped by the role
                  end.
                </span>
              </label>
            )}
            <button
              className="button full"
              disabled={busy}
              onClick={() =>
                void action(async () => {
                  await request(
                    `/v1/jobs/${job.id}/${job.can_renew_advert ? "advert-renewal" : "advert-payment"}`,
                    "POST",
                    job.can_renew_advert
                      ? {
                          simulate: true,
                          expected_policy_version: job.advert_policy?.version,
                          expected_cycle: job.advert_cycle,
                          requested_application_deadline: deadline
                            ? irelandToUTC(deadline)
                            : null,
                        }
                      : {
                          simulate: true,
                          expected_policy_version: job.advert_policy?.version,
                        },
                  );
                })
              }
            >
              {job.can_renew_advert
                ? "Simulate advert renewal"
                : "Simulate advert payment"}
            </button>
          </>
        )}
      {job.is_owner &&
        job.status === "expired" &&
        !job.can_renew_advert &&
        job.advert_expires_at &&
        new Date(job.advert_expires_at) > new Date() && (
          <p className="notice">
            Your application cutoff has passed. Existing candidates remain
            available for review. Paid-period renewal becomes available after{" "}
            {when(job.advert_expires_at)}.
          </p>
        )}
    </section>
  );
}
