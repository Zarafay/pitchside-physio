"use client";
import Link from "next/link";
import { usePathname, useSearchParams } from "next/navigation";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import {
  Activity,
  ArrowUpRight,
  ChevronRight,
  LayoutDashboard,
  LogOut,
  Menu,
  ShieldCheck,
  SlidersHorizontal,
  X,
} from "lucide-react";

const groups = [
  {
    title: "Marketplace",
    items: [
      ["overview", "Overview"],
      ["analytics", "Analytics"],
      ["marketplace_settings", "Marketplace settings"],
      ["jobs", "Jobs & adverts"],
      ["bookings", "Bookings"],
      ["directory", "Users"],
      ["staff_invitations", "Staff invitations"],
      ["practitioners", "Practitioners"],
      ["clubs", "Clubs & teams"],
      ["credentials", "Credentials"],
    ],
  },
  {
    title: "Content & trust",
    items: [
      ["content", "Web & app content"],
      ["policy_pages", "Policy pages"],
      ["articles", "Blog & news"],
      ["content_changes", "Content changes"],
      ["badges", "Badges"],
      ["flags", "Flags & watchlist"],
    ],
  },
  {
    title: "Reviews & support",
    items: [
      ["completion_reviews", "Completion reviews"],
      ["messages", "Message moderation"],
      ["message_reports", "Message reports"],
      ["reviews", "Reviews"],
      ["cases", "Booking cases"],
      ["contacts", "Contact enquiries"],
    ],
  },
  {
    title: "Finance",
    items: [
      ["finance", "Revenue & reports"],
      ["payments", "Payments"],
      ["payouts", "Payout reviews"],
      ["connect_accounts", "Payout accounts"],
      ["transfers", "Transfers"],
      ["bank_payouts", "Bank payouts"],
      ["provider_events", "Payment exceptions"],
    ],
  },
  {
    title: "Operations",
    items: [
      ["incidents", "Incidents"],
      ["deliveries", "Email deliveries"],
      ["outbox", "Event queue"],
      ["email_capacity", "Email capacity"],
      ["auth_email", "Account email"],
      ["guest_email", "Guest email"],
      ["file_cleanup", "File cleanup"],
    ],
  },
  {
    title: "Governance",
    items: [
      ["privacy", "Privacy requests"],
      ["audit", "Audit log"],
      ["bulk_history", "Bulk action history"],
    ],
  },
];
export const adminSectionLabels = Object.fromEntries(
  groups.flatMap((g) => g.items),
);
export const adminSectionKeys = Object.keys(adminSectionLabels);
export const isAdminSurface = (path: string) =>
  [
    "/admin",
    "/finance",
    "/verification",
    "/support-cases",
    "/notifications",
  ].includes(path) || /^\/(jobs|bookings)\/[^/]+$/.test(path);
const FilterContext = createContext<
  | {
      target: HTMLDivElement | null;
      register: () => () => void;
      close: () => void;
    }
  | undefined
>(undefined);

/** Reuse each screen's real filter form; outside the admin panel it stays inline. */
export function AdminFilterContent({
  children,
  onClear,
}: {
  children: ReactNode;
  onClear?: () => void;
}) {
  const content = useRef<HTMLDivElement>(null);
  const context = useContext(FilterContext);
  useEffect(() => context?.register(), [context?.register]);
  if (!context) return <>{children}</>;
  return context.target
    ? createPortal(
        <div ref={content} onSubmit={context.close}>
          {children}
          {onClear && (
            <button
              type="button"
              className="text-link admin-clear-filters"
              onClick={() => {
                content.current?.querySelector("form")?.reset();
                onClear();
                context.close();
              }}
            >
              Clear filters
            </button>
          )}
        </div>,
        context.target,
      )
    : null;
}

