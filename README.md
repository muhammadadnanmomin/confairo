# Confairo

Confairo is a full-stack academic conference management platform built with Next.js and Supabase. It handles the full lifecycle of a conference — from organizer onboarding and admin moderation to paper submissions, peer review, payments, schedules, proceedings, and verifiable certificates.

I built this to solve the messy reality of running academic conferences across spreadsheets, Google Forms, email threads, and separate payment links.

## What it does

**Organizers**
- Create and manage conferences, tracks, deadlines, and tiered registration fees (physical, virtual, full paper, abstract, listener)
- Invite co-organizers and assign reviewers (including AI-assisted reviewer matching via `/api/ai/smart-assign`)
- Submit conferences for admin review and withdraw/edit drafts when revisions are requested
- Track registrations, manage schedules, and export schedule PDFs
- Upload conference proceedings and organizer signatures for certificate generation
- View payment ledger, manage bank details, and track payouts

**Participants / Authors**
- Register and submit papers with category-based fee calculation
- Complete payments through Razorpay (orders, verification, and webhook handling)
- Receive submission, review decision, and schedule email notifications
- Download generated certificates tied to per-author PDF hashes and QR verification links

**Reviewers**
- Accept reviewer invitations and evaluate assigned submissions
- Run AI-assisted paper review and plagiarism checks

**Admins**
- Verify organizer institutional affiliation (email domain or manual review)
- Review, approve, or reject submitted conferences with public feedback and private internal notes
- Inspect immutable moderation audit logs
- Process organizer payouts and manage chatbot knowledge base/settings

## Architecture & Engineering Notes

A few design decisions that went beyond standard CRUD:

- **Database-enforced moderation & publishing:** Conferences move through `draft → pending_review → approved | rejected` separately from `is_published`. State transitions go through server API routes backed by atomic PostgreSQL `SECURITY DEFINER` RPCs (`rpc_submit_conference_review`, `rpc_withdraw_conference_review`, `rpc_perform_conference_review`, `rpc_toggle_conference_publish`) with `FOR UPDATE` row locks and pinned `search_path = pg_catalog, pg_temp`.
- **Fail-closed authorization:** Direct client writes cannot publish a conference, bypass moderation, or edit review metadata. Triggers block material field and fee changes while a conference is `pending_review`, invalidate approval on material edits, and enforce anti-self-approval across owners, co-organizers, and organization admins.
- **Audit trail permanence:** `conference_moderation_logs` is append-only (UPDATE/DELETE blocked by trigger) with `ON DELETE RESTRICT` so moderation history cannot be wiped by deleting a conference.
- **Row-Level Security (RLS):** Scoped policies across conferences, fee categories, internal admin notes, moderation logs, and notifications.
- **Payments & ledger:** Razorpay order creation, server-side signature verification, webhook logging, fee breakdown tracking, organizer ledger entries, and slot/AI credit purchases.
- **Document pipeline:** Server-side certificate generation (`@react-pdf/renderer`, `pdf-lib`, `qrcode`), PDF hashing, DOCX parsing (`mammoth`, `docxtemplater`), and schedule PDF exports (`jspdf`, `puppeteer`).

## Tech Stack

- **Framework:** Next.js 16 (App Router), React 19, TypeScript 5
- **Styling & UI:** Tailwind CSS 4, Radix UI, Lucide icons, `next-themes`, `sonner`
- **Database & Auth:** Supabase (PostgreSQL, Auth, Storage, RLS, RPCs)
- **Payments:** Razorpay
- **Email:** Resend
- **AI:** Google Gemini (`@google/genai`) and OpenAI SDK (paper review, smart reviewer assignment, plagiarism checks, support chatbot)
- **Documents:** `@react-pdf/renderer`, `pdf-lib`, `jspdf`, `puppeteer`, `qrcode`, `mammoth`, `unpdf`, `docx`
- **Validation & State:** Zod, React Hook Form, Zustand

## Project Structure

```text
app/
  (auth)/            # Login, signup, auth flows
  (public)/          # Public conference pages and discovery
  dashboard/
    admin/           # Conference moderation, payouts, verification, chatbot
    organizer/       # Conferences, schedules, co-organizers, ledger
    participant/     # Submissions, registrations, certificates
    reviewer/        # Assigned papers and reviews
    billing/         # Conference slots and AI credits
    onboarding/      # New user setup
    settings/        # Account & organization settings
  api/               # Route handlers (moderation, publish, payments, AI, PDFs, email)
components/          # Reusable UI and domain components
lib/                 # Supabase clients, verification, organizations, plans, tests
supabase/
  migrations/        # Versioned SQL schema, RLS policies, triggers, and RPCs
```

## Key API Routes

| Area | Endpoints |
| --- | --- |
| Moderation & Publishing | `/api/organizer/conferences/submit-review`, `/api/organizer/conferences/withdraw`, `/api/admin/conferences/review`, `/api/organizer/publish` |
| Verification | `/api/verification/request-email`, `/api/verification/confirm-email`, `/api/verification/status` |
| Payments & Payouts | `/api/payment/create-order`, `/api/payment/verify`, `/api/payment/webhook`, `/api/payouts/*`, `/api/billing/*` |
| AI & Reviews | `/api/review-paper`, `/api/plagiarism-check`, `/api/ai/smart-assign`, `/api/ai-credits/*`, `/api/chatbot/*` |
| Documents | `/api/generate-certificate`, `/api/certificates/list`, `/api/export-schedule-pdf`, `/api/proceedings/upload` |
| Email | `/api/send-submission-email`, `/api/send-decision-email`, `/api/send-reviewer-invite`, `/api/send-schedule-notification` |

