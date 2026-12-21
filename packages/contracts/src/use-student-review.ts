import { useEffect, useRef, useState } from "react";
type Request = (path: string, method?: string, body?: any) => Promise<any>;
export function useStudentReview(request: Request, account = "") {
  const [status, setStatus] = useState("pending"),
    [page, setPage] = useState(1),
    [revision, setRevision] = useState(0),
    [loaded, setLoaded] = useState<any>(null),
    [notes, setNotes] = useState<Record<string, string>>({}),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    [notice, setNotice] = useState("");
  const lock = useRef(false),
    live = useRef(true),
    currentRequest = useRef(request);
  currentRequest.current = request;
  const path =
    "/v1/admin/student-profiles?" +
    new URLSearchParams({
      status,
      page: String(page),
      ...(account ? { account } : {}),
    });
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);
  useEffect(() => {
    let active = true;
    const load = () =>
      request(path)
        .then((data) => {
          if (active) setLoaded({ path, request, data });
        })
        .catch((e) => {
          if (active) setLoaded({ path, request, error: e.message });
        });
    void load();
    const timer = setInterval(load, 15000);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [request, path, revision]);
  const result =
    loaded?.path === path && loaded.request === request ? loaded : null;
  const key = (c: any) => `${c.user_id}:${c.revision}`;
  async function review(c: any, decision: "reviewed" | "needs_information") {
    if (lock.current) return;
    const note = (notes[key(c)] || "").trim();
    if (note.length < 10) {
      setError("Add a review note of at least 10 characters.");
      return;
    }
    lock.current = true;
    setBusy(true);
    setError("");
    setNotice("");
    const startedRequest = request;
    try {
      await request(`/v1/admin/student-profiles/${c.user_id}/review`, "POST", {
        expected_revision: c.revision,
        status: decision,
        note,
      });
      if (live.current && startedRequest === currentRequest.current) {
        setRevision((v) => v + 1);
        setNotes((n) => {
          const next = { ...n };
          delete next[key(c)];
          return next;
        });
        setNotice("Review saved. The student will receive an update.");
      }
    } catch (e: any) {
      if (live.current && startedRequest === currentRequest.current) {
        setError(e.message);
        setRevision((v) => v + 1);
      }
    } finally {
      lock.current = false;
      if (live.current) setBusy(false);
    }
  }
  return {
    data: result?.data,
    error: error || result?.error,
    notice,
    status,
    page: result?.data?.page ?? page,
    busy,
    select: (v: string) => {
      setStatus(v);
      setPage(1);
      setError("");
      setNotice("");
    },
    setPage,
    reload: () => setRevision((v) => v + 1),
    note: (c: any) => notes[key(c)] || "",
    setNote: (c: any, v: string) => setNotes((n) => ({ ...n, [key(c)]: v })),
    review,
  };
}
