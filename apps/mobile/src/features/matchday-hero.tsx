import { coverDestination } from "../discovery";
import { useSiteContent } from "./use-site-content";
import { useEffect, useState } from "react";
import {
  Image,
  Pressable,
  StyleSheet,
  Text,
  View,
  useWindowDimensions,
} from "react-native";
import { router } from "expo-router";

type Booking = {
  id: string;
  status: string;
  title: string;
  starts_at: string;
  county: string;
  organisation_name?: string;
  fee: number;
};

export function MatchdayHero({
  guest = false,
  practitioner = false,
  coverOnly = false,
  bookings = [],
}: {
  guest?: boolean;
  practitioner?: boolean;
  coverOnly?: boolean;
  bookings?: Booking[];
}) {
  const { width } = useWindowDimensions();
  const compact = width < 360;
  // Match the B concept's proportions within the app's 480px-wide shell.
  // Keep line height generous enough for native font metrics and text scaling.
  const text = useSiteContent();
  const headingSize = Math.min(50, Math.max(36, Math.min(width, 480) * 0.12));
  const pitchHeight = (Math.min(width, 480) - 32) / 3.65;
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, []);
  const upcoming = bookings
    .filter(
      (booking) =>
        booking.status === "confirmed" && Date.parse(booking.starts_at) > now,
    )
    .sort((a, b) => Date.parse(a.starts_at) - Date.parse(b.starts_at))[0];
  const buyerIntro = !practitioner && !upcoming;
  const date =
    upcoming &&
    new Date(upcoming.starts_at).toLocaleString("en-IE", {
      weekday: "short",
      day: "numeric",
      month: "short",
      hour: "2-digit",
      minute: "2-digit",
      timeZone: "Europe/Dublin",
    });
  return (
    <>
      <Text
        accessibilityRole="header"
        style={[
          s.heading,
          { fontSize: headingSize, lineHeight: headingSize + 2 },
        ]}
      >
        {coverOnly ? text("mobile.hero.cover") : text("mobile.hero.title")}
      </Text>
      <Image
        source={
          guest && text("mobile.hero.image")
            ? { uri: text("mobile.hero.image") }
            : require("../../assets/matchday-sideline-v2.jpg")
        }
        style={[s.pitch, { height: pitchHeight }]}
        accessibilityLabel="Close-up of fresh green turf and a white match-day sideline"
        resizeMode="cover"
      />
      <View
        style={[s.card, buyerIntro && s.buyerCard, compact && s.compactCard]}
      >
        <View style={s.badge}>
          <Text style={s.badgeText}>
            {upcoming
              ? "CONFIRMED"
              : practitioner
                ? "YOUR NEXT OPPORTUNITY"
                : "FREE TO POST"}
          </Text>
        </View>
        <Text style={[s.title, compact && s.compactTitle]}>
          {upcoming?.title ||
            (practitioner ? "Good work. Your way." : "Match-day cover")}
        </Text>
        <Text style={[s.lead, compact && s.compactLead]}>
          {buyerIntro
            ? "A single match or a whole season."
            : (date && `Arrival · ${date}`) || "Find a fixture that fits."}
        </Text>
        <Text
          style={[s.body, buyerIntro && s.buyerBody, compact && s.compactBody]}
        >
          {upcoming
            ? [upcoming.county, upcoming.organisation_name]
                .filter(Boolean)
                .join(" · ")
            : practitioner
              ? "Explore match days and club roles."
              : "Compare quotes. Choose your physio."}
        </Text>
        {!buyerIntro && (
          <Text style={s.offer}>
            {upcoming
              ? `€${(upcoming.fee / 100).toLocaleString("en-IE")} agreed fee`
              : "Your skills. Your schedule."}
          </Text>
        )}
        <Pressable
          accessibilityRole="button"
          style={s.action}
          onPress={() => {
            if (upcoming) router.push(`/bookings/${upcoming.id}`);
            else
              router.push(
                guest
                  ? (coverDestination("fixture", false) as any)
                  : practitioner
                    ? "/discover"
                    : (coverDestination("fixture", true) as any),
              );
          }}
        >
          <Text style={s.actionText}>
            {upcoming
              ? "View booking"
              : practitioner
                ? "Find work"
                : "Find cover for my team"}
          </Text>
        </Pressable>
        {buyerIntro && (
          <Text style={s.feeNote}>
            Practitioner and platform fees apply at booking.
          </Text>
        )}
      </View>
    </>
  );
}

const s = StyleSheet.create({
  heading: {
    fontWeight: "900",
    letterSpacing: -2,
    color: "#101B17",
    marginBottom: 16,
    paddingHorizontal: 8,
  },
  pitch: {
    width: "100%",
    borderRadius: 12,
    marginBottom: 8,
  },
  card: {
    paddingHorizontal: 20,
    paddingVertical: 18,
    borderRadius: 13,
    backgroundColor: "#152720",
    overflow: "hidden",
    marginBottom: 18,
  },
  compactCard: { paddingHorizontal: 16, paddingVertical: 16 },
  buyerCard: { paddingVertical: 18 },
  badge: {
    alignSelf: "flex-start",
    backgroundColor: "#E1FA57",
    paddingHorizontal: 13,
    paddingVertical: 6,
    borderRadius: 8,
    marginBottom: 10,
  },
  badgeText: { fontSize: 12, fontWeight: "800", color: "#15211D" },
  title: {
    color: "white",
    fontSize: 30,
    lineHeight: 34,
    fontWeight: "800",
    letterSpacing: -1,
    marginBottom: 6,
  },
  compactTitle: { fontSize: 26, lineHeight: 30 },
  lead: { color: "white", fontSize: 17, lineHeight: 24, fontWeight: "600" },
  compactLead: { fontSize: 15, lineHeight: 21 },
  body: {
    color: "#BAC8C0",
    fontSize: 16,
    lineHeight: 22,
    marginTop: 3,
    marginBottom: 16,
  },
  offer: {
    color: "white",
    fontSize: 15,
    lineHeight: 20,
    fontWeight: "700",
    marginBottom: 14,
  },
  buyerBody: { marginBottom: 12 },
  compactBody: { fontSize: 14, lineHeight: 20 },
  feeNote: {
    color: "#BAC8C0",
    fontSize: 11,
    lineHeight: 16,
    textAlign: "center",
    marginTop: 10,
  },
  action: {
    minHeight: 48,
    padding: 12,
    borderRadius: 10,
    backgroundColor: "#E1FA57",
    justifyContent: "center",
    alignItems: "center",
  },
  actionText: {
    fontSize: 18,
    fontWeight: "800",
    color: "#15211D",
    textAlign: "center",
  },
});
