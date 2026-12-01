// Client-side mirrors of server types (server/src/lib/models.ts, scan.ts, concepts.ts).
// Kept as plain interfaces here rather than importing across the workspace boundary —
// the two packages build independently and the API is the real contract between them.

/** Phase 10 "Transcript source chain": which scan-time step matched this item's `transcriptPath`. Never "youtube" here — that step is a lazy, on-request pull (see TranscriptResponse.transcriptSource), never attempted during a scan. */
export type LibraryTranscriptSource = "pipeline" | "sidecar";

export interface LibraryItem {
  videoPath: string;
  title: string;
  durationSeconds?: number;
  transcriptPath?: string;
  transcriptSource?: LibraryTranscriptSource;
  /** True when nothing in the scan-time chain matched AND no YouTube id could be derived from the filename — i.e. this item's only remaining path to a transcript is Phase 11's bring-your-own ASR. */
  transcribable?: boolean;
  instructor?: string;
  series?: string;
}

export interface LibraryResponse {
  items: LibraryItem[];
  warnings: string[];
}

export type Source =
  | { type: "local"; path: string }
  | { type: "youtube"; videoId: string; url: string };

export type TranscriptRef = { type: "file"; path: string } | { type: "none" };

export type ConceptProfile = "bjj-curriculum" | "headings";

/**
 * V3-B B1: router-classified (then user-editable) subject-matter domain —
 * mirrors server/src/lib/models.ts DomainSchema. Phase 5 "Lens registry +
 * clinical as first data-driven lens" (AMENDED spec): the server's
 * DomainSchema is a plain validated string now (lenses are data files, see
 * server/src/lib/lenses.ts), not a closed enum — widened to `string` here
 * for the same reason (any lens id is valid, including a future
 * user-authored/generated one), keeping the shipped ids as inline docs.
 */
export type Domain = "biology" | "history" | "music" | "physical_skill" | "generic" | "clinical" | (string & {});

/**
 * Phase 9 "Lens autogeneration for unknown subjects": one entry from
 * GET /api/lenses (server/src/routes/lenses.ts) — a thin summary of the
 * loaded lens registry (server/src/lib/lenses.ts), not the full lens shape
 * (prompt text stays server-only). `origin`/`path` are only present for a
 * lens the router auto-generated on the fly (server/src/lib/lenses.ts's
 * generateAndPersistLens) — DomainRow.tsx uses them for the
 * "auto-created lens — review it" note.
 */
export interface LensSummary {
  id: string;
  label: string;
  origin?: "generated";
  path?: string;
}

export interface LensesResponse {
  lenses: LensSummary[];
}

export interface ConceptDocRef {
  path?: string;
  profile?: ConceptProfile;
}

/** V2-B "Fast YouTube layer" related-video shape (server/src/lib/innertube.ts's normalized output). */
export interface RelatedVideo {
  videoId: string;
  title: string;
  author: string;
  durationSeconds?: number;
  viewCountText?: string;
  thumbnailUrl?: string;
}

export interface Project {
  id: string;
  title: string;
  source: Source;
  transcript: TranscriptRef;
  conceptDoc?: ConceptDocRef;
  createdAt: string;
  updatedAt: string;
  lastPosition: number;
  /** Furthest playback position ever reached (monotonic; drives "covered" concepts in compile). */
  watchedUpTo: number;
  /** YouTube channel/author name (source.type === "youtube" only) — drives the channel-row name. */
  author?: string;
  /** Cached Innertube related-video list (source.type === "youtube" only). */
  related?: RelatedVideo[];
  /** V3-A "Compile synthesis checkpoint": the learner's own-words summary, written (or skipped) in the compile flow's first step. */
  lessonSummary?: string;
  /** V3-B B1: the editable domain chip near the channel row. */
  domain?: Domain;
  /** V3-B B2: per-project toggle — worked-example-first vs generate-first proposal ordering. */
  noviceMode?: boolean;
  /** V3-C review fix #6: the real video duration, persisted once the player learns it (loadedmetadata / YT API). Preferred by the server's heatmap duration resolution over ffprobe/transcript/watchedUpTo/mark-time fallbacks. */
  durationSeconds?: number;
  /** V3-C review fix #8: `{[conceptId]: "why this grouping"}` — author-editable in the rail, PATCHed and merged per concept. */
  conceptRationales?: Record<string, string>;
}

