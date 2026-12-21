import { useEffect, useState } from "react";
import type { MarketplacePolicy } from "./marketplace-settings.ts";
export function useMarketplacePolicy(
  request: (path: string) => Promise<any>,
  refreshKey?: string,
) {
  const [data, setData] = useState<MarketplacePolicy | null>(null),
    [error, setError] = useState("");
  useEffect(() => {
    let live = true;
    setError("");
    request("/v1/marketplace-policy")
      .then((d) => {
        if (live) setData(d);
      })
      .catch((e) => {
        if (live) {
          setData(null);
          setError(e.message);
        }
      });
    return () => {
      live = false;
    };
  }, [request, refreshKey]);
  return { data, error };
}
