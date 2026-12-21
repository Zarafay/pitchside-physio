"use client";
import { useEffect, useState } from "react";
import type { RecognitionBadge } from "@pitchside/contracts/recognition";
export function RecognitionBadges({
  request,
}: {
  request: (path: string) => Promise<any>;
}) {
  const [items, setItems] = useState<RecognitionBadge[]>([]);
  useEffect(() => {
    let live = true;
    request("/v1/me/badges")
      .then((v) => {
        if (live) setItems(v);
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [request]);
  return <RecognitionBadgeList items={items} />;
}

export function RecognitionBadgeList({
  items = [],
}: {
  items?: RecognitionBadge[];
}) {
  if (!items.length) return null;
  return (
    <section
      aria-label="Recognition badges"
      style={{ overflowWrap: "anywhere", minWidth: 0 }}
    >
      <h3>Community recognition</h3>
      <p className="muted">
        Recognition of platform activity. Credentials are reviewed separately.
      </p>
      <div className="stack">
        {items.map((b) => (
          <div key={b.name}>
            <span
              className="badge"
              style={{ whiteSpace: "normal", maxWidth: "100%" }}
            >
              {b.name}
            </span>
            <p className="muted">{b.description}</p>
          </div>
        ))}
      </div>
    </section>
  );
}
