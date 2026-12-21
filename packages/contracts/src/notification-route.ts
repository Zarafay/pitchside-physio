import { financeTabs } from "@pitchside/contracts/finance";
// Only known application routes can become mobile navigation targets.
export function mobileNotificationRoute(href: string): string {
  const id =
    "[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}";
  if (href === "/profile?section=credentials") return href;
  const student = href.match(
    new RegExp(`^/admin\\?tab=credentials&view=students&account=(${id})$`),
  );
  if (student) return `/verification?view=students&account=${student[1]}`;
  const editorial = href.match(
    new RegExp(`^/admin\\?tab=content_changes&change=(${id})$`),
  );
  if (editorial) return `/admin/content-changes?change=${editorial[1]}`;
  const flagPrefix = "/admin?tab=flags&flag=";
  if (href.startsWith(flagPrefix)) {
    const flagId = href.slice(flagPrefix.length);
    if (new RegExp(`^${id}$`).test(flagId))
      return `/admin/flags?flag=${flagId}`;
  }
  if (href.startsWith("/finance")) {
    const [path, query = ""] = href.split("?");
    if (path === "/finance") {
      const input = new URLSearchParams(query),
        output = new URLSearchParams(),
        tab = input.get("tab"),
        q = input.get("q");
      if (tab && financeTabs.some(([key]) => key === tab))
        output.set("tab", tab);
      if (q && q.length <= 160) output.set("q", q);
      return "/finance" + (output.size ? "?" + output : "");
    }
  }
  if (href.startsWith("/verification")) {
    const [path, query = ""] = href.split("?");
    if (path === "/verification") {
      const input = new URLSearchParams(query),
        output = new URLSearchParams();
      if (input.get("view") === "students") output.set("view", "students");
      const filter = input.get("filter");
      if (
        filter &&
        [
          "all",
          "pending",
          "expiring",
          "expired",
          "failed",
          "rejected",
          "needs_information",
        ].includes(filter)
      )
        output.set("filter", filter);
      const account = input.get("account");
      if (account && new RegExp(`^${id}$`).test(account))
        output.set("account", account);
      return "/verification" + (output.size ? "?" + output : "");
    }
  }
  const contact = href.match(new RegExp(`^/admin\\?tab=contacts&q=(${id})$`));
  if (contact) return `/admin/contacts?q=${contact[1]}`;
  const support = href.match(new RegExp(`^/support-cases\\?id=(${id})$`));
  if (support) return `/support-cases?id=${support[1]}`;
  const report = href.match(new RegExp(`^/message-reports\\?id=(${id})$`));
  if (report) return `/message-reports?id=${report[1]}`;
  const adminReport = href.match(
    new RegExp(`^/admin\\?tab=message_reports&report=(${id})$`),
  );
  if (adminReport) return `/admin/message-reports?report=${adminReport[1]}`;
  if (href === "/admin?tab=incidents&filter=recovered")
    return "/admin/incidents?filter=recovered";
  if (href === "/admin?tab=bank_payouts") return "/admin/bank-payouts";
  if (href === "/admin?tab=incidents") return "/admin/incidents";
  if (href === "/message-reports") return href;
  const detail = href.match(
    new RegExp(`^/(jobs|bookings|advert-payments)/(${id})$`),
  );
  if (detail) return `/${detail[1]}/${detail[2]}`;
  const message = href.match(
    new RegExp(`^/messages\\?thread=(${id})&message=(${id})$`),
  );
  if (message) return `/messages/${message[1]}?message=${message[2]}`;
  const thread = href.match(new RegExp(`^/messages\\?thread=(${id})$`));
  if (thread) return `/messages/${thread[1]}`;
  if (
    [
      "/messages",
      "/bookings",
      "/profile",
      "/payout-settings",
      "/payment-requests",
      "/advert-payments",
      "/organisation",
      "/applications",
    ].includes(href)
  )
    return href;
  if (href === "/staff-invitations") return href;
  if (href === "/admin?tab=staff_invitations")
    return "/admin/staff-invitations";
  if (href === "/settings") return "/profile/settings";
  if (href === "/notifications") return "/updates";
  return "/profile";
}
