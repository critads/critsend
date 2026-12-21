import express, { type Express, type Request, type Response } from "express";
import { createServer, type Server } from "http";
import path from "path";
import rateLimit from "express-rate-limit";
import {
  IMAGES_DIR,
  cleanupOrphanedTempSessions,
  sanitizeCampaignHtml,
  parsePagination,
  validateId,
} from "./utils";
import { registerSubscriberRoutes } from "./routes/subscribers";
import { registerSegmentRoutes } from "./routes/segments";
import { registerMtaRoutes } from "./routes/mtas";
import { registerTrackingRoutes } from "./routes/tracking";
import { registerWebhookRoutes } from "./routes/webhooks";
import { registerAnalyticsRoutes } from "./routes/analytics";
import { registerAbTestingRoutes } from "./routes/ab-testing";
import { registerWarmupRoutes } from "./routes/warmup";
import { registerAutomationRoutes } from "./routes/automation";
import { registerAdvancedAnalyticsRoutes } from "./routes/advanced-analytics";
import { registerCampaignRoutes } from "./routes/campaigns";
import { registerImportExportRoutes } from "./routes/import-export";
import { registerHealthRoutes } from "./routes/health";
import { registerNullsinkRoutes } from "./routes/nullsink";
import { registerDatabaseHealthRoutes } from "./routes/database-health";
import { registerDataConsolidationRoutes } from "./routes/data-consolidation";
import { registerMailnjoyCleanupRoutes } from "./routes/mailnjoy-cleanup";
import { registerPressureRoutes } from "./routes/pressure";
import { register503AttributionRoutes } from "./routes/admin-503";
import { registerAdminPressureGuardLocksRoutes } from "./routes/admin-pressure-guard-locks";
import { registerAdminStuckCampaignsRoutes } from "./routes/admin-stuck-campaigns";
import { registerPmtaRoutes } from "./routes/pmta";
import { registerApiKeyRoutes } from "./routes/api-keys";
import { registerBrandRoutes } from "./routes/brands";
import { registerCampaignMtaTransferRoutes } from "./routes/campaign-mta-transfer";
import { ensureCampaignSegmentsSchema } from "./campaign-segments-bootstrap";
import { ensureSegmentExclusionsSchema } from "./segment-exclusions-bootstrap";
import { ensureCampaignWarmStartSchema } from "./campaign-warm-start-bootstrap";
import { ensureBrandsSchema } from "./brands-bootstrap";
import { ensureUnsubscribeContinueSchema } from "./unsubscribe-continue-bootstrap";
import { ensureSmartSegmentSchema } from "./smart-segment-bootstrap";
import { registerSmartSegmentRoutes } from "./routes/smart-segments";
import { registerPreheaderSuggestionRoutes } from "./routes/preheader-suggestions";
import { startSmartSegmentJanitor, sweepStaleSmartSegmentAnalyses } from "./services/smart-segment-jobs";
import { ensureOrangeTestSchema } from "./orange-test-bootstrap";
import { startOrangeTestChecker } from "./services/orange-test-jobs";
import { ensureAcquisitionPoolSchema } from "./acquisition-pool-bootstrap";
import { registerAcquisitionPoolRoutes } from "./routes/acquisition-pool";

