import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { createSmtpEmailTransport } from "../apps/api/src/smtp-email.ts";
const account = "support@example.test";
const fixture = () => {
  const smtp = {
    verify: vi.fn().mockResolvedValue(true),
    sendMail: vi
      .fn()
      .mockResolvedValue({
        messageId: "owned-message",
        accepted: [account],
        rejected: [],
      }),
    close: vi.fn(),
  };
  const transport = createSmtpEmailTransport(
    {
      host: "smtp.gmail.com",
      port: 465,
      user: account,
      password: "abcdefghijklmnop",
      recipients: [account],
    },
    smtp,
  );
  const attempt = { deliveryId: randomUUID(), claimToken: randomUUID() };
  const mail = {
    from: `Pitchside Physio <${account}>`,
    to: account,
    subject: "Your cover request",
    text: "Your request is ready.",
    html: "<p>Your request is ready.</p>",
  };
  return { smtp, transport, attempt, mail };
};
it("sends the actual event content to its unchanged opted-in recipient after SMTP authentication", async () => {
  const f = fixture();
  await f.transport.prepare!(f.attempt);
  await expect(f.transport.send(f.mail, f.attempt)).resolves.toEqual({
    messageId: "owned-message",
  });
  expect(f.smtp.sendMail).toHaveBeenCalledWith({
    ...f.mail,
    disableFileAccess: true,
    disableUrlAccess: true,
  });
  await expect(f.transport.send(f.mail, f.attempt)).rejects.toMatchObject({
    outcome: "permanent",
  });
  expect(f.smtp.sendMail).toHaveBeenCalledOnce();
});
it("does not leak a failed-auth provider response or attempt a send", async () => {
  const f = fixture();
  f.smtp.verify.mockRejectedValue(
    Object.assign(Error("private provider response"), { code: "EAUTH" }),
  );
  await expect(f.transport.prepare!(f.attempt)).rejects.toMatchObject({
    outcome: "permanent",
    message: "Email transport permanent",
  });
  await expect(f.transport.send(f.mail, f.attempt)).rejects.toMatchObject({
    outcome: "permanent",
  });
  expect(f.smtp.sendMail).not.toHaveBeenCalled();
});
it.each([
  { to: "unapproved@example.test" },
  { cc: "another@example.test" },
  { raw: "private" },
])("rejects unapproved destination/content %j", async (change) => {
  const f = fixture();
  await f.transport.prepare!(f.attempt);
  await expect(
    f.transport.send({ ...f.mail, ...change }, f.attempt),
  ).rejects.toMatchObject({ outcome: "permanent" });
  expect(f.smtp.sendMail).not.toHaveBeenCalled();
});
it.each([
  [421, "retryable"],
  [550, "permanent"],
  [undefined, "ambiguous"],
])(
  "classifies SMTP result %s without hidden sends",
  async (responseCode, outcome) => {
    const f = fixture();
    f.smtp.sendMail.mockRejectedValue({ responseCode });
    await f.transport.prepare!(f.attempt);
    await expect(f.transport.send(f.mail, f.attempt)).rejects.toMatchObject({
      outcome,
    });
    expect(f.smtp.sendMail).toHaveBeenCalledOnce();
  },
);
it("does not equate an uncertain recipient response with acceptance", async () => {
  const f = fixture();
  f.smtp.sendMail.mockResolvedValue({
    messageId: "owned-message",
    accepted: [],
    rejected: [],
  });
  await f.transport.prepare!(f.attempt);
  await expect(f.transport.send(f.mail, f.attempt)).rejects.toMatchObject({
    outcome: "ambiguous",
  });
});
