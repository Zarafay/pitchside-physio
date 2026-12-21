"use client";
import {
  studentFields,
  studentStatus,
  studentExplanation,
  studentEvidence,
} from "@pitchside/contracts/student-profile";
import { useStudentProfile } from "@pitchside/contracts/use-student-profile";
export function StudentProfile({
  userId,
  request,
}: {
  userId: string;
  request: (p: string, m?: string, b?: any) => Promise<any>;
}) {
  const e = useStudentProfile(userId, request);
  return (
    <section className="panel padded stack" aria-label="Student information">
      <div>
        <span className="eyebrow">STUDENT PROFILE</span>
        <h2>Your education & training</h2>
        <p>{studentExplanation}</p>
        <p className="small muted">{studentEvidence}</p>
      </div>
      {e.record && (
        <span className="badge">{studentStatus[e.record.status]}</span>
      )}
      {e.record?.review_note && (
        <div className="notice">
          <strong>Verification team</strong>
          <p style={{ whiteSpace: "pre-wrap" }}>{e.record.review_note}</p>
        </div>
      )}
      <form
        className="stack"
        onSubmit={(event) => {
          event.preventDefault();
          void e.save();
        }}
      >
        <div className="form-grid">
          {studentFields.map((f) => (
            <label
              className="field"
              key={f.key}
              style={f.max > 160 ? { gridColumn: "1 / -1" } : undefined}
            >
              <span>{f.label}</span>
              {f.max > 160 ? (
                <textarea
                  required
                  rows={4}
                  value={e.values[f.key]}
                  maxLength={f.max}
                  minLength={f.min}
                  disabled={e.busy}
                  onChange={(v) => e.change(f.key, v.target.value)}
                />
              ) : (
                <input
                  required
                  type={f.key === "study_year" ? "number" : "text"}
                  min={f.key === "study_year" ? 1 : undefined}
                  max={f.key === "study_year" ? 12 : undefined}
                  maxLength={f.max}
                  value={e.values[f.key]}
                  disabled={e.busy}
                  onChange={(v) => e.change(f.key, v.target.value)}
                />
              )}
            </label>
          ))}
        </div>
        <div className="row gap wrap">
          <button className="button" disabled={e.busy || !e.record}>
            {e.busy ? "Loading…" : "Submit student information"}
          </button>
          <button
            className="button secondary"
            type="button"
            disabled={e.busy}
            onClick={() => void e.reload()}
          >
            Reload student information
          </button>
        </div>
      </form>
      {!!e.error && (
        <p className="notice" role="alert">
          {e.error}
        </p>
      )}
      {!!e.success && <p role="status">{e.success}</p>}
      {!!e.record?.history?.length && (
        <details>
          <summary>Recent information history</summary>
          <ol>
            {e.record.history.map((h: any) => (
              <li key={h.revision}>
                Version {h.revision} · {h.action.replaceAll("_", " ")} ·{" "}
                {new Date(h.created_at).toLocaleDateString("en-IE")}
                {h.review_note && (
                  <p style={{ whiteSpace: "pre-wrap" }}>{h.review_note}</p>
                )}
              </li>
            ))}
          </ol>
        </details>
      )}
    </section>
  );
}
