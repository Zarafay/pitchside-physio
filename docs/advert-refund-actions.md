# Advert refund controls

The payment detail screen now gives current MFA finance staff the same four controls on web and mobile: record an instruction, cancel an unsent instruction, submit a recorded refund, and retrieve its provider status. Payers keep their read-only receipt view.

Recording reserves the amount; it does not send money. The amount accepts decimal EUR with at most two places and converts to integer cents without floating-point rounding. The recorded amount and decision reason are shown before submission. Server-side available balance, account state, evidence holds and current finance authority remain authoritative at every write.

History exposes action availability only to finance. A processing lease hides conflicting actions, an execution prevents unsent cancellation, a provider-bound refund offers retrieval rather than a new dispatch, and an expired unbound retry window requires reconciliation. Every action still rechecks its preconditions on the backend.

After an interrupted response, the form freezes the original command and offers an exact retry. Background polling cannot replace its request identifier, balance or revision. Staff can instead refresh history before making a new decision. Successful actions refresh both the history and payment totals immediately.

Local desktop and 390px Expo-web journeys exercised interrupted successful responses, exact replay, cancellation, submission, pending status and confirmation. The offline adapter produced two refund ledger entries for two submitted instructions; four success emails matched local capture. Sixty selected tests, TypeScript, the web build, mobile lint and all three JavaScript exports passed. See [verification](../output/implementation/advert-refund-actions-verification.json). This is not a physical-device or actual-provider acceptance run.

The normal provider flag remains disabled. Unmanaged external refunds, new instructions for closed payer accounts, unavailable original provider-event recovery and wider release gates remain open. No public hosting, external refund or real email was performed.
