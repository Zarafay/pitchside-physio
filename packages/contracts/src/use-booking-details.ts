import { useRef, useState } from "react";
import {
  bookingDetailFields,
  detailText,
  type BookingDetails,
} from "@pitchside/contracts/booking-details";
type Command = { path: string; body: any };
export function useBookingDetails({
  id,
  view,
  request,
  reload,
  makeId,
}: {
  id: string;
  view: any;
  request: (path: string, method?: string, data?: any) => Promise<any>;
  reload: () => void | Promise<void>;
  makeId: () => string;
}) {
  const [editing, setEditing] = useState(false),
    [draft, setDraft] = useState<Record<string, string>>({}),
    [baseVersion, setBaseVersion] = useState(0),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    [success, setSuccess] = useState(""),
    [pending, setPending] = useState<Command | null>(null);
  const executing = useRef(false);
  function edit() {
    setDraft(
      Object.fromEntries(
        bookingDetailFields.map((f) => [
          f.key,
          detailText(view.current[f.key]),
        ]),
      ),
    );
    setBaseVersion(view.version);
    setEditing(true);
    setError("");
    setSuccess("");
  }
  async function run(command: Command) {
    if (executing.current) return;
    executing.current = true;
    setBusy(true);
    setError("");
    setSuccess("");
    setPending(command);
    try {
      await request(command.path, "POST", command.body);
      setPending(null);
      setEditing(false);
      await reload();
      setSuccess("Saved. Review the agreement history below.");
    } catch (e: any) {
      // Deterministic rejections did not apply this command. Unknown transport
      // outcomes retain the exact body/UUID; the next click is an exact retry.
      if ([400, 401, 403, 404, 409, 422].includes(e.status)) setPending(null);
      setError(
        e.message || "Could not confirm the result. Retry the same request.",
      );
    } finally {
      executing.current = false;
      setBusy(false);
    }
  }
  function submit() {
    const proposed: BookingDetails = Object.fromEntries(
      bookingDetailFields.map((f) => [
        f.key,
        f.key === "duties"
          ? draft[f.key]
              .split("\n")
              .map((x) => x.trim())
              .filter(Boolean)
          : draft[f.key].trim(),
      ]),
    ) as BookingDetails;
    for (const f of bookingDetailFields) {
      if (f.key === "duties") {
        const duties = proposed.duties as string[];
        if (duties.length > 20 || duties.some((d) => d.length > 80)) {
          setError("Use up to 20 duties, with at most 80 characters each.");
          return;
        }
      } else if (
        proposed[f.key].length < f.min ||
        proposed[f.key].length > f.max
      ) {
        setError(`${f.label}: enter ${f.min}–${f.max} characters.`);
        return;
      }
    }
    void run({
      path: `/v1/bookings/${id}/detail-proposals`,
      body: { command_id: makeId(), base_job_version: baseVersion, proposed },
    });
  }
  return {
    editing,
    draft,
    busy,
    error,
    success,
    pending,
    edit,
    setField: (key: string, value: string) =>
      setDraft((d) => ({ ...d, [key]: value })),
    cancel: () => {
      setEditing(false);
      setError("");
    },
    submit,
    retry: () => {
      if (pending) void run(pending);
    },
    refresh: async () => {
      if (!busy) {
        try {
          await reload();
          setEditing(false);
        } catch (e: any) {
          setError(e.message || "Could not refresh the booking.");
        }
      }
    },
    respond: (proposal: string, action: "accept" | "decline" | "withdraw") =>
      void run({
        path: `/v1/bookings/${id}/detail-proposals/${proposal}/respond`,
        body: { action },
      }),
  };
}
