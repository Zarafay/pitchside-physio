import { useEffect, useRef, useState } from "react";
import { Linking, Pressable, StyleSheet, Text, View } from "react-native";
import { createURL } from "expo-linking";
import {
  initStripe,
  initPaymentSheet,
  presentPaymentSheet,
  handleURLCallback,
} from "@stripe/stripe-react-native";
import {
  awaitingProviderMessage,
  paymentOutcome,
  startCheckout,
  submitCheckout,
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
  const [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    [notice, setNotice] = useState("");
  const [watch, setWatch] = useState(0);
  const outcome = paymentOutcome(b);
  const locked = useRef(false),
    active = useRef(true);
  const key = b.checkout?.publishable_key;
  useEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
    };
  }, []);
  useEffect(() => {
    if (!key) return;
    let stopped = false;
    const initialized = initStripe({
      publishableKey: key,
      urlScheme: "pitchside",
    });
    const handle = async (url: string | null | undefined) => {
      try {
        await initialized;
        if (!stopped && url) {
          await handleURLCallback(url);
          if (!stopped) setWatch((n) => n + 1);
        }
      } catch {
        if (!stopped)
          setError("Card checkout could not initialise. Retry this booking.");
      }
    };
    void Linking.getInitialURL()
      .then(handle)
      .catch(() => {});
    const listener = Linking.addEventListener(
      "url",
      ({ url }) => void handle(url),
    );
    return () => {
      stopped = true;
      listener.remove();
    };
  }, [key]);
  useEffect(() => {
    if (!watch || outcome !== "pending") return;
    let stopped = false,
      timer: ReturnType<typeof setTimeout>,
      count = 0;
    const poll = async () => {
      try {
        await reload();
      } catch {
        if (!stopped)
          setError(
            "Could not refresh payment status. Check this booking before retrying.",
          );
      }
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
      <Text accessibilityRole="alert" style={s.text}>
        {b.checkout?.reason ||
          "Card checkout is unavailable. Payment confirmation is unavailable."}
      </Text>
    );
  async function begin() {
    if (locked.current) return;
    locked.current = true;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const attempt = await startCheckout(request, b.id);
      if (!active.current) return;
      const result = await submitCheckout(
        request,
        b.id,
        attempt,
        async (current) => {
          if (!active.current) return "canceled";
          await initStripe({
            publishableKey: current.publishable_key,
            urlScheme: "pitchside",
          });
          const initialized = await initPaymentSheet({
            merchantDisplayName: "Pitchside Physio",
            paymentIntentClientSecret: current.client_secret!,
            returnURL: createURL(`/bookings/${b.id}`, { scheme: "pitchside" }),
            allowsDelayedPaymentMethods: false,
            primaryButtonLabel: `Pay €${(current.amount / 100).toFixed(2)} (test)`,
          });
          if (initialized.error) throw new Error(initialized.error.message);
          if (!active.current) return "canceled";
          const { error } = await presentPaymentSheet();
          if (error?.code === "Canceled") return "canceled";
          if (error) throw new Error(error.message);
          return "submitted";
        },
      );
      if (active.current) {
        setNotice(
          result === "canceled"
            ? "Checkout closed. Check this booking's payment status before retrying."
            : awaitingProviderMessage,
        );
        setWatch((n) => n + 1);
      }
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
  }
  return (
    <View>
      <Text style={s.text}>
        Stripe test checkout. Use test cards only. Reserved until{" "}
        {new Date(b.reserved_until).toLocaleTimeString("en-IE", {
          timeZone: "Europe/Dublin",
        })}
        .
      </Text>
      {!!error && (
        <Text accessibilityRole="alert" style={s.error}>
          {error}
        </Text>
      )}
      {!!notice && (
        <Text accessibilityRole="alert" style={s.text}>
          {notice}
        </Text>
      )}
      <Pressable
        accessibilityRole="button"
        disabled={busy}
        style={[s.button, busy && s.disabled]}
        onPress={() => void begin()}
      >
        <Text style={s.buttonText}>
          {busy ? "Checking payment…" : "Open secure test checkout"}
        </Text>
      </Pressable>
      <Pressable
        accessibilityRole="button"
        disabled={busy}
        style={s.secondary}
        onPress={() =>
          void reload().catch(() =>
            setError("Could not refresh payment status."),
          )
        }
      >
        <Text style={s.text}>Refresh payment status</Text>
      </Pressable>
    </View>
  );
}
const s = StyleSheet.create({
  text: { color: "#31533c", lineHeight: 23, marginVertical: 8 },
  error: { color: "#963b2b", marginVertical: 8 },
  button: {
    backgroundColor: "#15211D",
    padding: 15,
    borderRadius: 10,
    marginVertical: 8,
  },
  buttonText: { color: "white", textAlign: "center", fontWeight: "600" },
  secondary: { padding: 12 },
  disabled: { opacity: 0.45 },
});
