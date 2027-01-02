import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { cors } from "hono/cors";
import { secureHeaders } from "hono/secure-headers";
import type { ContentfulStatusCode } from "hono/utils/http-status";

import { auth } from "./auth/auth.js";
import { closeDatabase } from "./db/client.js";
import { AppError, NotFoundError, toAppError } from "./lib/errors.js";
import { logger } from "./lib/logger.js";
import { registerAllJobs, startJobWorker, workerEnabled } from "./lib/jobs/index.js";
import { startMediaSweeper } from "./lib/media.js";
import { parseMetricsPort, startMetricsServer } from "./metrics-server.js";
import { metrics } from "./middleware/metrics.js";
import { type LoggerEnv, requestId } from "./middleware/request-id.js";
import { adminBetaRequestRoutes } from "./routes/admin-beta-requests.js";
import { publicBetaRequestRoutes } from "./routes/public-beta-requests.js";
import { adminClubRegistrationRoutes } from "./routes/admin-club-registrations.js";
import { adminNotificationRoutes } from "./routes/admin-notifications.js";
import { adminNotificationTemplateRoutes } from "./routes/admin-notification-templates.js";
import { adminClubDeletionRoutes } from "./routes/admin-club-deletions.js";
import { adminClubRoutes } from "./routes/admin-clubs.js";
import { adminUserRoutes } from "./routes/admin-users.js";
import { accountExportRoutes, adminDataExportRoutes } from "./routes/account-export.js";
import { adminJobRoutes } from "./routes/admin-jobs.js";
import { adminDpaAcceptanceRoutes, adminDpaVersionRoutes } from "./routes/admin-dpa.js";
import { dpaRoutes } from "./routes/dpa.js";
import { clubNoticeBySlugRoutes, clubPrivacyNoticeRoutes } from "./routes/club-privacy-notices.js";
import { adminRetentionRoutes } from "./routes/admin-retention.js";
import { retentionPolicyRoutes } from "./routes/retention-policies.js";
import { adminStorageRoutes } from "./routes/admin-storage.js";
import { documentGenerationRoutes } from "./routes/document-generation.js";
import { memberDocumentRoutes } from "./routes/member-documents.js";
import { memberCardVerifyRoutes } from "./routes/member-card-verify.js";
import { memberCardRoutes, memberCardSheetRoutes } from "./routes/member-cards.js";
import { acknowledgementRoutes } from "./routes/acknowledgements.js";
import { documentRoutes } from "./routes/documents.js";
import { clubBrandingRoutes } from "./routes/club-branding.js";
import { clubStorageRoutes } from "./routes/club-storage.js";
import { adminStatsRoutes } from "./routes/admin-stats.js";
import { adminPushStatsRoutes } from "./routes/admin-push-stats.js";
import { adminEmailRoutes } from "./routes/admin-emails.js";
import { attendanceReportRoutes } from "./routes/attendance-report.js";
import { availabilityRoutes } from "./routes/availability.js";
import { calendarRoutes } from "./routes/calendars.js";
import { clubAnnouncementRoutes, clubInboxRoutes } from "./routes/club-announcements.js";
import { clubApplicationRoutes } from "./routes/club-applications.js";
import { clubRegistrationRoutes } from "./routes/club-registrations.js";
import { clubFormRoutes } from "./routes/club-forms.js";
import { clubInfoRoutes } from "./routes/club-info.js";
import { clubExitRequestRoutes } from "./routes/club-exit-requests.js";
import { clubMemberRoutes } from "./routes/club-members.js";
import { auditLogRoutes } from "./routes/audit-log.js";
import { absenceRoutes } from "./routes/absences.js";
import { dataSubjectRequestRoutes } from "./routes/data-subject-requests.js";
import { guardianRoutes, myWardsRoutes } from "./routes/guardian.js";
import { consentOverviewRoutes, consentPurposeRoutes } from "./routes/consent-purposes.js";
import { clubSettingsRoutes } from "./routes/club-settings.js";
import { clubStatsRoutes } from "./routes/club-stats.js";
import { clubOverviewRoutes } from "./routes/club-overview.js";
import { clubLinkRoutes } from "./routes/club-links.js";
import { clubDeletionRoutes } from "./routes/club-deletion.js";
import { clubSetupRoutes } from "./routes/club-setup.js";
import { departmentRoutes } from "./routes/departments.js";
import { calendarFeedRoutes, feedRoutes } from "./routes/calendar-feeds.js";
import { eventSeriesRoutes } from "./routes/event-series.js";
import { eventRoutes, icsRoutes } from "./routes/events.js";
import { publicEventRoutes } from "./routes/public-events.js";
import { formRoutes } from "./routes/forms.js";
import { formSubmissionRoutes } from "./routes/form-submissions.js";
import { healthRoutes } from "./routes/health.js";
import { inventoryItemRoutes } from "./routes/inventory-items.js";
import { locationRoutes } from "./routes/locations.js";
import { mediaRoutes } from "./routes/media.js";
import { memberFieldRoutes } from "./routes/member-fields.js";
import { ballotRoutes } from "./routes/ballots.js";
import { clubRoleRoutes } from "./routes/club-roles.js";
import { electionRoutes } from "./routes/elections.js";
import { meetingRoutes } from "./routes/meetings.js";
import { myClubRoutes } from "./routes/my-clubs.js";
import { internalStatsRoutes } from "./routes/internal-stats.js";
import { notificationPreferenceRoutes, unsubscribeRoutes } from "./routes/notification-preferences.js";
import { notificationRoutes } from "./routes/notifications.js";
import { pushTokenRoutes } from "./routes/push-tokens.js";
import { rateCardRoutes, timeEntryRoutes, timeReportRoutes } from "./routes/time-tracking.js";
import { sponsorRoutes } from "./routes/sponsors.js";
import { clubPublicProfileRoutes } from "./routes/club-public-profile.js";
import { publicClubRoutes } from "./routes/public-clubs.js";
import { externalAccessRoutes, externalRoutes } from "./routes/external-access.js";
import { clubLeadRoutes } from "./routes/club-leads.js";
import { trustedOrigins } from "./lib/trusted-origins.js";

