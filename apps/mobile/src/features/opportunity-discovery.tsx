import { useEffect, useState } from "react";
import {
  ActivityIndicator,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";
import { router } from "expo-router";
import { useOpportunities } from "@pitchside/contracts/use-opportunities";
import { AppIcon } from "../components/app-icon";

const counties = [
  "Carlow",
  "Cavan",
  "Clare",
  "Cork",
  "Donegal",
  "Dublin",
  "Galway",
  "Kerry",
  "Kildare",
  "Kilkenny",
  "Laois",
  "Leitrim",
  "Limerick",
  "Longford",
  "Louth",
  "Mayo",
  "Meath",
  "Monaghan",
  "Offaly",
  "Roscommon",
  "Sligo",
  "Tipperary",
  "Waterford",
  "Westmeath",
  "Wexford",
  "Wicklow",
];
const sports = [
  "Rugby",
  "Soccer",
  "Gaelic football",
  "Hurling",
  "Camogie",
  "Hockey",
  "Athletics",
  "Other",
];
const when = (date: string) =>
  new Date(date).toLocaleString("en-IE", {
    weekday: "short",
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
    timeZone: "Europe/Dublin",
  });

function Chip({
  label,
  selected,
  onPress,
}: {
  label: string;
  selected: boolean;
  onPress: () => void;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ selected }}
      onPress={onPress}
      style={[s.chip, selected && s.chipSelected]}
    >
      <Text style={[s.chipText, selected && s.chipTextSelected]}>{label}</Text>
    </Pressable>
  );
}

type DiscoveryProps = {
  request: (path: string, method?: string, body?: any) => Promise<any>;
  identity: string | null;
  onOpen: (id: string) => void;
  refreshRevision?: number;
};

export function OpportunityDiscovery(props: DiscoveryProps) {
  return (
    <OpportunityDiscoveryContent key={props.identity ?? "guest"} {...props} />
  );
}

