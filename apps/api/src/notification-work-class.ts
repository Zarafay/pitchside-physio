import { z } from "zod";
import catalog from "../../../output/planning/notification-event-catalog.v2.json" with { type: "json" };
export const notificationWorkClasses = ["essential", "discovery"] as const;
export const notificationWorkClassShape = z.enum(notificationWorkClasses);
export type NotificationWorkClass = z.infer<typeof notificationWorkClassShape>;
const discovery = new Set(
  catalog.events
    .filter((e) => ["DISCOVERY", "OPTIONAL"].includes(e.category))
    .map((e) => e.event_type),
);
export const notificationWorkClass = (
  eventType: string,
): NotificationWorkClass =>
  discovery.has(eventType) ? "discovery" : "essential";