const app = new Hono<LoggerEnv>();

app.use("*", requestId);
app.use("*", metrics);

// JSON API with no HTML to protect -- CSP is deliberately skipped, the
// nonce-CSP proxy pattern in the website template is overkill/wrong here.
const baseSecureHeaders = {
  xContentTypeOptions: true,
  xFrameOptions: "DENY",
  referrerPolicy: "strict-origin-when-cross-origin",
} as const;
const defaultSecureHeaders = secureHeaders(baseSecureHeaders);
// Only GET /media/* (signed, or explicitly public_opt_in) is embedded cross-origin by the website (<img>, api. vs app.
// subdomain); there the default Cross-Origin-Resource-Policy "same-origin" would block it. Everything else keeps it.
const mediaSecureHeaders = secureHeaders({ ...baseSecureHeaders, crossOriginResourcePolicy: "cross-origin" });
app.use("*", (c, next) => (c.req.path.startsWith("/media/") ? mediaSecureHeaders(c, next) : defaultSecureHeaders(c, next)));

app.use(
  "*",
  cors({
    origin: trustedOrigins,
    allowHeaders: ["Content-Type", "Authorization"],
    allowMethods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    credentials: true,
  }),
);

// Central error mapping: any AppError thrown by a route/middleware is turned
// into its mapped HTTP status + JSON body. Anything else is treated as an
// opaque 500 so internals never leak to clients.
app.onError((err, c) => {
  const appError = toAppError(err);
  if (!(err instanceof AppError)) {
    c.get("logger").error({ err }, "unhandled error");
  }
  return c.json(appError.toJSON(), appError.status as ContentfulStatusCode);
});

// Unknown routes answer in the same JSON error shape as every other error.
app.notFound((c) => c.json(new NotFoundError("Not found").toJSON(), 404));

// Better Auth owns everything under /api/auth/* -- sign-up, sign-in,
// session management, 2FA, organization, admin, and the OpenAPI reference
// (per plugin config in src/auth/auth.ts). No hand-rolled auth routes exist
// anywhere else in this app.
app.on(["GET", "POST"], "/api/auth/*", (c) => auth.handler(c.req.raw));

