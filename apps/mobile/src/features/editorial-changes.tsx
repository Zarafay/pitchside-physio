import { useState } from "react";
import { View, Text, Pressable, StyleSheet } from "react-native";
import { router, useLocalSearchParams } from "expo-router";
import * as Linking from "expo-linking";
import {
  useEditorialChanges,
  type EditorialAPI,
} from "@pitchside/contracts/use-editorial-changes";
import {
  editorialSurfaces,
  editorialActions,
  type EditorialSurface,
  type EditorialAction,
} from "@pitchside/contracts/editorial";
import { mobileApiURL } from "../api-url";
export function EditorialChanges({ request }: { request: EditorialAPI }) {
  const params = useLocalSearchParams<{
      change?: string;
      surface?: string;
      page?: string;
    }>(),
    id = typeof params.change === "string" ? params.change : undefined,
    surface = Object.hasOwn(editorialSurfaces, params.surface || "")
      ? params.surface!
      : "all",
    page = Math.min(10000, Math.max(1, Math.floor(Number(params.page) || 1)));
  const { data, error, refresh } = useEditorialChanges(
      request,
      surface,
      page,
      id,
    ),
    [linkError, setLinkError] = useState("");
  const navigate = (values: Record<string, string>) =>
    router.push(
      ("/admin/content-changes?" + new URLSearchParams(values)) as any,
    );
  const button = (label: string, action: () => void) => (
    <Pressable accessibilityRole="button" style={s.button} onPress={action}>
      <Text style={s.buttonText}>{label}</Text>
    </Pressable>
  );
  async function editor() {
    try {
      setLinkError("");
      const origin = new URL(mobileApiURL);
      origin.port = "3008";
      origin.pathname = "/";
      origin.search = "";
      origin.hash = "";
      await Linking.openURL(new URL(data.editor_href, origin).toString());
    } catch {
      setLinkError(
        "The website editor could not be opened. Retry or use the admin website.",
      );
    }
  }
  return (
    <View style={s.stack}>
      <Text accessibilityRole="header" style={s.title}>
        Content changes
      </Text>
      <Text style={s.body}>
        Recorded updates to the website, policy pages and journal.
      </Text>
      {button("Refresh changes", refresh)}
      {!id && (
        <View style={s.filters}>
          {Object.entries({ all: "All content", ...editorialSurfaces }).map(
            ([key, label]) => (
              <Pressable
                key={key}
                accessibilityRole="button"
                accessibilityState={{ selected: surface === key }}
                style={[s.button, surface === key && s.selected]}
                onPress={() => navigate({ surface: key, page: "1" })}
              >
                <Text style={s.buttonText}>{label}</Text>
              </Pressable>
            ),
          )}
        </View>
      )}
      {error ? (
        <Text accessibilityRole="alert" style={s.body}>
          {error}
        </Text>
      ) : !data ? (
        <Text style={s.body}>Loading content changes…</Text>
      ) : id ? (
        <View style={s.card}>
          <Text style={s.small}>
            {editorialSurfaces[data.surface as EditorialSurface]}
          </Text>
          <Text accessibilityRole="header" style={s.heading}>
            {editorialActions[data.action as EditorialAction]}
          </Text>
          <Text style={s.body}>
            {data.actor_name || "Former administrator"} ·{" "}
            {new Date(data.created_at).toLocaleString("en-IE", {
              timeZone: "Europe/Dublin",
            })}{" "}
            Ireland
          </Text>
          <Text style={s.body}>Recorded revision {data.revision}</Text>
          <Text style={s.body}>
            This records a completed change. Current revision:{" "}
            {data.current?.revision}
            {data.surface !== "content"
              ? ` · ${data.current?.is_published ? "Published version " + data.current.published_revision : "Unpublished"}`
              : ""}
            .
          </Text>
          {button("Open website editor", () => {
            void editor();
          })}
          <Text style={s.small}>
            Editing opens the admin website and may require signing in there.
          </Text>
          {!!linkError && (
            <Text accessibilityRole="alert" style={s.body}>
              {linkError}
            </Text>
          )}
          {button("All content changes", () =>
            navigate({ surface, page: String(page) }),
          )}
        </View>
      ) : (
        <>
          {!data.items.length && (
            <Text style={s.body}>No content changes match this filter.</Text>
          )}
          {data.items.map((c: any) => (
            <Pressable
              accessibilityRole="button"
              key={c.id}
              style={s.card}
              onPress={() =>
                navigate({ surface, page: String(page), change: c.id })
              }
            >
              <Text style={s.small}>
                {editorialSurfaces[c.surface as EditorialSurface]}
              </Text>
              <Text style={s.heading}>
                {editorialActions[c.action as EditorialAction]}
              </Text>
              <Text style={s.body}>
                Revision {c.revision} · {c.actor_name || "Former administrator"}
              </Text>
              <Text style={s.small}>
                {new Date(c.created_at).toLocaleString("en-IE", {
                  timeZone: "Europe/Dublin",
                })}{" "}
                Ireland
              </Text>
              <Text style={s.buttonText}>Review change →</Text>
            </Pressable>
          ))}
          <Text style={s.small}>
            Page {data.page} of {Math.max(1, Math.ceil(data.total / 25))}
          </Text>
          {data.page > 1 &&
            button("Previous changes", () =>
              navigate({ surface, page: String(data.page - 1) }),
            )}
          {data.page * 25 < data.total &&
            button("Next changes", () =>
              navigate({ surface, page: String(data.page + 1) }),
            )}
        </>
      )}
    </View>
  );
}
const s = StyleSheet.create({
  stack: { gap: 16 },
  title: { fontSize: 30, fontWeight: "900", color: "#15251f" },
  heading: { fontSize: 22, fontWeight: "800", color: "#15251f" },
  body: { fontSize: 16, lineHeight: 25, color: "#33473c" },
  small: { fontSize: 13, lineHeight: 20, color: "#52665b" },
  card: {
    padding: 18,
    borderRadius: 16,
    borderWidth: 1,
    borderColor: "#dce5dd",
    backgroundColor: "#fff",
    gap: 12,
  },
  filters: { flexDirection: "row", flexWrap: "wrap", gap: 8 },
  button: {
    padding: 13,
    minHeight: 44,
    borderRadius: 12,
    borderWidth: 1,
    borderColor: "#ccd8ce",
  },
  buttonText: { fontSize: 14, fontWeight: "700", color: "#15251f" },
  selected: { backgroundColor: "#e1fa57" },
});
