import { useCallback, useEffect, useRef, useState } from "react";
type Request = (path: string, method?: string, body?: any) => Promise<any>;

// Poll the protected summary and unmount department content on any failed
// authority refresh. Individual requests also invalidate the workspace at once.
export function useFinanceAccess(request: Request) {
  const [ready, setReady] = useState(false),
    [error, setError] = useState("");
  const alive = useRef(false),
    loading = useRef<number | null>(null),
    generation = useRef(0);
  const guarded = useCallback(
    async (path: string, method?: string, body?: any) => {
      try {
        return await request(path, method, body);
      } catch (e: any) {
        if (alive.current && [401, 403].includes(e.status)) {
          generation.current++;
          setReady(false);
          setError(e.message);
        }
        throw e;
      }
    },
    [request],
  );
  const refresh = useCallback(async () => {
    const version = generation.current;
    if (loading.current === version) return;
    loading.current = version;
    try {
      await request("/v1/admin/finance/summary");
      if (alive.current && version === generation.current) {
        setReady(true);
        setError("");
      }
    } catch (e: any) {
      if (alive.current && version === generation.current) {
        setReady(false);
        setError(e.message || "Finance access could not be checked.");
      }
    } finally {
      if (loading.current === version) loading.current = null;
    }
  }, [request]);
  useEffect(() => {
    alive.current = true;
    void refresh();
    const timer = setInterval(() => void refresh(), 15000);
    return () => {
      alive.current = false;
      generation.current++;
      clearInterval(timer);
    };
  }, [refresh]);
  return { ready, error, request: guarded, refresh };
}

export { financeTabs } from "@pitchside/contracts/finance";
