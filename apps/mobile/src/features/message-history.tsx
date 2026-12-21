import React, { useState, useEffect, useRef } from "react";
import { View, AppState, Platform } from "react-native";
import { messageIsVisible } from "@pitchside/contracts/use-conversation";
export function MessageHistory({
  messages,
  focused,
  enabled,
  viewport,
  acknowledge,
  scrollTo,
  render,
}: {
  messages: any[];
  focused?: string;
  enabled: boolean;
  viewport: { y: number; height: number };
  acknowledge: (ids: string[]) => Promise<void>;
  scrollTo: (y: number) => void;
  render: (m: any) => React.ReactNode;
}) {
  const [offset, setOffset] = useState<number | null>(null);
  const [layouts, setLayouts] = useState<
    Record<string, { y: number; height: number }>
  >({});
  const [foreground, setForeground] = useState(
    AppState.currentState === "active",
  );
  const [interactive, setInteractive] = useState(true);
  const jumped = useRef<string | null>(null);
  useEffect(() => {
    const sub = AppState.addEventListener("change", (s) =>
      setForeground(s === "active"),
    );
    const blur =
      Platform.OS === "android"
        ? AppState.addEventListener("blur", () => setInteractive(false))
        : null;
    const focus =
      Platform.OS === "android"
        ? AppState.addEventListener("focus", () => setInteractive(true))
        : null;
    return () => {
      sub.remove();
      blur?.remove();
      focus?.remove();
    };
  }, []);
  useEffect(() => {
    if (
      focused &&
      focused !== jumped.current &&
      offset !== null &&
      layouts[focused]
    ) {
      jumped.current = focused;
      scrollTo(offset + layouts[focused].y);
    }
  }, [focused, layouts, offset, scrollTo]);
  useEffect(() => {
    if (!enabled || !foreground || !interactive || offset === null) return;
    const ids = messages
      .filter(
        (m) =>
          !m.mine &&
          !m.read &&
          m.status === "released" &&
          layouts[m.id] &&
          messageIsVisible(
            offset + layouts[m.id].y,
            layouts[m.id].height,
            viewport.y,
            viewport.height,
          ),
      )
      .map((m) => m.id);
    if (ids.length) void acknowledge(ids);
  }, [
    enabled,
    foreground,
    interactive,
    messages,
    layouts,
    offset,
    viewport,
    acknowledge,
  ]);
  return (
    <View onLayout={(e) => setOffset(e.nativeEvent.layout.y)}>
      {messages.map((m) => (
        <View
          key={m.id}
          onLayout={(e) => {
            const { y, height } = e.nativeEvent.layout;
            setLayouts((old) =>
              old[m.id]?.y === y && old[m.id]?.height === height
                ? old
                : { ...old, [m.id]: { y, height } },
            );
          }}
        >
          {render(m)}
        </View>
      ))}
    </View>
  );
}
