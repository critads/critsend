import { useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { apiRequest } from "@/lib/queryClient";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import { FlaskConical, Loader2, Sparkles } from "lucide-react";
import type {
  AcquisitionPoolSimulationResult,
  CampaignAcquisitionPoolSummary,
} from "@shared/acquisition-pool";

interface AcquisitionPoolPanelProps {
  enabled: boolean;
  percent: number;
  onEnabledChange: (enabled: boolean) => void;
  onPercentChange: (percent: number) => void;
  segmentIds: string[];
  excludeSegmentIds: string[];
  campaignId?: string;
  campaignName?: string;
  clickTag?: string | null;
  openTag?: string | null;
  unsubscribeTag?: string | null;
  disabled?: boolean;
}

export function AcquisitionPoolPanel({
  enabled,
  percent,
  onEnabledChange,
  onPercentChange,
  segmentIds = [],
  excludeSegmentIds = [],
  campaignId,
  campaignName,
  clickTag,
  openTag,
  unsubscribeTag,
  disabled = false,
}: AcquisitionPoolPanelProps) {
  const [simulation, setSimulation] = useState<AcquisitionPoolSimulationResult | null>(null);
  const [simError, setSimError] = useState<string | null>(null);

  const simulateMutation = useMutation({
    mutationFn: async () => {
      const res = await apiRequest("POST", "/api/acquisition-pool/simulate", {
        segmentIds,
        excludeSegmentIds,
        percent,
        campaignId,
        campaignName,
        clickTag: clickTag || null,
        openTag: openTag || null,
        unsubscribeTag: unsubscribeTag || null,
      });
      return (await res.json()) as AcquisitionPoolSimulationResult;
    },
    onSuccess: (data) => {
      setSimError(null);
      setSimulation(data);
    },
    onError: (err: any) => {
      setSimError(err?.message || "Impossible d'exécuter la simulation à blanc");
    },
  });

  const formatNum = (n: number) => n.toLocaleString("fr-FR");

  return (
    <div className="space-y-3 rounded-lg border p-4" data-testid="panel-acquisition-pool">
      <div className="flex items-center justify-between gap-4">
        <div className="space-y-1">
          <div className="flex items-center gap-2">
            <Sparkles className="h-4 w-4 text-primary" />
            <Label htmlFor="acquisition-pool-enabled" className="text-base">
              Ajouter le vivier d&apos;acquisition
            </Label>
          </div>
          <p className="text-xs text-muted-foreground">
            Injecte un pourcentage de contacts du vivier (1 % par défaut) sur cette campagne.
            Règles appliquées : max 2 envois / 7 j (72 h min), 1 envoi / marque, 10 essais (20 si ouvreur hors bots), fenêtre 120 j, qualification au clic uniquement.
          </p>
        </div>
        <Switch
          id="acquisition-pool-enabled"
          checked={enabled}
          disabled={disabled}
          onCheckedChange={onEnabledChange}
          data-testid="switch-acquisition-pool-enabled"
        />
      </div>

      {enabled && (
        <div className="space-y-3 pt-2 border-t">
          <div className="flex flex-wrap items-end gap-3">
            <div className="space-y-1">
              <Label htmlFor="acquisition-pool-percent" className="text-xs">
                Part du vivier (% de l&apos;audience principale)
              </Label>
              <div className="flex items-center gap-2">
                <Input
                  id="acquisition-pool-percent"
                  type="number"
                  min={0.1}
                  max={50}
                  step={0.5}
                  disabled={disabled}
                  value={percent}
                  onChange={(e) => {
                    const parsed = parseFloat(e.target.value);
                    if (Number.isFinite(parsed) && parsed > 0) {
                      onPercentChange(Math.min(50, Math.max(0.1, parsed)));
                    }
                  }}
                  className="w-28"
                  data-testid="input-acquisition-pool-percent"
                />
                <span className="text-sm text-muted-foreground">%</span>
              </div>
            </div>

            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={simulateMutation.isPending || segmentIds.length === 0}
              onClick={() => simulateMutation.mutate()}
              data-testid="button-simulate-acquisition-pool"
            >
              {simulateMutation.isPending ? (
                <Loader2 className="h-4 w-4 mr-1.5 animate-spin" />
              ) : (
                <FlaskConical className="h-4 w-4 mr-1.5" />
              )}
              Simuler la sélection à blanc
            </Button>
          </div>

          {segmentIds.length === 0 && (
            <p className="text-xs text-muted-foreground">
              Sélectionnez au moins un segment d&apos;audience pour lancer la simulation à blanc.
            </p>
          )}

          {simError && (
            <p className="text-xs text-destructive" data-testid="text-simulation-error">
              {simError}
            </p>
          )}

          {simulation && (
            <div className="rounded-md bg-muted/40 p-3 space-y-3 text-xs" data-testid="box-acquisition-pool-simulation">
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                <div>
                  <div className="text-muted-foreground">Audience principale</div>
                  <div className="font-mono font-semibold text-sm">{formatNum(simulation.mainAudienceCount)}</div>
                </div>
                <div>
                  <div className="text-muted-foreground">Cible ({simulation.percent} %)</div>
                  <div className="font-mono font-semibold text-sm">{formatNum(simulation.targetCount)}</div>
                </div>
                <div>
                  <div className="text-muted-foreground">Éligibles disponibles</div>
                  <div className="font-mono font-semibold text-sm">{formatNum(simulation.eligibleCount)}</div>
                </div>
                <div>
                  <div className="text-muted-foreground">Seront sélectionnés</div>
                  <div className="font-mono font-semibold text-sm text-primary">
                    {formatNum(simulation.selectedCount)}
                  </div>
                </div>
              </div>

              {simulation.bySource.length > 0 && (
                <div className="space-y-1">
                  <div className="font-medium text-muted-foreground">Répartition par source active</div>
                  <div className="flex flex-wrap gap-1.5">
                    {simulation.bySource.map((src) => (
                      <Badge key={src.sourceId} variant="secondary" className="font-mono">
                        {src.sourceName} : {formatNum(src.selectedCount)} / {formatNum(src.eligibleCount)}
                      </Badge>
                    ))}
                  </div>
                </div>
              )}

              <div className="space-y-1">
                <div className="font-medium text-muted-foreground">Contacts du vivier écartés (aucune réservation effectuée)</div>
                <div className="flex flex-wrap gap-2 text-muted-foreground">
                  <span>Source en pause : {formatNum(simulation.exclusionReasons.pausedSource)}</span>
                  <span>· Délai 72 h : {formatNum(simulation.exclusionReasons.cooldown72h)}</span>
                  <span>· Limite 2/7 j : {formatNum(simulation.exclusionReasons.weeklyCap2in7d)}</span>
                  <span>· Marque déjà envoyée : {formatNum(simulation.exclusionReasons.brandAlreadySent)}</span>
                  <span>· Essais épuisés : {formatNum(simulation.exclusionReasons.attemptsExhausted)}</span>
                  <span>· Fenêtre 120 j : {formatNum(simulation.exclusionReasons.window60dExpired)}</span>
                  <span>· Supprimés/BCK/DEL : {formatNum(simulation.exclusionReasons.suppressedOrBlocked)}</span>
                </div>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

export function CampaignAcquisitionPoolCard({ campaignId }: { campaignId: string }) {
  const { data } = useQuery<CampaignAcquisitionPoolSummary>({
    queryKey: ["/api/campaigns", campaignId, "acquisition-pool"],
    refetchInterval: 15_000,
  });

  if (!data || (!data.enabled && data.reservedCount === 0)) return null;

  const formatNum = (n: number) => n.toLocaleString("fr-FR");

  return (
    <Card data-testid="card-campaign-acquisition-pool">
      <CardHeader className="pb-3">
        <div className="flex items-center justify-between gap-2 flex-wrap">
          <div className="flex items-center gap-2">
            <Sparkles className="h-4 w-4 text-primary" />
            <CardTitle className="text-base">Vivier d&apos;acquisition</CardTitle>
          </div>
          <Badge variant="secondary" className="font-mono">
            {data.percent} % · {formatNum(data.reservedCount)} réservé{data.reservedCount > 1 ? "s" : ""}
          </Badge>
        </div>
        <CardDescription>
          Suivi des contacts du vivier injectés sur cette campagne (qualification au clic uniquement).
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-7 gap-3 text-sm">
          <div>
            <div className="text-xs text-muted-foreground">Envoyés</div>
            <div className="font-mono font-semibold">{formatNum(data.sentCount)}</div>
          </div>
          <div>
            <div className="text-xs text-muted-foreground">Ouvertures</div>
            <div className="font-mono font-semibold">{formatNum(data.opensCount)}</div>
          </div>
          <div>
            <div className="text-xs text-muted-foreground">Clics</div>
            <div className="font-mono font-semibold">{formatNum(data.clicksCount)}</div>
          </div>
          <div>
            <div className="text-xs text-muted-foreground">Qualifiés</div>
            <div className="font-mono font-semibold text-emerald-600 dark:text-emerald-400">
              {formatNum(data.qualifiedCount)}
            </div>
          </div>
          <div>
            <div className="text-xs text-muted-foreground">Désabonnés</div>
            <div className="font-mono font-semibold">{formatNum(data.unsubscribesCount)}</div>
          </div>
          <div>
            <div className="text-xs text-muted-foreground">Plaintes</div>
            <div className="font-mono font-semibold">{formatNum(data.complaintsCount)}</div>
          </div>
          <div>
            <div className="text-xs text-muted-foreground">Bounces</div>
            <div className="font-mono font-semibold">{formatNum(data.bouncesCount)}</div>
          </div>
        </div>

        {data.bySource.length > 0 && (
          <div className="pt-2 border-t flex flex-wrap gap-1.5">
            {data.bySource.map((src) => (
              <Badge key={src.sourceId} variant="outline" className="font-mono text-xs">
                {src.sourceName} : {formatNum(src.sentCount)}/{formatNum(src.reservedCount)} envoyés · {formatNum(src.clicksCount)} clics
              </Badge>
            ))}
          </div>
        )}
      </CardContent>
    </Card>
  );
}
