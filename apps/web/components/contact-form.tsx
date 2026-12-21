"use client";
import { GuestSupportAccess } from "./guest-support-access";
import { useRef, useState } from "react";
import Link from "next/link";
import {
  contactTopics,
  contactTopicLabels,
} from "@pitchside/contracts/contact";

export function ContactForm({
  request,
}: {
  request: (path: string, method?: string, body?: any) => Promise<any>;
}) {
  const [track, setTrack] = useState(false),
    [last, setLast] = useState({ reference: "", email: "" });
  return (
    <div className="stack">
      {track ? (
        <GuestSupportAccess
          request={request}
          reference={last.reference}
          email={last.email}
        />
      ) : (
        <ContactIntake
          request={request}
          onReference={(reference, email) => setLast({ reference, email })}
        />
      )}
      <button className="button secondary" onClick={() => setTrack(!track)}>
        {track ? "Return to contact form" : "Track an existing enquiry"}
      </button>
    </div>
  );
}
function ContactIntake({
  request,
  onReference,
}: {
  request: (path: string, method?: string, body?: any) => Promise<any>;
  onReference: (reference: string, email: string) => void;
}) {
  const [name, setName] = useState(""),
    [email, setEmail] = useState(""),
    [topic, setTopic] = useState("booking"),
    [message, setMessage] = useState(""),
    [consent, setConsent] = useState(false),
    [website, setWebsite] = useState(""),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    [reference, setReference] = useState("");
  const attempt = useRef({ value: "", id: "" });
  if (reference)
    return (
      <section className="stack" aria-live="polite">
        <h3>Thanks. Your enquiry is with us.</h3>
        <p>
          Our team will review your message. Keep this reference if you need to
          follow up.
        </p>
        <p className="small" style={{ overflowWrap: "anywhere" }}>
          Reference: {reference}
        </p>
        <div className="row gap wrap">
          <Link className="button" href="/">
            Back to home
          </Link>
          <button
            className="button secondary"
            onClick={() => {
              setReference("");
              setMessage("");
              setConsent(false);
              attempt.current = { value: "", id: "" };
            }}
          >
            Send another enquiry
          </button>
        </div>
      </section>
    );
  return (
    <form
      className="stack"
      onSubmit={async (e) => {
        e.preventDefault();
        if (busy) return;
        setBusy(true);
        setError("");
        const body = {
          name: name.trim(),
          email: email.trim(),
          topic,
          message: message.trim(),
          consent,
          website,
        };
        const value = JSON.stringify(body);
        if (attempt.current.value !== value)
          attempt.current = { value, id: crypto.randomUUID() };
        try {
          const r = await request("/v1/contact", "POST", {
            ...body,
            request_id: attempt.current.id,
          });
          setReference(r.reference);
          onReference(r.reference, body.email);
        } catch (e: any) {
          setError(e.message);
        } finally {
          setBusy(false);
        }
      }}
    >
      <h3>Send an enquiry</h3>
      <p className="small muted">
        No account needed. For a booking change or dispute, use your booking’s
        support options.
      </p>
      {error && <p role="alert">{error}</p>}
      <label className="field">
        Your name
        <input
          required
          minLength={2}
          maxLength={100}
          autoComplete="name"
          value={name}
          onChange={(e) => setName(e.target.value)}
          disabled={busy}
        />
      </label>
      <label className="field">
        Email address
        <input
          type="email"
          required
          maxLength={254}
          autoComplete="email"
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          disabled={busy}
        />
      </label>
      <label className="field">
        Enquiry type
        <select
          aria-label="Enquiry type"
          value={topic}
          onChange={(e) => setTopic(e.target.value)}
          disabled={busy}
        >
          {contactTopics.map((t) => (
            <option key={t} value={t}>
              {contactTopicLabels[t]}
            </option>
          ))}
        </select>
      </label>
      <label className="field">
        How can we help?
        <textarea
          required
          rows={5}
          minLength={10}
          maxLength={4000}
          value={message}
          onChange={(e) => setMessage(e.target.value)}
          disabled={busy}
        />
      </label>
      <div
        aria-hidden="true"
        style={{
          position: "absolute",
          left: -10000,
          width: 1,
          height: 1,
          overflow: "hidden",
        }}
      >
        <label>
          Leave this field empty
          <input
            name="website"
            tabIndex={-1}
            autoComplete="off"
            value={website}
            onChange={(e) => setWebsite(e.target.value)}
          />
        </label>
      </div>
      <label className="row">
        <input
          type="checkbox"
          required
          checked={consent}
          onChange={(e) => setConsent(e.target.checked)}
          disabled={busy}
        />
        I agree to Pitchside Physio using these details to respond to this
        enquiry.
      </label>
      <p className="small muted">
        Please leave out patient records and sensitive medical details. This is
        not an emergency service.
      </p>
      <button className="button" type="submit" disabled={busy}>
        {busy ? "Sending…" : "Send enquiry"}
      </button>
    </form>
  );
}