export interface CreateProjectBody {
  title?: string;
  source: Source;
  transcriptPath?: string;
  conceptDocPath?: string;
  conceptDocProfile?: ConceptProfile;
  /** Pre-resolved YouTube captions to persist as captions.json — youtube sources only. */
  captions?: TranscriptSegment[];
  /** Channel/author name resolved by POST /api/youtube/resolve — youtube sources only. */
  author?: string;
  /** Related-video list resolved by POST /api/youtube/resolve — youtube sources only. */
  related?: RelatedVideo[];
}

export interface PatchProjectBody {
  title?: string;
  lastPosition?: number;
  watchedUpTo?: number;
  conceptDoc?: ConceptDocRef;
  transcript?: TranscriptRef;
  lessonSummary?: string;
  domain?: Domain;
  noviceMode?: boolean;
  durationSeconds?: number;
  conceptRationales?: Record<string, string>;
}

export interface TranscriptSegment {
  start: number;
  end: number;
  text: string;
}

/** Phase 10 "Transcript source chain": absent means "pipeline" (backward compat with responses from before this phase). Phase 11 adds "asr" — a prior POST /api/projects/:id/transcribe job's cached output. */
export type TranscriptSource = "pipeline" | "sidecar" | "youtube" | "asr";

export interface TranscriptResponse {
  segments: TranscriptSegment[];
  transcriptSource?: TranscriptSource;
  /** True only when GET /api/transcript resolved via the chain (no explicit `path`) and nothing in it matched — Phase 11's ASR slot. */
  transcribable?: boolean;
}

export interface ConceptAnchor {
  t: number | null;
}

export interface ConceptCard {
  id: string;
  title: string;
  body: string;
  anchors: ConceptAnchor[];
  raw: string;
}

export interface Bubble {
  id: string;
  t: number;
  text: string;
  shot?: string | null;
  createdAt: string;
}

/** V3-C C1 "Concept Continuity rail" scorer weights (server/src/lib/continuity.ts). */
export interface ContinuityWeights {
  related: number;
  conceptSearch: number;
  teacherValidation: number;
  gapFill: number;
}

/** V3-D D3 "also in ⟨other project⟩" chip source — one other project a unit's canonical registry entry also spans. */
export interface MergedConceptRef {
  projectId: string;
  projectTitle: string;
  /** Console slice D item 7 "Echo pane timestamp jump": the OTHER project's own
   *  unit id for this same registry entry, and its first anchor time — absent
   *  when that unit no longer resolves (deleted/legacy analysis) or carries no
   *  anchor, in which case the jump degrades to "open the project" with no seek. */
  unitId?: string;
  t?: number;
}

/** GET /api/projects/:id/merged-concepts response: {[unitId]: other projects the same registry concept spans}. */
export type MergedConceptsResponse = Record<string, MergedConceptRef[]>;

// --- V3-D D3: Concept merge queue (mirrors server/src/routes/registry.ts) --

export interface MergeCandidateSide {
  projectId: string;
  projectTitle: string;
  unitId: string;
  label: string;
  summary: string;
}

export interface MergeCandidate {
  id: string;
  domain: Domain;
  similarity: number;
  left: MergeCandidateSide;
  right: MergeCandidateSide;
}

export interface MergeCandidatesResponse {
  candidates: MergeCandidate[];
}

export type MergeResolveAction = "merge" | "link" | "ignore";

export type LlmProviderId = "anthropic" | "openai" | "google" | "xai" | "deepseek" | "kimi" | "zai";
export type AnthropicAuthMode = "api-key" | "oauth";

