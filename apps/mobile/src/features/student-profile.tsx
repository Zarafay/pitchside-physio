import { View, Text, TextInput, Pressable, StyleSheet } from "react-native";
import { router } from "expo-router";
import { useStudentProfile } from "@pitchside/contracts/use-student-profile";
import { useStudentReview } from "@pitchside/contracts/use-student-review";
import {
  studentFields,
  studentStatus,
  studentExplanation,
  studentReviewExplanation,
  studentEvidence,
} from "@pitchside/contracts/student-profile";
type Request = (p: string, m?: string, b?: any) => Promise<any>;
function Action({
  title,
  run,
  disabled = false,
  secondary = false,
}: {
  title: string;
  run: () => void;
  disabled?: boolean;
  secondary?: boolean;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ disabled }}
      disabled={disabled}
      onPress={run}
      style={[s.button, secondary && s.secondary, disabled && { opacity: 0.5 }]}
    >
      <Text style={[s.buttonText, secondary && { color: "#15372c" }]}>
        {title}
      </Text>
    </Pressable>
  );
}
export function StudentProfile({
  userId,
  request,
}: {
  userId: string;
  request: Request;
}) {
  const e = useStudentProfile(userId, request);
  return (
    <View style={s.card}>
      <Text style={s.heading}>Your education & training</Text>
      <Text style={s.body}>{studentExplanation}</Text>
      <Text style={s.small}>{studentEvidence}</Text>
      {!!e.record && (
        <Text style={s.label}>{studentStatus[e.record.status]}</Text>
      )}
      {!!e.record?.review_note && (
        <View style={s.note}>
          <Text style={s.label}>Verification team</Text>
          <Text>{e.record.review_note}</Text>
        </View>
      )}
      {studentFields.map((f) => (
        <View key={f.key} style={{ gap: 6 }}>
          <Text style={s.label}>{f.label}</Text>
          <TextInput
            accessibilityLabel={f.label}
            value={e.values[f.key]}
            maxLength={f.max}
            multiline={f.max > 160}
            keyboardType={f.key === "study_year" ? "number-pad" : "default"}
            editable={!e.busy}
            onChangeText={(v) => e.change(f.key, v)}
            style={[
              s.input,
              f.max > 160 && { minHeight: 112, textAlignVertical: "top" },
            ]}
          />
        </View>
      ))}
      <Action
        title={e.busy ? "Loading…" : "Submit student information"}
        disabled={e.busy || !e.record}
        run={() => void e.save()}
      />
      <Action
        title="Reload student information"
        secondary
        disabled={e.busy}
        run={() => void e.reload()}
      />
      {!!e.error && <Text accessibilityRole="alert">{e.error}</Text>}
      {!!e.success && <Text accessibilityLiveRegion="polite">{e.success}</Text>}
      {!!e.record?.history?.length && (
        <View style={{ gap: 8 }}>
          <Text style={s.label}>Recent information history</Text>
          {e.record.history.map((h: any) => (
            <View key={h.revision}>
              <Text style={s.small}>
                Version {h.revision} · {h.action.replaceAll("_", " ")} ·{" "}
                {new Date(h.created_at).toLocaleDateString("en-IE")}
              </Text>
              {!!h.review_note && <Text style={s.body}>{h.review_note}</Text>}
            </View>
          ))}
        </View>
      )}
    </View>
  );
}
export function StudentReview({
  request,
  account = "",
}: {
  request: Request;
  account?: string;
}) {
  const e = useStudentReview(request, account);
  return (
    <View style={{ gap: 16 }}>
      <Text style={s.heading}>Student information</Text>
      <Text style={s.body}>{studentReviewExplanation}</Text>
      <Text style={s.label}>Student review status</Text>
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
        {["pending", "needs_information", "reviewed", "all"].map((v) => (
          <Action
            key={v}
            secondary={e.status !== v}
            title={studentStatus[v] || "All records"}
            disabled={e.busy}
            run={() => e.select(v)}
          />
        ))}
      </View>
      <Action
        title="Refresh student information"
        secondary
        disabled={e.busy}
        run={e.reload}
      />
      {!!e.error && <Text accessibilityRole="alert">{e.error}</Text>}
      {!!e.notice && <Text accessibilityLiveRegion="polite">{e.notice}</Text>}
      {!e.data && !e.error && <Text>Loading student information…</Text>}
      {e.data && (
        <>
          <Text>
            {e.data.total} student records · Page {e.page} of{" "}
            {Math.max(1, Math.ceil(e.data.total / e.data.page_size))}
          </Text>
          {!e.data.items.length && (
            <Text>No student records match this queue.</Text>
          )}
          {e.data.items.map((c: any) => (
            <View style={s.card} key={c.user_id}>
              <Text style={s.heading}>{c.full_name}</Text>
              <Text style={s.label}>
                {studentStatus[c.status]} · Version {c.revision}
              </Text>
              {studentFields.map((f) => (
                <View key={f.key} style={{ gap: 4 }}>
                  <Text style={s.small}>{f.label}</Text>
                  <Text style={s.body}>{c[f.key]}</Text>
                </View>
              ))}
              {!!c.review_note && (
                <View style={s.note}>
                  <Text style={s.label}>Previous review note</Text>
                  <Text>{c.review_note}</Text>
                </View>
              )}
              <Action
                title="View enrolment and credential documents"
                secondary
                run={() =>
                  router.push(`/verification?filter=all&account=${c.user_id}`)
                }
              />
              {!c.can_review ? (
                <Text>Another verifier must review your own information.</Text>
              ) : (
                c.status === "pending" && (
                  <>
                    <Text style={s.label}>Review note</Text>
                    <TextInput
                      accessibilityLabel={`Review note for ${c.full_name}`}
                      multiline
                      maxLength={2000}
                      editable={!e.busy}
                      value={e.note(c)}
                      onChangeText={(v) => e.setNote(c, v)}
                      style={[
                        s.input,
                        { minHeight: 100, textAlignVertical: "top" },
                      ]}
                    />
                    <Action
                      title="Mark information reviewed"
                      disabled={e.busy}
                      run={() => void e.review(c, "reviewed")}
                    />
                    <Action
                      title="Request more information"
                      secondary
                      disabled={e.busy}
                      run={() => void e.review(c, "needs_information")}
                    />
                    <Text style={s.small}>
                      Independent booking eligibility remains restricted.
                    </Text>
                  </>
                )
              )}
            </View>
          ))}
          <Action
            title="Previous page"
            secondary
            disabled={e.busy || e.page <= 1}
            run={() => e.setPage(e.page - 1)}
          />
          <Action
            title="Next page"
            secondary
            disabled={e.busy || e.page * e.data.page_size >= e.data.total}
            run={() => e.setPage(e.page + 1)}
          />
        </>
      )}
    </View>
  );
}
const s = StyleSheet.create({
  card: {
    padding: 20,
    gap: 14,
    borderRadius: 20,
    borderWidth: 1,
    borderColor: "#dce4d8",
    backgroundColor: "#fff",
  },
  heading: { fontSize: 22, fontWeight: "800", color: "#15372c" },
  label: { fontWeight: "700", color: "#15372c" },
  body: { fontSize: 15, lineHeight: 22, color: "#15372c" },
  small: { fontSize: 13, lineHeight: 19, color: "#53615b" },
  note: { padding: 12, gap: 6, backgroundColor: "#f1f5ed", borderRadius: 10 },
  button: {
    minHeight: 44,
    borderRadius: 10,
    padding: 12,
    alignItems: "center",
    backgroundColor: "#1c604a",
  },
  secondary: {
    backgroundColor: "#f1f5ed",
    borderWidth: 1,
    borderColor: "#d6dfd2",
  },
  buttonText: { color: "#fff", fontWeight: "700" },
  input: {
    minHeight: 48,
    borderWidth: 1,
    borderColor: "#d6dfd2",
    borderRadius: 10,
    padding: 12,
    color: "#15372c",
  },
});
