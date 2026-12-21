import { handleCallback } from "@vercel/queue";

export const runtime = "nodejs";

// Only a wake-up signal crosses the queue. Recipients and work stay in Postgres.
const consume = handleCallback(
  async (kind) => {
    if (
      kind !== "auth" &&
      kind !== "events" &&
      kind !== "reminders" &&
      kind !== "maintenance" &&
      kind !== "media" &&
      kind !== "guest" &&
      kind !== "payments"
    )
      throw Error("Unknown job type");
    const secret = process.env.WORKER_SECRET;
    if (!process.env.PITCHSIDE_INTERNAL_URL || !secret)
      throw Error("Missing worker binding");
    const result = await fetch(
      new URL("internal/work/" + kind, process.env.PITCHSIDE_INTERNAL_URL),
      {
        method: "POST",
        headers: { Authorization: "Bearer " + secret },
        redirect: "error",
        cache: "no-store",
        signal: AbortSignal.timeout(245000),
      },
    );
    if (result.status !== 204) throw Error("Worker did not complete");
  },
  { visibilityTimeoutSeconds: 330 },
);

export async function POST(request: Request) {
  if (process.env.VERCEL !== "1" || process.env.APP_ENV !== "staging")
    return new Response(null, { status: 404 });
  return consume(request);
}
