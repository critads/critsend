import { useState, useEffect } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { apiRequest, queryClient } from "@/lib/queryClient";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { useToast } from "@/hooks/use-toast";
import {
  AlertTriangle,
  CheckCircle2,
  FlaskConical,
  KeyRound,
  Loader2,
  Pause,
  Play,
  RefreshCw,
  RotateCcw,
  Save,
  ShieldCheck,
  Square,
} from "lucide-react";

interface MailnjoyCleanupCounters {
  checkedCount: number;
  validCount: number;
  hardBounceCount: number;
  spamtrapCount: number;
  delAddedCount: number;
  riskyCount: number;
  unknownCount: number;
  errorCount: number;
  orangeCheckedCount: number;
  orangeDelAddedCount: number;
}

interface MailnjoyCleanupRun {
  id: string;
  status: "running" | "paused" | "completed" | "cancelled" | "failed" | "interrupted";
  triggeredBy: string | null;
  phase: "orange_wanadoo" | "other_domains" | "done";
  cursorId: string;
  inactiveCutoffAt: string;
  startedAt: string;
  completedAt: string | null;
  heartbeatAt: string | null;
  pauseRequested: boolean;
  cancelRequested: boolean;
  counters: MailnjoyCleanupCounters;
  lastError: string | null;
}

interface MailnjoyStatusResponse {
  configured: boolean;
  configSource: "db" | "env" | "none";
  apiVersion: "v1" | "v2";
  apiUrl: string;
  apiIdMasked: string | null;
  hasApiSecret: boolean;
  settingsUpdatedAt: string | null;
  settingsUpdatedBy: string | null;
  autoEnabled: boolean;
  intervalDays: number;
  inactiveDays: number;
  concurrency: number;
  batchSize: number;
  credits: number | null;
  canManage: boolean;
  current: MailnjoyCleanupRun | null;
  resumable: MailnjoyCleanupRun | null;
  lastCompleted: MailnjoyCleanupRun | null;
  nextScheduledAt: string | null;
}

interface EstimateResponse {
  orangeWanadoo: number;
  otherDomains: number;
  total: number;
}

interface TestEmailResponse {
  email: string;
  verdict: "valid" | "hard_bounce" | "spamtrap" | "risky" | "unknown";
  shouldAddDel: boolean;
  rawStatus: string | null;
  rawCategory: string | null;
  isSpamtrap: boolean;
}

const fmtNum = (n: number | null | undefined) =>
  typeof n === "number" && Number.isFinite(n) ? n.toLocaleString("fr-FR") : "—";

const fmtDate = (iso: string | null | undefined) => {
  if (!iso) return "—";
  const d = new Date(iso);
  return Number.isNaN(d.getTime())
    ? "—"
    : d.toLocaleString("fr-FR", { dateStyle: "short", timeStyle: "short" });
};

function phaseLabel(phase: MailnjoyCleanupRun["phase"]): string {
  if (phase === "orange_wanadoo") return "Phase 1/2 — Priorité Orange & Wanadoo";
  if (phase === "other_domains") return "Phase 2/2 — Autres domaines";
  return "Terminé";
}

function statusBadge(status: MailnjoyCleanupRun["status"]) {
  switch (status) {
    case "running":
      return <Badge className="bg-blue-600 text-white">En cours</Badge>;
    case "paused":
      return <Badge variant="secondary">En pause</Badge>;
    case "interrupted":
      return <Badge variant="outline" className="border-amber-500 text-amber-600">Interrompu (reprise prête)</Badge>;
    case "completed":
      return <Badge className="bg-emerald-600 text-white">Terminé</Badge>;
    case "cancelled":
      return <Badge variant="outline">Arrêté</Badge>;
    case "failed":
      return <Badge variant="destructive">Erreur</Badge>;
  }
}

