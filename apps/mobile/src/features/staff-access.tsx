import { useEffect, useState } from "react";
import { View, Text, TextInput, Pressable, StyleSheet } from "react-native";
import {
  useStaffAccess,
  staffPermissions,
} from "@pitchside/contracts/use-staff-access";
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
      style={[s.button, disabled && { opacity: 0.4 }]}
    >
      <Text style={s.label}>{title}</Text>
    </Pressable>
  );
}
function Access({ request, id }: { request: Request; id: string }) {
  const v = useStaffAccess(request, id);
  return (
    <View style={s.card}>
      <Text style={s.title}>{v.data?.full_name || "Staff access"}</Text>
      <Text style={s.body}>
        Grant each department separately. Full administrator access is excluded. Authenticator verification is required.
      </Text>
      {!!v.error && <Text accessibilityRole="alert">{v.error}</Text>}
      {!!v.notice && <Text>{v.notice}</Text>}
      {v.data &&
        staffPermissions.map((permission) => (
          <View key={permission.key} style={s.stack}>
            <Text style={s.label}>
              {permission.title} ·{" "}
              {v.data.permissions.includes(permission.key)
                ? "Enabled"
                : "Not enabled"}
            </Text>
            <Text style={s.body}>{permission.description}</Text>
            <Action
              title={`${v.data.permissions.includes(permission.key) ? "Remove" : "Grant"} ${permission.key} access`}
              disabled={
                v.busy ||
                v.data.is_admin ||
                v.data.account_state !== "active" ||
                v.data.verification_status === "suspended"
              }
              run={() =>
                void v.save(
                  permission.key,
                  !v.data.permissions.includes(permission.key),
                )
              }
            />
          </View>
        ))}
      <Action title="Reload access" disabled={v.busy} run={v.refresh} />
    </View>
  );
}
export function StaffAccessScreen({ request }: { request: Request }) {
  const [query, setQuery] = useState(""),
    [search, setSearch] = useState(""),
    [page, setPage] = useState(1),
    [selected, setSelected] = useState(""),
    [version, setVersion] = useState(0),
    [loaded, setLoaded] = useState<{
      key: string;
      request: Request;
      result: any;
      error: string;
    } | null>(null);
  const key = JSON.stringify([search, page, version]);
  const current =
    loaded?.key === key && loaded.request === request ? loaded : null;
  const result = current?.result;
  const error = current?.error;
  useEffect(() => {
    let active = true;
    request(
      "/v1/admin/directory?" +
        new URLSearchParams({ q: search, page: String(page) }),
    )
      .then((x) => {
        if (active) setLoaded({ key, request, result: x, error: "" });
      })
      .catch((e) => {
        if (active) setLoaded({ key, request, result: null, error: e.message });
      });
    return () => {
      active = false;
    };
  }, [request, search, page, key]);
  return (
    <View style={s.stack}>
      <Text accessibilityRole="header" style={s.title}>
        Staff workspace access
      </Text>
      <Text style={s.body}>
        Choose a user account to manage its department permissions.
      </Text>
      <TextInput
        accessibilityLabel="Find an account"
        placeholder="Search name or email"
        value={query}
        maxLength={160}
        onChangeText={setQuery}
        style={s.input}
      />
      <Action
        title="Search accounts"
        run={() => {
          setPage(1);
          setSearch(query.trim());
          setSelected("");
          setVersion((x) => x + 1);
        }}
      />
      {!!error && <Text accessibilityRole="alert">{error}</Text>}
      {!result && !error && <Text>Loading accounts…</Text>}
      {!!selected && <Access key={selected} request={request} id={selected} />}
      {result &&
        !result.items.some(
          (x: any) => x.kind !== "organisation" && !x.is_admin,
        ) && (
          <Text style={s.body}>
            No eligible staff accounts on this page. Try another search or page.
          </Text>
        )}
      {result?.items
        .filter((x: any) => x.kind !== "organisation" && !x.is_admin)
        .map((x: any) => (
          <View key={x.id} style={s.card}>
            <Text style={s.label}>{x.name}</Text>
            <Text style={s.body}>{x.email}</Text>
            <Action title={"Manage " + x.name} run={() => setSelected(x.id)} />
          </View>
        ))}
      {result && (
        <>
          <Text style={s.body}>
            Page {page} of{" "}
            {Math.max(1, Math.ceil(result.total / result.page_size))}
          </Text>
          <Action
            title="Previous accounts"
            disabled={page <= 1}
            run={() => {
              setPage((x) => x - 1);
              setSelected("");
            }}
          />
          <Action
            title="Next accounts"
            disabled={page * result.page_size >= result.total}
            run={() => {
              setPage((x) => x + 1);
              setSelected("");
            }}
          />
        </>
      )}
    </View>
  );
}
const s = StyleSheet.create({
  stack: { gap: 16 },
  card: { padding: 20, gap: 12, backgroundColor: "white", borderRadius: 16 },
  title: { fontSize: 24, fontWeight: "800", color: "#15211D" },
  label: { fontSize: 14, fontWeight: "700", color: "#15211D" },
  body: { fontSize: 14, lineHeight: 22, color: "#526059" },
  button: { padding: 14, borderRadius: 10, backgroundColor: "#EAF0E3" },
  input: {
    padding: 14,
    borderRadius: 10,
    borderWidth: 1,
    borderColor: "#D6DED3",
    backgroundColor: "white",
  },
});
