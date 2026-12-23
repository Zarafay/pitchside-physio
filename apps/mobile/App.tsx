import { StudentProfile } from "./src/features/student-profile";
import { TravelPreferences } from "./src/features/travel-preferences";
import { MapPointPicker } from "./src/features/map-point-picker";
import { venuePoint } from "@pitchside/contracts/travel";
import { ProfileEditor } from "./src/features/profile-editor";
import { minimumFeeHint } from "@pitchside/contracts/profile";
import { StaffInvitationsScreen } from "./src/features/staff-invitations";
import { EditorialChanges } from "./src/features/editorial-changes";
import { Articles } from "./src/features/articles";
import { PolicyPages } from "./src/features/policy-pages";
import { isPolicySlug } from "@pitchside/contracts/policy-pages";
import { ModerationFlags } from "./src/features/moderation-flags";
import { useMarketplacePolicy } from "@pitchside/contracts/use-marketplace-policy";
import {
  RecognitionBadges,
  RecognitionBadgeList,
} from "./src/features/recognition-badges";
import { EmailCapacity } from "./src/features/email-capacity";
import { OpportunityDiscovery } from "./src/features/opportunity-discovery";
import {
  StaffWorkspace,
  StaffWorkspaceLink,
} from "./src/features/staff-workspace";
import { hasStaffWorkspace } from "./src/features/staff-workspace-options";
import {
  AdvertPayments,
  AdvertPaymentDetail,
} from "./src/features/advert-payments";
import { FinanceWorkspace } from "./src/features/finance-workspace";
import { VerificationWorkspace } from "./src/features/verification-workspace";
import { StaffAccessScreen } from "./src/features/staff-access";
import { BankPayouts } from "./src/features/bank-payouts";
import { Transfers } from "./src/features/transfers";
import { ConnectOperations } from "./src/features/connect-operations";
import { AuthEmailOperations } from "./src/features/auth-email-operations";
import { GuestEmailOperations } from "./src/features/guest-email-operations";
import { ContactForm, AdminContacts } from "./src/features/contact";
import { OperationalIncidents } from "./src/features/operational-incidents";
import { MatchdayHero } from "./src/features/matchday-hero";
import { GuestHome } from "./src/features/guest-home";
import { SupportCaseScreen } from "./src/features/support-cases";
import { RouteBackButton } from "./src/components/route-navigation";
import { AppIcon, type AppIconName } from "./src/components/app-icon";
import { isMobileDestination } from "@pitchside/contracts/navigation";
import { MessageReports, ReportMessage } from "./src/features/message-reports";
import { CredentialInformation } from "./src/features/credential-information";
import {
  replacementAcknowledgements,
  replacementFormValues,
  replacementDetails,
} from "@pitchside/contracts/replacement";
import { MessageHistory } from "./src/features/message-history";
import { useConversation } from "@pitchside/contracts/use-conversation";
import { isInfoPage, infoTitles, selectedCover } from "./src/discovery";
import { PublicInfo, ExploreLinks } from "./src/features/public-info";
import { hosted, mobileConversationSocket } from "./src/api-url";
import { useForeground } from "./src/components/use-foreground";
import {
  arrivalOptions,
  defaultCoverTimes,
  coverSchedule,
  coverPreview,
  responsibilities,
} from "@pitchside/contracts/cover";
import { useVenueSearch } from "@pitchside/contracts/use-venue-search";
import { CoverCounty, CoverOptions } from "./src/features/cover-options";
import { PostingContext } from "./src/features/posting-context";
import { ProfilePhoto } from "./src/features/profile-photo";
import React, { useEffect, useState, useCallback, useRef } from "react";
import {
  router,
  usePathname,
  useIsFocused,
  useLocalSearchParams,
} from "expo-router";
import { irelandToUTC } from "@pitchside/contracts/time";
import { useSession } from "./src/components/session";
import { AdminMFA } from "./src/features/admin-mfa";
import { PasswordRecovery } from "./src/features/password-recovery";
import { AccountOnboarding } from "./src/features/account-onboarding";
import { AdvertPeriod } from "./src/features/advert-period";
import { MyApplications } from "./src/features/applications";
import { OrganisationTeam } from "./src/features/organisation";
import { PayerManagement } from "./src/features/payer-management";
import { AccountSettings } from "./src/features/account-settings";
import { PayoutAccount } from "./src/features/payout-account";
import { BookingDetail } from "./src/features/booking-detail";
import { mobileNotificationRoute } from "@pitchside/contracts/notification-route";
import {
  ScrollView,
  View,
  Text,
  TextInput,
  Pressable,
  StyleSheet,
  ActivityIndicator,
  Platform,
  RefreshControl,
  useWindowDimensions,
} from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { StatusBar } from "expo-status-bar";
import * as DocumentPicker from "expo-document-picker";
import { File } from "expo-file-system";
import * as Crypto from "expo-crypto";
const money = (n: number) => `€${(n / 100).toFixed(0)}`;
const when = (s: string) =>
  new Date(s).toLocaleString("en-IE", {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    timeZone: "Europe/Dublin",
  });
