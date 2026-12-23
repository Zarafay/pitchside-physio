"use client";

import { useEffect, useOptimistic } from "react";

export function NavigationProgress() {
  // React clears this with the transition, including interrupted navigations.
  const [pending, setPending] = useOptimistic(false);
  useEffect(() => {
    const start = () => setPending(true);
    window.addEventListener("pitchside:navigate", start);
    return () => window.removeEventListener("pitchside:navigate", start);
  }, [setPending]);

  return pending ? (
    <div className="navigation-progress" role="status">
      <span>Loading…</span>
    </div>
  ) : null;
}
