import { pushNotificationId } from "./push-client";

/** Push is only a hint to reload authenticated data, never screen content. */
export function createPushRefresh(options: {
  userId: string;
  isCurrent(): boolean;
  refresh(): void;
  foreground: boolean;
}) {
  let active = true;
  let foreground = options.foreground;
  let dirty = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let lastRefresh = -Infinity;
  const seen = new Map<string, number>();
  const current = () => active && options.isCurrent();
  const schedule = () => {
    if (!current() || !foreground || !dirty || timer) return;
    // One refresh per burst, with a trailing refresh for subsequent arrivals.
    // Sustained message traffic must not exhaust the shared API request budget.
    timer = setTimeout(() => {
      timer = null;
      if (!current() || !foreground || !dirty) return;
      dirty = false;
      lastRefresh = Date.now();
      options.refresh();
    }, Math.max(500, lastRefresh + 5000 - Date.now()));
  };
  return {
    receive(data: unknown) {
      if (!current()) return;
      const id = pushNotificationId(data, options.userId);
      if (!id) return;
      const now = Date.now();
      if ((seen.get(id) ?? -Infinity) > now - 60000) return;
      seen.delete(id);
      seen.set(id, now);
      if (seen.size > 128) seen.delete(seen.keys().next().value!);
      dirty = true;
      schedule();
    },
    setForeground(value: boolean) {
      if (!current() || foreground === value) return;
      foreground = value;
      if (!value) {
        if (timer) clearTimeout(timer);
        timer = null;
      } else {
        // Recover missed/dropped pushes even with notification permission off.
        dirty = true;
        schedule();
      }
    },
    dispose() {
      active = false;
      if (timer) clearTimeout(timer);
      timer = null;
      seen.clear();
    },
  };
}