const label = (s: string) => s.replaceAll("_", " ");
export default function App() {
  const { generation } = useSession();
  const { screen, replacement, cover } = useLocalSearchParams();
  // Scope forms, private results and scroll position to this route and login.
  return (
    <Workspace key={JSON.stringify([generation, screen, replacement, cover])} />
  );
}
function Workspace() {
  const { width } = useWindowDimensions();
  const {
    session,
    me,
    setMe,
    persist,
    restored,
    request,
    signOut,
    generation,
    dataRevision,
    isCurrentSession,
  } = useSession();
  const pathname = usePathname();
  const { data: pricing } = useMarketplacePolicy(request, pathname);
  const searchParams = useLocalSearchParams<{
    message?: string;
    id?: string;
    report?: string;
    replacement?: string;
    filter?: string;
    view?: string;
    tab?: string;
    account?: string;
    next?: string;
    q?: string;
    flag?: string;
    section?: string;
    sport?: string;
    county?: string;
    cover?: string;
  }>();
  const scroll = useRef<React.ElementRef<typeof ScrollView>>(null);
  const returnPath =
    typeof searchParams.next === "string" &&
    isMobileDestination(searchParams.next)
      ? searchParams.next
      : "";
  const authPath = (path: string) =>
    returnPath ? path + "?next=" + encodeURIComponent(returnPath) : path;
  const [viewport, setViewport] = useState({ y: 0, height: 0 });
  const scrollToMessage = useCallback(
    (y: number) => scroll.current?.scrollTo({ y, animated: false }),
    [],
  );
  const focused = useIsFocused();
  const replacementId =
    typeof searchParams.replacement === "string"
      ? searchParams.replacement
      : null;
  const [replacement, setReplacement] = useState<any>(null);
  const [replacementAck, setReplacementAck] = useState<Record<string, boolean>>(
    {},
  );
  const [replacementKey] = useState(() =>
    replacementId ? Crypto.randomUUID() : "",
  );
  const loadedReplacement = useRef("");
  const tab =
    (
      {
        "": "Home",
        discover: "Discover",
        jobs: "Discover",
        bookings: "Bookings",
        messages: "Messages",
        "message-reports": "Messages",
        admin: "Profile",
        verification: "Profile",
        support: "Profile",
        "support-cases": "Messages",
        updates: "Updates",
        profile: "Profile",
        "payment-requests": "Profile",
        "advert-payments": "Profile",
        organisation: "Profile",
        applications: "Profile",
        requests: "Requests",
      } as Record<string, string>
    )[pathname.split("/")[1]] || "Unknown";
  function setTab(value: string) {
    router.dismissTo(
      (value === "Home" ? "/" : "/" + value.toLowerCase()) as any,
    );
  }
  const [selectedProfileSection, setProfileSection] = useState("About");
  const profileSection =
    searchParams.section === "credentials" && me?.is_practitioner
      ? "Credentials"
      : selectedProfileSection;
  const [jobLoading, setJobLoading] = useState(true);
  const [jobError, setJobError] = useState("");
  const [jobRevision, setJobRevision] = useState(0);
  const [jobs, setJobs] = useState<any[]>([]),
    [bookings, setBookings] = useState<any[]>([]),
    [ownRequests, setOwnRequests] = useState<any[]>([]),
    [notes, setNotes] = useState<any[]>([]),
    [threads, setThreads] = useState<any[]>([]),
    [job, setJob] = useState<any>(null),
    [body, setBody] = useState(""),
    [email, setEmail] = useState(""),
    [password, setPassword] = useState(""),
    [amount, setAmount] = useState(""),
    [error, setError] = useState(""),
    [busy, setBusy] = useState(false),
    [ready, setReady] = useState(!session),
    [rates, setRates] = useState(""),
    [availability, setAvailability] = useState("");
  const [credentialKind, setCredentialKind] = useState("qualification"),
    [credentialLabel, setCredentialLabel] = useState(""),
    [credentialExpiry, setCredentialExpiry] = useState(""),
    [credentials, setCredentials] = useState<any[]>([]);
  const [candidates, setCandidates] = useState<any[]>([]),
    [newRequest, setNewRequest] = useState(
      () =>
        pathname === "/requests" &&
        (!!replacementId || !!selectedCover(searchParams.cover)),
    ),
    [step, setStep] = useState(0);
  const [form, setForm] = useState<any>({
    organisation_id: "",
    organisation_label: "",
    cover_type: replacementId
      ? "fixture"
      : (selectedCover(searchParams.cover) ?? "fixture"),
    title: "",
    sport: "Rugby",
    county: "Dublin",
    venue: "",
    ...defaultCoverTimes,
    application_cutoff: "",
    duties: ["Pitchside first aid"],
    profession: "Physiotherapist",
    description: "",
    budget: "",
    contact_name: "",
    contact_phone: "",
  });
  const [teamName, setTeamName] = useState("");
  const [teamCounty, setTeamCounty] = useState("Dublin");
  const newTeam = step === 0 && form.organisation_id === "new-team";
  const preview = coverPreview(form, replacement?.template);
  const setPoint = (p: ReturnType<typeof venuePoint>) =>
    setForm((old: any) => ({
      ...old,
      venue_latitude: p?.latitude ?? null,
      venue_longitude: p?.longitude ?? null,
    }));
  const search = useVenueSearch(request, setPoint);
  const field = (key: string, value: string) => {
    if (key === "county" || key === "venue") search.reset();
    if (
      replacementId &&
      ["sport", "county", "venue", "date", "start", "end", "arrival"].includes(
        key,
      )
    )
      return;
    setForm({
      ...form,
      [key]: value,
      ...(["venue", "county"].includes(key)
        ? { venue_latitude: null, venue_longitude: null }
        : {}),
    });
  };
  useEffect(() => {
    if (!replacementId || !session) return;
    const loadKey = `${generation}:${replacementId}`;
    if (loadedReplacement.current === loadKey) return;
    let active = true;
    void request(`/v1/bookings/${replacementId}/replacement-context`)
      .then((c: any) => {
        if (active) {
          loadedReplacement.current = loadKey;
          setReplacement(c);
          setForm((old: any) => ({
            ...old,
            ...replacementFormValues(c.template),
          }));
        }
      })
      .catch((e: Error) => {
        if (active) setError(e.message);
      });
    return () => {
      active = false;
    };
  }, [replacementId, request, session, generation]);
  const [discoveryRevision, setDiscoveryRevision] = useState(0);
  const [loads] = useState(() => {
    let latest = 0;
    return {
      start() {
        const id = ++latest;
        return () => latest === id;
      },
      cancel() {
        latest++;
      },
    };
  });
  const load = useCallback(async () => {
    const isLatest = loads.start();
    const current = () => isLatest() && (!session || isCurrentSession());
    // Guests load their public content in the relevant screen. A listings
    // outage must never block sign-in, verification or password recovery.
    if (!session) return;
    await request("/v1/me")
      .then(async (u) => {
        if (!current()) return;
        setError("");
        setMe(u);
        if (u.admin_mfa_required) {
          setOwnRequests([]);
          setBookings([]);
          setNotes([]);
          setThreads([]);
          return;
        }
        const [b, n, t, own, j] = await Promise.all([
          request("/v1/bookings"),
          request("/v1/notifications"),
          request("/v1/conversations"),
          request("/v1/jobs?mine=1"),
          request("/v1/jobs"),
        ]);
        if (!current()) return;
        setOwnRequests(own);
        setBookings(b);
        setNotes(n);
        setThreads(t);
        setJobs(j);
      })
      .catch((e: Error) => {
        if (current()) setError(e.message);
      })
      .finally(() => {
        if (current()) {
          setReady(true);
          setDiscoveryRevision((v) => v + 1);
        }
      });
  }, [request, session, setMe, isCurrentSession, loads]);
  const meId = me?.id;
  const mfaRequired = me?.admin_mfa_required;
  useEffect(() => {
    let active = true;
    if (focused && meId && !mfaRequired)
      void request("/v1/credentials")
        .then((value) => {
          if (active) setCredentials(value);
        })
        .catch((e: any) => {
          if (active) setError(e.message);
        });
    return () => {
      active = false;
    };
  }, [focused, meId, mfaRequired, request, dataRevision]);
  useEffect(() => {
    let active = true;
    if (focused && job?.is_owner)
      void request(
        `/v1/jobs/${job.id}/${job.cover_type === "fixture" ? "quotes" : "applications"}`,
      )
        .then((value) => {
          if (active) setCandidates(value);
        })
        .catch((e: any) => {
          if (active) setError(e.message);
        });
    return () => {
      active = false;
    };
  }, [focused, job, request, dataRevision]);
  useEffect(() => {
    if (restored && focused) void load();
    return () => {
      loads.cancel();
    };
  }, [restored, focused, load, pathname, dataRevision, loads]);
  const threadId = pathname.startsWith("/messages/")
    ? pathname.split("/")[2]
    : null;
  const foreground = useForeground();
  const history = useConversation(
    request,
    threadId,
    focused && foreground && !!session && !mfaRequired,
    typeof searchParams.message === "string" ? searchParams.message : null,
    dataRevision,
    { scope: String(generation), socket: mobileConversationSocket },
  );
  const thread = history.data?.conversation;
  const messages: any[] = history.data?.messages || [];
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
  async function openJob(id: string) {
    router.push(("/jobs/" + id) as any);
  }
  useEffect(() => {
    if (!focused) return;
    let active = true;
    const parts = pathname.split("/").filter(Boolean);
    if (parts[0] === "jobs" && parts[1]) {
      void request(`/v1/jobs/${parts[1]}`)
        .then((j: any) => {
          if (active) {
            setJobError("");
            setJob(j);
          }
        })
        .catch((e: any) => {
          if (!active) return;
          setJob(null);
          setJobError(
            /Invalid UUID/i.test(e.message)
              ? "This link is invalid. Browse opportunities to find current cover."
              : e.message,
          );
        })
        .finally(() => {
          if (active) setJobLoading(false);
        });
    }
    return () => {
      active = false;
    };
  }, [focused, pathname, request, dataRevision, jobRevision]);
  const button = (title: string, onPress: () => void, secondary = false) => (
    <Pressable
      accessibilityRole="button"
      disabled={busy}
      onPress={onPress}
      style={[s.button, secondary && s.secondary, busy && { opacity: 0.5 }]}
    >
      <Text style={[s.buttonText, secondary && { color: "#15211D" }]}>
        {title}
      </Text>
    </Pressable>
  );
  const input = (
    placeholder: string,
    value: string,
    set: (v: string) => void,
    extra: any = {},
  ) => (
    <TextInput
      accessibilityLabel={placeholder}
      placeholder={placeholder}
      placeholderTextColor="#899386"
      value={value}
      onChangeText={set}
      style={s.input}
      {...extra}
    />
  );
  const badge = (text: string) => (
    <View style={s.badge}>
      <Text style={s.badgeText}>{label(text)}</Text>
    </View>
  );
  const notice = (text: string) => (
    <View style={s.notice}>
      <Text style={s.noticeText}>{text}</Text>
    </View>
  );
  if (!focused) return null;
  return (
    <SafeAreaView
      edges={["top", "left", "right", "bottom"]}
      style={[
        s.root,
        (tab === "Home" || (!me && tab === "Requests")) && {
          backgroundColor: "white",
        },
      ]}
    >
      <StatusBar style="dark" />
      <View style={[s.header, width < 360 && s.compactHeader]}>
        <View style={s.headerIdentity}>
          <RouteBackButton />
          {pathname === "/" ? (
            <View style={s.brandRow}>
              <View style={s.brandMark}>
                <View style={s.brandSlash} />
                <View style={s.brandSlash} />
              </View>
              <Text
                numberOfLines={1}
                style={[s.logo, width < 360 && s.compactLogo]}
              >
                Pitchside Physio
              </Text>
            </View>
          ) : (
            <Text numberOfLines={1} style={s.headerTitle}>
              {isInfoPage(pathname)
                ? infoTitles[pathname]
                : ["/staff-invitations", "/admin/staff-invitations"].includes(
                      pathname,
                    )
                  ? "Staff invitations"
                  : pathname === "/profile/workspace"
                    ? "Staff workspace"
                    : pathname.startsWith("/advert-payments")
                      ? "Advert payments"
                      : pathname === "/finance"
                        ? "Finance"
                        : pathname === "/verification"
                          ? "Verification"
                          : pathname === "/support-cases"
                            ? "Support cases"
                            : pathname === "/admin/content-changes"
                              ? "Content changes"
                              : pathname.startsWith("/articles")
                                ? "Pitchside journal"
                                : pathname.startsWith("/policies")
                                  ? "Platform policies"
                                  : pathname === "/support"
                                    ? "Contact support"
                                    : pathname === "/admin/staff"
                                      ? "Staff access"
                                      : pathname === "/admin/bank-payouts"
                                        ? "Bank payouts"
                                        : pathname === "/admin/transfers"
                                          ? "Practitioner transfers"
                                          : pathname ===
                                              "/admin/connect-accounts"
                                            ? "Payout accounts"
                                            : pathname ===
                                                "/admin/email-capacity"
                                              ? "Email capacity"
                                              : pathname === "/admin/auth-email"
                                                ? "Auth emails"
                                                : pathname ===
                                                    "/admin/guest-email"
                                                  ? "Guest enquiry emails"
                                                  : pathname ===
                                                      "/admin/contacts"
                                                    ? "Contact enquiries"
                                                    : pathname ===
                                                        "/admin/flags"
                                                      ? "Moderation flags"
                                                      : pathname ===
                                                          "/admin/incidents"
                                                        ? "Incidents"
                                                        : pathname.startsWith(
                                                              "/jobs/",
                                                            )
                                                          ? "Opportunity"
                                                          : pathname.startsWith(
                                                                "/bookings/",
                                                              )
                                                            ? "Booking"
                                                            : pathname.startsWith(
                                                                  "/messages/",
                                                                )
                                                              ? "Conversation"
                                                              : pathname ===
                                                                  "/payout-settings"
                                                                ? "Payout settings"
                                                                : pathname ===
                                                                    "/profile/settings"
                                                                  ? "Settings"
                                                                  : pathname ===
                                                                      "/profile/availability"
                                                                    ? "Availability"
                                                                    : pathname ===
                                                                        "/profile/register"
                                                                      ? "Create account"
                                                                      : pathname ===
                                                                          "/profile/verify"
                                                                        ? "Verify email"
                                                                        : pathname ===
                                                                            "/profile/recovery"
                                                                          ? "Reset password"
                                                                          : pathname ===
                                                                              "/organisation"
                                                                            ? "Club & team"
                                                                            : pathname ===
                                                                                "/applications"
                                                                              ? "Applications"
                                                                              : pathname ===
                                                                                  "/payment-requests"
                                                                                ? "Payment requests"
                                                                                : pathname.includes(
                                                                                      "message-reports",
                                                                                    )
                                                                                  ? "Message reports"
                                                                                  : tab ===
                                                                                      "Discover"
                                                                                    ? "Find work"
                                                                                    : tab ===
                                                                                        "Messages"
                                                                                      ? "Inbox"
                                                                                      : tab ===
                                                                                            "Requests" &&
                                                                                          !me
                                                                                        ? "Find cover"
                                                                                        : tab ===
                                                                                              "Profile" &&
                                                                                            !me
                                                                                          ? "Sign in"
                                                                                          : tab ===
                                                                                              "Unknown"
                                                                                            ? "Page unavailable"
                                                                                            : tab}
            </Text>
          )}
        </View>
        <View style={{ flexDirection: "row", gap: 4, alignItems: "center" }}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Notifications"
            onPress={() => setTab("Updates")}
            style={s.headerAction}
          >
            <AppIcon name="bell" size={25} />
            {notes.some((n) => !n.read_at) && <View style={s.unreadDot} />}
          </Pressable>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={me ? "My profile" : "Sign in"}
            onPress={() => setTab("Profile")}
            style={s.avatar}
          >
            <Text style={s.avatarText}>{me?.full_name?.[0] || "PP"}</Text>
          </Pressable>
        </View>
      </View>
      {tab !== "Home" && (
        <Text style={s.local}>
          {hosted
            ? "TEST APP · PAYMENTS DISABLED"
            : "LOCAL PREVIEW · SYNTHETIC DATA · SIMULATED PAYMENTS"}
        </Text>
      )}
      {!!error && (
        <View accessibilityRole="alert" style={s.error}>
          <Text style={{ color: "#973f2d" }}>{error}</Text>
          <Pressable
            accessibilityRole="button"
            onPress={() => void load()}
            style={{ paddingVertical: 12 }}
          >
            <Text>Retry loading</Text>
          </Pressable>
          <Pressable accessibilityRole="button" onPress={() => setError("")}>
            <Text>Dismiss</Text>
          </Pressable>
        </View>
      )}
      {busy && <ActivityIndicator color="#15211D" style={{ padding: 6 }} />}
      <ScrollView
        // Recreate the native scroller when signing out of a long profile.
        // Keeping its old offset can misalign the shorter sign-in form.
        key={`${meId ?? "signed-out"}:${pathname}`}
        ref={scroll}
        automaticallyAdjustKeyboardInsets
        keyboardShouldPersistTaps="handled"
        onLayout={(e) =>
          setViewport((v) => ({ ...v, height: e.nativeEvent.layout.height }))
        }
        onScroll={(e) =>
          setViewport({
            y: e.nativeEvent.contentOffset.y,
            height: e.nativeEvent.layoutMeasurement.height,
          })
        }
        scrollEventThrottle={100}
        contentContainerStyle={[
          s.content,
          (tab === "Home" || (!me && tab === "Requests")) && {
            paddingHorizontal: 16,
            paddingTop: 16,
          },
        ]}
        refreshControl={
          <RefreshControl
            refreshing={busy}
            onRefresh={() =>
              act(
                session ? load : async () => setDiscoveryRevision((v) => v + 1),
              )
            }
          />
        }
      >
        {!ready ? (
          <ActivityIndicator accessibilityLabel="Loading your workspace" />
        ) : !isMobileDestination(pathname) ? (
          <View style={s.card}>
            <Text style={s.title}>Page not found.</Text>
            <Text style={s.body}>
              This link is no longer available. Choose Home or return to your
              last page.
            </Text>
            {button("Go home", () => setTab("Home"))}
          </View>
        ) : ([
            "/profile/workspace",
            "/admin/incidents",
            "/admin/flags",
            "/admin/message-reports",
            "/support-cases",
            "/verification",
            "/finance",
            "/admin/contacts",
            "/admin/email-capacity",
            "/admin/auth-email",
            "/admin/guest-email",
            "/admin/connect-accounts",
            "/admin/transfers",
            "/admin/bank-payouts",
            "/admin/staff-invitations",
            "/admin/content-changes",
            "/admin/staff",
          ].includes(pathname) ||
            pathname.startsWith("/advert-payments")) &&
          me?.admin_mfa_required ? (
          <AdminMFA
            request={request}
            persist={persist}
            onSignOut={async () => {
              await signOut();
              router.replace("/profile");
            }}
          />
        ) : isInfoPage(pathname) ? (
          <PublicInfo key={pathname} path={pathname} signedIn={!!me} />
        ) : pathname === "/admin/content-changes" ? (
          <EditorialChanges key={me?.id || "guest"} request={request} />
        ) : pathname === "/articles" || pathname.startsWith("/articles/") ? (
          <Articles
            key={pathname + JSON.stringify(searchParams)}
            slug={pathname.split("/")[2]}
          />
        ) : pathname === "/policies" ||
          (pathname.startsWith("/policies/") &&
            isPolicySlug(pathname.slice(10))) ? (
          <PolicyPages
            key={pathname}
            slug={
              pathname === "/policies"
                ? "platform"
                : (pathname.slice(
                    10,
                  ) as import("@pitchside/contracts/policy-pages").PolicySlug)
            }
          />
        ) : pathname === "/profile/workspace" ? (
          hasStaffWorkspace(me) ? (
            <StaffWorkspace access={me} />
          ) : (
            <View style={s.card}>
              <Text style={s.title}>Staff access required.</Text>
              <Text style={s.body}>
                Sign in with a staff account to open this workspace.
              </Text>
              {button(me ? "Your account" : "Sign in", () =>
                router.replace("/profile?next=%2Fprofile%2Fworkspace"),
              )}
            </View>
          )
        ) : pathname.startsWith("/advert-payments") ? (
          me ? (
            pathname.split("/")[2] ? (
              <AdvertPaymentDetail
                key={me.id + pathname}
                request={request}
                id={pathname.split("/")[2]}
              />
            ) : (
              <AdvertPayments key={me.id} request={request} />
            )
          ) : (
            <View style={s.card}>
              <Text style={s.title}>Sign in to view your payment</Text>
              {button("Sign in", () =>
                router.replace(`/profile?next=${encodeURIComponent(pathname)}`),
              )}
            </View>
          )
        ) : pathname === "/finance" ? (
          me?.is_admin || me?.staff_permissions?.includes("finance") ? (
            <FinanceWorkspace
              key={`${me.id}:${searchParams.tab || ""}:${searchParams.q || ""}`}
              request={request}
              initialTab={String(searchParams.tab || "summary")}
              initialQuery={String(searchParams.q || "").slice(0, 160)}
            />
          ) : (
            <>
              {notice("Sign in with finance workspace access.")}
              {button(me ? "Your account" : "Sign in", () =>
                router.replace(
                  `/profile?next=${encodeURIComponent("/finance?" + new URLSearchParams({ tab: String(searchParams.tab || "summary"), q: String(searchParams.q || "").slice(0, 160) }))}`,
                ),
              )}
            </>
          )
        ) : pathname === "/verification" ? (
          me?.is_admin || me?.staff_permissions?.includes("verification") ? (
            <VerificationWorkspace
              key={`${me.id}:${searchParams.account || ""}:${searchParams.filter || ""}`}
              request={request}
              initialFilter={String(searchParams.filter || "pending")}
              initialView={String(searchParams.view || "")}
              account={String(searchParams.account || "")}
            />
          ) : (
            <>
              {notice("Sign in with verification workspace access.")}
              {button("Your account", () => setTab("Profile"))}
            </>
          )
        ) : pathname === "/support-cases" ? (
          me ? (
            <SupportCaseScreen
              key={`${me.id}:${String(searchParams.id || "")}`}
              request={request}
              id={String(searchParams.id || "")}
              manager={
                !!me.is_admin || !!me.staff_permissions?.includes("support")
              }
            />
          ) : (
            <>
              {notice("Sign in to view your support cases.")}
              {button("Sign in", () => setTab("Profile"))}
            </>
          )
        ) : pathname === "/support" ? (
          <>
            {me &&
              button("Your support cases", () => router.push("/support-cases"))}
            <ContactForm request={request} />
          </>
        ) : pathname === "/staff-invitations" ? (
          me ? (
            <StaffInvitationsScreen
              key={me.id}
              request={request}
              onAccepted={async () => {
                setMe(await request("/v1/me"));
              }}
            />
          ) : (
            <>
              {notice(
                "Sign in with the invited email to review staff invitations.",
              )}
              {button("Sign in", () =>
                router.replace("/profile?next=%2Fstaff-invitations"),
              )}
            </>
          )
        ) : pathname === "/admin/staff-invitations" ? (
          me?.is_admin ? (
            <StaffInvitationsScreen
              key={me.id}
              request={request}
              administrator
            />
          ) : (
            notice("Administrator access required.")
          )
        ) : pathname === "/admin/staff" ? (
          me?.is_admin ? (
            <StaffAccessScreen request={request} />
          ) : (
            notice("Administrator access required.")
          )
        ) : pathname === "/admin/bank-payouts" ? (
          me?.is_admin ? (
            <BankPayouts request={request} administrator />
          ) : (
            notice("Administrator access required.")
          )
        ) : pathname === "/admin/transfers" ? (
          me?.is_admin ? (
            <Transfers request={request} />
          ) : (
            notice("Administrator access required.")
          )
        ) : pathname === "/admin/connect-accounts" ? (
          me?.is_admin ? (
            <ConnectOperations request={request} />
          ) : (
            notice("Administrator access required.")
          )
        ) : pathname === "/admin/email-capacity" ? (
          me?.is_admin ? (
            <EmailCapacity key={me.id} request={request} />
          ) : (
            <Text style={s.body}>Administrator access is required.</Text>
          )
        ) : pathname === "/admin/auth-email" ? (
          me?.is_admin ? (
            <AuthEmailOperations key={me.id} request={request} />
          ) : (
            <Text>Administrator access is required.</Text>
          )
        ) : pathname === "/admin/guest-email" ? (
          me?.is_admin ? (
            <GuestEmailOperations request={request} />
          ) : (
            notice("Administrator access required.")
          )
        ) : pathname === "/admin/contacts" ? (
          me?.is_admin ? (
            <AdminContacts
              request={request}
              initialQuery={String(searchParams.q || "")}
            />
          ) : (
            notice("Administrator access required.")
          )
        ) : !me && (tab === "Home" || tab === "Requests") ? (
          <GuestHome key={discoveryRevision} coverOnly={tab === "Requests"} />
        ) : tab === "Home" ? (
          <>
            <MatchdayHero
              practitioner={!!me?.is_practitioner}
              bookings={bookings}
            />
            <View style={s.sectionHeading}>
              <Text style={s.subheading}>On your radar</Text>
              <Pressable
                accessibilityRole="button"
                onPress={() => setTab("Discover")}
              >
                <Text style={s.back}>View all</Text>
              </Pressable>
            </View>
            {jobs.slice(0, 3).map((j) => (
              <Pressable
                accessibilityRole="button"
                key={j.id}
                style={s.opportunityRow}
                onPress={() => openJob(j.id)}
              >
                <View style={s.opportunityIcon}>
                  <AppIcon name="calendar" size={25} />
                </View>
                <View style={{ flex: 1 }}>
                  <Text style={s.opportunityTitle}>{j.title}</Text>
                  <Text style={s.small}>
                    {j.county} · {when(j.starts_at)}
                  </Text>
                </View>
                <AppIcon name="arrow" size={20} />
              </Pressable>
            ))}
            {!jobs.length && (
              <View style={s.card}>
                <Text style={s.cardTitle}>
                  A little room for your next game.
                </Text>
                <Text style={s.body}>
                  New opportunities will appear here as clubs post them.
                </Text>
                {button("Browse opportunities", () => setTab("Discover"), true)}
              </View>
            )}
            {!!me && !me.admin_mfa_required && (
              <View style={s.metrics}>
                {[
                  [
                    bookings.filter((b) => b.status === "confirmed").length,
                    "Bookings",
                    "Bookings",
                  ],
                  [
                    notes.filter((n) => !n.read_at).length,
                    "Updates",
                    "Updates",
                  ],
                  [
                    ownRequests.filter((j) => j.status === "open").length,
                    "Requests",
                    "Requests",
                  ],
                ].map(([count, title, target]) => (
                  <Pressable
                    accessibilityRole="button"
                    key={String(title)}
                    style={s.metric}
                    onPress={() => setTab(String(target))}
                  >
                    <Text style={s.metricValue}>{count}</Text>
                    <Text style={s.small}>{title}</Text>
                  </Pressable>
                ))}
              </View>
            )}
            <ExploreLinks />
            <Text style={s.local}>
              {hosted
                ? "Test app · Payments disabled"
                : "Local preview · synthetic data · simulated payments"}
            </Text>
          </>
        ) : me?.admin_mfa_required ? (
          <AdminMFA
            request={request}
            persist={persist}
            onSignOut={async () => {
              await signOut();
              router.replace("/profile");
            }}
          />
        ) : pathname.startsWith("/jobs/") &&
          job?.id === pathname.split("/")[2] ? (
          <>
            <View style={s.tags}>
              {badge(job.sport)}
              {badge(job.cover_type)}
              {badge(job.status)}
            </View>
            <Text style={s.title}>{job.title}</Text>
            {!!me &&
              button(
                job.saved ? "Unsave opportunity" : "Save opportunity",
                () =>
                  act(async () => {
                    const changed = await request(
                      `/v1/jobs/${job.id}/save`,
                      "PATCH",
                      { saved: !job.saved },
                    );
                    if (isCurrentSession())
                      setJob((current: any) =>
                        current?.id === job.id
                          ? { ...current, saved: changed.saved }
                          : current,
                      );
                  }),
                true,
              )}
            <Text style={s.muted}>
              {job.organisation_name} · {job.county}
            </Text>
            <View style={s.card}>
              <Text style={s.subheading}>The details</Text>
              <Text style={s.body}>◷ {when(job.starts_at)}</Text>
              <Text style={s.body}>Arrive by {when(job.arrival_at)}</Text>
              <Text style={s.body}>
                {job.end_estimated ? "Estimated finish" : "Finish"} ·{" "}
                {when(job.ends_at)}
              </Text>
              <Text style={s.body}>⌖ {job.venue}</Text>
              <MapPointPicker
                readOnly
                label="Venue location"
                value={venuePoint(job)}
              />
              <Text style={s.body}>{job.profession}</Text>
              {!!job.description && (
                <Text style={s.body}>{job.description}</Text>
              )}
              {job.duties.map((d: string) => (
                <Text style={s.body} key={d}>
                  ✓ {d}
                </Text>
              ))}
            </View>
            <View style={s.card}>
              <Text style={s.subheading}>
                {job.budget
                  ? money(job.budget)
                  : job.cover_type === "fixture"
                    ? job.status === "open"
                      ? "Open to quotes"
                      : "Quotes closed"
                    : "Rates agreed directly"}
              </Text>
              <AdvertPeriod
                key={`${job.id}:${job.advert_cycle}`}
                job={job}
                request={request}
                onChange={setJob}
              />
              {!me ? (
                button("Sign in to continue", () => {
                  router.push(
                    ("/profile?next=" + encodeURIComponent(pathname)) as any,
                  );
                })
              ) : job.is_owner ? (
                <>
                  {job.cover_type !== "fixture" &&
                    !job.removed_at &&
                    ["open", "closed", "expired"].includes(job.status) &&
                    button("Mark role as filled", () =>
                      act(async () => {
                        await request(`/v1/jobs/${job.id}/fill`, "POST", {});
                        setJob(await request(`/v1/jobs/${job.id}`));
                      }),
                    )}
                  {job.status === "open" &&
                    button(
                      "Close opportunity",
                      () =>
                        act(async () => {
                          await request(`/v1/jobs/${job.id}/close`, "POST", {
                            expected_version: job.version,
                          });
                          setJob(await request(`/v1/jobs/${job.id}`));
                        }),
                      true,
                    )}
                  {job.can_reopen_fixture && (
                    <>
                      {notice(
                        "Reopen to invite fresh quotes. Previous quotes need to be reconfirmed.",
                      )}
                      {button("Reopen cover request", () =>
                        act(async () => {
                          await request(`/v1/jobs/${job.id}/reopen`, "POST", {
                            expected_version: job.version,
                          });
                          setJob(await request(`/v1/jobs/${job.id}`));
                        }),
                      )}
                    </>
                  )}
                  {job.cover_type === "fixture" && job.organisation_id && (
                    <PayerManagement
                      key={`${job.id}:${job.version}`}
                      request={request}
                      jobId={job.id}
                    />
                  )}
                  <Text style={s.subheading}>
                    {job.cover_type === "fixture"
                      ? "Compare quotes"
                      : "Applicants"}
                  </Text>
                  {job.cover_type === "fixture" &&
                    notice(
                      "Names remain private until the selected booking is paid.",
                    )}
                  {candidates.map((c) => (
                    <View style={s.card} key={c.id}>
                      <Text style={s.cardTitle}>
                        {c.label || c.profile?.name}
                      </Text>
                      {job.cover_type !== "fixture" && (
                        <ProfilePhoto
                          request={request}
                          path={`/v1/jobs/${job.id}/applications/${c.id}/photo`}
                        />
                      )}
                      <Text style={s.body}>
                        {c.profession || c.profile?.profession} ·{" "}
                        {c.experience_years ?? c.profile?.experience_years}{" "}
                        years
                      </Text>
                      <Text style={s.price}>
                        {c.amount ? money(c.amount) : c.rates}
                      </Text>
                      {c.badges?.map((b: any) => (
                        <Text style={s.small} key={b.kind}>
                          ✓ {label(b.kind)}
                        </Text>
                      ))}
                      {job.cover_type !== "fixture" && (
                        <RecognitionBadgeList items={c.profile?.recognition} />
                      )}
                      {!!c.availability && (
                        <Text style={s.body}>{c.availability}</Text>
                      )}
                      {badge(c.status)}
                      {job.cover_type === "fixture" &&
                        c.status === "pending" &&
                        job.status === "open" &&
                        button("Select quote", () =>
                          act(async () => {
                            await request(`/v1/quotes/${c.id}/select`, "POST", {
                              version: c.version,
                            });
                            setTab("Bookings");
                          }),
                        )}
                      {job.cover_type !== "fixture" &&
                        c.status === "submitted" &&
                        !job.removed_at &&
                        ["open", "closed", "expired"].includes(job.status) &&
                        button("Shortlist applicant", () =>
                          act(async () => {
                            await request(
                              `/v1/applications/${c.id}/status`,
                              "POST",
                              { status: "shortlisted" },
                            );
                            setCandidates(
                              await request(`/v1/jobs/${job.id}/applications`),
                            );
                          }),
                        )}
                      {job.cover_type !== "fixture" &&
                        ["submitted", "shortlisted"].includes(c.status) &&
                        !job.removed_at &&
                        ["open", "closed", "expired"].includes(job.status) &&
                        button(
                          "Mark unsuccessful",
                          () =>
                            act(async () => {
                              await request(
                                `/v1/applications/${c.id}/status`,
                                "POST",
                                { status: "unsuccessful" },
                              );
                              setCandidates(
                                await request(
                                  `/v1/jobs/${job.id}/applications`,
                                ),
                              );
                            }),
                          true,
                        )}
                      {button(
                        "Message",
                        () =>
                          act(async () => {
                            const cthread = await request(
                              `/v1/jobs/${job.id}/conversation`,
                              "POST",
                              { candidate_id: c.id },
                            );
                            router.push(("/messages/" + cthread.id) as any);
                          }),
                        true,
                      )}
                    </View>
                  ))}
                  {!candidates.length &&
                    notice(
                      "Responses will appear here as practitioners quote or apply.",
                    )}
                  {button("View my bookings", () => setTab("Bookings"), true)}
                </>
              ) : !job.eligible ? (
                <>
                  {notice(
                    "Approved qualifications and insurance valid for this fixture are required.",
                  )}
                  {button("View my profile", () => {
                    setJob(null);
                    setTab("Profile");
                  })}
                </>
              ) : job.cover_type !== "fixture" &&
                job.my_application &&
                !["submitted", "shortlisted"].includes(
                  job.my_application.status,
                ) ? (
                notice(
                  `Application: ${job.my_application.status}. Open My applications in Profile to view your history.`,
                )
              ) : job.status !== "open" ||
                (job.cover_type !== "fixture" &&
                  new Date(job.application_deadline) <= new Date()) ? (
                notice(
                  job.status === "open"
                    ? "Applications have closed."
                    : `This opportunity is ${job.status}.`,
                )
              ) : job.cover_type === "fixture" ? (
                <>
                  {input("Your total fee in euro", amount, setAmount, {
                    keyboardType: "decimal-pad",
                  })}
                  {me.minimum_fee > 0 && (
                    <Text style={s.small}>
                      {minimumFeeHint(me.minimum_fee)}
                    </Text>
                  )}
                  {button(job.my_quote ? "Update quote" : "Send quote", () =>
                    act(async () => {
                      await request(`/v1/jobs/${job.id}/quotes`, "POST", {
                        amount: Math.round(Number(amount) * 100),
                      });
                      setJob(await request(`/v1/jobs/${job.id}`));
                      setAmount("");
                    }),
                  )}
                  {job.my_quote && (
                    <Text style={s.body}>
                      Your quote: {money(job.my_quote.amount)} ·{" "}
                      {job.my_quote.status}
                    </Text>
                  )}
                  {notice(
                    "Your name stays private until a selected booking is paid.",
                  )}
                  {job.my_quote &&
                    button(
                      "Ask a question",
                      () =>
                        act(async () => {
                          const c = await request(
                            `/v1/jobs/${job.id}/conversation`,
                            "POST",
                            {},
                          );
                          router.push(("/messages/" + c.id) as any);
                        }),
                      true,
                    )}
                </>
              ) : (
                <>
                  {input("Your rates (e.g. €55/hour)", rates, setRates)}
                  {input("Your availability", availability, setAvailability)}
                  {notice(
                    "Submitting shares your name and professional profile with this advertiser. Contracts and wages are agreed directly.",
                  )}
                  {button("Agree & apply", () =>
                    act(async () => {
                      await request(`/v1/jobs/${job.id}/apply`, "POST", {
                        rates,
                        availability,
                        message: "",
                        consent: true,
                      });
                      setJob(await request(`/v1/jobs/${job.id}`));
                    }),
                  )}
                  {job.my_application &&
                    badge(`Application: ${job.my_application.status}`)}
                  {button(
                    "My applications",
                    () => router.push("/applications" as any),
                    true,
                  )}
                </>
              )}
            </View>
          </>
        ) : pathname.startsWith("/jobs/") ? (
          <View style={s.card}>
            <Text style={s.subheading}>
              {jobLoading ? "Loading opportunity…" : "Opportunity unavailable"}
            </Text>
            {jobLoading ? (
              <ActivityIndicator />
            ) : (
              <>
                <Text style={s.body}>
                  {jobError || "This opportunity may have closed or moved."}
                </Text>
                {button("Try again", () => setJobRevision((v) => v + 1), true)}
              </>
            )}
            {button("All opportunities", () => setTab("Discover"), true)}
          </View>
        ) : tab === "Discover" ? (
          <OpportunityDiscovery
            key={JSON.stringify([searchParams.sport, searchParams.county])}
            initialSport={searchParams.sport}
            initialCounty={searchParams.county}
            request={request}
            identity={me?.id ?? null}
            onOpen={openJob}
            refreshRevision={dataRevision + discoveryRevision}
          />
        ) : pathname === "/profile/recovery" && !me ? (
          <PasswordRecovery request={request} initialEmail={email} />
        ) : ["/profile/register", "/profile/verify"].includes(pathname) &&
          !me ? (
          <AccountOnboarding
            key={pathname}
            verify={pathname.endsWith("verify")}
            next={returnPath}
            request={request}
            persist={persist}
          />
        ) : me &&
          ["/profile/settings", "/profile/availability"].includes(pathname) ? (
          <AccountSettings
            key={`${me.id}:${pathname}`}
            mode={
              pathname.endsWith("availability") ? "availability" : "settings"
            }
            me={me}
            request={request}
            setMe={setMe}
          />
        ) : me && pathname === "/payout-settings" ? (
          <PayoutAccount key={me.id} request={request} />
        ) : me && pathname === "/applications" ? (
          <MyApplications key={me.id} request={request} />
        ) : me && pathname === "/organisation" ? (
          <OrganisationTeam key={me.id} request={request} />
        ) : me && pathname === "/payment-requests" ? (
          <PayerManagement key={me.id} request={request} />
        ) : pathname === "/admin/flags" ? (
          me?.is_admin ? (
            <ModerationFlags
              key={`${me.id}:${searchParams.flag || "queue"}`}
              request={request}
              flagId={searchParams.flag ? String(searchParams.flag) : undefined}
            />
          ) : (
            notice("Administrator access required.")
          )
        ) : pathname === "/admin/incidents" ? (
          me?.is_admin ? (
            <OperationalIncidents
              key={`${me.id}:${searchParams.filter || "attention"}`}
              request={request}
              initialFilter={String(searchParams.filter || "attention")}
            />
          ) : (
            notice("Administrator access required.")
          )
        ) : pathname === "/message-reports" ||
          pathname === "/admin/message-reports" ? (
          <MessageReports
            key={pathname}
            request={request}
            administrator={pathname.startsWith("/admin/")}
            id={String(searchParams.id || searchParams.report || "")}
          />
        ) : tab === "Profile" ? (
          <>
            {!me ? (
              <>
                <Text style={s.title}>Welcome to{"\n"}your sidelines.</Text>
                <Text style={s.muted}>
                  Sign in to your shared Pitchside account.
                </Text>
                {input("Email address", email, setEmail, {
                  keyboardType: "email-address",
                  autoCapitalize: "none",
                  autoComplete: "email",
                })}
                {input("Password", password, setPassword, {
                  secureTextEntry: true,
                  autoComplete: "password",
                })}
                {button("Sign in", () =>
                  act(async () => {
                    const d = await request("/auth/login", "POST", {
                      email,
                      password,
                      native: true,
                    });
                    await persist(d.session);
                    const next =
                      typeof searchParams.next === "string"
                        ? searchParams.next
                        : "";
                    if (!next && searchParams.section === "credentials")
                      router.replace("/profile?section=credentials" as any);
                    else if (next && isMobileDestination(next))
                      // Return to the original protected screen when it is
                      // already underneath login, avoiding duplicate Back stops.
                      router.dismissTo(next as any);
                    else setTab("Home");
                  }),
                )}
                {button(
                  "Create an account",
                  () => router.push(authPath("/profile/register") as any),
                  true,
                )}
                {button(
                  "Enter verification code",
                  () => router.push(authPath("/profile/verify") as any),
                  true,
                )}
                {button(
                  "Forgot password?",
                  () => router.push("/profile/recovery"),
                  true,
                )}
                {button("Contact support", () => router.push("/support"), true)}
                {button(
                  "Pitchside journal",
                  () => router.push("/articles" as any),
                  true,
                )}
                {button(
                  "Platform policies",
                  () => router.push("/policies" as any),
                  true,
                )}

                {notice(
                  hosted
                    ? "Use the same email and password as on the Pitchside website."
                    : "Use a synthetic account for local testing.",
                )}
              </>
            ) : (
              <>
                <Text style={s.title}>{me.full_name}</Text>
                <ProfilePhoto
                  key={me.id}
                  request={request}
                  initials={me.full_name
                    .split(" ")
                    .map((part: string) => part[0])
                    .slice(0, 2)
                    .join("")}
                  editable={profileSection === "Edit"}
                />
                <Text style={s.muted}>
                  {me.profession} · {me.county}
                </Text>
                {badge(me.verification_status)}
                <View style={s.profileTabs}>
                  {[
                    "About",
                    ...(me.is_practitioner ? ["Credentials"] : []),
                    "Edit",
                    "Account",
                  ].map((section) => (
                    <Pressable
                      key={section}
                      accessibilityRole="tab"
                      aria-selected={profileSection === section}
                      accessibilityState={{
                        selected: profileSection === section,
                      }}
                      style={[
                        s.profileTab,
                        profileSection === section && s.profileTabActive,
                      ]}
                      onPress={() => {
                        setProfileSection(section);
                        router.setParams({
                          section:
                            section === "Credentials" ? "credentials" : "",
                        });
                      }}
                    >
                      <Text style={s.profileTabText}>{section}</Text>
                    </Pressable>
                  ))}
                </View>
                {profileSection === "Credentials" &&
                  me.credential_eligibility && (
                    <View style={s.card}>
                      <Text style={s.subheading}>
                        Current credential checks
                      </Text>
                      <Text style={s.body}>
                        {me.credential_eligibility.summary}
                      </Text>
                      {me.credential_eligibility.checks.map((check: any) => (
                        <Text key={check.kind} style={s.body}>
                          {check.label}:{" "}
                          {check.current
                            ? "Current approved evidence"
                            : "Approved evidence required"}
                        </Text>
                      ))}
                      <Text style={s.muted}>
                        {me.credential_eligibility.detail}
                      </Text>
                    </View>
                  )}
                {profileSection === "Account" && (
                  <View style={{ marginTop: 18 }}>
                    {hasStaffWorkspace(me) && <StaffWorkspaceLink />}
                    {button(
                      "Staff invitations",
                      () => router.push("/staff-invitations"),
                      true,
                    )}
                    {me.is_practitioner &&
                      button(
                        "Payout settings",
                        () => router.push("/payout-settings"),
                        true,
                      )}
                    {button(
                      "Account & notification settings",
                      () => router.push("/profile/settings"),
                      true,
                    )}
                    {me.is_practitioner &&
                      button(
                        "Manage availability",
                        () => router.push("/profile/availability"),
                        true,
                      )}
                  </View>
                )}
                {profileSection === "About" && (
                  <View style={s.card}>
                    <Text style={s.subheading}>About you</Text>
                    <RecognitionBadges key={me.id} request={request} />
                    <Text style={s.body}>{me.bio}</Text>
                    <Text style={s.body}>
                      {me.experience_years} years’ experience
                    </Text>
                    <Text style={s.body}>{me.sports.join(" · ")}</Text>
                  </View>
                )}
                {profileSection === "Edit" && (
                  <ProfileEditor
                    key={`profile-editor:${me.id}`}
                    me={me}
                    request={request}
                    onSaved={setMe}
                  />
                )}
                {profileSection === "Edit" && me.is_practitioner && (
                  <TravelPreferences
                    key={`travel:${me.id}`}
                    userId={me.id}
                    request={request}
                  />
                )}
                {profileSection === "Credentials" &&
                  me.is_practitioner &&
                  me.profession?.toLowerCase().includes("student") && (
                    <StudentProfile
                      key={`student:${me.id}`}
                      userId={me.id}
                      request={request}
                    />
                  )}
                {profileSection === "Credentials" && me.is_practitioner && (
                  <View style={s.card}>
                    <Text style={s.subheading}>Your credentials</Text>
                    {credentials.map((c) => (
                      <View key={c.id} style={{ marginBottom: 16 }}>
                        <Text style={s.body}>{c.label}</Text>
                        {badge(c.status)}
                        {c.scan_status !== "not_required" && (
                          <Text style={s.small}>
                            Safety check: {label(c.scan_status)}
                          </Text>
                        )}
                        <Text style={s.small}>
                          {c.expires_at || "No expiry"} · {c.review_note}
                        </Text>
                        <CredentialInformation
                          credential={c}
                          credentials={credentials}
                          request={request}
                          reload={async () =>
                            setCredentials(await request("/v1/credentials"))
                          }
                        />
                      </View>
                    ))}
                    <Text style={s.subheading}>Add a document</Text>
                    {hosted &&
                      notice(
                        "Document scanning is unavailable. Do not upload personal documents.",
                      )}
                    {[
                      "qualification",
                      "insurance",
                      "first_aid",
                      "registration",
                      ...(me.profession?.toLowerCase().includes("student")
                        ? ["student_enrolment"]
                        : []),
                    ].map((k) => (
                      <View key={k}>
                        {button(
                          label(k) + (credentialKind === k ? " ✓" : ""),
                          () => setCredentialKind(k),
                          true,
                        )}
                      </View>
                    ))}
                    {input(
                      "Document title",
                      credentialLabel,
                      setCredentialLabel,
                    )}
                    {input(
                      "Expiry (YYYY-MM-DD, optional)",
                      credentialExpiry,
                      setCredentialExpiry,
                    )}
                    {button("Choose file & submit", () =>
                      act(async () => {
                        if (!credentialLabel.trim())
                          throw new Error("Enter a document title first.");
                        const picked = await DocumentPicker.getDocumentAsync({
                          type: ["application/pdf", "image/jpeg", "image/png"],
                          copyToCacheDirectory: true,
                        });
                        if (picked.canceled) return;
                        const asset = picked.assets[0];
                        if ((asset.size || 0) > 10485760)
                          throw new Error("Maximum file size is 10 MB.");
                        let content: string;
                        if (Platform.OS === "web") {
                          content = await new Promise((resolve, reject) => {
                            const reader = new FileReader();
                            reader.onload = () =>
                              resolve(String(reader.result).split(",")[1]);
                            reader.onerror = reject;
                            reader.readAsDataURL(asset.file!);
                          });
                        } else content = await new File(asset.uri).base64();
                        await request("/v1/credentials", "POST", {
                          kind: credentialKind,
                          label: credentialLabel,
                          expires_at: credentialExpiry || null,
                          filename: asset.name,
                          mime: asset.mimeType,
                          content,
                        });
                        setCredentials(await request("/v1/credentials"));
                        setCredentialLabel("");
                      }),
                    )}
                    {notice(
                      "Documents are private to you and the verification team.",
                    )}
                  </View>
                )}
                {profileSection === "Account" && (
                  <>
                    {button(
                      "Club & team",
                      () => router.push("/organisation" as any),
                      true,
                    )}
                    {button(
                      "My applications",
                      () => router.push("/applications" as any),
                      true,
                    )}
                    {button(
                      "Advert payments",
                      () => router.push("/advert-payments"),
                      true,
                    )}
                    {button(
                      "Payment requests",
                      () => router.push("/payment-requests" as any),
                      true,
                    )}

                    {button(
                      "Pitchside journal",
                      () => router.push("/articles" as any),
                      true,
                    )}
                    {button(
                      "Platform policies",
                      () => router.push("/policies" as any),
                      true,
                    )}
                    {button(
                      "Sign out",
                      () =>
                        act(async () => {
                          await signOut();
                          setJob(null);
                          setOwnRequests([]);
                          setBookings([]);
                          setNotes([]);
                          setThreads([]);
                        }),
                      true,
                    )}
                  </>
                )}
              </>
            )}
          </>
        ) : !me ? (
          <>
            <Text style={s.title}>Your workspace awaits.</Text>
            <Text style={s.muted}>
              Sign in to see your bookings, conversations and updates.
            </Text>
            {button("Sign in", () => setTab("Profile"))}
          </>
        ) : tab === "Requests" ? (
          <>
            <Text style={s.title}>Your cover.</Text>
            <Text style={s.muted}>From one fixture to a whole season.</Text>
            {button(
              newRequest ? "View my requests" : "Post a cover request",
              () => {
                if (replacementId) {
                  router.replace("/requests" as any);
                  setNewRequest(false);
                  return;
                }
                if (!newRequest)
                  setForm((f: any) => ({
                    ...f,
                    organisation_id: "",
                    organisation_label: "",
                  }));
                setNewRequest(!newRequest);
                setStep(0);
              },
              true,
            )}
            {newRequest ? (
              <View style={s.card}>
                <Text style={s.eyebrow}>STEP {step + 1} OF 6</Text>
                {!!replacementId &&
                  notice(
                    "Replacement cover: keep the original fixture time and location. You are the initial payer; original cancellation and settlement are reviewed separately.",
                  )}
                {step === 0 ? (
                  <>
                    <PostingContext
                      request={request}
                      value={form.organisation_id}
                      onChange={(id, name) =>
                        setForm((f: any) => ({
                          ...f,
                          organisation_id: id,
                          organisation_label: name,
                        }))
                      }
                    />
                    {newTeam && (
                      <>
                        {input("Team name", teamName, setTeamName, {
                          maxLength: 160,
                        })}
                        <CoverCounty
                          label="Team county"
                          value={teamCounty}
                          onChange={setTeamCounty}
                        />
                        {notice(
                          "Continuing creates a team in Club & team with you as owner. You can use it again for future requests.",
                        )}
                      </>
                    )}
                    <Text style={s.subheading}>Cover type</Text>
                    {(replacementId
                      ? ["fixture"]
                      : ["fixture", "seasonal", "yearly"]
                    ).map((t) => (
                      <View key={t}>
                        {button(
                          label(t) + (form.cover_type === t ? " ✓" : ""),
                          () => field("cover_type", t),
                          form.cover_type !== t,
                        )}
                      </View>
                    ))}
                  </>
                ) : step === 1 ? (
                  <>
                    <Text style={s.subheading}>Sport & event</Text>
                    {input("Opportunity title", form.title, (v) =>
                      field("title", v),
                    )}
                    {replacementId ? (
                      <Text style={s.body}>
                        Sport: {form.sport} (original fixture)
                      </Text>
                    ) : (
                      [
                        "Rugby",
                        "Gaelic football",
                        "Hurling",
                        "Camogie",
                        "Soccer",
                        "Athletics",
                        "Other",
                      ].map((t) => (
                        <View key={t}>
                          {button(
                            t + (form.sport === t ? " ✓" : ""),
                            () => field("sport", t),
                            true,
                          )}
                        </View>
                      ))
                    )}
                  </>
                ) : step === 2 ? (
                  <>
                    <Text style={s.subheading}>When & where</Text>
                    {replacementId ? (
                      <Text style={s.body}>
                        {form.venue} · {form.county}
                        {"\n"}
                        Arrival: {when(replacement?.template?.arrival_at)}
                        {"\n"}
                        Start: {when(replacement?.template?.starts_at)}
                        {"\n"}
                        End: {when(replacement?.template?.ends_at)}
                        {replacement?.template?.end_estimated &&
                          " (estimated end)"}
                      </Text>
                    ) : (
                      <>
                        <Text style={s.body}>Date</Text>
                        {input("Date (YYYY-MM-DD)", form.date, (v) =>
                          field("date", v),
                        )}
                        <Text style={s.body}>
                          {form.cover_type === "fixture"
                            ? "Match start time"
                            : "Start time"}
                        </Text>
                        {input("Start time (HH:mm)", form.start, (v) =>
                          field("start", v),
                        )}
                        <Text style={s.body}>Arrive before the start</Text>
                        <CoverOptions
                          choices={arrivalOptions.map(([, name]) => name)}
                          selected={
                            arrivalOptions.find(
                              ([id]) => id === form.lead,
                            )?.[1] ?? ""
                          }
                          onSelect={(name) =>
                            field(
                              "lead",
                              arrivalOptions.find(
                                ([, text]) => text === name,
                              )![0],
                            )
                          }
                        />
                        {form.lead === "custom" &&
                          input(
                            "Minutes before the start",
                            form.customMinutes,
                            (v) => field("customMinutes", v),
                            { keyboardType: "number-pad" },
                          )}
                        <Text style={s.body}>Cover end time (optional)</Text>
                        {input("Cover end (HH:mm)", form.end, (v) =>
                          field("end", v),
                        )}
                        {preview.arrival &&
                          notice(
                            "Arrive by " +
                              preview.arrival +
                              (preview.estimated
                                ? " · Estimated end " + preview.end
                                : ""),
                          )}
                        {!form.end && (
                          <Text style={s.small}>
                            Without an end time, the calendar reserves three
                            hours from the start.
                          </Text>
                        )}
                        <CoverCounty
                          value={form.county}
                          onChange={(v) => field("county", v)}
                        />
                        {input(
                          "Venue, Eircode or address",
                          form.venue,
                          (v) => field("venue", v),
                          { maxLength: 180 },
                        )}
                        {search.busy ? (
                          <ActivityIndicator />
                        ) : (
                          form.venue.trim().length >= 3 &&
                          button(
                            "Find venue",
                            () => void search.search(form.venue, form.county),
                            true,
                          )
                        )}
                        <Text style={s.small}>
                          Find venue sends this search to Photon and places a
                          public pin. Check the location before posting. ©
                          OpenStreetMap contributors ·
                          openstreetmap.org/copyright
                        </Text>
                        {!!search.message && notice(search.message)}
                        {search.matches.length > 1 &&
                          search.matches.map((m) => (
                            <View key={m.label}>
                              {button(
                                m.label,
                                () => search.choose(m),
                                m.latitude !== form.venue_latitude ||
                                  m.longitude !== form.venue_longitude,
                              )}
                            </View>
                          ))}
                        <MapPointPicker
                          key={search.message}
                          initiallyOpen={search.matches.length > 0}
                          value={venuePoint(form)}
                          onChange={(p) => {
                            search.reset();
                            setPoint(p);
                          }}
                          disabled={busy || search.busy}
                        />
                      </>
                    )}
                    {form.cover_type !== "fixture" &&
                      input(
                        "Application cutoff (optional, YYYY-MM-DDTHH:mm, Ireland)",
                        form.application_cutoff,
                        (v) => field("application_cutoff", v),
                      )}
                    {notice(
                      "Enter all times in Ireland time, including daylight saving.",
                    )}
                  </>
                ) : step === 3 ? (
                  <>
                    <Text style={s.subheading}>Requirements</Text>
                    {input("Practitioner profession", form.profession, (v) =>
                      field("profession", v),
                    )}
                    {input(
                      "Cover description (optional)",
                      form.description,
                      (v) => field("description", v),
                      { multiline: true, maxLength: 5000 },
                    )}
                    <Text style={s.subheading}>Responsibilities</Text>
                    <CoverOptions
                      choices={responsibilities}
                      selected={form.duties}
                      onSelect={(d) =>
                        setForm((old: any) => ({
                          ...old,
                          duties: old.duties.includes(d)
                            ? old.duties.filter((item: string) => item !== d)
                            : [...old.duties, d],
                        }))
                      }
                    />
                  </>
                ) : step === 4 ? (
                  <>
                    <Text style={s.subheading}>Budget & contact</Text>
                    {input(
                      "Indicative budget in euro (optional)",
                      form.budget,
                      (v) => field("budget", v),
                      { keyboardType: "decimal-pad" },
                    )}
                    {input("Private contact name", form.contact_name, (v) =>
                      field("contact_name", v),
                    )}
                    {input(
                      "Private contact phone",
                      form.contact_phone,
                      (v) => field("contact_phone", v),
                      { keyboardType: "phone-pad" },
                    )}
                    {notice(
                      "You are the payer and booking completer. Contact details unlock after payment.",
                    )}
                  </>
                ) : (
                  <>
                    <Text style={s.subheading}>Review your request</Text>
                    <Text style={s.body}>
                      Posting for:{" "}
                      {form.organisation_label || "Choose yourself or a team"}
                    </Text>
                    <Text style={s.cardTitle}>{form.title}</Text>
                    <Text style={s.body}>
                      {form.cover_type} · {form.sport}
                    </Text>
                    <Text style={s.body}>
                      {form.venue}, {form.county}
                    </Text>
                    <Text style={s.body}>
                      {form.date} · {form.start}–{preview.end}
                      {preview.estimated && " (estimated end)"}
                    </Text>
                    <Text style={s.body}>
                      Arrive by {preview.arrival} (Ireland time)
                    </Text>
                    {form.duties.length > 0 && (
                      <Text style={s.body}>{form.duties.join(", ")}</Text>
                    )}
                    {!!form.description && (
                      <Text style={s.body}>{form.description}</Text>
                    )}
                    {!!replacementId &&
                      Object.entries(replacementAcknowledgements).map(
                        ([key, text]) => (
                          <Pressable
                            key={key}
                            accessibilityRole="checkbox"
                            accessibilityState={{
                              checked: !!replacementAck[key],
                            }}
                            onPress={() =>
                              setReplacementAck({
                                ...replacementAck,
                                [key]: !replacementAck[key],
                              })
                            }
                            style={s.notice}
                          >
                            <Text>
                              {replacementAck[key] ? "✓ " : "□ "}
                              {text}
                            </Text>
                          </Pressable>
                        ),
                      )}
                    {notice(
                      form.cover_type === "fixture"
                        ? pricing
                          ? `Free posting. Provisional €${(pricing.fixturePlatformFeeMinor / 100).toFixed(2)} platform fee at booking confirmation.`
                          : "Final booking pricing is shown before payment."
                        : pricing
                          ? `Provisional €${(pricing.advertPriceMinor / 100).toFixed(2)} advert / ${pricing.advertDurationDays} days. ${hosted ? "Payments are disabled for testing." : "Local simulated payment."}`
                          : "Final advert pricing is shown before payment.",
                    )}
                  </>
                )}
                {step < 5
                  ? button(
                      newTeam ? "Create team & continue" : "Continue",
                      () =>
                        act(async () => {
                          if (step === 0 && !form.organisation_id)
                            throw new Error("Choose who you are posting for.");
                          if (newTeam) {
                            if (teamName.trim().length < 3)
                              throw new Error(
                                "Enter a team name of at least 3 characters.",
                              );
                            const { id } = await request(
                              "/v1/organisations",
                              "POST",
                              { name: teamName.trim(), county: teamCounty },
                            );
                            if (!isCurrentSession()) return;
                            setForm((old: any) => ({
                              ...old,
                              organisation_id: id,
                              organisation_label: teamName.trim(),
                              county:
                                replacementId || old.venue
                                  ? old.county
                                  : teamCounty,
                            }));
                            setTeamName("");
                          }
                          if (step === 2 && !replacementId) {
                            if (search.busy)
                              throw new Error(
                                "Wait for the venue search to finish.",
                              );
                            if (
                              Date.parse(coverSchedule(form).arrival_at) <=
                              Date.now()
                            )
                              throw new Error("Choose a future arrival time.");
                            if (form.venue.trim().length < 3)
                              throw new Error(
                                "Enter a venue, Eircode or address.",
                              );
                          }
                          setStep(step + 1);
                        }),
                    )
                  : button("Create request", () =>
                      act(async () => {
                        if (
                          replacementId &&
                          (!replacement ||
                            !Object.keys(replacementAcknowledgements).every(
                              (k) => replacementAck[k],
                            ))
                        )
                          throw new Error(
                            "Confirm replacement authority, payment responsibility and original-booking review.",
                          );
                        const j = await request("/v1/jobs", "POST", {
                          ...form,
                          organisation_id:
                            form.organisation_id === "personal"
                              ? null
                              : form.organisation_id,
                          requested_application_deadline:
                            form.cover_type !== "fixture" &&
                            form.application_cutoff
                              ? irelandToUTC(form.application_cutoff)
                              : null,
                          ...(!replacementId && coverSchedule(form)),
                          budget: form.budget
                            ? Math.round(Number(form.budget) * 100)
                            : null,
                          ...(replacementId
                            ? {
                                starts_at: replacement.template.starts_at,
                                ends_at: replacement.template.ends_at,
                                arrival_at: replacement.template.arrival_at,
                                replacement: replacementDetails(
                                  replacement,
                                  replacementKey,
                                  replacementAck,
                                ),
                              }
                            : {}),
                        });
                        await openJob(j.id);
                      }),
                    )}
                {step > 0 && button("Back", () => setStep(step - 1), true)}
              </View>
            ) : (
              ownRequests.map((j) => (
                <Pressable
                  key={j.id}
                  accessibilityRole="button"
                  style={s.card}
                  onPress={() => openJob(j.id)}
                >
                  {badge(j.status)}
                  <Text style={s.cardTitle}>{j.title}</Text>
                  <Text style={s.body}>
                    {when(j.starts_at)} · {j.county}
                  </Text>
                </Pressable>
              ))
            )}
          </>
        ) : pathname.startsWith("/bookings/") ? (
          <BookingDetail
            key={pathname}
            id={pathname.split("/")[2]}
            me={me}
            request={request}
          />
        ) : tab === "Bookings" ? (
          <>
            <Text style={s.title}>Your diary.</Text>
            <Text style={s.muted}>
              Every fixture and next step in one place.
            </Text>
            {!bookings.length &&
              notice("Confirmed and reserved bookings will appear here.")}
            {bookings.map((b) => (
              <View style={s.card} key={b.id}>
                <View style={s.between}>
                  {badge(b.status)}
                  <Text style={s.price}>{money(b.fee)}</Text>
                </View>
                <Text style={s.cardTitle}>{b.title}</Text>
                <Text style={s.small}>
                  {b.organisation_name || "Personal request"}
                </Text>
                <Text style={s.body}>
                  {when(b.starts_at)} · {b.county}
                </Text>
                <Text style={s.body}>{b.practitioner?.name}</Text>
                <Text style={s.small}>
                  Payment: {b.payment_status} · Payout:{" "}
                  {b.transfer?.amount_reversed > 0
                    ? `Transfer reversed: €${(b.transfer.amount_reversed / 100).toFixed(2)} · support review`
                    : b.payout_status === "released"
                      ? "Transfer accepted · bank payout pending"
                      : label(b.payout_status)}
                </Text>
                {button(
                  "View booking & next steps",
                  () => router.push(("/bookings/" + b.id) as any),
                  true,
                )}
                {b.status === "awaiting_payment" &&
                  b.is_payer &&
                  b.simulated && (
                    <>
                      {notice(
                        "Local simulation only. No real money is charged.",
                      )}
                      {button("Simulate payment", () =>
                        act(async () => {
                          await request(`/v1/bookings/${b.id}/pay`, "POST", {
                            simulate: true,
                          });
                          await load();
                        }),
                      )}
                    </>
                  )}
                {b.can_complete &&
                  ["confirmed", "awaiting_completion"].includes(b.status) &&
                  new Date(b.ends_at) < new Date() &&
                  button("Confirm completed cover", () =>
                    act(async () => {
                      await request(
                        `/v1/bookings/${b.id}/complete`,
                        "POST",
                        {},
                      );
                      await load();
                    }),
                  )}
              </View>
            ))}
          </>
        ) : tab === "Updates" ? (
          <>
            <Text style={s.title}>In the loop.</Text>
            <Text style={s.muted}>
              Your messages, bookings and account updates.
            </Text>
            {button(
              "Mark all as read",
              () =>
                act(async () => {
                  await request("/v1/notifications/read", "POST", {});
                  await load();
                }),
              true,
            )}
            {notes.map((n) => (
              <View
                style={[
                  s.card,
                  !n.read_at && {
                    borderLeftColor: "#15211D",
                    borderLeftWidth: 3,
                  },
                ]}
                key={n.id}
              >
                <Text style={s.cardTitle}>{n.title}</Text>
                <Text style={s.body}>{n.body}</Text>
                <Text style={s.small}>{when(n.created_at)}</Text>
                {button(
                  "Open update",
                  () => {
                    router.push(mobileNotificationRoute(n.href) as any);
                  },
                  true,
                )}
              </View>
            ))}
            {!notes.length && notice("You’re all caught up.")}
          </>
        ) : tab === "Messages" ? (
          <>
            {!threadId && (
              <>
                {button(
                  "Your support cases",
                  () => router.push("/support-cases"),
                  true,
                )}
                {button("Contact support", () => router.push("/support"), true)}
                {button(
                  "Pitchside journal",
                  () => router.push("/articles" as any),
                  true,
                )}
                {button(
                  "Platform policies",
                  () => router.push("/policies" as any),
                  true,
                )}
                {hasStaffWorkspace(me) && <StaffWorkspaceLink />}
                {button(
                  "Your reports",
                  () => router.push("/message-reports" as any),
                  true,
                )}
              </>
            )}
            {!!history.error && notice(history.error)}
            {!!threadId && history.connection !== "idle" && (
              <Text
                accessibilityRole="text"
                style={[
                  s.small,
                  {
                    marginBottom: 12,
                    color:
                      history.connection === "connected"
                        ? "#176c47"
                        : "#647166",
                  },
                ]}
              >
                {history.connection === "connected"
                  ? "Live updates connected"
                  : history.connection === "denied"
                    ? "Conversation access ended"
                    : history.connection === "reconnecting"
                      ? "Reconnecting… Messages will refresh when connected."
                      : "Connecting to conversation…"}
              </Text>
            )}
            {!!threadId &&
              !thread &&
              !history.error &&
              notice("Loading conversation…")}
            {threadId && thread ? (
              <>
                <Text style={s.subheading}>
                  {threads.find((t) => t.id === threadId)?.title ||
                    (thread.kind === "support"
                      ? "Pitchside support"
                      : "Conversation")}
                </Text>
                {thread.state === "closed" ? (
                  <>
                    {notice(
                      "Conversation closed. History stays available while you have access. Messages awaiting moderation are on hold.",
                    )}
                    {thread.can_reopen &&
                      button(
                        "Reopen conversation",
                        () =>
                          act(async () => {
                            await request(
                              `/v1/conversations/${thread.id}/state`,
                              "POST",
                              {
                                action: "reopen",
                                expected_version: thread.lifecycle_version,
                              },
                            );
                            history.reload();
                          }),
                        true,
                      )}
                  </>
                ) : thread.can_close ? (
                  <>
                    <Text style={s.small}>
                      Finished here? Participants can reopen this conversation
                      to follow up. Booking, payment and review statuses stay
                      separate.
                    </Text>
                    {button(
                      "Close conversation",
                      () =>
                        act(async () => {
                          await request(
                            `/v1/conversations/${thread.id}/state`,
                            "POST",
                            {
                              action: "close",
                              expected_version: thread.lifecycle_version,
                            },
                          );
                          history.reload();
                        }),
                      true,
                    )}
                  </>
                ) : (
                  <Text style={s.small}>{thread.close_unavailable_reason}</Text>
                )}
                {thread.kind === "fixture" &&
                  notice(
                    "Identity protected. Free-text messages are reviewed before delivery.",
                  )}
                <Text style={[s.small, { marginBottom: 12 }]}>
                  {history.viewingOlder
                    ? "Viewing earlier messages"
                    : "Latest messages"}
                </Text>
                {history.data?.next_cursor &&
                  button("Older messages", history.older, true)}
                {history.viewingOlder && (
                  <>
                    {button("Newer messages", history.newer, true)}
                    {button("Latest messages", history.latest, true)}
                  </>
                )}
                <MessageHistory
                  key={`${threadId}:${history.data?.focused_message || ""}:${messages[0]?.id || ""}`}
                  messages={messages}
                  focused={history.data?.focused_message}
                  enabled={focused}
                  viewport={viewport}
                  acknowledge={history.acknowledge}
                  scrollTo={scrollToMessage}
                  render={(m) => (
                    <View
                      style={[
                        s.bubble,
                        m.mine && s.mine,
                        history.data?.focused_message === m.id && {
                          borderWidth: 2,
                          borderColor: "#176c47",
                        },
                      ]}
                    >
                      {history.data?.focused_message === m.id && (
                        <Text style={s.small}>
                          Message from your notification
                        </Text>
                      )}
                      <Text style={s.small}>
                        {m.author} · {when(m.created_at)}
                      </Text>
                      <Text style={s.body}>{m.body}</Text>
                      {!m.mine && m.status === "released" && (
                        <ReportMessage id={m.id} request={request} />
                      )}
                      {m.status !== "released" &&
                        badge(
                          m.removed_after_review
                            ? "Removed after review"
                            : m.status,
                        )}
                    </View>
                  )}
                />
                {thread.state === "open" &&
                  input("Write a message", body, setBody, { multiline: true })}
                {thread.state === "open" &&
                  button("Send message", () =>
                    act(async () => {
                      const id = Crypto.randomUUID();
                      await request(
                        `/v1/conversations/${thread.id}/messages`,
                        "POST",
                        { body, client_message_id: id },
                      );
                      setBody("");
                      history.latest();
                    }),
                  )}
              </>
            ) : (
              <>
                <Text style={s.title}>Conversations.</Text>
                <Text style={s.muted}>Keep your cover coordinated.</Text>
                {threads.map((t) => (
                  <Pressable
                    style={s.card}
                    key={t.id}
                    onPress={() => {
                      router.push(("/messages/" + t.id) as any);
                    }}
                  >
                    <Text style={s.cardTitle}>
                      {t.title || "Pitchside support"}
                    </Text>
                    <View style={s.between}>
                      <Text style={s.small}>
                        {t.state === "closed" ? "Closed · " : ""}
                        {label(t.kind)} conversation
                      </Text>
                      {t.unread > 0 && badge(`${t.unread} unread`)}
                    </View>
                  </Pressable>
                ))}
                {!threads.length &&
                  notice("Start a conversation from a quoted opportunity.")}
              </>
            )}
          </>
        ) : null}
      </ScrollView>
      <View style={s.tabs}>
        {(
          [
            ["Home", "home", "Home"],
            me?.is_practitioner
              ? ["Discover", "search", "Find work"]
              : ["Requests", "search", "Find cover"],
            me
              ? ["Bookings", "calendar", "Bookings"]
              : ["Discover", "calendar", "Find work"],
            me
              ? ["Messages", "message", "Inbox"]
              : ["Profile", "profile", "Account"],
          ] as const
        ).map(([t, icon, title]) => (
          <Pressable
            key={t}
            accessibilityRole="tab"
            accessibilityLabel={title}
            accessibilityState={{ selected: tab === t }}
            onPress={() => setTab(t)}
            style={s.tab}
          >
            <AppIcon
              name={icon as AppIconName}
              size={24}
              color={tab === t ? "#15211D" : "#66736D"}
            />
            <Text style={[s.tabText, tab === t && s.active]}>{title}</Text>
          </Pressable>
        ))}
      </View>
    </SafeAreaView>
  );
}
const s = StyleSheet.create({
  headerIdentity: {
    flex: 1,
    flexDirection: "row",
    alignItems: "center",
    minWidth: 0,
  },
  headerTitle: {
    flexShrink: 1,
    fontSize: 20,
    fontWeight: "700",
    color: "#15211D",
  },
  headerAction: {
    width: 44,
    height: 44,
    alignItems: "center",
    justifyContent: "center",
  },
  unreadDot: {
    position: "absolute",
    right: 10,
    top: 8,
    width: 7,
    height: 7,
    borderRadius: 4,
    backgroundColor: "#DDF75C",
  },
  opportunityRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
    paddingVertical: 13,
    borderBottomWidth: 1,
    borderColor: "#EBEEE8",
  },
  opportunityIcon: {
    width: 44,
    height: 44,
    borderRadius: 10,
    backgroundColor: "#F1F2ED",
    alignItems: "center",
    justifyContent: "center",
  },
  opportunityTitle: {
    fontSize: 16,
    lineHeight: 21,
    fontWeight: "800",
    color: "#15211D",
    marginBottom: 3,
  },
  metrics: { flexDirection: "row", gap: 10, marginTop: 24, marginBottom: 28 },
  metric: {
    flex: 1,
    paddingVertical: 18,
    alignItems: "center",
    borderRadius: 16,
    backgroundColor: "white",
    borderWidth: 1,
    borderColor: "#E3E8DF",
  },
  metricValue: {
    fontSize: 23,
    fontWeight: "800",
    color: "#15211D",
    marginBottom: 4,
  },
  sectionHeading: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
    marginTop: 8,
  },
  profileTabs: {
    flexDirection: "row",
    marginVertical: 22,
    borderBottomWidth: 1,
    borderColor: "#DFE5DB",
  },
  profileTab: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    minHeight: 48,
  },
  profileTabActive: { borderBottomWidth: 3, borderColor: "#15211D" },
  profileTabText: { fontSize: 12, fontWeight: "600", color: "#15211D" },
  root: {
    flex: 1,
    backgroundColor: "#F8F9F6",
    width: "100%",
    maxWidth: 480,
    alignSelf: "center",
  },
  header: {
    height: 64,
    paddingHorizontal: 20,
    gap: 12,
    backgroundColor: "#fff",
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
  },
  brandRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    flexShrink: 1,
  },
  compactHeader: { paddingHorizontal: 16, gap: 8 },
  compactLogo: { fontSize: 17 },
  brandMark: { flexDirection: "row", gap: 3, paddingHorizontal: 3 },
  brandSlash: {
    width: 8,
    height: 21,
    backgroundColor: "#DDF75C",
    transform: [{ skewX: "-18deg" }],
  },
  logo: {
    fontSize: 20,
    fontStyle: "italic",
    fontWeight: "900",
    color: "#15211D",
    letterSpacing: -0.6,
    flexShrink: 1,
  },
  avatar: {
    backgroundColor: "#F0F0EA",
    width: 44,
    height: 44,
    borderRadius: 22,
    alignItems: "center",
    justifyContent: "center",
  },
  avatarText: { color: "#15211D", fontSize: 17, fontWeight: "700" },
  local: {
    textAlign: "center",
    fontSize: 9,
    letterSpacing: 0.6,
    padding: 7,
    color: "#78856b",
    backgroundColor: "#eaf0e3",
  },
  content: {
    padding: 22,
    paddingBottom: 35,
    maxWidth: 680,
    width: "100%",
    alignSelf: "center",
  },
  eyebrow: {
    fontSize: 10,
    fontWeight: "700",
    letterSpacing: 1.7,
    color: "#55715F",
    marginTop: 12,
    marginBottom: 14,
  },
  title: {
    fontSize: 36,
    fontWeight: "800",
    letterSpacing: -1.4,
    color: "#15211D",
    lineHeight: 42,
    marginBottom: 14,
  },
  subheading: {
    fontSize: 21,
    fontWeight: "700",
    color: "#15211D",
    marginBottom: 15,
  },
  muted: { fontSize: 15, color: "#78826f", lineHeight: 23, marginBottom: 24 },
  card: {
    backgroundColor: "#fff",
    padding: 22,
    borderRadius: 20,
    borderWidth: 1,
    borderColor: "#e0e6d9",
    marginBottom: 17,
  },
  cardTitle: {
    fontSize: 18,
    fontWeight: "700",
    color: "#15211D",
    lineHeight: 25,
    marginTop: 12,
    marginBottom: 8,
  },
  body: { fontSize: 14, color: "#52635A", lineHeight: 23, marginBottom: 10 },
  small: { fontSize: 12, color: "#65756B", lineHeight: 18 },
  between: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  sport: { fontSize: 27 },
  badge: {
    backgroundColor: "#EFF4E8",
    borderRadius: 5,
    paddingVertical: 5,
    paddingHorizontal: 9,
    alignSelf: "flex-start",
  },
  badgeText: {
    fontSize: 11,
    fontWeight: "600",
    color: "#5b7949",
    textTransform: "capitalize",
  },
  tags: { flexDirection: "row", gap: 8, marginBottom: 18 },
  price: { fontSize: 21, fontWeight: "700", color: "#15211D" },
  divider: { height: 1, backgroundColor: "#e7ecdf", marginVertical: 14 },
  back: { fontSize: 13, color: "#15211D", fontWeight: "600", marginBottom: 14 },
  input: {
    backgroundColor: "#fff",
    borderWidth: 1,
    borderColor: "#d7dfce",
    borderRadius: 8,
    padding: 14,
    fontSize: 15,
    color: "#15211D",
    marginBottom: 15,
    minHeight: 50,
  },
  button: {
    backgroundColor: "#15211D",
    paddingVertical: 14,
    paddingHorizontal: 20,
    borderRadius: 8,
    alignItems: "center",
    marginVertical: 7,
  },
  buttonText: { fontSize: 15, fontWeight: "700", color: "#fff" },
  secondary: {
    backgroundColor: "#eef4e7",
    borderWidth: 1,
    borderColor: "#d6e2c9",
  },
  notice: {
    backgroundColor: "#f0eedf",
    padding: 15,
    borderRadius: 8,
    marginVertical: 14,
  },
  noticeText: { fontSize: 13, lineHeight: 21, color: "#867e57" },
  error: { backgroundColor: "#fff0e8", padding: 14 },
  tabs: {
    flexDirection: "row",
    justifyContent: "space-around",
    paddingTop: 10,
    paddingBottom: 8,
    borderTopWidth: 1,
    borderColor: "#dfe6d6",
    backgroundColor: "#fff",
  },
  tab: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: 2,
    paddingVertical: 6,
    minWidth: 0,
    minHeight: 54,
  },
  tabIcon: { fontSize: 24, color: "#9aa58e" },
  tabText: {
    fontSize: 12,
    color: "#25352D",
    marginTop: 5,
    paddingHorizontal: 7,
    paddingVertical: 3,
    borderRadius: 9,
  },
  active: { color: "#15211D", fontWeight: "700", backgroundColor: "#DDF75C" },
  bubble: {
    backgroundColor: "#fff",
    borderRadius: 10,
    padding: 15,
    marginVertical: 7,
    maxWidth: "90%",
    alignSelf: "flex-start",
  },
  mine: { alignSelf: "flex-end", backgroundColor: "#E9F2CC" },
});