/** UI metadata per provider — mirrors server/src/lib/providers.ts's registry (labels, defaults, suggestions only; the model field stays free text). */
export const LLM_PROVIDERS: Record<LlmProviderId, { label: string; keyPlaceholder: string; defaultModel: string; models: string[] }> = {
  anthropic: {
    label: "Anthropic (Claude)",
    keyPlaceholder: "sk-ant-…",
    defaultModel: "claude-opus-5",
    models: ["claude-opus-5", "claude-sonnet-5", "claude-haiku-4-5"],
  },
  openai: { label: "OpenAI (GPT)", keyPlaceholder: "sk-…", defaultModel: "gpt-5.1", models: ["gpt-5.1", "gpt-5-mini", "gpt-4.1"] },
  google: {
    label: "Google (Gemini)",
    keyPlaceholder: "AIza…",
    defaultModel: "gemini-2.5-pro",
    models: ["gemini-2.5-pro", "gemini-2.5-flash", "gemini-3-pro-preview"],
  },
  xai: { label: "xAI (Grok)", keyPlaceholder: "xai-…", defaultModel: "grok-4", models: ["grok-4", "grok-3-mini"] },
  deepseek: { label: "DeepSeek", keyPlaceholder: "sk-…", defaultModel: "deepseek-chat", models: ["deepseek-chat", "deepseek-reasoner"] },
  kimi: { label: "Kimi (Kimi Code)", keyPlaceholder: "sk-…", defaultModel: "kimi-code", models: ["kimi-code"] },
  zai: { label: "Z.ai (GLM)", keyPlaceholder: "…", defaultModel: "glm-5", models: ["glm-5", "glm-5.1", "glm-5-turbo", "glm-4.7", "glm-4.6"] },
};

export const LLM_PROVIDER_IDS = Object.keys(LLM_PROVIDERS) as LlmProviderId[];

// --- Phase 11 "Bring-your-own local ASR adapters" (design/EXECUTION-PLAN-post-review-v1.md) ---
// Mirrors server/src/config.ts's AsrModeSchema/AsrConfigSchema/PublicAsrConfig.

export type AsrMode = "off" | "command" | "endpoint";

/** GET /api/config's redacted `asr` shape — `apiKey` never travels back over the wire, only `apiKeySet`. */
export interface AsrConfig {
  mode: AsrMode;
  command: string | null;
  endpoint: string | null;
  apiKeySet: boolean;
  model: string | null;
  language: string | null;
}

/** PUT /api/config's `asr` patch shape — the only place the plaintext ASR key travels. Omit `apiKey` entirely to keep whatever's already saved (same "leave blank to keep" convention as the top-level provider `…ApiKey` fields). */
export interface AsrConfigPatch {
  mode?: AsrMode;
  command?: string | null;
  endpoint?: string | null;
  apiKey?: string | null;
  model?: string | null;
  language?: string | null;
}

/** GET/PUT /api/config response shape — the server never echoes actual keys back, only per-provider `…ApiKeySet` booleans. */
export interface StudyLoopConfig {
  dataDir: string;
  libraryRoots: string[];
  transcriptRoots: string[];
  conceptDocs: string[];
  /** Which LLM provider the analyze/card-transform pipelines call. */
  llmProvider: LlmProviderId;
  /** Anthropic only: "api-key" uses the saved key; "oauth" uses the server's ambient sign-in (ANTHROPIC_AUTH_TOKEN / ant auth login). */
  anthropicAuthMode: AnthropicAuthMode;
  anthropicApiKeySet: boolean;
  openaiApiKeySet: boolean;
  googleApiKeySet: boolean;
  xaiApiKeySet: boolean;
  deepseekApiKeySet: boolean;
  kimiApiKeySet: boolean;
  zaiApiKeySet: boolean;
  /** Analysis model override; null => the selected provider's default. */
  analysisModel: string | null;
  /** V2-C: author handle embedded in exported .studyloop.json bundles. */
  shareHandle: string;
  /** V3-C C1: Concept Continuity scorer weights (hot-reloadable via PUT /api/config). */
  continuityWeights: ContinuityWeights;
  /** Phase 11 "Bring-your-own local ASR adapters". */
  asr: AsrConfig;
}

