import { useEffect, useState } from "react";
import {
  View,
  Text,
  Pressable,
  StyleSheet,
  Image,
  TextInput,
} from "react-native";
import { router, useLocalSearchParams } from "expo-router";
import { articleMinutes } from "@pitchside/contracts/articles";
import { contentImageURL } from "@pitchside/contracts/site-content";
import { mobileApiURL } from "../api-url";
import { useForeground } from "../components/use-foreground";
export function Articles({ slug }: { slug?: string }) {
  const params = useLocalSearchParams<{ q?: string; page?: string }>(),
    q = typeof params.q === "string" ? params.q : "",
    page = Math.min(10000, Math.max(1, Math.floor(Number(params.page) || 1)));
  const [search, setSearch] = useState(q),
    [retry, setRetry] = useState(0),
    [result, setResult] = useState<{
      key: string;
      data?: any;
      error?: string;
    } | null>(null);
  const foreground = useForeground(),
    key = JSON.stringify([slug, q, page, retry, foreground]);
  useEffect(() => {
    let active = true;
    fetch(
      `${mobileApiURL}/v1/articles${slug ? "/" + encodeURIComponent(slug) : "?" + new URLSearchParams({ q, page: String(page) })}`,
    )
      .then(async (r) => {
        if (!r.ok)
          throw new Error(
            r.status === 404
              ? "This article is not available."
              : "Articles could not be loaded. Please retry.",
          );
        return r.json();
      })
      .then((data) => {
        if (active) setResult({ key, data });
      })
      .catch((e) => {
        if (active) setResult({ key, error: e.message });
      });
    return () => {
      active = false;
    };
  }, [slug, q, page, key]);
  const current = result?.key === key ? result : null,
    d = current?.data?.document;
  const go = (p: number, text = q) =>
    router.push(
      ("/articles?" + new URLSearchParams({ q: text, page: String(p) })) as any,
    );
  const button = (label: string, action: () => void) => (
    <Pressable accessibilityRole="button" style={s.button} onPress={action}>
      <Text style={s.buttonText}>{label}</Text>
    </Pressable>
  );
  return (
    <View style={s.stack}>
      {!slug && (
        <>
          <Text style={s.kicker}>THE PITCHSIDE JOURNAL</Text>
          <Text accessibilityRole="header" style={s.title}>
            More ready for matchday.
          </Text>
          <Text style={s.body}>
            Club guides, community stories and news from Pitchside.
          </Text>
          <TextInput
            accessibilityLabel="Search articles"
            placeholder="Search a title or category"
            value={search}
            onChangeText={setSearch}
            maxLength={120}
            onSubmitEditing={() => go(1, search)}
            style={s.input}
          />
          {button("Search articles", () => go(1, search))}
        </>
      )}
      {current?.error ? (
        <>
          <Text accessibilityRole="alert" style={s.body}>
            {current.error}
          </Text>
          {button("Retry articles", () => setRetry((n) => n + 1))}
        </>
      ) : !current?.data ? (
        <Text style={s.body}>Loading articles…</Text>
      ) : d ? (
        <>
          <Text style={s.kicker}>
            {d.category} · {articleMinutes(d)} min read
          </Text>
          <Text accessibilityRole="header" style={s.title}>
            {d.title}
          </Text>
          <Text style={s.summary}>{d.summary}</Text>
          {d.cover && (
            <Image
              source={{ uri: contentImageURL(d.cover, mobileApiURL) }}
              accessibilityLabel={d.cover_alt}
              style={s.cover}
            />
          )}
          {d.sections.map((section: any, i: number) => (
            <View key={i} style={s.stack}>
              <Text accessibilityRole="header" style={s.heading}>
                {section.heading}
              </Text>
              <Text selectable style={s.body}>
                {section.body}
              </Text>
            </View>
          ))}
          <Text style={s.small}>
            Published{" "}
            {new Date(current.data.published_at).toLocaleDateString("en-IE")}
          </Text>
        </>
      ) : (
        <>
          {current.data.items.length === 0 ? (
            <View style={s.card}>
              <Text style={s.heading}>
                No articles yet{q ? " for this search" : ""}
              </Text>
              <Text style={s.body}>
                Explore pitchside cover while our next stories are being
                prepared.
              </Text>
              {button("Explore opportunities", () =>
                router.push("/discover" as any),
              )}
              {!!q && button("Clear search", () => go(1, ""))}
            </View>
          ) : (
            current.data.items.map((r: any) => (
              <Pressable
                key={r.id}
                accessibilityRole="button"
                accessibilityLabel={"Read " + r.title}
                onPress={() => router.push(("/articles/" + r.slug) as any)}
                style={s.card}
              >
                {r.cover ? (
                  <Image
                    source={{ uri: contentImageURL(r.cover, mobileApiURL) }}
                    accessibilityLabel={r.cover_alt}
                    style={s.cover}
                  />
                ) : (
                  <View style={s.art}>
                    <Text style={s.artText}>{"//"}</Text>
                  </View>
                )}
                <Text style={s.kicker}>{r.category}</Text>
                <Text style={s.heading}>{r.title}</Text>
                <Text style={s.body}>{r.summary}</Text>
                <Text style={s.buttonText}>Read article ↗</Text>
              </Pressable>
            ))
          )}
          <Text style={s.small}>
            Page {current.data.page} of{" "}
            {Math.max(
              1,
              Math.ceil(current.data.total / current.data.page_size),
            )}
          </Text>
          {current.data.page > 1 &&
            button("Previous articles", () => go(current.data.page - 1))}
          {current.data.page * current.data.page_size < current.data.total &&
            button("Next articles", () => go(current.data.page + 1))}
        </>
      )}
    </View>
  );
}
const s = StyleSheet.create({
  stack: { gap: 18 },
  title: { fontSize: 34, lineHeight: 39, fontWeight: "900", color: "#15251f" },
  heading: {
    fontSize: 23,
    lineHeight: 29,
    fontWeight: "800",
    color: "#15251f",
  },
  summary: { fontSize: 19, lineHeight: 29, color: "#46594e" },
  body: { fontSize: 16, lineHeight: 26, color: "#33473c" },
  kicker: {
    fontSize: 12,
    fontWeight: "800",
    letterSpacing: 1,
    color: "#426451",
  },
  small: { fontSize: 13, color: "#52665b" },
  cover: { width: "100%", aspectRatio: 1.7, borderRadius: 14 },
  card: {
    padding: 18,
    borderRadius: 18,
    backgroundColor: "#fff",
    borderWidth: 1,
    borderColor: "#dce5dd",
    gap: 15,
  },
  button: {
    minHeight: 46,
    padding: 13,
    borderRadius: 12,
    borderWidth: 1,
    borderColor: "#ccd8ce",
    alignItems: "center",
  },
  buttonText: { fontSize: 15, fontWeight: "800", color: "#15251f" },
  input: {
    padding: 14,
    minHeight: 48,
    borderWidth: 1,
    borderColor: "#ccd8ce",
    borderRadius: 12,
    backgroundColor: "#fff",
    fontSize: 16,
  },
  art: {
    backgroundColor: "#193a2e",
    height: 140,
    borderRadius: 12,
    justifyContent: "center",
    padding: 24,
  },
  artText: { fontSize: 76, fontWeight: "900", color: "#e1fa57" },
});