export async function registerRoutes(
  httpServer: Server,
  app: Express
): Promise<Server> {
  await ensureCampaignSegmentsSchema();
  await ensureSegmentExclusionsSchema();
  await ensureCampaignWarmStartSchema();
  await ensureBrandsSchema();
  await ensureUnsubscribeContinueSchema();
  await ensureSmartSegmentSchema();
  await ensureAcquisitionPoolSchema();
  await sweepStaleSmartSegmentAnalyses();
  startSmartSegmentJanitor();
  // Orange Test: pending tests are resumed by the checker, never closed here.
  await ensureOrangeTestSchema();
  startOrangeTestChecker();

  const generalLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: 200,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: "Too many requests, please try again later" },
  });
  app.use("/api/", generalLimiter);

  const importLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: 10,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: "Too many import requests, please try again later" },
  });
  app.use("/api/import", importLimiter);

  const campaignLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: 200,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: "Too many campaign requests, please try again later" },
  });
  app.use("/api/campaigns", campaignLimiter);

  const trackingLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: 300,
    standardHeaders: true,
    legacyHeaders: false,
  });
  app.use("/api/track/", trackingLimiter);
  app.use("/api/unsubscribe/", trackingLimiter);
  app.use("/c/", trackingLimiter);
  app.use("/u/", trackingLimiter);
  // Pretty/disguised open-pixel alias (/o/.../p.gif) shares the legacy open
  // handler — it MUST share its rate limiter too, otherwise default-ON pretty
  // mode moves every open hit onto an unbounded public path.
  app.use("/o/", trackingLimiter);

  const webhookLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: 60,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: "Too many webhook requests, please try again later" },
  });
  app.use("/api/webhooks/", webhookLimiter);

  // Legacy static serving — backward compat for old campaign image URLs
  app.use("/images", express.static(IMAGES_DIR));

  // Campaign image serving. Two paths resolve to the SAME on-disk files
  // (images/{campaignId}/{filename}); year/month are semantic only:
  //   • /campaigns/{year}/{month}/{campaignId}/{filename} — legacy, kept forever
  //     so already-sent emails keep loading.
  //   • /i/{year}/{month}/{campaignId}/{filename} — pretty/neutral path new sends
  //     emit when PRETTY_TRACKING_URLS != "false".
  const serveCampaignImage = (req: Request, res: Response) => {
    const { year, month, campaignId, filename } = req.params;
    // Validate all path segments to prevent directory traversal
    const segmentPattern = /^[a-zA-Z0-9_-]+$/;
    const filePattern = /^[a-zA-Z0-9._-]+$/;
    if (
      !segmentPattern.test(year) || !segmentPattern.test(month) ||
      !segmentPattern.test(campaignId) || !filePattern.test(filename)
    ) {
      return res.status(400).end();
    }
    const filePath = path.resolve(IMAGES_DIR, campaignId, filename);
    res.sendFile(filePath, (err) => {
      if (err && !res.headersSent) res.status(404).end();
    });
  };
  app.get("/campaigns/:year/:month/:campaignId/:filename", serveCampaignImage);
  app.get("/i/:year/:month/:campaignId/:filename", serveCampaignImage);
  
  cleanupOrphanedTempSessions();
  setInterval(cleanupOrphanedTempSessions, 60 * 60 * 1000);
  
  const helpers = { parsePagination, validateId, sanitizeCampaignHtml };
  registerHealthRoutes(app);
  registerNullsinkRoutes(app, helpers);
  registerSubscriberRoutes(app, helpers);
  registerSegmentRoutes(app, helpers);
  registerMtaRoutes(app, helpers);
  registerBrandRoutes(app);
  registerSmartSegmentRoutes(app);
  registerPreheaderSuggestionRoutes(app);
  registerCampaignMtaTransferRoutes(app);
  registerTrackingRoutes(app);
  registerWebhookRoutes(app);
  registerAnalyticsRoutes(app, helpers);
  registerAbTestingRoutes(app, helpers);
  registerWarmupRoutes(app, helpers);
  registerAutomationRoutes(app, helpers);
  registerAdvancedAnalyticsRoutes(app);
  registerCampaignRoutes(app, helpers, campaignLimiter);
  registerImportExportRoutes(app, helpers);
  registerAcquisitionPoolRoutes(app, helpers);
  registerDatabaseHealthRoutes(app);
  registerDataConsolidationRoutes(app);
  registerMailnjoyCleanupRoutes(app);
  registerPressureRoutes(app);
  register503AttributionRoutes(app);
  registerAdminPressureGuardLocksRoutes(app);
  registerAdminStuckCampaignsRoutes(app);
  registerPmtaRoutes(app);
  registerApiKeyRoutes(app);

  return httpServer;
}
