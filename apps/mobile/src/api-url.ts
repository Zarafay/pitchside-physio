import { Platform } from "react-native";
import type { ConversationSocket } from "@pitchside/contracts/conversation-live";

export const mobileApiURL = (
  process.env.EXPO_PUBLIC_API_URL ||
  (Platform.OS === "android"
    ? "http://10.0.2.2:4100/api"
    : "http://127.0.0.1:4100/api")
).replace(/\/$/, "");
export const mobileConversationSocket = () =>
  new WebSocket(
    mobileApiURL.replace(/^http/, "ws") + "/live/conversation",
  ) as unknown as ConversationSocket;
