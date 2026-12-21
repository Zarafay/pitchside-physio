import { useEffect, useRef, useState } from "react";
export type InvitationRequest = (
  path: string,
  method?: string,
  body?: any,
) => Promise<any>;
export const invitationStates = [
  "pending",
  "accepted",
  "declined",
  "revoked",
  "expired",
  "unavailable",
  "all",
] as const;
export const invitationTime = (value: string) =>
  new Date(value).toLocaleString("en-IE", {
    timeZone: "Europe/Dublin",
    dateStyle: "medium",
    timeStyle: "short",
  });
export function useStaffInvitationResource(
  request: InvitationRequest,
  path: string | null,
  revision: number,
) {
  const [loaded, setLoaded] = useState<{
    request: InvitationRequest;
    key: string;
    data: any;
    error: string;
  } | null>(null);
  const key = JSON.stringify([path, revision]);
  useEffect(() => {
    let active = true;
    if (path)
      request(path)
        .then((data) => {
          if (active) setLoaded({ request, key, data, error: "" });
        })
        .catch((e) => {
          if (active) setLoaded({ request, key, data: null, error: e.message });
        });
    return () => {
      active = false;
    };
  }, [request, path, key]);
  return loaded?.key === key && loaded.request === request
    ? loaded
    : { data: null, error: "" };
}
export function useStaffInvitations(request: InvitationRequest, admin = false) {
  const [state, setState] = useState("pending"),
    [page, setPage] = useState(1),
    [version, setVersion] = useState(0),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    [notice, setNotice] = useState("");
  const active = useRef(true),
    locked = useRef(false),
    currentRequest = useRef(request);
  currentRequest.current = request;
  useEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
    };
  }, []);
  const base = admin
    ? "/v1/admin/staff-invitations"
    : "/v1/me/staff-invitations";
  const list = useStaffInvitationResource(
    request,
    `${base}?page=${page}${admin ? `&state=${state}` : ""}`,
    version,
  );
  async function mutate(path: string, body: any, message: string) {
    if (locked.current) return false;
    locked.current = true;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      await request(path, "POST", body);
      if (active.current && currentRequest.current === request) {
        setNotice(message);
        setVersion((x) => x + 1);
      }
      return true;
    } catch (e: any) {
      if (active.current && currentRequest.current === request) {
        setError(e.message);
        setVersion((x) => x + 1);
      }
      return false;
    } finally {
      locked.current = false;
      if (active.current && currentRequest.current === request) setBusy(false);
    }
  }
  return {
    base,
    state,
    setState: (x: string) => {
      setState(x);
      setPage(1);
    },
    page,
    setPage,
    version,
    data: list.data,
    error: error || list.error,
    notice,
    busy,
    mutate,
    reload: () => setVersion((x) => x + 1),
  };
}
