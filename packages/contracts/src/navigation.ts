/** Internal destinations only: Back never relies on an external referrer. */
export function parentDestination(
  path: string,
  surface: "web" | "mobile",
): string {
  const segments = path.split("?")[0].split("/").filter(Boolean);
  if (segments[0] === "payout-settings")
    return surface === "mobile" ? "/profile" : "/earnings";
  if (segments.length > 1) {
    if (segments[0] === "jobs")
      return surface === "mobile" ? "/discover" : "/jobs";
    if (segments[0] === "edit-job") return "/my-jobs";
    if (segments[0] === "admin")
      return surface === "mobile" ? "/profile/workspace" : "/admin";
    return "/" + segments[0];
  }
  if (surface === "web" && segments[0] === "post-job") return "/my-jobs";
  return "/";
}
/** Login return links may carry filters, but must stay on this application. */
export function isInternalDestination(path: string): boolean {
  if (
    !path.startsWith("/") ||
    path.startsWith("//") ||
    /[\\\u0000-\u0020\u007f]/.test(path)
  )
    return false;
  try {
    const url = new URL(path, "https://pitchside.invalid");
    const decoded = decodeURIComponent(url.pathname);
    return (
      url.origin === "https://pitchside.invalid" &&
      !decoded.startsWith("//") &&
      !/[\\\u0000-\u001f\u007f]/.test(decoded)
    );
  } catch {
    return false;
  }
}
export function isMobileDestination(path: string): boolean {
  if (!isInternalDestination(path)) return false;
  if (["/about", "/faq", "/how-it-works"].includes(path.split(/[?#]/)[0]))
    return true;
  if (/^\/articles(?:\/[a-z0-9]+(?:-[a-z0-9]+)*)?$/.test(path.split(/[?#]/)[0]))
    return true;
  if (
    /^\/policies(?:\/(?:platform|terms|privacy|cancellation))?$/.test(
      path.split(/[?#]/)[0],
    )
  )
    return true;
  return /^(?:\/|\/(?:advert-payments|payout-settings|finance|verification|support-cases|support|discover|requests|bookings|messages|updates|profile|applications|organisation|staff-invitations|payment-requests|message-reports)|\/profile\/(?:settings|availability|register|verify|recovery|workspace)|\/admin\/(?:message-reports|incidents|flags|contacts|guest-email|auth-email|email-capacity|connect-accounts|transfers|bank-payouts|staff|staff-invitations|content-changes)|\/(?:advert-payments|jobs|bookings|messages)\/[^/]+)$/.test(
    path.split(/[?#]/)[0],
  );
}
