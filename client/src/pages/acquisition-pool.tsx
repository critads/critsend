import { Component, useState, useRef, type ReactNode } from "react";
import { useQuery, useMutation } from "@tanstack/react-query";
import { apiRequest, fetchCsrfToken, invalidateCsrfToken, queryClient } from "@/lib/queryClient";
import { useToast } from "@/hooks/use-toast";
import type {
  AcquisitionPoolImportResult,
  AcquisitionPoolMemberRow,
  AcquisitionPoolMemberStatus,
  AcquisitionPoolOverview,
  AcquisitionPoolSourceSummary,
} from "@shared/acquisition-pool";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Skeleton } from "@/components/ui/skeleton";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Upload,
  Pause,
  Play,
  Users,
  Clock,
  CheckCircle2,
  Ban,
  AlertCircle,
  Eye,
  FileSpreadsheet,
  Loader2,
  ShieldCheck,
  RefreshCw,
} from "lucide-react";

const STATUS_LABELS: Record<AcquisitionPoolMemberStatus, string> = {
  pending: "En attente",
  active: "En cours",
  qualified: "Qualifié",
  exhausted: "Épuisé",
  excluded: "Exclu",
};

function formatDate(iso: string | null): string {
  if (!iso) return "—";
  try {
    return new Date(iso).toLocaleDateString("fr-FR", {
      day: "2-digit",
      month: "2-digit",
      year: "numeric",
    });
  } catch {
    return "—";
  }
}

function formatNumber(n: number | null | undefined): string {
  const num = Number(n ?? 0);
  return Number.isFinite(num) ? num.toLocaleString("fr-FR") : "0";
}

class AcquisitionPoolErrorBoundary extends Component<
  { children: ReactNode },
  { hasError: boolean; message: string }
> {
  constructor(props: { children: ReactNode }) {
    super(props);
    this.state = { hasError: false, message: "" };
  }

  static getDerivedStateFromError(error: Error) {
    return { hasError: true, message: error?.message || "Erreur d'affichage inattendue" };
  }

  render() {
    if (this.state.hasError) {
      return (
        <div className="p-6 max-w-xl mx-auto">
          <Card className="border-red-200 bg-red-50/70">
            <CardHeader>
              <CardTitle className="text-base text-red-800">
                Erreur d&apos;affichage du vivier d&apos;acquisition
              </CardTitle>
              <CardDescription className="text-red-700">
                {this.state.message}
              </CardDescription>
            </CardHeader>
            <CardContent>
              <Button
                variant="outline"
                size="sm"
                onClick={() => {
                  this.setState({ hasError: false, message: "" });
                  window.location.reload();
                }}
              >
                Recharger la page
              </Button>
            </CardContent>
          </Card>
        </div>
      );
    }
    return this.props.children;
  }
}

function MemberStatusBadge({ status }: { status: AcquisitionPoolMemberStatus }) {
  switch (status) {
    case "pending":
      return <Badge variant="secondary">En attente</Badge>;
    case "active":
      return <Badge className="bg-blue-600 text-white hover:bg-blue-600">En cours</Badge>;
    case "qualified":
      return <Badge className="bg-emerald-600 text-white hover:bg-emerald-600">Qualifié</Badge>;
    case "exhausted":
      return <Badge variant="outline" className="text-amber-700 border-amber-400">Épuisé</Badge>;
    case "excluded":
      return <Badge variant="destructive">Exclu</Badge>;
  }
}

