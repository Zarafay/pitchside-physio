import { expect, it, vi } from "vitest";
import { send } from "@vercel/queue";
import { reminderSlot, wakePendingMail } from "../apps/api/src/notification-wakeups.ts";
vi.mock("@vercel/queue", () => ({ send: vi.fn() }));
it("schedules one successor per five-minute slot", () => {
  expect(reminderSlot(300000)).toEqual({idempotencyKey:"reminders-2",delaySeconds:300,retentionSeconds:900});
  expect(reminderSlot(599999).idempotencyKey).toBe("reminders-2");
  expect(reminderSlot(599999).delaySeconds).toBe(1);
});
it("drains ready batches without sending recipients to the queue", async () => {
  const db = {query: vi.fn().mockResolvedValueOnce({rows:[{events:true,auth:false,guest:true}]}).mockResolvedValueOnce({rows:[{}]})};
  await wakePendingMail(db as any,"events");
  expect(vi.mocked(send).mock.calls.map(c=>c[1])).toEqual(["events","guest"]);
  await wakePendingMail(db as any,"reminders");
  expect(send).toHaveBeenCalledTimes(2);
});
