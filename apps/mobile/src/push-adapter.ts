import type { PushAdapter } from "./push-client";
export const pushAdapter: PushAdapter = {
  supported: false,
  proof: async () => null,
  remember: async () => {},
  permission: async () => "unsupported",
  token: async () => {
    throw Error("Use the native app to register notifications.");
  },
};
export function listenPush(
  _onToken: (token: { platform: "ios" | "android"; token: string }) => void,
  _onOpen: (data: unknown) => void,
  _onReceive: (data: unknown) => void,
) {
  return () => {};
}