function OpportunityDiscoveryContent({
  request,
  identity,
  onOpen,
  refreshRevision = 0,
}: DiscoveryProps) {
  const [q, setQ] = useState(""),
    [county, setCounty] = useState(""),
    [sport, setSport] = useState(""),
    [type, setType] = useState(""),
    [saved, setSaved] = useState(false),
    [filtersOpen, setFiltersOpen] = useState(false),
    [error, setError] = useState("");
  const listing = useOpportunities(request, identity, {
    q,
    county,
    sport,
    type,
    saved: saved && !!identity,
  });
  const { reload } = listing;
  useEffect(() => {
    reload();
  }, [refreshRevision, reload]);
  const clear = () => {
    setQ("");
    setCounty("");
    setSport("");
    setType("");
    setSaved(false);
  };
  return (
    <>
      <Text accessibilityRole="header" style={s.heading}>
        {"Good work.\nYour schedule."}
      </Text>
      <View style={s.searchRow}>
        <View style={s.search}>
          <AppIcon name="search" size={21} />
          <TextInput
            accessibilityLabel="Search opportunities"
            placeholder="Search county or sport"
            placeholderTextColor="#68726C"
            value={q}
            onChangeText={setQ}
            style={s.input}
          />
        </View>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Filter opportunities"
          accessibilityState={{ expanded: filtersOpen }}
          onPress={() => setFiltersOpen((v) => !v)}
          style={s.filterButton}
        >
          <AppIcon name="filter" />
        </Pressable>
      </View>
      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        contentContainerStyle={s.chips}
      >
        <Chip
          label="All opportunities"
          selected={!saved}
          onPress={() => setSaved(false)}
        />
        <Chip
          label="Saved"
          selected={saved && !!identity}
          onPress={() => {
            if (identity) setSaved(true);
            else router.push("/profile");
          }}
        />
        {!!county && (
          <Chip label={`${county} ×`} selected onPress={() => setCounty("")} />
        )}
        {!!sport && (
          <Chip label={`${sport} ×`} selected onPress={() => setSport("")} />
        )}
      </ScrollView>
      {filtersOpen && (
        <View style={s.filters}>
          <Text style={s.filterLabel}>County</Text>
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            contentContainerStyle={s.chips}
          >
            {["", ...counties].map((value) => (
              <Chip
                key={value}
                label={value || "All counties"}
                selected={county === value}
                onPress={() => setCounty(value)}
              />
            ))}
          </ScrollView>
          <Text style={s.filterLabel}>Sport</Text>
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            contentContainerStyle={s.chips}
          >
            {["", ...sports].map((value) => (
              <Chip
                key={value}
                label={value || "All sports"}
                selected={sport === value}
                onPress={() => setSport(value)}
              />
            ))}
          </ScrollView>
          <Text style={s.filterLabel}>Opportunity type</Text>
          <View style={s.wrap}>
            {[
              ["", "All types"],
              ["fixture", "Match day"],
              ["seasonal", "Seasonal"],
              ["yearly", "Yearly"],
            ].map(([value, label]) => (
              <Chip
                key={value}
                label={label}
                selected={type === value}
                onPress={() => setType(value)}
              />
            ))}
          </View>
          <Pressable
            accessibilityRole="button"
            onPress={clear}
            style={s.textButton}
          >
            <Text style={s.link}>Clear filters</Text>
          </Pressable>
        </View>
      )}
      <View style={s.section}>
        <Text accessibilityRole="header" style={s.title}>
          {saved && identity
            ? "Your saved opportunities"
            : "Find your next fixture"}
        </Text>
        <Text style={s.meta}>
          Soonest first · Ireland time
          {listing.page > 1 ? ` · Page ${listing.page}` : ""}
        </Text>
      </View>
      {saved && !!identity && (
        <Text style={s.help}>Saved opportunities that are still open.</Text>
      )}
      {!!(error || listing.error) && (
        <View accessibilityRole="alert" style={s.error}>
          <Text>{error || listing.error}</Text>
          <Pressable
            accessibilityRole="button"
            onPress={() => {
              setError("");
              listing.reload();
            }}
            style={s.textButton}
          >
            <Text style={s.link}>Try again</Text>
          </Pressable>
        </View>
      )}
      {listing.loading ? (
        <ActivityIndicator accessibilityLabel="Loading opportunities" />
      ) : (
        listing.items.map((j) => (
          <View key={j.id} style={s.card}>
            <View style={s.cardTop}>
              <Text style={s.tag}>
                {j.cover_type === "fixture"
                  ? "MATCH DAY"
                  : j.cover_type === "seasonal"
                    ? "SEASONAL ROLE"
                    : "YEARLY ROLE"}
              </Text>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={`${j.saved ? "Unsave" : "Save"} ${j.title}`}
                accessibilityState={{
                  selected: j.saved,
                  disabled: listing.saving.includes(j.id),
                }}
                disabled={listing.saving.includes(j.id)}
                style={[s.save, j.saved && s.saveSelected]}
                onPress={() => {
                  setError("");
                  if (!identity) {
                    router.push("/profile");
                    return;
                  }
                  void listing
                    .setSaved(j.id, !j.saved)
                    .catch((e: Error) => setError(e.message));
                }}
              >
                <AppIcon name="bookmark" size={20} />
              </Pressable>
            </View>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`View ${j.title}`}
              onPress={() => onOpen(j.id)}
              style={s.jobLink}
            >
              <View style={s.jobIcon}>
                <AppIcon name="calendar" size={24} />
              </View>
              <View style={s.jobCopy}>
                <Text style={s.jobTitle}>{j.title}</Text>
                <Text style={s.date}>{when(j.starts_at)}</Text>
                <Text style={s.meta}>
                  {j.county} · {j.sport}
                </Text>
              </View>
              <AppIcon name="arrow" size={20} />
            </Pressable>
          </View>
        ))
      )}
      {!listing.loading && !listing.error && !listing.items.length && (
        <View style={s.empty}>
          <Text style={s.title}>
            {saved
              ? "Your shortlist starts here."
              : "No opportunities match yet."}
          </Text>
          <Text style={s.help}>
            {saved
              ? "Save an open opportunity to find it here on any device."
              : "Try another county, sport or search."}
          </Text>
          <Pressable
            accessibilityRole="button"
            onPress={clear}
            style={s.primary}
          >
            <Text style={s.primaryText}>Browse all opportunities</Text>
          </Pressable>
        </View>
      )}
      {(listing.hasPrevious || listing.hasNext) && (
        <View style={s.pages}>
          <Pressable
            accessibilityRole="button"
            disabled={!listing.hasPrevious || listing.loading}
            onPress={listing.previous}
            style={[
              s.pageButton,
              (!listing.hasPrevious || listing.loading) && s.disabled,
            ]}
          >
            <Text style={s.link}>Previous</Text>
          </Pressable>
          <Text style={s.meta}>Page {listing.page}</Text>
          <Pressable
            accessibilityRole="button"
            disabled={!listing.hasNext || listing.loading}
            onPress={listing.next}
            style={[
              s.pageButton,
              (!listing.hasNext || listing.loading) && s.disabled,
            ]}
          >
            <Text style={s.link}>Next</Text>
          </Pressable>
        </View>
      )}
    </>
  );
}

