import { beforeEach, expect, it, vi } from "vitest";
const hooks = vi.hoisted(() => ({ values: [] as any[], cursor: 0 }));
vi.mock("react", () => ({
  useState: (initial: any) => {
    const i = hooks.cursor++;
    if (!(i in hooks.values))
      hooks.values[i] = typeof initial === "function" ? initial() : initial;
    return [
      hooks.values[i],
      (next: any) => {
        hooks.values[i] =
          typeof next === "function" ? next(hooks.values[i]) : next;
      },
    ];
  },
  useRef: (initial: any) => {
    const i = hooks.cursor++;
    if (!(i in hooks.values)) hooks.values[i] = { current: initial };
    return hooks.values[i];
  },
}));
import { useBookingDetails } from "../packages/contracts/src/use-booking-details.ts";
const original = {
  title: "Rugby fixture",
  sport: "Rugby",
  county: "Dublin",
  venue: "Original ground",
  profession: "Physiotherapist",
  description: "Full match-day cover required.",
  duties: [],
  equipment: "Bring equipment",
  contact_name: "QA contact",
  contact_phone: "QA phone",
};
function setup(request: any) {
  const reload = vi.fn().mockResolvedValue(undefined),
    makeId = vi.fn().mockReturnValue("fixed-command-id");
  const render = () => {
    hooks.cursor = 0;
    return useBookingDetails({
      id: "booking",
      view: { version: 7, current: original },
      request,
      reload,
      makeId,
    });
  };
  return { render, reload, makeId };
}
beforeEach(() => {
  hooks.values = [];
  hooks.cursor = 0;
});
it("freezes exact proposal and UUID through an uncertain response and edited draft", async () => {
  const request = vi
    .fn()
    .mockRejectedValueOnce(new Error("Network response lost"))
    .mockResolvedValueOnce({ ok: true });
  const { render, reload } = setup(request);
  render().edit();
  render().setField("venue", "New ground");
  render().submit();
  await vi.waitFor(() => expect(render().busy).toBe(false));
  expect(render().pending).not.toBeNull();
  render().setField("venue", "Later unsent edit");
  render().retry();
  await vi.waitFor(() => expect(reload).toHaveBeenCalledTimes(1));
  expect(request.mock.calls[1]).toEqual(request.mock.calls[0]);
  expect(request.mock.calls[1][2]).toMatchObject({
    command_id: "fixed-command-id",
    base_job_version: 7,
    proposed: { venue: "New ground" },
  });
  expect(render().pending).toBeNull();
  expect(render().editing).toBe(false);
});
it("prevents double submission while a response is pending and permits correction after rejection", async () => {
  let reject!: (error: any) => void;
  const request = vi.fn().mockImplementation(
    () =>
      new Promise((_, fail) => {
        reject = fail;
      }),
  );
  const { render } = setup(request);
  render().edit();
  render().setField("venue", "New ground");
  render().submit();
  render().submit();
  expect(request).toHaveBeenCalledTimes(1);
  reject(Object.assign(new Error("Booking changed. Reload."), { status: 409 }));
  await vi.waitFor(() => expect(render().busy).toBe(false));
  expect(render().pending).toBeNull();
  expect(render().editing).toBe(true);
  expect(render().error).toContain("Reload");
});
it("retries the same response action rather than accidentally issuing a new proposal", async () => {
  const request = vi
    .fn()
    .mockRejectedValueOnce(new Error("Timeout"))
    .mockResolvedValueOnce({ ok: true });
  const { render } = setup(request);
  render().respond("proposal", "accept");
  await vi.waitFor(() => expect(render().busy).toBe(false));
  render().retry();
  await vi.waitFor(() => expect(render().pending).toBeNull());
  expect(request.mock.calls[1]).toEqual([
    "/v1/bookings/booking/detail-proposals/proposal/respond",
    "POST",
    { action: "accept" },
  ]);
});
