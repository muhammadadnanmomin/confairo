"use client";

import { useState, useEffect, useMemo } from "react";

import { createClient } from "@/lib/supabase/client";

import { useProfile } from "@/lib/auth/useProfile";
import { useOrganization } from "@/lib/organizations/useOrganization";
import { usePlan } from "@/lib/plans/usePlan";
import { getMyConferenceIds } from "@/lib/conference/getMyConferenceIds";
import UpgradeModal from "@/components/upgrade/UpgradeModal";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Card } from "@/components/ui/card";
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
import Link from "next/link";

import ShareConference from "@/components/shared/ShareConference";
import { PublishVerificationDialog } from "@/components/verification/PublishVerificationDialog";
import { VerificationRequestDialog } from "@/components/verification/VerificationRequestDialog";

import {
  Calendar,
  Eye,
  EyeOff,
  Trash2,
  Plus,
  Search,
  Monitor,
  Users,
  CreditCard,
  CheckCircle,
  XCircle,
  Tag,
  AlertTriangle,
  Pencil,
  Share2,
  ExternalLink,
  Sparkles,
  Lock,
  Crown,
  UserCheck,
  Clock,
  Send,
} from "lucide-react";

const supabase = createClient();

/* ------------------------------------------------------------------ */
/*  Helpers                                                            */
/* ------------------------------------------------------------------ */

function formatDate(date: string | null) {
  if (!date) return "—";
  return new Date(date).toLocaleDateString("en-IN", {
    day: "numeric",
    month: "short",
    year: "numeric",
  });
}

function getCurrencySymbol(currency: string | null) {
  switch (currency) {
    case "USD":
      return "$";
    case "EUR":
      return "€";
    case "INR":
    default:
      return "₹";
  }
}

/* ------------------------------------------------------------------ */
/*  Page                                                               */
/* ------------------------------------------------------------------ */