## Local Setup

1. **Install dependencies**

   ```bash
   npm install
   ```

2. **Configure environment variables**

   Create `.env.local` using `.env.staging.example` as a starting point (never commit real keys):

   ```env
   NEXT_PUBLIC_SUPABASE_URL=https://your-project-ref.supabase.co
   NEXT_PUBLIC_SUPABASE_ANON_KEY=your-anon-key
   SUPABASE_SERVICE_ROLE_KEY=your-service-role-key
   ```

   Additional integrations (payments, email, AI) read their respective keys in the corresponding `app/api/` route handlers.

3. **Apply database migrations**

   Run the SQL migrations in `supabase/migrations/` in chronological order against your Supabase project. For the moderation workflow specifically, run:
   - `20261015_phase1_conference_security.sql`
   - `20261018_phase2_conference_moderation.sql`
   - `20261019_phase2_security_remediation.sql`
   - `20261020_phase2_fee_and_coorganizer_hotfix.sql`
   - `20261021_phase2_moderation_invariants.sql`
   - `20261025_null_owner_authorization_fix.sql`
   - `20260428_chatbot.sql` *(base pgvector chatbot tables)*
   - `20261227_hybrid_rag_chatbot.sql` *(hybrid FTS + RRF search RPC and query logs)*

4. **Start the dev server**

   ```bash
   npm run dev
   ```

   For isolated staging development (expects `.env.staging.local`):

   ```bash
   npm run dev:staging
   ```

## Scripts

```bash
npm run dev          # Start Next.js dev server
npm run dev:staging  # Start against isolated staging env on port 3001
npm run build        # Production build
npm run start        # Start production server
npm run lint         # Run ESLint
```

## Hybrid RAG Assistant & Benchmarks

The platform chatbot uses **Hybrid Search** in PostgreSQL (`pgvector` cosine similarity + `tsvector` full-text search merged with Reciprocal Rank Fusion, `k = 60`), role/conference pre-filtering, inline source citations rendered as clickable chips, and a thumbs-up/down feedback loop logged to `chatbot_query_logs`.

### Staging Eval Harness (32 Cases)

Reproducible eval suite: `evals/chatbot/golden_dataset.json` (28 answerable across acronyms, locations, topics, semantic paraphrases, FAQs, and role guides + 4 unanswerable hallucination traps) run via `npx tsx scripts/eval-rag.ts --with-llm`.

Latest run against staging (`26` indexed documents, `gemini-embedding-001` at `768` dims — fixed from a silent `3072`→`768` dimension mismatch):

| Strategy | Hit@1 | Hit@3 | Hit@5 | MRR | Avg Latency |
| --- | ---: | ---: | ---: | ---: | ---: |
| Dense-Only (`pgvector`) | 100.0% | 100.0% | 100.0% | 1.000 | 294 ms |
| Hybrid RRF (`pgvector` + FTS) | 100.0% | 100.0% | 100.0% | 1.000 | 258 ms |

| Generation & Hallucination Guard (Hybrid RRF + Gemini) | Score |
| --- | ---: |
| Inline Citation Rate | 96.4% (27/28) |
| Expected Fact Recall *(strict substring match)* | 74.1% |
| Abstention Accuracy *(unanswerable traps)* | 100.0% (4/4) |

*Honest note: on a small 26-doc staging corpus both Dense and Hybrid hit 100% Hit@1; the hybrid setup matters more as live conference chunks grow. Strict substring matching also under-counts date format variants (e.g. `2026-02-01` vs `February 1, 2026`). Full output: [latest_report.md](evals/chatbot/latest_report.md).*

### Production Smoke Test (`confairo.com`)

Verified live against production (`25/25` documents ingested, `0` errors) — intentionally kept as a lightweight smoke test rather than running the full 32-case eval against prod logs:

| Query | Mode | Citations Used | Abstained | Retrieval Latency | Generation Latency |
| --- | --- | --- | --- | ---: | ---: |
| `Show me upcoming conferences in AI and machine learning` | `hybrid_rrf` | `[1,2,3,4,5]` | `false` | 394 ms | 1,486 ms |
| `What is the ICML 2026 submission deadline?` | `hybrid_rrf` | `[1]` | `false` | 391 ms | 1,943 ms |
| `What is the Wi-Fi password for ICML 2026?` | `hybrid_rrf` | `[]` | `true` | 834 ms | 4,054 ms |

## Security Tests

Integration tests covering conference moderation, RLS isolation, anti-self-approval, and null-owner fail-closed behavior live under `lib/conferences/__tests__/`:
- `conferenceSecurity.test.ts`
- `conferenceModeration.test.ts`
- `securityHardening.test.ts`

They are designed to run against an isolated staging Supabase project (`CONFERENCE_SECURITY_TEST_TARGET=staging`), never production.
