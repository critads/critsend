/**
 * Quarterly Mailnjoy inactive-subscriber cleanup routes.
 *
 *   GET  /api/mailnjoy-cleanup/status      config, active/resumable/last run, next scheduled date, credits, canManage
 *   GET  /api/mailnjoy-cleanup/estimate    counts eligible 90-day non-openers (Orange/Wanadoo vs other domains)
 *   GET  /api/mailnjoy-cleanup/runs?limit  run history (newest first)
 *   POST /api/mailnjoy-cleanup/run         starts a new quarterly pass (admin-only)
 *   POST /api/mailnjoy-cleanup/resume      resumes a paused/interrupted run at its exact cursor (admin-only)
 *   POST /api/mailnjoy-cleanup/pause       pauses the running pass cleanly at the next batch (admin-only)
 *   POST /api/mailnjoy-cleanup/cancel      cancels an active/paused run (admin-only)
 *   POST /api/mailnjoy-cleanup/test-email  verifies a single email against Mailnjoy without mutating DB (admin-only)
 */
import type { Express, Request, Response } from "express";
import { z } from "zod";
import { logger } from "../logger";
import { storage } from "../storage";
import { isDataConsolidationAdmin } from "./data-consolidation";
import { getMailnjoyCleanupService } from "../services/mailnjoy-cleanup";
import { checkEmailWithMailnjoy, fetchMailnjoyCredits } from "../services/mailnjoy-client";

async function requireAdmin(req: Request, res: Response): Promise<boolean> {
  const uid = req.session?.userId as string | undefined;
  if (!uid) {
    res.status(401).json({ error: "Unauthorized" });
    return false;
  }
  if (await isDataConsolidationAdmin(uid)) return true;
  res.status(403).json({ error: "Forbidden — admin required to manage Mailnjoy cleanup" });
  return false;
}

async function resolveOperator(req: Request): Promise<string | undefined> {
  const userId = req.session?.userId;
  if (!userId) return undefined;
  try {
    const user = await storage.getUserById(userId);
    return typeof user?.username === "string" && user.username ? user.username : String(userId);
  } catch {
    return String(userId);
  }
}

const testEmailSchema = z.object({
  email: z.string().trim().email("Adresse email invalide"),
});

const settingsSchema = z.object({
  apiId: z.string().trim().max(255).optional(),
  apiSecret: z.string().trim().max(512).optional(),
  apiVersion: z.enum(["v1", "v2"]).optional(),
  apiUrl: z.string().trim().max(500).optional(),
});

