import { useEffect, useState } from "react";
import { AppState, Platform } from "react-native";

export function useForeground() {
  const [foreground, setForeground] = useState(
    AppState.currentState === "active",
  );
  const [interactive, setInteractive] = useState(true);
  useEffect(() => {
    const change = AppState.addEventListener("change", (state) =>
      setForeground(state === "active"),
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
      change.remove();
      blur?.remove();
      focus?.remove();
    };
  }, []);
  return foreground && interactive;
}
