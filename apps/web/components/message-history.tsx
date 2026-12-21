"use client";
import { useEffect, useRef } from "react";
import { messageIsVisible } from "@pitchside/contracts/use-conversation";
export function MessageHistory({
  messages,
  focused,
  acknowledge,
  children,
}: {
  messages: any[];
  focused?: string;
  acknowledge: (ids: string[]) => Promise<void>;
  children: React.ReactNode;
}) {
  const root = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (focused)
      root.current
        ?.querySelector<HTMLElement>(`[data-message-id="${focused}"]`)
        ?.scrollIntoView({ block: "center" });
  }, [focused]);
  useEffect(() => {
    const check = () => {
      if (
        document.visibilityState !== "visible" ||
        !document.hasFocus() ||
        !root.current
      )
        return;
      const box = root.current.getBoundingClientRect();
      const top = Math.max(0, box.top),
        bottom = Math.min(window.innerHeight, box.bottom);
      const ids = messages
        .filter((m) => !m.mine && !m.read && m.status === "released")
        .filter((m) => {
          const node = root.current!.querySelector<HTMLElement>(
            `[data-message-id="${m.id}"]`,
          );
          if (!node) return false;
          const r = node.getBoundingClientRect();
          return (
            r.right > 0 &&
            r.left < window.innerWidth &&
            messageIsVisible(r.top, r.height, top, bottom - top)
          );
        })
        .map((m) => m.id);
      if (ids.length) void acknowledge(ids);
    };
    const timer = setInterval(check, 750);
    check();
    return () => clearInterval(timer);
  }, [messages, acknowledge]);
  return (
    <div ref={root} className="message-history" aria-live="polite">
      {children}
    </div>
  );
}