export default function OrganizerConferences() {
  const { profile } = useProfile();
  const { organization } = useOrganization();
  const plan = usePlan();
  const [showUpgradeModal, setShowUpgradeModal] = useState(false);

  const [conferences, setConferences] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [searchQuery, setSearchQuery] = useState("");
  const [shareDialogConf, setShareDialogConf] = useState<{ id: string; title: string } | null>(null);
  const [showPublishBlockDialog, setShowPublishBlockDialog] = useState(false);
  const [showVerificationRequestDialog, setShowVerificationRequestDialog] = useState(false);
  const [blockedConferenceTitle, setBlockedConferenceTitle] = useState<string | null>(null);
  const [ownerConferenceIds, setOwnerConferenceIds] = useState<Set<string>>(new Set());
  const [conferenceRoles, setConferenceRoles] = useState<Record<string, "owner" | "organizer">>({});
  const [roleFilter, setRoleFilter] = useState<"all" | "owned" | "co-organized">("all");
  const [submitReviewConf, setSubmitReviewConf] = useState<{ id: string; title: string; isResubmit: boolean } | null>(null);
  const [submitNotes, setSubmitNotes] = useState("");
  const [submittingReview, setSubmittingReview] = useState(false);

  /* Load conferences */
  async function loadConferences() {
    if (!profile) return;

    setLoading(true);

    const myIds = await getMyConferenceIds(profile.id, organization?.id);

    if (myIds.length === 0) {
      setConferences([]);
      setLoading(false);
      return;
    }

    const { data, error } = await supabase
      .from("conferences")
      .select("*")
      .in("id", myIds)
      .order("created_at", { ascending: false });

    if (!error) {
      setConferences(data || []);

      // Build role map for each conference
      const ownedSet = new Set<string>();
      const roles: Record<string, "owner" | "organizer"> = {};

      (data || []).forEach((c: any) => {
        if (c.organizer_id === profile.id) {
          ownedSet.add(c.id);
          roles[c.id] = "owner";
        }
      });

      // Batch-fetch co-organizer roles (for conferences where user is NOT the owner)
      const nonOwnedIds = (data || []).filter((c: any) => c.organizer_id !== profile.id).map((c: any) => c.id);

      if (nonOwnedIds.length > 0) {
        const { data: coOrgRows } = await supabase
          .from("conference_organizers")
          .select("conference_id, role")
          .eq("user_id", profile.id)
          .in("conference_id", nonOwnedIds);

        (coOrgRows || []).forEach((row: any) => {
          if (!roles[row.conference_id]) {
            roles[row.conference_id] = row.role === "owner" ? "owner" : "organizer";
          }
        });
      }

      setOwnerConferenceIds(ownedSet);
      setConferenceRoles(roles);
    }

    setLoading(false);
  }

  useEffect(() => {
    loadConferences();
  }, [profile, organization]);

  /* Publish / Unpublish — via secure server API */
  async function togglePublish(id: string, value: boolean) {
    const { data: { session } } = await supabase.auth.getSession();
    if (!session?.access_token) {
      toast({
        variant: "destructive",
        title: "Not authenticated",
        description: "Please sign in to continue.",
      });
      return;
    }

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
        // Intercept verification-required 403 on publish attempt (Phase 3C)
        if (value && res.status === 403 && result.error === "Organizer verification required") {
          const conf = conferences.find((c) => c.id === id);
          setBlockedConferenceTitle(conf?.title || "Conference");
          setShowPublishBlockDialog(true);
          return;
        }

        toast({
          variant: "destructive",
          title: res.status === 403
            ? "Cannot publish"
            : "Update failed",
          description: result.detail || result.error || "Unknown error",
        });
        return;
      }

      // On publish → show share popup instead of plain toast
      if (value) {
        const conf = conferences.find((c) => c.id === id);
        setShareDialogConf({ id, title: conf?.title || "Conference" });
      } else {
        toast({
          title: "Unpublished",
          description: "Conference is now in draft mode.",
        });
      }

      loadConferences();
    } catch {
      toast({
        variant: "destructive",
        title: "Network error",
        description: "Could not reach the server. Please try again.",
      });
    }
  }

  /* Submit for Review */
  async function handleSubmitReview() {
    if (!submitReviewConf) return;
    setSubmittingReview(true);
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session?.access_token) return;

      const res = await fetch("/api/organizer/conferences/submit-review", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${session.access_token}`,
        },
        body: JSON.stringify({
          conferenceId: submitReviewConf.id,
          notes: submitNotes,
        }),
      });

      const result = await res.json();
      if (!res.ok) {
        toast({
          variant: "destructive",
          title: "Submission failed",
          description: result.error || "Could not submit conference for review.",
        });
        return;
      }

      toast({
        title: "Submitted for Review",
        description: "Your conference is now under review by an administrator.",
      });
      setSubmitReviewConf(null);
      setSubmitNotes("");
      loadConferences();
    } catch {
      toast({
        variant: "destructive",
        title: "Network error",
        description: "Failed to connect to review service.",
      });
    } finally {
      setSubmittingReview(false);
    }
  }


  /* Withdraw review submission */
  async function handleWithdrawReview(id: string) {
    if (!confirm("Withdraw this conference from review? It will return to draft status so you can make edits.")) return;

    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session?.access_token) return;

      const res = await fetch("/api/organizer/conferences/withdraw", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${session.access_token}`,
        },
        body: JSON.stringify({ conferenceId: id }),
      });

      const result = await res.json();
      if (!res.ok) {
        toast({
          variant: "destructive",
          title: "Withdrawal failed",
          description: result.detail || result.error || "Could not withdraw submission.",
        });
        return;
      }

      toast({
        title: "Submission Withdrawn",
        description: "Conference returned to draft status. You can now edit and resubmit.",
      });
      loadConferences();
    } catch {
      toast({
        variant: "destructive",
        title: "Network error",
        description: "Failed to connect to withdrawal service.",
      });
    }
  }

  /* Delete */
  async function deleteConference(id: string) {
    const conf = conferences.find((c) => c.id === id);
    if (conf?.moderation_status && conf.moderation_status !== "draft") {
      toast({
        variant: "destructive",
        title: "Cannot delete conference",
        description: "Conferences that have entered review or have moderation history cannot be deleted. You can unpublish or withdraw the conference instead.",
      });
      return;
    }

    if (!confirm("Delete this conference?")) return;

    const { error } = await supabase
      .from("conferences")
      .delete()
      .eq("id", id);

    if (error) {
      toast({
        variant: "destructive",
        title: "Delete failed",
        description: error.message.includes("moderation history")
          ? "Conferences with moderation history cannot be deleted. Moderation audit records must be preserved."
          : error.message,
      });
      return;
    }

    toast({
      title: "Conference deleted",
      description: "Conference removed successfully.",
    });

    loadConferences();
  }

  /* Client-side search filter */
  const today = new Date().toISOString().split("T")[0];

  const filtered = useMemo(() => {
    let list = conferences;

    // Role filter
    if (roleFilter === "owned") {
      list = list.filter((c) => ownerConferenceIds.has(c.id));
    } else if (roleFilter === "co-organized") {
      list = list.filter((c) => !ownerConferenceIds.has(c.id));
    }

    // Search filter
    if (searchQuery.trim()) {
      const q = searchQuery.toLowerCase();
      list = list.filter(
        (c) =>
          c.title?.toLowerCase().includes(q) ||
          c.short_name?.toLowerCase().includes(q) ||
          c.venue?.toLowerCase().includes(q)
      );
    }

    return list;
  }, [conferences, searchQuery, roleFilter, ownerConferenceIds]);

  /* ---------------------------------------------------------------- */
  /*  Render                                                           */
  /* ---------------------------------------------------------------- */

  return (
    <div className="space-y-6 max-w-5xl">

      {/* ============================================================ */}
      {/*  Page Header                                                  */}
      {/* ============================================================ */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h1 className="text-3xl font-bold tracking-tight">Conferences</h1>
          <p className="text-muted-foreground mt-1">
            Manage your academic events
          </p>
        </div>

        {plan.canCreateConference ? (
          <Link href="/dashboard/organizer/conferences/new">
            <Button className="gap-2">
              <Plus className="h-4 w-4" />
              New Conference
            </Button>
          </Link>
        ) : (
          <Button
            className="gap-2 bg-primary hover:bg-primary-hover"
            onClick={() => setShowUpgradeModal(true)}
          >
            <Sparkles className="h-4 w-4" />
            Buy Conference Slot
          </Button>
        )}
      </div>

      {/* Conference Limit Banner */}
      {!plan.loading && !plan.canCreateConference && (
        <div className="flex items-center gap-3 rounded-lg border border-warning/30 bg-warning-surface px-4 py-3">
          <Lock className="h-5 w-5 text-warning shrink-0" />
          <div className="flex-1">
            <p className="text-sm font-medium text-warning-foreground">
              Conference limit reached
            </p>
            <p className="text-xs text-warning mt-0.5">
              You have used all {plan.conferenceLimit ?? 0} conference slot{(plan.conferenceLimit ?? 0) !== 1 ? "s" : ""}. Purchase another slot to create more conferences.
            </p>
          </div>
          <Button
            size="sm"
            className="bg-warning hover:bg-warning/90 text-warning-foreground shrink-0"
            onClick={() => setShowUpgradeModal(true)}
          >
            Buy Slot
          </Button>
        </div>
      )}

      {/* ============================================================ */}
      {/*  Search Bar + Filter Tabs                                      */}
      {/* ============================================================ */}
      <div className="space-y-3">
        <div className="relative">
          <Search className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground" />
          <Input
            placeholder="Search by title, short name, or venue…"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            className="pl-10"
          />
        </div>

        {/* Role filter tabs */}
        <div className="flex items-center gap-1 rounded-lg border bg-muted/50 p-1 w-fit">
          {[
            { key: "all" as const, label: "All" },
            { key: "owned" as const, label: "Owned", icon: <Crown className="h-3 w-3" /> },
            { key: "co-organized" as const, label: "Co-Organized", icon: <UserCheck className="h-3 w-3" /> },
          ].map((tab) => (
            <button
              key={tab.key}
              onClick={() => setRoleFilter(tab.key)}
              className={`flex cursor-pointer items-center gap-1.5 px-3 py-1.5 rounded-md text-xs font-medium transition-all ${roleFilter === tab.key
                  ? "bg-card text-foreground shadow-sm"
                  : "text-muted-foreground hover:text-foreground"
                }`}
            >
              {tab.icon}
              {tab.label}
              {tab.key !== "all" && (
                <span className={`text-[10px] rounded-full px-1.5 py-0.5 ${roleFilter === tab.key
                    ? "bg-muted text-foreground"
                    : "bg-muted/60 text-muted-foreground"
                  }`}>
                  {tab.key === "owned"
                    ? conferences.filter((c) => ownerConferenceIds.has(c.id)).length
                    : conferences.filter((c) => !ownerConferenceIds.has(c.id)).length
                  }
                </span>
              )}
            </button>
          ))}
        </div>
      </div>

      {/* ============================================================ */}
      {/*  Loading State                                                */}
      {/* ============================================================ */}
      {loading && (
        <p className="text-sm text-muted-foreground py-8 text-center">
          Loading conferences…
        </p>
      )}

      {/* ============================================================ */}
      {/*  Empty State                                                  */}
      {/* ============================================================ */}
      {!loading && conferences.length === 0 && (
        <Card className="p-12 text-center">
          <div className="mx-auto mb-4 flex h-16 w-16 items-center justify-center rounded-full bg-accent">
            <Calendar className="h-8 w-8 text-primary" />
          </div>
          <h2 className="text-xl font-semibold text-foreground">
            No conferences yet
          </h2>
          <p className="text-muted-foreground mt-2 max-w-sm mx-auto">
            You haven&apos;t created any conferences yet. Get started by
            creating your first academic event.
          </p>
          <Link href="/dashboard/organizer/conferences/new" className="mt-6 inline-block">
            <Button className="gap-2">
              <Plus className="h-4 w-4" />
              Create Your First Conference
            </Button>
          </Link>
        </Card>
      )}

      {/* ============================================================ */}
      {/*  No search results                                            */}
      {/* ============================================================ */}
      {!loading && conferences.length > 0 && filtered.length === 0 && (
        <p className="text-sm text-muted-foreground py-8 text-center">
          No conferences match &ldquo;{searchQuery}&rdquo;
        </p>
      )}

      {/* ============================================================ */}
      {/*  Conference Cards                                             */}
      {/* ============================================================ */}
      <div className="space-y-4">
        {filtered.map((c) => {
          const tracks: string[] = c.tracks ?? [];
          const submissionsOpen =
            c.submission_deadline && c.submission_deadline >= today;
          const submissionsClosed =
            c.submission_deadline && c.submission_deadline < today;

          return (
            <Card
              key={c.id}
              className="rounded-xl shadow-sm hover:shadow-md transition-shadow p-0 overflow-hidden"
            >
              <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-4 p-5">

                {/* ---- Left: Logo + Info ---- */}
                <div className="flex items-start gap-4 min-w-0 flex-1">

                  {/* Logo */}
                  {c.conference_logo_url ? (
                    <img
                      src={c.conference_logo_url}
                      alt=""
                      className="h-12 w-12 rounded-lg border border-border object-cover shrink-0"
                    />
                  ) : (
                    <div className="h-12 w-12 rounded-lg bg-accent flex items-center justify-center shrink-0">
                      <Calendar className="h-5 w-5 text-primary" />
                    </div>
                  )}

                  <div className="min-w-0 flex-1 space-y-2">

                    {/* Title Row */}
                    <div className="flex flex-wrap items-center gap-2">
                      <Link
                        href={`/dashboard/organizer/conferences/${c.id}`}
                        className="font-semibold text-foreground hover:text-primary transition-colors truncate"
                      >
                        {c.title}
                      </Link>

                      {c.short_name && (
                        <Badge variant="secondary" className="text-xs shrink-0">
                          {c.short_name}
                        </Badge>
                      )}

                      {/* Role badge */}
                      {ownerConferenceIds.has(c.id) ? (
                        <Badge className="text-[10px] shrink-0 bg-success-surface text-success border-success/30 hover:bg-success-surface gap-1">
                          <Crown className="h-2.5 w-2.5" />
                          Owner
                        </Badge>
                      ) : (
                        <Badge
                          className="text-[10px] shrink-0 bg-info-surface text-info border-info/30 hover:bg-info-surface gap-1"
                          title="You are a co-organizer of this conference"
                        >
                          <UserCheck className="h-2.5 w-2.5" />
                          Co-Organizer
                        </Badge>
                      )}

                      {/* Moderation & Publication status badges */}
                      {c.moderation_status === "approved" ? (
                        <Badge className="text-xs shrink-0 bg-success-surface text-success border-success/30 hover:bg-success-surface gap-1">
                          <CheckCircle className="h-3 w-3" />
                          Approved
                        </Badge>
                      ) : c.moderation_status === "pending_review" ? (
                        <Badge className="text-xs shrink-0 bg-info-surface text-info border-info/30 hover:bg-info-surface gap-1">
                          <Clock className="h-3 w-3" />
                          In Review
                        </Badge>
                      ) : c.moderation_status === "rejected" ? (
                        <Badge className="text-xs shrink-0 bg-destructive/10 text-destructive border-destructive/30 hover:bg-destructive/10 gap-1">
                          <AlertTriangle className="h-3 w-3" />
                          Revisions Requested
                        </Badge>
                      ) : (
                        <Badge className="text-xs shrink-0 bg-muted text-muted-foreground border-border hover:bg-muted">
                          Draft
                        </Badge>
                      )}

                      {c.is_published && (
                        <Badge className="text-xs shrink-0 bg-emerald-500/10 text-emerald-600 border-emerald-500/30 hover:bg-emerald-500/10 gap-1">
                          <Eye className="h-3 w-3" />
                          Published
                        </Badge>
                      )}
                    </div>

                    {/* Rejection Feedback Banner */}
                    {c.moderation_status === "rejected" && c.rejection_reason && (
                      <div className="p-3 rounded-lg bg-destructive/10 border border-destructive/20 text-destructive text-xs flex items-start gap-2">
                        <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5 text-destructive" />
                        <div className="flex-1">
                          <span className="font-semibold">Reviewer Feedback:</span> {c.rejection_reason}
                        </div>
                      </div>
                    )}

                    {/* Date + Meta Row */}
                    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm text-muted-foreground">

                      {/* Date */}
                      <span className="flex items-center gap-1">
                        <Calendar className="h-3.5 w-3.5" />
                        {formatDate(c.start_date)} → {formatDate(c.end_date)}
                      </span>

                      {/* Mode */}
                      {c.mode && (
                        <Badge variant="outline" className="text-xs capitalize">
                          <Monitor className="h-3 w-3" />
                          {c.mode}
                        </Badge>
                      )}

                      {/* Currency */}
                      {c.currency && (
                        <Badge variant="outline" className="text-xs">
                          <CreditCard className="h-3 w-3" />
                          {c.currency}
                        </Badge>
                      )}

                      {/* Submission status */}
                      {submissionsOpen && (
                        <Badge className="text-xs bg-success-surface text-success border-success/30 hover:bg-success-surface">
                          <CheckCircle className="h-3 w-3" />
                          Submissions Open
                        </Badge>
                      )}
                      {submissionsClosed && (
                        <Badge variant="secondary" className="text-xs text-destructive bg-destructive-surface border-destructive/30 hover:bg-destructive-surface">
                          <XCircle className="h-3 w-3" />
                          Closed
                        </Badge>
                      )}
                    </div>

                    {/* Quick Stats Row */}
                    <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground">
                      {c.max_participants && (
                        <span className="flex items-center gap-1">
                          <Users className="h-3 w-3" />
                          Max {c.max_participants}
                        </span>
                      )}

                      {c.payment_required === false ? (
                        <span className="flex items-center gap-1 text-success">
                          <CheckCircle className="h-3 w-3" />
                          Free
                        </span>
                      ) : c.currency ? (
                        <span className="flex items-center gap-1">
                          <CreditCard className="h-3 w-3" />
                          Paid ({getCurrencySymbol(c.currency)})
                        </span>
                      ) : null}
                    </div>

                    {/* Tracks */}
                    {tracks.length > 0 && (
                      <div className="flex flex-wrap items-center gap-1.5 pt-1">
                        <Tag className="h-3 w-3 text-muted-foreground shrink-0" />
                        {tracks.slice(0, 3).map((t) => (
                          <Badge
                            key={t}
                            variant="secondary"
                            className="text-[11px] px-2 py-0"
                          >
                            {t}
                          </Badge>
                        ))}
                        {tracks.length > 3 && (
                          <span className="text-xs text-muted-foreground">
                            +{tracks.length - 3} more
                          </span>
                        )}
                      </div>
                    )}
                  </div>
                </div>

                {/* ---- Right: Action Buttons ---- */}
                <div className="flex flex-wrap gap-2 shrink-0 sm:pt-1">
                  {/* Publish/Submit review — owner only */}
                  {ownerConferenceIds.has(c.id) && (
                    <>
                      {c.is_published ? (
                        <Button
                          size="sm"
                          variant="outline"
                          onClick={() => togglePublish(c.id, false)}
                          className="gap-1.5"
                        >
                          <EyeOff className="h-3.5 w-3.5" />
                          Unpublish
                        </Button>
                      ) : c.moderation_status === "approved" ? (
                        <Button
                          size="sm"
                          onClick={() => togglePublish(c.id, true)}
                          className="gap-1.5 bg-emerald-600 hover:bg-emerald-700 text-white"
                        >
                          <Eye className="h-3.5 w-3.5" />
                          Publish
                        </Button>
                      ) : c.moderation_status === "pending_review" ? (
                        <div className="flex items-center gap-1.5">
                          <Button
                            size="sm"
                            variant="ghost"
                            disabled
                            className="gap-1.5 opacity-70 cursor-not-allowed"
                          >
                            <Clock className="h-3.5 w-3.5" />
                            Under Review
                          </Button>
                          <Button
                            size="sm"
                            variant="outline"
                            onClick={() => handleWithdrawReview(c.id)}
                            className="gap-1 text-xs text-amber-600 border-amber-500/30 hover:bg-amber-500/10"
                            title="Withdraw submission back to draft to make edits"
                          >
                            Withdraw
                          </Button>
                        </div>
                      ) : (
                        <Button
                          size="sm"
                          className="gap-1.5 bg-primary hover:bg-primary/90"
                          onClick={() =>
                            setSubmitReviewConf({
                              id: c.id,
                              title: c.title,
                              isResubmit: c.moderation_status === "rejected",
                            })
                          }
                        >
                          <Send className="h-3.5 w-3.5" />
                          {c.moderation_status === "rejected" ? "Resubmit" : "Submit for Review"}
                        </Button>
                      )}
                    </>
                  )}

                  <Link
                    href={`/dashboard/organizer/conferences/${c.id}/edit`}
                  >
                    <Button size="sm" variant="secondary" className="gap-1.5">
                      <Pencil className="h-3.5 w-3.5" />
                      Edit
                    </Button>
                  </Link>

                  {ownerConferenceIds.has(c.id) && (
                    <Button
                      size="sm"
                      variant="destructive"
                      onClick={() => deleteConference(c.id)}
                      className="gap-1.5"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </Button>
                  )}
                </div>

              </div>
            </Card>
          );
        })}
      </div>

      {/* ============================================================ */}
      {/*  Share Dialog — shown after publishing                        */}
      {/* ============================================================ */}
      <Dialog
        open={!!shareDialogConf}
        onOpenChange={(open) => { if (!open) setShareDialogConf(null); }}
      >
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>Conference Published Successfully 🎉</DialogTitle>
            <DialogDescription>
              Your conference is now live. Share it with researchers to attract submissions.
            </DialogDescription>
          </DialogHeader>

          {shareDialogConf && (
            <div className="space-y-4">
              {/* Public URL */}
              <div className="rounded-lg border bg-muted/50 px-4 py-3">
                <p className="text-xs text-muted-foreground mb-1">Public Conference URL</p>
                <p className="text-sm font-medium text-primary break-all">
                  {`${process.env.NEXT_PUBLIC_SITE_URL || window.location.origin}/conferences/${shareDialogConf.id}`}
                </p>
              </div>

              {/* Share buttons */}
              <ShareConference
                url={`${process.env.NEXT_PUBLIC_SITE_URL || window.location.origin}/conferences/${shareDialogConf.id}`}
                title={shareDialogConf.title}
              />
            </div>
          )}

          <DialogFooter className="sm:justify-between gap-2">
            <Button
              variant="outline"
              onClick={() => setShareDialogConf(null)}
            >
              Close
            </Button>
            {shareDialogConf && (
              <Link href={`/conferences/${shareDialogConf.id}`} target="_blank">
                <Button className="gap-1.5">
                  <ExternalLink className="h-3.5 w-3.5" />
                  View Public Page
                </Button>
              </Link>
            )}
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* ============================================================ */}
      {/*  Upgrade Modal                                                */}
      {/* ============================================================ */}
      {organization && profile && (
        <UpgradeModal
          open={showUpgradeModal}
          onClose={() => setShowUpgradeModal(false)}
          organizationId={organization.id}
          userId={profile.id}
        />
      )}

      {/* ============================================================ */}
      {/*  Publish Verification Interception Dialog (Phase 3C)           */}
      {/* ============================================================ */}
      <PublishVerificationDialog
        open={showPublishBlockDialog}
        onOpenChange={setShowPublishBlockDialog}
        conferenceTitle={blockedConferenceTitle || undefined}
        onStartVerification={() => setShowVerificationRequestDialog(true)}
      />

      <VerificationRequestDialog
        open={showVerificationRequestDialog}
        onOpenChange={setShowVerificationRequestDialog}
      />

      {/* ============================================================ */}
      {/*  Submit for Review Dialog                                     */}
      {/* ============================================================ */}
      <Dialog
        open={!!submitReviewConf}
        onOpenChange={(open) => {
          if (!open) {
            setSubmitReviewConf(null);
            setSubmitNotes("");
          }
        }}
      >
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>
              {submitReviewConf?.isResubmit ? "Resubmit for Review" : "Submit Conference for Review"}
            </DialogTitle>
            <DialogDescription>
              Your conference details will be reviewed by an administrator. Once approved, you will be able to publish the conference publicly.
            </DialogDescription>
          </DialogHeader>

          <div className="space-y-4 py-2">
            <div>
              <p className="text-sm font-medium mb-1">Conference</p>
              <p className="text-sm text-muted-foreground font-mono bg-muted p-2 rounded">
                {submitReviewConf?.title}
              </p>
            </div>

            <div>
              <label className="text-sm font-medium mb-1.5 block">
                Notes for Moderator (Optional)
              </label>
              <Textarea
                placeholder="Add any specific context, institutional website, or notes for the reviewing team..."
                value={submitNotes}
                onChange={(e) => setSubmitNotes(e.target.value)}
                rows={3}
              />
            </div>
          </div>

          <DialogFooter className="gap-2 sm:justify-between">
            <Button
              variant="outline"
              onClick={() => {
                setSubmitReviewConf(null);
                setSubmitNotes("");
              }}
              disabled={submittingReview}
            >
              Cancel
            </Button>
            <Button
              onClick={handleSubmitReview}
              disabled={submittingReview}
              className="gap-1.5"
            >
              {submittingReview ? (
                "Submitting..."
              ) : (
                <>
                  <Send className="h-3.5 w-3.5" />
                  {submitReviewConf?.isResubmit ? "Resubmit Conference" : "Submit Conference"}
                </>
              )}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

    </div>
  );
}