/** True when the selected provider has (or plausibly has, for OAuth) credentials — the client-side gate before Analyze/Improve calls. */
export function llmConfigured(config: StudyLoopConfig): boolean {
  switch (config.llmProvider) {
    case "anthropic":
      // OAuth mode can only be verified server-side; treat it as configured
      // and let the server's no_api_key 400 surface if the token is missing.
      return config.anthropicAuthMode === "oauth" || config.anthropicApiKeySet;
    case "openai":
      return config.openaiApiKeySet;
    case "google":
      return config.googleApiKeySet;
    case "xai":
      return config.xaiApiKeySet;
    case "deepseek":
      return config.deepseekApiKeySet;
    case "kimi":
      return config.kimiApiKeySet;
    case "zai":
      return config.zaiApiKeySet;
  }
}

/** Body accepted by PUT /api/config — this is the only place plaintext keys travel. */
export interface StudyLoopConfigPatch {
  dataDir?: string;
  libraryRoots?: string[];
  transcriptRoots?: string[];
  conceptDocs?: string[];
  llmProvider?: LlmProviderId;
  anthropicAuthMode?: AnthropicAuthMode;
  anthropicApiKey?: string | null;
  openaiApiKey?: string | null;
  googleApiKey?: string | null;
  xaiApiKey?: string | null;
  deepseekApiKey?: string | null;
  kimiApiKey?: string | null;
  zaiApiKey?: string | null;
  analysisModel?: string | null;
  shareHandle?: string;
  continuityWeights?: ContinuityWeights;
  /** Phase 11 "Bring-your-own local ASR adapters" — sent as a whole object; see AsrConfigPatch's "leave blank to keep" note for `apiKey`. */
  asr?: AsrConfigPatch;
}

// --- V2-C: Analysis engine (SPEC "Analysis engine ('pearls & concept breakdown')") ---

export interface Pearl {
  t: number;
  /** Exact caption reference on newly generated pearls; absent in older files. */
  sourceAnchor?: { segmentId: number; quote: string };
  label: string;
  insight: string;
  importance: 1 | 2 | 3;
  /** V3-B B1: links this pearl to a typed unit (analysis.units), when the merge pass could resolve one. */
  unitId?: string;
  /** ANLZ-02 — this pearl's insight states more than this segment's transcript/slide text actually says (self-reported groundedness). Absent means not flagged. */
  enrichment?: boolean;
}

export interface AnalysisConceptAnchor {
  t: number;
}

export interface AnalysisConcept {
  id: string;
  title: string;
  summary: string;
  anchors: AnalysisConceptAnchor[];
  body: string;
}

export interface AnalysisTheme {
  title: string;
  body: string;
}

// --- V3-B B1: typed spine (units/edges) — see PEDAGOGY.md §2 ---------------

/**
 * Phase 4 "Cluster unit type" (design/EXECUTION-PLAN-post-review-v1.md) adds
 * "CLUSTER" — see AnalysisUnit's `members` field below. Phase 5 "Lens
 * registry + clinical as first data-driven lens" adds DOSAGE/
 * CONTRAINDICATION/LAB_VALUE/PRIORITIZATION — spine-level (usable by any
 * lens, not clinical-exclusive); DOSAGE/CONTRAINDICATION/LAB_VALUE are also
 * the clinical lens's `safetyTier` (see lib/safetyTier.ts).
 */
export type UnitType =
  | "CLAIM"
  | "MECHANISM"
  | "PROCEDURE"
  | "EXAMPLE"
  | "BOUNDARY"
  | "CLUSTER"
  | "DOSAGE"
  | "CONTRAINDICATION"
  | "LAB_VALUE"
  | "PRIORITIZATION";
export type EdgeType = "REQUIRES" | "PART_OF" | "EXAMPLE_OF" | "PROCEDURE_STEP";

/**
 * Phase 6 "Slide-text channel, smallest slice (PDF)"
 * (design/EXECUTION-PLAN-post-review-v1.md) — mirrors
 * server/src/lib/analysis.ts's UnitEvidenceSchema. Absent means "transcript"
 * (SPEC: "defaulting absent = transcript") — treat a missing `evidence`
 * field the same as `"transcript"` wherever this is read.
 */
