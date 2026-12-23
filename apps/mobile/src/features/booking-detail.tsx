import { MapPointPicker } from "./map-point-picker";
import { venuePoint } from "@pitchside/contracts/travel";
import { RecognitionBadgeList } from "./recognition-badges";
import { BookingDetailChanges } from "./booking-detail-changes";
import { CaseEvidence } from "./case-evidence";
import { BookingCheckout } from "./booking-checkout";
import { useSession } from "../components/session";
import { ProfilePhoto } from "./profile-photo";
import React, { useCallback, useEffect, useState } from "react";
import {
  ActivityIndicator,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";
import { router } from "expo-router";
import { irelandToUTC } from "@pitchside/contracts/time";

type Request = (path: string, method?: string, data?: any) => Promise<any>;
const label = (s: string) => s.replaceAll("_", " ");
const when = (value: string) =>
  new Date(value).toLocaleString("en-IE", {
    timeZone: "Europe/Dublin",
    dateStyle: "medium",
    timeStyle: "short",
  });
const money = (n: number) => `€${(n / 100).toFixed(2)}`;
export function BookingDetail({
  id,
  me,
  request,
}: {
  id: string;
  me: any;
  request: Request;
}) {
  const { dataRevision } = useSession();
  const [booking, setBooking] = useState<any>(null);
  const [error, setError] = useState("");
  const [success, setSuccess] = useState("");
  const [busy, setBusy] = useState(false);
  const [category, setCategory] = useState("cancellation");
  const [description, setDescription] = useState("");
  const [start, setStart] = useState("");
  const [end, setEnd] = useState("");
  const [rating, setRating] = useState(5);
  const [review, setReview] = useState("");
  const reload = useCallback(async () => {
    const b = await request(`/v1/bookings/${id}`);
    setBooking(b);
  }, [id, request]);
  useEffect(() => {
    if (busy) return;
    let active = true;
    void request(`/v1/bookings/${id}`)
      .then((b) => {
        if (active) setBooking(b);
      })
      .catch((e) => {
        if (active) setError(e.message);
      });
    return () => {
      active = false;
    };
  }, [id, request, dataRevision, busy]);
  async function openBookingMessages() {
    setBusy(true);
    setError("");
    try {
      const threads = await request("/v1/conversations");
      const thread = threads.find((item: any) => item.booking_id === id);
      if (!thread)
        throw new Error(
          "This booking conversation is not available. Try again or contact support.",
        );
      router.push(`/messages/${thread.id}` as any);
    } catch (error: any) {
      setError(error.message);
    } finally {
      setBusy(false);
    }
  }
  async function act(path: string, body: any) {
    setBusy(true);
    setError("");
    setSuccess("");
    try {
      await request(path, "POST", body);
      await reload();
      setSuccess(
        "Saved. Relevant parties will receive an inbox update and email.",
      );
    } catch (e: any) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  }
  const button = (
    title: string,
    onPress: () => void,
    secondary = false,
    disabled = false,
  ) => (
    <Pressable
      accessibilityRole="button"
      disabled={busy || disabled}
      onPress={onPress}
      style={[
        s.button,
        secondary && s.secondary,
        (busy || disabled) && s.disabled,
      ]}
    >
      <Text style={[s.buttonText, secondary && s.secondaryText]}>{title}</Text>
    </Pressable>
  );
  const input = (
    name: string,
    value: string,
    set: (v: string) => void,
    multiline = false,
  ) => (
    <View>
      <Text style={s.label}>{name}</Text>
      <TextInput
        accessibilityLabel={name}
        value={value}
        onChangeText={set}
        style={[s.input, multiline && s.multiline]}
        multiline={multiline}
        autoCapitalize="none"
        placeholder={multiline ? "Describe the details" : "YYYY-MM-DDTHH:mm"}
        placeholderTextColor="#7c867d"
      />
    </View>
  );
  const b = booking?.id === id ? booking : null;
  const adminReview = !!me?.is_admin;
  return (
    <>
      {!!error && (
        <Text accessibilityRole="alert" style={s.error}>
          {error}
        </Text>
      )}
      {!!success && (
        <Text accessibilityLiveRegion="polite" style={s.notice}>
          {success}
        </Text>
      )}
      {busy && <ActivityIndicator color="#15211D" />}
      {!b ? (
        !error && <ActivityIndicator />
      ) : (
        <>
          <Text style={s.title}>{b.title}</Text>
          <Text style={s.badge}>{label(b.status)}</Text>
          {adminReview && (
            <View style={s.card}>
              <Text style={s.label}>Administrator review</Text>
              <Text style={s.text}>
                Review the booking here. Manage platform operations in the staff
                workspace.
              </Text>
              {button(
                "Staff workspace",
                () => router.push("/profile/workspace"),
                true,
              )}
            </View>
          )}
          {!adminReview &&
            b.payment_status === "paid" &&
            button(
              b.is_practitioner ? "Message organiser" : "Message practitioner",
              () => void openBookingMessages(),
            )}
          {b.eligibility && (
            <View style={s.card}>
              <Text style={s.label}>{b.eligibility.summary}</Text>
              <Text>{b.eligibility.detail}</Text>
            </View>
          )}
          <View style={s.card}>
            {b.replacement?.requests?.map((r: any) => (
              <View key={r.id}>
                <Text style={s.notice}>
                  Replacement: {label(r.status)}. Original settlement is
                  separate.
                </Text>
                {button(
                  r.title,
                  () => router.push(`/jobs/${r.job_id}` as any),
                  true,
                )}
              </View>
            ))}
            {!adminReview &&
              b.replacement?.can_arrange &&
              !b.replacement.requests.some(
                (r: any) => r.status !== "withdrawn",
              ) &&
              button(
                "Find replacement cover",
                () => router.push(`/requests?replacement=${b.id}` as any),
                true,
              )}
            <Text style={s.heading}>
              {adminReview ? "Booking details" : "Your cover details"}
            </Text>
            <Text style={s.text}>
              Booked for: {b.organisation_name || "Personal request"}
            </Text>
            <Text style={s.text}>Arrival: {when(b.starts_at)}</Text>
            <Text style={s.text}>
              {b.end_estimated ? "Estimated finish" : "Finish"}:{" "}
              {when(b.ends_at)}
            </Text>
            <Text style={s.text}>
              {b.venue} · {b.county}
            </Text>
            <MapPointPicker
              readOnly
              label="Venue location"
              value={venuePoint(b)}
            />
            <Text style={s.heading}>{b.practitioner?.name}</Text>
            {b.identity_revealed_at && (
              <ProfilePhoto
                request={request}
                path={`/v1/bookings/${b.id}/practitioner-photo`}
              />
            )}
            {b.identity_revealed_at && (
              <RecognitionBadgeList items={b.practitioner?.recognition} />
            )}
            {!!b.practitioner?.email && (
              <Text style={s.text}>{b.practitioner.email}</Text>
            )}
            {!!b.contact_name && (
              <Text style={s.text}>Venue contact: {b.contact_name}</Text>
            )}
            {!!b.contact_phone && <Text style={s.text}>{b.contact_phone}</Text>}
            <Text style={s.text}>Practitioner fee: {money(b.fee)}</Text>
            <Text style={s.text}>Platform fee: {money(b.platform_fee)}</Text>
            <Text style={s.text}>Total: {money(b.fee + b.platform_fee)}</Text>
            <Text style={s.text}>
              Payment: {label(b.payment_status)} · Payout:{" "}
              {b.transfer?.amount_reversed > 0
                ? `Transfer reversed: €${(b.transfer.amount_reversed / 100).toFixed(2)} · support review`
                : b.payout_status === "released"
                  ? "Transfer accepted · bank payout pending"
                  : label(b.payout_status)}
            </Text>
            {!adminReview &&
              b.status === "awaiting_payment" &&
              b.is_payer &&
              b.simulated &&
              b.checkout?.available && (
                <>
                  <Text style={s.notice}>
                    Local simulation. No money is charged.
                  </Text>
                  {button(
                    "Simulate payment",
                    () =>
                      void act(`/v1/bookings/${id}/pay`, { simulate: true }),
                  )}
                </>
              )}
            {!adminReview && (
              <BookingCheckout
                key={b.id}
                booking={b}
                request={request}
                reload={reload}
              />
            )}
            {b.payment_status === "review_required" && (
              <Text accessibilityRole="alert" style={s.error}>
                Your payment needs support review. Do not pay again.
              </Text>
            )}
            {!adminReview &&
              b.can_complete &&
              ["confirmed", "awaiting_completion"].includes(b.status) &&
              new Date(b.ends_at) < new Date() &&
              button(
                "Confirm completed cover",
                () => void act(`/v1/bookings/${id}/complete`, {}),
              )}
          </View>
          {!adminReview && (
            <BookingDetailChanges
              key={b.id}
              booking={b}
              request={request}
              reload={reload}
            />
          )}
          {((b.status === "confirmed" && b.can_reschedule) ||
            b.reschedules.length > 0) && (
            <View style={s.card}>
              <Text style={s.heading}>
                {adminReview ? "Schedule changes" : "Agree a new time"}
              </Text>
              <Text style={s.text}>
                Use Ireland time. The other party must accept. Your current time
                remains reserved until acceptance; an expired proposal does not
                change it. The existing arrival lead time is preserved.
              </Text>
              {!adminReview &&
                b.status === "confirmed" &&
                b.can_reschedule &&
                !b.reschedules.some((r: any) => r.status === "pending") && (
                  <>
                    {input(
                      "Proposed fixture start (Ireland time)",
                      start,
                      setStart,
                    )}
                    {input("Proposed finish (Ireland time)", end, setEnd)}
                    {button(
                      "Propose time",
                      () => {
                        try {
                          void act(`/v1/bookings/${id}/reschedule`, {
                            starts_at: irelandToUTC(start),
                            ends_at: irelandToUTC(end),
                          });
                        } catch (e: any) {
                          setError(e.message);
                        }
                      },
                      false,
                      !start || !end,
                    )}
                  </>
                )}
              {b.reschedules.map((r: any) => (
                <View key={r.id} style={s.proposal}>
                  <Text style={s.text}>
                    {when(r.starts_at)} – {when(r.ends_at)}
                  </Text>
                  <Text style={s.label}>{label(r.status)}</Text>
                  {!!r.expires_at && (
                    <Text style={s.text}>
                      Response deadline: {when(r.expires_at)} (Ireland time).
                    </Text>
                  )}
                  {!!r.proposed_arrival_at && (
                    <Text style={s.text}>
                      Proposed arrival: {when(r.proposed_arrival_at)}.
                    </Text>
                  )}
                  {r.status === "expired" && (
                    <Text style={s.text}>
                      This proposal did not change your booking. Check the
                      current confirmed arrangements above.
                    </Text>
                  )}
                  {!adminReview &&
                    r.status === "pending" &&
                    b.can_reschedule &&
                    (r.proposer_id === me.id ? (
                      <Text style={s.text}>Waiting for the other party.</Text>
                    ) : (
                      <>
                        {button(
                          "Accept proposed time",
                          () =>
                            void act(`/v1/reschedules/${r.id}/respond`, {
                              accept: true,
                            }),
                        )}
                        {button(
                          "Decline proposed time",
                          () =>
                            void act(`/v1/reschedules/${r.id}/respond`, {
                              accept: false,
                            }),
                          true,
                        )}
                      </>
                    ))}
                </View>
              ))}
            </View>
          )}
          {!!b.cases?.length && (
            <View style={s.card}>
              <Text style={s.heading}>Support cases</Text>
              {b.cases.map((c: any) => (
                <View key={c.id} style={s.proposal}>
                  <Text style={s.label}>
                    {label(c.category)} · {c.status}
                  </Text>
                  <Text style={s.text}>
                    {c.description_visible
                      ? c.description
                      : "Report details are private to the reporter and support team."}
                  </Text>
                  {!!c.resolution && (
                    <Text style={s.text}>Shared decision: {c.resolution}</Text>
                  )}
                  <CaseEvidence
                    caseId={c.id}
                    request={request}
                    reload={reload}
                  />
                </View>
              ))}
            </View>
          )}
          {!adminReview &&
            [
              "confirmed",
              "awaiting_completion",
              "completed",
              "disputed",
            ].includes(b.status) && (
              <View style={s.card}>
                <Text style={s.heading}>Changes & support</Text>
                {!b.cases.some((c: any) => c.status !== "resolved") && (
                  <>
                    <Text style={s.text}>
                      A case pauses any unreleased payout for review.
                      Cancellation and refunds require a support decision.
                    </Text>
                    {[
                      ["cancellation", "Request cancellation"],
                      ["dispute", "Raise a dispute"],
                      ["no_show", "Report a no-show"],
                    ].map(([key, title]) => (
                      <View key={key}>
                        {button(
                          title + (category === key ? " ✓" : ""),
                          () => setCategory(key),
                          true,
                        )}
                      </View>
                    ))}
                    <Text style={s.text}>
                      Your report details are private to you and support. Case
                      status and the final decision are shared with booking
                      participants.
                    </Text>
                    {input("What happened?", description, setDescription, true)}
                    {button(
                      "Send to support",
                      () =>
                        void act(`/v1/bookings/${id}/cases`, {
                          category,
                          description,
                        }),
                      false,
                      description.trim().length < 10,
                    )}
                  </>
                )}
              </View>
            )}
          {!adminReview && b.status === "completed" && b.can_review && (
            <View style={s.card}>
              <Text style={s.heading}>Review your cover</Text>
              {b.own_review ? (
                <>
                  <Text style={s.label}>
                    {b.own_review.rating}/5 · {label(b.own_review.status)}
                  </Text>
                  <Text style={s.text}>{b.own_review.body}</Text>
                </>
              ) : (
                <>
                  <View style={s.ratings}>
                    {[1, 2, 3, 4, 5].map((n) => (
                      <Pressable
                        key={n}
                        accessibilityRole="radio"
                        accessibilityLabel={`${n} star rating`}
                        accessibilityState={{ checked: rating === n }}
                        onPress={() => setRating(n)}
                        style={[s.rating, rating === n && s.selected]}
                      >
                        <Text style={rating === n ? s.buttonText : s.text}>
                          {n} ★
                        </Text>
                      </Pressable>
                    ))}
                  </View>
                  {input("Your review", review, setReview, true)}
                  {button(
                    "Submit review for moderation",
                    () =>
                      void act(`/v1/bookings/${id}/review`, {
                        rating,
                        body: review,
                      }),
                    false,
                    review.trim().length < 5,
                  )}
                </>
              )}
            </View>
          )}
        </>
      )}
    </>
  );
}
const s = StyleSheet.create({
  title: {
    fontSize: 30,
    fontWeight: "700",
    color: "#15211D",
    marginBottom: 12,
  },
  heading: {
    fontSize: 19,
    fontWeight: "700",
    color: "#15211D",
    marginBottom: 12,
  },
  text: { fontSize: 15, lineHeight: 23, color: "#52635A", marginBottom: 8 },
  label: { fontSize: 14, fontWeight: "600", color: "#15211D", marginBottom: 8 },
  badge: {
    color: "#15211D",
    fontSize: 14,
    fontWeight: "600",
    marginBottom: 16,
    textTransform: "capitalize",
  },
  card: {
    backgroundColor: "white",
    borderWidth: 1,
    borderColor: "#E3E8DF",
    borderRadius: 16,
    padding: 20,
    marginBottom: 16,
  },
  button: {
    backgroundColor: "#15211D",
    borderRadius: 10,
    padding: 15,
    alignItems: "center",
    marginVertical: 6,
  },
  buttonText: { fontSize: 15, fontWeight: "600", color: "white" },
  secondary: { backgroundColor: "#EFF4E8" },
  secondaryText: { color: "#15211D" },
  disabled: { opacity: 0.45 },
  input: {
    borderWidth: 1,
    borderColor: "#d9e2d5",
    borderRadius: 9,
    padding: 14,
    fontSize: 16,
    color: "#15211D",
    marginBottom: 14,
  },
  multiline: { minHeight: 110, textAlignVertical: "top" },
  notice: {
    padding: 14,
    backgroundColor: "#EFF4E8",
    color: "#31533c",
    lineHeight: 22,
    marginBottom: 12,
    borderRadius: 10,
  },
  error: {
    padding: 14,
    backgroundColor: "#fff0eb",
    color: "#963b2b",
    marginBottom: 12,
  },
  proposal: {
    padding: 14,
    backgroundColor: "#F8F9F6",
    borderRadius: 10,
    marginVertical: 8,
  },
  ratings: { flexDirection: "row", gap: 8, marginBottom: 16 },
  rating: { padding: 11, borderRadius: 8, backgroundColor: "#EFF4E8" },
  selected: { backgroundColor: "#15211D" },
});
