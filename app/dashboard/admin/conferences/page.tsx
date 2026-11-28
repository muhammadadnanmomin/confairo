"use client";

import { useEffect, useState } from "react";
import RoleGuard from "@/lib/auth/RoleGuard";
import { createClient } from "@/lib/supabase/client";

import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from "@/components/ui/dialog";
import { Textarea } from "@/components/ui/textarea";
import { toast } from "@/components/ui/use-toast";

import {
  Calendar,
  User,
  Eye,
  EyeOff,
  CheckCircle,
  XCircle,
  Clock,
  AlertTriangle,
  History,
  ShieldAlert,
  FileText,
  Lock,
} from "lucide-react";

export default function AdminConferencesPage() {
  const [loading, setLoading] = useState(true);
  const [conferences, setConferences] = useState<any[]>([]);
  const [currentUserId, setCurrentUserId] = useState<string | null>(null);

  // Review Dialog State
  const [reviewConf, setReviewConf] = useState<any | null>(null);
  const [reviewAction, setReviewAction] = useState<"approve" | "reject">("approve");
  const [rejectionReason, setRejectionReason] = useState("");
  const [internalNotes, setInternalNotes] = useState("");
  const [submittingReview, setSubmittingReview] = useState(false);

  // Audit History Dialog State
  const [historyConf, setHistoryConf] = useState<any | null>(null);
  const [historyLogs, setHistoryLogs] = useState<any[]>([]);
  const [historyNotes, setHistoryNotes] = useState<any[]>([]);
  const [loadingHistory, setLoadingHistory] = useState(false);

  const supabase = createClient();

  /* Load conferences */
  async function loadConferences() {
    setLoading(true);

    const { data: { session } } = await supabase.auth.getSession();
    if (session?.user) {
      setCurrentUserId(session.user.id);
    }

    const { data, error } = await supabase
      .from("conferences")
      .select(`
        id,
        title,
        short_name,
        venue,
        start_date,
        end_date,
        is_published,
        moderation_status,
        rejection_reason,
        submitted_at,
        reviewed_at,
        reviewed_by,
        created_at,
        organizer_id,
        profiles (
          full_name,
          email
        )
      `)
      .order("created_at", { ascending: false });

    if (error) {
      console.error(error);
      setLoading(false);
      return;
    }

    setConferences(data || []);
    setLoading(false);
  }

  /* Submit Review Decision */
  async function handleReviewSubmit() {
    if (!reviewConf) return;

    if (reviewAction === "reject" && !rejectionReason.trim()) {
      toast({
        variant: "destructive",
        title: "Rejection reason required",
        description: "Please provide detailed feedback for the organizer.",
      });
      return;
    }

    setSubmittingReview(true);
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session?.access_token) return;

      const res = await fetch("/api/admin/conferences/review", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${session.access_token}`,
        },
        body: JSON.stringify({
          conferenceId: reviewConf.id,
          action: reviewAction,
          rejectionReason: reviewAction === "reject" ? rejectionReason.trim() : undefined,
          internalNotes: internalNotes.trim() || undefined,
        }),
      });

      const result = await res.json();
      if (!res.ok) {
        toast({
          variant: "destructive",
          title: "Review action failed",
          description: result.detail || result.error || "Failed to process review decision.",
        });
        return;
      }

      toast({
        title: reviewAction === "approve" ? "Conference Approved" : "Revisions Requested",
        description:
          reviewAction === "approve"
            ? "Conference approved and ready for organizer publication."
            : "Feedback sent to organizer. Conference marked as rejected.",
      });

      setReviewConf(null);
      setRejectionReason("");
      setInternalNotes("");
      loadConferences();
    } catch {
      toast({
        variant: "destructive",
        title: "Network error",
        description: "Failed to connect to moderation review service.",
      });
    } finally {
      setSubmittingReview(false);
    }
  }

  /* Load Audit Logs & Internal Notes */
  async function openHistory(conf: any) {
    setHistoryConf(conf);
    setLoadingHistory(true);

    try {
      // 1. Fetch moderation logs
      const { data: logs } = await supabase
        .from("conference_moderation_logs")
        .select("*")
        .eq("conference_id", conf.id)
        .order("created_at", { ascending: false });

      // 2. Fetch internal notes (admin RLS allows this)
      const { data: notes } = await supabase
        .from("conference_internal_notes")
        .select("*")
        .eq("conference_id", conf.id)
        .order("created_at", { ascending: false });

      setHistoryLogs(logs || []);
      setHistoryNotes(notes || []);
    } catch (err) {
      console.error("Failed to load audit history:", err);
    } finally {
      setLoadingHistory(false);
    }
  }

  /* Toggle publish — via secure server API */
  async function togglePublish(id: string, value: boolean) {
    const { data: { session } } = await supabase.auth.getSession();
    if (!session?.access_token) return;

    try {
      const res = await fetch("/api/organizer/publish", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${session.access_token}`,
        },
        body: JSON.stringify({ conferenceId: id, publish: value }),
      });

      const result = await res.json();
      if (!res.ok) {
        toast({
          variant: "destructive",
          title: "Publish failed",
          description: result.detail || result.error || "Cannot publish conference.",
        });
        return;
      }

      toast({
        title: value ? "Conference Published" : "Conference Unpublished",
        description: value ? "Conference is now publicly live." : "Conference has been unpublished.",
      });
      loadConferences();
    } catch {
      toast({
        variant: "destructive",
        title: "Network error",
        description: "Could not reach server to change publication state.",
      });
    }
  }

  useEffect(() => {
    loadConferences();
  }, []);

  return (
    <RoleGuard adminOnly={true}>
      <div className="space-y-8 max-w-7xl">
        {/* Header */}
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <div>
            <h1 className="text-3xl font-bold">Conference Moderation Queue</h1>
            <p className="text-muted-foreground mt-1">
              Review submissions, enforce academic standards, and audit publication eligibility
            </p>
          </div>

          <Button variant="outline" size="sm" onClick={loadConferences} className="shrink-0">
            Refresh Queue
          </Button>
        </div>

        {/* Main Table */}
        <Card className="p-4 overflow-x-auto shadow-sm">
          {loading && (
            <p className="text-sm text-muted-foreground p-4">Loading moderation queue...</p>
          )}

          {!loading && conferences.length === 0 && (
            <p className="text-sm text-muted-foreground p-4">No conferences found.</p>
          )}

          {!loading && conferences.length > 0 && (
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b text-left text-muted-foreground">
                  <th className="py-3 px-2">Conference</th>
                  <th className="py-3 px-2">Organizer</th>
                  <th className="py-3 px-2">Dates</th>
                  <th className="py-3 px-2">Moderation</th>
                  <th className="py-3 px-2">Publication</th>
                  <th className="py-3 px-2 text-right">Actions</th>
                </tr>
              </thead>

              <tbody>
                {conferences.map((c) => {
                  const isSelfOrganized = currentUserId && c.organizer_id === currentUserId;

                  return (
                    <tr key={c.id} className="border-b last:border-0 hover:bg-muted/30">
                      {/* Title & Short Name */}
                      <td className="py-3 px-2">
                        <div className="font-medium text-foreground">{c.title}</div>
                        {c.short_name && (
                          <span className="text-xs text-muted-foreground">{c.short_name}</span>
                        )}
                      </td>

                      {/* Organizer */}
                      <td className="py-3 px-2">
                        <div className="flex items-center gap-2">
                          <User className="h-4 w-4 text-muted-foreground shrink-0" />
                          <div className="text-xs">
                            <p className="font-medium">{c.profiles?.full_name || "—"}</p>
                            <p className="text-muted-foreground">{c.profiles?.email}</p>
                          </div>
                        </div>
                        {isSelfOrganized && (
                          <div className="mt-1 flex items-center gap-1 text-[11px] text-amber-600 dark:text-amber-400 font-medium">
                            <ShieldAlert className="h-3 w-3" />
                            Organized by you
                          </div>
                        )}
                      </td>

                      {/* Dates */}
                      <td className="py-3 px-2 text-xs text-muted-foreground whitespace-nowrap">
                        <div className="flex items-center gap-1">
                          <Calendar className="h-3 w-3" />
                          {c.start_date || "—"} → {c.end_date || "—"}
                        </div>
                      </td>

                      {/* Moderation Status */}
                      <td className="py-3 px-2">
                        {c.moderation_status === "approved" ? (
                          <Badge className="bg-success-surface text-success border border-success/30 hover:bg-success-surface gap-1">
                            <CheckCircle className="h-3 w-3" />
                            Approved
                          </Badge>
                        ) : c.moderation_status === "pending_review" ? (
                          <Badge className="bg-info-surface text-info border border-info/30 hover:bg-info-surface gap-1 animate-pulse">
                            <Clock className="h-3 w-3" />
                            Pending Review
                          </Badge>
                        ) : c.moderation_status === "rejected" ? (
                          <Badge className="bg-destructive/10 text-destructive border border-destructive/30 hover:bg-destructive/10 gap-1">
                            <XCircle className="h-3 w-3" />
                            Rejected
                          </Badge>
                        ) : (
                          <Badge className="bg-muted text-muted-foreground border-border hover:bg-muted">
                            Draft
                          </Badge>
                        )}
                      </td>

                      {/* Publication Status */}
                      <td className="py-3 px-2">
                        {c.is_published ? (
                          <Badge className="bg-emerald-500/10 text-emerald-600 border border-emerald-500/30 gap-1">
                            <Eye className="h-3 w-3" />
                            Published
                          </Badge>
                        ) : (
                          <Badge variant="outline" className="text-muted-foreground">
                            Unpublished
                          </Badge>
                        )}
                      </td>

                      {/* Actions */}
                      <td className="py-3 px-2 text-right">
                        <div className="flex items-center justify-end gap-1.5 flex-wrap">
                          {/* Review Button for Pending Conferences */}
                          {c.moderation_status === "pending_review" && (
                            <>
                              {isSelfOrganized ? (
                                <Button
                                  size="sm"
                                  variant="ghost"
                                  disabled
                                  className="gap-1 text-xs opacity-60 cursor-not-allowed"
                                  title="Anti-self-approval rule prevents reviewing your own conference"
                                >
                                  <Lock className="h-3.5 w-3.5 text-muted-foreground" />
                                  Self-Review Blocked
                                </Button>
                              ) : (
                                <Button
                                  size="sm"
                                  onClick={() => {
                                    setReviewConf(c);
                                    setReviewAction("approve");
                                    setRejectionReason("");
                                    setInternalNotes("");
                                  }}
                                  className="gap-1.5 bg-primary hover:bg-primary/90"
                                >
                                  <Clock className="h-3.5 w-3.5" />
                                  Review
                                </Button>
                              )}
                            </>
                          )}

                          {/* Publish/Unpublish for Approved Conferences */}
                          {c.moderation_status === "approved" && (
                            <>
                              {c.is_published ? (
                                <Button
                                  size="sm"
                                  variant="outline"
                                  onClick={() => togglePublish(c.id, false)}
                                  className="gap-1 text-xs"
                                >
                                  <EyeOff className="h-3.5 w-3.5" />
                                  Unpublish
                                </Button>
                              ) : (
                                <Button
                                  size="sm"
                                  variant="outline"
                                  onClick={() => togglePublish(c.id, true)}
                                  className="gap-1 text-xs text-emerald-600 border-emerald-500/30 hover:bg-emerald-500/10"
                                >
                                  <Eye className="h-3.5 w-3.5" />
                                  Publish
                                </Button>
                              )}
                            </>
                          )}

                          {/* Audit History & Internal Notes */}
                          <Button
                            size="sm"
                            variant="ghost"
                            onClick={() => openHistory(c)}
                            title="View Moderation Logs & Internal Notes"
                          >
                            <History className="h-3.5 w-3.5" />
                          </Button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
        </Card>

        {/* ============================================================ */}
        {/*  Moderation Review Dialog                                     */}
        {/* ============================================================ */}
        <Dialog
          open={!!reviewConf}
          onOpenChange={(open) => {
            if (!open) {
              setReviewConf(null);
              setRejectionReason("");
              setInternalNotes("");
            }
          }}
        >
          <DialogContent className="sm:max-w-lg">
            <DialogHeader>
              <DialogTitle>Moderation Review</DialogTitle>
              <DialogDescription>
                Evaluate submission details and record an administrative review decision.
              </DialogDescription>
            </DialogHeader>

            {reviewConf && (
              <div className="space-y-4 py-2">
                {/* Conference Summary */}
                <div className="rounded-lg border bg-muted/40 p-3 space-y-1.5 text-xs">
                  <div className="font-semibold text-sm text-foreground">{reviewConf.title}</div>
                  <div className="text-muted-foreground">
                    Organizer: {reviewConf.profiles?.full_name} ({reviewConf.profiles?.email})
                  </div>
                  <div className="text-muted-foreground">
                    Dates: {reviewConf.start_date} → {reviewConf.end_date} | Venue: {reviewConf.venue || "TBD"}
                  </div>
                </div>

                {/* Decision Toggle */}
                <div>
                  <label className="text-xs font-semibold mb-2 block uppercase tracking-wider text-muted-foreground">
                    Review Decision
                  </label>
                  <div className="grid grid-cols-2 gap-2">
                    <Button
                      type="button"
                      variant={reviewAction === "approve" ? "default" : "outline"}
                      className={`gap-1.5 ${reviewAction === "approve" ? "bg-emerald-600 hover:bg-emerald-700 text-white" : ""}`}
                      onClick={() => setReviewAction("approve")}
                    >
                      <CheckCircle className="h-4 w-4" />
                      Approve Conference
                    </Button>
                    <Button
                      type="button"
                      variant={reviewAction === "reject" ? "destructive" : "outline"}
                      className="gap-1.5"
                      onClick={() => setReviewAction("reject")}
                    >
                      <XCircle className="h-4 w-4" />
                      Request Revisions
                    </Button>
                  </div>
                </div>

                {/* Rejection Reason (Mandatory if Reject) */}
                {reviewAction === "reject" && (
                  <div className="space-y-1.5">
                    <label className="text-xs font-medium text-destructive flex items-center gap-1">
                      <AlertTriangle className="h-3.5 w-3.5" />
                      Rejection Reason (Visible to Organizer) *
                    </label>
                    <Textarea
                      placeholder="Specify clearly what corrections or additional information the organizer must provide..."
                      value={rejectionReason}
                      onChange={(e) => setRejectionReason(e.target.value)}
                      rows={3}
                      className="border-destructive/40 focus-visible:ring-destructive"
                    />
                  </div>
                )}

                {/* Internal Notes (Admin-only) */}
                <div className="space-y-1.5">
                  <label className="text-xs font-medium text-muted-foreground flex items-center gap-1">
                    <Lock className="h-3 w-3" />
                    Internal Moderator Notes (Admin Only — Private)
                  </label>
                  <Textarea
                    placeholder="Confidential notes, verification links, or moderator assessment..."
                    value={internalNotes}
                    onChange={(e) => setInternalNotes(e.target.value)}
                    rows={2}
                  />
                </div>
              </div>
            )}

            <DialogFooter className="gap-2 sm:justify-between">
              <Button
                variant="outline"
                onClick={() => {
                  setReviewConf(null);
                  setRejectionReason("");
                  setInternalNotes("");
                }}
                disabled={submittingReview}
              >
                Cancel
              </Button>
              <Button
                onClick={handleReviewSubmit}
                disabled={submittingReview}
                className={reviewAction === "approve" ? "bg-emerald-600 hover:bg-emerald-700 text-white" : "bg-destructive text-destructive-foreground"}
              >
                {submittingReview
                  ? "Processing..."
                  : reviewAction === "approve"
                  ? "Confirm Approval"
                  : "Confirm Rejection"}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>

        {/* ============================================================ */}
        {/*  Audit History & Private Notes Dialog                         */}
        {/* ============================================================ */}
        <Dialog
          open={!!historyConf}
          onOpenChange={(open) => {
            if (!open) {
              setHistoryConf(null);
              setHistoryLogs([]);
              setHistoryNotes([]);
            }
          }}
        >
          <DialogContent className="sm:max-w-2xl max-h-[85vh] flex flex-col">
            <DialogHeader>
              <DialogTitle className="flex items-center gap-2">
                <History className="h-5 w-5" />
                Moderation Audit Trail & Private Notes
              </DialogTitle>
              <DialogDescription>
                Server-controlled append-only logs and confidential administrator assessments for &ldquo;{historyConf?.title}&rdquo;.
              </DialogDescription>
            </DialogHeader>

            <div className="flex-1 overflow-y-auto space-y-6 py-2">
              {loadingHistory && (
                <p className="text-sm text-muted-foreground text-center py-6">
                  Loading audit logs and private notes...
                </p>
              )}

              {/* Private Internal Notes */}
              {!loadingHistory && (
                <div>
                  <h4 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground mb-2 flex items-center gap-1.5">
                    <Lock className="h-3.5 w-3.5 text-amber-500" />
                    Private Moderator Notes ({historyNotes.length})
                  </h4>

                  {historyNotes.length === 0 ? (
                    <p className="text-xs text-muted-foreground italic bg-muted/40 p-3 rounded">
                      No internal notes recorded for this conference.
                    </p>
                  ) : (
                    <div className="space-y-2">
                      {historyNotes.map((note) => (
                        <div key={note.id} className="p-3 rounded-lg border bg-amber-500/5 border-amber-500/20 text-xs">
                          <p className="text-foreground">{note.note}</p>
                          <p className="text-[10px] text-muted-foreground mt-1.5">
                            Recorded: {new Date(note.created_at).toLocaleString()}
                          </p>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}

              {/* Append-Only Moderation Audit Logs */}
              {!loadingHistory && (
                <div>
                  <h4 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground mb-2 flex items-center gap-1.5">
                    <FileText className="h-3.5 w-3.5" />
                    Audit Logs ({historyLogs.length})
                  </h4>

                  {historyLogs.length === 0 ? (
                    <p className="text-xs text-muted-foreground italic bg-muted/40 p-3 rounded">
                      No audit events recorded yet.
                    </p>
                  ) : (
                    <div className="space-y-2">
                      {historyLogs.map((log) => (
                        <div key={log.id} className="p-3 rounded-lg border bg-muted/20 text-xs space-y-1">
                          <div className="flex items-center justify-between">
                            <span className="font-semibold uppercase text-[11px] text-primary">
                              {log.action}
                            </span>
                            <span className="text-[10px] text-muted-foreground">
                              {new Date(log.created_at).toLocaleString()}
                            </span>
                          </div>

                          <div className="text-muted-foreground text-[11px]">
                            Transition: <span className="font-mono">{log.previous_status || "—"}</span> → <span className="font-mono font-medium text-foreground">{log.new_status || "—"}</span>
                          </div>

                          {log.feedback && (
                            <div className="mt-1 bg-muted/50 p-2 rounded text-foreground">
                              <span className="font-medium">Feedback:</span> {log.feedback}
                            </div>
                          )}

                          <div className="text-[10px] text-muted-foreground">
                            Actor: {log.actor_role} ({log.actor_id})
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}
            </div>

            <DialogFooter>
              <Button variant="outline" onClick={() => setHistoryConf(null)}>
                Close
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      </div>
    </RoleGuard>
  );
}