export type UnitEvidence = "transcript" | "slides" | "both";

export interface UnitAnchor {
  t: number;
  quote: string;
}

/** Phase 4: one atomic fact within a CLUSTER unit's `members` array — mirrors server/src/lib/analysis.ts's ClusterMemberSchema. */
export interface ClusterMember {
  label: string;
  body: string;
  anchorSec?: number;
}

/**
 * V3-D D1 "Domain overlay fields" — mirrors server/src/lib/analysis.ts's
 * UnitOverlaySchema 1:1. Flat across every domain (a unit only ever
 * populates the subset its project's domain cares about); every field
 * optional — rendered as the unit card's collapsed-by-default "Advanced"
 * fold (see concepts/UnitProposalCard.tsx).
 */
export interface UnitOverlay {
  // biology
  levelOfOrganization?: string;
  mechanismType?: string;
  entities?: string[];
  // history
  sourceType?: string;
  causationType?: string;
  actors?: string[];
  perspectiveFlag?: string;
  // music
  schema?: string;
  notation?: string;
  keyContext?: string;
  // physical_skill
  triggers?: string[];
  failureModes?: string[];
  drillPairing?: string;
  // Phase 5 "Clinical lens" overlay fields (server/lenses/clinical.json's overlayFields).
  drugClass?: string;
  genericName?: string;
  brandName?: string;
  route?: string;
  normalRange?: string;
  nclexCategory?: string;
}

export interface AnalysisUnit {
  id: string;
  type: UnitType;
  label: string;
  summary: string;
  body: string;
  anchors: UnitAnchor[];
  confidence: number;
  /** V3-D D1: absent when nothing in the transcript supported an overlay field for this unit's domain. */
  overlay?: UnitOverlay;
  /** V3-D D2 "Threshold-concept tagging": true when this unit "unlocks later material" (PEDAGOGY). */
  threshold: boolean;
  /** Phase 4: present iff `type === "CLUSTER"` — 2..12 atomic facts sharing this unit's parent concept. Absent on every other unit type. */
  members?: ClusterMember[];
  /** Phase 6 "Slide-text channel" provenance — absent means "transcript" (see UnitEvidence). */
  evidence?: UnitEvidence;
  /** ANLZ-02 "Ungrounded enrichment marking": true when the chunk model self-reported this unit says more than its anchored transcript/slide text supports. Absent means not flagged. */
  enrichment?: boolean;
}

export interface AnalysisEdge {
  source: string;
  target: string;
  type: EdgeType;
  quote: string;
  confidence: number;
}

export interface Analysis {
  /** Processing coverage only; absent on older files, never proof of factual accuracy. */
  completeness?: {
    status: "complete" | "partial";
    plannedChunks: number;
    successfulChunks: number;
    skippedChunks: Array<{ index: number; startSec: number; endSec: number; reason: "refusal" | "max_tokens" | "parse_error" | "invalid_evidence" }>;
    itemLosses?: Array<{ index: number; startSec: number; endSec: number; kind: "pearl"; reason: "schema_validation" | "invalid_evidence"; count: number }>;
  };
  generatedAt: string;
  model: string;
  version: 2 | 3;
  /** codex P0-2: provenance — "stub" is the offline deterministic demo
   * generator (STUDYLOOP_FAKE_ANALYSIS=1), never rendered outside dev. */
  source: "model" | "stub";
  pearls: Pearl[];
  /** Kept on every version — v3 populates this as a deterministic mirror of `units` (see server/src/lib/analysis.ts unitsToConceptsMirror). */
  concepts: AnalysisConcept[];
  themes: AnalysisTheme[];
  /** V3-B B1: present on version:3 analyses only. */
  domain?: Domain;
  units?: AnalysisUnit[];
  edges?: AnalysisEdge[];
  /**
   * Phase 2 "Terminology layer v1": set when a term mapping changed since
   * this analysis ran (PATCH /api/projects/:id/terms) — the web app's cue
   * for a "re-analyze" note. `null`/absent means not stale. Phase 6
   * "Slide-text channel" adds `"slides-changed"` — set the same way when a
   * slide deck is attached/removed (POST or DELETE /api/projects/:id/slides).
   */
  staleReason?: "terms-changed" | "slides-changed" | null;
}

