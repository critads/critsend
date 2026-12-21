import { useState, useEffect } from "react";
import { useQuery, useMutation } from "@tanstack/react-query";
import { queryClient, apiRequest } from "@/lib/queryClient";
import { useJobStream, isSSEConnected } from "@/hooks/use-job-stream";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import { Progress } from "@/components/ui/progress";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { useToast } from "@/hooks/use-toast";
import { Label } from "@/components/ui/label";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Textarea } from "@/components/ui/textarea";
import { 
  Search, 
  MoreVertical, 
  Trash2, 
  ChevronLeft, 
  ChevronRight,
  Users,
  Tag,
  X,
  Plus,
  AlertTriangle,
  CheckCircle2,
  XCircle,
  Filter,
  ShieldBan,
  Upload,
  Loader2,
  UserMinus,
  Clock,
} from "lucide-react";
import type { Subscriber } from "@shared/schema";

interface SubscribersResponse {
  subscribers: Subscriber[];
  total: number;
  page: number;
  limit: number;
  totalPages: number;
}

export default function Subscribers() {
  useJobStream();
  const [search, setSearch] = useState("");
  const [page, setPage] = useState(1);
  const [editingSubscriber, setEditingSubscriber] = useState<Subscriber | null>(null);
  const [pressureSubscriber, setPressureSubscriber] = useState<Subscriber | null>(null);
  const [deleteConfirm, setDeleteConfirm] = useState<Subscriber | null>(null);
  const [newTag, setNewTag] = useState("");
  const [showAddDialog, setShowAddDialog] = useState(false);
  const [newSubscriberEmail, setNewSubscriberEmail] = useState("");
  const [newSubscriberTags, setNewSubscriberTags] = useState<string[]>([]);
  const [newSubscriberTag, setNewSubscriberTag] = useState("");
  const [showFlushConfirm, setShowFlushConfirm] = useState(false);
  const [flushJobId, setFlushJobId] = useState<string | null>(null);
  const [showSaveSegmentDialog, setShowSaveSegmentDialog] = useState(false);
  const [segmentName, setSegmentName] = useState("");
  const [showBulkDelete, setShowBulkDelete] = useState(false);
  const [bulkDeleteEmails, setBulkDeleteEmails] = useState("");
  const [bulkDeleteParsed, setBulkDeleteParsed] = useState<string[]>([]);
  const [bulkDeletePreview, setBulkDeletePreview] = useState<{ matched: number; total: number; notFound: number } | null>(null);
  const [bulkDeleteResult, setBulkDeleteResult] = useState<{ deleted: number; notFound: number } | null>(null);
  const { toast } = useToast();

  const { data, isLoading } = useQuery<SubscribersResponse>({
    queryKey: ["/api/subscribers", page, search],
    queryFn: async () => {
      const params = new URLSearchParams();
      params.set("page", page.toString());
      if (search) params.set("search", search);
      const res = await fetch(`/api/subscribers?${params.toString()}`, {
        credentials: "include",
      });
      if (!res.ok) throw new Error("Failed to fetch subscribers");
      return res.json();
    },
  });

  const [excludingId, setExcludingId] = useState<string | null>(null);

  const excludeDelMutation = useMutation({
    mutationFn: async (id: string) => {
      setExcludingId(id);
      const res = await apiRequest("POST", `/api/subscribers/${id}/exclude-del`);
      return res.json();
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/subscribers"] });
      toast({
        title: "Contact exclu (DEL)",
        description: "La ref DEL a été ajoutée au contact. Il est exclu de tous les segments.",
      });
    },
    onError: () => {
      toast({
        title: "Erreur",
        description: "Impossible d'ajouter la ref DEL à ce contact.",
        variant: "destructive",
      });
    },
    onSettled: () => {
      setExcludingId(null);
    },
  });

  const deleteMutation = useMutation({
    mutationFn: (id: string) => apiRequest("DELETE", `/api/subscribers/${id}`),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/subscribers"] });
      setDeleteConfirm(null);
      toast({
        title: "Subscriber deleted",
        description: "The subscriber has been removed from your list.",
      });
    },
    onError: () => {
      toast({
        title: "Error",
        description: "Failed to delete subscriber. Please try again.",
        variant: "destructive",
      });
    },
  });

  const updateTagsMutation = useMutation({
    mutationFn: ({ id, tags }: { id: string; tags: string[] }) =>
      apiRequest("PATCH", `/api/subscribers/${id}`, { tags }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/subscribers"] });
      setEditingSubscriber(null);
      toast({
        title: "Tags updated",
        description: "Subscriber tags have been updated successfully.",
      });
    },
    onError: () => {
      toast({
        title: "Error",
        description: "Failed to update tags. Please try again.",
        variant: "destructive",
      });
    },
  });

  const createSubscriberMutation = useMutation({
    mutationFn: (data: { email: string; tags: string[] }) =>
      apiRequest("POST", "/api/subscribers", data),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/subscribers"] });
      setShowAddDialog(false);
      setNewSubscriberEmail("");
      setNewSubscriberTags([]);
      toast({
        title: "Subscriber added",
        description: "The subscriber has been added to your list.",
      });
    },
    onError: (error: Error) => {
      toast({
        title: "Error",
        description: error.message.includes("409") 
          ? "This email already exists in your list." 
          : "Failed to add subscriber. Please try again.",
        variant: "destructive",
      });
    },
  });

  interface FlushJob {
    id: string;
    status: string;
    totalRows: number;
    processedRows: number;
    errorMessage: string | null;
    phase?: string;
  }

  const { data: flushJob } = useQuery<FlushJob>({
    queryKey: ["/api/subscribers/flush", flushJobId],
    queryFn: async () => {
      if (!flushJobId) throw new Error("No job ID");
      const res = await fetch(`/api/subscribers/flush/${flushJobId}`, { credentials: "include" });
      if (!res.ok) throw new Error("Failed to fetch flush job");
      return res.json();
    },
    enabled: !!flushJobId,
    refetchInterval: flushJobId && !isSSEConnected() ? 2000 : false,
    select: (freshData) => {
      const cached = queryClient.getQueryData<FlushJob>(["/api/subscribers/flush", flushJobId]);
      if (cached?.phase && !freshData.phase) {
        return { ...freshData, phase: cached.phase };
      }
      return freshData;
    },
    structuralSharing: (oldData: any, newData: any) => {
      if (!oldData || !newData) return newData;
      if (newData.status === "completed" || newData.status === "failed") return newData;
      if ((newData.processedRows || 0) < (oldData.processedRows || 0)) {
        return { ...newData, processedRows: oldData.processedRows };
      }
      return newData;
    },
  });

  const cancelFlushMutation = useMutation({
    mutationFn: async (jobId: string) => {
      const res = await apiRequest("POST", `/api/subscribers/flush/${jobId}/cancel`);
      return res.json();
    },
    onSuccess: () => {
      setFlushJobId(null);
      setShowFlushConfirm(false);
      queryClient.invalidateQueries({ queryKey: ["/api/subscribers"] });
      toast({
        title: "Deletion cancelled",
        description: "The subscriber deletion was stopped.",
      });
    },
    onError: () => {
      toast({
        title: "Error",
        description: "Failed to cancel deletion.",
        variant: "destructive",
      });
    },
  });

  const [flushFinishedState, setFlushFinishedState] = useState<"completed" | "failed" | "cancelled" | null>(null);

  useEffect(() => {
    if (flushJob?.status === "completed") {
      let cancelled = false;
      setFlushFinishedState("completed");
      queryClient.invalidateQueries({ queryKey: ["/api/subscribers"] });
      const finalize = async () => {
        let finalCount = flushJob.processedRows;
        if (flushJobId) {
          try {
            const res = await fetch(`/api/subscribers/flush/${flushJobId}`, { credentials: "include" });
            if (res.ok) {
              const finalJob = await res.json();
              finalCount = finalJob.processedRows ?? finalCount;
            }
          } catch {}
        }
        if (cancelled) return;
        const timer = setTimeout(() => {
          if (cancelled) return;
          setFlushJobId(null);
          setShowFlushConfirm(false);
          setFlushFinishedState(null);
          setPage(1);
          toast({
            title: "All subscribers deleted",
            description: `Successfully deleted ${finalCount.toLocaleString()} subscribers.`,
          });
        }, 3000);
        return timer;
      };
      let timerId: NodeJS.Timeout | undefined;
      finalize().then(t => { timerId = t; });
      return () => { cancelled = true; if (timerId) clearTimeout(timerId); };
    } else if (flushJob?.status === "failed") {
      setFlushFinishedState("failed");
    } else if (flushJob?.status === "cancelled") {
      setFlushFinishedState("cancelled");
      queryClient.invalidateQueries({ queryKey: ["/api/subscribers"] });
      const timer = setTimeout(() => {
        setFlushJobId(null);
        setShowFlushConfirm(false);
        setFlushFinishedState(null);
        toast({
          title: "Deletion cancelled",
          description: `Stopped after deleting ${flushJob.processedRows.toLocaleString()} subscribers.`,
        });
      }, 1500);
      return () => clearTimeout(timer);
    }
  }, [flushJob?.status]);

  const flushAllMutation = useMutation({
    mutationFn: async () => {
      const res = await apiRequest("DELETE", "/api/subscribers");
      return res.json() as Promise<{ jobId: string | null; totalRows: number; message: string }>;
    },
    onSuccess: (response) => {
      if (response.jobId) {
        setFlushFinishedState(null);
        queryClient.setQueryData(["/api/subscribers/flush", response.jobId], {
          id: response.jobId,
          status: "processing",
          processedRows: 0,
          totalRows: response.totalRows,
          errorMessage: null,
          phase: "clearing_dependencies",
        });
        setFlushJobId(response.jobId);
      } else {
        setShowFlushConfirm(false);
        toast({
          title: "No subscribers to delete",
          description: "Your subscriber list is already empty.",
        });
      }
    },
    onError: () => {
      toast({
        title: "Error",
        description: "Failed to start subscriber deletion. Please try again.",
        variant: "destructive",
      });
    },
  });

  const saveAsSegmentMutation = useMutation({
    mutationFn: (data: { name: string; rules: any[] }) =>
      apiRequest("POST", "/api/segments", { name: data.name, description: `Created from search: "${search}"`, rules: data.rules }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/segments"] });
      setShowSaveSegmentDialog(false);
      setSegmentName("");
      toast({
        title: "Segment created",
        description: "Your search has been saved as a segment.",
      });
    },
    onError: () => {
      toast({
        title: "Error",
        description: "Failed to create segment. Please try again.",
        variant: "destructive",
      });
    },
  });

  const parseEmailList = (text: string): string[] => {
    return [...new Set(
      text.split(/[\n,;]+/)
        .map(e => e.trim().toLowerCase())
        .filter(e => e && e.includes("@"))
    )];
  };

  const handleCsvUpload = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = (ev) => {
      const text = ev.target?.result as string;
      const lines = text.split(/\r?\n/);
      if (lines.length === 0) return;
      const header = lines[0].toLowerCase();
      const cols = header.split(/[,;\t]/);
      const emailIdx = cols.findIndex(c => c.trim() === "email");
      if (emailIdx < 0) {
        toast({ title: "Invalid CSV", description: "CSV file must have an 'email' column header in the first row.", variant: "destructive" });
        return;
      }
      const idx = emailIdx;
      const emails: string[] = [];
      for (let i = 1; i < lines.length; i++) {
        const parts = lines[i].split(/[,;\t]/);
        const val = parts[idx]?.trim().replace(/^["']|["']$/g, "").toLowerCase();
        if (val && val.includes("@")) emails.push(val);
      }
      const unique = [...new Set(emails)];
      setBulkDeleteParsed(unique);
      setBulkDeleteEmails(unique.join("\n"));
    };
    reader.readAsText(file);
    e.target.value = "";
  };

  const bulkDeletePreviewMutation = useMutation({
    mutationFn: async (emails: string[]) => {
      const res = await apiRequest("POST", "/api/subscribers/bulk-delete", { emails });
      return res.json() as Promise<{ matched: number; total: number; notFound: number }>;
    },
    onSuccess: (data) => setBulkDeletePreview(data),
    onError: (error: Error) => {
      toast({ title: "Error", description: error.message, variant: "destructive" });
    },
  });

  const bulkDeleteConfirmMutation = useMutation({
    mutationFn: async (emails: string[]) => {
      const res = await apiRequest("POST", "/api/subscribers/bulk-delete", { emails, confirmed: true });
      return res.json() as Promise<{ deleted: number; notFound: number }>;
    },
    onSuccess: (data) => {
      setBulkDeleteResult(data);
      queryClient.invalidateQueries({ queryKey: ["/api/subscribers"] });
    },
    onError: (error: Error) => {
      toast({ title: "Error", description: error.message, variant: "destructive" });
    },
  });

  const resetBulkDelete = () => {
    setShowBulkDelete(false);
    setBulkDeleteEmails("");
    setBulkDeleteParsed([]);
    setBulkDeletePreview(null);
    setBulkDeleteResult(null);
  };

  const handleSaveAsSegment = () => {
    if (!segmentName.trim() || !search.trim()) return;
    const searchTerm = search.trim();
    const rules = [
      { field: "email", operator: "contains", value: searchTerm },
      { field: "tags", operator: "contains", value: searchTerm.toUpperCase(), logic: "OR" },
      { field: "refs", operator: "has_ref", value: searchTerm.toUpperCase(), logic: "OR" },
    ];
    saveAsSegmentMutation.mutate({ name: segmentName.trim(), rules });
  };

  const handleAddNewSubscriberTag = () => {
    if (newSubscriberTag.trim()) {
      setNewSubscriberTags([...newSubscriberTags, newSubscriberTag.trim().toUpperCase()]);
      setNewSubscriberTag("");
    }
  };

  const handleRemoveNewSubscriberTag = (tagToRemove: string) => {
    setNewSubscriberTags(newSubscriberTags.filter((t) => t !== tagToRemove));
  };

  const handleCreateSubscriber = () => {
    if (!newSubscriberEmail.trim()) return;
    createSubscriberMutation.mutate({
      email: newSubscriberEmail.trim().toLowerCase(),
      tags: newSubscriberTags,
    });
  };

  const handleAddTag = () => {
    if (editingSubscriber && newTag.trim()) {
      const updatedTags = [...(editingSubscriber.tags || []), newTag.trim().toUpperCase()];
      setEditingSubscriber({ ...editingSubscriber, tags: updatedTags });
      setNewTag("");
    }
  };

  const handleRemoveTag = (tagToRemove: string) => {
    if (editingSubscriber) {
      const updatedTags = (editingSubscriber.tags || []).filter((t) => t !== tagToRemove);
      setEditingSubscriber({ ...editingSubscriber, tags: updatedTags });
    }
  };

  const handleSaveTags = () => {
    if (editingSubscriber) {
      updateTagsMutation.mutate({
        id: editingSubscriber.id,
        tags: editingSubscriber.tags || [],
      });
    }
  };

  return (
    <div className="p-6 lg:p-8 space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
        <div>
          <h1 className="text-3xl font-bold tracking-tight">Subscribers</h1>
          <p className="text-muted-foreground">
            Manage your email list with {data?.total?.toLocaleString() || 0} subscribers
          </p>
        </div>
        <div className="flex gap-2 flex-wrap">
          <Button onClick={() => setShowAddDialog(true)} data-testid="button-add-subscriber">
            <Plus className="h-4 w-4 mr-2" />
            Add Subscriber
          </Button>
          <Button
            variant="outline"
            onClick={() => setShowBulkDelete(true)}
            data-testid="button-bulk-delete"
          >
            <UserMinus className="h-4 w-4 mr-2" />
            Bulk Delete
          </Button>
          <Button 
            variant="destructive" 
            onClick={() => setShowFlushConfirm(true)}
            disabled={!data?.total || data.total === 0}
            data-testid="button-flush-all-subscribers"
          >
            <Trash2 className="h-4 w-4 mr-2" />
            Flush All
          </Button>
        </div>
      </div>

      <Card>
        <CardHeader className="flex flex-row items-center justify-between gap-4 flex-wrap">
          <CardTitle className="flex items-center gap-2">
            <Users className="h-5 w-5" />
            All Subscribers
          </CardTitle>
          <div className="flex items-center gap-2 w-full sm:w-auto">
            <div className="relative flex-1 sm:w-72">
              <Search className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground" />
              <Input
                placeholder="Search by email, tag, or ref..."
                value={search}
                onChange={(e) => {
                  setSearch(e.target.value);
                  setPage(1);
                }}
                className="pl-9"
                data-testid="input-search-subscribers"
              />
            </div>
            {search.trim() && data && data.total > 0 && (
              <Button
                variant="outline"
                size="sm"
                onClick={() => {
                  setSegmentName("");
                  setShowSaveSegmentDialog(true);
                }}
                data-testid="button-save-search-as-segment"
              >
                <Filter className="h-4 w-4 mr-1" />
                Save as Segment
              </Button>
            )}
          </div>
        </CardHeader>
        <CardContent>
          {isLoading ? (
            <div className="space-y-4">
              {[1, 2, 3, 4, 5].map((i) => (
                <Skeleton key={i} className="h-16 w-full" />
              ))}
            </div>
          ) : data?.subscribers && data.subscribers.length > 0 ? (
            <>
              <div className="rounded-md border overflow-x-auto">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Email</TableHead>
                      <TableHead>Tags</TableHead>
                      <TableHead>Refs</TableHead>
                      <TableHead>IP Address</TableHead>
                      <TableHead>Import Date</TableHead>
                      <TableHead className="w-[50px]"></TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {data.subscribers.map((subscriber) => (
                      <TableRow key={subscriber.id} data-testid={`subscriber-row-${subscriber.id}`}>
                        <TableCell className="font-mono text-sm">
                          <div className="flex items-center gap-2">
                            {subscriber.email}
                            {subscriber.tags?.includes("BCK") && (
                              <Badge variant="destructive" className="text-xs gap-1" data-testid={`badge-blacklisted-${subscriber.id}`}>
                                <ShieldBan className="h-3 w-3" />
                                Blacklisted
                              </Badge>
                            )}
                          </div>
                        </TableCell>
                        <TableCell>
                          <div className="flex flex-wrap gap-1">
                            {subscriber.tags && subscriber.tags.length > 0 ? (
                              subscriber.tags.slice(0, 3).map((tag) => (
                                <Badge
                                  key={tag}
                                  variant="secondary"
                                  className="text-xs"
                                >
                                  {tag}
                                </Badge>
                              ))
                            ) : (
                              <span className="text-muted-foreground text-sm">None</span>
                            )}
                            {subscriber.tags && subscriber.tags.length > 3 && (
                              <Badge variant="outline" className="text-xs">
                                +{subscriber.tags.length - 3}
                              </Badge>
                            )}
                          </div>
                        </TableCell>
                        <TableCell>
                          <div className="flex flex-wrap gap-1">
                            {subscriber.refs && subscriber.refs.length > 0 ? (
                              subscriber.refs.slice(0, 3).map((ref) => (
                                <Badge
                                  key={ref}
                                  variant="outline"
                                  className="text-xs bg-blue-50 text-blue-700 border-blue-200 dark:bg-blue-950/50 dark:text-blue-300 dark:border-blue-800"
                                  data-testid={`badge-ref-${subscriber.id}-${ref}`}
                                >
                                  {ref}
                                </Badge>
                              ))
                            ) : (
                              <span className="text-muted-foreground text-sm">None</span>
                            )}
                            {subscriber.refs && subscriber.refs.length > 3 && (
                              <Badge variant="outline" className="text-xs">
                                +{subscriber.refs.length - 3}
                              </Badge>
                            )}
                          </div>
                        </TableCell>
                        <TableCell className="font-mono text-sm text-muted-foreground">
                          {subscriber.ipAddress || "N/A"}
                        </TableCell>
                        <TableCell className="text-muted-foreground">
                          {new Date(subscriber.importDate).toLocaleDateString()}
                        </TableCell>
                        <TableCell>
                          <div className="flex items-center gap-1.5">
                            {subscriber.refs?.includes("DEL") ? (
                              <Badge
                                variant="destructive"
                                className="text-xs gap-1"
                                data-testid={`badge-excluded-del-${subscriber.id}`}
                              >
                                <ShieldBan className="h-3 w-3" />
                                Exclu (DEL)
                              </Badge>
                            ) : (
                              <Button
                                variant="outline"
                                size="sm"
                                className="h-7 px-2 text-xs text-destructive border-destructive/30 hover:bg-destructive/10 hover:text-destructive"
                                disabled={excludingId === subscriber.id}
                                onClick={() => excludeDelMutation.mutate(subscriber.id)}
                                data-testid={`button-exclude-del-${subscriber.id}`}
                              >
                                {excludingId === subscriber.id ? (
                                  <Loader2 className="h-3 w-3 mr-1 animate-spin" />
                                ) : (
                                  <ShieldBan className="h-3 w-3 mr-1" />
                                )}
                                Exclure
                              </Button>
                            )}
                            <DropdownMenu>
                              <DropdownMenuTrigger asChild>
                                <Button
                                  variant="ghost"
                                  size="icon"
                                  data-testid={`button-subscriber-menu-${subscriber.id}`}
                                >
                                  <MoreVertical className="h-4 w-4" />
                                </Button>
                              </DropdownMenuTrigger>
                              <DropdownMenuContent align="end">
                                <DropdownMenuItem
                                  onClick={() => setEditingSubscriber(subscriber)}
                                  data-testid={`menu-edit-tags-${subscriber.id}`}
                                >
                                  <Tag className="h-4 w-4 mr-2" />
                                  Edit Tags
                                </DropdownMenuItem>
                                <DropdownMenuItem
                                  onClick={() => setPressureSubscriber(subscriber)}
                                  data-testid={`menu-pressure-${subscriber.id}`}
                                >
                                  <Clock className="h-4 w-4 mr-2" />
                                  Pressure status
                                </DropdownMenuItem>
                                <DropdownMenuItem
                                  className="text-destructive"
                                  onClick={() => setDeleteConfirm(subscriber)}
                                  data-testid={`menu-delete-${subscriber.id}`}
                                >
                                  <Trash2 className="h-4 w-4 mr-2" />
                                  Delete
                                </DropdownMenuItem>
                              </DropdownMenuContent>
                            </DropdownMenu>
                          </div>
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>

              <div className="flex items-center justify-between mt-4 flex-wrap gap-4">
                <p className="text-sm text-muted-foreground">
                  Showing {((page - 1) * (data.limit || 20)) + 1} to{" "}
                  {Math.min(page * (data.limit || 20), data.total)} of {data.total.toLocaleString()} subscribers
                </p>
                <div className="flex items-center gap-2">
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => setPage(page - 1)}
                    disabled={page === 1}
                    data-testid="button-prev-page"
                  >
                    <ChevronLeft className="h-4 w-4 mr-1" />
                    Previous
                  </Button>
                  <span className="text-sm text-muted-foreground">
                    Page {page} of {data.totalPages}
                  </span>
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => setPage(page + 1)}
                    disabled={page >= data.totalPages}
                    data-testid="button-next-page"
                  >
                    Next
                    <ChevronRight className="h-4 w-4 ml-1" />
                  </Button>
                </div>
              </div>
            </>
          ) : (
            <div className="flex flex-col items-center justify-center py-16 text-center">
              <Users className="h-16 w-16 text-muted-foreground/50 mb-4" />
              <h3 className="text-lg font-semibold mb-2">No subscribers found</h3>
              <p className="text-muted-foreground max-w-md">
                {search
                  ? "No subscribers match your search. Try a different query."
                  : "Import your first subscribers to get started with email marketing."}
              </p>
            </div>
          )}
        </CardContent>
      </Card>

      <Dialog open={!!editingSubscriber} onOpenChange={() => setEditingSubscriber(null)}>
        <DialogContent className="max-w-lg">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <Tag className="h-5 w-5" />
              Edit Tags
            </DialogTitle>
            <DialogDescription>
              Manage tags for {editingSubscriber?.email}
              {editingSubscriber?.tags?.includes("BCK") && (
                <Badge variant="destructive" className="ml-2 text-xs gap-1 inline-flex" data-testid="badge-edit-blacklisted">
                  <ShieldBan className="h-3 w-3" />
                  Blacklisted
                </Badge>
              )}
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-6">
            <div className="space-y-3">
              <label className="text-sm font-medium">Tags</label>
              <div className="flex flex-wrap gap-2">
                {editingSubscriber?.tags?.map((tag) => (
                  <Badge
                    key={tag}
                    variant={tag === "BCK" ? "destructive" : "secondary"}
                    className="gap-1 pr-1"
                  >
                    {tag}
                    <button
                      onClick={() => handleRemoveTag(tag)}
                      className="ml-1 rounded-full p-0.5 hover:bg-background/20"
                      data-testid={`button-remove-tag-${tag}`}
                    >
                      <X className="h-3 w-3" />
                    </button>
                  </Badge>
                ))}
                {(!editingSubscriber?.tags || editingSubscriber.tags.length === 0) && (
                  <span className="text-muted-foreground text-sm">No tags</span>
                )}
              </div>
              <div className="flex gap-2">
                <Input
                  placeholder="Add tag..."
                  value={newTag}
                  onChange={(e) => setNewTag(e.target.value)}
                  onKeyDown={(e) => e.key === "Enter" && handleAddTag()}
                  data-testid="input-new-tag"
                />
                <Button onClick={handleAddTag} size="icon" data-testid="button-add-tag">
                  <Plus className="h-4 w-4" />
                </Button>
              </div>
            </div>
            <div className="space-y-3">
              <label className="text-sm font-medium">Refs (read-only)</label>
              <div className="flex flex-wrap gap-2">
                {editingSubscriber?.refs && editingSubscriber.refs.length > 0 ? (
                  editingSubscriber.refs.map((ref) => (
                    <Badge
                      key={ref}
                      variant="outline"
                      className="bg-blue-50 text-blue-700 border-blue-200 dark:bg-blue-950/50 dark:text-blue-300 dark:border-blue-800"
                      data-testid={`badge-edit-ref-${ref}`}
                    >
                      {ref}
                    </Badge>
                  ))
                ) : (
                  <span className="text-muted-foreground text-sm">No refs</span>
                )}
              </div>
              <p className="text-xs text-muted-foreground">Refs are managed via segment imports and cannot be edited manually.</p>
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setEditingSubscriber(null)}>
              Cancel
            </Button>
            <Button
              onClick={handleSaveTags}
              disabled={updateTagsMutation.isPending}
              data-testid="button-save-tags"
            >
              {updateTagsMutation.isPending ? "Saving..." : "Save Changes"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={!!deleteConfirm} onOpenChange={() => setDeleteConfirm(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Delete Subscriber</DialogTitle>
            <DialogDescription>
              Are you sure you want to delete {deleteConfirm?.email}? This action cannot be undone.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setDeleteConfirm(null)}>
              Cancel
            </Button>
            <Button
              variant="destructive"
              onClick={() => deleteConfirm && deleteMutation.mutate(deleteConfirm.id)}
              disabled={deleteMutation.isPending}
              data-testid="button-confirm-delete"
            >
              {deleteMutation.isPending ? "Deleting..." : "Delete"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={showAddDialog} onOpenChange={setShowAddDialog}>
        <DialogContent className="max-w-lg">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <Plus className="h-5 w-5" />
              Add Subscriber
            </DialogTitle>
            <DialogDescription>
              Add a new subscriber to your email list manually.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-6">
            <div className="space-y-2">
              <label className="text-sm font-medium">Email Address</label>
              <Input
                type="email"
                placeholder="subscriber@example.com"
                value={newSubscriberEmail}
                onChange={(e) => setNewSubscriberEmail(e.target.value)}
                data-testid="input-new-subscriber-email"
              />
            </div>
            
            <div className="space-y-3">
              <label className="text-sm font-medium">Tags (optional)</label>
              <div className="flex flex-wrap gap-2 min-h-[24px]">
                {newSubscriberTags.map((tag) => (
                  <Badge key={tag} variant="secondary" className="gap-1 pr-1">
                    {tag}
                    <button
                      onClick={() => handleRemoveNewSubscriberTag(tag)}
                      className="ml-1 rounded-full p-0.5 hover:bg-background/20"
                    >
                      <X className="h-3 w-3" />
                    </button>
                  </Badge>
                ))}
              </div>
              <div className="flex gap-2">
                <Input
                  placeholder="Add tag..."
                  value={newSubscriberTag}
                  onChange={(e) => setNewSubscriberTag(e.target.value)}
                  onKeyDown={(e) => e.key === "Enter" && (e.preventDefault(), handleAddNewSubscriberTag())}
                  data-testid="input-new-subscriber-tag"
                />
                <Button 
                  type="button"
                  onClick={handleAddNewSubscriberTag} 
                  size="icon"
                  data-testid="button-add-new-subscriber-tag"
                >
                  <Plus className="h-4 w-4" />
                </Button>
              </div>
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setShowAddDialog(false)}>
              Cancel
            </Button>
            <Button
              onClick={handleCreateSubscriber}
              disabled={!newSubscriberEmail.trim() || createSubscriberMutation.isPending}
              data-testid="button-create-subscriber"
            >
              {createSubscriberMutation.isPending ? "Adding..." : "Add Subscriber"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <AlertDialog open={showFlushConfirm} onOpenChange={(open) => !flushJobId && setShowFlushConfirm(open)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle className="flex items-center gap-2">
              {flushFinishedState === "completed" ? (
                <>
                  <CheckCircle2 className="h-5 w-5 text-amber-600" />
                  All Done!
                </>
              ) : flushFinishedState === "failed" ? (
                <>
                  <XCircle className="h-5 w-5 text-destructive" />
                  Deletion Failed
                </>
              ) : (
                <>
                  <AlertTriangle className="h-5 w-5 text-destructive" />
                  {flushJobId ? "Deleting Subscribers..." : "Delete All Subscribers?"}
                </>
              )}
            </AlertDialogTitle>
            <AlertDialogDescription asChild>
              <div>
                {flushFinishedState === "completed" ? (
                  <div className="space-y-3 py-2">
                    <Progress value={100} className="h-2" data-testid="progress-flush" />
                    <div className="text-sm font-medium text-center" data-testid="text-flush-complete">
                      Successfully deleted {flushJob?.processedRows?.toLocaleString() || 0} subscribers.
                    </div>
                  </div>
                ) : flushFinishedState === "failed" ? (
                  <div className="space-y-3 py-2">
                    <div className="text-sm text-destructive" data-testid="text-flush-error">
                      {flushJob?.errorMessage || "An unexpected error occurred while deleting subscribers."}
                    </div>
                    {(flushJob?.processedRows ?? 0) > 0 && (
                      <div className="text-sm text-muted-foreground">
                        {flushJob?.processedRows?.toLocaleString()} subscribers were deleted before the error.
                      </div>
                    )}
                  </div>
                ) : flushFinishedState === "cancelled" ? (
                  <div className="space-y-3 py-2">
                    <div className="text-sm text-muted-foreground text-center">
                      Deletion cancelled. {flushJob?.processedRows?.toLocaleString() || 0} subscribers were deleted.
                    </div>
                  </div>
                ) : flushJobId ? (
                  <div className="space-y-3 py-2">
                    <div className="text-sm text-muted-foreground">
                      {flushJob?.phase === "clearing_dependencies"
                        ? "Clearing related data (sends, stats, logs)..."
                        : flushJob?.phase === "deleting_subscribers"
                        ? "Deleting subscribers in batches..."
                        : "Preparing deletion..."}
                    </div>
                    <Progress 
                      value={flushJob?.totalRows ? (flushJob.processedRows / flushJob.totalRows) * 100 : 0} 
                      className="h-2"
                      data-testid="progress-flush"
                    />
                    <div className="text-sm font-medium text-center">
                      {flushJob?.processedRows?.toLocaleString() || 0} / {flushJob?.totalRows?.toLocaleString() || data?.total?.toLocaleString() || 0} rows deleted
                    </div>
                  </div>
                ) : (
                  <span>
                    This action cannot be undone. This will permanently delete all{" "}
                    <strong>{data?.total?.toLocaleString() || 0}</strong> subscribers from your email list.
                  </span>
                )}
              </div>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            {flushFinishedState === "failed" ? (
              <Button
                variant="outline"
                onClick={() => {
                  setFlushJobId(null);
                  setShowFlushConfirm(false);
                  setFlushFinishedState(null);
                  queryClient.invalidateQueries({ queryKey: ["/api/subscribers"] });
                }}
                data-testid="button-close-flush-error"
              >
                Close
              </Button>
            ) : flushFinishedState === "completed" || flushFinishedState === "cancelled" ? null : flushJobId ? (
              <Button
                variant="outline"
                onClick={() => cancelFlushMutation.mutate(flushJobId)}
                disabled={cancelFlushMutation.isPending}
                data-testid="button-cancel-flush-job"
              >
                {cancelFlushMutation.isPending ? "Cancelling..." : "Cancel Deletion"}
              </Button>
            ) : (
              <>
                <AlertDialogCancel data-testid="button-cancel-flush">Cancel</AlertDialogCancel>
                <AlertDialogAction
                  onClick={(e) => {
                    e.preventDefault();
                    flushAllMutation.mutate();
                  }}
                  disabled={flushAllMutation.isPending}
                  className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
                  data-testid="button-confirm-flush"
                >
                  {flushAllMutation.isPending ? "Starting..." : "Yes, delete all"}
                </AlertDialogAction>
              </>
            )}
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <Dialog open={showBulkDelete} onOpenChange={(open) => { if (!open) resetBulkDelete(); }}>
        <DialogContent className="max-w-lg">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <UserMinus className="h-5 w-5" />
              Bulk Delete Subscribers
            </DialogTitle>
            <DialogDescription>
              Delete specific subscribers by providing a list of email addresses.
            </DialogDescription>
          </DialogHeader>

          {bulkDeleteResult ? (
            <div className="space-y-4 py-2">
              <div className="flex items-center gap-3 p-4 rounded-lg bg-amber-500/10 border border-amber-500/20">
                <CheckCircle2 className="h-8 w-8 text-amber-600 shrink-0" />
                <div>
                  <p className="font-medium" data-testid="text-bulk-delete-result">
                    Deleted {bulkDeleteResult.deleted.toLocaleString()} subscriber{bulkDeleteResult.deleted !== 1 ? "s" : ""}
                  </p>
                  {bulkDeleteResult.notFound > 0 && (
                    <p className="text-sm text-muted-foreground">
                      {bulkDeleteResult.notFound.toLocaleString()} email{bulkDeleteResult.notFound !== 1 ? "s were" : " was"} not found in the database.
                    </p>
                  )}
                </div>
              </div>
              <DialogFooter>
                <Button onClick={resetBulkDelete} data-testid="button-bulk-delete-done">Done</Button>
              </DialogFooter>
            </div>
          ) : bulkDeletePreview ? (
            <div className="space-y-4 py-2">
              <div className="p-4 rounded-lg bg-destructive/10 border border-destructive/20 space-y-2">
                <div className="flex items-center gap-2">
                  <AlertTriangle className="h-5 w-5 text-destructive shrink-0" />
                  <p className="font-medium">Confirm deletion</p>
                </div>
                <p className="text-sm" data-testid="text-bulk-delete-preview">
                  <strong>{bulkDeletePreview.matched.toLocaleString()}</strong> of {bulkDeletePreview.total.toLocaleString()} emails matched subscribers in your database.
                  {bulkDeletePreview.notFound > 0 && (
                    <span className="text-muted-foreground"> ({bulkDeletePreview.notFound.toLocaleString()} not found)</span>
                  )}
                </p>
                <p className="text-sm text-muted-foreground">This action cannot be undone.</p>
              </div>
              <DialogFooter>
                <Button variant="outline" onClick={() => setBulkDeletePreview(null)} data-testid="button-bulk-delete-back">
                  Back
                </Button>
                <Button
                  variant="destructive"
                  onClick={() => bulkDeleteConfirmMutation.mutate(bulkDeleteParsed)}
                  disabled={bulkDeleteConfirmMutation.isPending || bulkDeletePreview.matched === 0}
                  data-testid="button-bulk-delete-confirm"
                >
                  {bulkDeleteConfirmMutation.isPending ? (
                    <><Loader2 className="h-4 w-4 mr-2 animate-spin" />Deleting...</>
                  ) : (
                    `Delete ${bulkDeletePreview.matched.toLocaleString()} subscriber${bulkDeletePreview.matched !== 1 ? "s" : ""}`
                  )}
                </Button>
              </DialogFooter>
            </div>
          ) : (
            <div className="space-y-4">
              <Tabs defaultValue="paste">
                <TabsList className="w-full">
                  <TabsTrigger value="paste" className="flex-1" data-testid="tab-paste-emails">Paste Emails</TabsTrigger>
                  <TabsTrigger value="csv" className="flex-1" data-testid="tab-upload-csv">Upload CSV</TabsTrigger>
                </TabsList>
                <TabsContent value="paste" className="space-y-3 mt-3">
                  <Textarea
                    placeholder={"Enter email addresses, one per line:\n\nuser1@example.com\nuser2@example.com\nuser3@example.com"}
                    value={bulkDeleteEmails}
                    onChange={(e) => {
                      setBulkDeleteEmails(e.target.value);
                      setBulkDeleteParsed(parseEmailList(e.target.value));
                    }}
                    rows={8}
                    className="font-mono text-sm"
                    data-testid="textarea-bulk-delete-emails"
                  />
                  <p className="text-xs text-muted-foreground">
                    Separate emails by newlines, commas, or semicolons.
                    {bulkDeleteParsed.length > 0 && (
                      <span className="font-medium text-foreground"> {bulkDeleteParsed.length.toLocaleString()} email{bulkDeleteParsed.length !== 1 ? "s" : ""} detected.</span>
                    )}
                  </p>
                </TabsContent>
                <TabsContent value="csv" className="space-y-3 mt-3">
                  <div className="border-2 border-dashed rounded-lg p-6 text-center">
                    <Upload className="h-8 w-8 mx-auto mb-2 text-muted-foreground" />
                    <p className="text-sm text-muted-foreground mb-3">
                      Upload a CSV file with an <code className="bg-muted px-1 rounded">email</code> column
                    </p>
                    <Button variant="outline" size="sm" asChild>
                      <label className="cursor-pointer" data-testid="button-upload-csv">
                        Choose File
                        <input
                          type="file"
                          accept=".csv,.txt"
                          className="hidden"
                          onChange={handleCsvUpload}
                        />
                      </label>
                    </Button>
                  </div>
                  {bulkDeleteParsed.length > 0 && (
                    <p className="text-sm text-muted-foreground">
                      <span className="font-medium text-foreground">{bulkDeleteParsed.length.toLocaleString()} email{bulkDeleteParsed.length !== 1 ? "s" : ""}</span> parsed from file.
                    </p>
                  )}
                </TabsContent>
              </Tabs>
              <DialogFooter>
                <Button variant="outline" onClick={resetBulkDelete}>Cancel</Button>
                <Button
                  variant="destructive"
                  onClick={() => {
                    const emails = bulkDeleteParsed.length > 0 ? bulkDeleteParsed : parseEmailList(bulkDeleteEmails);
                    if (emails.length === 0) {
                      toast({ title: "No emails", description: "Please enter or upload at least one email address.", variant: "destructive" });
                      return;
                    }
                    setBulkDeleteParsed(emails);
                    bulkDeletePreviewMutation.mutate(emails);
                  }}
                  disabled={bulkDeletePreviewMutation.isPending}
                  data-testid="button-bulk-delete-preview"
                >
                  {bulkDeletePreviewMutation.isPending ? (
                    <><Loader2 className="h-4 w-4 mr-2 animate-spin" />Checking...</>
                  ) : (
                    "Check & Delete"
                  )}
                </Button>
              </DialogFooter>
            </div>
          )}
        </DialogContent>
      </Dialog>

      <Dialog open={showSaveSegmentDialog} onOpenChange={setShowSaveSegmentDialog}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <Filter className="h-5 w-5" />
              Save Search as Segment
            </DialogTitle>
            <DialogDescription>
              Create a segment from your current search "{search}". This will match subscribers by email or tag containing this term.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-4">
            <div className="space-y-2">
              <Label htmlFor="segment-name">Segment Name</Label>
              <Input
                id="segment-name"
                placeholder="e.g., Gmail Users"
                value={segmentName}
                onChange={(e) => setSegmentName(e.target.value)}
                onKeyDown={(e) => e.key === "Enter" && handleSaveAsSegment()}
                data-testid="input-save-segment-name"
              />
            </div>
            <div className="text-sm text-muted-foreground space-y-1">
              <p>Rules that will be created:</p>
              <div className="flex flex-wrap gap-1 items-center">
                <Badge variant="secondary" className="text-xs">Email contains "{search}"</Badge>
                <Badge variant="outline" className="text-xs">OR</Badge>
                <Badge variant="secondary" className="text-xs">Tag contains "{search.toUpperCase()}"</Badge>
                <Badge variant="outline" className="text-xs">OR</Badge>
                <Badge variant="secondary" className="text-xs">Ref is "{search.toUpperCase()}"</Badge>
              </div>
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setShowSaveSegmentDialog(false)}>
              Cancel
            </Button>
            <Button
              onClick={handleSaveAsSegment}
              disabled={saveAsSegmentMutation.isPending || !segmentName.trim()}
              data-testid="button-confirm-save-segment"
            >
              {saveAsSegmentMutation.isPending ? "Creating..." : "Create Segment"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <PressureDialog subscriber={pressureSubscriber} onClose={() => setPressureSubscriber(null)} />
    </div>
  );
}

function PressureDialog({ subscriber, onClose }: { subscriber: Subscriber | null; onClose: () => void }) {
  const open = !!subscriber;
  // Task #145 R16: distinguish "subscriber not found" (404) from a
  // generic failure so the user gets an actionable empty-state instead
  // of a perpetual skeleton.
  type PressurePayload = {
    email: string;
    lastSentAt: string | null;
    nextEligibleAt: string;
    hoursUntilEligible: number;
    windowHours: number;
    upcomingDeferred: Array<{ campaign_id: string; campaign_name: string; eligible_at: string; status: string }>;
  };
  type PressureResult = { kind: "ok"; data: PressurePayload } | { kind: "notFound" };
  const { data, isLoading, error } = useQuery<PressureResult>({
    queryKey: ["/api/subscribers", subscriber?.id, "pressure"],
    queryFn: async () => {
      const r = await fetch(`/api/subscribers/${subscriber!.id}/pressure`, { credentials: "include" });
      if (r.status === 404) return { kind: "notFound" };
      if (!r.ok) throw new Error(`Pressure lookup failed (${r.status})`);
      return { kind: "ok", data: (await r.json()) as PressurePayload };
    },
    enabled: open,
    retry: false,
  });
  const notFound = data?.kind === "notFound";
  const payload: PressurePayload | null = data?.kind === "ok" ? data.data : null;
  return (
    <Dialog open={open} onOpenChange={(o) => { if (!o) onClose(); }}>
      <DialogContent className="max-w-lg" data-testid="dialog-pressure">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2"><Clock className="h-4 w-4" /> Pressure status</DialogTitle>
          <DialogDescription>Marketing pressure window enforcement for this contact.</DialogDescription>
        </DialogHeader>
        {isLoading ? (
          <div className="space-y-2"><Skeleton className="h-6 w-full" /><Skeleton className="h-6 w-full" /></div>
        ) : error ? (
          <div className="text-sm text-destructive py-6 text-center" data-testid="text-pressure-error">
            Could not load pressure status. {(error as Error).message}
          </div>
        ) : notFound ? (
          <div className="text-sm text-muted-foreground py-6 text-center" data-testid="text-pressure-not-found">
            This subscriber no longer exists or was deleted.
          </div>
        ) : !payload ? (
          <div className="space-y-2"><Skeleton className="h-6 w-full" /><Skeleton className="h-6 w-full" /></div>
        ) : (
          <div className="space-y-4 text-sm">
            <div className="grid grid-cols-2 gap-3">
              <div className="rounded-md border p-3">
                <div className="text-xs text-muted-foreground">Window</div>
                <div className="font-semibold tabular-nums" data-testid="text-pressure-window">{payload.windowHours}h</div>
              </div>
              <div className="rounded-md border p-3">
                <div className="text-xs text-muted-foreground">Hours until eligible</div>
                <div className="font-semibold tabular-nums" data-testid="text-pressure-hours">{payload.hoursUntilEligible}</div>
              </div>
              <div className="rounded-md border p-3 col-span-2">
                <div className="text-xs text-muted-foreground">Last sent (any campaign)</div>
                <div className="font-mono text-xs" data-testid="text-pressure-last-sent">{payload.lastSentAt ? new Date(payload.lastSentAt).toLocaleString() : "Never"}</div>
              </div>
              <div className="rounded-md border p-3 col-span-2">
                <div className="text-xs text-muted-foreground">Next eligible at</div>
                <div className="font-mono text-xs" data-testid="text-pressure-next">{new Date(payload.nextEligibleAt).toLocaleString()}</div>
              </div>
            </div>
            <div>
              <div className="text-xs text-muted-foreground mb-1">Upcoming deferred sends ({payload.upcomingDeferred?.length ?? 0})</div>
              <div className="max-h-48 overflow-auto rounded-md border">
                <table className="w-full text-xs">
                  <tbody>
                    {(payload.upcomingDeferred ?? []).map((u) => (
                      <tr key={u.campaign_id + u.eligible_at} className="border-b" data-testid={`row-upcoming-${u.campaign_id}`}>
                        <td className="p-2">{u.campaign_name}</td>
                        <td className="p-2 text-muted-foreground">{new Date(u.eligible_at).toLocaleString()}</td>
                      </tr>
                    ))}
                    {(payload.upcomingDeferred ?? []).length === 0 && (
                      <tr><td className="p-3 text-center text-muted-foreground" colSpan={2}>No deferred sends</td></tr>
                    )}
                  </tbody>
                </table>
              </div>
            </div>
          </div>
        )}
        <DialogFooter>
          <Button variant="outline" onClick={onClose} data-testid="button-close-pressure">Close</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