export function registerMailnjoyCleanupRoutes(app: Express): void {
  app.get("/api/mailnjoy-cleanup/status", async (req: Request, res: Response) => {
    try {
      const uid = req.session?.userId as string | undefined;
      const service = getMailnjoyCleanupService();
      const [status, canManage, effective] = await Promise.all([
        service.getStatus(),
        uid ? isDataConsolidationAdmin(uid) : Promise.resolve(false),
        service.resolveEffectiveConfig(),
      ]);
      const credits = effective.config.configured
        ? await fetchMailnjoyCredits(effective.config)
        : { available: null };
      res.json({ ...status, credits: credits.available, canManage });
    } catch (err: any) {
      logger.error(`[MAILNJOY_CLEANUP] status failed: ${err?.message || err}`);
      res.status(500).json({ error: "Impossible de charger le statut du nettoyage Mailnjoy" });
    }
  });

  app.put("/api/mailnjoy-cleanup/settings", async (req: Request, res: Response) => {
    if (!(await requireAdmin(req, res))) return;
    const parsed = settingsSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return res.status(400).json({ error: parsed.error.issues[0]?.message || "Paramètres invalides" });
    }
    try {
      const service = getMailnjoyCleanupService();
      await service.saveSettings({
        ...parsed.data,
        updatedBy: await resolveOperator(req),
      });
      const status = await service.getStatus();
      res.json(status);
    } catch (err: any) {
      logger.warn(`[MAILNJOY_CLEANUP] save settings failed: ${err?.message || err}`);
      res.status(400).json({ error: err?.message || "Impossible d'enregistrer les identifiants Mailnjoy" });
    }
  });

  app.get("/api/mailnjoy-cleanup/estimate", async (_req: Request, res: Response) => {
    try {
      const estimate = await getMailnjoyCleanupService().getEligibleEstimate();
      res.json(estimate);
    } catch (err: any) {
      logger.error(`[MAILNJOY_CLEANUP] estimate failed: ${err?.message || err}`);
      res.status(500).json({ error: "Impossible d'estimer le volume de contacts éligibles" });
    }
  });

  app.get("/api/mailnjoy-cleanup/runs", async (req: Request, res: Response) => {
    try {
      const limit = Math.min(Math.max(parseInt(String(req.query.limit ?? ""), 10) || 20, 1), 100);
      res.json(await getMailnjoyCleanupService().listRuns(limit));
    } catch (err: any) {
      logger.error(`[MAILNJOY_CLEANUP] runs failed: ${err?.message || err}`);
      res.status(500).json({ error: "Impossible de charger l'historique des nettoyages Mailnjoy" });
    }
  });

  app.post("/api/mailnjoy-cleanup/run", async (req: Request, res: Response) => {
    if (!(await requireAdmin(req, res))) return;
    try {
      const result = await getMailnjoyCleanupService().startRun({
        triggeredBy: await resolveOperator(req),
      });
      if (!result.started) {
        if (result.reason === "not_configured") {
          return res.status(503).json({
            error: "Mailnjoy n'est pas configuré sur ce serveur (définis MAILNJOY_API_ID et MAILNJOY_API_SECRET dans .env).",
          });
        }
        return res.status(409).json({
          error: "Un nettoyage Mailnjoy est déjà en cours.",
          run: result.run,
        });
      }
      res.status(202).json(result.run);
    } catch (err: any) {
      logger.error(`[MAILNJOY_CLEANUP] start failed: ${err?.message || err}`);
      res.status(500).json({ error: "Impossible de démarrer le nettoyage Mailnjoy" });
    }
  });

  app.post("/api/mailnjoy-cleanup/resume", async (req: Request, res: Response) => {
    if (!(await requireAdmin(req, res))) return;
    try {
      const runId = typeof req.body?.runId === "string" && req.body.runId.trim() ? req.body.runId.trim() : undefined;
      const result = await getMailnjoyCleanupService().resumeRun({
        runId,
        triggeredBy: await resolveOperator(req),
      });
      if (!result.started) {
        if (result.reason === "not_configured") {
          return res.status(503).json({ error: "Mailnjoy n'est pas configuré sur ce serveur." });
        }
        if (result.reason === "already_running") {
          return res.status(409).json({ error: "Un nettoyage Mailnjoy est déjà en cours.", run: result.run });
        }
        return res.status(404).json({ error: "Aucun nettoyage en pause ou interrompu à reprendre." });
      }
      res.status(202).json(result.run);
    } catch (err: any) {
      logger.error(`[MAILNJOY_CLEANUP] resume failed: ${err?.message || err}`);
      res.status(500).json({ error: "Impossible de reprendre le nettoyage Mailnjoy" });
    }
  });

  app.post("/api/mailnjoy-cleanup/pause", async (req: Request, res: Response) => {
    if (!(await requireAdmin(req, res))) return;
    try {
      const runId = typeof req.body?.runId === "string" ? req.body.runId.trim() : undefined;
      const run = await getMailnjoyCleanupService().requestPause(runId);
      if (!run) return res.status(404).json({ error: "Aucun nettoyage en cours à mettre en pause." });
      res.json(run);
    } catch (err: any) {
      logger.error(`[MAILNJOY_CLEANUP] pause failed: ${err?.message || err}`);
      res.status(500).json({ error: "Impossible de mettre en pause le nettoyage Mailnjoy" });
    }
  });

  app.post("/api/mailnjoy-cleanup/cancel", async (req: Request, res: Response) => {
    if (!(await requireAdmin(req, res))) return;
    try {
      const runId = typeof req.body?.runId === "string" ? req.body.runId.trim() : undefined;
      const run = await getMailnjoyCleanupService().requestCancel(runId);
      if (!run) return res.status(404).json({ error: "Aucun nettoyage actif à arrêter." });
      res.json(run);
    } catch (err: any) {
      logger.error(`[MAILNJOY_CLEANUP] cancel failed: ${err?.message || err}`);
      res.status(500).json({ error: "Impossible d'arrêter le nettoyage Mailnjoy" });
    }
  });

  app.post("/api/mailnjoy-cleanup/test-email", async (req: Request, res: Response) => {
    if (!(await requireAdmin(req, res))) return;
    const parsed = testEmailSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return res.status(400).json({ error: parsed.error.issues[0]?.message || "Adresse email invalide" });
    }
    try {
      const { config } = await getMailnjoyCleanupService().resolveEffectiveConfig();
      const result = await checkEmailWithMailnjoy(parsed.data.email, config);
      res.json(result);
    } catch (err: any) {
      logger.warn(`[MAILNJOY_CLEANUP] test-email failed for ${parsed.data.email}: ${err?.message || err}`);
      res.status(502).json({ error: err?.message || "Erreur lors de l'appel à Mailnjoy" });
    }
  });
}
