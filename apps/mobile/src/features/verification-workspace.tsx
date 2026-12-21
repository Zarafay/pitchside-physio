import { useEffect, useRef, useState } from "react";
import { View, Text, TextInput, Pressable, StyleSheet } from "react-native";
import { router } from "expo-router";
import { StudentReview } from "./student-profile";
import { CredentialInformation } from "./credential-information";
import { saveCaseFile } from "./case-file-device";
import { useSession } from "../components/session";
const filters = [
  "pending",
  "needs_information",
  "expiring",
  "expired",
  "failed",
  "rejected",
  "all",
];
const label = (s: string) => s.replaceAll("_", " ");
type Request = (path: string, method?: string, body?: any) => Promise<any>;
function Action({
  title,
  run,
  disabled = false,
}: {
  title: string;
  run: () => void;
  disabled?: boolean;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ disabled }}
      disabled={disabled}
      onPress={run}
      style={[s.button, disabled && { opacity: 0.45 }]}
    >
      <Text style={s.buttonText}>{title}</Text>
    </Pressable>
  );
}
function DocumentWorkspace({
  request,
  initialFilter,
  account = "",
}: {
  request: Request;
  initialFilter?: string;
  account?: string;
}) {
  const { isCurrentSession } = useSession();
  const [filter, setFilter] = useState(
      filters.includes(initialFilter || "") ? initialFilter! : "pending",
    ),
    [query, setQuery] = useState(""),
    [search, setSearch] = useState(""),
    [page, setPage] = useState(1),
    [revision, setRevision] = useState(0),
    [loaded, setLoaded] = useState<any>(null),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    [notice, setNotice] = useState(""),
    [notes, setNotes] = useState<Record<string, string>>({});
  const lock = useRef(false);
  const path =
    "/v1/admin/credentials?" +
    new URLSearchParams({
      filter,
      q: search,
      page: String(page),
      ...(account ? { account } : {}),
    });
  const data =
    loaded?.path === path && loaded.request === request ? loaded.data : null;
  const loadError =
    loaded?.path === path && loaded.request === request ? loaded.error : "";
  useEffect(() => {
    let active = true;
    const load = () =>
      request(path)
        .then((data) => {
          if (active) setLoaded({ path, request, data });
        })
        .catch((e) => {
          if (active) {
            setLoaded({ path, request, error: e.message });
            setNotice("");
          }
        });
    void load();
    const timer = setInterval(load, 15000);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [request, path, revision]);
  async function reload() {
    setRevision((x) => x + 1);
  }
  async function act(c: any, action: string) {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      if (action === "download") {
        const bytes = await request(`/v1/credentials/${c.id}/document`);
        const outcome = await saveCaseFile(
          bytes,
          `credential-${c.id}.${c.document_mime === "application/pdf" ? "pdf" : c.document_mime === "image/png" ? "png" : c.document_mime === "image/jpeg" ? "jpg" : "bin"}`,
          c.document_mime || "application/octet-stream",
          isCurrentSession,
        );
        if (isCurrentSession())
          setNotice(
            outcome === "cancelled"
              ? "Saving cancelled."
              : "Document opened for saving. Keep any saved copy private.",
          );
      } else {
        const note = notes[c.id]?.trim() || "";
        await request(
          `/v1/admin/credentials/${c.id}${action === "information" || action === "rescan" ? "/" + action : ""}`,
          "POST",
          action === "rescan"
            ? { reason: note }
            : action === "information"
              ? { version: c.review_version, question: note }
              : { version: c.review_version, status: action, note },
        );
        if (isCurrentSession()) {
          setNotice("Review saved and audit recorded.");
          await reload();
        }
      }
    } catch (e: any) {
      if (isCurrentSession()) {
        setError(e.message);
        await reload();
      }
    } finally {
      lock.current = false;
      if (isCurrentSession()) setBusy(false);
    }
  }
  return (
    <View style={s.stack}>
      <Text accessibilityRole="header" style={s.title}>
        Credential verification
      </Text>
      <Text style={s.body}>
        Review evidence, ask for information and record your decision.
      </Text>
      {!!account && (
        <Action
          title="Show all practitioners"
          run={() => router.replace("/verification")}
        />
      )}
      <TextInput
        accessibilityLabel="Search documents"
        placeholder="Practitioner, document or profession"
        maxLength={160}
        value={query}
        onChangeText={setQuery}
        style={s.input}
      />
      <Action
        title="Search documents"
        disabled={busy}
        run={() => {
          setSearch(query.trim());
          setPage(1);
          setRevision((x) => x + 1);
        }}
      />
      <View style={s.filters}>
        {filters.map((f) => (
          <Pressable
            key={f}
            accessibilityRole="radio"
            accessibilityState={{ checked: filter === f }}
            onPress={() => {
              setFilter(f);
              setPage(1);
            }}
            style={[s.chip, filter === f && { backgroundColor: "#DDF75C" }]}
          >
            <Text>{label(f)}</Text>
          </Pressable>
        ))}
      </View>
      <Action
        title="Refresh documents"
        disabled={busy}
        run={() => void reload()}
      />
      {!!(error || loadError) && (
        <Text accessibilityRole="alert">{error || loadError}</Text>
      )}
      {!!notice && <Text accessibilityLiveRegion="polite">{notice}</Text>}
      {!data && !loadError && <Text>Loading documents…</Text>}
      {data && (
        <>
          <Text>
            {data.total} {data.total === 1 ? "document" : "documents"} · Page{" "}
            {page} of {Math.max(1, Math.ceil(data.total / data.page_size))}
          </Text>
          {!data.items.length && <Text>No documents match this queue.</Text>}
          {data.items.map((c: any) => (
            <View key={c.id} style={s.card}>
              <Text style={s.heading}>{c.full_name}</Text>
              <Text style={s.heading}>{c.label}</Text>
              <Text style={s.body}>
                {label(c.kind)} · {c.profession || "Practitioner"} ·{" "}
                {label(c.status)}
              </Text>
              <Text style={s.body}>
                {c.expires_at
                  ? `Valid through ${c.expires_at} (Europe/Dublin)`
                  : "No expiry date recorded."}
              </Text>
              {c.has_replacement && (
                <Text>Approved replacement evidence is available.</Text>
              )}
              {c.storage_path && c.scan_status === "clean" ? (
                <Action
                  title="Download private document"
                  disabled={busy}
                  run={() => void act(c, "download")}
                />
              ) : (
                <Text style={s.body}>
                  {!c.storage_path
                    ? "Synthetic credential; no file attached."
                    : `Safety check: ${label(c.scan_status)}. Download unavailable.`}
                </Text>
              )}
              <CredentialInformation
                credential={c}
                credentials={[]}
                request={request}
                reload={reload}
                practitioner={false}
              />
              {!!c.information_request?.replacement_id && (
                <Action
                  title="View linked practitioner documents"
                  run={() =>
                    router.push(`/verification?filter=all&account=${c.user_id}`)
                  }
                />
              )}
              {c.can_review === false ? (
                <Text>Another verifier must review your own evidence.</Text>
              ) : (
                <>
                  <TextInput
                    accessibilityLabel={`Review note for ${c.label}`}
                    placeholder="Evidence checked, reason or information request"
                    multiline
                    maxLength={2000}
                    value={notes[c.id] || ""}
                    onChangeText={(value) =>
                      setNotes((x) => ({ ...x, [c.id]: value }))
                    }
                    style={s.input}
                  />
                  <Action
                    title="Approve document"
                    disabled={
                      busy ||
                      c.status === "approved" ||
                      c.status === "needs_information" ||
                      !c.scan_cleared ||
                      (!!c.expires_at && c.days_remaining < 0)
                    }
                    run={() => void act(c, "approved")}
                  />
                  <Action
                    title="Reject document"
                    disabled={busy || c.status === "rejected"}
                    run={() => void act(c, "rejected")}
                  />
                  <Action
                    title="Request information"
                    disabled={
                      busy || !["pending", "rejected"].includes(c.status)
                    }
                    run={() => void act(c, "information")}
                  />
                  {c.scan_status === "failed" && (
                    <Action
                      title="Retry safety check"
                      disabled={busy}
                      run={() => void act(c, "rescan")}
                    />
                  )}
                </>
              )}
            </View>
          ))}
          <Action
            title="Previous page"
            disabled={busy || page <= 1}
            run={() => setPage((x) => x - 1)}
          />
          <Action
            title="Next page"
            disabled={busy || page * data.page_size >= data.total}
            run={() => setPage((x) => x + 1)}
          />
        </>
      )}
    </View>
  );
}
const s = StyleSheet.create({
  stack: { gap: 16 },
  title: { fontSize: 28, fontWeight: "800", color: "#15211D" },
  heading: { fontSize: 18, fontWeight: "700", color: "#15211D" },
  body: { fontSize: 14, lineHeight: 22, color: "#526059" },
  card: { backgroundColor: "white", padding: 18, borderRadius: 16, gap: 12 },
  input: {
    backgroundColor: "white",
    borderWidth: 1,
    borderColor: "#D6DED3",
    borderRadius: 10,
    padding: 14,
  },
  button: { backgroundColor: "#EAF0E3", padding: 14, borderRadius: 10 },
  buttonText: { fontWeight: "700", color: "#15211D" },
  filters: { flexDirection: "row", flexWrap: "wrap", gap: 8 },
  chip: { padding: 12, borderRadius: 20, backgroundColor: "#EAF0E3" },
});

export function VerificationWorkspace({
  request,
  initialFilter,
  account = "",
  initialView = "",
}: {
  request: Request;
  initialFilter?: string;
  account?: string;
  initialView?: string;
}) {
  const students = initialView === "students";
  const navigate = (view: string) =>
    router.replace(
      "/verification?" +
        new URLSearchParams({
          ...(view ? { view } : {}),
          ...(account ? { account } : {}),
        }),
    );
  return (
    <View style={{ gap: 16 }}>
      <View style={{ flexDirection: "row", gap: 8, flexWrap: "wrap" }}>
        <Action
          title={(students ? "" : "✓ ") + "Documents"}
          run={() => navigate("")}
        />
        <Action
          title={(students ? "✓ " : "") + "Student information"}
          run={() => navigate("students")}
        />
        {!!account && (
          <Action
            title="Show all accounts"
            run={() =>
              router.replace(
                "/verification" + (students ? "?view=students" : ""),
              )
            }
          />
        )}
      </View>
      {students ? (
        <StudentReview key={account} request={request} account={account} />
      ) : (
        <DocumentWorkspace
          request={request}
          initialFilter={initialFilter}
          account={account}
        />
      )}
    </View>
  );
}
