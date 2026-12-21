import { useState } from "react";
import { Pressable, StyleSheet, Text, TextInput, View } from "react-native";
import { profileCounties, profileSports } from "@pitchside/contracts/profile";
import { useProfileEditor } from "@pitchside/contracts/use-profile-editor";
export function ProfileEditor({
  me,
  request,
  onSaved,
}: {
  me: any;
  request: (path: string, method?: string, body?: any) => Promise<any>;
  onSaved: (profile: any) => void | Promise<void>;
}) {
  const e = useProfileEditor(me, request, onSaved),
    d = e.draft;
  const [countiesOpen, setCountiesOpen] = useState(false),
    [homeOpen, setHomeOpen] = useState(false);
  const textField = (
    key: "full_name" | "bio" | "experience_years" | "minimum_fee",
    title: string,
    maxLength: number,
  ) => (
    <View style={s.stack}>
      <Text style={s.label}>{title}</Text>
      <TextInput
        accessibilityLabel={title}
        value={d[key]}
        onChangeText={(v) => e.field(key, v)}
        editable={!e.busy}
        maxLength={maxLength}
        multiline={key === "bio"}
        keyboardType={
          key === "minimum_fee"
            ? "decimal-pad"
            : key === "experience_years"
              ? "number-pad"
              : "default"
        }
        style={[
          s.input,
          key === "bio" && { minHeight: 120, textAlignVertical: "top" },
        ]}
      />
    </View>
  );
  const button = (
    title: string,
    press: () => void,
    primary = false,
    expanded?: boolean,
  ) => (
    <Pressable
      accessibilityRole="button"
      aria-expanded={expanded}
      disabled={e.busy}
      onPress={press}
      style={[s.button, primary && s.primary, e.busy && { opacity: 0.5 }]}
    >
      <Text style={[s.label, primary && { color: "#fff" }]}>{title}</Text>
    </Pressable>
  );
  const choices = (key: "sports" | "preferred_counties", values: string[]) => (
    <View style={s.choices}>
      {[...new Set([...values, ...d[key]])].map((value) => (
        <Pressable
          key={value}
          accessibilityRole="checkbox"
          accessibilityLabel={value}
          aria-checked={d[key].includes(value)}
          aria-disabled={e.busy}
          accessibilityState={{
            checked: d[key].includes(value),
            disabled: e.busy,
          }}
          disabled={e.busy}
          onPress={() => e.toggle(key, value)}
          style={[s.choice, d[key].includes(value) && s.selected]}
        >
          <Text style={s.text}>
            {d[key].includes(value) ? "✓ " : ""}
            {value}
          </Text>
        </Pressable>
      ))}
    </View>
  );
  return (
    <View style={s.card}>
      <Text style={s.heading}>Edit your profile</Text>
      {textField("full_name", "Full name", 100)}
      <Text style={s.label}>Home county</Text>
      {button(
        `${d.county} · Change`,
        () => setHomeOpen(!homeOpen),
        false,
        homeOpen,
      )}
      {homeOpen && (
        <View style={s.choices}>
          {[...new Set([d.county, ...profileCounties])].map((c) => (
            <Pressable
              key={c}
              accessibilityRole="radio"
              accessibilityLabel={`Home county ${c}`}
              accessibilityState={{ checked: d.county === c, disabled: e.busy }}
              aria-checked={d.county === c}
              aria-disabled={e.busy}
              disabled={e.busy}
              onPress={() => {
                e.field("county", c);
                setHomeOpen(false);
              }}
              style={[s.choice, d.county === c && s.selected]}
            >
              <Text>{c}</Text>
            </Pressable>
          ))}
        </View>
      )}
      {me.is_practitioner &&
        textField("experience_years", "Years of experience", 2)}
      {textField("bio", "About you", 2000)}
      {me.is_practitioner && (
        <>
          <Text style={s.label}>Sports you cover</Text>
          {choices("sports", profileSports)}
          <Text style={s.small}>Job alerts use your selected sports.</Text>
          <Text style={s.heading}>Work preferences</Text>
          <Text style={s.small}>These preferences are private.</Text>
          {button(
            `Preferred counties · ${d.preferred_counties.length ? `${d.preferred_counties.length} selected` : "Any county"}`,
            () => setCountiesOpen(!countiesOpen),
            false,
            countiesOpen,
          )}
          {!!d.preferred_counties.length && (
            <Text style={s.text}>{d.preferred_counties.join(" · ")}</Text>
          )}
          {countiesOpen && (
            <>
              <Text style={s.small}>
                Choose where you want job alerts. Leave all unchecked for any
                county.
              </Text>
              {choices("preferred_counties", profileCounties)}
              {!!d.preferred_counties.length &&
                button("Use any county", () =>
                  e.field("preferred_counties", []),
                )}
            </>
          )}
          {textField("minimum_fee", "Preferred minimum fixture fee (€)", 9)}
          <Text style={s.small}>
            A private guide when you write a quote. It does not hide jobs or set
            your price. Leave blank for no preference.
          </Text>
        </>
      )}
      {button(e.busy ? "Saving…" : "Save profile", () => void e.save(), true)}
      {!!e.error && (
        <>
          <Text accessibilityRole="alert" style={s.error}>
            {e.error}
          </Text>
          {button("Reload latest profile", () => void e.reload())}
        </>
      )}
      {!!e.success && (
        <Text
          accessibilityLiveRegion="polite"
          aria-live="polite"
          style={s.text}
        >
          {e.success}
        </Text>
      )}
    </View>
  );
}
const s = StyleSheet.create({
  card: {
    backgroundColor: "#fff",
    borderColor: "#dfe5dc",
    borderWidth: 1,
    borderRadius: 16,
    padding: 20,
    gap: 14,
  },
  stack: { gap: 8 },
  heading: { fontSize: 20, fontWeight: "800", color: "#14271e" },
  label: { fontSize: 15, fontWeight: "700", color: "#14271e" },
  text: { fontSize: 15, color: "#14271e" },
  small: { fontSize: 13, lineHeight: 19, color: "#57635c" },
  input: {
    borderWidth: 1,
    borderColor: "#cdd5cc",
    borderRadius: 10,
    padding: 12,
    fontSize: 16,
    color: "#14271e",
    backgroundColor: "#fff",
  },
  choices: { flexDirection: "row", flexWrap: "wrap", gap: 8 },
  choice: {
    minHeight: 44,
    paddingHorizontal: 12,
    paddingVertical: 12,
    borderWidth: 1,
    borderColor: "#dfe5dc",
    borderRadius: 10,
  },
  selected: { backgroundColor: "#e5f99d", borderColor: "#a8c35f" },
  button: {
    minHeight: 48,
    borderWidth: 1,
    borderColor: "#cdd5cc",
    borderRadius: 10,
    padding: 14,
  },
  primary: { backgroundColor: "#14271e", borderColor: "#14271e" },
  error: { color: "#9e3329", fontSize: 14 },
});
