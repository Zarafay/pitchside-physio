import { Platform } from "react-native";
import type { ConversationSocket } from "@pitchside/contracts/conversation-live";
import { connection } from "./connection";

export const mobileConnection = connection(
  Platform.OS,
  typeof __DEV__ !== "undefined" && __DEV__,
  process.env.EXPO_PUBLIC_API_URL,
);
export const mobileApiURL = mobileConnection.url;
export const hosted = mobileConnection.hosted;
export const mobileConversationSocket = () =>
  new WebSocket(mobileConnection.socket) as unknown as ConversationSocket;
