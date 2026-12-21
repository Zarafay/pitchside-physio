import type { SessionStorage } from "./session-controller";
type BrowserStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;
/** Local Expo browser preview only. Native builds continue using SecureStore. */
export function webPreviewSessionStorage(options: {
  development: boolean;
  pageOrigin: string;
  apiURL: string;
  storage: () => BrowserStorage;
}): SessionStorage | null {
  if (!options.development) return null;
  let api: URL;
  try {
    const page = new URL(options.pageOrigin);
    api = new URL(options.apiURL);
    const loopback = (url: URL) =>
      ["http:", "https:"].includes(url.protocol) &&
      ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) &&
      !url.username &&
      !url.password;
    if (!loopback(page) || !loopback(api)) return null;
  } catch {
    return null;
  }
  const key = `pitchside:preview-session:${api.origin}${api.pathname.replace(/\/$/, "")}`;
  // Access is deferred so blocked storage enters the controller's existing
  // fail-closed recovery flow. Never silently fall back to another account.
  return {
    read: async () => options.storage().getItem(key),
    write: async (value) => options.storage().setItem(key, value),
    remove: async () => options.storage().removeItem(key),
  };
}
