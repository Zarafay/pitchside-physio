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

it.each(["signup", "recovery", "email_change", "reauthentication"])("admits a new %s address only for hosted Auth", async (authAction) => {
  vi.stubEnv("VERCEL", "1");
  vi.stubEnv("APP_ENV", "staging");
  try {
    const f = fixture();
    const recipient = "fresh@example.test";
    const attempt = { ...f.attempt, family: "auth" as const, authAction };
    f.smtp.sendMail.mockResolvedValue({ messageId: "receipt", accepted: [recipient], rejected: [] });
    await f.transport.prepare!(attempt);
    await expect(f.transport.send({ ...f.mail, to: recipient }, attempt)).resolves.toMatchObject({ messageId: "receipt" });
    expect(f.smtp.sendMail).toHaveBeenCalledOnce();
  } finally {
    vi.unstubAllEnvs();
  }
});

it.each([
  ["1", "invite", "new@example.test"],
  ["1", "signup", "a@example.test,b@example.test"],
  ["0", "signup", "new@example.test"],
  ["1", "", "new@example.test"],
])("keeps other mail restricted for Vercel=%s action=%s", async (hosted, authAction, to) => {
  vi.stubEnv("VERCEL", hosted);
  vi.stubEnv("APP_ENV", "staging");
  try {
    const f = fixture();
    const attempt = authAction ? { ...f.attempt, family: "auth" as const, authAction } : f.attempt;
    await f.transport.prepare!(attempt);
    await expect(f.transport.send({ ...f.mail, to }, attempt)).rejects.toMatchObject({ outcome: "permanent" });
    expect(f.smtp.sendMail).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllEnvs();
  }
});

it.each(["catalog", "guest"] as const)("delivers an approved hosted %s job to its own address", async (smtpPurpose) => {
  vi.stubEnv("VERCEL", "1");
  vi.stubEnv("APP_ENV", "staging");
  try {
    const f = fixture();
    const attempt = { ...f.attempt, smtpPurpose };
    const to = "new-recipient@example.test";
    f.smtp.sendMail.mockResolvedValue({messageId:"test-only",accepted:[to],rejected:[]});
    await f.transport.prepare!(attempt);
    await f.transport.send({...f.mail,to},attempt);
    expect(f.smtp.sendMail).toHaveBeenCalledWith(expect.objectContaining({to}));
    await expect(f.transport.send({...f.mail,to},attempt)).rejects.toMatchObject({outcome:"permanent"});
    expect(f.smtp.sendMail).toHaveBeenCalledOnce();
  } finally {
    vi.unstubAllEnvs();
  }
});
