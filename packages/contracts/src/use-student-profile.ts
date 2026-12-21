import { useEffect, useRef, useState } from "react";
import { studentFields, type StudentField } from "./student-profile.ts";
type Request = (path: string, method?: string, body?: any) => Promise<any>;
// Callers key this private editor by the current account ID.
export function useStudentProfile(userId: string, request: Request) {
  const [record, setRecord] = useState<any>(null),
    [values, setValues] = useState<Record<StudentField, string>>({
      institution: "",
      course: "",
      study_year: "1",
      completed_training: "",
      experience_competence: "",
    }),
    [busy, setBusy] = useState(true),
    [error, setError] = useState(""),
    [success, setSuccess] = useState("");
  const live = useRef(true),
    pending = useRef(false),
    requestRef = useRef(request);
  requestRef.current = request;
  function accept(v: any) {
    if (v.user_id !== userId)
      throw Error("Your account changed. Reopen student information.");
    setRecord(v);
    setValues(
      Object.fromEntries(
        studentFields.map((f) => [f.key, String(v[f.key])]),
      ) as Record<StudentField, string>,
    );
  }
  useEffect(() => {
    let active = true;
    live.current = true;
    requestRef
      .current("/v1/me/student-profile")
      .then((v) => {
        if (active) accept(v);
      })
      .catch((e) => {
        if (active) setError(e.message);
      })
      .finally(() => {
        if (active) setBusy(false);
      });
    return () => {
      active = false;
      live.current = false;
    };
  }, [userId]);
  async function run(save: boolean) {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setError("");
    setSuccess("");
    try {
      if (save) {
        if (!record)
          throw Error("Load your current student information first.");
        for (const f of studentFields) {
          const v = values[f.key].trim();
          if (f.key === "study_year") {
            if (!/^\d+$/.test(v) || Number(v) < 1 || Number(v) > 12)
              throw Error("Year of study must be from 1 to 12.");
          } else if (v.length < f.min || v.length > f.max)
            throw Error(
              `${f.label} must contain ${f.min}–${f.max} characters.`,
            );
        }
      }
      const v = await requestRef.current(
        "/v1/me/student-profile",
        save ? "PATCH" : "GET",
        save
          ? {
              ...values,
              study_year: Number(values.study_year),
              expected_user_id: userId,
              expected_revision: record.revision,
            }
          : undefined,
      );
      if (live.current) {
        accept(v);
        setSuccess(
          save
            ? v.unchanged
              ? "No changes to submit."
              : "Student information sent for review."
            : "Latest student information loaded.",
        );
      }
    } catch (e: any) {
      if (live.current) setError(e.message);
    } finally {
      pending.current = false;
      if (live.current) setBusy(false);
    }
  }
  return {
    record,
    values,
    busy,
    error,
    success,
    change: (key: StudentField, value: string) => {
      setValues((v) => ({ ...v, [key]: value }));
      setSuccess("");
    },
    save: () => run(true),
    reload: () => run(false),
  };
}