const s = StyleSheet.create({
  heading: {
    fontSize: 39,
    lineHeight: 43,
    fontWeight: "900",
    letterSpacing: -1.4,
    color: "#101B17",
    marginBottom: 24,
  },
  searchRow: { flexDirection: "row", gap: 10, marginBottom: 12 },
  search: {
    flex: 1,
    minWidth: 0,
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    borderWidth: 1,
    borderColor: "#DADDD8",
    borderRadius: 12,
    paddingHorizontal: 13,
    minHeight: 50,
    backgroundColor: "#FAFAF8",
  },
  input: {
    flex: 1,
    minWidth: 0,
    fontSize: 15,
    color: "#15211D",
    paddingVertical: 13,
  },
  filterButton: {
    width: 50,
    minHeight: 50,
    borderWidth: 1,
    borderColor: "#DADDD8",
    borderRadius: 12,
    alignItems: "center",
    justifyContent: "center",
  },
  chips: { flexDirection: "row", gap: 8, paddingBottom: 8 },
  chip: {
    borderWidth: 1,
    borderColor: "#DADDD8",
    paddingHorizontal: 14,
    minHeight: 44,
    justifyContent: "center",
    borderRadius: 15,
    backgroundColor: "white",
  },
  chipSelected: { backgroundColor: "#173329", borderColor: "#173329" },
  chipText: { fontSize: 13, color: "#15211D", fontWeight: "600" },
  chipTextSelected: { color: "white" },
  filters: {
    padding: 14,
    borderWidth: 1,
    borderColor: "#E3E8DF",
    borderRadius: 16,
    marginTop: 8,
  },
  filterLabel: {
    fontSize: 13,
    fontWeight: "700",
    color: "#15211D",
    marginBottom: 8,
    marginTop: 6,
  },
  wrap: { flexDirection: "row", flexWrap: "wrap", gap: 8 },
  textButton: { minHeight: 44, justifyContent: "center" },
  link: { fontSize: 14, fontWeight: "700", color: "#214F37" },
  section: { marginTop: 22, marginBottom: 15, gap: 5 },
  title: {
    fontSize: 23,
    lineHeight: 29,
    fontWeight: "800",
    letterSpacing: -0.6,
    color: "#15211D",
  },
  meta: { fontSize: 13, lineHeight: 20, color: "#69736D" },
  help: { fontSize: 13, lineHeight: 21, color: "#69736D", marginBottom: 14 },
  card: {
    borderWidth: 1,
    borderColor: "#DEE3DB",
    backgroundColor: "white",
    borderRadius: 15,
    paddingHorizontal: 13,
    paddingBottom: 14,
    marginBottom: 13,
  },
  cardTop: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
    paddingVertical: 3,
  },
  tag: {
    fontSize: 10,
    fontWeight: "700",
    letterSpacing: 0.8,
    color: "#617166",
  },
  save: {
    width: 44,
    height: 44,
    alignItems: "center",
    justifyContent: "center",
    borderRadius: 12,
  },
  saveSelected: { backgroundColor: "#E1FA57" },
  jobLink: {
    flexDirection: "row",
    alignItems: "center",
    gap: 11,
    minHeight: 70,
  },
  jobIcon: {
    width: 42,
    height: 48,
    borderRadius: 10,
    backgroundColor: "#F1F2ED",
    alignItems: "center",
    justifyContent: "center",
  },
  jobCopy: { flex: 1 },
  jobTitle: {
    fontSize: 18,
    lineHeight: 23,
    fontWeight: "800",
    letterSpacing: -0.3,
    color: "#15211D",
  },
  date: { fontSize: 13, lineHeight: 21, fontWeight: "600", color: "#15211D" },
  error: {
    padding: 14,
    backgroundColor: "#FFF0E7",
    borderRadius: 12,
    marginBottom: 14,
  },
  empty: { padding: 20, gap: 10, borderRadius: 16, backgroundColor: "#F2F5EC" },
  primary: {
    minHeight: 48,
    borderRadius: 12,
    backgroundColor: "#E1FA57",
    justifyContent: "center",
    alignItems: "center",
    padding: 12,
  },
  primaryText: { fontSize: 14, fontWeight: "800", color: "#15211D" },
  pages: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
    gap: 8,
    marginTop: 10,
  },
  pageButton: {
    minHeight: 44,
    paddingHorizontal: 12,
    justifyContent: "center",
    borderWidth: 1,
    borderColor: "#DADDD8",
    borderRadius: 10,
  },
  disabled: { opacity: 0.4 },
});
