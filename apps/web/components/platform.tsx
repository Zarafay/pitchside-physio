"use client";
import { StudentProfile } from "./student-profile";
import { TravelPreferences } from "./travel-preferences";
import { MapPointPicker } from "./map-point-picker";
import { venuePoint, type MapPoint } from "@pitchside/contracts/travel";
import { ProfileEditor } from "./profile-editor";
import { minimumFeeHint } from "@pitchside/contracts/profile";
import { AdminClubWorkspace } from "./admin-club-workspace";
import { EditorialChanges } from "./editorial-changes";
import { AdminArticles } from "./admin-articles";
import { PublicArticles } from "./articles";
import { AdminBulkHistory } from "./admin-bulk-history";
import { StaffInvitations } from "./staff-invitations";
import { AdminPolicyPages } from "./admin-policy-pages";
import { PublicPolicyPage } from "./policy-pages";
import { isPolicySlug } from "@pitchside/contracts/policy-pages";
import { AdminFlags } from "./admin-flags";
import { AdminAnalytics } from "./admin-analytics";
import { AdminMarketplaceSettings } from "./admin-marketplace-settings";
import { AdminContentTrust } from "./admin-content-trust";
import { RecognitionBadges, RecognitionBadgeList } from "./recognition-badges";
import { EmailCapacity } from "./email-capacity";
import { useOpportunities } from "@pitchside/contracts/use-opportunities";
import { securityResponseError } from "@pitchside/contracts/security-response";
import { BookingDetailChanges } from "./booking-detail-changes";
import { isInternalDestination } from "@pitchside/contracts/navigation";
import { AdvertPayments, AdvertPaymentDetail } from "./advert-payments";
import { FinanceWorkspace } from "./finance-workspace";
import { BankPayouts } from "./bank-payouts";
import { Transfers } from "./transfers";
import { ConnectOperations } from "./connect-operations";
import { AuthEmailOperations } from "./auth-email-operations";
import { GuestEmailOperations } from "./guest-email-operations";
import { ContactForm } from "./contact-form";
import { SupportCases } from "./support-cases";
import { contactTopicLabels } from "@pitchside/contracts/contact";
import { incidentPresentation } from "@pitchside/contracts/incident-presentation";
import {
  CoverOptions,
  BookingGuide,
  TrustAndQuestions,
} from "./home-information";
import {
  AdminShell,
  adminSectionLabels,
  adminSectionKeys,
  isAdminSurface,
} from "./admin-shell";
import { PublicInformationPage } from "./public-information";
import RouteLoading from "../app/loading";
import { OpportunityFilter } from "./opportunity-filter";
import { RouteFrame } from "./route-frame";
import { CaseEvidence } from "./case-evidence";
import { PaymentCancellation } from "./payment-cancellation";
import {
  replacementAcknowledgements,
  replacementFormValues,
  replacementDetails,
} from "@pitchside/contracts/replacement";
import {
  useAdminQueue,
  AdminQueueControls,
  AdminQueueNavigation,
} from "./admin-queue";
import { MessageReports, ReportMessage } from "./message-reports";
import { MessageHistory } from "./message-history";
import { useConversation } from "@pitchside/contracts/use-conversation";
import type { ConversationSocket } from "@pitchside/contracts/conversation-live";
import { usePageForeground } from "./use-page-foreground";
import { AccountDeletion } from "./account-deletion";
import { PayoutAccount } from "./payout-account";
import {
  providerDeadlineLabels,
  type ProviderDeadlineState,
} from "@pitchside/contracts/provider-dispute-deadlines";
import { ProviderRecovery } from "./provider-recovery";
import { ProviderBalances } from "./provider-balances";
import { AdminPrivacy } from "./admin-privacy";
import { AccountExport } from "./account-export";
import { OwnershipHandover } from "./ownership-handover";
import { SecurityActivity } from "./security-activity";
import { AccountSessions } from "./account-sessions";
import { EmailIdentity } from "./email-identity";
import { ProfilePhoto } from "./profile-photo";
import { AdvertPeriod } from "./advert-period";
import { MyApplications } from "./applications";
import { RefundRequests } from "./refund-requests";
import { BookingCheckout } from "./booking-checkout";
import { PayerAssignment, PaymentRequests } from "./payer-management";
import { CredentialInformation } from "./credential-information";
import { AdminCredentials } from "./admin-credentials";
import { AdminManagement } from "./admin-management";
import {
  counties,
  arrivalOptions,
  defaultCoverTimes,
  coverSchedule,
  coverPreview,
  responsibilities,
} from "@pitchside/contracts/cover";
import { useVenueSearch } from "@pitchside/contracts/use-venue-search";
import { irelandToUTC } from "@pitchside/contracts/time";
import React, {
  useState,
  useRef,
  useEffect,
  useCallback,
  createContext,
  useContext,
  Suspense,
} from "react";
import Link from "next/link";
import Image from "next/image";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import {
  Activity,
  ArrowUpRight,
  MapPin,
  CalendarDays,
  Clock,
  ShieldCheck,
  Search,
  Bookmark,
  Check,
  Plus,
  Menu,
  X,
  LayoutDashboard,
  BriefcaseBusiness,
  MessageSquare,
  Bell,
  UserRound,
  Wallet,
  LogOut,
  SlidersHorizontal,
  ChevronRight,
  ChevronLeft,
  CheckCircle2,
  FileText,
  Settings,
  Send,
  LockKeyhole,
  Users,
  LifeBuoy,
  LoaderCircle,
  AlertCircle,
  Star,
} from "lucide-react";
const sports = [
  "Gaelic football",
  "Hurling",
  "Camogie",
  "Soccer",
  "Rugby",
  "Athletics",
  "Other",
];
const money = (n: number) =>
  new Intl.NumberFormat("en-IE", {
    style: "currency",
    currency: "EUR",
    maximumFractionDigits: 0,
  }).format(n / 100);
const date = (d: string) =>
  new Date(d).toLocaleDateString("en-IE", {
    weekday: "short",
    day: "numeric",
    month: "short",
    timeZone: "Europe/Dublin",
  });
const time = (d: string) =>
  new Date(d).toLocaleTimeString("en-IE", {
    hour: "2-digit",
    minute: "2-digit",
    timeZone: "Europe/Dublin",
  });
const scheduleTime = (value: string, start: string) =>
  date(value) === date(start)
    ? time(value)
    : time(value) + " (" + date(value) + ")";
