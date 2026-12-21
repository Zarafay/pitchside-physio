import { loadSmtpConfiguration } from "./smtp-configuration.ts";
import { isVercel } from "./runtime-config.ts";
import { serverlessJobs } from "./serverless-jobs.ts";
import { runServerlessJob } from "./serverless-worker.ts";
import { mapRoutes } from "./maps.ts";
import { advertRefundRecoveryRoutes } from "./payments/advert-refund-recovery.ts";
import { advertRefundReviewRoutes } from "./payments/advert-refund-review.ts";
import { advertRefundWebhookRoutes } from "./payments/advert-refund-events.ts";
import { advertRefundExecutionRoutes } from "./payments/advert-refund-execution.ts";
import { advertReviewRoutes } from "./payments/advert-review.ts";
import { advertRefundInstructionRoutes } from "./payments/advert-refund-instructions.ts";
import { advertHistoryRoutes } from "./payments/advert-history.ts";
import { advertRecoveryRoutes } from "./payments/advert-recovery.ts";
import { advertRefundScanRoutes } from "./payments/advert-refund-scan.ts";
import { advertScanRoutes } from "./payments/advert-scan.ts";
import { advertCreationRecoveryRoutes } from "./payments/advert-creation-recovery.ts";
import { advertWebhookRoutes } from "./payments/advert-webhook.ts";
import { staffAccessRoutes } from "./staff-access.ts";
import { bankPayoutRoutes } from "./payments/bank-payout-routes.ts";
import { transferRoutes } from "./payments/practitioner-transfers.ts";
import { guestEmailOperationRoutes } from "./guest-email-operations.ts";
import { authEmailOperationRoutes } from "./auth-email-operations.ts";
import { connectOperationRoutes } from "./payments/connect-operations.ts";
import { guestMessageRoutes } from "./guest-support-messages.ts";
import { guestSupportRoutes } from "./guest-support-access.ts";
import { operationalIncidentRoutes } from "./operational-incidents.ts";
import { publicContactRoutes } from "./public-contact.ts";
import { caseFileRoutes } from "./case-files.ts";
import { caseCleanupRoutes } from "./case-file-cleanup.ts";
import { caseEvidenceRoutes } from "./case-evidence.ts";
import { messageReportRoutes } from "./message-reports.ts";
import { emailIdentityRoutes } from "./routes-email-identity.ts";
import { createWorkerSupervisor } from "./worker-supervisor.ts";
import { createRuntimeShutdown } from "./runtime-shutdown.ts";
import { localWorkerMode, localWorkerTasks } from "./local-workers.ts";
import { informationRoutes } from "./credential-information.ts";
import { deletionRoutes } from "./routes-deletion.ts";
import { exportRoutes } from "./routes-exports.ts";
import { ownershipRoutes } from "./routes-ownership.ts";
import { photoRoutes } from "./routes-photos.ts";
import "reflect-metadata";
import { supportCaseRoutes } from "./support-cases.ts";
import { Module } from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import { ExpressAdapter } from "@nestjs/platform-express";
import express from "express";
import cookieParser from "cookie-parser";
import helmet from "helmet";
import { randomUUID } from "node:crypto";
import { z, ZodError } from "zod";
import { identify } from "./auth.ts";
import { pool, AppError, requireRuntimeDatabaseContext } from "./db.ts";
import { mfaRoutes } from "./routes-mfa.ts";
import { accountRoutes } from "./routes-account.ts";
import { jobsRoutes } from "./routes-jobs.ts";
import { bookingRoutes } from "./routes-bookings.ts";
import { messageRoutes } from "./routes-messages.ts";
import { adminRoutes } from "./routes-admin.ts";
import { payerRoutes } from "./routes-payers.ts";
import { organisationRoutes } from "./routes-organisations.ts";
import { providerWebhookRoutes } from "./payments/stripe-webhook.ts";
import { connectWebhookRoutes } from "./payments/connect-webhook.ts";
import { connectAccountRoutes } from "./payments/connect-accounts.ts";
import { prepareCheckout } from "./payments/checkout.ts";
import { user } from "./auth.ts";
import { uuid } from "./domain.ts";
import { persistentRateLimiter } from "./rate-limit.ts";
import { origins } from "./origins.ts";
import { createConversationLiveStore } from "./conversation-live-store.ts";
import {
  conversationLiveRoutes,
  createConversationLiveRuntime,
} from "./conversation-live-runtime.ts";
requireRuntimeDatabaseContext();
const workerMode = isVercel ? "queue" : localWorkerMode();
const workers = createWorkerSupervisor(
  workerMode === "embedded" ? localWorkerTasks(true) : [],
  (name, failure) =>
    console.error("Worker cycle failed", { task: name, ...failure }),
);
const server = express();
const liveStore = createConversationLiveStore();
let live: ReturnType<typeof createConversationLiveRuntime> | undefined;
// Direct local listener: never trust spoofable forwarding headers.
server.set("trust proxy", false);
server.disable("x-powered-by");
server.use(helmet({ contentSecurityPolicy: false }));
if (isVercel) {
  if (!loadSmtpConfiguration() || !process.env.AUTH_EMAIL_KEYS_JSON)
    throw Error("Staging email configuration is incomplete.");
  serverlessJobs(server, runServerlessJob);
}
providerWebhookRoutes(server);
advertWebhookRoutes(server);
advertRefundWebhookRoutes(server);
connectWebhookRoutes(server);
server.use(express.json({ limit: "15mb" }));
server.use(cookieParser());
server.use((req, res, next) => {
  res.setHeader("X-Request-ID", randomUUID());
  res.setHeader("Cache-Control", "no-store");
  const origin = req.headers.origin;
  if (origin && !origins().browsers.includes(origin))
    return res.status(403).json({ error: "Origin not allowed." });
  if (origin) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Vary", "Origin");
    res.setHeader("Access-Control-Allow-Credentials", "true");
    res.setHeader(
      "Access-Control-Allow-Headers",
      "Content-Type,Authorization,X-Pitchside-Session",
    );
    res.setHeader("Access-Control-Allow-Methods", "GET,POST,PATCH,OPTIONS");
  }
  if (req.method === "OPTIONS") return res.sendStatus(204);
  if (!["GET", "HEAD"].includes(req.method) && !req.is("application/json"))
    return res.status(415).json({ error: "JSON required." });
  next();
});
mapRoutes(server);
server.use(persistentRateLimiter(pool, process.env.RATE_LIMIT_SECRET || ""));
server.get("/api/health", async (_req, res) => {
  await pool.query("select 1");
  res.json({
    status: "ok",
    environment: isVercel ? "staging" : "local",
    payments: isVercel ? "stripe_test" : "simulated",
    email: isVercel ? "restricted-smtp" : "local-capture",
    realtime: live?.status() ?? { ready: false, connections: 0, pending: 0 },
    workers: {
      mode: workerMode,
      observation:
        workerMode === "embedded"
          ? workers.snapshot()
          : isVercel
            ? "queue"
            : "external-unobserved",
    },
  });
});
// Auth mutations also require the verified project database to be reachable.
server.use("/api/auth", async (_req, _res, next) => {
  await pool.query("select 1");
  next();
});
server.use(identify);
conversationLiveRoutes(server, liveStore);
publicContactRoutes(server);
guestSupportRoutes(server);
guestMessageRoutes(server);
guestEmailOperationRoutes(server);
authEmailOperationRoutes(server);
connectOperationRoutes(server);
bankPayoutRoutes(server);
transferRoutes(server);
supportCaseRoutes(server);
server.use(
  persistentRateLimiter(pool, process.env.RATE_LIMIT_SECRET || "", "message"),
);
server.use(
  persistentRateLimiter(
    pool,
    process.env.RATE_LIMIT_SECRET || "",
    "invitation",
  ),
);
server.use(
  persistentRateLimiter(pool, process.env.RATE_LIMIT_SECRET || "", "document"),
);
server.use(
  persistentRateLimiter(pool, process.env.RATE_LIMIT_SECRET || "", "ownership"),
);
server.use(
  persistentRateLimiter(pool, process.env.RATE_LIMIT_SECRET || "", "export"),
);
server.use(
  persistentRateLimiter(pool, process.env.RATE_LIMIT_SECRET || "", "deletion"),
);
deletionRoutes(server);
exportRoutes(server);
server.use(
  persistentRateLimiter(
    pool,
    process.env.RATE_LIMIT_SECRET || "",
    "email_identity",
  ),
);
emailIdentityRoutes(server);
accountRoutes(server);
connectAccountRoutes(server);
informationRoutes(server);
server.use(
  persistentRateLimiter(
    pool,
    process.env.RATE_LIMIT_SECRET || "",
    "organisation",
  ),
);
photoRoutes(server);
mfaRoutes(server);
jobsRoutes(server);
bookingRoutes(server);
caseEvidenceRoutes(server);
caseFileRoutes(server);
caseCleanupRoutes(server);
operationalIncidentRoutes(server);
server.post("/api/v1/bookings/:id/payment-intent", async (req, res) => {
  const actor = user(req);
  z.object({}).strict().parse(req.body);
  res.setHeader("Cache-Control", "no-store");
  res.json(await prepareCheckout(actor, uuid.parse(req.params.id)));
});
messageRoutes(server);
messageReportRoutes(server);
adminRoutes(server);
staffAccessRoutes(server);
organisationRoutes(server);
ownershipRoutes(server);
payerRoutes(server);
advertHistoryRoutes(server);
advertRecoveryRoutes(server);
advertScanRoutes(server);
advertRefundScanRoutes(server);
advertCreationRecoveryRoutes(server);
advertReviewRoutes(server);
advertRefundInstructionRoutes(server);
advertRefundExecutionRoutes(server);
advertRefundRecoveryRoutes(server);
advertRefundReviewRoutes(server);
server.use(
  (
    err: any,
    _req: express.Request,
    res: express.Response,
    _next: express.NextFunction,
  ) => {
    if (err instanceof ZodError)
      return res.status(400).json({
        error: err.issues
          .map((i) => `${i.path.join(".")}: ${i.message}`)
          .join("; "),
      });
    if (err instanceof AppError)
      return res.status(err.status).json({ error: err.message });
    if (
      err.code === "23514" &&
      err.message === "Account closure prevents this change"
    )
      return res
        .status(409)
        .json({ error: "Account closure prevents this change." });
    if (["23505", "23P01", "40P01", "40001"].includes(err.code))
      return res.status(409).json({
        error:
          "This record changed or the practitioner is already booked. Refresh and try again.",
      });
    console.error("Request failed", {
      code: err.code,
      ...(isVercel ? {} : { message: err.message }),
    });
    res.status(500).json({ error: "Something went wrong. Please try again." });
  },
);
class AppModule {}
Module({})(AppModule);
async function bootstrap() {
  const app = await NestFactory.create(AppModule, new ExpressAdapter(server), {
    logger: ["error", "warn"],
  });
  live = createConversationLiveRuntime(app.getHttpServer(), liveStore);
  if (isVercel) {
    void live.start();
    await app.listen(Number(process.env.PORT || 3000));
  } else {
    await live.start();
    await app.listen(4100, "127.0.0.1");
    console.log("Pitchside API http://127.0.0.1:4100 (local only)");
    if (workerMode === "embedded") workers.start({ keepAlive: false });
    const shutdown = createRuntimeShutdown({
      stopWorkers: () => workers.stop(),
      closeIngress: async () => {
        await live?.stop();
        await app.close();
      },
      closeResources: () => pool.end(),
      report: (reason) =>
        console.error("Runtime shutdown incomplete", { reason }),
    });
    const close = () => {
      void shutdown().then((ok) => process.exit(ok ? 0 : 1));
    };
    process.on("SIGINT", close);
    process.on("SIGTERM", close);
  }
}
void bootstrap();
