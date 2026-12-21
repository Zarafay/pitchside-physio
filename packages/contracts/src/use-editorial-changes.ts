import { useEffect, useState } from "react";
export type EditorialAPI = (
  path: string,
  method?: string,
  body?: any,
) => Promise<any>;
export function useEditorialChanges(
  request: EditorialAPI,
  surface: string,
  page: number,
  id?: string,
) {
  const [version, setVersion] = useState(0),
    [loaded, setLoaded] = useState<{
      key: string;
      request: EditorialAPI;
      data?: any;
      error?: string;
    } | null>(null);
  const path = id
      ? "/v1/admin/content-changes/" + encodeURIComponent(id)
      : "/v1/admin/content-changes?" +
        new URLSearchParams({ surface, page: String(page) }),
    key = JSON.stringify([path, version]);
  useEffect(() => {
    let active = true;
    request(path)
      .then((data) => {
        if (active) setLoaded({ key, request, data });
      })
      .catch((e) => {
        if (active) setLoaded({ key, request, error: e.message });
      });
    return () => {
      active = false;
    };
  }, [request, path, key]);
  const current =
    loaded?.key === key && loaded.request === request ? loaded : null;
  return {
    data: current?.data,
    error: current?.error,
    refresh: () => setVersion((v) => v + 1),
  };
}
