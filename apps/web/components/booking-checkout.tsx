"use client";
import { useEffect, useRef, useState } from "react";
import {
  Elements,
  PaymentElement,
  useElements,
  useStripe,
} from "@stripe/react-stripe-js";
import { loadStripe } from "@stripe/stripe-js/pure";
import type { Stripe } from "@stripe/stripe-js";
import {
  awaitingProviderMessage,
  paymentOutcome,
  startCheckout,
  submitCheckout,
  type CheckoutAttempt,
  type CheckoutRequest,
} from "@pitchside/contracts/checkout";

export function BookingCheckout({
  booking: b,
  request,
  reload,
}: {
  booking: any;
  request: CheckoutRequest;
  reload: () => Promise<void>;
}) {
  const [attempt, setAttempt] = useState<CheckoutAttempt | null>(null);
  const [stripe, setStripe] = useState<Stripe | null>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const [watch, setWatch] = useState(0);
  const outcome = paymentOutcome(b);
  const locked = useRef(false),
    active = useRef(true);
  useEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
    };
  }, []);
  useEffect(() => {
    const url = new URL(window.location.href);
    const returned =
      url.searchParams.has("payment_intent_client_secret") ||
      url.searchParams.has("redirect_status");
    for (const key of [
      "payment_intent",
      "payment_intent_client_secret",
      "redirect_status",
    ])
      url.searchParams.delete(key);
    if (returned) {
      window.history.replaceState(
        null,
        "",
        url.pathname + url.search + url.hash,
      );
      setWatch((n) => n + 1);
    }
  }, []);
  useEffect(() => {
    if (!watch || outcome !== "pending") return;
    let stopped = false,
      timer: ReturnType<typeof setTimeout>,
      count = 0;
    const poll = async () => {
      await reload();
      if (!stopped && ++count < 10) timer = setTimeout(poll, 3000);
    };
    void poll();
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [watch, outcome, reload]);
  if (
    paymentOutcome(b) !== "pending" ||
    !b.is_payer ||
    (b.simulated && b.checkout?.available)
  )
    return null;
  if (!b.checkout?.available)
    return (
      <p role="status" className="notice">
        {b.checkout?.reason ||
          "Card checkout is currently unavailable. Payment confirmation is unavailable."}
      </p>
    );
  async function begin() {
    if (locked.current) return;
    locked.current = true;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const next = await startCheckout(request, b.id);
      if (!active.current) return;
      if (!next.client_secret) {
        setNotice(awaitingProviderMessage);
        setWatch((n) => n + 1);
        return;
      }
      // The pure entry point loads no third-party script until the payer opts in.
      const sdk = await loadStripe(next.publishable_key);
      if (!sdk)
        throw new Error(
          "The card form could not load. Retry this same booking.",
        );
      if (active.current) {
        setStripe(sdk);
        setAttempt(next);
      }
    } catch (e: any) {
      if (active.current)
        setError(e.message || "Checkout could not start. Retry this booking.");
    } finally {
      locked.current = false;
      if (active.current) setBusy(false);
    }
  }
  return (
    <div>
      <p>
        Reserved until{" "}
        {new Date(b.reserved_until).toLocaleTimeString("en-IE", {
          timeZone: "Europe/Dublin",
        })}
        . Use a Stripe test card only. Your contact details unlock after
        verified payment.
      </p>
      {error && (
        <p role="alert" className="error-box">
          {error}
        </p>
      )}
      {notice && (
        <p role="status" className="notice">
          {notice}
        </p>
      )}
      {attempt && stripe ? (
        <Elements
          key={attempt.attempt_id}
          stripe={stripe}
          options={{
            clientSecret: attempt.client_secret!,
            appearance: {
              theme: "stripe",
              variables: { colorPrimary: "#166546", borderRadius: "10px" },
            },
          }}
        >
          <CardForm
            id={b.id}
            attempt={attempt}
            request={request}
            submitted={() => {
              setAttempt(null);
              setStripe(null);
              setNotice(awaitingProviderMessage);
              setWatch((n) => n + 1);
            }}
            close={() => {
              setAttempt(null);
              setStripe(null);
            }}
          />
        </Elements>
      ) : (
        <button
          className="button full"
          disabled={busy}
          onClick={() => void begin()}
        >
          {busy
            ? "Opening checkout…"
            : notice
              ? "Check payment / resume checkout"
              : "Open secure test checkout"}
        </button>
      )}
      <button
        className="button secondary full"
        disabled={busy}
        onClick={() => void reload()}
      >
        Refresh payment status
      </button>
    </div>
  );
}

function CardForm({
  id,
  attempt,
  request,
  submitted,
  close,
}: {
  id: string;
  attempt: CheckoutAttempt;
  request: CheckoutRequest;
  submitted: () => void;
  close: () => void;
}) {
  const stripe = useStripe(),
    elements = useElements();
  const [busy, setBusy] = useState(false),
    [ready, setReady] = useState(false),
    [error, setError] = useState("");
  const locked = useRef(false),
    active = useRef(true);
  useEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
    };
  }, []);
  return (
    <form
      onSubmit={async (event) => {
        event.preventDefault();
        if (locked.current || !stripe || !elements || !ready) return;
        locked.current = true;
        setBusy(true);
        setError("");
        try {
          const result = await submitCheckout(
            request,
            id,
            attempt,
            async () => {
              if (!active.current) return "canceled";
              const { error } = await stripe.confirmPayment({
                elements,
                confirmParams: {
                  return_url: `${window.location.origin}/bookings/${id}`,
                },
                redirect: "if_required",
              });
              if (error)
                throw new Error(
                  error.message ||
                    "Payment could not be submitted. Check this booking before retrying.",
                );
              return "submitted";
            },
          );
          if (active.current && result === "submitted") submitted();
        } catch (e: any) {
          if (active.current)
            setError(
              e.message ||
                "Payment status is unknown. Refresh this booking before retrying.",
            );
        } finally {
          locked.current = false;
          if (active.current) setBusy(false);
        }
      }}
    >
      <PaymentElement
        onReady={() => setReady(true)}
        onLoadError={() =>
          setError(
            "The card form could not load. Close checkout and try again.",
          )
        }
      />
      {error && (
        <p className="error-box" role="alert">
          {error}
        </p>
      )}
      <button
        className="button full"
        type="submit"
        disabled={!stripe || !ready || busy}
      >
        {busy
          ? "Checking payment…"
          : `Pay €${(attempt.amount / 100).toFixed(2)} in test mode`}
      </button>
      <button
        className="button secondary full"
        type="button"
        disabled={busy}
        onClick={close}
      >
        Close checkout
      </button>
    </form>
  );
}
