import { isRunningInExpoGo } from "expo";
import * as preview from "./push-unavailable";

// Loading expo-notifications registers native listeners. Expo Go shares
// the preview shell, so it must never register that shell as a user device.
const adapter: typeof preview = isRunningInExpoGo()
  ? preview
  // eslint-disable-next-line @typescript-eslint/no-require-imports -- Metro must load the device module synchronously only outside Expo Go.
  : require("./push-adapter");
export const { pushAdapter, listenPush } = adapter;
