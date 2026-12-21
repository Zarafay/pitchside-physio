import { hosted } from "../api-url";
import { useSiteContent } from "./use-site-content";
import { useState } from "react";
import {
  View,
  Text,
  Image,
  Pressable,
  ScrollView,
  StyleSheet,
} from "react-native";
import { router } from "expo-router";
import { AppIcon } from "../components/app-icon";

import { GuestPitch } from "./guest-pitch";
import { ExploreLinks } from "./public-info";
import { coverDestination } from "../discovery";
import { MatchdayHero } from "./matchday-hero";
const care = require("../../assets/pitchside-care.jpg");
const team = require("../../assets/team-preparation.jpg");
const start = () => router.push(coverDestination("fixture", false) as any);
const season = () => router.push(coverDestination("seasonal", false) as any);

function Action({
  title,
  onPress,
  light = false,
}: {
  title: string;
  onPress: () => void;
  light?: boolean;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      onPress={onPress}
      style={[s.action, light && s.actionLight]}
    >
      <Text style={[s.actionText, light && s.lightActionText]}>{title}</Text>
      {!light && <AppIcon name="arrow" size={18} color="white" />}
    </Pressable>
  );
}

export function GuestHome({ coverOnly = false }: { coverOnly?: boolean }) {
  const text = useSiteContent();
  const [expanded, setExpanded] = useState<string | null>(null);
  return (
    <>
      <MatchdayHero guest coverOnly={coverOnly} />
      <View style={s.quickSection}>
        <Text style={s.sectionTitle}>Plan your cover</Text>
        {[
          [
            care,
            "Match-day cover",
            "A single fixture or event",
            "Arrange a fixture",
          ],
          [
            team,
            "Season-long support",
            "Find someone for your club",
            "Arrange season-long cover",
          ],
        ].map(([photo, title, body, action], index) => (
          <Pressable
            key={title}
            accessibilityRole="button"
            accessibilityLabel={action}
            onPress={index ? season : start}
            style={s.quickRow}
          >
            <Image source={photo} style={s.quickImage} resizeMode="cover" />
            <View style={s.quickCopy}>
              <Text style={s.quickTitle}>{title}</Text>
              <Text style={s.quickBody}>{body}</Text>
            </View>
            <AppIcon name="arrow" size={20} />
          </Pressable>
        ))}
      </View>
      {!coverOnly && <GuestPitch />}
      <View style={s.offer}>
        <View style={s.offerTop}>
          <Text style={s.offerLabel}>A GOOD PLACE TO START</Text>
          <AppIcon name="arrow" />
        </View>
        <Text style={s.offerTitle}>{text("mobile.offer.title")}</Text>
        <Text style={s.offerBody}>{text("mobile.offer.body")}</Text>
        <Pressable
          accessibilityRole="button"
          onPress={start}
          style={s.offerLink}
        >
          <Text style={s.offerLinkText}>Create a cover request</Text>
          <AppIcon name="arrow" size={18} />
        </Pressable>
      </View>
      <Text style={s.sectionTitle}>What are you planning?</Text>
      <Text style={s.sectionIntro}>One match or a longer commitment.</Text>
      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        contentContainerStyle={s.serviceRail}
      >
        {[
          {
            image: care,
            title: "A single fixture",
            tag: "MATCHES & EVENTS",
            body: "Set the time, venue and cover you need.",
            cta: "Arrange match-day cover",
          },
          {
            image: team,
            title: "Your whole season",
            tag: "SEASONAL & YEARLY",
            body: "Advertise a role and review applications.",
            cta: "Find season-long support",
          },
        ].map((item, index) => (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={item.cta}
            onPress={index ? season : start}
            style={s.serviceCard}
            key={item.title}
          >
            <Image
              source={item.image}
              style={s.serviceImage}
              resizeMode="cover"
            />
            <View style={s.serviceCopy}>
              <Text style={s.serviceTag}>{item.tag}</Text>
              <Text style={s.serviceTitle}>{item.title}</Text>
              <Text style={s.serviceBody}>{item.body}</Text>
              <View style={s.serviceBottom}>
                <Text style={s.serviceLink}>Get started</Text>
                <AppIcon name="arrow" size={18} />
              </View>
            </View>
          </Pressable>
        ))}
      </ScrollView>
      <View style={s.sportSection}>
        <Text style={s.sectionTitle}>Your sport. Your sidelines.</Text>
        <Text style={s.sectionIntro}>Build the brief around your game.</Text>
        <View style={s.sports}>
          {[
            "Gaelic football",
            "Hurling & camogie",
            "Rugby",
            "Soccer",
            "Athletics",
            "Other sports",
          ].map((sport) => (
            <View style={s.sportChip} key={sport}>
              <Text style={s.sportText}>{sport}</Text>
            </View>
          ))}
        </View>
      </View>
      <View style={s.season}>
        <Image
          source={
            text("mobile.season.image")
              ? { uri: text("mobile.season.image") }
              : team
          }
          style={s.seasonImage}
          accessibilityLabel="Illustration of an adult amateur sports team preparing for a match"
          resizeMode="cover"
        />
        <View style={s.seasonCopy}>
          <Text style={s.kicker}>PLAN BEYOND THIS WEEKEND</Text>
          <Text style={s.seasonTitle}>{text("mobile.season.title")}</Text>
          <Text style={s.subtitle}>{text("mobile.season.body")}</Text>
          <Action title="Advertise a club role" onPress={season} />
        </View>
      </View>
      <Text style={s.sectionTitle}>Good cover, less guesswork.</Text>
      <View style={s.benefits}>
        {[
          [
            "01",
            "Credentials reviewed",
            "Qualification and insurance checks before practitioners can quote.",
          ],
          [
            "02",
            "Compare clear quotes",
            "See the total before confirming your fixture booking.",
          ],
          [
            "03",
            "Keep everything together",
            "Bookings, conversations and updates in one workspace.",
          ],
        ].map(([n, title, body]) => (
          <View key={n} style={s.benefit}>
            <Text style={s.step}>{n}</Text>
            <View style={s.benefitText}>
              <Text style={s.benefitTitle}>{title}</Text>
              <Text style={s.serviceBody}>{body}</Text>
            </View>
          </View>
        ))}
      </View>
      <View style={s.stepsCard}>
        <Text style={s.kicker}>FROM BRIEF TO BOOKED</Text>
        <Text style={s.sectionTitle}>Three simple steps.</Text>
        <View style={s.steps}>
          {["Post your fixture", "Compare quotes", "Confirm & connect"].map(
            (title, i) => (
              <View style={s.stepColumn} key={title}>
                <View style={s.stepCircle}>
                  <Text style={s.stepNumber}>{i + 1}</Text>
                </View>
                <Text style={s.stepLabel}>{title}</Text>
              </View>
            ),
          )}
        </View>
        <Text style={s.serviceBody}>
          Contact details unlock when checkout succeeds and your booking is
          confirmed.
        </Text>
      </View>
      <Text style={s.sectionTitle}>Before your first booking</Text>
      {[
        [text("mobile.faq.0.question"), text("mobile.faq.0.answer")],
        [text("mobile.faq.1.question"), text("mobile.faq.1.answer")],
        [text("mobile.faq.2.question"), text("mobile.faq.2.answer")],
      ].map(([q, a]) => (
        <View key={q} style={s.faq}>
          <Pressable
            accessibilityRole="button"
            accessibilityState={{ expanded: expanded === q }}
            onPress={() => setExpanded(expanded === q ? null : q)}
            style={s.faqButton}
          >
            <Text style={s.faqTitle}>{q}</Text>
            <Text style={s.faqSymbol}>{expanded === q ? "−" : "+"}</Text>
          </Pressable>
          {expanded === q && <Text style={s.faqAnswer}>{a}</Text>}
        </View>
      ))}
      <View style={s.final}>
        <Text style={s.sectionTitle}>Your next fixture starts here.</Text>
        <Action
          title="Create your free account"
          onPress={() => router.push("/profile/register")}
        />
        <Pressable
          accessibilityRole="button"
          onPress={() => router.push("/profile")}
          style={s.signIn}
        >
          <Text style={s.serviceLink}>Already a member? Sign in</Text>
        </Pressable>
      </View>
      <Pressable
        accessibilityRole="button"
        onPress={() => router.push("/discover")}
        style={s.practitioner}
      >
        <Text style={s.serviceBody}>Are you a practitioner?</Text>
        <Text style={s.serviceLink}>Explore work opportunities →</Text>
      </Pressable>
      <ExploreLinks />
      <Text style={s.preview}>
        {hosted
          ? "Test listings only · Payments disabled"
          : "Local preview · Illustrative imagery · No live bookings or payments"}
      </Text>
    </>
  );
}
const s = StyleSheet.create({
  kicker: {
    fontSize: 10,
    fontWeight: "700",
    letterSpacing: 1.2,
    color: "#52684D",
    marginBottom: 12,
  },
  subtitle: { fontSize: 14, lineHeight: 22, color: "#647166", marginTop: 12 },
  quickSection: { marginBottom: 24 },
  quickRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
    paddingVertical: 10,
    borderBottomWidth: 1,
    borderColor: "#EBEEE8",
    minHeight: 66,
  },
  quickImage: {
    width: 52,
    height: 52,
    borderRadius: 10,
    backgroundColor: "#F1F2ED",
  },
  quickCopy: { flex: 1 },
  quickTitle: {
    fontSize: 17,
    fontWeight: "800",
    color: "#15211D",
    letterSpacing: -0.3,
  },
  quickBody: { fontSize: 12, color: "#6A746D", lineHeight: 18, marginTop: 2 },
  action: {
    minHeight: 50,
    paddingHorizontal: 18,
    paddingVertical: 14,
    borderRadius: 13,
    backgroundColor: "#173D2C",
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 10,
  },
  actionLight: { backgroundColor: "#DDF75C" },
  actionText: {
    color: "white",
    fontSize: 14,
    fontWeight: "700",
    flexShrink: 1,
  },
  lightActionText: {
    color: "#15211D",
    fontSize: 16,
    fontWeight: "800",
    textAlign: "center",
    flex: 1,
  },
  offer: {
    padding: 24,
    backgroundColor: "#DDF275",
    borderRadius: 22,
    marginBottom: 32,
  },
  offerTop: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  offerLabel: {
    fontSize: 9,
    fontWeight: "800",
    letterSpacing: 1,
    color: "#3B502D",
    flexShrink: 1,
  },
  offerTitle: {
    fontSize: 27,
    lineHeight: 32,
    fontWeight: "800",
    letterSpacing: -0.8,
    color: "#15211D",
    marginVertical: 14,
  },
  offerBody: { fontSize: 13, lineHeight: 21, color: "#3D5132" },
  offerLink: {
    minHeight: 44,
    marginTop: 12,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  offerLinkText: {
    fontSize: 14,
    fontWeight: "700",
    color: "#15211D",
    flexShrink: 1,
  },
  sectionTitle: {
    fontSize: 24,
    lineHeight: 30,
    fontWeight: "800",
    letterSpacing: -0.6,
    color: "#15211D",
    marginBottom: 8,
  },
  sectionIntro: {
    fontSize: 14,
    lineHeight: 22,
    color: "#697567",
    marginBottom: 18,
  },
  serviceRail: { gap: 14, paddingBottom: 8 },
  serviceCard: {
    width: 238,
    borderRadius: 20,
    overflow: "hidden",
    backgroundColor: "white",
    borderWidth: 1,
    borderColor: "#E4E9DE",
  },
  serviceImage: { width: "100%", height: 145 },
  serviceCopy: { padding: 18 },
  serviceTag: {
    fontSize: 9,
    fontWeight: "700",
    letterSpacing: 1,
    color: "#617755",
    marginBottom: 9,
  },
  serviceTitle: {
    fontSize: 20,
    fontWeight: "800",
    color: "#15211D",
    marginBottom: 8,
  },
  serviceBody: { fontSize: 13, lineHeight: 21, color: "#647166" },
  serviceBottom: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    marginTop: 16,
  },
  serviceLink: { fontSize: 13, fontWeight: "700", color: "#214F37" },
  sportSection: { marginTop: 28, marginBottom: 30 },
  sports: { flexDirection: "row", flexWrap: "wrap", gap: 9 },
  sportChip: {
    paddingHorizontal: 14,
    paddingVertical: 11,
    backgroundColor: "#EFF3E7",
    borderRadius: 24,
  },
  sportText: { fontSize: 12, fontWeight: "600", color: "#3C5339" },
  season: {
    borderRadius: 22,
    overflow: "hidden",
    backgroundColor: "#F0F3E7",
    marginBottom: 32,
  },
  seasonImage: { width: "100%", height: 190 },
  seasonCopy: { padding: 24, gap: 8 },
  seasonTitle: {
    fontSize: 27,
    lineHeight: 32,
    color: "#15211D",
    fontWeight: "800",
    letterSpacing: -0.7,
  },
  benefits: { marginBottom: 26 },
  benefit: {
    flexDirection: "row",
    gap: 15,
    paddingVertical: 18,
    borderBottomWidth: 1,
    borderColor: "#E0E7D9",
  },
  step: { fontSize: 13, fontWeight: "800", color: "#527047", paddingTop: 3 },
  benefitText: { flex: 1 },
  benefitTitle: {
    fontSize: 15,
    fontWeight: "700",
    color: "#15211D",
    marginBottom: 5,
  },
  stepsCard: {
    padding: 23,
    backgroundColor: "white",
    borderWidth: 1,
    borderColor: "#E0E7D9",
    borderRadius: 22,
    marginBottom: 30,
  },
  steps: { flexDirection: "row", gap: 10, marginTop: 14, marginBottom: 22 },
  stepColumn: { flex: 1 },
  stepCircle: {
    width: 34,
    height: 34,
    borderRadius: 17,
    backgroundColor: "#DDF275",
    alignItems: "center",
    justifyContent: "center",
    marginBottom: 12,
  },
  stepNumber: { fontWeight: "800", color: "#173D2C" },
  stepLabel: {
    fontSize: 12,
    lineHeight: 18,
    fontWeight: "700",
    color: "#30482E",
  },
  faq: { borderBottomWidth: 1, borderColor: "#DFE5D9" },
  faqButton: {
    flexDirection: "row",
    alignItems: "center",
    gap: 14,
    minHeight: 58,
    paddingVertical: 14,
  },
  faqTitle: {
    flex: 1,
    fontSize: 14,
    lineHeight: 22,
    fontWeight: "600",
    color: "#243E2C",
  },
  faqSymbol: { fontSize: 23, color: "#42623A" },
  faqAnswer: {
    fontSize: 13,
    lineHeight: 22,
    color: "#647166",
    paddingBottom: 18,
  },
  final: { marginTop: 32, gap: 12 },
  signIn: { minHeight: 44, alignItems: "center", justifyContent: "center" },
  practitioner: {
    paddingVertical: 22,
    borderTopWidth: 1,
    borderColor: "#E0E7D9",
    marginTop: 20,
    gap: 6,
  },
  preview: { fontSize: 10, lineHeight: 17, color: "#7A8673", marginTop: 5 },
});
