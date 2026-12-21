"use client";
import { useStudentReview } from "@pitchside/contracts/use-student-review";
import {
  studentFields,
  studentStatus,
  studentReviewExplanation,
} from "@pitchside/contracts/student-profile";
import { AdminFilterContent } from "./admin-shell";
import Link from "next/link";
export function AdminStudents({
  request,
  account = "",
  workspacePath = "/admin",
}: {
  request: (p: string, m?: string, b?: any) => Promise<any>;
  account?: string;
  workspacePath?: string;
}) {
  const e = useStudentReview(request, account);
  return (
    <section className="stack" aria-label="Student information review queue">
      <div>
        <h2>Student information</h2>
        <p>{studentReviewExplanation}</p>
      </div>
      <AdminFilterContent onClear={() => e.select("pending")}>
        <label className="field">
          <span>Student review status</span>
          <select
            value={e.status}
            disabled={e.busy}
            onChange={(v) => e.select(v.target.value)}
          >
            {["pending", "needs_information", "reviewed", "all"].map((v) => (
              <option key={v} value={v}>
                {studentStatus[v] || "All student records"}
              </option>
            ))}
          </select>
        </label>
      </AdminFilterContent>
      <div>
        <button
          className="button secondary"
          disabled={e.busy}
          onClick={e.reload}
        >
          Refresh student information
        </button>
      </div>
      {e.error && (
        <p className="notice" role="alert">
          {e.error}
        </p>
      )}
      {e.notice && <p role="status">{e.notice}</p>}
      {!e.data && !e.error && <p role="status">Loading student information…</p>}
      {e.data && (
        <>
          <p>
            {e.data.total} student records · Page {e.page} of{" "}
            {Math.max(1, Math.ceil(e.data.total / e.data.page_size))}
          </p>
          {!e.data.items.length && (
            <div className="panel padded">
              No student records match this queue.
            </div>
          )}
          {e.data.items.map((c: any) => (
            <article className="panel padded stack" key={c.user_id}>
              <div className="row between wrap">
                <div>
                  <h3>{c.full_name}</h3>
                  <p>
                    {c.profession} · Version {c.revision}
                  </p>
                </div>
                <span className="badge">{studentStatus[c.status]}</span>
              </div>
              <dl className="form-grid">
                {studentFields.map((f) => (
                  <div
                    key={f.key}
                    style={f.max > 160 ? { gridColumn: "1 / -1" } : undefined}
                  >
                    <dt className="small muted">{f.label}</dt>
                    <dd
                      style={{
                        margin: 0,
                        whiteSpace: "pre-wrap",
                        overflowWrap: "anywhere",
                      }}
                    >
                      {c[f.key]}
                    </dd>
                  </div>
                ))}
              </dl>
              {c.review_note && (
                <div className="notice">
                  <strong>Previous review note</strong>
                  <p style={{ whiteSpace: "pre-wrap" }}>{c.review_note}</p>
                </div>
              )}
              <Link
                className="text-link"
                href={`${workspacePath}?${new URLSearchParams({ tab: "credentials", filter: "all", account: c.user_id })}`}
              >
                View enrolment and credential documents
              </Link>
              {!c.can_review ? (
                <p>Another verifier must review your own information.</p>
              ) : (
                c.status === "pending" && (
                  <>
                    <label className="field">
                      <span>Review note for {c.full_name}</span>
                      <textarea
                        rows={3}
                        maxLength={2000}
                        minLength={10}
                        value={e.note(c)}
                        disabled={e.busy}
                        onChange={(v) => e.setNote(c, v.target.value)}
                      />
                    </label>
                    <div className="row gap wrap">
                      <button
                        className="button"
                        disabled={e.busy}
                        onClick={() => void e.review(c, "reviewed")}
                      >
                        Mark information reviewed
                      </button>
                      <button
                        className="button secondary"
                        disabled={e.busy}
                        onClick={() => void e.review(c, "needs_information")}
                      >
                        Request more information
                      </button>
                    </div>
                    <p className="small muted">
                      This decision only reviews education and training
                      information. Independent booking eligibility remains
                      restricted.
                    </p>
                  </>
                )
              )}
            </article>
          ))}
          <nav className="row between" aria-label="Student review pages">
            <button
              className="button secondary"
              disabled={e.busy || e.page <= 1}
              onClick={() => e.setPage(e.page - 1)}
            >
              Previous page
            </button>
            <button
              className="button secondary"
              disabled={e.busy || e.page * e.data.page_size >= e.data.total}
              onClick={() => e.setPage(e.page + 1)}
            >
              Next page
            </button>
          </nav>
        </>
      )}
    </section>
  );
}
