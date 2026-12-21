import { useEffect, useRef, useState } from "react";
type Request = (path: string, method?: string, body?: any) => Promise<any>;
export function payoutAccountCopy(data: any) {
  const a = data?.account;
  if (!a)
    return {
      title: "Get ready to get paid.",
      detail:
        "Set up your payout account securely with Stripe. Your identity and bank details stay with the payment provider.",
    };
  if (a.create_error === "review_required")
    return {
      title: "Your setup needs a review.",
      detail:
        "Contact support before trying again. An earlier account setup needs to be reconciled.",
    };
  if (a.create_error)
    return {
      title: "Let’s finish your setup.",
      detail:
        "The last setup response could not be confirmed. Continue to retry the same account safely.",
    };
  if (!a.current)
    return {
      title: "Check your payout status.",
      detail: a.sync_error
        ? "The latest provider check could not be completed. Refresh to try again; your last known status is not payment confirmation."
        : "Your account status is being checked. Refresh after a moment to see the latest result.",
    };
  if (a.state === "ready")
    return {
      title: "Ready for your next payout.",
      detail:
        "Your payout account passed the latest provider check. Each booking still needs completion and payment-release checks.",
    };
  if (a.state === "action_required")
    return {
      title: "A little more to do.",
      detail:
        "Stripe needs more information before your payout setup is ready. Continue securely to review the requirements.",
    };
  return {
    title: "Your details are under review.",
    detail:
      "Stripe is checking your information. Refresh later for the latest status.",
  };
}
export function validatePayoutLink(link: any) {
  const u = new URL(link.url);
  if (
    u.protocol !== "https:" ||
    u.hostname !== "connect.stripe.com" ||
    u.port ||
    u.username ||
    u.password ||
    !Number.isSafeInteger(link.expires_at) ||
    link.expires_at <= Date.now() / 1000
  )
    throw Error("This payout setup link is invalid or expired. Try again.");
  return u.href;
}
export function usePayoutAccount(
  request: Request,
  open: (url: string) => Promise<void> | void,
) {
  const [data, setData] = useState<any>(null),
    [error, setError] = useState(""),
    [busy, setBusy] = useState(false),
    [loading, setLoading] = useState(true),
    [notice, setNotice] = useState("");
  const active = useRef(true),
    lock = useRef(false);
  useEffect(() => {
    active.current = true;
    let live = true;
    request("/v1/payout-account")
      .then((x) => {
        if (live) setData(x);
      })
      .catch((e) => {
        if (live) setError(e.message);
      })
      .finally(() => {
        if (live) setLoading(false);
      });
    return () => {
      live = false;
      active.current = false;
    };
  }, [request]);
  async function act(action: "load" | "refresh" | "onboarding") {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      if (action === "onboarding") {
        const link = await request("/v1/payout-account/onboarding", "POST", {});
        if (active.current) await open(validatePayoutLink(link));
      } else {
        if (action === "refresh")
          await request("/v1/payout-account/refresh", "POST", {});
        const result = await request("/v1/payout-account");
        if (active.current) {
          setData(result);
          setLoading(false);
          if (action === "refresh")
            setNotice(
              "Status check requested. Reload in a moment to see the provider’s response.",
            );
        }
      }
    } catch (e: any) {
      if (active.current) setError(e.message);
    } finally {
      lock.current = false;
      if (active.current) setBusy(false);
    }
  }
  return {
    data,
    error,
    busy,
    loading,
    notice,
    act,
    ...payoutAccountCopy(data),
  };
}