export default function MailnjoyCleanupPage() {
  const { toast } = useToast();
  const [apiIdInput, setApiIdInput] = useState("");
  const [apiSecretInput, setApiSecretInput] = useState("");
  const [apiVersionInput, setApiVersionInput] = useState<"v1" | "v2">("v1");
  const [versionSynced, setVersionSynced] = useState(false);
  const [testEmail, setTestEmail] = useState("");
  const [testResult, setTestResult] = useState<TestEmailResponse | null>(null);
  const [estimate, setEstimate] = useState<EstimateResponse | null>(null);

  const { data: status, isLoading } = useQuery<MailnjoyStatusResponse>({
    queryKey: ["/api/mailnjoy-cleanup/status"],
    refetchInterval: (q) => (q.state.data?.current ? 3_000 : 15_000),
  });

  useEffect(() => {
    if (status && !versionSynced) {
      setApiVersionInput(status.apiVersion);
      setVersionSynced(true);
    }
  }, [status, versionSynced]);

  const { data: runs = [] } = useQuery<MailnjoyCleanupRun[]>({
    queryKey: ["/api/mailnjoy-cleanup/runs"],
    refetchInterval: status?.current ? 5_000 : 30_000,
  });

  const invalidate = () => {
    queryClient.invalidateQueries({ queryKey: ["/api/mailnjoy-cleanup/status"] });
    queryClient.invalidateQueries({ queryKey: ["/api/mailnjoy-cleanup/runs"] });
  };

  const startMutation = useMutation({
    mutationFn: async () => {
      const res = await apiRequest("POST", "/api/mailnjoy-cleanup/run", {});
      return res.json();
    },
    onSuccess: () => {
      toast({ title: "Nettoyage Mailnjoy démarré", description: "Phase 1 : adresses Orange et Wanadoo en priorité." });
      invalidate();
    },
    onError: (err: any) => {
      toast({ title: "Impossible de démarrer", description: err?.body?.error || err?.message, variant: "destructive" });
    },
  });

  const resumeMutation = useMutation({
    mutationFn: async (runId?: string) => {
      const res = await apiRequest("POST", "/api/mailnjoy-cleanup/resume", runId ? { runId } : {});
      return res.json();
    },
    onSuccess: () => {
      toast({ title: "Nettoyage repris", description: "Reprise exacte au curseur sans revérifier les emails déjà traités." });
      invalidate();
    },
    onError: (err: any) => {
      toast({ title: "Impossible de reprendre", description: err?.body?.error || err?.message, variant: "destructive" });
    },
  });

  const pauseMutation = useMutation({
    mutationFn: async () => {
      const res = await apiRequest("POST", "/api/mailnjoy-cleanup/pause", {});
      return res.json();
    },
    onSuccess: () => {
      toast({ title: "Mise en pause demandée", description: "Le job s'arrêtera proprement à la fin du lot courant." });
      invalidate();
    },
    onError: (err: any) => {
      toast({ title: "Erreur", description: err?.body?.error || err?.message, variant: "destructive" });
    },
  });

  const cancelMutation = useMutation({
    mutationFn: async () => {
      const res = await apiRequest("POST", "/api/mailnjoy-cleanup/cancel", {});
      return res.json();
    },
    onSuccess: () => {
      toast({ title: "Arrêt demandé", description: "Le nettoyage va se terminer proprement." });
      invalidate();
    },
    onError: (err: any) => {
      toast({ title: "Erreur", description: err?.body?.error || err?.message, variant: "destructive" });
    },
  });

  const estimateMutation = useMutation({
    mutationFn: async () => {
      const res = await apiRequest("GET", "/api/mailnjoy-cleanup/estimate");
      return (await res.json()) as EstimateResponse;
    },
    onSuccess: (data) => setEstimate(data),
    onError: (err: any) => {
      toast({ title: "Erreur d'estimation", description: err?.message, variant: "destructive" });
    },
  });

  const saveSettingsMutation = useMutation({
    mutationFn: async () => {
      const payload: Record<string, string> = { apiVersion: apiVersionInput };
      if (apiIdInput.trim()) payload.apiId = apiIdInput.trim();
      if (apiSecretInput.trim()) payload.apiSecret = apiSecretInput.trim();
      const res = await apiRequest("PUT", "/api/mailnjoy-cleanup/settings", payload);
      return res.json();
    },
    onSuccess: () => {
      setApiIdInput("");
      setApiSecretInput("");
      toast({
        title: "Clés Mailnjoy enregistrées",
        description: "Identifiants chiffrés en base de données (AES-256-GCM) et actifs immédiatement.",
      });
      invalidate();
    },
    onError: (err: any) => {
      toast({
        title: "Impossible d'enregistrer",
        description: err?.body?.error || err?.message,
        variant: "destructive",
      });
    },
  });

  const testEmailMutation = useMutation({
    mutationFn: async (email: string) => {
      const res = await apiRequest("POST", "/api/mailnjoy-cleanup/test-email", { email });
      return (await res.json()) as TestEmailResponse;
    },
    onSuccess: (data) => setTestResult(data),
    onError: (err: any) => {
      setTestResult(null);
      toast({ title: "Test Mailnjoy échoué", description: err?.body?.error || err?.message, variant: "destructive" });
    },
  });

  const activeRun = status?.current ?? status?.resumable ?? null;

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight flex items-center gap-2">
            <ShieldCheck className="h-6 w-6 text-primary" />
            Nettoyage trimestriel Mailnjoy
          </h1>
          <p className="text-sm text-muted-foreground mt-1">
            Vérifie tous les {status?.intervalDays ?? 90} jours les non-ouvreurs des {status?.inactiveDays ?? 90} derniers jours sans ref <span className="font-mono">DEL</span> (priorité Orange &amp; Wanadoo), et ajoute <span className="font-mono">DEL</span> dans <span className="font-mono">refs</span> uniquement pour les hard bounces et spamtraps.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Button
            variant="outline"
            size="sm"
            onClick={() => estimateMutation.mutate()}
            disabled={estimateMutation.isPending}
          >
            {estimateMutation.isPending ? <Loader2 className="h-4 w-4 mr-1.5 animate-spin" /> : <RefreshCw className="h-4 w-4 mr-1.5" />}
            Estimer le volume
          </Button>

          {status?.current ? (
            <>
              <Button
                variant="secondary"
                size="sm"
                onClick={() => pauseMutation.mutate()}
                disabled={!status.canManage || pauseMutation.isPending || status.current.pauseRequested}
              >
                <Pause className="h-4 w-4 mr-1.5" />
                {status.current.pauseRequested ? "Pause en cours..." : "Mettre en pause"}
              </Button>
              <Button
                variant="destructive"
                size="sm"
                onClick={() => cancelMutation.mutate()}
                disabled={!status.canManage || cancelMutation.isPending}
              >
                <Square className="h-4 w-4 mr-1.5" />
                Arrêter
              </Button>
            </>
          ) : (
            <>
              {status?.resumable && (
                <Button
                  size="sm"
                  onClick={() => resumeMutation.mutate(status.resumable!.id)}
                  disabled={!status.canManage || !status.configured || resumeMutation.isPending}
                >
                  <RotateCcw className="h-4 w-4 mr-1.5" />
                  Reprendre au curseur
                </Button>
              )}
              <Button
                size="sm"
                variant={status?.resumable ? "outline" : "default"}
                onClick={() => startMutation.mutate()}
                disabled={!status?.canManage || !status?.configured || startMutation.isPending}
              >
                {startMutation.isPending ? <Loader2 className="h-4 w-4 mr-1.5 animate-spin" /> : <Play className="h-4 w-4 mr-1.5" />}
                Lancer le nettoyage maintenant
              </Button>
            </>
          )}
        </div>
      </div>

      {!isLoading && status && !status.configured && (
        <Alert>
          <AlertTriangle className="h-4 w-4" />
          <AlertTitle>Identifiants Mailnjoy à renseigner</AlertTitle>
          <AlertDescription>
            Saisis ton <span className="font-mono">mailnjoy-id</span> et ton <span className="font-mono">mailnjoy-secret</span> ci-dessous pour activer le nettoyage (stockés chiffrés en base, sans toucher au serveur).
          </AlertDescription>
        </Alert>
      )}

      <Card>
        <CardHeader className="pb-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <CardTitle className="text-base flex items-center gap-2">
                <KeyRound className="h-4 w-4 text-primary" />
                Clés d&apos;accès API Mailnjoy
              </CardTitle>
              <CardDescription>
                Enregistrées chiffrées en base de données (AES-256-GCM). Laisse les champs vides si tu veux seulement changer la version d&apos;API.
              </CardDescription>
            </div>
            {status?.configured && (
              <Badge variant="secondary" className="font-mono text-xs">
                Actif ({status.configSource === "db" ? "base de données" : "env"}) · {status.apiVersion.toUpperCase()}
              </Badge>
            )}
          </div>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
            <div className="space-y-1.5">
              <Label htmlFor="mailnjoy-api-id">API ID (mailnjoy-id)</Label>
              <Input
                id="mailnjoy-api-id"
                type="text"
                autoComplete="off"
                placeholder={status?.apiIdMasked ? `${status.apiIdMasked} (enregistré)` : "Ton mailnjoy-id"}
                value={apiIdInput}
                onChange={(e) => setApiIdInput(e.target.value)}
                disabled={!status?.canManage}
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="mailnjoy-api-secret">API Secret (mailnjoy-secret)</Label>
              <Input
                id="mailnjoy-api-secret"
                type="password"
                autoComplete="new-password"
                placeholder={status?.hasApiSecret ? "•••••••••••• (enregistré)" : "Ton mailnjoy-secret"}
                value={apiSecretInput}
                onChange={(e) => setApiSecretInput(e.target.value)}
                disabled={!status?.canManage}
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="mailnjoy-api-version">Version API</Label>
              <Select
                value={apiVersionInput}
                onValueChange={(v) => setApiVersionInput(v as "v1" | "v2")}
                disabled={!status?.canManage}
              >
                <SelectTrigger id="mailnjoy-api-version">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="v1">v1 (GET /v1/unitary)</SelectItem>
                  <SelectItem value="v2">v2 (POST /v2/unitary)</SelectItem>
                </SelectContent>
              </Select>
            </div>
          </div>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs text-muted-foreground">
              {status?.settingsUpdatedAt
                ? `Dernière mise à jour le ${fmtDate(status.settingsUpdatedAt)}${status.settingsUpdatedBy ? ` par ${status.settingsUpdatedBy}` : ""}`
                : "Aucune clé enregistrée en base pour le moment."}
            </span>
            <Button
              size="sm"
              onClick={() => saveSettingsMutation.mutate()}
              disabled={
                !status?.canManage ||
                saveSettingsMutation.isPending ||
                (!status?.configured && (!apiIdInput.trim() || !apiSecretInput.trim()))
              }
            >
              {saveSettingsMutation.isPending ? (
                <Loader2 className="h-4 w-4 mr-1.5 animate-spin" />
              ) : (
                <Save className="h-4 w-4 mr-1.5" />
              )}
              Enregistrer en base
            </Button>
          </div>
        </CardContent>
      </Card>

      <div className="grid grid-cols-1 md:grid-cols-4 gap-4">
        <Card>
          <CardHeader className="pb-2">
            <CardDescription>Configuration API</CardDescription>
            <CardTitle className="text-base font-mono">
              {status?.configured ? `Prêt (${status.apiVersion.toUpperCase()})` : "Non configuré"}
            </CardTitle>
          </CardHeader>
          <CardContent className="text-xs text-muted-foreground">
            Concurrence : {status?.concurrency ?? 3} · Lot : {status?.batchSize ?? 50}
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="pb-2">
            <CardDescription>Crédits Mailnjoy</CardDescription>
            <CardTitle className="text-base font-mono">
              {status?.credits !== null && status?.credits !== undefined ? fmtNum(status.credits) : "—"}
            </CardTitle>
          </CardHeader>
          <CardContent className="text-xs text-muted-foreground">
            Pause automatique si le solde tombe à 0
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="pb-2">
            <CardDescription>Dernier cycle terminé</CardDescription>
            <CardTitle className="text-base font-mono">
              {fmtDate(status?.lastCompleted?.completedAt)}
            </CardTitle>
          </CardHeader>
          <CardContent className="text-xs text-muted-foreground">
            {status?.lastCompleted
              ? `${fmtNum(status.lastCompleted.counters.delAddedCount)} DEL ajoutés`
              : "Aucun cycle complet pour le moment"}
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="pb-2">
            <CardDescription>Prochain cycle auto (90 j)</CardDescription>
            <CardTitle className="text-base font-mono">
              {status?.nextScheduledAt ? fmtDate(status.nextScheduledAt) : "Après le 1er cycle"}
            </CardTitle>
          </CardHeader>
          <CardContent className="text-xs text-muted-foreground">
            {status?.autoEnabled ? "Planification trimestrielle active" : "Planification auto désactivée"}
          </CardContent>
        </Card>
      </div>

      {estimate && (
        <Card>
          <CardHeader className="pb-3">
            <CardTitle className="text-base">Volume éligible actuel (non-ouvreurs {status?.inactiveDays ?? 90} j, sans DEL)</CardTitle>
          </CardHeader>
          <CardContent className="grid grid-cols-1 sm:grid-cols-3 gap-4">
            <div>
              <div className="text-xs text-muted-foreground">Phase 1 — Orange &amp; Wanadoo (prioritaire)</div>
              <div className="text-xl font-mono font-semibold text-orange-600">{fmtNum(estimate.orangeWanadoo)}</div>
            </div>
            <div>
              <div className="text-xs text-muted-foreground">Phase 2 — Autres domaines</div>
              <div className="text-xl font-mono font-semibold">{fmtNum(estimate.otherDomains)}</div>
            </div>
            <div>
              <div className="text-xs text-muted-foreground">Total à vérifier</div>
              <div className="text-xl font-mono font-semibold">{fmtNum(estimate.total)}</div>
            </div>
          </CardContent>
        </Card>
      )}

      {activeRun && (
        <Card>
          <CardHeader className="pb-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="space-y-1">
                <CardTitle className="text-base flex items-center gap-2">
                  Run actif / en attente de reprise
                  {statusBadge(activeRun.status)}
                </CardTitle>
                <CardDescription>
                  {phaseLabel(activeRun.phase)} · Démarré le {fmtDate(activeRun.startedAt)} par {activeRun.triggeredBy || "système"}
                </CardDescription>
              </div>
              <span className="text-xs font-mono text-muted-foreground">
                Heartbeat : {fmtDate(activeRun.heartbeatAt)}
              </span>
            </div>
          </CardHeader>
          <CardContent className="space-y-4">
            {activeRun.lastError && (
              <Alert variant="destructive">
                <AlertTriangle className="h-4 w-4" />
                <AlertDescription className="text-xs">{activeRun.lastError}</AlertDescription>
              </Alert>
            )}
            <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-8 gap-3 text-sm">
              <div>
                <div className="text-xs text-muted-foreground">Vérifiés</div>
                <div className="font-mono font-semibold">{fmtNum(activeRun.counters.checkedCount)}</div>
              </div>
              <div>
                <div className="text-xs text-muted-foreground">Orange/Wanadoo</div>
                <div className="font-mono font-semibold text-orange-600">{fmtNum(activeRun.counters.orangeCheckedCount)}</div>
              </div>
              <div>
                <div className="text-xs text-muted-foreground">Valides</div>
                <div className="font-mono font-semibold text-emerald-600">{fmtNum(activeRun.counters.validCount)}</div>
              </div>
              <div>
                <div className="text-xs text-muted-foreground">Hard bounces</div>
                <div className="font-mono font-semibold text-destructive">{fmtNum(activeRun.counters.hardBounceCount)}</div>
              </div>
              <div>
                <div className="text-xs text-muted-foreground">Spamtraps</div>
                <div className="font-mono font-semibold text-destructive">{fmtNum(activeRun.counters.spamtrapCount)}</div>
              </div>
              <div>
                <div className="text-xs text-muted-foreground">DEL ajoutés</div>
                <div className="font-mono font-semibold">{fmtNum(activeRun.counters.delAddedCount)}</div>
              </div>
              <div>
                <div className="text-xs text-muted-foreground">Risqués/Inconnus</div>
                <div className="font-mono font-semibold">{fmtNum(activeRun.counters.riskyCount + activeRun.counters.unknownCount)}</div>
              </div>
              <div>
                <div className="text-xs text-muted-foreground">Erreurs API</div>
                <div className="font-mono font-semibold">{fmtNum(activeRun.counters.errorCount)}</div>
              </div>
            </div>
          </CardContent>
        </Card>
      )}

      <Card>
        <CardHeader className="pb-3">
          <CardTitle className="text-base flex items-center gap-2">
            <FlaskConical className="h-4 w-4 text-primary" />
            Tester la connexion Mailnjoy sur 1 email
          </CardTitle>
          <CardDescription>
            Vérifie un email en direct sans modifier la base de données — utile pour valider tes clés et la version d&apos;API avant le premier lancement.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-3">
          <div className="flex flex-wrap gap-2">
            <Input
              type="email"
              placeholder="exemple@orange.fr"
              value={testEmail}
              onChange={(e) => setTestEmail(e.target.value)}
              className="max-w-sm"
            />
            <Button
              variant="outline"
              onClick={() => testEmailMutation.mutate(testEmail)}
              disabled={!testEmail.trim() || !status?.configured || !status?.canManage || testEmailMutation.isPending}
            >
              {testEmailMutation.isPending ? <Loader2 className="h-4 w-4 mr-1.5 animate-spin" /> : <CheckCircle2 className="h-4 w-4 mr-1.5" />}
              Tester
            </Button>
          </div>
          {testResult && (
            <div className="rounded-md border p-3 text-xs font-mono space-y-1 bg-muted/40">
              <div>Email : {testResult.email}</div>
              <div>
                Verdict : <strong>{testResult.verdict}</strong> · Action :{" "}
                <strong>{testResult.shouldAddDel ? "Ajout ref DEL" : "Conservé (aucun DEL)"}</strong>
              </div>
              <div>
                Réponse brute Mailnjoy : status={testResult.rawStatus ?? "null"} · category={testResult.rawCategory ?? "null"} · spamtrap={String(testResult.isSpamtrap)}
              </div>
            </div>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader className="pb-3">
          <CardTitle className="text-base">Historique des nettoyages</CardTitle>
        </CardHeader>
        <CardContent>
          {runs.length === 0 ? (
            <p className="text-sm text-muted-foreground">Aucun nettoyage Mailnjoy n&apos;a encore été exécuté.</p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b text-left text-xs text-muted-foreground">
                    <th className="py-2 pr-3">Statut</th>
                    <th className="py-2 pr-3">Début</th>
                    <th className="py-2 pr-3">Fin</th>
                    <th className="py-2 pr-3">Déclenché par</th>
                    <th className="py-2 pr-3 text-right">Vérifiés</th>
                    <th className="py-2 pr-3 text-right">Orange/Wanadoo</th>
                    <th className="py-2 pr-3 text-right">Hard bounces</th>
                    <th className="py-2 pr-3 text-right">Spamtraps</th>
                    <th className="py-2 text-right">DEL ajoutés</th>
                  </tr>
                </thead>
                <tbody>
                  {runs.map((r) => (
                    <tr key={r.id} className="border-b last:border-0">
                      <td className="py-2 pr-3">{statusBadge(r.status)}</td>
                      <td className="py-2 pr-3 font-mono text-xs">{fmtDate(r.startedAt)}</td>
                      <td className="py-2 pr-3 font-mono text-xs">{fmtDate(r.completedAt)}</td>
                      <td className="py-2 pr-3 text-xs">{r.triggeredBy || "—"}</td>
                      <td className="py-2 pr-3 text-right font-mono">{fmtNum(r.counters.checkedCount)}</td>
                      <td className="py-2 pr-3 text-right font-mono">{fmtNum(r.counters.orangeCheckedCount)}</td>
                      <td className="py-2 pr-3 text-right font-mono">{fmtNum(r.counters.hardBounceCount)}</td>
                      <td className="py-2 pr-3 text-right font-mono">{fmtNum(r.counters.spamtrapCount)}</td>
                      <td className="py-2 text-right font-mono font-semibold">{fmtNum(r.counters.delAddedCount)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