app.route("/", healthRoutes);
app.route("/internal", internalStatsRoutes);
app.route("/admin", adminStatsRoutes);
app.route("/admin", adminPushStatsRoutes);
app.route("/admin", adminEmailRoutes);
app.route("/admin", adminStorageRoutes);
app.route("/admin/club-deletions", adminClubDeletionRoutes);
app.route("/admin", adminClubRoutes);
app.route("/admin", adminUserRoutes);
app.route("/admin/data-export", adminDataExportRoutes);
app.route("/me", accountExportRoutes);
app.route("/notifications", notificationRoutes);
app.route("/admin/jobs", adminJobRoutes);
app.route("/admin/retention-runs", adminRetentionRoutes);
app.route("/admin/dpa-versions", adminDpaVersionRoutes);
app.route("/admin/dpa-acceptances", adminDpaAcceptanceRoutes);
app.route("/dpa", dpaRoutes);
app.route("/club-privacy-notices", clubPrivacyNoticeRoutes);
app.route("/clubs", clubSetupRoutes);
app.route("/clubs", clubLinkRoutes);
app.route("/clubs", clubDeletionRoutes);
app.route("/clubs", clubNoticeBySlugRoutes);
app.route("/clubs", clubOverviewRoutes);
app.route("/retention-policies", retentionPolicyRoutes);
app.route("/admin/notifications", adminNotificationRoutes);
app.route("/admin/notification-templates", adminNotificationTemplateRoutes);
app.route("/admin/club-registrations", adminClubRegistrationRoutes);
app.route("/admin/beta-requests", adminBetaRequestRoutes);
app.route("/club-registrations", clubRegistrationRoutes);
app.route("/my-clubs", myClubRoutes);
app.route("/club-members", clubMemberRoutes);
app.route("/club-members", memberCardRoutes);
app.route("/member-cards", memberCardSheetRoutes);
app.route("/member-cards", memberCardVerifyRoutes);
app.route("/club-stats", clubStatsRoutes);
app.route("/audit-log", auditLogRoutes);
app.route("/consent-purposes", consentPurposeRoutes);
app.route("/consents", consentOverviewRoutes);
app.route("/absences", absenceRoutes);
app.route("/data-subject-requests", dataSubjectRequestRoutes);
app.route("/my-wards", myWardsRoutes);
app.route("/guardian", guardianRoutes);
app.route("/club-settings", clubSettingsRoutes);
app.route("/club-storage", clubStorageRoutes);
app.route("/club-settings/branding", clubBrandingRoutes);
app.route("/club-exit-requests", clubExitRequestRoutes);
app.route("/club-announcements", clubAnnouncementRoutes);
app.route("/club-inbox", clubInboxRoutes);
app.route("/notification-preferences", notificationPreferenceRoutes);
app.route("/unsubscribe", unsubscribeRoutes);
app.route("/push-tokens", pushTokenRoutes);
app.route("/club-applications", clubApplicationRoutes);
app.route("/forms", formRoutes);
app.route("/member-fields", memberFieldRoutes);
app.route("/club-forms", clubFormRoutes);
app.route("/form-submissions", formSubmissionRoutes);
app.route("/departments", departmentRoutes);
app.route("/club-info", clubInfoRoutes);
app.route("/documents", documentRoutes);
app.route("/acknowledgements", acknowledgementRoutes);
app.route("/document-generation", documentGenerationRoutes);
app.route("/member-documents", memberDocumentRoutes);
app.route("/club-roles", clubRoleRoutes);
app.route("/calendars", calendarRoutes);
app.route("/calendar-feeds", calendarFeedRoutes);
app.route("/feeds", feedRoutes);
app.route("/event-series", eventSeriesRoutes);
app.route("/events", eventRoutes);
app.route("/attendance", attendanceReportRoutes);
app.route("/events.ics", icsRoutes);
app.route("/public", publicEventRoutes);
app.route("/public", publicClubRoutes);
app.route("/public", publicBetaRequestRoutes);
app.route("/time-entries", timeEntryRoutes);
app.route("/rate-cards", rateCardRoutes);
app.route("/time-report", timeReportRoutes);
app.route("/availability", availabilityRoutes);
app.route("/meetings", meetingRoutes);
app.route("/ballots", ballotRoutes);
app.route("/elections", electionRoutes);
app.route("/locations", locationRoutes);
app.route("/inventory-items", inventoryItemRoutes);
app.route("/media", mediaRoutes);
app.route("/sponsors", sponsorRoutes);
app.route("/club-public-profile", clubPublicProfileRoutes);
app.route("/external-access", externalAccessRoutes);
app.route("/external", externalRoutes);
app.route("/club-leads", clubLeadRoutes);

const port = Number(process.env.PORT ?? 3000);
// Loopback-only by default -- LAN testing (a browser hitting this machine's
// LAN IP, e.g. from another device or a non-localhost admin/website origin)
// needs an explicit opt-in, same reasoning as mycouple-backend's BIND_HOST.
const hostname = process.env.BIND_HOST ?? "127.0.0.1";

// Fail fast on an invalid METRICS_PORT before any background loop starts.
const metricsPort = parseMetricsPort();

// Unused uploads (POST /media files no feature row claimed) are removed after MEDIA_UNATTACHED_TTL_HOURS.
const stopMediaSweeper = startMediaSweeper();
// Abandoned application drafts (and their files) are removed by the job `form_cleanup_sweep` (see registerAllJobs).

// DB job queue worker (ADR-005): in-process unless WORKER_ENABLED=false (then run dist/worker.js separately).
registerAllJobs();
const jobWorker = workerEnabled() ? startJobWorker() : null;

// Opt-in, cluster-internal Prometheus listener (only when METRICS_PORT is set; never on the app port).
const metricsServer = startMetricsServer((p) => logger.info(`Metrics listener on 0.0.0.0:${p}`), metricsPort);

const server = serve({ fetch: app.fetch, port, hostname }, (info) => {
  logger.info(`Server is running on http://${hostname}:${info.port}`);
});

async function shutdown(signal: string) {
  logger.info(`[shutdown] received ${signal}, closing server`);
  stopMediaSweeper();
  metricsServer?.close();
  server.close(async () => {
    await jobWorker?.stop();
    await closeDatabase();
    process.exit(0);
  });
}

process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));

export type AppType = typeof app;