function AcquisitionPoolContent() {
  const { toast } = useToast();
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const [importOpen, setImportOpen] = useState(false);
  const [importMode, setImportMode] = useState<"new" | "existing">("new");
  const [targetSourceId, setTargetSourceId] = useState<string>("");
  const [sourceName, setSourceName] = useState("");
  const [sourceDescription, setSourceDescription] = useState("");
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [isImporting, setIsImporting] = useState(false);
  const [lastImportResult, setLastImportResult] = useState<AcquisitionPoolImportResult | null>(null);

  const [detailSourceId, setDetailSourceId] = useState<string | null>(null);
  const [detailStatusFilter, setDetailStatusFilter] = useState<string>("all");

  const {
    data: overview,
    isLoading,
    isError,
    refetch,
  } = useQuery<AcquisitionPoolOverview>({
    queryKey: ["/api/acquisition-pool/overview"],
  });

  const { data: sourceDetail, isLoading: detailLoading } = useQuery<{
    source: AcquisitionPoolSourceSummary;
    members: AcquisitionPoolMemberRow[];
    total: number;
  }>({
    queryKey: ["/api/acquisition-pool/sources", detailSourceId, detailStatusFilter],
    enabled: Boolean(detailSourceId),
    queryFn: async () => {
      const qs = detailStatusFilter !== "all" ? `?status=${encodeURIComponent(detailStatusFilter)}&limit=50` : "?limit=50";
      const res = await fetch(`/api/acquisition-pool/sources/${detailSourceId}${qs}`, {
        credentials: "include",
      });
      if (!res.ok) throw new Error("Impossible de charger le détail");
      return res.json();
    },
  });

  const toggleStatusMutation = useMutation({
    mutationFn: async ({ id, status }: { id: string; status: "active" | "paused" }) => {
      const res = await apiRequest("PATCH", `/api/acquisition-pool/sources/${id}/status`, { status });
      return res.json();
    },
    onSuccess: (updated: AcquisitionPoolSourceSummary) => {
      queryClient.invalidateQueries({ queryKey: ["/api/acquisition-pool/overview"] });
      if (detailSourceId === updated.id) {
        queryClient.invalidateQueries({ queryKey: ["/api/acquisition-pool/sources", updated.id] });
      }
      toast({
        title: updated.status === "paused" ? "Source mise en pause" : "Source reprise",
        description:
          updated.status === "paused"
            ? `« ${updated.name} » est en pause manuelle.`
            : `« ${updated.name} » est de nouveau active.`,
      });
    },
    onError: (err: any) => {
      toast({
        title: "Erreur",
        description: err?.message || "Impossible de modifier le statut de la source.",
        variant: "destructive",
      });
    },
  });

  const openImportDialog = (existingSource?: AcquisitionPoolSourceSummary) => {
    setLastImportResult(null);
    setSelectedFile(null);
    if (fileInputRef.current) fileInputRef.current.value = "";
    if (existingSource) {
      setImportMode("existing");
      setTargetSourceId(existingSource.id);
      setSourceName("");
      setSourceDescription("");
    } else {
      setImportMode("new");
      setTargetSourceId("");
      setSourceName("");
      setSourceDescription("");
    }
    setImportOpen(true);
  };

  const handleImportSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedFile) {
      toast({ title: "Fichier requis", description: "Sélectionne un fichier CSV ou TXT.", variant: "destructive" });
      return;
    }
    if (importMode === "new" && !sourceName.trim()) {
      toast({ title: "Nom requis", description: "Indique un nom pour cette source.", variant: "destructive" });
      return;
    }
    if (importMode === "existing" && !targetSourceId) {
      toast({ title: "Source requise", description: "Sélectionne une source existante.", variant: "destructive" });
      return;
    }

    setIsImporting(true);
    try {
      const sendImport = async (token: string) => {
        const formData = new FormData();
        formData.append("file", selectedFile);
        if (importMode === "existing") {
          formData.append("sourceId", targetSourceId);
        } else {
          formData.append("sourceName", sourceName.trim());
          if (sourceDescription.trim()) {
            formData.append("description", sourceDescription.trim());
          }
        }
        return fetch("/api/acquisition-pool/import", {
          method: "POST",
          credentials: "include",
          headers: { "x-csrf-token": token },
          body: formData,
        });
      };

      let csrfToken = await fetchCsrfToken();
      let res = await sendImport(csrfToken);

      if (res.status === 403) {
        const text = await res.text().catch(() => "");
        if (text.toLowerCase().includes("csrf")) {
          invalidateCsrfToken();
          csrfToken = await fetchCsrfToken();
          res = await sendImport(csrfToken);
        } else {
          throw new Error(text || "Accès refusé (403)");
        }
      }

      const rawText = await res.text().catch(() => "");
      let payload: any = null;
      try {
        payload = rawText ? JSON.parse(rawText) : null;
      } catch {
        payload = null;
      }

      if (!res.ok) {
        throw new Error(
          payload?.error ||
            (res.status === 408 || res.status === 504
              ? "L'import a pris trop de temps (timeout). Vérifie la liste des sources après actualisation."
              : `Échec de l'import (HTTP ${res.status})`),
        );
      }

      if (!payload || !payload.source || typeof payload.addedCount !== "number") {
        throw new Error("Réponse inattendue du serveur après l'upload. Actualise la page pour vérifier si la source a été créée.");
      }

      const result = payload as AcquisitionPoolImportResult;
      setLastImportResult(result);
      queryClient.invalidateQueries({ queryKey: ["/api/acquisition-pool/overview"] });
      toast({
        title: "Import terminé",
        description: `${formatNumber(result.addedCount)} nouveau(x) contact(s) ajouté(s) au vivier, ${formatNumber(result.skippedExistingCount)} déjà connu(s) ignoré(s).`,
      });
    } catch (err: any) {
      toast({
        title: "Erreur d'import",
        description: err?.message || "Impossible d'importer le fichier.",
        variant: "destructive",
      });
    } finally {
      setIsImporting(false);
    }
  };

  const totals = overview?.totals;
  const sources = overview?.sources ?? [];

  return (
    <div className="space-y-6 p-4 md:p-6" data-testid="page-acquisition-pool">
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold tracking-tight text-stone-900 dark:text-stone-100">
            Vivier d'acquisition
          </h1>
          <p className="text-sm text-muted-foreground mt-1">
            Collectes non segmentées isolées de la base principale jusqu'à qualification par clic.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <Button
            variant="outline"
            size="sm"
            onClick={() => refetch()}
            data-testid="button-refresh-pool"
          >
            <RefreshCw className="h-4 w-4 mr-1.5" />
            Actualiser
          </Button>
          <Button
            onClick={() => openImportDialog()}
            data-testid="button-open-pool-import"
          >
            <Upload className="h-4 w-4 mr-2" />
            Importer un CSV
          </Button>
        </div>
      </div>

      {/* Rules banner */}
      <Card className="bg-white/80 dark:bg-zinc-900/80 border-stone-200/80">
        <CardContent className="py-3.5 px-4 flex flex-wrap items-center gap-x-6 gap-y-2 text-xs text-stone-700 dark:text-stone-300">
          <span className="inline-flex items-center gap-1.5 font-medium text-stone-900 dark:text-stone-100">
            <ShieldCheck className="h-4 w-4 text-emerald-600" />
            Isolation active sur tous les segments ordinaires
          </span>
          <span>Part par défaut : 1 % / campagne</span>
          <span>Cadence : max 2 / 7 j (écart min 72 h)</span>
          <span>Tentatives : 10 (non-ouvreur) ou 20 (ouvreur hors bots)</span>
          <span>Fenêtre : 120 j au 1er envoi</span>
          <span>Max 1 envoi / marque</span>
        </CardContent>
      </Card>

      {/* KPI cards */}
      {isLoading ? (
        <div className="grid grid-cols-2 md:grid-cols-5 gap-4">
          {Array.from({ length: 5 }).map((_, i) => (
            <Skeleton key={i} className="h-24 rounded-xl" />
          ))}
        </div>
      ) : isError ? (
        <Card className="border-red-200 bg-red-50/60">
          <CardContent className="py-6 text-center text-sm text-red-700">
            Impossible de charger les données du vivier d'acquisition.
          </CardContent>
        </Card>
      ) : (
        <div className="grid grid-cols-2 md:grid-cols-5 gap-4">
          <Card className="bg-white/90 dark:bg-zinc-900/90" data-testid="kpi-pending">
            <CardHeader className="pb-1 pt-4 px-4">
              <CardDescription className="flex items-center gap-1.5 text-xs">
                <Clock className="h-3.5 w-3.5 text-stone-500" />
                En attente
              </CardDescription>
            </CardHeader>
            <CardContent className="px-4 pb-4">
              <div className="text-2xl font-bold font-mono">{formatNumber(totals?.pending ?? 0)}</div>
              <div className="text-[11px] text-muted-foreground">Jamais encore contactés</div>
            </CardContent>
          </Card>

          <Card className="bg-white/90 dark:bg-zinc-900/90" data-testid="kpi-active">
            <CardHeader className="pb-1 pt-4 px-4">
              <CardDescription className="flex items-center gap-1.5 text-xs">
                <Users className="h-3.5 w-3.5 text-blue-600" />
                En qualification
              </CardDescription>
            </CardHeader>
            <CardContent className="px-4 pb-4">
              <div className="text-2xl font-bold font-mono text-blue-700 dark:text-blue-400">
                {formatNumber(totals?.active ?? 0)}
              </div>
              <div className="text-[11px] text-muted-foreground">Dans la fenêtre de 120 j</div>
            </CardContent>
          </Card>

          <Card className="bg-white/90 dark:bg-zinc-900/90" data-testid="kpi-qualified">
            <CardHeader className="pb-1 pt-4 px-4">
              <CardDescription className="flex items-center gap-1.5 text-xs">
                <CheckCircle2 className="h-3.5 w-3.5 text-emerald-600" />
                Qualifiés
              </CardDescription>
            </CardHeader>
            <CardContent className="px-4 pb-4">
              <div className="text-2xl font-bold font-mono text-emerald-700 dark:text-emerald-400">
                {formatNumber(totals?.qualified ?? 0)}
              </div>
              <div className="text-[11px] text-muted-foreground">Passés en base générale</div>
            </CardContent>
          </Card>

          <Card className="bg-white/90 dark:bg-zinc-900/90" data-testid="kpi-exhausted">
            <CardHeader className="pb-1 pt-4 px-4">
              <CardDescription className="flex items-center gap-1.5 text-xs">
                <AlertCircle className="h-3.5 w-3.5 text-amber-600" />
                Épuisés
              </CardDescription>
            </CardHeader>
            <CardContent className="px-4 pb-4">
              <div className="text-2xl font-bold font-mono text-amber-700 dark:text-amber-400">
                {formatNumber(totals?.exhausted ?? 0)}
              </div>
              <div className="text-[11px] text-muted-foreground">Non qualifiés (isolés)</div>
            </CardContent>
          </Card>

          <Card className="bg-white/90 dark:bg-zinc-900/90" data-testid="kpi-excluded">
            <CardHeader className="pb-1 pt-4 px-4">
              <CardDescription className="flex items-center gap-1.5 text-xs">
                <Ban className="h-3.5 w-3.5 text-red-600" />
                Exclus
              </CardDescription>
            </CardHeader>
            <CardContent className="px-4 pb-4">
              <div className="text-2xl font-bold font-mono text-red-700 dark:text-red-400">
                {formatNumber(totals?.excluded ?? 0)}
              </div>
              <div className="text-[11px] text-muted-foreground">Désabo, plaintes, bounces, DEL</div>
            </CardContent>
          </Card>
        </div>
      )}

      {/* Sources table */}
      <Card className="bg-white/95 dark:bg-zinc-900/95">
        <CardHeader className="flex flex-row items-center justify-between gap-4">
          <div>
            <CardTitle className="text-base">Sources et lots d'import</CardTitle>
            <CardDescription>
              Suivi par collecte. La mise en pause est uniquement manuelle.
            </CardDescription>
          </div>
          {totals && (
            <div className="text-xs text-muted-foreground">
              {formatNumber(totals.activeSources)} active(s) · {formatNumber(totals.pausedSources)} en pause
            </div>
          )}
        </CardHeader>
        <CardContent>
          {isLoading ? (
            <div className="space-y-2">
              <Skeleton className="h-10 w-full" />
              <Skeleton className="h-10 w-full" />
            </div>
          ) : sources.length === 0 ? (
            <div className="py-12 text-center space-y-3" data-testid="empty-pool-sources">
              <FileSpreadsheet className="h-10 w-10 mx-auto text-stone-400" />
              <div className="text-sm font-medium text-stone-800 dark:text-stone-200">
                Aucune source importée dans le vivier
              </div>
              <p className="text-xs text-muted-foreground max-w-md mx-auto">
                Importe ton premier fichier CSV de collecte (co-enregistrement, concours). Les adresses déjà présentes dans ta base ou déjà exclues seront automatiquement ignorées sans être modifiées.
              </p>
              <Button size="sm" onClick={() => openImportDialog()}>
                <Upload className="h-4 w-4 mr-2" />
                Importer une première source
              </Button>
            </div>
          ) : (
            <div className="overflow-x-auto">
              <Table data-testid="table-pool-sources">
                <TableHeader>
                  <TableRow>
                    <TableHead>Source / Lot</TableHead>
                    <TableHead>Statut</TableHead>
                    <TableHead className="text-right">Importés</TableHead>
                    <TableHead className="text-right">Restants</TableHead>
                    <TableHead className="text-right">Envois</TableHead>
                    <TableHead className="text-right">Ouvertures</TableHead>
                    <TableHead className="text-right">Clics / Qualifiés</TableHead>
                    <TableHead className="text-right">Désabo</TableHead>
                    <TableHead className="text-right">Plaintes</TableHead>
                    <TableHead className="text-right">Bounces</TableHead>
                    <TableHead className="text-right">Actions</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {sources.map((src) => {
                    const isPaused = src.status === "paused";
                    return (
                      <TableRow key={src.id} data-testid={`row-source-${src.id}`}>
                        <TableCell>
                          <div className="font-medium text-stone-900 dark:text-stone-100">
                            {src.name}
                          </div>
                          <div className="text-xs text-muted-foreground">
                            Créé le {formatDate(src.createdAt)}
                            {src.skippedExistingCount > 0 && (
                              <> · {formatNumber(src.skippedExistingCount)} déjà connu(s) ignoré(s)</>
                            )}
                          </div>
                        </TableCell>
                        <TableCell>
                          {isPaused ? (
                            <Badge variant="outline" className="text-amber-700 border-amber-400">
                              En pause
                            </Badge>
                          ) : (
                            <Badge className="bg-emerald-600 text-white hover:bg-emerald-600">
                              Actif
                            </Badge>
                          )}
                        </TableCell>
                        <TableCell className="text-right font-mono text-sm">
                          {formatNumber(src.addedCount)}
                        </TableCell>
                        <TableCell className="text-right font-mono text-sm font-medium">
                          {formatNumber(src.remainingCount)}
                        </TableCell>
                        <TableCell className="text-right font-mono text-sm">
                          {formatNumber(src.sendsCount)}
                        </TableCell>
                        <TableCell className="text-right font-mono text-sm">
                          {formatNumber(src.opensCount)}
                        </TableCell>
                        <TableCell className="text-right font-mono text-sm text-emerald-700 dark:text-emerald-400">
                          {formatNumber(src.clicksCount)} / {formatNumber(src.qualifiedCount)}
                        </TableCell>
                        <TableCell className="text-right font-mono text-sm">
                          {formatNumber(src.unsubscribesCount)}
                        </TableCell>
                        <TableCell className="text-right font-mono text-sm">
                          {formatNumber(src.complaintsCount)}
                        </TableCell>
                        <TableCell className="text-right font-mono text-sm">
                          {formatNumber(src.bouncesCount)}
                        </TableCell>
                        <TableCell className="text-right">
                          <div className="inline-flex items-center gap-1.5 justify-end">
                            <Button
                              variant="ghost"
                              size="sm"
                              onClick={() => {
                                setDetailStatusFilter("all");
                                setDetailSourceId(src.id);
                              }}
                              title="Voir les contacts"
                              data-testid={`button-view-source-${src.id}`}
                            >
                              <Eye className="h-4 w-4" />
                            </Button>
                            <Button
                              variant="ghost"
                              size="sm"
                              onClick={() => openImportDialog(src)}
                              title="Ajouter un CSV à cette source"
                              data-testid={`button-import-source-${src.id}`}
                            >
                              <Upload className="h-4 w-4" />
                            </Button>
                            <Button
                              variant="outline"
                              size="sm"
                              disabled={toggleStatusMutation.isPending}
                              onClick={() =>
                                toggleStatusMutation.mutate({
                                  id: src.id,
                                  status: isPaused ? "active" : "paused",
                                })
                              }
                              data-testid={`button-toggle-source-${src.id}`}
                            >
                              {isPaused ? (
                                <>
                                  <Play className="h-3.5 w-3.5 mr-1" />
                                  Reprendre
                                </>
                              ) : (
                                <>
                                  <Pause className="h-3.5 w-3.5 mr-1" />
                                  Pause
                                </>
                              )}
                            </Button>
                          </div>
                        </TableCell>
                      </TableRow>
                    );
                  })}
                </TableBody>
              </Table>
            </div>
          )}
        </CardContent>
      </Card>

      {/* Import Dialog */}
      <Dialog open={importOpen} onOpenChange={setImportOpen}>
        <DialogContent className="sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>Importer des contacts dans le vivier</DialogTitle>
            <DialogDescription>
              Seules les adresses absentes de la base générale et du vivier sont ajoutées. Les contacts déjà connus, désabonnés, en plainte ou marqués DEL ne sont jamais modifiés ni réinitialisés.
            </DialogDescription>
          </DialogHeader>

          <form onSubmit={handleImportSubmit} className="space-y-4">
            {sources.length > 0 && (
              <div className="flex gap-2">
                <Button
                  type="button"
                  variant={importMode === "new" ? "default" : "outline"}
                  size="sm"
                  onClick={() => setImportMode("new")}
                >
                  Nouvelle source
                </Button>
                <Button
                  type="button"
                  variant={importMode === "existing" ? "default" : "outline"}
                  size="sm"
                  onClick={() => {
                    setImportMode("existing");
                    if (!targetSourceId && sources[0]) setTargetSourceId(sources[0].id);
                  }}
                >
                  Source existante
                </Button>
              </div>
            )}

            {importMode === "new" ? (
              <>
                <div className="space-y-1.5">
                  <Label htmlFor="pool-source-name">Nom de la source / collecte</Label>
                  <Input
                    id="pool-source-name"
                    placeholder="Ex : Co-reg Décembre 2026"
                    value={sourceName}
                    onChange={(e) => setSourceName(e.target.value)}
                    disabled={isImporting}
                    required
                    data-testid="input-source-name"
                  />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="pool-source-desc">Note (optionnel)</Label>
                  <Textarea
                    id="pool-source-desc"
                    placeholder="Origine, partenaire, contexte de collecte..."
                    value={sourceDescription}
                    onChange={(e) => setSourceDescription(e.target.value)}
                    disabled={isImporting}
                    rows={2}
                  />
                </div>
              </>
            ) : (
              <div className="space-y-1.5">
                <Label>Source cible</Label>
                <Select value={targetSourceId} onValueChange={setTargetSourceId} disabled={isImporting}>
                  <SelectTrigger>
                    <SelectValue placeholder="Choisir une source" />
                  </SelectTrigger>
                  <SelectContent>
                    {sources.map((s) => (
                      <SelectItem key={s.id} value={s.id}>
                        {s.name}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            )}

            <div className="space-y-1.5">
              <Label htmlFor="pool-csv-file">Fichier CSV ou TXT (une adresse par ligne ou colonne email)</Label>
              <Input
                ref={fileInputRef}
                id="pool-csv-file"
                type="file"
                accept=".csv,.txt,text/csv,text/plain"
                disabled={isImporting}
                onChange={(e) => setSelectedFile(e.target.files?.[0] ?? null)}
                data-testid="input-pool-file"
              />
            </div>

            {lastImportResult && (
              <div
                className="rounded-lg border border-emerald-200 bg-emerald-50/70 p-3 text-xs space-y-1 text-emerald-900"
                data-testid="pool-import-summary"
              >
                <div className="font-semibold">Résultat de l'import — {lastImportResult.source?.name ?? "Source"}</div>
                <div>Lignes lues : {formatNumber(lastImportResult.totalRowsRead)}</div>
                <div>Ajoutés au vivier : {formatNumber(lastImportResult.addedCount)}</div>
                <div>Ignorés (déjà connus dans la base ou le vivier) : {formatNumber(lastImportResult.skippedExistingCount)}</div>
                <div>Doublons dans le fichier : {formatNumber(lastImportResult.skippedDuplicateInFileCount)}</div>
                <div>Emails invalides : {formatNumber(lastImportResult.skippedInvalidCount)}</div>
              </div>
            )}

            <DialogFooter>
              <Button
                type="button"
                variant="outline"
                onClick={() => setImportOpen(false)}
                disabled={isImporting}
              >
                Fermer
              </Button>
              <Button type="submit" disabled={isImporting || !selectedFile} data-testid="button-submit-pool-import">
                {isImporting ? (
                  <>
                    <Loader2 className="h-4 w-4 mr-2 animate-spin" />
                    Import en cours...
                  </>
                ) : (
                  <>
                    <Upload className="h-4 w-4 mr-2" />
                    Lancer l'import
                  </>
                )}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* Source Detail Dialog */}
      <Dialog open={Boolean(detailSourceId)} onOpenChange={(open) => !open && setDetailSourceId(null)}>
        <DialogContent className="sm:max-w-3xl max-h-[85vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>{sourceDetail?.source.name ?? "Détail de la source"}</DialogTitle>
            <DialogDescription>
              {sourceDetail?.source.description || "Aperçu des contacts rattachés à cette collecte."}
            </DialogDescription>
          </DialogHeader>

          <div className="flex items-center justify-between gap-3">
            <div className="text-xs text-muted-foreground">
              {sourceDetail ? `${formatNumber(sourceDetail.total)} contact(s) affiché(s) (50 max par page)` : ""}
            </div>
            <Select value={detailStatusFilter} onValueChange={setDetailStatusFilter}>
              <SelectTrigger className="w-44">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">Tous les statuts</SelectItem>
                {(Object.keys(STATUS_LABELS) as AcquisitionPoolMemberStatus[]).map((st) => (
                  <SelectItem key={st} value={st}>
                    {STATUS_LABELS[st]}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>

          {detailLoading ? (
            <div className="space-y-2 py-4">
              <Skeleton className="h-8 w-full" />
              <Skeleton className="h-8 w-full" />
              <Skeleton className="h-8 w-full" />
            </div>
          ) : !sourceDetail || sourceDetail.members.length === 0 ? (
            <div className="py-8 text-center text-sm text-muted-foreground">
              Aucun contact pour ce filtre.
            </div>
          ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Email</TableHead>
                  <TableHead>Statut</TableHead>
                  <TableHead className="text-right">Envois</TableHead>
                  <TableHead>Ouvreur</TableHead>
                  <TableHead>1er envoi</TableHead>
                  <TableHead>Sortie / Marque</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {sourceDetail.members.map((m) => (
                  <TableRow key={m.subscriberId}>
                    <TableCell className="font-mono text-xs">{m.email}</TableCell>
                    <TableCell>
                      <MemberStatusBadge status={m.status} />
                    </TableCell>
                    <TableCell className="text-right font-mono text-xs">{m.sendsCount}</TableCell>
                    <TableCell className="text-xs">{m.isOpener ? "Oui (cap 10)" : "Non (cap 5)"}</TableCell>
                    <TableCell className="text-xs">{formatDate(m.firstSentAt)}</TableCell>
                    <TableCell className="text-xs text-muted-foreground">
                      {m.qualifiedBrandRef || m.exitReason || "—"}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )}
        </DialogContent>
      </Dialog>
    </div>
  );
}

export default function AcquisitionPoolPage() {
  return (
    <AcquisitionPoolErrorBoundary>
      <AcquisitionPoolContent />
    </AcquisitionPoolErrorBoundary>
  );
}