const label = (s: string) => (s || "").replaceAll("_", " ");
async function fetchAPI(path: string, init: RequestInit) {
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), 20000);
  try {
    const response = await fetch("/api" + path, {
      ...init,
      signal: abort.signal,
    });
    return { response, data: await response.json() };
  } catch (error) {
    if (abort.signal.aborted)
      throw new Error(
        "The request timed out. Check its status before trying again.",
      );
    throw error;
  } finally {
    clearTimeout(timer);
  }
}
async function api(
  path: string,
  method = "GET",
  body?: any,
  retry = true,
  expectedSession?: string,
): Promise<any> {
  const { response: r, data } = await fetchAPI(path, {
    method,
    headers: {
      "Content-Type": "application/json",
      ...(expectedSession ? { "X-Pitchside-Session": expectedSession } : {}),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (
    r.status === 401 &&
    retry &&
    (!path.startsWith("/auth/") || path.startsWith("/auth/mfa"))
  ) {
    const { response: refresh } = await fetchAPI("/auth/refresh", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
    if (refresh.ok) return api(path, method, body, false, expectedSession);
  }
  if (!r.ok)
    throw Object.assign(new Error(data.error || "Request failed."), {
      status: r.status,
    });
  if (
    method !== "GET" &&
    path.startsWith("/auth/") &&
    path !== "/auth/refresh"
  ) {
    try {
      localStorage.setItem("pitchside-session-change", crypto.randomUUID());
    } catch {
      /* Focus revalidation remains available. */
    }
  }
  return data;
}
function useData(path: string | null) {
  const [data, setData] = useState<any>(null),
    [error, setError] = useState(""),
    [loading, setLoading] = useState(true);
  const load = useCallback(async () => {
    if (!path) {
      setLoading(false);
      return;
    }
    try {
      setData(await api(path));
      setError("");
    } catch (e: any) {
      setError(e.message);
    } finally {
      setLoading(false);
    }
  }, [path]);
  useEffect(() => {
    setData(null);
    setLoading(true);
    void load();
  }, [load]);
  return { data, error, loading, reload: load };
}
const Context = createContext<any>(null);
function useApp() {
  return useContext(Context);
}
function Loading() {
  return (
    <div className="empty" role="status">
      <LoaderCircle className="spin" aria-hidden />
      <p>Loading…</p>
    </div>
  );
}
function ErrorBox({ children }: { children: React.ReactNode }) {
  return (
    <div className="error" role="alert">
      <AlertCircle size={18} />
      {children}
    </div>
  );
}
function Badge({
  children,
  tone = "green",
}: {
  children: React.ReactNode;
  tone?: string;
}) {
  return <span className={"badge " + tone}>{children}</span>;
}
function Empty({
  title,
  body,
  action,
}: {
  title: string;
  body: string;
  action?: React.ReactNode;
}) {
  return (
    <div className="empty">
      <BriefcaseBusiness />
      <h3>{title}</h3>
      <p>{body}</p>
      {action}
    </div>
  );
}
function Button({
  children,
  onClick,
  className = "",
  disabled = false,
  type = "button",
}: any) {
  return (
    <button
      type={type}
      className={"button " + className}
      onClick={onClick}
      disabled={disabled}
    >
      {children}
    </button>
  );
}
function Field({
  label: caption,
  children,
  hint,
}: {
  label: string;
  children: React.ReactNode;
  hint?: string;
}) {
  return (
    <label className="field">
      <span>{caption}</span>
      {children}
      {hint && <small>{hint}</small>}
    </label>
  );
}
function Logo() {
  return (
    <Link href="/" className="logo" aria-label="Pitchside Physio home">
      <span className="logo-symbol">
        <Activity size={27} />
      </span>
      <span>
        pitchside<span className="logo-bottom">PHYSIO</span>
      </span>
    </Link>
  );
}
function JobCard({
  job: j,
  compact = false,
  onSaved,
}: {
  job: any;
  compact?: boolean;
  onSaved?: (id: string, saved: boolean) => Promise<void>;
}) {
  const { me, notify } = useApp();
  const [saved, setSaved] = useState(!!j.saved);
  const [saving, setSaving] = useState(false);
  const identity = `${me?.id || "guest"}:${j.id}`;
  const currentIdentity = useRef(identity);
  currentIdentity.current = identity;
  useEffect(() => {
    setSaved(!!j.saved);
    setSaving(false);
  }, [j.saved, identity]);
  const save = async () => {
    if (!me) {
      notify("Sign in to save an opportunity.");
      return;
    }
    if (saving) return;
    const intended = !saved;
    setSaving(true);
    try {
      if (onSaved) await onSaved(j.id, intended);
      else await api(`/v1/jobs/${j.id}/save`, "PATCH", { saved: intended });
      if (currentIdentity.current === identity) setSaved(intended);
    } catch (e: any) {
      if (currentIdentity.current === identity) notify(e.message);
    } finally {
      if (currentIdentity.current === identity) setSaving(false);
    }
  };
  return (
    <article className={"job-card " + (compact ? "compact" : "")}>
      <div className="row between">
        <span className={"sport-icon " + j.sport.toLowerCase().split(" ")[0]}>
          {j.sport === "Rugby"
            ? "🏉"
            : j.sport === "Soccer"
              ? "⚽"
              : j.sport === "Athletics"
                ? "🏃"
                : "🏑"}
        </span>
        <div className="row">
          {j.is_owner && (
            <Badge tone={j.status === "open" ? "green" : "amber"}>
              {j.removed_at ? "Removed by admin" : label(j.status)}
            </Badge>
          )}
          <Badge tone={j.cover_type === "fixture" ? "neutral" : "purple"}>
            {j.cover_type === "fixture"
              ? "Match day"
              : j.cover_type === "seasonal"
                ? "Seasonal role"
                : "Yearly role"}
          </Badge>
          <button
            className={"icon-button " + (saved ? "saved" : "")}
            aria-label={saved ? "Unsave opportunity" : "Save opportunity"}
            aria-pressed={saved}
            disabled={saving}
            onClick={save}
          >
            <Bookmark size={19} fill={saved ? "currentColor" : "none"} />
          </button>
        </div>
      </div>
      <div className="job-card-body">
        <p className="eyebrow muted">
          {j.sport} · {j.profession}
        </p>
        <Link className="job-title" href={`/jobs/${j.id}`}>
          {j.title}
        </Link>
        <p className="muted small">
          {j.organisation_name || "Independent requester"}
        </p>
        <div className="job-meta">
          <span>
            <MapPin size={16} />
            {j.county}
          </span>
          <span>
            <CalendarDays size={16} />
            {date(j.starts_at)}
          </span>
          {!compact && (
            <span>
              <Clock size={16} />
              {time(j.starts_at)} – {scheduleTime(j.ends_at, j.starts_at)}
              {j.end_estimated && " (estimated end)"}
            </span>
          )}
        </div>
      </div>
      <div className="job-card-footer">
        <div>
          <strong>
            {j.budget ? money(j.budget) : "Rates agreed directly"}
          </strong>
          <small>
            {j.is_owner
              ? "your team’s cover request"
              : j.cover_type === "fixture"
                ? "indicative budget · send your quote"
                : "with the club · no platform wage handling"}
          </small>
        </div>
        <Link
          href={`/jobs/${j.id}`}
          className="circle-link"
          aria-label={`View ${j.title}`}
        >
          <ChevronRight size={19} />
        </Link>
      </div>
    </article>
  );
}
function Header() {
  const { me } = useApp(),
    [open, setOpen] = useState(false);
  const path = usePathname();
  useEffect(() => setOpen(false), [path]);
  if (me?.is_admin && isAdminSurface(path)) return null;
  return (
    <>
      <header className="header">
        <div className="container header-inner">
          <Logo />
          <nav
            id="main-navigation"
            className={open ? "nav open" : "nav"}
            aria-label="Main navigation"
          >
            <Link href="/jobs" onClick={() => setOpen(false)}>
              Find work
            </Link>
            <Link href="/post-job" onClick={() => setOpen(false)}>
              Find cover
            </Link>
            <Link href="/how-it-works" onClick={() => setOpen(false)}>
              How it works
            </Link>
            {!me && open && (
              <Link
                className="mobile-login"
                href="/login"
                onClick={() => setOpen(false)}
              >
                Log in
              </Link>
            )}
          </nav>
          <div className="header-actions">
            {me ? (
              <Link
                href={me.is_admin ? "/admin" : "/dashboard"}
                className="button small-button"
              >
                {me.is_admin ? "Admin panel" : "My workspace"}
              </Link>
            ) : (
              <>
                <Link href="/login" className="login-link">
                  Log in
                </Link>
                <Link href="/register" className="button small-button">
                  Get started
                </Link>
              </>
            )}
            <button
              className="icon-button mobile-menu"
              onClick={() => setOpen(!open)}
              aria-label="Toggle navigation"
              aria-expanded={open}
              aria-controls="main-navigation"
            >
              {open ? <X /> : <Menu />}
            </button>
          </div>
        </div>
      </header>
      <div className="local-banner">
        <span className="dot" />
        {process.env.NEXT_PUBLIC_PITCHSIDE_HOSTED === "1" ? "Test site" : "Local preview"}{" "}
        <span className="banner-detail">
          {process.env.NEXT_PUBLIC_PITCHSIDE_HOSTED === "1"
            ? "· Payments disabled"
            : "· Synthetic listings · Payments simulated"}
        </span>
      </div>
    </>
  );
}
function Footer() {
  const path = usePathname();
  const { me } = useApp();
  if (me?.is_admin && isAdminSurface(path)) return null;
  return (
    <footer className="footer">
      <div className="container footer-top">
        <div>
          <Logo />
          <p>
            Good care. Great games.
            <br />
            Connecting Irish sport with pitchside professionals.
          </p>
        </div>
        <div>
          <h4>For your next game</h4>
          <Link href="/post-job">Find pitchside cover</Link>
          <Link href="/jobs">Explore opportunities</Link>
          <Link href="/how-it-works">How it works</Link>
        </div>
        <div>
          <h4>Here to help</h4>
          <Link href="/about">About Pitchside</Link>
          <Link href="/articles">Pitchside journal</Link>
          <Link href="/faq">Frequently asked questions</Link>
          <Link href="/support">Contact & support</Link>
          <Link href="/policies">Platform policies</Link>
        </div>
      </div>
      <div className="container footer-bottom">
        <span>© {new Date().getFullYear()} Pitchside Physio</span>
        <span>Made for the sidelines of Irish sport.</span>
      </div>
    </footer>
  );
}
function Home() {
  const {
      data: jobs,
      error: jobsError,
      loading: jobsLoading,
    } = useData("/v1/jobs"),
    [sport, setSport] = useState(""),
    [county, setCounty] = useState("");
  const router = useRouter();
  return (
    <>
      <section className="hero">
        <Image
          src="/images/pitch-hero.jpg"
          alt="Grass football pitch seen from above"
          fill
          priority
          sizes="100vw"
          className="hero-image"
        />
        <div className="hero-shade" />
        <div className="container hero-content">
          <p className="eyebrow hero-eyebrow">
            <span />
            ON YOUR SIDE. ON THE SIDELINE.
          </p>
          <h1>
            Every game deserves
            <br />
            <em>great care.</em>
          </h1>
          <p className="hero-description">
            Connect with qualified pitchside practitioners.
            <br />
            From a single match to a whole season, we’ve got your sidelines
            covered.
          </p>
          <div className="hero-buttons">
            <Link href="/post-job" className="button lime">
              Find pitchside cover
            </Link>
            <Link href="/jobs" className="button ghost">
              Find your next opportunity
            </Link>
          </div>
          <div className="hero-note">
            <ShieldCheck size={19} />
            <span>Credential checks. Clear quotes. One place to connect.</span>
          </div>
        </div>
        <div className="hero-caption">
          FOR CLUBS, TEAMS & PRACTITIONERS ACROSS IRELAND
        </div>
      </section>
      <div className="container search-wrap">
        <form
          className="search-panel"
          onSubmit={(e) => {
            e.preventDefault();
            router.push(
              `/jobs?sport=${encodeURIComponent(sport)}&county=${encodeURIComponent(county)}`,
            );
          }}
        >
          <div className="search-title">
            <Search size={23} />
            <span>
              Find your next
              <br />
              <strong>pitchside opportunity</strong>
            </span>
          </div>
          <OpportunityFilter
            label="Sport"
            placeholder="All sports"
            options={sports}
            value={sport}
            onChange={setSport}
          />
          <OpportunityFilter
            label="Location"
            placeholder="Anywhere in Ireland"
            options={counties}
            value={county}
            onChange={setCounty}
          />
          <Button type="submit">Explore opportunities</Button>
        </form>
      </div>
      <section className="container sports-strip">
        <span>ONE COMMUNITY. EVERY SPORT.</span>
        <div>Gaelic football</div>
        <div>Hurling & camogie</div>
        <div>Rugby</div>
        <div>Soccer</div>
        <div>Athletics</div>
      </section>
      <CoverOptions />
      <BookingGuide />
      <section className="section container">
        <div className="section-heading">
          <div>
            <p className="eyebrow green-text">YOUR NEXT OPPORTUNITY</p>
            <h2>Be where the game is.</h2>
            <p>Discover match-day cover and longer-term roles near you.</p>
          </div>
          <Link href="/jobs" className="text-link">
            View all opportunities <ChevronRight size={18} />
          </Link>
        </div>
        <div className="jobs-grid">
          {jobsLoading ? (
            <p>Loading opportunities…</p>
          ) : jobsError ? (
            <p>
              Opportunities could not load right now.{" "}
              <Link href="/jobs" className="text-link">
                Open opportunity search
              </Link>
            </p>
          ) : jobs?.length ? (
            jobs
              .slice(0, 3)
              .map((j: any) => <JobCard job={j} key={j.id} compact />)
          ) : (
            <p>
              No opportunities are currently listed. Check back for new fixtures
              and roles.
            </p>
          )}
        </div>
        <div className="demo-note">
          {process.env.NEXT_PUBLIC_PITCHSIDE_HOSTED === "1"
            ? "Test listings only. No live positions are advertised."
            : "These example opportunities demonstrate the local platform. No live positions are advertised."}
        </div>
      </section>
      <section className="container section">
        <div className="split-callout">
          <div className="callout-copy">
            <p className="eyebrow">FOR PITCHSIDE PROFESSIONALS</p>
            <h2>
              Your skills.
              <br />
              Your schedule.
              <br />
              <span>More opportunities.</span>
            </h2>
            <p>
              Find fixtures that fit your diary. Set your own rates. Build
              relationships with clubs across Ireland.
            </p>
            <Link href="/register" className="button lime">
              Join as a practitioner
            </Link>
          </div>
          <div className="callout-benefits">
            {[
              [
                CalendarDays,
                "Work that works for you",
                "One-off fixtures, seasonal commitments and yearly roles.",
              ],
              [
                ShieldCheck,
                "Let your credentials speak",
                "A verified profile that helps clubs choose with confidence.",
              ],
              [
                MessageSquare,
                "Keep it all together",
                "Quotes, conversations, bookings and updates in one workspace.",
              ],
            ].map(([Icon, t, b]: any) => (
              <div className="benefit" key={t}>
                <span>
                  <Icon size={25} />
                </span>
                <div>
                  <h3>{t}</h3>
                  <p>{b}</p>
                </div>
              </div>
            ))}
          </div>
        </div>
      </section>
      <TrustAndQuestions />
    </>
  );
}
function Jobs() {
  const params = useSearchParams();
  const { me } = useApp();
  const [q, setQ] = useState(""),
    [county, setCounty] = useState(params.get("county") || ""),
    [sport, setSport] = useState(params.get("sport") || ""),
    [type, setType] = useState(""),
    [savedOnly, setSavedOnly] = useState(false);
  const listing = useOpportunities(api, me?.id ?? null, {
    q,
    county,
    sport,
    type,
    saved: savedOnly && !!me,
  });
  const { items: jobs, error, loading } = listing;
  return (
    <>
      <section className="page-intro">
        <div className="container">
          <p className="eyebrow green-text">FIND YOUR NEXT OPPORTUNITY</p>
          <h1>Great work. Right on your doorstep.</h1>
          <p>Explore pitchside cover and club roles across Ireland.</p>
        </div>
      </section>
      <div className="container listings-layout">
        <aside className="filters">
          <h3>
            <SlidersHorizontal size={18} /> Refine your search
          </h3>
          <Field label="Search">
            <input
              placeholder="Role, club or sport"
              value={q}
              onChange={(e) => setQ(e.target.value)}
            />
          </Field>
          <Field label="County">
            <select value={county} onChange={(e) => setCounty(e.target.value)}>
              <option value="">All counties</option>
              {counties.map((s) => (
                <option key={s}>{s}</option>
              ))}
            </select>
          </Field>
          <Field label="Sport">
            <select value={sport} onChange={(e) => setSport(e.target.value)}>
              <option value="">All sports</option>
              {sports.map((s) => (
                <option key={s}>{s}</option>
              ))}
            </select>
          </Field>
          <Field label="Opportunity type">
            <select value={type} onChange={(e) => setType(e.target.value)}>
              <option value="">All opportunities</option>
              <option value="fixture">Match-day cover</option>
              <option value="seasonal">Seasonal role</option>
              <option value="yearly">Yearly role</option>
            </select>
          </Field>
          <label className="check-label">
            <input
              type="checkbox"
              checked={savedOnly && !!me}
              disabled={!me}
              onChange={(e) => setSavedOnly(e.target.checked)}
            />{" "}
            Saved opportunities
          </label>
          <p className="muted small">
            {me
              ? "Saved opportunities that are still open."
              : "Sign in to save opportunities across devices."}
          </p>
          <button
            className="text-link"
            onClick={() => {
              setQ("");
              setCounty("");
              setSport("");
              setType("");
              setSavedOnly(false);
            }}
          >
            Clear filters
          </button>
          <div className="filter-help">
            <ShieldCheck />
            <h4>Your next step, with confidence.</h4>
            <p>
              Practitioners need approved credentials before quoting or
              applying.
            </p>
            <Link href="/profile">Manage your profile</Link>
          </div>
        </aside>
        <div>
          <div className="results-heading">
            <strong>
              {loading ? "…" : jobs.length} opportunities · Page {listing.page}
            </strong>
            <span className="muted small">Soonest first · Ireland time</span>
          </div>
          {error ? (
            <div>
              <ErrorBox>{error}</ErrorBox>
              <button className="button secondary" onClick={listing.reload}>
                Try again
              </button>
            </div>
          ) : loading ? (
            <Loading />
          ) : jobs?.length ? (
            <div className="jobs-grid two">
              {jobs.map((j: any) => (
                <JobCard job={j} key={j.id} onSaved={listing.setSaved} />
              ))}
            </div>
          ) : (
            <Empty
              title="No opportunities match yet"
              body="Try another county or clear your filters."
            />
          )}
          {(listing.hasPrevious || listing.hasNext) && (
            <nav className="row between" aria-label="Opportunity pages">
              <button
                className="button secondary"
                disabled={!listing.hasPrevious || loading}
                onClick={listing.previous}
              >
                Previous page
              </button>
              <button
                className="button secondary"
                disabled={!listing.hasNext || loading}
                onClick={listing.next}
              >
                Next page
              </button>
            </nav>
          )}
        </div>
      </div>
    </>
  );
}
const navItems = [
  ["/dashboard", LayoutDashboard, "Overview"],
  ["/my-jobs", BriefcaseBusiness, "My requests"],
  ["/applications", BriefcaseBusiness, "My applications"],
  ["/bookings", CalendarDays, "Bookings & diary"],
  ["/quotes", FileText, "My quotes"],
  ["/availability", CalendarDays, "Availability"],
  ["/messages", MessageSquare, "Messages"],
  ["/notifications", Bell, "Notifications"],
  ["/earnings", Wallet, "Earnings"],
  ["/payout-settings", Wallet, "Payout settings"],
  ["/profile", UserRound, "Profile & credentials"],
  ["/settings", Settings, "Preferences"],
  ["/organisation", Users, "Club & team"],
  ["/payment-requests", Wallet, "Payment requests"],
  ["/advert-payments", Wallet, "Advert payments"],
];
function AdminMFA() {
  const { refresh } = useApp();
  const { data, error: loadError, reload } = useData("/auth/mfa");
  const [setup, setSetup] = useState<any>(null);
  const [selected, setSelected] = useState("");
  const [code, setCode] = useState("");
  const [name, setName] = useState("My authenticator");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const verified =
    data?.factors.filter((f: any) => f.status === "verified") || [];
  const factorId = setup?.id || selected || verified[0]?.id;
  async function act(fn: () => Promise<void>) {
    setBusy(true);
    setError("");
    try {
      await fn();
    } catch (e: any) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="container section narrow">
      <p className="eyebrow green-text">STAFF SECURITY</p>
      <h1>
        {verified.length
          ? "Verify your authenticator."
          : "Protect your staff account."}
      </h1>
      <p>
        Staff access requires your password and a code from your authenticator
        app.
      </p>
      {(error || loadError) && <ErrorBox>{error || loadError}</ErrorBox>}
      {!data ? (
        <Loading />
      ) : (
        <div className="panel padded">
          {setup ? (
            <>
              <h2>Add Pitchside to your authenticator</h2>
              <p>
                Scan this QR code, or enter the setup key manually. Keep this
                key private.
              </p>
              {/* Auth supplies an SVG data URL; render as an image, never inline HTML. */}
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img
                src={setup.qr_code}
                width={220}
                height={220}
                alt="Authenticator enrollment QR code"
              />
              <details>
                <summary>Enter setup key manually</summary>
                <code style={{ overflowWrap: "anywhere" }}>{setup.secret}</code>
              </details>
            </>
          ) : verified.length ? (
            <Field label="Authenticator">
              <select
                value={selected || verified[0].id}
                onChange={(e) => setSelected(e.target.value)}
              >
                {verified.map((f: any) => (
                  <option key={f.id} value={f.id}>
                    {f.friendly_name || "Authenticator app"}
                  </option>
                ))}
              </select>
            </Field>
          ) : (
            <>
              <p>
                Use an authenticator app on a device you control. This setup
                protects your Pitchside application account.
              </p>
              <Field label="Authenticator name">
                <input
                  value={name}
                  maxLength={60}
                  onChange={(e) => setName(e.target.value)}
                />
              </Field>
              <Button
                disabled={busy}
                onClick={() =>
                  act(async () => {
                    const result = await api("/auth/mfa/enroll", "POST", {
                      name,
                    });
                    setSetup(result);
                    await reload();
                  })
                }
              >
                Set up authenticator
              </Button>
            </>
          )}
          {factorId && (
            <form
              onSubmit={(e) => {
                e.preventDefault();
                void act(async () => {
                  await api("/auth/mfa/verify", "POST", {
                    factor_id: factorId,
                    code,
                  });
                  setSetup(null);
                  setCode("");
                  await refresh();
                });
              }}
            >
              <Field label="Authenticator code">
                <input
                  aria-label="Authenticator code"
                  value={code}
                  onChange={(e) =>
                    setCode(e.target.value.replace(/\D/g, "").slice(0, 6))
                  }
                  autoComplete="one-time-code"
                  inputMode="numeric"
                  pattern="[0-9]{6}"
                  maxLength={6}
                  required
                />
              </Field>
              <Button type="submit" disabled={busy}>
                Verify & open workspace
              </Button>
            </form>
          )}
          {data.factors
            .filter((f: any) => f.status === "unverified")
            .map((f: any) => (
              <div key={f.id} style={{ marginTop: 18 }}>
                <p>Unfinished setup: {f.friendly_name || "Authenticator"}</p>
                <Button
                  className="secondary"
                  disabled={busy}
                  onClick={() =>
                    act(async () => {
                      await api(`/auth/mfa/factors/${f.id}/cancel`, "POST", {});
                      if (setup?.id === f.id) {
                        setSetup(null);
                        setCode("");
                      }
                      await reload();
                    })
                  }
                >
                  Cancel unfinished setup
                </Button>
              </div>
            ))}
          <p className="small">
            Lost access to your authenticator? Contact the platform owner for an
            account recovery review. This screen cannot remove a verified
            authenticator.
          </p>
          <Button
            className="secondary"
            disabled={busy}
            onClick={() =>
              act(async () => {
                await api("/auth/logout", "POST", {});
                await refresh();
              })
            }
          >
            Sign out
          </Button>
        </div>
      )}
    </div>
  );
}
function Workspace({ children }: { children: React.ReactNode }) {
  const { me, loading, refresh } = useApp(),
    path = usePathname(),
    params = useSearchParams(),
    router = useRouter();
  const returnPath = path + (params.size ? `?${params}` : "");
  if (loading) return <Loading />;
  if (!me)
    return (
      <div className="container auth-required">
        <LockKeyhole size={34} />
        <h1>Your workspace awaits.</h1>
        <p>Sign in to manage your cover, conversations and bookings.</p>
        <Link
          className="button"
          href={`/login?next=${encodeURIComponent(returnPath)}`}
        >
          Sign in
        </Link>
      </div>
    );
  if (me.admin_mfa_required) return <AdminMFA />;
  if (me.is_admin && isAdminSurface(path))
    return (
      <AdminShell
        key={`${me.id}:${me.session_id}`}
        name={me.full_name}
        signOut={async () => {
          await api("/auth/logout", "POST", {});
          await refresh();
          router.push("/login?next=%2Fadmin");
        }}
      >
        {children}
      </AdminShell>
    );
  return (
    <div className="workspace">
      <aside className="sidebar">
        <div className="workspace-label">MY WORKSPACE</div>
        <div className="profile-mini">
          <span className="avatar">{me.full_name.slice(0, 1)}</span>
          <div>
            <strong>{me.full_name}</strong>
            <small>
              {me.is_admin
                ? "Administrator"
                : me.staff_permissions?.length
                  ? me.staff_permissions.join(" · ") + " staff"
                  : me.is_practitioner
                    ? "Practitioner"
                    : "Club organiser"}
            </small>
          </div>
        </div>
        <nav aria-label="Workspace navigation">
          {navItems
            .filter(
              ([href]) =>
                me.is_practitioner ||
                ![
                  "/earnings",
                  "/payout-settings",
                  "/quotes",
                  "/availability",
                  "/applications",
                ].includes(String(href)),
            )
            .map(([href, Icon, title]: any) => (
              <Link
                href={href}
                aria-current={
                  path === href || path.startsWith(href + "/")
                    ? "page"
                    : undefined
                }
                className={
                  path === href || path.startsWith(href + "/") ? "active" : ""
                }
                key={href}
              >
                <Icon size={19} />
                {title}
              </Link>
            ))}
          {(me.is_admin || me.staff_permissions?.includes("finance")) && (
            <Link
              href="/finance"
              className={path === "/finance" ? "active" : ""}
            >
              <ShieldCheck size={19} />
              Finance workspace
            </Link>
          )}
          {(me.is_admin || me.staff_permissions?.includes("verification")) && (
            <Link
              href="/verification"
              className={path === "/verification" ? "active" : ""}
            >
              <ShieldCheck size={19} />
              Credential verification
            </Link>
          )}
          {me.is_admin && (
            <Link href="/admin" className={path === "/admin" ? "active" : ""}>
              <ShieldCheck size={19} />
              Admin console
            </Link>
          )}
        </nav>
        <div className="sidebar-bottom">
          <Link href="/support-cases">Support cases</Link>
          <Link href="/support">
            <LifeBuoy size={18} />
            Need a hand?
          </Link>
          <button
            onClick={async () => {
              await api("/auth/logout", "POST", {});
              await refresh();
              router.push("/");
            }}
          >
            <LogOut size={18} />
            Sign out
          </button>
        </div>
      </aside>
      <main className="workspace-main" key={`${me.id}:${me.session_id}`}>
        {children}
      </main>
    </div>
  );
}
function PageTitle({ eyebrow, title, subtitle, action }: any) {
  return (
    <div className="page-title">
      <div>
        {eyebrow && <p className="eyebrow green-text">{eyebrow}</p>}
        <h1>{title}</h1>
        {subtitle && <p>{subtitle}</p>}
      </div>
      {action}
    </div>
  );
}
function Dashboard() {
  const { me } = useApp(),
    {
      data: jobs,
      error: jobsError,
      loading: jobsLoading,
      reload: reloadJobs,
    } = useData("/v1/jobs?mine=1"),
    {
      data: bookings,
      error: bookingsError,
      loading: bookingsLoading,
      reload: reloadBookings,
    } = useData("/v1/bookings"),
    {
      data: notes,
      error: notesError,
      loading: notesLoading,
      reload: reloadNotes,
    } = useData("/v1/notifications");
  const heading = (
    <PageTitle
      eyebrow="YOUR PITCHSIDE WORKSPACE"
      title={`Good to see you, ${me?.full_name.split(" ")[0]}.`}
      subtitle="A little less admin. A little more time for the game."
      action={
        <Link href="/post-job" className="button">
          <Plus size={18} />
          Post a cover request
        </Link>
      }
    />
  );
  if (jobsLoading || bookingsLoading || notesLoading)
    return (
      <>
        {heading}
        <Loading />
      </>
    );
  if (jobsError || bookingsError || notesError)
    return (
      <section className="panel padded">
        <ErrorBox>{jobsError || bookingsError || notesError}</ErrorBox>
        <Button
          onClick={() => {
            void reloadJobs();
            void reloadBookings();
            void reloadNotes();
          }}
        >
          Try again
        </Button>
      </section>
    );
  return (
    <>
      {heading}
      <div className="dashboard-banner">
        <div>
          <Badge tone="light">READY FOR THE NEXT GAME</Badge>
          <h2>
            {me?.is_practitioner
              ? "Your next fixture starts here."
              : "Find the right care for your team."}
          </h2>
          <p>
            {me?.is_practitioner
              ? "Explore cover that fits your skills, location and diary."
              : "Share what you need and compare quotes from eligible practitioners."}
          </p>
          <Link
            href={me?.is_practitioner ? "/jobs" : "/post-job"}
            className="button white"
          >
            {me?.is_practitioner
              ? "Explore opportunities"
              : "Find pitchside cover"}
          </Link>
        </div>
        <Activity className="banner-activity" size={155} />
      </div>
      <div className="stats-grid">
        {[
          [
            BriefcaseBusiness,
            jobs?.filter((j: any) => j.status === "open").length ?? "—",
            "Open requests",
          ],
          [
            CalendarDays,
            bookings?.filter((b: any) => b.status === "confirmed").length ??
              "—",
            "Upcoming bookings",
          ],
          [
            Bell,
            notes?.filter((n: any) => !n.read_at).length ?? "—",
            "Unread updates",
          ],
        ].map(([Icon, n, t]: any) => (
          <div className="stat-card" key={t}>
            <Icon size={22} />
            <strong>{n}</strong>
            <span>{t}</span>
          </div>
        ))}
      </div>
      <div className="dashboard-columns">
        <section className="panel">
          <div className="panel-heading">
            <h3>Upcoming bookings</h3>
            <Link href="/bookings" className="text-link">
              View all
            </Link>
          </div>
          {bookings
            ?.filter((b: any) => b.status === "confirmed")
            .slice(0, 3)
            .map((b: any) => (
              <Link className="list-row" href={`/bookings/${b.id}`} key={b.id}>
                <span className="date-tile">
                  {new Date(b.starts_at).getDate()}
                  <small>
                    {new Date(b.starts_at).toLocaleDateString("en", {
                      month: "short",
                    })}
                  </small>
                </span>
                <div>
                  <strong>{b.title}</strong>
                  <small>{b.organisation_name || "Personal request"}</small>
                  <small>
                    {date(b.starts_at)} · {b.county}
                  </small>
                </div>
                <ChevronRight size={18} />
              </Link>
            ))}
          {!bookings?.some((b: any) => b.status === "confirmed") && (
            <Empty
              title="Room for your next game"
              body="Confirmed bookings will appear here."
            />
          )}
        </section>
        <section className="panel">
          <div className="panel-heading">
            <h3>Latest updates</h3>
            <Link href="/notifications" className="text-link">
              View all
            </Link>
          </div>
          {notes?.slice(0, 4).map((n: any) => (
            <Link className="list-row" href={n.href} key={n.id}>
              <span className="round-icon">
                <Bell size={17} />
              </span>
              <div>
                <strong>{n.title}</strong>
                <small>{date(n.created_at)}</small>
              </div>
            </Link>
          ))}
          {!notes?.length && (
            <Empty
              title="You’re all caught up"
              body="Booking, message and account updates will appear here."
            />
          )}
        </section>
      </div>
    </>
  );
}
function MyJobs() {
  const { data, error, loading } = useData("/v1/jobs?mine=1");
  return (
    <>
      <PageTitle
        title="My cover requests"
        subtitle="Fixtures and longer-term roles, all in one place."
        action={
          <Link className="button" href="/post-job">
            <Plus size={18} />
            New request
          </Link>
        }
      />
      {error ? (
        <ErrorBox>{error}</ErrorBox>
      ) : loading ? (
        <Loading />
      ) : (
        <div className="jobs-grid two">
          {data?.map((j: any) => (
            <JobCard job={j} key={j.id} />
          ))}
        </div>
      )}
      {data?.length === 0 && (
        <Empty
          title="Start with your next fixture"
          body="Tell practitioners where and when you need support."
          action={
            <Link href="/post-job" className="button">
              Post a request
            </Link>
          }
        />
      )}
    </>
  );
}
function AuthPage({
  register = false,
  verify = false,
}: {
  register?: boolean;
  verify?: boolean;
}) {
  const { refresh, notify } = useApp(),
    router = useRouter();
  const [email, setEmail] = useState(""),
    [password, setPassword] = useState(""),
    [name, setName] = useState(""),
    [code, setCode] = useState(""),
    [pendingVerification, setPendingVerification] = useState(false),
    [profession, setProfession] = useState("Club organiser"),
    [error, setError] = useState(""),
    [busy, setBusy] = useState(false);
  const verifying = verify || pendingVerification;
  async function submit(e: React.FormEvent) {
    e.preventDefault();
    // Read the return URL only on submit so the form can be prerendered.
    const next = new URLSearchParams(window.location.search).get("next");
    setBusy(true);
    setError("");
    try {
      if (register && !verifying) {
        await api("/auth/register", "POST", {
          email,
          password,
          full_name: name,
          profession,
          county: "Dublin",
        });
        setPassword("");
        setPendingVerification(true);
        return;
      }
      if (verifying) await api("/auth/verify-email", "POST", { email, code });
      else await api("/auth/login", "POST", { email, password });
      await refresh();
      const account = await api("/v1/me");
      router.push(
        next && isInternalDestination(next)
          ? next
          : account.is_admin
            ? "/admin"
            : "/dashboard",
      );
    } catch (e: any) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="auth-layout">
      <div className="auth-story">
        <p className="eyebrow">GOOD CARE. GREAT GAMES.</p>
        <h1>
          Your next game.
          <br />
          Your next connection.
        </h1>
        <p>One place for the people who keep Irish sport moving.</p>
        <Image
          src="/images/pitch-hero.jpg"
          alt="Football pitch"
          fill
          sizes="50vw"
        />
      </div>
      <div className="auth-form-wrap">
        <form className="auth-form" onSubmit={submit}>
          <p className="eyebrow green-text">PITCHSIDE PHYSIO</p>
          <h1>
            {verifying
              ? "Check your email."
              : register
                ? "Join the sidelines."
                : "Welcome back."}
          </h1>
          <p>
            {verifying
              ? "Enter the six-digit code from your latest verification email."
              : register
                ? process.env.NEXT_PUBLIC_PITCHSIDE_HOSTED === "1"
                  ? "We’ll email you a six-digit code. Use test details and keep personal documents off this site."
                  : "Create your account and find your place in the game."
                : "Sign in to your Pitchside workspace."}
          </p>
          {error && <ErrorBox>{error}</ErrorBox>}
          {register && !verifying && (
            <>
              <Field label="Full name">
                <input
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  required
                  autoComplete="name"
                />
              </Field>
              <Field label="I’m joining as">
                <select
                  value={profession}
                  onChange={(e) => setProfession(e.target.value)}
                >
                  {[
                    "Club organiser",
                    "Physiotherapist",
                    "Athletic therapist",
                    "Physical therapist",
                    "Sports therapist",
                    "Other practitioner",
                    "Student",
                  ].map((x) => (
                    <option key={x}>{x}</option>
                  ))}
                </select>
              </Field>
            </>
          )}
          <Field label="Email address">
            <input
              type="email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              required
              autoComplete="email"
            />
          </Field>
          {verifying ? (
            <Field label="Verification code" hint="Expires after 30 minutes.">
              <input
                value={code}
                onChange={(e) =>
                  setCode(e.target.value.replace(/\D/g, "").slice(0, 6))
                }
                inputMode="numeric"
                autoComplete="one-time-code"
                pattern="[0-9]{6}"
                maxLength={6}
                required
              />
            </Field>
          ) : (
            <Field
              label="Password"
              hint={register ? "At least 12 characters." : ""}
            >
              <input
                type="password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                required
                minLength={register ? 12 : 1}
                autoComplete={register ? "new-password" : "current-password"}
              />
            </Field>
          )}
          <Button type="submit" className="full" disabled={busy}>
            {busy
              ? "Please wait…"
              : verifying
                ? "Verify email & continue"
                : register
                  ? "Create account"
                  : "Sign in"}
          </Button>
          {verifying && (
            <button
              type="button"
              className="text-link"
              disabled={busy}
              onClick={async () => {
                setBusy(true);
                setError("");
                try {
                  const r = await api("/auth/resend-verification", "POST", {
                    email,
                  });
                  notify(r.message);
                } catch (e: any) {
                  setError(e.message);
                } finally {
                  setBusy(false);
                }
              }}
            >
              Resend verification code
            </button>
          )}
          <p className="small">
            {register ? "Already have an account?" : "New to Pitchside?"}{" "}
            <Link
              className="text-link"
              href={register ? "/login" : "/register"}
            >
              {register ? "Sign in" : "Create an account"}
            </Link>
          </p>
          {!register && !verifying && (
            <button
              className="text-link"
              type="button"
              onClick={async () => {
                if (!email) {
                  setError("Enter your email first.");
                  return;
                }
                try {
                  const r = await api("/auth/password-reset", "POST", {
                    email,
                  });
                  notify(r.message);
                } catch (e: any) {
                  setError(e.message);
                }
              }}
            >
              Forgot password?
            </button>
          )}
          {!verifying && (
            <p>
              <Link className="text-link" href="/verify-email">
                Already have a verification code?
              </Link>
            </p>
          )}
        </form>
      </div>
    </div>
  );
}
function VenueFields({
  venue,
  county,
  value,
  onVenue,
  onPoint,
  disabled,
  onSearching,
}: {
  venue: string;
  county: string;
  value: MapPoint | null;
  onVenue: (value: string) => void;
  onPoint: (point: MapPoint | null) => void;
  disabled?: boolean;
  onSearching?: (busy: boolean) => void;
}) {
  const search = useVenueSearch(api, onPoint);
  useEffect(() => {
    onSearching?.(search.busy);
  }, [onSearching, search.busy]);
  const canSearch = !disabled && !search.busy && venue.trim().length >= 3;
  return (
    <div className="venue-fields">
      <div className="venue-query">
        <Field label="Venue, Eircode or address">
          <input
            value={venue}
            required
            maxLength={180}
            disabled={disabled}
            placeholder="e.g. Aviva Stadium, Lansdowne Road"
            onChange={(e) => {
              search.reset();
              onVenue(e.target.value);
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                if (canSearch) void search.search(venue, county);
              }
            }}
          />
        </Field>
        <Button
          className="secondary"
          disabled={!canSearch}
          onClick={() => search.search(venue, county)}
        >
          <Search size={17} />
          {search.busy ? "Searching…" : "Find venue"}
        </Button>
      </div>
      <p className="small muted">
        Search with Photon to add a pin to your listing. Check the pin before
        posting. ©{" "}
        <a
          href="https://www.openstreetmap.org/copyright"
          target="_blank"
          rel="noreferrer"
        >
          OpenStreetMap contributors
        </a>
      </p>
      <div role="status">
        {search.message && <p className="notice">{search.message}</p>}
      </div>
      {search.matches.length > 1 && (
        <Field label="Matching venues">
          <select
            value={search.matches.findIndex(
              (m) =>
                m.latitude === value?.latitude &&
                m.longitude === value?.longitude,
            )}
            onChange={(e) =>
              search.choose(search.matches[Number(e.target.value)])
            }
          >
            {search.matches.map((m, i) => (
              <option key={m.label} value={i}>
                {m.label}
              </option>
            ))}
          </select>
        </Field>
      )}
      <MapPointPicker
        key={search.message}
        initiallyOpen={search.matches.length > 0}
        value={value}
        onChange={(point) => {
          search.reset();
          onPoint(point);
        }}
        disabled={disabled || search.busy}
      />
    </div>
  );
}
function EditJob({ id }: { id: string }) {
  const { data: j, error } = useData(`/v1/jobs/${id}`),
    router = useRouter(),
    { notify } = useApp();
  const [title, setTitle] = useState<string | null>(null),
    [venue, setVenue] = useState<string | null>(null),
    [description, setDescription] = useState<string | null>(null);
  const [point, setPoint] = useState<MapPoint | null | undefined>(undefined);
  const [finish, setFinish] = useState("");
  const [searching, setSearching] = useState(false);
  if (error) return <ErrorBox>{error}</ErrorBox>;
  if (!j) return <Loading />;
  return (
    <div className="container section narrow">
      <PageTitle
        title="Update your opportunity"
        subtitle="Existing fixture quotes will need reconfirmation after material changes."
      />
      <form
        className="panel padded"
        onSubmit={async (e) => {
          e.preventDefault();
          try {
            await api(`/v1/jobs/${id}`, "PATCH", {
              title: title ?? j.title,
              venue: venue ?? j.venue,
              venue_latitude:
                (point === undefined ? venuePoint(j) : point)?.latitude ?? null,
              venue_longitude:
                (point === undefined ? venuePoint(j) : point)?.longitude ??
                null,
              description: description ?? j.description,
              ...(j.end_estimated && finish
                ? { ends_at: irelandToUTC(finish) }
                : {}),
            });
            notify(
              "Opportunity updated; affected practitioners will be notified.",
            );
            router.push(`/jobs/${id}`);
          } catch (e: any) {
            notify(e.message);
          }
        }}
      >
        <Field label="Title">
          <input
            value={title ?? j.title}
            onChange={(e) => setTitle(e.target.value)}
            required
          />
        </Field>
        <VenueFields
          venue={venue ?? j.venue}
          county={j.county}
          value={point === undefined ? venuePoint(j) : point}
          onVenue={(text) => {
            setVenue(text);
            setPoint(null);
          }}
          onPoint={setPoint}
          onSearching={setSearching}
        />
        {j.end_estimated && (
          <Field
            label="Confirm cover end (optional, Ireland time)"
            hint={`Leave blank to keep the estimated finish of ${date(j.ends_at)} at ${time(j.ends_at)}.`}
          >
            <input
              type="datetime-local"
              value={finish}
              onChange={(e) => setFinish(e.target.value)}
            />
          </Field>
        )}
        <Field label="Description (optional)">
          <textarea
            rows={6}
            value={description ?? j.description}
            onChange={(e) => setDescription(e.target.value)}
            maxLength={5000}
          />
        </Field>
        <Button type="submit" disabled={searching}>
          Save changes & request reconfirmation
        </Button>
      </form>
    </div>
  );
}
function JobDetail({ id }: { id: string }) {
  const { me, notify } = useApp(),
    router = useRouter();
  const { data: j, error, loading, reload } = useData(`/v1/jobs/${id}`);
  const {
    data: quotes,
    error: quotesError,
    reload: reloadQuotes,
  } = useData(
    j?.is_owner && j?.cover_type === "fixture" ? `/v1/jobs/${id}/quotes` : null,
  );
  const {
    data: apps,
    error: appsError,
    reload: reloadApps,
  } = useData(
    j?.is_owner && j?.cover_type !== "fixture"
      ? `/v1/jobs/${id}/applications`
      : null,
  );
  const foreground = usePageForeground();
  useEffect(() => {
    if (!foreground || !me?.id) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    const refresh = async () => {
      await Promise.all([reload(), reloadQuotes(), reloadApps()]);
      if (!stopped) timer = setTimeout(refresh, 15_000);
    };
    void refresh();
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [foreground, me?.id, reload, reloadQuotes, reloadApps]);
  const [amount, setAmount] = useState(""),
    [rates, setRates] = useState(""),
    [availability, setAvailability] = useState(""),
    [message, setMessage] = useState(""),
    [consent, setConsent] = useState(false),
    [actionError, setActionError] = useState(""),
    [busy, setBusy] = useState(false);
  async function action(fn: () => Promise<any>) {
    setBusy(true);
    setActionError("");
    try {
      await fn();
      await reload();
    } catch (e: any) {
      setActionError(e.message);
    } finally {
      setBusy(false);
    }
  }
  if (loading) return <Loading />;
  if (error || !j)
    return (
      <div className="container section">
        <ErrorBox>{error}</ErrorBox>
      </div>
    );
  const fixture = j.cover_type === "fixture";
  return (
    <main className="container detail-page">
      <Link href="/jobs" className="back-link">
        <ChevronLeft size={17} />
        All opportunities
      </Link>
      <div className="detail-layout">
        <div>
          <div className="detail-heading">
            <div className="row gap">
              <Badge>{j.sport}</Badge>
              <Badge tone="neutral">{label(j.cover_type)}</Badge>
              <Badge tone={j.status === "open" ? "green" : "amber"}>
                {j.removed_at ? "Removed by admin" : label(j.status)}
              </Badge>
            </div>
            <h1>{j.title}</h1>
            <p>
              {j.organisation_name || "Independent requester"} · {j.county}
            </p>
          </div>
          {j.removed_at && (
            <p className="notice">
              This advertisement has been removed. {j.removal_reason}
            </p>
          )}
          <div className="detail-facts">
            <div>
              <CalendarDays />
              <span>
                Date<strong>{date(j.starts_at)}</strong>
              </span>
            </div>
            <div>
              <Clock />
              <span>
                Cover hours
                <strong>
                  {time(j.starts_at)} – {scheduleTime(j.ends_at, j.starts_at)}
                  {j.end_estimated && " (estimated end)"}
                </strong>
              </span>
            </div>
            <div>
              <MapPin />
              <span>
                Location<strong>{j.venue}</strong>
              </span>
            </div>
            <div>
              <Users />
              <span>
                Practitioner<strong>{j.profession}</strong>
              </span>
            </div>
          </div>
          <section className="detail-section">
            <MapPointPicker
              readOnly
              label="Venue location"
              value={venuePoint(j)}
            />
          </section>
          <section className="detail-section">
            <h2>About the opportunity</h2>
            {j.description && <p className="preserve">{j.description}</p>}
            <h3>What you’ll be doing</h3>
            <ul className="check-list">
              {j.duties.map((d: string) => (
                <li key={d}>
                  <CheckCircle2 size={18} />
                  {d}
                </li>
              ))}
            </ul>
            <h3>Good to know</h3>
            <p>
              Arrive by {scheduleTime(j.arrival_at, j.starts_at)} (Ireland
              time). {j.equipment}.
            </p>
            {!fixture && (
              <p>
                {j.commitment}. Rates, contracts and wages are agreed directly
                with the advertiser.
              </p>
            )}
          </section>
          {j.is_owner && fixture && j.organisation_id && (
            <PayerAssignment
              key={`${j.id}:${j.version}`}
              jobId={j.id}
              request={api}
            />
          )}
          {j.is_owner && (
            <section className="panel quote-panel">
              <div className="panel-heading">
                <h2>{fixture ? "Compare your quotes" : "Your applicants"}</h2>
                <div className="row gap">
                  <Badge tone="neutral">
                    {fixture ? quotes?.length || 0 : apps?.length || 0} received
                  </Badge>
                  <Button
                    className="secondary small-button"
                    disabled={busy}
                    onClick={() =>
                      action(() => Promise.all([reloadQuotes(), reloadApps()]))
                    }
                  >
                    {busy
                      ? "Refreshing…"
                      : fixture
                        ? "Refresh quotes"
                        : "Refresh applicants"}
                  </Button>
                </div>
              </div>
              {(quotesError || appsError) && (
                <ErrorBox>{quotesError || appsError}</ErrorBox>
              )}
              {fixture ? (
                <>
                  <p className="info-inline">
                    <LockKeyhole size={18} />
                    Names and contact details stay private until a selected
                    booking is paid.
                  </p>
                  {quotes?.map((q: any) => (
                    <article className="quote-card" key={q.id}>
                      <div className="row between">
                        <div className="row gap">
                          <span className="avatar">
                            <UserRound />
                          </span>
                          <div>
                            <h3>{q.label}</h3>
                            <p>
                              {q.profession} · {q.experience_years} years’
                              experience
                            </p>
                          </div>
                        </div>
                        <strong className="quote-price">
                          {money(q.amount)}
                        </strong>
                      </div>
                      <div className="row wrap gap">
                        {q.badges?.map((b: any) => (
                          <Badge key={b.kind}>
                            <ShieldCheck size={13} />
                            {label(b.kind)}
                          </Badge>
                        ))}
                        <Badge tone="neutral">
                          {q.rating
                            ? `${q.rating} / 5 (${q.review_count} reviews)`
                            : "No published reviews"}
                        </Badge>
                      </div>
                      <div className="row between">
                        <span className="small muted">{label(q.status)}</span>
                        <div className="row gap">
                          <Button
                            className="secondary small-button"
                            onClick={() =>
                              action(async () => {
                                const c = await api(
                                  `/v1/jobs/${id}/conversation`,
                                  "POST",
                                  { candidate_id: q.id },
                                );
                                router.push(`/messages?thread=${c.id}`);
                              })
                            }
                          >
                            Message
                          </Button>
                          {q.status === "pending" && j.status === "open" && (
                            <Button
                              disabled={busy}
                              className="small-button"
                              onClick={() =>
                                action(async () => {
                                  const b = await api(
                                    `/v1/quotes/${q.id}/select`,
                                    "POST",
                                    { version: q.version },
                                  );
                                  router.push(`/bookings/${b.id}`);
                                })
                              }
                            >
                              Select quote
                            </Button>
                          )}
                        </div>
                      </div>
                    </article>
                  ))}
                  {!quotes?.length && (
                    <Empty
                      title="Your quotes will appear here"
                      body="Eligible practitioners can review your request and send their own rates."
                    />
                  )}
                </>
              ) : (
                apps?.map((a: any) => (
                  <article className="quote-card" key={a.id}>
                    <ProfilePhoto
                      request={api}
                      path={`/v1/jobs/${id}/applications/${a.id}/photo`}
                    />
                    <h3>{a.profile.name}</h3>
                    <RecognitionBadgeList items={a.profile.recognition} />
                    <p>
                      {a.profile.profession} · {a.rates}
                    </p>
                    <p>{a.availability}</p>
                    <p>{a.message}</p>
                    <div className="row gap wrap">
                      <Badge>{a.status}</Badge>
                      <Button
                        className="small-button secondary"
                        onClick={() =>
                          action(async () => {
                            const c = await api(
                              `/v1/jobs/${id}/conversation`,
                              "POST",
                              { candidate_id: a.id },
                            );
                            router.push(`/messages?thread=${c.id}`);
                          })
                        }
                      >
                        Contact applicant
                      </Button>
                      {a.status === "submitted" &&
                        !j.removed_at &&
                        ["open", "closed", "expired"].includes(j.status) && (
                          <Button
                            className="small-button"
                            onClick={() =>
                              action(async () => {
                                await api(
                                  `/v1/applications/${a.id}/status`,
                                  "POST",
                                  { status: "shortlisted" },
                                );
                                await reloadApps();
                              })
                            }
                          >
                            Shortlist
                          </Button>
                        )}
                      {["submitted", "shortlisted"].includes(a.status) &&
                        !j.removed_at &&
                        ["open", "closed", "expired"].includes(j.status) && (
                          <Button
                            className="small-button secondary"
                            onClick={() =>
                              action(async () => {
                                await api(
                                  `/v1/applications/${a.id}/status`,
                                  "POST",
                                  { status: "unsuccessful" },
                                );
                                await reloadApps();
                              })
                            }
                          >
                            Mark unsuccessful
                          </Button>
                        )}
                    </div>
                  </article>
                ))
              )}
            </section>
          )}
        </div>
        <aside className="booking-sidebar">
          <div className="panel booking-panel">
            <p className="eyebrow green-text">
              {fixture ? "MATCH-DAY COVER" : "CLUB OPPORTUNITY"}
            </p>
            <h2>{j.budget ? money(j.budget) : "Set your terms"}</h2>
            <p className="muted">
              {fixture
                ? "Indicative budget · your quote, your rate"
                : "Rates agreed directly with the club"}
            </p>
            <hr />
            {actionError && <ErrorBox>{actionError}</ErrorBox>}
            {j.my_application && (
              <p>
                Application: {j.my_application.status}.{" "}
                <Link className="text-link" href="/applications">
                  Manage my applications
                </Link>
              </p>
            )}
            <AdvertPeriod
              key={`${j.id}:${j.advert_cycle}`}
              job={j}
              request={api}
              action={action}
              busy={busy}
            />
            {j.is_owner ? (
              <>
                <h3>Your request</h3>
                {j.can_reopen_fixture && (
                  <>
                    <p>
                      Reopen to invite fresh quotes. Previous quotes need to be
                      reconfirmed.
                    </p>
                    <Button
                      className="full"
                      disabled={busy}
                      onClick={() =>
                        action(async () => {
                          await api(`/v1/jobs/${id}/reopen`, "POST", {
                            expected_version: j.version,
                          });
                          await reloadQuotes();
                          notify(
                            "Request reopened. Eligible practitioners can quote again.",
                          );
                        })
                      }
                    >
                      Reopen cover request
                    </Button>
                  </>
                )}
                {!fixture &&
                  !j.removed_at &&
                  ["open", "closed", "expired"].includes(j.status) && (
                    <Button
                      className="full"
                      disabled={busy}
                      onClick={() =>
                        action(async () => {
                          await api(`/v1/jobs/${id}/fill`, "POST", {});
                          notify(
                            "Role marked filled. No contract or wage payment is created by this action.",
                          );
                        })
                      }
                    >
                      Mark role as filled
                    </Button>
                  )}
                {j.status === "open" && (
                  <Link className="text-link" href={`/edit-job/${id}`}>
                    Edit opportunity
                  </Link>
                )}
                <p>Review candidates and coordinate your cover from here.</p>
                {j.status === "open" && (
                  <Button
                    className="secondary full"
                    onClick={() =>
                      action(async () => {
                        await api(`/v1/jobs/${id}/close`, "POST", {
                          expected_version: j.version,
                        });
                        notify("Opportunity closed.");
                      })
                    }
                  >
                    Close opportunity
                  </Button>
                )}
              </>
            ) : !me ? (
              <>
                <p>Sign in to quote, apply or save this opportunity.</p>
                <Link href={`/login?next=/jobs/${id}`} className="button full">
                  Sign in to continue
                </Link>
              </>
            ) : !j.eligible ? (
              <>
                <ShieldCheck className="green-text" />
                <h3>Complete your verification</h3>
                <p>
                  You’ll need approved qualifications and insurance valid for
                  the cover dates.
                </p>
                <Link className="button full" href="/profile">
                  Manage credentials
                </Link>
              </>
            ) : j.status !== "open" ? (
              <p>This opportunity is {label(j.status)}.</p>
            ) : fixture ? (
              <>
                <h3>{j.my_quote ? "Your quote" : "Send your quote"}</h3>
                {j.my_quote && (
                  <p>
                    Current quote: <strong>{money(j.my_quote.amount)}</strong> ·{" "}
                    {label(j.my_quote.status)}
                  </p>
                )}
                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    void action(async () => {
                      await api(`/v1/jobs/${id}/quotes`, "POST", {
                        amount: Math.round(Number(amount) * 100),
                      });
                      await reloadQuotes();
                      notify(
                        "Quote sent. The requester will receive an update.",
                      );
                    });
                  }}
                >
                  <Field label="Your total fee (€)">
                    <input
                      type="number"
                      min="1"
                      step="0.01"
                      required
                      value={amount}
                      onChange={(e) => setAmount(e.target.value)}
                      placeholder="180"
                    />
                  </Field>
                  {me.minimum_fee > 0 && (
                    <p className="small muted">
                      {minimumFeeHint(me.minimum_fee)}
                    </p>
                  )}
                  <Button type="submit" disabled={busy} className="full">
                    {j.my_quote ? "Update quote" : "Send quote"}
                  </Button>
                </form>
                <p className="small muted">
                  Your identity stays private until you are selected and the
                  booking is paid.
                </p>
                {j.my_quote && (
                  <Button
                    className="secondary full"
                    onClick={() =>
                      action(async () => {
                        const c = await api(
                          `/v1/jobs/${id}/conversation`,
                          "POST",
                          {},
                        );
                        router.push(`/messages?thread=${c.id}`);
                      })
                    }
                  >
                    Ask a question
                  </Button>
                )}
              </>
            ) : j.my_application &&
              !["submitted", "shortlisted"].includes(
                j.my_application.status,
              ) ? (
              <p>This application has a final outcome.</p>
            ) : new Date(j.application_deadline) <= new Date() ? (
              <p>Applications have closed.</p>
            ) : (
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  void action(async () => {
                    await api(`/v1/jobs/${id}/apply`, "POST", {
                      rates,
                      availability,
                      message,
                      consent,
                    });
                    notify("Application sent to the club.");
                  });
                }}
              >
                <h3>
                  {j.my_application
                    ? "Update your application"
                    : "Apply for this role"}
                </h3>
                <Field label="Your rates">
                  <input
                    value={rates}
                    required
                    onChange={(e) => setRates(e.target.value)}
                    placeholder="e.g. €55 per hour"
                  />
                </Field>
                <Field label="Availability">
                  <textarea
                    value={availability}
                    required
                    onChange={(e) => setAvailability(e.target.value)}
                    placeholder="Days and hours that suit you"
                  />
                </Field>
                <Field label="Introduction">
                  <textarea
                    value={message}
                    onChange={(e) => setMessage(e.target.value)}
                  />
                </Field>
                <label className="check-label">
                  <input
                    type="checkbox"
                    checked={consent}
                    onChange={(e) => setConsent(e.target.checked)}
                    required
                  />
                  Share my name and professional profile with this advertiser.
                </label>
                <Button type="submit" disabled={busy} className="full">
                  Send application
                </Button>
              </form>
            )}
          </div>
          <div className="trust-note">
            <ShieldCheck size={25} />
            <div>
              <strong>Built around trust</strong>
              <p>
                Credential review, clear booking steps and secure conversations.
              </p>
            </div>
          </div>
        </aside>
      </div>
    </main>
  );
}
function PostJob() {
  const { data: pricing } = useData("/v1/marketplace-policy");
  const router = useRouter();
  const replacementId = useSearchParams().get("replacement");
  const { data: replacement, error: replacementError } = useData(
    replacementId ? `/v1/bookings/${replacementId}/replacement-context` : null,
  );
  const [requestKey] = useState(() => crypto.randomUUID());
  const [ack, setAck] = useState<Record<string, boolean>>({});
  const [teamName, setTeamName] = useState("");
  const [teamCounty, setTeamCounty] = useState("Dublin");
  const [searching, setSearching] = useState(false);
  const {
    data: contexts,
    error: contextError,
    reload: reloadTeams,
  } = useData("/v1/organisations/contexts");
  const [step, setStep] = useState(0),
    [error, setError] = useState(""),
    [busy, setBusy] = useState(false);
  const [v, setV] = useState<any>({
    organisation_id: "",
    cover_type: "fixture",
    title: "",
    sport: "Rugby",
    county: "Dublin",
    venue: "",
    ...defaultCoverTimes,
    application_cutoff: "",
    profession: "Physiotherapist",
    description: "",
    duties: ["Pitchside first aid"],
    equipment: "Practitioner brings equipment",
    budget: "",
    commitment: "",
    contact_name: "",
    contact_phone: "",
  });
  useEffect(() => {
    if (replacement?.template)
      setV((old: any) => ({
        ...old,
        ...replacementFormValues(replacement.template),
      }));
  }, [replacement]);
  const set = (k: string, value: any) =>
    setV({
      ...v,
      [k]: value,
      ...(["venue", "county"].includes(k)
        ? { venue_latitude: null, venue_longitude: null }
        : {}),
    });
  const preview = coverPreview(v, replacement?.template);
  const newTeam = step === 0 && v.organisation_id === "new-team";
  async function advance() {
    if (!validStep()) return;
    if (newTeam) {
      if (teamName.trim().length < 3) {
        setError("Enter a team name of at least 3 characters.");
        return;
      }
      setBusy(true);
      try {
        const { id } = await api("/v1/organisations", "POST", {
          name: teamName.trim(),
          county: teamCounty,
        });
        setV((old: any) => ({
          ...old,
          organisation_id: id,
          organisation_label: teamName.trim(),
          county: replacementId || old.venue ? old.county : teamCounty,
        }));
        setTeamName("");
        await reloadTeams();
      } catch (e: any) {
        setError(e.message);
        return;
      } finally {
        setBusy(false);
      }
    }
    setStep(step + 1);
  }
  const steps = [
    "Cover type",
    "Sport & event",
    "When & where",
    "Requirements",
    "Budget & contact",
    "Review",
  ];
  function validStep() {
    const required = [
      ["organisation_id"],
      ["title"],
      ["venue", "date", "start"],
      [],
      ["contact_name"],
      [],
    ][step];
    if (step === 2 && !replacementId) {
      if (preview.error || v.venue.trim().length < 3) {
        setError(preview.error || "Enter a venue, Eircode or address.");
        return false;
      }
      if (Date.parse(coverSchedule(v).arrival_at) <= Date.now()) {
        setError("Choose a future arrival time.");
        return false;
      }
    }
    if (required.some((k) => !String(v[k]).trim())) {
      setError("Please complete the required fields.");
      return false;
    }
    setError("");
    return true;
  }
  async function submit() {
    setBusy(true);
    setError("");
    try {
      if (replacementId && !replacement)
        throw new Error(
          "Load the original booking before posting replacement cover.",
        );
      if (
        replacementId &&
        !Object.keys(replacementAcknowledgements).every((k) => ack[k])
      )
        throw new Error(
          "Confirm replacement authority, payment responsibility and original-booking review.",
        );
      const payload = {
        ...v,
        organisation_id:
          v.organisation_id === "personal" ? null : v.organisation_id,
        requested_application_deadline:
          v.cover_type !== "fixture" && v.application_cutoff
            ? irelandToUTC(v.application_cutoff)
            : null,
        ...(!replacementId && coverSchedule(v)),
        budget: v.budget ? Math.round(Number(v.budget) * 100) : null,
        payment_basis:
          v.cover_type === "fixture" ? "Per fixture" : "Agreed directly",
      };
      if (replacementId) {
        Object.assign(payload, {
          starts_at: replacement.template.starts_at,
          ends_at: replacement.template.ends_at,
          arrival_at: replacement.template.arrival_at,
          replacement: replacementDetails(replacement, requestKey, ack),
        });
      }
      const j = await api("/v1/jobs", "POST", payload);
      router.push(`/jobs/${j.id}`);
    } catch (e: any) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
      <PageTitle
        title="Let’s get your sidelines covered."
        subtitle="A few details now. The right support on match day."
      />
      {replacementId && (
        <p className="notice">
          Replacement cover uses this same six-step form. Keep the original
          fixture time and location. You are responsible for this new request;
          original settlement is reviewed separately.
          {replacement?.template && (
            <>
              <br />
              Arrival: {date(replacement.template.arrival_at)}{" "}
              {time(replacement.template.arrival_at)} · Start:{" "}
              {date(replacement.template.starts_at)}{" "}
              {time(replacement.template.starts_at)} · End:{" "}
              {date(replacement.template.ends_at)}{" "}
              {time(replacement.template.ends_at)}
              {replacement.template.end_estimated && " (estimated end)"}{" "}
              (Ireland time)
            </>
          )}
        </p>
      )}
      {replacementError && <ErrorBox>{replacementError}</ErrorBox>}
      {replacement?.requests?.some((r: any) => r.status !== "withdrawn") && (
        <p className="notice">
          An active replacement already exists.{" "}
          <Link href={`/bookings/${replacementId}`}>
            Manage the linked request
          </Link>
          .
        </p>
      )}
      <div className="wizard">
        <aside className="wizard-steps">
          {steps.map((s, i) => (
            <div
              className={i === step ? "active" : i < step ? "done" : ""}
              key={s}
            >
              <span>{i < step ? <Check size={16} /> : i + 1}</span>
              {s}
            </div>
          ))}
        </aside>
        <section className="panel wizard-panel">
          <p className="eyebrow green-text">STEP {step + 1} OF 6</p>
          <h2>{steps[step]}</h2>
          {error && <ErrorBox>{error}</ErrorBox>}
          {step === 0 && (
            <>
              <Field label="Who are you posting for?">
                <select
                  value={v.organisation_id}
                  disabled={busy}
                  onChange={(e) =>
                    setV({
                      ...v,
                      organisation_id: e.target.value,
                      organisation_label: "",
                    })
                  }
                >
                  <option value="">Choose yourself or a team</option>
                  <option value="personal">Myself — personal request</option>
                  <option value="new-team">A team — create a new team</option>
                  {contexts?.map((o: any) => (
                    <option key={o.id} value={o.id} disabled={!o.can_post}>
                      {o.name} · {o.role}
                      {!o.can_post ? " (cannot post)" : ""}
                    </option>
                  ))}
                </select>
              </Field>
              {newTeam && (
                <>
                  <div className="form-grid">
                    <Field label="Team name">
                      <input
                        value={teamName}
                        maxLength={160}
                        disabled={busy}
                        onChange={(e) => setTeamName(e.target.value)}
                        placeholder="Club or team name"
                      />
                    </Field>
                    <Field label="Team county">
                      <select
                        value={teamCounty}
                        disabled={busy}
                        onChange={(e) => setTeamCounty(e.target.value)}
                      >
                        {counties.map((c) => (
                          <option key={c}>{c}</option>
                        ))}
                      </select>
                    </Field>
                  </div>
                  <p className="notice">
                    Continuing creates a team in Club &amp; team with you as
                    owner. You can use it again for future requests.
                  </p>
                </>
              )}
              {contextError && <ErrorBox>{contextError}</ErrorBox>}
              <p className="small muted">
                You’ll be responsible for payment and confirming that cover was
                provided.
              </p>
              <p>What kind of support are you looking for?</p>
              {[
                [
                  "fixture",
                  "A single fixture",
                  "Receive anonymous quotes, choose your practitioner and confirm a booking.",
                ],
                [
                  "seasonal",
                  "A season of support",
                  "Advertise a longer-term role and receive named applications.",
                ],
                [
                  "yearly",
                  "A yearly role",
                  "Build a lasting club relationship. Agree contracts and wages directly.",
                ],
              ].map(([id, t, d]) => (
                <button
                  className={
                    "choice-card " + (v.cover_type === id ? "selected" : "")
                  }
                  key={id}
                  disabled={busy || (!!replacementId && id !== "fixture")}
                  onClick={() => set("cover_type", id)}
                >
                  <span className="radio-dot" />
                  <div>
                    <strong>{t}</strong>
                    <p>{d}</p>
                  </div>
                </button>
              ))}
            </>
          )}
          {step === 1 && (
            <>
              <Field label="Opportunity title">
                <input
                  value={v.title}
                  onChange={(e) => set("title", e.target.value)}
                  placeholder="e.g. Senior rugby match-day cover"
                  maxLength={160}
                />
              </Field>
              <Field label="Sport">
                <select
                  disabled={!!replacementId}
                  value={v.sport}
                  onChange={(e) => set("sport", e.target.value)}
                >
                  {sports.map((s) => (
                    <option key={s}>{s}</option>
                  ))}
                </select>
              </Field>
              {v.cover_type !== "fixture" && (
                <Field label="Commitment">
                  <input
                    value={v.commitment}
                    onChange={(e) => set("commitment", e.target.value)}
                    placeholder="e.g. Two training evenings and Saturday fixtures"
                  />
                </Field>
              )}
            </>
          )}
          {step === 2 && (
            <>
              {replacementId ? (
                <p>
                  {v.venue}, {v.county} · Original fixture times and venue are
                  fixed.
                </p>
              ) : (
                <>
                  <div className="form-grid cover-times">
                    <Field label="Date">
                      <input
                        type="date"
                        min={new Date().toLocaleDateString("sv-SE", {
                          timeZone: "Europe/Dublin",
                        })}
                        value={v.date}
                        onChange={(e) => set("date", e.target.value)}
                      />
                    </Field>
                    <Field
                      label={
                        v.cover_type === "fixture"
                          ? "Match start time"
                          : "Start time"
                      }
                    >
                      <input
                        type="time"
                        value={v.start}
                        onChange={(e) => set("start", e.target.value)}
                      />
                    </Field>
                    <Field label="Arrive before the start">
                      <select
                        value={v.lead}
                        onChange={(e) => set("lead", e.target.value)}
                      >
                        {arrivalOptions.map(([id, name]) => (
                          <option value={id} key={id}>
                            {name}
                          </option>
                        ))}
                      </select>
                    </Field>
                    {v.lead === "custom" && (
                      <Field label="Minutes before the start">
                        <input
                          type="number"
                          inputMode="numeric"
                          min={1}
                          max={1440}
                          placeholder="e.g. 75"
                          value={v.customMinutes}
                          onChange={(e) => set("customMinutes", e.target.value)}
                        />
                      </Field>
                    )}
                    <Field label="Cover end time (optional)">
                      <input
                        type="time"
                        value={v.end}
                        onChange={(e) => set("end", e.target.value)}
                      />
                    </Field>
                  </div>
                  <div className="cover-arrival" role="status">
                    <Clock size={20} />
                    <div>
                      <strong>
                        {preview.arrival
                          ? "Arrive by " + preview.arrival
                          : v.date && v.start
                            ? preview.error
                            : "Choose a date and start time to see the arrival time."}
                      </strong>
                      {!v.end && (
                        <div className="small">
                          {preview.end && "Estimated end " + preview.end + ". "}
                          Without an end time, the calendar reserves three hours
                          from the start.
                        </div>
                      )}
                    </div>
                  </div>
                  <Field label="County">
                    <select
                      value={v.county}
                      onChange={(e) => set("county", e.target.value)}
                    >
                      {counties.map((s) => (
                        <option key={s}>{s}</option>
                      ))}
                    </select>
                  </Field>
                  <VenueFields
                    key={v.county}
                    county={v.county}
                    venue={v.venue}
                    value={venuePoint(v)}
                    onSearching={setSearching}
                    onVenue={(text) => set("venue", text)}
                    onPoint={(p) =>
                      setV((old: any) => ({
                        ...old,
                        venue_latitude: p?.latitude ?? null,
                        venue_longitude: p?.longitude ?? null,
                      }))
                    }
                  />
                </>
              )}
              {v.cover_type !== "fixture" && (
                <Field label="Application cutoff (optional, Ireland time)">
                  <input
                    type="datetime-local"
                    value={v.application_cutoff}
                    onChange={(e) => set("application_cutoff", e.target.value)}
                  />
                </Field>
              )}
              <p className="notice">
                All dates and times are in Ireland time (Europe/Dublin),
                including daylight saving. Your device timezone does not change
                the booking time.
              </p>
            </>
          )}
          {step === 3 && (
            <>
              <Field label="Practitioner required">
                <select
                  value={v.profession}
                  onChange={(e) => set("profession", e.target.value)}
                >
                  {[
                    "Physiotherapist",
                    "Athletic therapist",
                    "Physical therapist",
                    "Sports therapist",
                    "Any eligible practitioner",
                  ].map((s) => (
                    <option key={s}>{s}</option>
                  ))}
                </select>
              </Field>
              <Field label="Describe the cover you need (optional)">
                <textarea
                  rows={5}
                  maxLength={5000}
                  value={v.description}
                  onChange={(e) => set("description", e.target.value)}
                  placeholder="Tell practitioners about the team, event and responsibilities. Do not include private contact or medical details."
                />
              </Field>
              <div className="field">
                <span>Responsibilities</span>
                {responsibilities.map((d) => (
                  <label className="check-label" key={d}>
                    <input
                      type="checkbox"
                      checked={v.duties.includes(d)}
                      onChange={(e) =>
                        set(
                          "duties",
                          e.target.checked
                            ? [...v.duties, d]
                            : v.duties.filter((x: string) => x !== d),
                        )
                      }
                    />
                    {d}
                  </label>
                ))}
              </div>
              <Field label="Equipment">
                <select
                  value={v.equipment}
                  onChange={(e) => set("equipment", e.target.value)}
                >
                  <option>Practitioner brings equipment</option>
                  <option>Club provides equipment</option>
                  <option>To be agreed in messages</option>
                </select>
              </Field>
            </>
          )}
          {step === 4 && (
            <>
              <Field
                label="Indicative budget (€)"
                hint="Optional. Practitioners set their own quotes."
              >
                <input
                  type="number"
                  min="0"
                  value={v.budget}
                  onChange={(e) => set("budget", e.target.value)}
                />
              </Field>
              <Field label="Contact name">
                <input
                  value={v.contact_name}
                  onChange={(e) => set("contact_name", e.target.value)}
                />
              </Field>
              <Field label="Contact phone">
                <input
                  type="tel"
                  value={v.contact_phone}
                  onChange={(e) => set("contact_phone", e.target.value)}
                />
              </Field>
              <p className="notice">
                You will be the payer and booking completer. Contact details
                remain private until a fixture booking is paid.
              </p>
            </>
          )}
          {step === 5 && (
            <>
              <h3>{v.title}</h3>
              <dl className="summary-list">
                <dt>Posting for</dt>
                <dd>
                  {v.organisation_id === "personal"
                    ? "Myself — personal request"
                    : contexts?.find((o: any) => o.id === v.organisation_id)
                        ?.name ||
                      v.organisation_label ||
                      "Selected team unavailable — refresh before posting"}
                </dd>
                <dt>Cover</dt>
                <dd>
                  {label(v.cover_type)} · {v.sport}
                </dd>
                <dt>Location</dt>
                <dd>
                  {v.venue}, {v.county}
                </dd>
                <dt>Date & time</dt>
                <dd>
                  {v.date} · {v.start}–{preview.end}
                  {preview.estimated && " (estimated end)"}
                </dd>
                <dt>Arrive by</dt>
                <dd>{preview.arrival} (Ireland time)</dd>
                {v.duties.length > 0 && (
                  <>
                    <dt>Responsibilities</dt>
                    <dd>{v.duties.join(", ")}</dd>
                  </>
                )}
                <dt>Practitioner</dt>
                <dd>{v.profession}</dd>
                <dt>Budget</dt>
                <dd>{v.budget ? `€${v.budget}` : "Open to quotes"}</dd>
              </dl>
              {v.description && <p>{v.description}</p>}
              {replacementId && (
                <div className="stack">
                  {Object.entries(replacementAcknowledgements).map(
                    ([key, text]) => (
                      <label className="check-label" key={key}>
                        <input
                          type="checkbox"
                          checked={!!ack[key]}
                          onChange={(e) =>
                            setAck({ ...ack, [key]: e.target.checked })
                          }
                        />
                        {text}
                      </label>
                    ),
                  )}
                </div>
              )}
              <p className="notice">
                {v.cover_type === "fixture"
                  ? pricing
                    ? `Posting is free. A provisional ${money(pricing.fixturePlatformFeeMinor)} platform fee is added when confirming a selected quote.`
                    : "Current booking pricing is loading; the final total is shown before payment."
                  : pricing
                    ? `Provisional advert price: ${money(pricing.advertPriceMinor)} for ${pricing.advertDurationDays} days. Test payments only.`
                    : "Current advert pricing is loading; the final total is shown before payment."}{" "}
                This test workspace does not charge money.
              </p>
            </>
          )}
          <div className="wizard-actions">
            <Button
              className="secondary"
              disabled={step === 0 || busy || searching}
              onClick={() => setStep(step - 1)}
            >
              Back
            </Button>
            {step < 5 ? (
              <Button
                disabled={
                  busy || searching || (!!replacementId && !replacement)
                }
                onClick={advance}
              >
                {newTeam
                  ? busy
                    ? "Creating…"
                    : "Create team & continue"
                  : "Continue"}
              </Button>
            ) : (
              <Button
                disabled={
                  busy ||
                  (!!replacementId &&
                    (!replacement ||
                      replacement.requests?.some(
                        (r: any) => r.status !== "withdrawn",
                      )))
                }
                onClick={submit}
              >
                {busy
                  ? "Creating…"
                  : v.cover_type === "fixture"
                    ? "Publish cover request"
                    : "Create advert"}
              </Button>
            )}
          </div>
        </section>
      </div>
    </>
  );
}
function BookingList() {
  const { data, error, loading } = useData("/v1/bookings");
  return (
    <>
      <PageTitle
        title="Bookings & diary"
        subtitle="Know where you need to be, and what comes next."
      />
      {loading ? (
        <Loading />
      ) : error ? (
        <ErrorBox>{error}</ErrorBox>
      ) : data?.length ? (
        <div className="panel">
          {data.map((b: any) => (
            <Link
              href={`/bookings/${b.id}`}
              className="list-row booking-row"
              key={b.id}
            >
              <span className="date-tile">
                {new Date(b.starts_at).getDate()}
                <small>
                  {new Date(b.starts_at).toLocaleDateString("en", {
                    month: "short",
                  })}
                </small>
              </span>
              <div className="grow">
                <strong>{b.title}</strong>
                <small>{b.organisation_name || "Personal request"}</small>
                <small>
                  {date(b.starts_at)} · {time(b.starts_at)} · {b.county}
                </small>
              </div>
              <Badge tone={b.status === "confirmed" ? "green" : "neutral"}>
                {label(b.status)}
              </Badge>
              <strong>{money(b.fee)}</strong>
              <ChevronRight size={18} />
            </Link>
          ))}
        </div>
      ) : (
        <Empty
          title="Your diary is open"
          body="Select a quote or have yours accepted to get a booking started."
          action={
            <Link className="button" href="/jobs">
              Explore opportunities
            </Link>
          }
        />
      )}
    </>
  );
}
function BookingDetail({ id }: { id: string }) {
  const { data: b, error, loading, reload } = useData(`/v1/bookings/${id}`),
    { notify, me } = useApp();
  const router = useRouter();
  const [issue, setIssue] = useState(""),
    [category, setCategory] = useState("cancellation"),
    [actionError, setActionError] = useState(""),
    [busy, setBusy] = useState(false),
    [rating, setRating] = useState("5"),
    [review, setReview] = useState(""),
    [start, setStart] = useState(""),
    [end, setEnd] = useState("");
  async function openBookingMessages() {
    setBusy(true);
    setActionError("");
    try {
      const threads = await api("/v1/conversations");
      const thread = threads.find((item: any) => item.booking_id === id);
      if (!thread)
        throw new Error(
          "This booking conversation is not available. Try again or contact support.",
        );
      router.push(`/messages?thread=${encodeURIComponent(thread.id)}`);
    } catch (error: any) {
      setActionError(error.message);
    } finally {
      setBusy(false);
    }
  }
  async function act(path: string, body: any) {
    setBusy(true);
    setActionError("");
    try {
      await api(path, "POST", body);
      await reload();
      notify(
        "Booking updated. Relevant parties will receive an email and inbox update.",
      );
    } catch (e: any) {
      setActionError(e.message);
    } finally {
      setBusy(false);
    }
  }
  if (loading) return <Loading />;
  if (error || !b) return <ErrorBox>{error}</ErrorBox>;
  const adminReview = !!me?.is_admin;
  return (
    <>
      <Link
        href={adminReview ? "/admin?tab=bookings" : "/bookings"}
        className="back-link"
      >
        <ChevronLeft size={17} />
        {adminReview ? "All bookings" : "Your bookings"}
      </Link>
      <PageTitle
        title={b.title}
        subtitle={`${date(b.starts_at)} · ${time(b.starts_at)}–${scheduleTime(b.ends_at, b.starts_at)}${b.end_estimated ? " (estimated end)" : ""} · ${b.venue}`}
        action={<Badge>{label(b.status)}</Badge>}
      />
      {adminReview && (
        <p className="notice">
          Administrator review ·{" "}
          <Link href="/admin?tab=cases" className="text-link">
            Review booking cases
          </Link>
        </p>
      )}
      {actionError && <ErrorBox>{actionError}</ErrorBox>}
      {b.eligibility && (
        <section className="panel padded" aria-label="Booking eligibility">
          <h2>{b.eligibility.summary}</h2>
          <p>{b.eligibility.detail}</p>
          {b.eligibility.at_risk && (
            <Link href="/support">Contact support</Link>
          )}
        </section>
      )}
      <div className="dashboard-columns">
        <section className="panel padded">
          <h2>Booking details</h2>
          <div className="stack">
            {b.replacement?.requests?.map((r: any) => (
              <p className="notice" key={r.id}>
                Replacement: {label(r.status)} ·{" "}
                <Link href={`/jobs/${r.job_id}`}>{r.title}</Link>. Original
                settlement remains separate.
              </p>
            ))}
            {!adminReview &&
              b.replacement?.can_arrange &&
              !b.replacement.requests.some(
                (r: any) => r.status !== "withdrawn",
              ) && (
                <Link
                  className="button secondary"
                  href={`/post-job?replacement=${b.id}`}
                >
                  Find replacement cover
                </Link>
              )}
          </div>
          {b.identity_revealed_at && (
            <ProfilePhoto
              request={api}
              path={`/v1/bookings/${b.id}/practitioner-photo`}
            />
          )}
          <MapPointPicker
            readOnly
            label="Venue location"
            value={venuePoint(b)}
          />
          <dl className="summary-list">
            <dt>Booked for</dt>
            <dd>{b.organisation_name || "Personal request"}</dd>
            <dt>Practitioner</dt>
            <dd>{b.practitioner?.name}</dd>
            <dt>Contact</dt>
            <dd>{b.practitioner?.email || "Available after payment"}</dd>
            <dt>Requester contact</dt>
            <dd>
              {b.contact_name || "Private"} {b.contact_phone || ""}
            </dd>
            <dt>Payment</dt>
            <dd>{label(b.payment_status)}</dd>
            <dt>Payout</dt>
            <dd>
              {b.transfer?.amount_reversed > 0
                ? `Transfer reversed: €${(b.transfer.amount_reversed / 100).toFixed(2)} · support review`
                : b.payout_status === "released"
                  ? "Transfer accepted · bank payout pending"
                  : label(b.payout_status)}
            </dd>
          </dl>
          {b.identity_revealed_at && (
            <RecognitionBadgeList items={b.practitioner?.recognition} />
          )}
          {b.payment_status === "review_required" && (
            <p role="alert" className="notice">
              Your payment needs support review. Do not pay again.
            </p>
          )}
          {!adminReview && b.payment_status === "paid" && (
            <Button
              className="secondary"
              disabled={busy}
              onClick={openBookingMessages}
            >
              {b.is_practitioner ? "Message organiser" : "Message practitioner"}
            </Button>
          )}
          {!adminReview &&
            ["confirmed", "awaiting_completion"].includes(b.status) &&
            b.can_complete && (
              <div className="stack">
                <h3>After the fixture</h3>
                <p>
                  Confirm only when cover has been delivered. Completion is
                  available after the scheduled end.
                </p>
                <Button
                  disabled={busy || new Date(b.ends_at) > new Date()}
                  onClick={() => act(`/v1/bookings/${id}/complete`, {})}
                >
                  Confirm completed cover
                </Button>
              </div>
            )}
          {b.own_review && (
            <p className="notice">
              Your review: {b.own_review.rating}/5 ·{" "}
              {label(b.own_review.status)}
            </p>
          )}
          {!adminReview &&
            b.status === "completed" &&
            b.can_review &&
            !b.own_review && (
              <form
                className="stack"
                onSubmit={(e) => {
                  e.preventDefault();
                  void act(`/v1/bookings/${id}/review`, {
                    rating: Number(rating),
                    body: review,
                  });
                }}
              >
                <h3>Share your experience</h3>
                <Field label="Rating">
                  <select
                    value={rating}
                    onChange={(e) => setRating(e.target.value)}
                  >
                    {[5, 4, 3, 2, 1].map((n) => (
                      <option key={n} value={n}>
                        {n} stars
                      </option>
                    ))}
                  </select>
                </Field>
                <Field label="Your review">
                  <textarea
                    required
                    minLength={5}
                    value={review}
                    onChange={(e) => setReview(e.target.value)}
                  />
                </Field>
                <Button type="submit" disabled={busy}>
                  Submit for review
                </Button>
              </form>
            )}
        </section>
        <section className="panel padded">
          <h2>Booking total</h2>
          <dl className="summary-list">
            <dt>Practitioner fee</dt>
            <dd>{money(b.fee)}</dd>
            <dt>Platform fee</dt>
            <dd>{money(b.platform_fee)}</dd>
            <dt>
              <strong>Total</strong>
            </dt>
            <dd>
              <strong>{money(b.fee + b.platform_fee)}</strong>
            </dd>
          </dl>
          <p className="notice">
            {b.simulated
              ? "Local payment simulator. No money is collected, transferred or paid out. Platform fee and cancellation policies are provisional."
              : "Stripe test payment. Verified provider confirmation controls payment status. Use test cards only."}
          </p>
          {!adminReview && (
            <BookingCheckout
              key={b.id}
              booking={b}
              request={api}
              reload={reload}
            />
          )}
          {!adminReview &&
            b.status === "awaiting_payment" &&
            b.is_payer &&
            b.simulated &&
            b.checkout?.available && (
              <>
                <p>
                  Reserved until {time(b.reserved_until)}. The selected
                  practitioner’s identity unlocks after successful payment.
                </p>
                <Button
                  className="full"
                  disabled={busy}
                  onClick={() =>
                    act(`/v1/bookings/${id}/pay`, { simulate: true })
                  }
                >
                  Simulate successful payment
                </Button>
              </>
            )}
          {b.payment_status === "paid" && (
            <div className="success-inline">
              <CheckCircle2 size={19} />
              {b.simulated
                ? "Local payment confirmed"
                : "Verified test payment confirmed"}
            </div>
          )}
        </section>
      </div>
      {!!b.cases?.length && (
        <section className="panel padded">
          <h3>Support cases</h3>
          {b.cases.map((c: any) => (
            <div className="notice" key={c.id}>
              <strong>
                {label(c.category)} · {c.status}
              </strong>
              <p>
                {c.description_visible
                  ? c.description
                  : "Report details are private to the reporter and support team."}
              </p>
              {c.resolution && (
                <p>
                  <strong>Shared decision:</strong> {c.resolution}
                </p>
              )}
              <CaseEvidence caseId={c.id} request={api} onChange={reload} />
            </div>
          ))}
        </section>
      )}
      {!adminReview &&
        ["confirmed", "awaiting_completion", "completed", "disputed"].includes(
          b.status,
        ) && (
          <div className="dashboard-columns">
            <section className="panel padded">
              <h3>Need a change or some help?</h3>
              <p>
                Our support team reviews cancellations and disputes. Opening a
                case pauses payout eligibility.
              </p>
              {b.cases?.some((c: any) => c.status !== "resolved") ? (
                <p className="notice">
                  Your booking already has an open support case. Follow its
                  status above.
                </p>
              ) : (
                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    void act(`/v1/bookings/${id}/cases`, {
                      category,
                      description: issue,
                    });
                  }}
                >
                  <Field label="Reason">
                    <select
                      value={category}
                      onChange={(e) => setCategory(e.target.value)}
                    >
                      <option value="cancellation">Request cancellation</option>
                      <option value="dispute">Raise a dispute</option>
                      <option value="no_show">Report a no-show</option>
                    </select>
                  </Field>
                  <p>
                    Your report details are private to you and support. Case
                    status and the final decision are shared with booking
                    participants.
                  </p>
                  <Field label="What happened?">
                    <textarea
                      required
                      minLength={10}
                      value={issue}
                      onChange={(e) => setIssue(e.target.value)}
                    />
                  </Field>
                  <Button className="secondary" type="submit" disabled={busy}>
                    Send to support
                  </Button>
                </form>
              )}
            </section>
            <BookingDetailChanges
              key={b.id}
              booking={b}
              request={api}
              reload={reload}
            />
            <section className="panel padded">
              <h3>Agree a new time</h3>
              <p>
                The other party must accept before the response deadline. The
                existing time remains in place unless accepted. An expired
                proposal never changes your booking.
              </p>
              {b.status === "confirmed" &&
                b.can_reschedule &&
                !b.reschedules?.some((r: any) => r.status === "pending") && (
                  <form
                    onSubmit={(e) => {
                      e.preventDefault();
                      try {
                        void act(`/v1/bookings/${id}/reschedule`, {
                          starts_at: irelandToUTC(start),
                          ends_at: irelandToUTC(end),
                        });
                      } catch (err: any) {
                        setActionError(err.message);
                      }
                    }}
                  >
                    <Field label="Proposed start (Ireland time)">
                      <input
                        type="datetime-local"
                        required
                        value={start}
                        onChange={(e) => setStart(e.target.value)}
                      />
                    </Field>
                    <Field label="Proposed end (Ireland time)">
                      <input
                        type="datetime-local"
                        required
                        value={end}
                        onChange={(e) => setEnd(e.target.value)}
                      />
                    </Field>
                    <Button className="secondary" type="submit" disabled={busy}>
                      Propose time
                    </Button>
                  </form>
                )}
              {b.reschedules?.map((r: any) => (
                <div className="notice" key={r.id}>
                  <strong>
                    {date(r.starts_at)} · {time(r.starts_at)}–{time(r.ends_at)}
                  </strong>
                  <p>{label(r.status)}</p>
                  {r.expires_at && (
                    <p>
                      Response deadline: {date(r.expires_at)} ·{" "}
                      {time(r.expires_at)} (Ireland time).
                    </p>
                  )}
                  {r.proposed_arrival_at && (
                    <p>
                      Proposed arrival: {date(r.proposed_arrival_at)} ·{" "}
                      {time(r.proposed_arrival_at)}.
                    </p>
                  )}
                  {r.status === "expired" && (
                    <p>
                      This proposal did not change your booking. Check the
                      current confirmed arrangements above.
                    </p>
                  )}
                  {r.status === "pending" &&
                    r.proposer_id !== me?.id &&
                    b.can_reschedule && (
                      <div className="row gap">
                        <Button
                          className="small-button"
                          onClick={() =>
                            act(`/v1/reschedules/${r.id}/respond`, {
                              accept: true,
                            })
                          }
                        >
                          Accept
                        </Button>
                        <Button
                          className="secondary small-button"
                          onClick={() =>
                            act(`/v1/reschedules/${r.id}/respond`, {
                              accept: false,
                            })
                          }
                        >
                          Decline
                        </Button>
                      </div>
                    )}
                </div>
              ))}
            </section>
          </div>
        )}
    </>
  );
}
function Quotes() {
  const { data, error, reload, loading } = useData("/v1/quotes"),
    { notify } = useApp();
  return (
    <>
      <PageTitle
        title="My quotes"
        subtitle="Your rates, your opportunities, your next steps."
      />
      {error && <ErrorBox>{error}</ErrorBox>}
      <div className="panel">
        {loading && <Loading />}
        {data?.map((q: any) => (
          <div className="list-row" key={q.id}>
            <div className="grow">
              <Link href={`/jobs/${q.job_id}`}>
                <strong>{q.title}</strong>
              </Link>
              <small>
                {date(q.starts_at)} · {q.county}
              </small>
            </div>
            <strong>{money(q.amount)}</strong>
            <Badge tone="neutral">{q.status}</Badge>
            {["pending", "stale"].includes(q.status) && (
              <Button
                className="secondary small-button"
                onClick={async () => {
                  try {
                    await api(`/v1/quotes/${q.id}/withdraw`, "POST", {});
                    await reload();
                  } catch (e: any) {
                    notify(e.message);
                  }
                }}
              >
                Withdraw
              </Button>
            )}
          </div>
        ))}
      </div>
      {data?.length === 0 && (
        <Empty
          title="Your next quote starts with a fixture"
          body="Browse available cover and send the rate that works for you."
          action={
            <Link href="/jobs" className="button">
              Find work
            </Link>
          }
        />
      )}
    </>
  );
}
const webConversationSocket = () =>
  new WebSocket(
    process.env.PITCHSIDE_CHAT_URL || "wss://" + window.location.host + "/api/live/conversation",
  ) as unknown as ConversationSocket;
