import { createPushFeedbackForwarder } from "./push-feedback-forwarder.ts";
let forwarder: ReturnType<typeof createPushFeedbackForwarder> | undefined;

/** CloudWatch subscription target. Never log the original event or SDK error:
 * delivery logs can contain native device tokens and upstream diagnostics. */
export async function handler(event: unknown) {
  try {
    forwarder ??= createPushFeedbackForwarder(
      JSON.parse(process.env.PUSH_FEEDBACK_CONFIGURATION || "null"),
    );
    return await forwarder.forward(event);
  } catch {
    throw Error("Push feedback forwarding failed; retry the subscription batch.");
  }
}
