// ============================================================
// Confairo Chatbot — Live Conference Ingestion Builder
// Pulls real published & approved conferences (+ fee categories)
// from Supabase and turns them into chunked RAG documents.
// ============================================================
import { supabaseServer } from "@/lib/supabase/server";
import { chunkText, DEFAULT_ALLOWED_ROLES } from "./rag";
import type { UserRole } from "./types";

export interface KnowledgeDocInput {
  content: string;
  sourceType: "conference" | "faq" | "guide" | "deadline";
  sourceId: string;
  conferenceId: string | null;
  allowedRoles: UserRole[];
  metadata: {
    type: "conference" | "faq" | "guide" | "deadline";
    title: string;
    source: string;
    url?: string;
    tags?: string[];
  };
}

interface ConferenceRow {
  id: string;
  title: string;
  short_name: string | null;
  description: string | null;
  venue: string | null;
  mode: string | null;
  tracks: string[] | null;
  start_date: string | null;
  end_date: string | null;
  submission_deadline: string | null;
  registration_deadline: string | null;
  review_deadline: string | null;
  camera_ready_deadline: string | null;
  abstract_deadline: string | null;
  currency: string | null;
  payment_required: boolean | null;
  website_link: string | null;
  contact_email: string | null;
}

interface FeeRow {
  conference_id: string;
  category_name: string;
  physical_presentation_fee: number | null;
  virtual_presentation_fee: number | null;
  full_paper_publication_fee: number | null;
  abstract_publication_fee: number | null;
  listener_fee: number | null;
}

export async function buildLiveConferenceDocuments(): Promise<
  KnowledgeDocInput[]
> {
  const { data: conferences, error } = await supabaseServer
    .from("conferences")
    .select(
      "id, title, short_name, description, venue, mode, tracks, start_date, end_date, submission_deadline, registration_deadline, review_deadline, camera_ready_deadline, abstract_deadline, currency, payment_required, website_link, contact_email"
    )
    .eq("is_published", true)
    .eq("moderation_status", "approved");

  if (error || !conferences?.length) {
    if (error) {
      console.warn("[ingestConferences] Query error:", error.message);
    }
    return [];
  }

  const confIds = conferences.map((c: ConferenceRow) => c.id);
  const { data: fees } = await supabaseServer
    .from("conference_fee_categories")
    .select(
      "conference_id, category_name, physical_presentation_fee, virtual_presentation_fee, full_paper_publication_fee, abstract_publication_fee, listener_fee"
    )
    .in("conference_id", confIds);

  const feesByConf = new Map<string, FeeRow[]>();
  for (const fee of (fees ?? []) as FeeRow[]) {
    const list = feesByConf.get(fee.conference_id) ?? [];
    list.push(fee);
    feesByConf.set(fee.conference_id, list);
  }

  const docs: KnowledgeDocInput[] = [];

  for (const c of conferences as ConferenceRow[]) {
    const currency = c.currency || "INR";
    const tracksText = c.tracks?.length ? c.tracks.join(", ") : "General";
    const url = c.website_link || `/conferences/${c.id}`;
    const label = c.short_name ? `${c.title} (${c.short_name})` : c.title;

    const overviewLines = [
      `Conference: ${label}`,
      c.mode ? `Mode: ${c.mode}` : null,
      c.venue ? `Venue: ${c.venue}` : null,
      `Tracks: ${tracksText}`,
      c.start_date ? `Start Date: ${c.start_date}` : null,
      c.end_date ? `End Date: ${c.end_date}` : null,
      c.abstract_deadline ? `Abstract Deadline: ${c.abstract_deadline}` : null,
      c.submission_deadline ? `Submission Deadline: ${c.submission_deadline}` : null,
      c.review_deadline ? `Review Deadline: ${c.review_deadline}` : null,
      c.camera_ready_deadline
        ? `Camera-Ready Deadline: ${c.camera_ready_deadline}`
        : null,
      c.registration_deadline
        ? `Registration Deadline: ${c.registration_deadline}`
        : null,
      c.contact_email ? `Contact: ${c.contact_email}` : null,
      c.website_link ? `Website: ${c.website_link}` : null,
    ].filter(Boolean);

    const confFees = feesByConf.get(c.id) ?? [];
    let feesSection = "";
    if (c.payment_required === false) {
      feesSection = "Registration Fee: Free";
    } else if (confFees.length > 0) {
      feesSection = [
        `Registration Fees (${currency}):`,
        ...confFees.map((f) => {
          const parts = [
            f.physical_presentation_fee != null
              ? `Physical ${currency} ${f.physical_presentation_fee}`
              : null,
            f.virtual_presentation_fee != null
              ? `Virtual ${currency} ${f.virtual_presentation_fee}`
              : null,
            f.full_paper_publication_fee != null
              ? `Full paper ${currency} ${f.full_paper_publication_fee}`
              : null,
            f.abstract_publication_fee != null
              ? `Abstract ${currency} ${f.abstract_publication_fee}`
              : null,
            f.listener_fee != null ? `Listener ${currency} ${f.listener_fee}` : null,
          ].filter(Boolean);
          return `- ${f.category_name}: ${parts.join(", ")}`;
        }),
      ].join("\n");
    }

    const fullText = [
      overviewLines.join("\n"),
      feesSection || null,
      c.description ? `\nDescription:\n${c.description}` : null,
    ]
      .filter(Boolean)
      .join("\n");

    const chunks = chunkText(fullText, 900, 150);
    chunks.forEach((piece, idx) => {
      docs.push({
        content: piece,
        sourceType: "conference",
        sourceId: `conf:${c.id}:chunk:${idx}`,
        conferenceId: c.id,
        allowedRoles: DEFAULT_ALLOWED_ROLES,
        metadata: {
          type: "conference",
          title: label,
          source: "live_conferences",
          url,
          tags: [
            ...(c.short_name ? [c.short_name] : []),
            ...(c.tracks ?? []).slice(0, 5),
          ],
        },
      });
    });
  }

  return docs;
}
