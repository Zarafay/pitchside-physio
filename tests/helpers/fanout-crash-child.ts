import fs from "node:fs";
import { pool, one } from "../../apps/api/src/db.ts";
import { outboxQueueSource } from "../../apps/api/src/outbox-queue-source.ts";
import { emailQueueSource } from "../../apps/api/src/email-queue-source.ts";
import {
  claimOutboxPublication,
  startOutboxPublication,
  finishOutboxPublication,
  consumeOutboxPublication,
  publicationBody,
} from "../../apps/api/src/outbox-queue.ts";

// Disposable local process used to kill a real worker after committed batches.
// Queue-provider IO is replaced by a synthetic acceptance; all database claims,
// generation fences, consumption and downstream binding use maintained code.
const config = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
const source = outboxQueueSource(config.outbox);
const email = emailQueueSource(config.email);
const identity = await one(pool, "select current_user name");
if (identity?.name !== "pitchside_api")
  throw Error("Restricted worker identity required");
let body = "";
for (let i = 0; i < 2; i++) {
  const claim = await claimOutboxPublication(source, config.eventId);
  if (!claim || !(await startOutboxPublication(source, claim)))
    throw Error("Publication claim failed");
  if (!(await finishOutboxPublication(source, claim, "offline-crash-" + i)))
    throw Error("Publication acceptance failed");
  body = publicationBody(claim);
  if ((await consumeOutboxPublication(source, body, email)) !== "applied")
    throw Error("Batch did not commit");
}
process.send?.({
  committed_batches: 2,
  runtime_user: identity.name,
  last_body: body,
});
// Keep the real process alive until its parent terminates it with SIGKILL.
setInterval(() => {}, 1000);
