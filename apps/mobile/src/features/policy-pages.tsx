import { useEffect, useState } from "react";
import { View, Text, Pressable, StyleSheet } from "react-native";
import { router } from "expo-router";
import {
  policyDefaults,
  policyPageSlugs,
  policyNotice,
  type PolicySlug,
} from "@pitchside/contracts/policy-pages";
import { mobileApiURL } from "../api-url";
import { useForeground } from "../components/use-foreground";
export function PolicyPages({ slug }: { slug: PolicySlug }) {
  const [result, setResult] = useState<{
      key: string;
      data?: any;
      error?: string;
    } | null>(null),
    [retry, setRetry] = useState(0);
  const foreground = useForeground(),
    key = JSON.stringify([slug, retry, foreground]);
  useEffect(() => {
    let live = true;
    fetch(`${mobileApiURL}/v1/policy-pages/${slug}`)
      .then(async (r) => {
        if (!r.ok)
          throw new Error("This policy could not be loaded. Please retry.");
        return r.json();
      })
      .then((data) => {
        if (live) setResult({ key, data });
      })
      .catch((e) => {
        if (live) setResult({ key, error: e.message });
      });
    return () => {
      live = false;
    };
  }, [slug, key]);
  const current = result?.key === key ? result : null;
  return (
    <View style={s.stack}>
      <View style={s.menu}>
        {policyPageSlugs.map((id) => (
          <Pressable
            accessibilityRole="button"
            accessibilityState={{ selected: id === slug }}
            key={id}
            style={[s.link, id === slug && s.selected]}
            onPress={() =>
              router.replace(
                (id === "platform" ? "/policies" : `/policies/${id}`) as any,
              )
            }
          >
            <Text style={s.linkText}>{policyDefaults[id].title}</Text>
          </Pressable>
        ))}
      </View>
      {current?.error ? (
        <>
          <Text accessibilityRole="alert" style={s.body}>
            {current.error}
          </Text>
          <Pressable
            accessibilityRole="button"
            onPress={() => setRetry((v) => v + 1)}
            style={s.link}
          >
            <Text>Retry policy</Text>
          </Pressable>
        </>
      ) : current?.data ? (
        <>
          <Text accessibilityRole="header" style={s.title}>
            {current.data.document.title}
          </Text>
          <Text style={s.body}>{current.data.document.introduction}</Text>
          <View style={s.notice}>
            <Text style={s.small}>{policyNotice}</Text>
          </View>
          {current.data.document.sections.map((section: any, i: number) => (
            <View key={i} style={s.card}>
              <Text accessibilityRole="header" style={s.heading}>
                {section.heading}
              </Text>
              <Text selectable style={s.body}>
                {section.body}
              </Text>
            </View>
          ))}
          <Text style={s.small}>
            {current.data.published_at
              ? `Published revision ${current.data.revision}`
              : "Original development notes"}
          </Text>
        </>
      ) : (
        <Text style={s.body}>Loading policy…</Text>
      )}
      <Pressable
        accessibilityRole="button"
        style={s.link}
        onPress={() => router.push("/support")}
      >
        <Text style={s.linkText}>Contact support</Text>
      </Pressable>
    </View>
  );
}
const s = StyleSheet.create({
  stack: { gap: 18 },
  menu: { flexDirection: "row", flexWrap: "wrap", gap: 8 },
  link: {
    padding: 12,
    borderWidth: 1,
    borderColor: "#ccd8ce",
    borderRadius: 10,
    minHeight: 44,
  },
  selected: { backgroundColor: "#E1FA57" },
  linkText: { fontSize: 14, fontWeight: "700", color: "#15251f" },
  title: { fontSize: 30, fontWeight: "900", color: "#15251f" },
  heading: { fontSize: 21, fontWeight: "800", color: "#15251f" },
  body: { fontSize: 16, lineHeight: 26, color: "#33473c" },
  small: { fontSize: 13, lineHeight: 21, color: "#52665b" },
  notice: { backgroundColor: "#eaf0e1", borderRadius: 12, padding: 16 },
  card: {
    backgroundColor: "#fff",
    padding: 18,
    borderRadius: 16,
    borderWidth: 1,
    borderColor: "#dce5dd",
    gap: 12,
  },
});