function Messages() {
  const { notify, me, refresh } = useApp();
  const foreground = usePageForeground();
  const scopedRequest = useCallback(
    async (path: string, method = "GET", body?: any) => {
      try {
        if (!me.session_id)
          throw Object.assign(new Error("Refresh your workspace."), {
            status: 412,
          });
        return await api(path, method, body, true, me.session_id);
      } catch (error: any) {
        if ([401, 403, 412].includes(error.status)) void refresh();
        throw error;
      }
    },
    [me.session_id, refresh],
  );
  const params = useSearchParams(),
    [threads, setThreads] = useState<any[]>([]),
    [active, setActive] = useState(params.get("thread") || ""),
    [body, setBody] = useState(""),
    [error, setError] = useState(""),
    [busy, setBusy] = useState(false);
  const threadEpoch = useRef(0);
  const reloadThreads = useCallback(async () => {
    const epoch = threadEpoch.current;
    try {
      const items = await scopedRequest("/v1/conversations");
      if (epoch === threadEpoch.current) setThreads(items);
    } catch {
      if (epoch === threadEpoch.current) setThreads([]);
    }
  }, [scopedRequest]);
  useEffect(() => {
    ++threadEpoch.current;
    if (foreground) void reloadThreads();
    else setThreads([]);
    return () => {
      ++threadEpoch.current;
    };
  }, [foreground, reloadThreads]);
  const target = params.get("thread") === active ? params.get("message") : null;
  const history = useConversation(
    scopedRequest,
    active || null,
    foreground && !!me.session_id,
    target,
    0,
    { scope: me.session_id || "", socket: webConversationSocket },
  );
  const { data } = history;
  useEffect(() => {
    const linked = params.get("thread");
    if (linked) setActive(linked);
  }, [params]);
  useEffect(() => {
    if (!active && threads?.length) setActive(threads[0].id);
  }, [threads, active]);
  useEffect(() => {
    if (!active || !foreground) return;
    const t = setInterval(() => {
      void reloadThreads();
    }, 5000);
    return () => clearInterval(t);
  }, [active, foreground, reloadThreads]);
  async function send(text = body) {
    if (!text.trim()) return;
    setBusy(true);
    setError("");
    try {
      await scopedRequest(`/v1/conversations/${active}/messages`, "POST", {
        body: text,
        client_message_id: crypto.randomUUID(),
      });
      setBody("");
      history.latest();
    } catch (e: any) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  }
  async function changeState(action: "close" | "reopen") {
    if (!data) return;
    setBusy(true);
    setError("");
    try {
      await scopedRequest(`/v1/conversations/${active}/state`, "POST", {
        action,
        expected_version: data.conversation.lifecycle_version,
      });
      history.reload();
      await reloadThreads();
    } catch (e: any) {
      setError(e.message);
      history.reload();
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
      {history.error && <ErrorBox>{history.error}</ErrorBox>}
      {active && foreground && (
        <p role="status" className="small muted">
          {history.connection === "connected"
            ? "Live updates connected"
            : history.connection === "denied"
              ? "Conversation access ended"
              : history.connection === "reconnecting"
                ? "Reconnecting… Messages will refresh when connected."
                : "Connecting to conversation…"}
        </p>
      )}
      <PageTitle
        title="Messages"
        action={
          <Link className="button secondary" href="/message-reports">
            Your reports
          </Link>
        }
        subtitle="Keep every conversation close to the game."
      />
      <div className="messaging">
        <aside className="thread-list">
          <h3>Your conversations</h3>
          {threads?.map((t: any) => (
            <button
              className={t.id === active ? "active" : ""}
              key={t.id}
              onClick={() => setActive(t.id)}
            >
              <span className="round-icon">
                <MessageSquare size={19} />
              </span>
              <div>
                <strong>{t.title || "Pitchside support"}</strong>
                <small>
                  {t.state === "closed" && "Closed · "}
                  {t.kind === "fixture"
                    ? "Anonymous fixture chat"
                    : label(t.kind) + " conversation"}
                </small>
              </div>
              {t.unread > 0 && <Badge>{t.unread}</Badge>}
            </button>
          ))}
          {threads?.length === 0 && (
            <p className="padded muted">
              Start a conversation from an opportunity or contact support.
            </p>
          )}
        </aside>
        <section className="conversation">
          {data ? (
            <>
              <div className="conversation-header">
                <strong>
                  {threads?.find((t: any) => t.id === active)?.title ||
                    "Pitchside support"}
                </strong>
                <Badge tone="neutral">
                  {data.conversation.kind === "fixture"
                    ? "Identity protected"
                    : "Private conversation"}
                </Badge>
              </div>
              <div
                className="padded"
                style={{ borderBottom: "1px solid var(--line)" }}
              >
                {data.conversation.state === "closed" ? (
                  <>
                    <p className="notice">
                      Conversation closed. History stays available while you
                      have access. Messages awaiting moderation are on hold.
                    </p>
                    {data.conversation.can_reopen && (
                      <Button
                        className="secondary"
                        disabled={busy}
                        onClick={() => changeState("reopen")}
                      >
                        Reopen conversation
                      </Button>
                    )}
                  </>
                ) : data.conversation.can_close ? (
                  <>
                    <p className="small muted">
                      Finished here? Close this conversation. Participants can
                      reopen it to follow up. Booking, payment and review
                      statuses stay separate.
                    </p>
                    <button
                      className="text-link"
                      disabled={busy}
                      onClick={() => changeState("close")}
                    >
                      Close conversation
                    </button>
                  </>
                ) : (
                  <p className="small muted">
                    {data.conversation.close_unavailable_reason}
                  </p>
                )}
              </div>
              {data.conversation.kind === "fixture" && (
                <p className="chat-notice">
                  <LockKeyhole size={16} />
                  Quick questions send immediately. Other messages are reviewed
                  before delivery to protect identities.
                </p>
              )}
              <div className="row gap" style={{ padding: "10px 20px" }}>
                <button
                  className="text-link"
                  onClick={async () => {
                    await scopedRequest(
                      `/v1/conversations/${active}/preferences`,
                      "PATCH",
                      { email_muted: true },
                    );
                    notify(
                      "Email muted for this conversation. Inbox messages remain available.",
                    );
                  }}
                >
                  Mute thread email
                </button>
                <button
                  className="text-link"
                  onClick={async () => {
                    await scopedRequest(
                      `/v1/conversations/${active}/preferences`,
                      "PATCH",
                      { email_muted: false },
                    );
                    notify("Thread email enabled.");
                  }}
                >
                  Enable thread email
                </button>
              </div>
              <nav
                className="row gap"
                aria-label="Message history"
                style={{ padding: "10px 20px" }}
              >
                <button
                  className="button secondary"
                  disabled={!data.next_cursor}
                  onClick={history.older}
                >
                  Older messages
                </button>
                {history.viewingOlder && (
                  <>
                    <button
                      className="button secondary"
                      onClick={history.newer}
                    >
                      Newer messages
                    </button>
                    <button className="text-link" onClick={history.latest}>
                      Latest messages
                    </button>
                  </>
                )}
                <small>
                  {history.viewingOlder
                    ? "Viewing earlier messages"
                    : "Latest messages"}
                </small>
              </nav>
              <MessageHistory
                messages={data.messages}
                focused={data.focused_message}
                acknowledge={history.acknowledge}
              >
                {data.messages.map((m: any) => (
                  <div
                    className={"message " + (m.mine ? "mine" : "")}
                    key={m.id}
                    data-message-id={m.id}
                    style={
                      data.focused_message === m.id
                        ? { outline: "2px solid #176c47" }
                        : undefined
                    }
                  >
                    {data.focused_message === m.id && (
                      <small>Message from your notification</small>
                    )}
                    <small>
                      {m.author} · {time(m.created_at)}
                    </small>
                    <p>{m.body}</p>
                    {!m.mine && m.status === "released" && (
                      <ReportMessage id={m.id} request={scopedRequest} />
                    )}
                    {m.status !== "released" && (
                      <Badge tone="amber">
                        {m.removed_after_review
                          ? "Removed after review"
                          : m.status === "pending"
                            ? "Awaiting moderation"
                            : "Not delivered"}
                      </Badge>
                    )}
                  </div>
                ))}
                {!data.messages.length && (
                  <Empty
                    title="Start the conversation"
                    body="Coordinate cover without sharing sensitive player or medical information."
                  />
                )}
              </MessageHistory>
              {error && <ErrorBox>{error}</ErrorBox>}
              {data.structured_messages?.length > 0 && (
                <div className="quick-messages">
                  {data.structured_messages.map((s: string) => (
                    <button key={s} disabled={busy} onClick={() => send(s)}>
                      {s}
                    </button>
                  ))}
                </div>
              )}
              {data.conversation.state === "open" && (
                <form
                  className="message-compose"
                  onSubmit={(e) => {
                    e.preventDefault();
                    void send();
                  }}
                >
                  <textarea
                    value={body}
                    onChange={(e) => setBody(e.target.value)}
                    placeholder="Write a message…"
                    aria-label="Message"
                    maxLength={4000}
                  />
                  <Button type="submit" disabled={busy || !body.trim()}>
                    <Send size={18} />
                    <span>Send</span>
                  </Button>
                </form>
              )}
            </>
          ) : (
            <Empty
              title="Your conversations live here"
              body="Choose a conversation to get started."
            />
          )}
        </section>
      </div>
    </>
  );
}
function Notifications() {
  const { me } = useApp();
  const { data, reload, error, loading } = useData("/v1/notifications");
  return (
    <>
      <PageTitle
        title={me?.is_admin ? "Admin updates" : "Your updates"}
        subtitle="Every important moment, in one inbox."
        action={
          <Button
            className="secondary"
            onClick={async () => {
              await api("/v1/notifications/read", "POST", {});
              await reload();
            }}
          >
            Mark all as read
          </Button>
        }
      />
      {error && <ErrorBox>{error}</ErrorBox>}
      <div className="panel">
        {loading && <Loading />}
        {data?.map((n: any) => (
          <Link
            href={n.href}
            className={"list-row notification " + (!n.read_at ? "unread" : "")}
            key={n.id}
          >
            <span className="round-icon">
              <Bell size={20} />
            </span>
            <div className="grow">
              <strong>{n.title}</strong>
              <p>{n.body}</p>
              <small>
                {date(n.created_at)} · {time(n.created_at)}
              </small>
            </div>
            {!n.read_at && <span className="dot" />}
            <ChevronRight size={18} />
          </Link>
        ))}
      </div>
      {data?.length === 0 && (
        <Empty
          title="You’re all caught up"
          body="New messages, quotes and booking updates will appear here."
        />
      )}
    </>
  );
}
function Profile() {
  const { me, refresh, notify } = useApp(),
    {
      data: creds,
      reload,
      error: credentialsError,
      loading: credentialsLoading,
    } = useData("/v1/credentials");
  const [error, setError] = useState(""),
    [kind, setKind] = useState("qualification"),
    [name, setName] = useState(""),
    [expiry, setExpiry] = useState(""),
    [file, setFile] = useState<File | null>(null),
    [busy, setBusy] = useState(false);
  const profileSearch = useSearchParams();
  const [selectedSection, setSelectedSection] = useState("About");
  const section =
    profileSearch.get("section") === "credentials" && me?.is_practitioner
      ? "Credentials"
      : selectedSection;
  const profileRouter = useRouter();
  function setSection(value: string) {
    setSelectedSection(value);
    profileRouter.replace(
      value === "Credentials" ? "/profile?section=credentials" : "/profile",
    );
  }
  if (!me) return <Loading />;
  async function upload(e: React.FormEvent) {
    e.preventDefault();
    if (!file) return;
    setBusy(true);
    setError("");
    try {
      const content = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result).split(",")[1]);
        reader.onerror = reject;
        reader.readAsDataURL(file);
      });
      await api("/v1/credentials", "POST", {
        kind,
        label: name,
        expires_at: expiry || null,
        filename: file.name,
        mime: file.type,
        content,
      });
      await reload();
      notify("Document uploaded. The safety check must pass before review.");
    } catch (e: any) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
      <PageTitle
        title="Profile & credentials"
        subtitle="Show clubs the experience behind your care."
        action={
          <Badge
            tone={me.verification_status === "verified" ? "green" : "amber"}
          >
            <ShieldCheck size={15} />
            {label(me.verification_status)}
          </Badge>
        }
      />
      {error && <ErrorBox>{error}</ErrorBox>}
      <div className="profile-layout">
        <aside className="profile-summary panel padded">
          <div className="profile-monogram" aria-hidden="true">
            {me.full_name
              .split(" ")
              .map((part: string) => part[0])
              .slice(0, 2)
              .join("")}
          </div>
          <ProfilePhoto key={`${me.id}:${section}`} request={api} />
          <p className="eyebrow green-text">YOUR PITCHSIDE PROFILE</p>
          <h2>{me.full_name}</h2>
          <p>
            {me.profession ||
              (me.is_admin ? "Administrator" : "Club organiser")}
          </p>
          <p className="profile-location">
            <MapPin size={16} />
            {me.county || "Add your county"}
          </p>
          <div className="profile-facts">
            <strong>{me.experience_years || 0}</strong>
            <span>years of experience</span>
          </div>
          <div className="profile-sports">
            {me.sports.map((sport: string) => (
              <Badge key={sport}>{sport}</Badge>
            ))}
          </div>
          <Link
            className="button secondary"
            href={me.is_practitioner ? "/availability" : "/my-jobs"}
          >
            {me.is_practitioner ? "Manage availability" : "Manage requests"}
          </Link>
          <p className="small muted">
            Fixture requesters see your identity after a paid booking is
            confirmed.
          </p>
        </aside>
        <div className="profile-detail">
          <div
            className="profile-section-tabs"
            role="tablist"
            aria-label="Profile sections"
          >
            {[
              "About",
              ...(me.is_practitioner ? ["Credentials"] : []),
              "Edit profile",
            ].map((item) => (
              <button
                key={item}
                type="button"
                role="tab"
                aria-selected={section === item}
                aria-controls="profile-content"
                className={section === item ? "active" : ""}
                onClick={() => setSection(item)}
              >
                {item}
              </button>
            ))}
          </div>
          <div id="profile-content" role="tabpanel" aria-label={section}>
            {section === "About" && (
              <section className="panel padded profile-about">
                <p className="eyebrow green-text">THE PERSON BEHIND THE CARE</p>
                <h2>About {me.full_name.split(" ")[0]}</h2>
                <p>
                  {me.bio ||
                    "Add a short introduction so clubs can learn about your experience and approach."}
                </p>
                <RecognitionBadges key={me.id} request={api} />
                <h3>Sports & experience</h3>
                <p>
                  {me.sports.length
                    ? me.sports.join(" · ")
                    : "Add the sports you cover in your profile."}
                </p>
                <Button
                  className="secondary"
                  onClick={() => setSection("Edit profile")}
                >
                  Edit your introduction
                </Button>
              </section>
            )}
            {section === "Credentials" && (
              <>
                {" "}
                {me.credential_eligibility && (
                  <section
                    className="notice stack"
                    aria-label="Current credential checks"
                  >
                    <h2>Current credential checks</h2>
                    <p>{me.credential_eligibility.summary}</p>
                    <ul>
                      {me.credential_eligibility.checks.map((check: any) => (
                        <li key={check.kind}>
                          {check.label}:{" "}
                          {check.current
                            ? "Current approved evidence"
                            : "Approved evidence required"}
                        </li>
                      ))}
                    </ul>
                    <p className="small">{me.credential_eligibility.detail}</p>
                  </section>
                )}
              </>
            )}
            {section === "Edit profile" && (
              <ProfilePhoto request={api} editable />
            )}
            <div className="profile-forms">
              {section === "Edit profile" && (
                <ProfileEditor
                  key={me.id}
                  me={me}
                  request={api}
                  onSaved={() => refresh()}
                />
              )}
              {section === "Edit profile" && me.is_practitioner && (
                <TravelPreferences
                  key={`travel:${me.id}`}
                  userId={me.id}
                  request={api}
                />
              )}
              {section === "Credentials" &&
                me.is_practitioner &&
                me.profession?.toLowerCase().includes("student") && (
                  <StudentProfile
                    key={`student:${me.id}`}
                    userId={me.id}
                    request={api}
                  />
                )}
              {section === "Credentials" && (
                <section className="panel padded">
                  <h2>Your credentials</h2>
                  {credentialsError && (
                    <>
                      <ErrorBox>{credentialsError}</ErrorBox>
                      <Button
                        className="secondary"
                        onClick={() => void reload()}
                      >
                        Retry documents
                      </Button>
                    </>
                  )}
                  {credentialsLoading && <Loading />}
                  {!credentialsLoading &&
                    !credentialsError &&
                    !creds?.length && (
                      <p>No documents yet. Add your first credential below.</p>
                    )}
                  <p>
                    Documents are private to you and the verification team.
                    Clubs see approved credential badges.
                  </p>
                  {creds?.map((c: any) => (
                    <div className="credential" key={c.id}>
                      <FileText size={21} />
                      <div className="grow">
                        <strong>{c.label}</strong>
                        <small>
                          {c.expires_at
                            ? `Expires ${new Date(c.expires_at).toLocaleDateString("en-IE")}`
                            : "No expiry specified"}
                        </small>
                        {c.scan_status !== "not_required" && (
                          <small>Safety check: {label(c.scan_status)}</small>
                        )}
                        {c.review_note && <small>{c.review_note}</small>}
                        <CredentialInformation
                          credential={c}
                          credentials={creds}
                          request={api}
                          practitioner={me.is_practitioner}
                          onChange={reload}
                        />
                      </div>
                      <Badge tone={c.status === "approved" ? "green" : "amber"}>
                        {c.status}
                      </Badge>
                    </div>
                  ))}
                  {me.is_practitioner && (
                    <form className="stack" onSubmit={upload}>
                      <h3>Add a credential</h3>
                      <Field label="Type">
                        <select
                          value={kind}
                          onChange={(e) => setKind(e.target.value)}
                        >
                          {[
                            "qualification",
                            "insurance",
                            "first_aid",
                            "registration",
                            ...(me.profession?.toLowerCase().includes("student")
                              ? ["student_enrolment"]
                              : []),
                          ].map((k) => (
                            <option value={k} key={k}>
                              {label(k)}
                            </option>
                          ))}
                        </select>
                      </Field>
                      <Field label="Document title">
                        <input
                          required
                          value={name}
                          onChange={(e) => setName(e.target.value)}
                          placeholder="e.g. Professional indemnity insurance"
                        />
                      </Field>
                      <Field label="Expiry date">
                        <input
                          type="date"
                          value={expiry}
                          onChange={(e) => setExpiry(e.target.value)}
                        />
                      </Field>
                      <Field
                        label="Document"
                        hint="PDF, JPG or PNG · maximum 10 MB"
                      >
                        <input
                          type="file"
                          accept="application/pdf,image/png,image/jpeg"
                          required
                          onChange={(e) => setFile(e.target.files?.[0] || null)}
                        />
                      </Field>
                      <Button type="submit" disabled={busy}>
                        {busy ? "Uploading…" : "Submit for verification"}
                      </Button>
                    </form>
                  )}
                </section>
              )}
            </div>
          </div>
        </div>
      </div>
    </>
  );
}
function Availability() {
  const { data, reload, error, loading } = useData("/v1/availability"),
    { notify } = useApp();
  const [start, setStart] = useState(""),
    [end, setEnd] = useState(""),
    [name, setName] = useState("Unavailable");
  return (
    <>
      <PageTitle
        title="Your availability"
        subtitle="Block time you cannot cover. We check availability again before booking."
      />
      {error && <ErrorBox>{error}</ErrorBox>}
      <div className="dashboard-columns">
        <form
          className="panel padded"
          onSubmit={async (e) => {
            e.preventDefault();
            try {
              await api("/v1/availability", "POST", {
                starts_at: irelandToUTC(start),
                ends_at: irelandToUTC(end),
                label: name,
              });
              await reload();
              notify("Unavailable time saved.");
            } catch (e: any) {
              notify(e.message);
            }
          }}
        >
          <h2>Add unavailable time</h2>
          <Field label="Label">
            <input
              value={name}
              onChange={(e) => setName(e.target.value)}
              required
            />
          </Field>
          <Field label="Starts (Ireland time)">
            <input
              type="datetime-local"
              value={start}
              onChange={(e) => setStart(e.target.value)}
              required
            />
          </Field>
          <Field label="Ends (Ireland time)">
            <input
              type="datetime-local"
              value={end}
              onChange={(e) => setEnd(e.target.value)}
              required
            />
          </Field>
          <Button type="submit">Block this time</Button>
        </form>
        <section className="panel padded">
          <h2>Unavailable periods</h2>
          {loading && <Loading />}
          {data?.map((b: any) => (
            <div className="credential" key={b.id}>
              <div className="grow">
                <strong>{b.label}</strong>
                <small>
                  {date(b.starts_at)} {time(b.starts_at)} – {date(b.ends_at)}{" "}
                  {time(b.ends_at)}
                </small>
              </div>
              <Button
                className="secondary small-button"
                onClick={async () => {
                  try {
                    await api(`/v1/availability/${b.id}/remove`, "POST", {});
                    await reload();
                  } catch (e: any) {
                    notify(e.message);
                  }
                }}
              >
                Remove
              </Button>
            </div>
          ))}
          {data?.length === 0 && (
            <Empty
              title="Your diary is flexible"
              body="Existing bookings already block their time automatically."
            />
          )}
        </section>
      </div>
    </>
  );
}
function Organisation() {
  const { data, reload, error, loading } = useData("/v1/organisations"),
    { notify } = useApp();
  const [selected, setSelected] = useState("");
  const [name, setName] = useState(""),
    [county, setCounty] = useState("Dublin"),
    [email, setEmail] = useState(""),
    [role, setRole] = useState("manager"),
    [busy, setBusy] = useState(false);
  async function action(path: string, body: any) {
    setBusy(true);
    try {
      const result = await api(path, "POST", body);
      if (path === "/v1/organisations") {
        setSelected(result.id);
        setName("");
      }
      await reload();
      notify("Team updated.");
    } catch (e: any) {
      notify(e.message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
      <PageTitle
        title="Your club & team"
        subtitle="Share cover management with the right people."
      />
      <Button
        disabled={busy}
        className="secondary small-button"
        onClick={() => void reload()}
      >
        Refresh team
      </Button>
      {error && <ErrorBox>{error}</ErrorBox>}
      {loading && <Loading />}
      {data?.invitations.map((i: any) => (
        <div className="panel padded" key={i.id}>
          <h3>Invitation to {i.name}</h3>
          <p>
            Role: {i.role} · Expires{" "}
            {new Date(i.expires_at).toLocaleString("en-IE", {
              timeZone: "Europe/Dublin",
            })}{" "}
            (Ireland)
          </p>
          <p>
            Accepting grants the selected team role. Payment responsibility
            still requires a separate fixture-specific acceptance.
          </p>
          {!i.can_respond && (
            <p className="notice">
              This invitation is no longer available. Ask the owner for a new
              invitation.
            </p>
          )}
          <div className="row gap">
            <Button
              disabled={busy || !i.can_respond}
              onClick={() =>
                action(`/v1/invitations/${i.id}/respond`, { accept: true })
              }
            >
              Accept invitation
            </Button>
            <Button
              disabled={busy || !i.can_respond}
              className="secondary"
              onClick={() =>
                action(`/v1/invitations/${i.id}/respond`, { accept: false })
              }
            >
              Decline
            </Button>
          </div>
        </div>
      ))}
      {data?.can_create && (
        <form
          className="panel padded narrow"
          onSubmit={(e) => {
            e.preventDefault();
            void action("/v1/organisations", { name, county });
          }}
        >
          <h2>
            {data.organisations.length
              ? "Create another club workspace"
              : "Create your club workspace"}
          </h2>
          <Field label="Club or organisation name">
            <input
              required
              minLength={3}
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
          </Field>
          <Field label="County">
            <select value={county} onChange={(e) => setCounty(e.target.value)}>
              {counties.map((c) => (
                <option key={c}>{c}</option>
              ))}
            </select>
          </Field>
          <Button disabled={busy} type="submit">
            Create workspace
          </Button>
        </form>
      )}
      {data && (
        <Field label="Choose team to manage">
          <select
            value={
              selected ||
              (data.organisations.length === 1 ? data.organisations[0].id : "")
            }
            disabled={busy}
            onChange={(e) => {
              setSelected(e.target.value);
              setEmail("");
              setRole("manager");
            }}
          >
            <option value="">Choose a team</option>
            {data.organisations.map((o: any) => (
              <option key={o.id} value={o.id}>
                {o.name} · {o.role}
              </option>
            ))}
          </select>
        </Field>
      )}
      {data && !data.can_create && (
        <p className="notice">
          You have reached the {data.membership_limit}-organisation limit.
          Contact support before joining another team.
        </p>
      )}
      {data?.organisations
        .filter(
          (o: any) =>
            o.id ===
            (selected ||
              (data.organisations.length === 1
                ? data.organisations[0].id
                : "")),
        )
        .map((o: any) => (
          <section className="panel padded" key={o.id}>
            <div className="row between">
              <h2>{o.name}</h2>
              <Badge>{o.role}</Badge>
            </div>
            <OwnershipHandover
              key={o.id}
              org={o}
              request={api}
              refresh={reload}
            />
            {o.members.map((m: any) => (
              <div className="list-row" key={m.user_id}>
                <span className="avatar">{m.full_name[0]}</span>
                <div className="grow">
                  <strong>{m.full_name}</strong>
                  <small>{m.email}</small>
                </div>
                <Badge tone="neutral">{m.role}</Badge>
                {o.role === "owner" && m.role !== "owner" && (
                  <Button
                    disabled={busy}
                    className="secondary small-button"
                    onClick={() =>
                      action(`/v1/organisations/${o.id}/members/${m.user_id}`, {
                        role: "remove",
                      })
                    }
                  >
                    Remove
                  </Button>
                )}
              </div>
            ))}
            {o.role === "owner" && (
              <form
                className="stack"
                onSubmit={(e) => {
                  e.preventDefault();
                  void action(`/v1/organisations/${o.id}/invite`, {
                    email,
                    role,
                  });
                }}
              >
                <h3>Invite a teammate</h3>
                <p>
                  Invite an existing or new teammate by email. They must verify
                  that email and accept before gaining access. Invitations
                  expire after seven days.
                </p>
                <div className="form-grid">
                  <Field label="Email address">
                    <input
                      type="email"
                      required
                      value={email}
                      onChange={(e) => setEmail(e.target.value)}
                    />
                  </Field>
                  <Field label="Role">
                    <select
                      value={role}
                      onChange={(e) => setRole(e.target.value)}
                    >
                      <option value="manager">
                        Manager — manage cover requests
                      </option>
                      <option value="finance">
                        Finance — assigned payments
                      </option>
                    </select>
                  </Field>
                </div>
                <Button disabled={busy} type="submit">
                  Send invitation
                </Button>
              </form>
            )}
            {o.role === "owner" && o.sent_invitations?.length > 0 && (
              <div className="stack team-invitations">
                <h3>Sent invitations</h3>
                <p className="muted small">
                  Showing the latest 50 invitations, with pending requests
                  first.
                </p>
                {o.sent_invitations.map((i: any) => (
                  <article className="quote-card" key={i.id}>
                    <div className="row between wrap">
                      <strong className="wrap-anywhere">
                        {i.invitee_email}
                      </strong>
                      <Badge tone="neutral">{i.status}</Badge>
                    </div>
                    <p>
                      {i.role} · Expires{" "}
                      {new Date(i.expires_at).toLocaleString("en-IE", {
                        timeZone: "Europe/Dublin",
                      })}{" "}
                      (Ireland)
                    </p>
                    {i.status === "pending" && (
                      <div className="row gap wrap">
                        <Button
                          disabled={busy}
                          className="secondary small-button"
                          onClick={() =>
                            action(
                              `/v1/organisations/${o.id}/invitations/${i.id}/resend`,
                              {},
                            )
                          }
                        >
                          Resend invitation
                        </Button>
                        <Button
                          disabled={busy}
                          className="secondary small-button"
                          onClick={() =>
                            action(
                              `/v1/organisations/${o.id}/invitations/${i.id}/revoke`,
                              {},
                            )
                          }
                        >
                          Revoke invitation
                        </Button>
                      </div>
                    )}
                  </article>
                ))}
              </div>
            )}
          </section>
        ))}
    </>
  );
}
function Preferences() {
  const { me, refresh, notify } = useApp();
  const [v, setV] = useState(me.notifications);
  return (
    <>
      <PageTitle
        title="Notification preferences"
        subtitle="Stay in the loop, on your terms."
      />
      <section className="panel padded narrow">
        <h2>Workspace access</h2>
        <Link href="/staff-invitations" className="button secondary">
          Staff invitations
        </Link>
        <p>
          {me.is_admin
            ? "Administrator access"
            : me.staff_permissions?.length
              ? me.staff_permissions.join(" · ") + " staff access"
              : "Standard account access — no staff permissions"}
        </p>
        <p>
          Staff access requires authenticator verification. Contact support if
          you did not expect an access change.
        </p>
        <Button className="secondary" onClick={() => void refresh()}>
          Refresh workspace access
        </Button>
      </section>
      <section className="panel padded narrow">
        <h2>Choose your updates</h2>
        {[
          [
            "discovery",
            "Matching opportunities",
            "New fixtures and roles that match your profile.",
          ],
          [
            "messages",
            "Message emails",
            "Email for every released message, even while you are online.",
          ],
          [
            "push",
            "Mobile push notifications",
            "Preference saved. Device delivery requires the native provider setup.",
          ],
        ].map(([k, t, d]) => (
          <label className="preference" key={k}>
            <div>
              <strong>{t}</strong>
              <p>{d}</p>
            </div>
            <input
              type="checkbox"
              role="switch"
              checked={v[k]}
              onChange={(e) => setV({ ...v, [k]: e.target.checked })}
            />
          </label>
        ))}
        <p className="notice">
          Essential booking, payment, security and verification updates remain
          enabled. Push notifications are unavailable.{" "}
          {process.env.NEXT_PUBLIC_PITCHSIDE_HOSTED === "1"
            ? "Emails go to your account address."
            : "Email is captured locally."}
        </p>
        <Button
          onClick={async () => {
            try {
              await api("/v1/preferences", "PATCH", v);
              await refresh();
              notify("Preferences saved.");
            } catch (e: any) {
              notify(e.message);
            }
          }}
        >
          Save preferences
        </Button>
      </section>
      <SecurityActivity key={`security-${me.id}`} request={api} />
      <AccountSessions key={`sessions-${me.id}`} request={api} />
      <EmailIdentity key={me.id} request={api} />
      <AccountExport request={api} />
      <AccountDeletion request={api} />
    </>
  );
}
function Earnings() {
  const { data, loading, error } = useData("/v1/earnings");
  if (loading) return <Loading />;
  if (error) return <ErrorBox>{error}</ErrorBox>;
  const sum = (status: string) =>
    data
      ?.filter((b: any) => b.payout_status === status)
      .reduce((a: number, b: any) => a + b.fee, 0) || 0;
  return (
    <>
      <PageTitle
        title="Your earnings"
        subtitle="A clear view of your fixture fees and payout status."
      />
      <p className="notice">
        Local simulator: these totals demonstrate the ledger. No real funds are
        held or paid out.
      </p>
      <div className="stats-grid">
        {[
          ["Pending", sum("pending")],
          ["Paid", sum("paid")],
          ["Paused", sum("paused")],
        ].map(([t, n]) => (
          <div className="stat-card" key={t}>
            <Wallet />
            <strong>{money(Number(n))}</strong>
            <span>{t}</span>
          </div>
        ))}
      </div>
      <div className="panel">
        {data?.map((b: any) => (
          <Link href={`/bookings/${b.id}`} className="list-row" key={b.id}>
            <div className="grow">
              <strong>{b.title}</strong>
              <small>{b.organisation_name || "Personal request"}</small>
              <small>{date(b.starts_at)}</small>
            </div>
            <Badge tone="neutral">
              {b.transfer?.amount_reversed > 0
                ? `Transfer reversed: €${(b.transfer.amount_reversed / 100).toFixed(2)} · support review`
                : b.payout_status === "released"
                  ? "Transfer accepted · bank payout pending"
                  : label(b.payout_status)}
            </Badge>
            <strong>{money(b.fee)}</strong>
          </Link>
        ))}
      </div>
      {!data?.length && (
        <Empty
          title="Your earnings will appear here"
          body="Confirmed fixture fees and their payout status stay visible in your workspace."
        />
      )}
    </>
  );
}
function Admin() {
  const searchParams = useSearchParams();
  const knownTabs = adminSectionKeys;
  const tab = knownTabs.includes(searchParams.get("tab") || "")
    ? searchParams.get("tab")!
    : "overview";
  const { me, notify } = useApp(),
    {
      data: summary,
      error: summaryError,
      reload: reloadSummary,
    } = useData(me?.is_admin ? "/v1/admin" : null),
    [actionBusy, setActionBusy] = useState(false),
    [reconciling, setReconciling] = useState<string | null>(null),
    [reconciliation, setReconciliation] = useState<Record<string, string>>({}),
    [notes, setNotes] = useState<Record<string, string>>({});
  const queue = useAdminQueue(
    [
      "bulk_history",
      "articles",
      "content_changes",
      "staff_invitations",
      "email_capacity",
      "auth_email",
      "guest_email",
      "connect_accounts",
      "transfers",
      "bank_payouts",
    ].includes(tab)
      ? ""
      : tab,
    api,
    !!me?.is_admin,
  );
  const data = queue.data ? { [tab]: queue.data.items } : null;
  const error = queue.error || summaryError;
  const reload = async () => {
    await Promise.all([reloadSummary(), queue.reload()]);
  };
  async function reconcile(id: string) {
    if (reconciling) return;
    setReconciling(id);
    try {
      const result = await api(
        `/v1/admin/deliveries/${id}/reconcile`,
        "POST",
        {},
      );
      setReconciliation((current) => ({ ...current, [id]: result.message }));
      await reload();
      notify(result.message);
    } catch (e: any) {
      setReconciliation((current) => ({ ...current, [id]: e.message }));
      notify(e.message);
    } finally {
      setReconciling(null);
    }
  }
  async function act(path: string, body: any) {
    if (actionBusy || reconciling) return;
    setActionBusy(true);
    try {
      await api(path, "POST", body);
      await reload();
      notify("Review saved and audit recorded.");
    } catch (e: any) {
      notify(e.message);
    } finally {
      setActionBusy(false);
    }
  }
  if (!me?.is_admin) return <ErrorBox>Administrator access required.</ErrorBox>;
  return (
    <div className="admin-console">
      {!(tab === "clubs" && searchParams.get("club")) && (
        <PageTitle
          title={
            tab === "overview" ? "Admin overview" : adminSectionLabels[tab]
          }
          subtitle={
            tab === "content_changes"
              ? "Review recorded content changes and open the current editor."
              : tab === "articles"
                ? "Write, preview and publish articles shared by the website and app."
                : tab === "bulk_history"
                  ? "Review completed account actions and recover their saved results."
                  : tab === "staff_invitations"
                    ? "Invite department members and review their access proposals."
                    : tab === "analytics"
                      ? "Understand marketplace activity, fixture conversion and demand across Ireland."
                      : tab === "marketplace_settings"
                        ? "Manage pricing and booking timing with draft, scheduling and version history."
                        : tab === "policy_pages"
                          ? "Edit, preview and version the policy pages shown on web and app."
                          : tab === "content"
                            ? "Manage the words and imagery visitors see across the website and app."
                            : tab === "badges"
                              ? "Recognise community contributions and manage awarded badges."
                              : tab === "flags"
                                ? "Review flagged accounts and jobs, with a reason for every decision."
                                : [
                                      "directory",
                                      "practitioners",
                                      "clubs",
                                    ].includes(tab)
                                  ? "Find accounts, review their history and manage marketplace access."
                                  : "Review marketplace activity and manage day-to-day operations."
          }
          action={<Badge tone="amber">Local environment</Badge>}
        />
      )}
      {error && <ErrorBox>{error}</ErrorBox>}
      {tab === "provider_events" && <ProviderRecovery request={api} />}
      {queue.name && (
        <AdminQueueControls queue={queue} busy={actionBusy || !!reconciling} />
      )}
      {tab === "clubs" && searchParams.get("club") ? (
        <AdminClubWorkspace
          key={searchParams.get("club")!}
          id={searchParams.get("club")!}
          api={api}
        />
      ) : tab === "content_changes" ? (
        <EditorialChanges key={me.id} api={api} />
      ) : tab === "articles" ? (
        <AdminArticles key={me.id} api={api} />
      ) : tab === "bulk_history" ? (
        <AdminBulkHistory key={me.id} api={api} />
      ) : tab === "staff_invitations" ? (
        <StaffInvitations key={me.id} request={api} administrator />
      ) : tab === "flags" ? (
        <AdminFlags
          key={
            searchParams.get("flag") || searchParams.get("target") || "flags"
          }
          api={api}
        />
      ) : tab === "policy_pages" ? (
        <AdminPolicyPages
          key={searchParams.get("policy") || "platform"}
          api={api}
        />
      ) : tab === "analytics" ? (
        <AdminAnalytics api={api} />
      ) : tab === "marketplace_settings" ? (
        <AdminMarketplaceSettings api={api} />
      ) : ["content", "badges"].includes(tab) ? (
        <AdminContentTrust key={tab} view={tab} api={api} />
      ) : tab === "bank_payouts" ? (
        <BankPayouts request={api} administrator />
      ) : tab === "transfers" ? (
        <Transfers
          key={searchParams.get("q") || ""}
          request={api}
          initialQuery={searchParams.get("q") || ""}
        />
      ) : tab === "connect_accounts" ? (
        <ConnectOperations request={api} />
      ) : tab === "email_capacity" ? (
        <EmailCapacity key={me.id} request={api} />
      ) : tab === "auth_email" ? (
        <AuthEmailOperations key={me.id} request={api} />
      ) : tab === "guest_email" ? (
        <GuestEmailOperations request={api} />
      ) : tab === "message_reports" ? (
        <MessageReports request={api} administrator />
      ) : tab === "privacy" ? (
        <AdminPrivacy request={api} />
      ) : tab === "credentials" ? (
        <AdminCredentials request={api} notify={notify} onChange={reload} />
      ) : [
          "overview",
          "jobs",
          "bookings",
          "finance",
          "directory",
          "practitioners",
          "clubs",
        ].includes(tab) ? (
        <AdminManagement
          key={`${tab}:${tab === "directory" ? searchParams.get("account") || "" : ""}`}
          view={["practitioners", "clubs"].includes(tab) ? "directory" : tab}
          directoryKind={
            tab === "practitioners"
              ? "practitioner"
              : tab === "clubs"
                ? "organisation"
                : tab === "directory"
                  ? "user"
                  : undefined
          }
          api={api}
          notify={notify}
          onChange={reload}
        />
      ) : !data ? (
        error ? null : (
          <Loading />
        )
      ) : (
        <fieldset
          disabled={actionBusy || !!reconciling}
          className="panel padded admin-action-scope"
        >
          {data[tab].length === 0 ? (
            <Empty
              title="Queue clear"
              body="Items needing attention will appear here."
            />
          ) : (
            data[tab].map((x: any, i: number) => (
              <article className="admin-item" key={x.id || i}>
                {tab === "completion_reviews" ? (
                  <>
                    <div className="row between">
                      <h3>{x.title}</h3>
                      <Badge tone="amber">Confirmation overdue</Badge>
                    </div>
                    <p>
                      Fixture ended {date(x.ends_at)} at {time(x.ends_at)}.
                      Flagged for review {date(x.escalated_at)}.
                    </p>
                    <p className="small muted">
                      The requester has not confirmed completion. Review the
                      booking and contact the parties. This alert does not
                      establish a dispute or authorise a payout.
                    </p>
                    <Link
                      className="button secondary small-button"
                      href={`/bookings/${x.id}`}
                    >
                      Review booking
                    </Link>
                    <Field label="Reason to open a review case">
                      <textarea
                        value={notes[x.id] || ""}
                        onChange={(e) =>
                          setNotes({ ...notes, [x.id]: e.target.value })
                        }
                        minLength={10}
                        placeholder="Record the issue that needs investigation"
                      />
                    </Field>
                    <Button
                      className="secondary small-button"
                      disabled={(notes[x.id] || "").trim().length < 10}
                      onClick={() =>
                        act(`/v1/bookings/${x.id}/cases`, {
                          category: "dispute",
                          description: notes[x.id],
                        })
                      }
                    >
                      Open review case and pause payout
                    </Button>
                  </>
                ) : tab === "payouts" ? (
                  <>
                    <div className="row between">
                      <h3>{x.title}</h3>
                      <Badge>{label(x.payout_status)}</Badge>
                    </div>
                    <p>
                      {x.full_name} · {money(x.fee)}
                    </p>
                    {x.has_open_case ? (
                      <p className="notice">
                        Resolve the open case before releasing a payout.
                      </p>
                    ) : x.status === "completed" &&
                      x.payout_status === "pending" &&
                      x.payment_provider === "local_simulator" ? (
                      <>
                        <p className="small muted">
                          Local simulation only. No money will be transferred.
                        </p>
                        <Button
                          onClick={() =>
                            act(`/v1/admin/bookings/${x.id}/payout`, {
                              simulate: true,
                            })
                          }
                        >
                          Simulate payout
                        </Button>
                      </>
                    ) : (
                      <p className="small muted">No payout action available.</p>
                    )}
                  </>
                ) : tab === "messages" ? (
                  <>
                    <h3>{x.title}</h3>
                    <p className="preserve">{x.body}</p>
                    <p className="notice">
                      Check for names, contact details, identifying attachments
                      or sensitive medical details before releasing.
                    </p>
                    <div className="row gap">
                      <Button
                        disabled={x.conversation_state === "closed"}
                        onClick={() =>
                          act(`/v1/admin/messages/${x.id}`, { approve: true })
                        }
                      >
                        Release message
                      </Button>
                      <Button
                        className="secondary"
                        onClick={() =>
                          act(`/v1/admin/messages/${x.id}`, { approve: false })
                        }
                      >
                        Reject
                      </Button>
                    </div>
                    {x.conversation_state === "closed" && (
                      <p className="notice">
                        Conversation closed. Release is on hold until a
                        participant reopens it. You can still reject this
                        message.
                      </p>
                    )}
                  </>
                ) : tab === "cases" ? (
                  <>
                    <h3>
                      {x.title} · {label(x.category)}
                    </h3>
                    <Badge>{x.status}</Badge>
                    <p>{x.description}</p>
                    {x.provider_dispute_id && (
                      <div className="notice">
                        <strong>
                          Provider dispute: {label(x.provider_dispute_status)}
                        </strong>
                        <p>
                          Reported amount: {money(x.provider_dispute_amount)} ·{" "}
                          {x.provider_dispute_currency.toUpperCase()}
                        </p>
                        <p>
                          {
                            providerDeadlineLabels[
                              x.evidence_deadline_state as ProviderDeadlineState
                            ]
                          }
                        </p>
                        <p>
                          Latest provider snapshot. Verify the current deadline
                          and available actions in the provider dashboard.
                          Refresh this queue for the latest local state.
                        </p>
                        {x.evidence_due_at && (
                          <p>
                            Evidence deadline:{" "}
                            {new Date(x.evidence_due_at).toLocaleString(
                              "en-IE",
                              { timeZone: "Europe/Dublin" },
                            )}{" "}
                            (Ireland time)
                          </p>
                        )}
                        <p>
                          Provider status does not confirm a refund, balance
                          recovery or practitioner settlement.
                        </p>
                        <ProviderBalances caseId={x.id} request={api} />
                      </div>
                    )}
                    <Link
                      className="text-link"
                      href={`/bookings/${x.booking_id}`}
                    >
                      Review booking and linked cover
                    </Link>
                    <CaseEvidence
                      caseId={x.id}
                      request={api}
                      onChange={reload}
                      onReviewVersion={queue.updateCaseReviewVersion}
                    />
                    {x.payment_provider === "stripe_test" && (
                      <RefundRequests bookingId={x.booking_id} request={api} />
                    )}
                    {x.payment_provider === "stripe_test" &&
                    x.status !== "resolved" ? (
                      <p className="notice">
                        Reconcile the provider payment and practitioner
                        settlement before resolving this case. Simulator actions
                        are unavailable.
                      </p>
                    ) : x.status !== "resolved" ? (
                      <>
                        {!x.evidence_review_version && (
                          <p className="notice">
                            Open private case evidence before recording a
                            decision. Review all request and file pages.
                          </p>
                        )}
                        <Field label="Decision shared with booking participants">
                          <textarea
                            value={notes[x.id] || ""}
                            onChange={(e) =>
                              setNotes({ ...notes, [x.id]: e.target.value })
                            }
                          />
                        </Field>
                        <div className="row gap wrap">
                          <Button
                            disabled={!x.evidence_review_version}
                            onClick={() =>
                              act(`/v1/admin/cases/${x.id}`, {
                                action: "cancel_refund",
                                review_version: x.evidence_review_version || 0,
                                resolution: notes[x.id] || "",
                              })
                            }
                          >
                            Simulate cancellation & full refund
                          </Button>
                          <Button
                            className="secondary"
                            disabled={!x.evidence_review_version}
                            onClick={() =>
                              act(`/v1/admin/cases/${x.id}`, {
                                action: "resume",
                                review_version: x.evidence_review_version || 0,
                                resolution: notes[x.id] || "",
                              })
                            }
                          >
                            Resolve & resume
                          </Button>
                        </div>
                      </>
                    ) : (
                      <p>{x.resolution}</p>
                    )}
                  </>
                ) : tab === "payments" ? (
                  <>
                    <div className="row between">
                      <h3>{x.title}</h3>
                      <Badge
                        tone={
                          x.status === "review_required" ? "amber" : "neutral"
                        }
                      >
                        {label(x.status)}
                      </Badge>
                    </div>
                    <p>
                      {money(x.amount)} · {x.currency.toUpperCase()} · Stripe
                      sandbox
                    </p>
                    {x.review_reason && (
                      <p className="notice">
                        {label(x.review_reason)}. Reconcile the provider record
                        before changing cover or settlement.
                      </p>
                    )}
                    <p
                      className="small muted"
                      style={{ overflowWrap: "anywhere" }}
                    >
                      {x.provider_object_id || "Provider response pending"}
                    </p>
                    <RefundRequests bookingId={x.booking_id} request={api} />
                    <PaymentCancellation
                      bookingId={x.booking_id}
                      request={api}
                    />
                  </>
                ) : tab === "provider_events" ? (
                  <>
                    <div className="row between">
                      <h3>{x.event_type}</h3>
                      <Badge tone="amber">{label(x.status)}</Badge>
                    </div>
                    <p>
                      {x.error ? label(x.error) : "Waiting for processing"} ·{" "}
                      {x.attempts} attempt(s)
                    </p>
                    <p className="small muted">
                      {x.id} · {x.object_id}
                    </p>
                    <p className="notice">
                      Held events require provider reconciliation. Retrying a
                      client payment or using a simulator action does not settle
                      this event.
                    </p>
                  </>
                ) : tab === "outbox" ? (
                  <>
                    <div className="row between">
                      <h3>{x.event_type}</h3>
                      <Badge tone="amber">
                        {x.dead_lettered_at
                          ? "Held for review"
                          : "Retry scheduled"}
                      </Badge>
                    </div>
                    <p>
                      {x.error} · {x.attempts} planning attempt(s) ·{" "}
                      {x.replay_count} manual replay(s)
                    </p>
                    {x.queued_transport && (
                      <p className="small muted">
                        Queue handoff:{" "}
                        {label(x.publication_status || "waiting")} ·{" "}
                        {x.publication_attempts || 0} publish attempt(s). Replay
                        schedules a new event generation; it does not resend an
                        accepted email.
                      </p>
                    )}
                    {x.dead_lettered_at ? (
                      <>
                        <Field label="Cause resolved and replay reason">
                          <textarea
                            value={notes[x.id] || ""}
                            onChange={(e) =>
                              setNotes({ ...notes, [x.id]: e.target.value })
                            }
                          />
                        </Field>
                        <Button
                          disabled={(notes[x.id] || "").trim().length < 10}
                          onClick={() =>
                            act(`/v1/admin/outbox/${x.id}/retry`, {
                              reason: notes[x.id],
                            })
                          }
                        >
                          Replay event
                        </Button>
                      </>
                    ) : (
                      <p className="small muted">
                        Next attempt: {date(x.next_attempt_at)}{" "}
                        {time(x.next_attempt_at)}
                      </p>
                    )}
                  </>
                ) : tab === "contacts" ? (
                  <>
                    <h3>{x.name}</h3>
                    <Link
                      className="button secondary"
                      href={`/support-cases?id=${x.id}`}
                    >
                      Manage enquiry
                    </Link>
                    <p style={{ overflowWrap: "anywhere" }}>{x.email}</p>
                    <Badge>
                      {x.email_verified_at
                        ? "Mailbox verified"
                        : "Submitted address · not verified"}
                    </Badge>
                    <p>
                      {
                        contactTopicLabels[
                          x.topic as keyof typeof contactTopicLabels
                        ]
                      }
                    </p>
                    <p
                      style={{
                        whiteSpace: "pre-wrap",
                        overflowWrap: "anywhere",
                      }}
                    >
                      {x.message}
                    </p>
                    <p className="small muted">
                      {date(x.created_at)} {time(x.created_at)} (Ireland)
                    </p>
                    <p
                      className="small muted"
                      style={{ overflowWrap: "anywhere" }}
                    >
                      Reference: {x.id}
                    </p>
                  </>
                ) : tab === "incidents" ? (
                  <>
                    <div className="row between">
                      <h3>{incidentPresentation(x).title}</h3>
                      <Badge>{label(x.status)}</Badge>
                    </div>
                    <p>{incidentPresentation(x).detail}</p>
                    {x.security_report && (
                      <p>
                        Owner-reported activity alert · Account reference:{" "}
                        {x.security_report.user_id}. This report is not
                        confirmed compromise.
                      </p>
                    )}
                    {x.security_report?.public_note && (
                      <p style={{ whiteSpace: "pre-wrap" }}>
                        Owner response: {x.security_report.public_note}
                      </p>
                    )}
                    {x.security_report?.status === "in_review" && (
                      <>
                        <Field label="Response visible to account owner">
                          <textarea
                            maxLength={2000}
                            value={notes[`${x.id}:public`] || ""}
                            onChange={(e) =>
                              setNotes({
                                ...notes,
                                [`${x.id}:public`]: e.target.value,
                              })
                            }
                          />
                        </Field>
                        <p className="small muted">
                          Describe the review outcome and next steps. Closing
                          this review does not end sign-ins or certify the
                          account is safe.
                        </p>
                        <Button
                          disabled={
                            !!securityResponseError(
                              notes[`${x.id}:public`] || "",
                            )
                          }
                          onClick={() =>
                            act(
                              `/v1/admin/incidents/${x.id}/security-resolution`,
                              {
                                expected_version: x.security_report.version,
                                public_note: notes[`${x.id}:public`],
                              },
                            )
                          }
                        >
                          Complete security review
                        </Button>
                      </>
                    )}
                    {x.component === "email_capacity" && (
                      <Link
                        className="button secondary"
                        href="/admin?tab=email_capacity"
                      >
                        Review email capacity
                      </Link>
                    )}
                    {x.component === "auth_email" && (
                      <Link
                        className="button secondary"
                        href="/admin?tab=auth_email"
                      >
                        Review Auth emails
                      </Link>
                    )}
                    {x.component === "guest_email" && (
                      <Link
                        className="button secondary"
                        href="/admin?tab=guest_email"
                      >
                        Review guest emails
                      </Link>
                    )}
                    <p className="small muted">
                      Opened {date(x.opened_at)} {time(x.opened_at)} (Ireland)
                      <br />
                      Last observed {date(x.observed_at)} {time(x.observed_at)}{" "}
                      (Ireland)
                    </p>
                    <p className="small muted">
                      {x.status === "recovered"
                        ? incidentPresentation(x).recovery
                        : x.security_report
                          ? "Acknowledgement starts administrator review and notifies the account owner. Complete the review with an owner-visible response."
                          : "Acknowledgement records ownership. Monitoring confirms when the issue recovers."}
                    </p>
                    {x.status === "open" && x.acknowledgement_due_at && (
                      <p>
                        Acknowledge by {date(x.acknowledgement_due_at)}{" "}
                        {time(x.acknowledgement_due_at)} (Ireland)
                        {x.reminded_at && (
                          <>
                            <br />
                            Acknowledgement reminder issued.
                          </>
                        )}
                      </p>
                    )}
                    {x.acknowledged_at && (
                      <p>
                        Acknowledged {date(x.acknowledged_at)}{" "}
                        {time(x.acknowledged_at)}
                      </p>
                    )}
                    {x.status === "open" && (
                      <>
                        <Field label="Acknowledgement note">
                          <textarea
                            maxLength={1000}
                            value={notes[x.id] || ""}
                            onChange={(e) =>
                              setNotes({ ...notes, [x.id]: e.target.value })
                            }
                          />
                        </Field>
                        <Button
                          disabled={(notes[x.id] || "").trim().length < 10}
                          onClick={() =>
                            act(`/v1/admin/incidents/${x.id}/acknowledge`, {
                              revision: x.revision,
                              reason: notes[x.id],
                            })
                          }
                        >
                          Acknowledge incident
                        </Button>
                      </>
                    )}
                  </>
                ) : tab === "file_cleanup" ? (
                  <>
                    <div className="row between">
                      <h3>Private file cleanup</h3>
                      <Badge>{label(x.status)}</Badge>
                    </div>
                    <p className="small muted">
                      Record {x.id} · {x.attempts} attempt(s)
                    </p>
                    <p>
                      {x.error_code
                        ? label(x.error_code)
                        : "Removal is checked periodically to catch delayed uploads."}
                    </p>
                    {x.status === "failed" ? (
                      <>
                        <Field label="Reason for retry">
                          <textarea
                            value={notes[x.id] || ""}
                            onChange={(e) =>
                              setNotes({ ...notes, [x.id]: e.target.value })
                            }
                            maxLength={1000}
                          />
                        </Field>
                        <Button
                          disabled={(notes[x.id] || "").trim().length < 10}
                          onClick={() =>
                            act(`/v1/admin/file-cleanup/${x.id}/retry`, {
                              revision: x.revision,
                              reason: notes[x.id],
                            })
                          }
                        >
                          Retry private file cleanup
                        </Button>
                      </>
                    ) : (
                      <p className="small muted">
                        Next check: {date(x.next_attempt_at)}{" "}
                        {time(x.next_attempt_at)}
                      </p>
                    )}
                  </>
                ) : tab === "deliveries" ? (
                  <>
                    <div className="row between">
                      <h3>{x.title}</h3>
                      <Badge
                        tone={
                          x.status === "accepted" &&
                          ![
                            "bounced",
                            "complained",
                            "rejected",
                            "review",
                          ].includes(x.email_feedback_status)
                            ? "green"
                            : "neutral"
                        }
                      >
                        {x.channel} · {x.email_feedback_status || x.status}
                      </Badge>
                    </div>
                    <p>
                      {x.error ||
                        (
                          {
                            delivered:
                              "SES reports delivery to the recipient’s mail server. Reading is not confirmed.",
                            complained:
                              "SES reports a spam complaint. Further email to the original address is blocked.",
                            bounced:
                              "SES reports a bounce. Hard-bounced addresses are blocked from further email.",
                            rejected:
                              "SES reports that the message was rejected or could not be rendered.",
                            delayed:
                              "SES reports delayed delivery. The message will not be resent automatically.",
                          } as Record<string, string>
                        )[x.email_feedback_status] ||
                        `${x.status === "accepted" ? (x.channel === "push" ? "Accepted by push provider; device delivery is not confirmed" : x.email_provider === "ses" ? "Accepted by Amazon SES; recipient delivery is not confirmed" : x.email_provider === "smtp" ? "Accepted by SMTP provider; inbox delivery is not confirmed" : "Accepted by local mail capture") : label(x.status)} · ${x.attempts} attempt(s)`}
                    </p>
                    {x.channel === "push" && x.push_devices > 0 && (
                      <p className="small muted">
                        {x.push_devices} device(s) · {x.push_accepted} provider
                        accepted · {x.push_pending} pending · {x.push_failed}{" "}
                        failed · {x.push_ambiguous} uncertain. Provider
                        acceptance does not confirm device delivery. Uncertain
                        sends are held without automatic resend.
                      </p>
                    )}
                    {x.channel === "push" &&
                      x.push_service_accepted +
                        x.push_feedback_failed +
                        x.push_feedback_review >
                        0 && (
                        <p className="small muted">
                          Push service feedback: {x.push_service_accepted}{" "}
                          accepted by FCM/APNs · {x.push_feedback_failed}{" "}
                          delivery failed · {x.push_feedback_review} requiring
                          review. Service handoff does not confirm delivery to a
                          device or reading. Failed or conflicting feedback is
                          not resent automatically.
                        </p>
                      )}
                    {x.queued_transport && (
                      <p className="small muted">
                        Email queue handoff:{" "}
                        {label(x.publication_status || "pending")} ·{" "}
                        {x.publication_attempts || 0} publish attempt(s) ·{" "}
                        {x.attempts} email-send attempt(s).
                      </p>
                    )}
                    {x.reconciled_at && (
                      <p className="small muted">
                        Reconciled against local mail capture ·{" "}
                        {date(x.reconciled_at)} {time(x.reconciled_at)}. Local
                        capture does not confirm recipient delivery or reading.
                      </p>
                    )}
                    {x.channel === "email" && x.status === "ambiguous" && (
                      <>
                        <p className="small muted">
                          {x.email_provider === "ses"
                            ? "SES acceptance is uncertain. Provider event evidence is required; local mail capture cannot resolve this attempt. No automatic resend."
                            : x.email_provider === "smtp"
                              ? "SMTP acceptance is uncertain. Check the sending mailbox and recipient evidence before any manual resend. Local mail capture cannot resolve this attempt."
                              : x.has_attempt_snapshot
                                ? "Check this attempt against local mail capture. Missing or conflicting evidence keeps it held without resending."
                                : "This older attempt has no evidence snapshot and needs manual review. It cannot be safely resent."}
                        </p>
                        {x.has_attempt_snapshot && (
                          <Button
                            className="secondary small-button"
                            disabled={reconciling !== null}
                            onClick={() => reconcile(x.id)}
                          >
                            {reconciling === x.id
                              ? "Checking local capture…"
                              : "Check local capture"}
                          </Button>
                        )}
                      </>
                    )}
                    {reconciliation[x.id] && (
                      <p role="status" className="small">
                        {reconciliation[x.id]}
                      </p>
                    )}
                    {x.channel === "email" &&
                      x.status === "failed" &&
                      x.email_provider !== "ses" && (
                        <Button
                          className="secondary small-button"
                          onClick={() =>
                            act(`/v1/admin/deliveries/${x.id}/retry`, {})
                          }
                        >
                          Retry failed email
                        </Button>
                      )}
                    {x.channel === "email" &&
                      x.email_provider === "ses" &&
                      x.status === "failed" && (
                        <p className="small muted">
                          SES delivery is held for operator review. External
                          sending and provider retry are disabled in this local
                          environment.
                        </p>
                      )}
                  </>
                ) : tab === "reviews" ? (
                  <>
                    <h3>
                      {x.full_name} · {x.rating}/5
                    </h3>
                    <p>{x.body}</p>
                    <div className="row gap">
                      <Button
                        onClick={() =>
                          act(`/v1/admin/reviews/${x.id}`, { approve: true })
                        }
                      >
                        Publish review
                      </Button>
                      <Button
                        className="secondary"
                        onClick={() =>
                          act(`/v1/admin/reviews/${x.id}`, { approve: false })
                        }
                      >
                        Reject
                      </Button>
                    </div>
                  </>
                ) : (
                  <>
                    <strong>{x.event}</strong>
                    <p className="small muted">
                      {new Date(x.created_at).toLocaleString("en-IE")}
                    </p>
                  </>
                )}
              </article>
            ))
          )}
        </fieldset>
      )}
      {queue.data && (
        <AdminQueueNavigation
          queue={queue}
          busy={actionBusy || !!reconciling}
        />
      )}
    </div>
  );
}
function SupportCasePage() {
  const { me } = useApp();
  return me ? (
    <SupportCases
      key={me.id}
      request={api}
      manager={!!me.is_admin || !!me.staff_permissions?.includes("support")}
    />
  ) : null;
}
function Support() {
  const accountAttempt = useRef({ body: "", id: "" });
  const { me, notify } = useApp(),
    router = useRouter(),
    [body, setBody] = useState(""),
    [error, setError] = useState("");
  return (
    <div className="container section narrow">
      <PageTitle
        eyebrow="HERE TO HELP"
        title="Let’s get you sorted."
        subtitle="For questions about cover, your account or a booking, start here."
      />
      <div className="panel padded">
        <h2>Contact Pitchside Physio</h2>
        <p>
          For an existing booking, open the booking to request a cancellation or
          raise a dispute.
        </p>
        <ContactForm request={api} />
        {me && (
          <Link
            className="button secondary"
            style={{ marginTop: 24 }}
            href="/support-cases"
          >
            Your support cases
          </Link>
        )}
        {me ? (
          <details style={{ marginTop: 24 }}>
            <summary>Or start an account support conversation</summary>
            <form
              onSubmit={async (e) => {
                e.preventDefault();
                try {
                  const text = body.trim();
                  if (accountAttempt.current.body !== text)
                    accountAttempt.current = {
                      body: text,
                      id: crypto.randomUUID(),
                    };
                  const c = await api("/v1/support", "POST", {
                    body: text,
                    request_id: accountAttempt.current.id,
                  });
                  router.push(`/messages?thread=${c.id}`);
                } catch (e: any) {
                  setError(e.message);
                }
              }}
            >
              {error && <ErrorBox>{error}</ErrorBox>}
              <Field label="How can we help?">
                <textarea
                  rows={5}
                  required
                  minLength={10}
                  value={body}
                  onChange={(e) => setBody(e.target.value)}
                />
              </Field>
              <Button type="submit">Start support conversation</Button>
            </form>
          </details>
        ) : (
          <Link
            className="button secondary"
            style={{ marginTop: 24 }}
            href="/login?next=/support"
          >
            Sign in for account support
          </Link>
        )}
        <p className="small muted">
          This platform is for staffing and cover coordination. Do not submit
          patient records or emergency requests here.
        </p>
      </div>
    </div>
  );
}
function ResetPassword() {
  const [password, setPassword] = useState(""),
    [error, setError] = useState(""),
    [done, setDone] = useState(false),
    [busy, setBusy] = useState(false);
  return (
    <div className="container section narrow">
      <h1>Reset your password</h1>
      {done ? (
        <>
          <p>
            Your password has been changed. Sign in again with your new
            password.
          </p>
          <Link className="button" href="/login">
            Return to sign in
          </Link>
        </>
      ) : (
        <form
          className="panel padded"
          onSubmit={async (e) => {
            e.preventDefault();
            setBusy(true);
            setError("");
            try {
              const params = new URLSearchParams(window.location.hash.slice(1));
              await api("/auth/recover", "POST", {
                access_token: params.get("access_token"),
                refresh_token: params.get("refresh_token"),
                password,
              });
              window.history.replaceState(null, "", "/reset-password");
              setDone(true);
            } catch (e: any) {
              setError(e.message);
            } finally {
              setBusy(false);
            }
          }}
        >
          {error && <ErrorBox>{error}</ErrorBox>}
          <Field label="New password" hint="At least 12 characters.">
            <input
              type="password"
              autoComplete="new-password"
              minLength={12}
              required
              value={password}
              onChange={(e) => setPassword(e.target.value)}
            />
          </Field>
          <Button type="submit" disabled={busy}>
            Set new password
          </Button>
        </form>
      )}
    </div>
  );
}
function FinancePage() {
  const { me, notify } = useApp();
  if (!me || (!me.is_admin && !me.staff_permissions?.includes("finance")))
    return <ErrorBox>Finance workspace permission required.</ErrorBox>;
  return <FinanceWorkspace request={api} notify={notify} />;
}
function VerificationPage() {
  const { me, refresh, notify } = useApp();
  if (!me || (!me.is_admin && !me.staff_permissions?.includes("verification")))
    return <ErrorBox>Verification workspace permission required.</ErrorBox>;
  return (
    <>
      <PageTitle
        title="Credential verification"
        subtitle="Review private evidence, request information and record a decision."
      />
      <AdminCredentials
        request={api}
        notify={notify}
        onChange={refresh}
        workspacePath="/verification"
      />
    </>
  );
}
function Content() {
  const { me } = useApp();
  const path = usePathname();
  const parts = path.split("/").filter(Boolean);
  if (path === "/") return <Home />;
  if (path === "/jobs") return <Jobs />;
  if (parts[0] === "jobs" && parts[1])
    return me?.is_admin ? (
      <Workspace>
        <JobDetail id={parts[1]} />
      </Workspace>
    ) : (
      <JobDetail id={parts[1]} />
    );
  if (parts[0] === "edit-job" && parts[1])
    return (
      <Workspace>
        <EditJob id={parts[1]} />
      </Workspace>
    );
  if (path === "/verify-email") return <AuthPage key="verify" verify />;
  if (path === "/login" || path === "/register")
    return <AuthPage key={path} register={path === "/register"} />;
  if (path === "/closure-submitted")
    return (
      <div className="container section narrow">
        <h1>Account closure submitted</h1>
        <p>
          If your confirmation was accepted, sign-in access is disabled and
          cleanup is in progress. A completion email will follow when cleanup
          finishes.
        </p>
        <p>
          Booking, payment and other retained records still require retention
          review. This is not confirmation of complete erasure.
        </p>
        <p>
          For help, contact{" "}
          <Link href="/support">Pitchside support</Link>.
        </p>
        <Link href="/" className="button">
          Return home
        </Link>
      </div>
    );
  if (path === "/support") return <Support />;
  if (path === "/finance")
    return (
      <Workspace>
        <FinancePage />
      </Workspace>
    );
  if (path === "/verification")
    return (
      <Workspace>
        <VerificationPage />
      </Workspace>
    );
  if (path === "/support-cases")
    return (
      <Workspace>
        <SupportCasePage />
      </Workspace>
    );
  if (parts[0] === "articles")
    return <PublicArticles key={path} slug={parts[1]} />;
  if (path === "/policies")
    return <PublicPolicyPage key="platform" slug="platform" />;
  if (path.startsWith("/policies/") && isPolicySlug(path.slice(10)))
    return (
      <PublicPolicyPage
        key={path}
        slug={
          path.slice(
            10,
          ) as import("@pitchside/contracts/policy-pages").PolicySlug
        }
      />
    );
  if (path === "/how-it-works" || path === "/about" || path === "/faq")
    return <PublicInformationPage page={path} />;
  if (path === "/reset-password") return <ResetPassword />;
  const screens: Record<string, React.ReactNode> = {
    "/dashboard": <Dashboard />,
    "/my-jobs": <MyJobs />,
    "/post-job": <PostJob />,
    "/bookings": <BookingList />,
    "/quotes": <Quotes />,
    "/messages": <Messages />,
    "/message-reports": <MessageReports request={api} />,
    "/notifications": <Notifications />,
    "/profile": <Profile />,
    "/settings": <Preferences />,
    "/staff-invitations": <OwnStaffInvitations />,
    "/payout-settings": <PayoutAccount request={api} />,
    "/organisation": <Organisation />,
    "/payment-requests": <PaymentRequests request={api} />,
    "/advert-payments": <AdvertPayments request={api} />,
    "/applications": <MyApplications request={api} />,
    "/availability": <Availability />,
    "/earnings": <Earnings />,
    "/admin": <Admin />,
  };
  if (parts[0] === "advert-payments" && parts[1])
    return (
      <Workspace>
        <AdvertPaymentDetail key={parts[1]} request={api} id={parts[1]} />
      </Workspace>
    );
  if (parts[0] === "bookings" && parts[1])
    return (
      <Workspace>
        <BookingDetail id={parts[1]} />
      </Workspace>
    );
  if (screens[path]) return <Workspace>{screens[path]}</Workspace>;
  return (
    <div className="container section">
      <Empty
        title="Page not found"
        body="Let’s get you back to the sidelines."
        action={
          <Link href="/" className="button">
            Go home
          </Link>
        }
      />
    </div>
  );
}
export default function Platform() {
  return (
    <RouteFrame>
      <Suspense fallback={<RouteLoading />}>
        <Content />
      </Suspense>
    </RouteFrame>
  );
}

export function PlatformShell({ children }: { children: React.ReactNode }) {
  const [me, setMe] = useState<any>(null),
    [loading, setLoading] = useState(true),
    [toast, setToast] = useState("");
  const path = usePathname();
  const lastPath = useRef(path);
  const refreshVersion = useRef(0);
  const refresh = useCallback(async () => {
    const version = ++refreshVersion.current;
    try {
      const value = await api("/v1/me");
      if (version === refreshVersion.current) setMe(value);
    } catch {
      if (version === refreshVersion.current) setMe(null);
    } finally {
      if (version === refreshVersion.current) setLoading(false);
    }
  }, []);
  useEffect(() => {
    // Keep signed-in permissions current without unmounting the next screen.
    if (lastPath.current !== path && me) void refresh();
    lastPath.current = path;
  }, [path, me, refresh]);
  useEffect(() => {
    void refresh();
    const revalidate = () => {
      if (document.visibilityState !== "visible") return;
      // Returning from an embedded map fires window focus. Revalidate in the
      // background so a same-session draft is not unmounted before its click.
      // A changed/expired account still clears or rekeys the workspace.
      void refresh();
    };
    const changed = (event: StorageEvent) => {
      if (event.key === "pitchside-session-change") {
        setMe(null);
        revalidate();
      }
    };
    window.addEventListener("storage", changed);
    window.addEventListener("focus", revalidate);
    document.addEventListener("visibilitychange", revalidate);
    return () => {
      ++refreshVersion.current;
      window.removeEventListener("storage", changed);
      window.removeEventListener("focus", revalidate);
      document.removeEventListener("visibilitychange", revalidate);
    };
  }, [refresh]);
  useEffect(() => {
    if (toast) {
      const t = setTimeout(() => setToast(""), 6000);
      return () => clearTimeout(t);
    }
  }, [toast]);
  return (
    <Context.Provider value={{ me, loading, refresh, notify: setToast }}>
      <Header />
      {children}
      <Footer />
      {toast && (
        <div className="toast" role="status">
          <CheckCircle2 size={19} />
          {toast}
          <button
            aria-label="Dismiss notification"
            onClick={() => setToast("")}
          >
            <X size={16} />
          </button>
        </div>
      )}
    </Context.Provider>
  );
}

function OwnStaffInvitations() {
  const { me, refresh } = useApp();
  return me ? (
    <StaffInvitations key={me.id} request={api} onAccepted={refresh} />
  ) : null;
}