// --- Phase 2 "Terminology layer v1" (design/EXECUTION-PLAN-post-review-v1.md) ---
// Mirrors server/src/lib/models.ts's TermEntrySchema/TermsFileSchema/PatchTermsBodySchema.

/** One garbled->correct mapping entry — `source` distinguishes a learner's own correction from a domain-glossary default (merged in server-side for clinical projects, Phase 5). */
export interface TermEntry {
  correct: string;
  source: "user" | "glossary";
  createdAt: string;
}

/** GET /api/projects/:id/terms's `terms` field, and PATCH's request/response shape — `{[garbledText]: TermEntry}`. */
export type TermsFile = Record<string, TermEntry>;

export interface TermsResponse {
  terms: TermsFile;
}

/** PATCH /api/projects/:id/terms body — `upsert` adds/edits mappings (always persisted as `source: "user"`), `remove` deletes by garbled key. */
export interface PatchTermsBody {
  upsert?: Record<string, string>;
  remove?: string[];
}

export interface PatchTermsResponse {
  terms: TermsFile;
  /** True when this project already had an analysis that just got flagged stale (see Analysis.staleReason). */
  analysisMarkedStale: boolean;
}

// --- Phase 6 "Slide-text channel, smallest slice (PDF)" (design/EXECUTION-PLAN-post-review-v1.md) ---
// Mirrors server/src/lib/models.ts's SlidesMetaSchema/SlidesFileSchema.

/** Upload metadata for a project's attached slide deck — mirrors server SlidesMeta. The web app never fetches the extracted page text itself, only this. */
export interface SlidesMeta {
  filename: string;
  pageCount: number;
  uploadedAt: string;
  /** Count of pages with no extractable text (trimmed-length emptiness), per server SlidesMetaSchema (PIPE-02). */
  emptyPageCount: number;
}

/** GET /api/projects/:id/slides — `meta` is `null` when no deck is attached. */
export interface GetSlidesResponse {
  meta: SlidesMeta | null;
}

/** POST /api/projects/:id/slides (multipart PDF upload) response. */
export interface PostSlidesResponse {
  meta: SlidesMeta;
  /** True when this project already had an analysis that just got flagged stale (see Analysis.staleReason). */
  analysisMarkedStale: boolean;
}

/** DELETE /api/projects/:id/slides response. */
export interface DeleteSlidesResponse {
  ok: true;
  analysisMarkedStale: boolean;
}

export type AnalyzeStatus =
  | { state: "idle" }
  | { state: "running"; pct: number }
  | { state: "done" }
  | { state: "error"; message: string };

// --- Phase 11 "Bring-your-own local ASR adapters" (design/EXECUTION-PLAN-post-review-v1.md) ---
// Mirrors server/src/lib/asrJobs.ts's AsrJobStatusView.

/** GET (and POST's 202 body) /api/projects/:id/transcribe — one flat status shape rather than a discriminated union, since every field beyond `state` is optional and the server already resolves elapsed/started/finished once per request. */
export interface TranscribeStatus {
  state: "idle" | "queued" | "running" | "done" | "failed";
  startedAt?: string;
  finishedAt?: string;
  elapsedMs?: number;
  message?: string;
}

/** POST /api/projects/:id/transcribe's 200 (idempotent, already-cached) response — SPEC: "never re-run when cached". */
export interface TranscribePostResponse extends TranscribeStatus {
  cached?: boolean;
}

/** DELETE /api/projects/:id/transcribe response. */
export interface CancelTranscribeResponse {
  ok: true;
  cancelled: boolean;
}

// --- V2-C / V3-C C5: Heatmap + shareable analysis (SPEC) ---

/** V3-C C5 "Attention heatmap": one mark composing a bucket, for the click-to-inspect popover. */
export interface HeatmapMark {
  t: number;
  kind: "bubble" | "pearl";
  importance?: 1 | 2 | 3;
  text: string;
  /** "You" for the learner's own marks; the overlay's shareHandle otherwise. */
  author: string;
}

