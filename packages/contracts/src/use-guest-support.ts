import { useState, useRef, useEffect } from "react";
type Request = (path: string, method?: string, body?: any) => Promise<any>;
export function useGuestSupport(
  request: Request,
  uuid: () => string,
  initialReference = "",
  initialEmail = "",
) {
  const [reference, setReference] = useState(initialReference),
    [email, setEmail] = useState(initialEmail),
    [consent, setConsent] = useState(false),
    [code, setCode] = useState(""),
    [challenge, setChallenge] = useState(""),
    [data, setData] = useState<any>(null),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    [expires, setExpires] = useState(""),
    [reply, setReply] = useState(""),
    [notice, setNotice] = useState("");
  const replyAttempt = useRef({ body: "", id: "" });
  const token = useRef(""),
    attempt = useRef({ body: "", id: "" }),
    lock = useRef(false),
    generation = useRef(0);
  useEffect(
    () => () => {
      generation.current++;
      token.current = "";
    },
    [],
  );
  useEffect(() => {
    if (!expires) return;
    const t = setInterval(() => {
      if (Date.now() >= Date.parse(expires)) {
        generation.current++;
        token.current = "";
        setExpires("");
        setData(null);
        setReply("");
        setNotice("");
        setChallenge("");
        setCode("");
        setError("Guest access expired. Verify your email again.");
      }
    }, 1000);
    return () => clearInterval(t);
  }, [expires]);
  async function run(work: () => Promise<void>) {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    setError("");
    setNotice("");
    const n = generation.current;
    try {
      await work();
    } catch (e: any) {
      if (generation.current === n) setError(e.message);
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }
  async function requestCode(fresh = false) {
    return run(async () => {
      const n = generation.current,
        body = { reference: reference.trim(), email: email.trim(), consent };
      const value = JSON.stringify(body);
      if (fresh || attempt.current.body !== value)
        attempt.current = { body: value, id: uuid() };
      const r = await request("/v1/guest-support/challenge", "POST", {
        ...body,
        request_id: attempt.current.id,
      });
      if (n !== generation.current) return;
      setChallenge(r.challenge_id);
      setCode("");
      token.current = "";
      setData(null);
      setExpires("");
    });
  }
  async function refresh(cursor: Record<string, string> = {}) {
    return run(async () => {
      const n = generation.current;
      setData(null);
      const r = await request("/v1/guest-support/read", "POST", {
        reference: reference.trim(),
        session_secret: token.current,
        ...cursor,
      });
      if (n === generation.current) setData(r);
    });
  }
  async function verify() {
    return run(async () => {
      const n = generation.current;
      token.current ||= uuid().replaceAll("-", "") + uuid().replaceAll("-", "");
      const r = await request("/v1/guest-support/verify", "POST", {
        challenge_id: challenge,
        code: code.trim(),
        session_secret: token.current,
      });
      if (n !== generation.current) return;
      setExpires(r.expires_at);
      const info = await request("/v1/guest-support/read", "POST", {
        reference: reference.trim(),
        session_secret: token.current,
      });
      if (n === generation.current) {
        setData(info);
        setCode("");
      }
    });
  }
  async function close() {
    return run(async () => {
      const n = generation.current;
      if (token.current)
        await request("/v1/guest-support/close", "POST", {
          reference: reference.trim(),
          session_secret: token.current,
        });
      if (n !== generation.current) return;
      token.current = "";
      setData(null);
      setExpires("");
      setChallenge("");
      setCode("");
      attempt.current = { body: "", id: "" };
      setReply("");
      setNotice("");
      replyAttempt.current = { body: "", id: "" };
    });
  }
  async function sendReply() {
    return run(async () => {
      const n = generation.current,
        body = reply.trim();
      if (!body) return;
      if (replyAttempt.current.body !== body)
        replyAttempt.current = { body, id: uuid() };
      const auth = {
        reference: reference.trim(),
        session_secret: token.current,
      };
      await request("/v1/guest-support/reply", "POST", {
        ...auth,
        body,
        request_id: replyAttempt.current.id,
      });
      if (n !== generation.current) return;
      setReply("");
      replyAttempt.current = { body: "", id: "" };
      setNotice("Reply sent.");
      const info = await request("/v1/guest-support/read", "POST", auth);
      if (n === generation.current) setData(info);
    });
  }
  async function setEmailUpdates(enabled: boolean) {
    return run(async () => {
      const n = generation.current;
      const p = await request("/v1/guest-support/preferences", "POST", {
        reference: reference.trim(),
        session_secret: token.current,
        enabled,
        expected_version: data.email_updates.version,
      });
      if (n === generation.current) {
        setData((d: any) => (d ? { ...d, email_updates: p } : d));
        setNotice(
          enabled
            ? "Email updates turned on."
            : "Email updates turned off. You can still read and send replies here.",
        );
      }
    });
  }
  return {
    reply,
    setReply,
    sendReply,
    notice,
    setEmailUpdates,
    reference,
    setReference,
    email,
    setEmail,
    consent,
    setConsent,
    code,
    setCode,
    challenge,
    data,
    busy,
    error,
    expires,
    requestCode,
    verify,
    refresh,
    close,
  };
}

export function useStaffGuestReplies(
  request: Request,
  uuid: () => string,
  id: string,
  version: number,
  onSent: () => void,
) {
  const [data, setData] = useState<any>(null),
    [body, setBody] = useState(""),
    [error, setError] = useState(""),
    [busy, setBusy] = useState(false),
    [cursor, setCursor] = useState<Record<string, string>>({}),
    [revision, setRevision] = useState(0);
  const attempt = useRef({ body: "", id: "", version: 0 }),
    lock = useRef(false),
    generation = useRef(0);
  useEffect(
    () => () => {
      generation.current++;
    },
    [],
  );
  useEffect(() => {
    let active = true;
    setData(null);
    setError("");
    const suffix = new URLSearchParams(cursor).toString();
    request(
      `/v1/admin/support-cases/${id}/guest-messages${suffix ? "?" + suffix : ""}`,
    )
      .then((r) => {
        if (active) setData(r);
      })
      .catch((e) => {
        if (active) setError(e.message);
      });
    return () => {
      active = false;
    };
  }, [request, id, cursor, revision]);
  async function send() {
    if (lock.current || !body.trim()) return;
    lock.current = true;
    setBusy(true);
    setError("");
    const n = generation.current,
      text = body.trim();
    if (attempt.current.body !== text)
      attempt.current = { body: text, id: uuid(), version };
    try {
      await request(`/v1/admin/support-cases/${id}/guest-messages`, "POST", {
        body: text,
        request_id: attempt.current.id,
        expected_version: version,
      });
      if (n !== generation.current) return;
      setBody("");
      attempt.current = { body: "", id: "", version: 0 };
      setCursor({});
      setRevision((x) => x + 1);
      onSent();
    } catch (e: any) {
      if (n === generation.current) {
        setError(e.message);
        /* A new current version allows a deliberate retry after refresh; receipt identity stays bound to body. */ attempt.current.version =
          version;
      }
    } finally {
      lock.current = false;
      if (n === generation.current) setBusy(false);
    }
  }
  return {
    data,
    body,
    setBody,
    error,
    busy,
    send,
    page: (direction: string, value: string) =>
      setCursor({ [direction]: value }),
    refresh: () => setRevision((x) => x + 1),
  };
}
