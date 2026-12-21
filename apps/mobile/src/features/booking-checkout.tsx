import { Text } from "react-native";
import {
  paymentOutcome,
  type CheckoutRequest,
} from "@pitchside/contracts/checkout";

// Expo web is a preview. Android/iOS resolve the native PaymentSheet component.
export function BookingCheckout({
  booking: b,
}: {
  booking: any;
  request: CheckoutRequest;
  reload: () => Promise<void>;
}) {
  if (
    paymentOutcome(b) !== "pending" ||
    !b.is_payer ||
    (b.simulated && b.checkout?.available)
  )
    return null;
  return (
    <Text>
      {b.checkout?.available
        ? "Use the Pitchside website or Android/iOS app to open secure test checkout."
        : b.checkout?.reason || "Card checkout is currently unavailable."}
    </Text>
  );
}
