import { useState } from "react";
import { Image, Pressable, StyleSheet, Text, View } from "react-native";
import { router } from "expo-router";
import { coverDestination, infoTitles } from "../discovery";
import { AppIcon } from "../components/app-icon";
import { useSiteContent } from "./use-site-content";

function Row({ label, path }: { label: string; path: string }) {
  return (
    <Pressable
      accessibilityRole="link"
      onPress={() => router.push(path as any)}
      style={s.row}
    >
      <Text style={s.label}>{label}</Text>
      <AppIcon name="arrow" size={19} />
    </Pressable>
  );
}
export function ExploreLinks() {
  return (
    <View style={s.group}>
      <Text style={s.kicker}>GET TO KNOW PITCHSIDE</Text>
      {Object.entries(infoTitles).map(([path, label]) => (
        <Row key={path} path={path} label={label} />
      ))}
      <Row path="/articles" label="Pitchside journal" />
      <Row path="/policies" label="Platform policies" />
      <Row path="/support" label="Contact & support" />
    </View>
  );
}

export function PublicInfo({
  path,
  signedIn,
}: {
  path: keyof typeof infoTitles;
  signedIn: boolean;
}) {
  const text = useSiteContent();
  const [open, setOpen] = useState<number | null>(null);
  const [practitioner, setPractitioner] = useState(false);
  const prefix = path.slice(1);
  const image = text(prefix + ".image");
  return (
    <>
      <Text style={s.kicker}>{text(prefix + ".eyebrow")}</Text>
      <Text accessibilityRole="header" style={s.title}>
        {text(prefix + ".title")}
      </Text>
      <Text style={s.body}>{text(prefix + ".description")}</Text>
      {path !== "/faq" && (
        <Image
          source={
            image
              ? { uri: image }
              : path === "/about"
                ? require("../../assets/pitchside-care.jpg")
                : require("../../assets/team-preparation.jpg")
          }
          style={s.photo}
        />
      )}
      {path === "/faq" ? (
        Array.from({ length: 8 }, (_, i) => (
          <View key={i}>
            <Pressable
              style={s.row}
              accessibilityRole="button"
              accessibilityState={{ expanded: open === i }}
              onPress={() => setOpen(open === i ? null : i)}
            >
              <Text style={s.label}>{text("faq." + i + ".question")}</Text>
              <Text style={s.symbol}>{open === i ? "−" : "+"}</Text>
            </Pressable>
            {open === i && (
              <Text style={s.answer}>{text("faq." + i + ".answer")}</Text>
            )}
          </View>
        ))
      ) : path === "/how-it-works" ? (
        <>
          <View style={s.switcher}>
            {["For clubs", "For practitioners"].map((label, i) => (
              <Pressable
                key={label}
                accessibilityRole="tab"
                accessibilityState={{ selected: practitioner === !!i }}
                style={[s.chip, practitioner === !!i && s.picked]}
                onPress={() => setPractitioner(!!i)}
              >
                <Text
                  style={[s.filter, practitioner === !!i && { color: "white" }]}
                >
                  {label}
                </Text>
              </Pressable>
            ))}
          </View>
          {[0, 1, 2, 3].map((i) => (
            <View style={s.step} key={i}>
              <Text style={s.number}>0{i + 1}</Text>
              <View style={{ flex: 1, gap: 6 }}>
                <Text style={s.heading}>
                  {text(
                    "guide.step." + (i + (practitioner ? 4 : 0)) + ".title",
                  )}
                </Text>
                <Text style={s.body}>
                  {text("guide.step." + (i + (practitioner ? 4 : 0)) + ".body")}
                </Text>
              </View>
            </View>
          ))}
        </>
      ) : (
        [0, 1, 2].map((i) => (
          <View style={s.group} key={i}>
            <Text style={s.kicker}>{text("home.card." + i + ".tag")}</Text>
            <Text style={s.heading}>{text("home.card." + i + ".title")}</Text>
            <Text style={s.body}>{text("home.card." + i + ".body")}</Text>
            <Row
              path={
                i === 2
                  ? "/discover"
                  : coverDestination(i === 0 ? "fixture" : "seasonal", signedIn)
              }
              label={text("home.card." + i + ".cta")}
            />
          </View>
        ))
      )}
      <View style={s.group}>
        <Row
          label="Find pitchside cover"
          path={coverDestination("fixture", signedIn)}
        />
        <Row label="Explore opportunities" path="/discover" />
        <Row label="Contact & support" path="/support" />
      </View>
    </>
  );
}
const s = StyleSheet.create({
  title: {
    color: "#14261C",
    fontSize: 34,
    lineHeight: 37,
    fontWeight: "900",
    letterSpacing: -1.2,
  },
  heading: { fontSize: 20, fontWeight: "800", color: "#15211D" },
  body: { fontSize: 15, lineHeight: 23, color: "#44564D" },
  answer: {
    fontSize: 15,
    lineHeight: 23,
    color: "#44564D",
    paddingVertical: 13,
  },
  photo: { width: "100%", height: 170, borderRadius: 15, marginVertical: 10 },
  row: {
    flexDirection: "row",
    alignItems: "center",
    gap: 16,
    paddingVertical: 15,
    minHeight: 49,
    borderBottomColor: "#DFE7E0",
    borderBottomWidth: 1,
  },
  label: {
    flex: 1,
    color: "#173727",
    fontWeight: "700",
    fontSize: 16,
    lineHeight: 22,
  },
  symbol: { color: "#276749", fontSize: 23 },
  group: {
    padding: 17,
    backgroundColor: "#F2F6F0",
    borderRadius: 18,
    marginVertical: 10,
    gap: 5,
  },
  kicker: {
    fontSize: 11,
    letterSpacing: 1.3,
    fontWeight: "800",
    color: "#246447",
  },
  step: { flexDirection: "row", gap: 15, paddingVertical: 13 },
  number: { fontSize: 20, color: "#286743", fontWeight: "900" },
  switcher: { flexDirection: "row", gap: 8 },
  chip: {
    borderRadius: 30,
    backgroundColor: "#E2EBDD",
    padding: 12,
    flex: 1,
    justifyContent: "center",
  },
  picked: { backgroundColor: "#15472F" },
  filter: {
    fontSize: 14,
    fontWeight: "700",
    textAlign: "center",
    color: "#1C392B",
  },
});
