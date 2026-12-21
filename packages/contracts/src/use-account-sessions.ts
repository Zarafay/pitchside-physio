import { useEffect, useRef, useState } from "react";
type Request = (path: string, method?: string, data?: any) => Promise<any>;
export type AccountSession = {
  id: string;
  started_at: string;
  refreshed_at: string | null;
  current_session: boolean;
};
export const sessionTime = (value: string) =>
  new Date(value).toLocaleString("en-IE", {
    timeZone: "Europe/Dublin",
    dateStyle: "medium",
    timeStyle: "short",
  });
export function useAccountSessions(request: Request) {
  const [data, setData] = useState<{
    sessions: AccountSession[];
    has_more: boolean;
  } | null>(null);
  const [selected, setSelected] = useState<AccountSession | null>(null);
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    [message, setMessage] = useState("");
  const active = useRef(true),
    running = useRef(false);
  useEffect(() => {
    active.current = true;
    void request("/v1/me/sessions")
      .then((v) => {
        if (active.current) setData(v);
      })
      .catch((e) => {
        if (active.current) setError(e.message);
      });
    return () => {
      active.current = false;
    };
  }, [request]);
  async function act(revoke = false) {
    if (running.current || (revoke && !selected)) return;
    running.current = true;
    setBusy(true);
    setError("");
    setMessage("");
    const target = selected;
    try {
      if (revoke && target) {
        const result = await request(
          `/v1/me/sessions/${target.id}/revoke`,
          "POST",
          { password },
        );
        if (active.current) {
          setSelected(null);
          setMessage(result.message);
        }
      }
      const result = await request("/v1/me/sessions");
      if (active.current) setData(result);
    } catch (e: any) {
      if (active.current)
        setError(
          e.message +
            (revoke
              ? " Refresh sign-ins to check the result before trying again."
              : ""),
        );
    } finally {
      running.current = false;
      if (active.current) {
        setPassword("");
        setBusy(false);
      }
    }
  }
  return {
    data,
    selected,
    password,
    setPassword,
    busy,
    error,
    message,
    refresh: () => act(),
    revoke: () => act(true),
    select: (s: AccountSession | null) => {
      if (!running.current) {
        setSelected(s);
        setPassword("");
        setMessage("");
        setError("");
      }
    },
  };
}
