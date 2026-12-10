import * as fs from "fs";
import type { Express, Request, Response } from "express";
import { logger } from "../logger";
import { uploadToDisk, getUploadDirStatus, formatUploadDirError } from "../upload";
import {
  ACQUISITION_POOL_MEMBER_STATUSES,
  createAcquisitionPoolSourceSchema,
  simulateAcquisitionPoolSchema,
  updateAcquisitionPoolSourceStatusSchema,
  type AcquisitionPoolMemberStatus,
} from "@shared/acquisition-pool";
import { storage } from "../storage";
import {
  createAcquisitionPoolSource,
  getAcquisitionPoolOverview,
  getAcquisitionPoolSourceMembers,
  getAcquisitionPoolSourceSummary,
  importCsvFileToAcquisitionPoolSource,
  updateAcquisitionPoolSourceStatus,
} from "../services/acquisition-pool";
import {
  getCampaignAcquisitionPoolSummary,
  resolveCampaignBrandKey,
  simulateAcquisitionPoolSelection,
} from "../services/acquisition-pool-selector";

export function registerAcquisitionPoolRoutes(
  app: Express,
  helpers: { validateId: (id: string) => boolean },
): void {
  const { validateId } = helpers;

  app.get("/api/acquisition-pool/overview", async (_req: Request, res: Response) => {
    try {
      const overview = await getAcquisitionPoolOverview();
      res.json(overview);
    } catch (error) {
      logger.error("[ACQUISITION_POOL] Failed to fetch overview:", error);
      res.status(500).json({ error: "Impossible de charger le vivier d'acquisition" });
    }
  });

  app.post("/api/acquisition-pool/simulate", async (req: Request, res: Response) => {
    try {
      const parsed = simulateAcquisitionPoolSchema.safeParse(req.body);
      if (!parsed.success) {
        return res.status(400).json({
          error: parsed.error.issues[0]?.message || "Paramètres de simulation invalides",
        });
      }
      const { segmentIds, excludeSegmentIds, percent, campaignId, campaignName, clickTag, openTag, unsubscribeTag } = parsed.data;
      const mainAudienceCount = segmentIds.length > 0
        ? await storage.countSubscribersForSegments(segmentIds, excludeSegmentIds)
        : 0;
      const { brandKey } = resolveCampaignBrandKey({
        clickTag,
        openTag,
        unsubscribeTag,
        name: campaignName,
      });
      const simulation = await simulateAcquisitionPoolSelection({
        mainAudienceCount,
        percent,
        brandKey,
        campaignId: campaignId ?? null,
      });
      res.json(simulation);
    } catch (error) {
      logger.error("[ACQUISITION_POOL] Simulation failed:", error);
      res.status(500).json({ error: "Impossible d'exécuter la simulation du vivier" });
    }
  });

  app.get("/api/campaigns/:id/acquisition-pool", async (req: Request, res: Response) => {
    try {
      if (!validateId(req.params.id)) {
        return res.status(400).json({ error: "Identifiant de campagne invalide" });
      }
      const summary = await getCampaignAcquisitionPoolSummary(req.params.id);
      if (!summary) {
        return res.status(404).json({ error: "Campagne introuvable" });
      }
      res.json(summary);
    } catch (error) {
      logger.error("[ACQUISITION_POOL] Failed to fetch campaign summary:", error);
      res.status(500).json({ error: "Impossible de charger le résumé vivier de la campagne" });
    }
  });

  app.get("/api/acquisition-pool/sources/:id", async (req: Request, res: Response) => {
    try {
      if (!validateId(req.params.id)) {
        return res.status(400).json({ error: "Identifiant de source invalide" });
      }
      const source = await getAcquisitionPoolSourceSummary(req.params.id);
      if (!source) {
        return res.status(404).json({ error: "Source introuvable" });
      }
      const rawStatus = typeof req.query.status === "string" ? req.query.status : undefined;
      const status = rawStatus && (ACQUISITION_POOL_MEMBER_STATUSES as readonly string[]).includes(rawStatus)
        ? (rawStatus as AcquisitionPoolMemberStatus)
        : undefined;
      const limit = Math.min(Math.max(Number(req.query.limit) || 50, 1), 200);
      const offset = Math.max(Number(req.query.offset) || 0, 0);

      const { members, total } = await getAcquisitionPoolSourceMembers(req.params.id, {
        status,
        limit,
        offset,
      });

      res.json({ source, members, total, limit, offset });
    } catch (error) {
      logger.error("[ACQUISITION_POOL] Failed to fetch source detail:", error);
      res.status(500).json({ error: "Impossible de charger le détail de la source" });
    }
  });

  app.post("/api/acquisition-pool/sources", async (req: Request, res: Response) => {
    try {
      const parsed = createAcquisitionPoolSourceSchema.safeParse(req.body);
      if (!parsed.success) {
        return res.status(400).json({
          error: parsed.error.issues[0]?.message || "Paramètres invalides",
        });
      }
      const source = await createAcquisitionPoolSource({
        name: parsed.data.name,
        description: parsed.data.description ?? null,
      });
      res.status(201).json(source);
    } catch (error) {
      logger.error("[ACQUISITION_POOL] Failed to create source:", error);
      res.status(500).json({ error: "Impossible de créer la source" });
    }
  });

  app.patch("/api/acquisition-pool/sources/:id/status", async (req: Request, res: Response) => {
    try {
      if (!validateId(req.params.id)) {
        return res.status(400).json({ error: "Identifiant de source invalide" });
      }
      const parsed = updateAcquisitionPoolSourceStatusSchema.safeParse(req.body);
      if (!parsed.success) {
        return res.status(400).json({ error: "Statut invalide (active ou paused attendu)" });
      }
      const updated = await updateAcquisitionPoolSourceStatus(req.params.id, parsed.data.status);
      if (!updated) {
        return res.status(404).json({ error: "Source introuvable" });
      }
      res.json(updated);
    } catch (error) {
      logger.error("[ACQUISITION_POOL] Failed to update source status:", error);
      res.status(500).json({ error: "Impossible de mettre à jour le statut de la source" });
    }
  });

  app.post(
    "/api/acquisition-pool/import",
    (req, res, next) => {
      const status = getUploadDirStatus();
      if (!status.ready) {
        const failing = !status.uploads.ready ? status.uploads : status.chunks;
        logger.warn(formatUploadDirError(failing));
        res.setHeader("Retry-After", "300");
        return res.status(503).json({
          error: "Le dossier d'upload n'est pas disponible sur ce serveur.",
        });
      }
      next();
    },
    uploadToDisk.single("file"),
    async (req: Request, res: Response) => {
      const filePath = req.file?.path;
      try {
        if (!req.file || !filePath) {
          return res.status(400).json({ error: "Aucun fichier CSV fourni" });
        }

        const rawSourceId = typeof req.body.sourceId === "string" ? req.body.sourceId.trim() : "";
        let sourceId = rawSourceId;

        if (sourceId) {
          if (!validateId(sourceId)) {
            return res.status(400).json({ error: "Identifiant de source invalide" });
          }
          const existing = await getAcquisitionPoolSourceSummary(sourceId);
          if (!existing) {
            return res.status(404).json({ error: "Source introuvable" });
          }
        } else {
          const parsed = createAcquisitionPoolSourceSchema.safeParse({
            name: req.body.sourceName,
            description: req.body.description,
          });
          if (!parsed.success) {
            return res.status(400).json({
              error: parsed.error.issues[0]?.message || "Le nom de la source est requis",
            });
          }
          const created = await createAcquisitionPoolSource({
            name: parsed.data.name,
            description: parsed.data.description ?? null,
          });
          sourceId = created.id;
        }

        const result = await importCsvFileToAcquisitionPoolSource({
          sourceId,
          filePath,
        });

        res.status(200).json(result);
      } catch (error) {
        logger.error("[ACQUISITION_POOL] CSV import failed:", error);
        res.status(500).json({ error: "Échec de l'import dans le vivier d'acquisition" });
      } finally {
        if (filePath) {
          try {
            fs.unlinkSync(filePath);
          } catch {}
        }
      }
    },
  );
}
