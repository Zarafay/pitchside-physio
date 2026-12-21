import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  emailContentHash,
  findLocalCapture,
} from "../apps/api/src/email-evidence.ts";

beforeAll(() => vi.stubEnv("APP_ENV", "local"));
afterAll(() => vi.unstubAllEnvs());
const snapshot = {
  smtp_message_id: "delivery.attempt@local.pitchsidephysio.test",
  smtp_recipient: "fixture@example.test",
  smtp_content_hash: emailContentHash(
    "Synthetic notification",
    "Open your dashboard.\nLocal only.",
  ),
};
const message = {
  ID: "synthetic-capture-id",
  MessageID: snapshot.smtp_message_id,
  From: { Address: "support@example.test" },
  To: [{ Address: snapshot.smtp_recipient }],
  Cc: [],
  Bcc: [],
  Subject: "Synthetic notification",
  Text: "Open your dashboard.\r\nLocal only.\r\n",
};
function adapter(mail: any = message, count = 1) {
  return vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(
      Response.json({
        messages_count: count,
        messages: count ? [{ ID: message.ID }] : [],
      }),
    )
    .mockResolvedValueOnce(Response.json(mail));
}
describe("Local capture evidence boundary", () => {
  it("matches the immutable attempt and canonical text with a loopback-only bounded request", async () => {
    const request = adapter();
    expect(await findLocalCapture(snapshot, request)).toEqual({
      outcome: "matched",
      capture_id: message.ID,
    });
    expect(request).toHaveBeenCalledTimes(2);
    for (const [url, options] of request.mock.calls) {
      expect(new URL(String(url)).origin).toBe("http://127.0.0.1:55424");
      expect(options?.redirect).toBe("error");
      expect(options?.signal).toBeInstanceOf(AbortSignal);
    }
    expect(request.mock.calls[0][1]?.signal).toBe(
      request.mock.calls[1][1]?.signal,
    );
  });

  it("rejects wrong attempt, recipient, sender, subject, body and extra recipients", async () => {
    for (const changed of [
      { MessageID: "older-attempt@local.pitchsidephysio.test" },
      { ID: "different-capture" },
      { To: [{ Address: "different@example.test" }] },
      { From: { Address: "someone@example.test" } },
      { Subject: "Changed content" },
      { Text: "Changed content" },
      { Cc: [{ Address: "extra@example.test" }] },
      { Bcc: [{ Address: "extra@example.test" }] },
    ])
      expect(
        await findLocalCapture(snapshot, adapter({ ...message, ...changed })),
      ).toEqual({ outcome: "mismatch" });
  });

  it("does not fetch a message or infer acceptance for absent/duplicate captures", async () => {
    for (const [count, outcome] of [
      [0, "not_found"],
      [2, "multiple"],
    ] as const) {
      const request = adapter(message, count);
      expect(await findLocalCapture(snapshot, request)).toEqual({ outcome });
      expect(request).toHaveBeenCalledTimes(1);
    }
  });

  it("fails closed for malformed, oversized and failed responses without leaking response text", async () => {
    const requests = [
      vi
        .fn<typeof fetch>()
        .mockRejectedValue(new Error("private provider detail")),
      vi
        .fn<typeof fetch>()
        .mockResolvedValue(new Response("private", { status: 503 })),
      vi
        .fn<typeof fetch>()
        .mockResolvedValue(Response.json({ messages_count: 1, messages: [] })),
      vi.fn<typeof fetch>().mockResolvedValue(new Response("x".repeat(32769))),
      adapter({ ...message, Text: "x".repeat(131073) }),
      adapter({ ...message, To: null }),
    ];
    for (const request of requests)
      expect(await findLocalCapture(snapshot, request)).toEqual({
        outcome: "unavailable",
      });
  });
});