export function AdminShell({
  name,
  signOut,
  children,
}: {
  name: string;
  signOut: () => Promise<void>;
  children: ReactNode;
}) {
  const path = usePathname(),
    params = useSearchParams();
  const tab =
    path === "/notifications"
      ? "notifications"
      : path.startsWith("/bookings/")
        ? "bookings"
        : path.startsWith("/jobs/")
          ? "jobs"
          : path === "/finance"
            ? "finance"
            : path === "/verification"
              ? "credentials"
              : params.get("tab") || "overview";
  const title =
    path === "/notifications"
      ? "Admin updates"
      : path.startsWith("/bookings/")
        ? "Booking details"
        : path.startsWith("/jobs/")
          ? "Opportunity details"
          : path === "/support-cases"
            ? "Support cases"
            : adminSectionLabels[tab] || "Overview";
  const [target, setTarget] = useState<HTMLDivElement | null>(null);
  const [filterCount, setFilterCount] = useState(0);
  const [mobileNav, setMobileNav] = useState(false);
  const [loggingOut, setLoggingOut] = useState(false);
  const [logoutError, setLogoutError] = useState("");
  const dialog = useRef<HTMLDialogElement>(null),
    filterButton = useRef<HTMLButtonElement>(null);
  const register = useCallback(() => {
    setFilterCount((v) => v + 1);
    return () => setFilterCount((v) => v - 1);
  }, []);
  const close = useCallback(() => dialog.current?.close(), []);
  const context = useMemo(
    () => ({ target, register, close }),
    [target, register, close],
  );
  useEffect(() => {
    setMobileNav(false);
    close();
  }, [path, tab, close]);
  useEffect(() => {
    if (!mobileNav) return;
    const key = (event: KeyboardEvent) => {
      if (event.key === "Escape") setMobileNav(false);
    };
    document.addEventListener("keydown", key);
    return () => document.removeEventListener("keydown", key);
  }, [mobileNav]);
  const navigation = (
    <nav
      aria-label="Admin navigation"
      onClick={(event) => {
        if ((event.target as HTMLElement).closest("a")) setMobileNav(false);
      }}
    >
      {groups.map((group, index) => (
        <details
          key={group.title}
          open={index < 2 || group.items.some(([key]) => key === tab)}
        >
          <summary>
            {group.title}
            <ChevronRight size={14} aria-hidden="true" />
          </summary>
          {group.items.map(([key, label]) => (
            <Link
              key={key}
              href={`/admin?tab=${key}`}
              aria-current={
                path !== "/support-cases" && tab === key ? "page" : undefined
              }
            >
              {label}
            </Link>
          ))}
        </details>
      ))}
      <Link
        href="/notifications"
        aria-current={path === "/notifications" ? "page" : undefined}
      >
        Admin updates
      </Link>
      <Link
        href="/support-cases"
        aria-current={path === "/support-cases" ? "page" : undefined}
      >
        Support cases
      </Link>
    </nav>
  );
  return (
    <FilterContext.Provider value={context}>
      <div className="admin-app">
        <aside
          className={"admin-sidebar" + (mobileNav ? " is-open" : "")}
          aria-label="Administration"
        >
          <Link href="/admin" className="admin-brand">
            <Activity size={29} />
            <span>
              pitchside<small>ADMINISTRATION</small>
            </span>
          </Link>
          {navigation}
          <div className="admin-sidebar-footer">
            <ShieldCheck size={17} />
            <span>Protected staff workspace</span>
          </div>
        </aside>
        <div className="admin-app-body">
          <header className="admin-app-header">
            <button
              className="admin-menu-toggle"
              aria-label={
                mobileNav ? "Close admin navigation" : "Open admin navigation"
              }
              aria-expanded={mobileNav}
              onClick={() => setMobileNav((v) => !v)}
            >
              {mobileNav ? <X size={21} /> : <Menu size={21} />}
            </button>
            <span className="admin-header-name">Admin panel</span>
            <span className="admin-local">Local preview</span>
            <div className="admin-header-actions">
              <Link href="/">
                View website <ArrowUpRight size={16} />
              </Link>
              <span className="admin-account-name">{name}</span>
              <button
                disabled={loggingOut}
                onClick={async () => {
                  setLoggingOut(true);
                  setLogoutError("");
                  try {
                    await signOut();
                  } catch {
                    setLogoutError("Could not sign out. Please try again.");
                    setLoggingOut(false);
                  }
                }}
              >
                <LogOut size={16} />
                {loggingOut ? "Signing out…" : "Sign out"}
              </button>
            </div>
          </header>
          <main className="admin-content" inert={mobileNav}>
            {logoutError && (
              <p role="alert" className="error-box">
                {logoutError}
              </p>
            )}
            <div className="admin-section-toolbar">
              <div>
                <LayoutDashboard size={17} aria-hidden="true" />
                <span>Administration</span>
                <ChevronRight size={15} aria-hidden="true" />
                <strong>{title}</strong>
              </div>
              {filterCount > 0 && (
                <button
                  ref={filterButton}
                  className="admin-filter-trigger"
                  aria-haspopup="dialog"
                  onClick={() => dialog.current?.showModal()}
                >
                  <SlidersHorizontal size={17} />
                  Filters
                </button>
              )}
            </div>
            {children}
          </main>
        </div>
      </div>
      <dialog
        ref={dialog}
        className="admin-filter-drawer"
        aria-labelledby="admin-filter-title"
        onClose={() => filterButton.current?.focus()}
        onClick={(e) => {
          if (e.target === e.currentTarget) {
            const r = e.currentTarget.getBoundingClientRect();
            if (
              e.clientX < r.left ||
              e.clientX > r.right ||
              e.clientY < r.top ||
              e.clientY > r.bottom
            )
              close();
          }
        }}
      >
        <div className="admin-filter-heading">
          <div>
            <p>{title}</p>
            <h2 id="admin-filter-title">Filters</h2>
          </div>
          <button aria-label="Close filters" onClick={close}>
            <X size={22} />
          </button>
        </div>
        <p className="admin-filter-help">
          Narrow the records shown in this section.
        </p>
        <div ref={setTarget} />
      </dialog>
    </FilterContext.Provider>
  );
}