/**
 * V3-C C5 "Attention heatmap" (PEDAGOGY.md §7): own and overlay marks are
 * bucketed/normalized as two INDEPENDENT layers, never merged — "render user
 * layer and overlay layer separately (smooth within, never across)".
 * `bucketCount`/`duration` are echoed back so the client can resolve
 * "which marks does bucket N correspond to" locally (see lib/attentionHeatmap.ts).
 */
export interface HeatmapResponse {
  own: number[];
  overlays: number[];
  marks: { own: HeatmapMark[]; overlays: HeatmapMark[] };
  bucketCount: number;
  duration: number;
}

export type ShareSourceRef =
  | { type: "youtube"; videoId: string; url?: string }
  | { type: "local"; filename: string; durationSeconds?: number | null };

export interface ShareBundleBubble {
  id: string;
  t: number;
  text: string;
  thumbnailBase64?: string | null;
}

export interface ShareBundle {
  completeness?: Analysis["completeness"];
  version: 1;
  createdAt: string;
  shareHandle: string;
  source: ShareSourceRef;
  title: string;
  /** V3-A: the learner's own-words synthesis, if written. */
  lessonSummary?: string;
  notes: string;
  bubbles: ShareBundleBubble[];
  pearls: Pearl[];
  concepts: AnalysisConcept[];
  themes: AnalysisTheme[];
  /** V3-C C6: author-entered "why this grouping" text per own concept id. */
  conceptRationales?: Record<string, string>;
}

/** V3-C C4 "Overlay diff-on-import": one imported mark the learner hasn't marked themselves (±15s). */
export interface OverlayDiffMark {
  t: number;
  kind: "bubble" | "pearl";
  importance?: 1 | 2 | 3;
  text: string;
  author: string;
}

export interface OverlayMeta {
  fileName: string;
  bundle: ShareBundle;
  /** V3-C C4: moments this overlay marked that the learner's own bubbles/pearls don't cover yet. */
  diff: OverlayDiffMark[];
}

export interface YoutubeResolveResponse {
  videoId: string | null;
  title: string | null;
  /** Channel/author name — populated when Innertube resolved the video (V2-B). */
  author?: string;
  durationSeconds?: number;
  captions?: TranscriptSegment[];
  /** Related videos — [] when Innertube didn't resolve this video (yt-dlp fallback path). */
  related?: RelatedVideo[];
  error?: string;
  /** True if yt-dlp isn't installed — the project should still be created (title = URL). */
  ytdlpMissing?: boolean;
}

/** GET /api/search?q= response (V2-B). */
export interface SearchResponse {
  library: LibraryItem[];
  youtube: RelatedVideo[];
}

/** GET /api/health — lets the UI disable ffmpeg/yt-dlp-dependent controls with a clear reason. */
export interface HealthResponse {
  ok: boolean;
  ffmpeg: boolean;
  ytdlp: boolean;
}

export interface RevealResponse {
  ok: boolean;
  message?: string;
}

// --- F11: Review Mode (SPEC "F11 — Review Mode (spaced resurfacing)") -----------
// Mirrors server/src/lib/review.ts's public shapes. Scheduling internals
// (interval/lapses/reps/due) are deliberately never sent to the client —
// SRS mechanics stay hidden per SPEC ("no decks, ease factors, or scheduling UI").

export type ReviewGrade = "again" | "good";

/** V3-B B4 "Card transformation": LLM-generated cloze/question front cached per card in review.json — see server/src/lib/cardTransform.ts. Falls back to the card's own front/back when absent. */
export interface ReviewCardTransform {
  front: string;
  back: string;
  why: string;
}

interface ReviewCardBase {
  id: string;
  projectId: string;
  projectTitle: string;
  sourceType: "local" | "youtube";
  /** Local sources only — builds a video-stream/clip-loop URL without a second round trip. */
  sourcePath?: string;
  /** YouTube sources only — builds an "Open at timestamp" link. */
  sourceVideoId?: string;
  t: number;
  /** V3-B B4: present when a cached LLM transformation exists for this card. */
  transformed?: ReviewCardTransform;
}

export interface ReviewBubbleCard extends ReviewCardBase {
  kind: "bubble";
  text: string;
  shot: string | null;
}

export interface ReviewPearlCard extends ReviewCardBase {
  kind: "pearl";
  label: string;
  insight: string;
  importance: 1 | 2 | 3;
}

/** V3-B B4: "Attested units become reviewable as generation cards: front = 'your take' prompt for the unit, back = unit summary + user's own take." A CLUSTER unit never produces this card kind — it fans out to ReviewClusterMemberCard instead (see below), so "CLUSTER" is deliberately excluded here. */
export interface ReviewUnitCard extends ReviewCardBase {
  kind: "unit";
  unitType: Exclude<UnitType, "CLUSTER">;
  label: string;
  summary: string;
  userTake: string | null;
  /** V3-D D2: carried through from the underlying unit's threshold flag. */
  threshold: boolean;
}

/**
 * Phase 4 "Cluster unit type": one member of a feedable CLUSTER unit, fanned
 * out into its own review card — cloze-style, member `label` as the prompt,
 * member `body` as the sealed answer. Mirrors server/src/lib/review.ts's
 * ReviewClusterMemberCard. Card ids are `${unitId}::m${index}`.
 */
export interface ReviewClusterMemberCard extends ReviewCardBase {
  kind: "clusterMember";
  unitId: string;
  memberIndex: number;
  clusterLabel: string;
  label: string;
  body: string;
}

export type ReviewCard = ReviewBubbleCard | ReviewPearlCard | ReviewUnitCard | ReviewClusterMemberCard;

export interface ReviewQueueCounts {
  due: number;
  new: number;
  total: number;
}

export interface ReviewStreak {
  count: number;
  lastDay: string;
}

export interface ReviewQueueResponse {
  due: ReviewCard[];
  counts: ReviewQueueCounts;
  streak: ReviewStreak | null;
  /** V3-B B4 "Mastery over streaks": cards graduated past the 30-day interval, across every project — the summary screen's headline number. */
  masteryCount: number;
}

// --- V3-B B2: Attestation + reveal-gating -----------------------------------

export type AttestationStatus = "attested" | "dismissed";

export interface AttestationEntry {
  status?: AttestationStatus;
  userTake?: string;
  userBody?: string;
  at: string;
}

/** `{[unitId]: AttestationEntry}` — GET/PATCH /api/projects/:id/attestations. */
export type AttestationsFile = Record<string, AttestationEntry>;

export interface AttestationPatchBody {
  status?: AttestationStatus;
  userTake?: string;
  userBody?: string;
}

// --- V3-B review fix #7: pearl "Add to review" (PEDAGOGY §5 path (b)) -----

/** GET/POST `/api/projects/:id/pearls/...review-add(s)` — the set of pearl anchor timestamps (as strings — see server/src/lib/review.ts's pearlReviewKey) the learner explicitly added to their review queue. */
export interface PearlReviewAddsResponse {
  added: string[];
}

// --- V3-C C2: search intent toggles (SPEC/PEDAGOGY.md §6) -----------------

export type SearchIntent = "overview" | "deep_dive" | "troubleshooting";

// --- V3-C C1: Concept Continuity rail (SPEC/PEDAGOGY.md §6) ---------------

export type ContinuityCandidateKind = "youtube" | "local";

export interface ContinuityCandidate {
  kind: ContinuityCandidateKind;
  /** youtube: the real videoId. local: the library item's videoPath (also mirrored in `videoPath`). */
  videoId: string;
  title: string;
  author: string;
  durationSeconds?: number;
  thumbnailUrl?: string;
  /** Local-library suggestions only — lets the client open the project the same way search/library rows do. */
  videoPath?: string;
  transcriptPath?: string;
  score: number;
  /** Human-readable "why" chips, e.g. "teaches closed guard", "channel ranks for 3 of your topics". */
  reasons: string[];
}

export interface ContinuityResponse {
  candidates: ContinuityCandidate[];
}
