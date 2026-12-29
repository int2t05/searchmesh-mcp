export const REVIEW_COMMENT_MARKER: string;
export const DEFAULT_MAX_DIFF_CHARS: number;
export const DEFAULT_TIMEOUT_MS: number;
export const DEFAULT_MAX_TOKENS: number;
export const EXCLUDED_EXACT_PATHS: readonly string[];
export const EXCLUDED_DIFF_PATHSPECS: string[];

export interface ReviewFinding {
  file: string;
  line?: number | undefined;
  rule?: string | undefined;
  reason: string;
}

export interface ReviewResult {
  pass: boolean;
  summary: string;
  blocking: ReviewFinding[];
  nonBlocking: ReviewFinding[];
}

export interface ReviewMessage {
  role: "system" | "user";
  content: string;
}

export interface ReviewEnvConfig {
  apiKey: string;
  baseUrl: string;
  model: string;
  maxDiffChars: number;
  timeoutMs: number;
  maxTokens: number;
  reasoningEffort: string | undefined;
}

export function redactSecrets(text: unknown, apiKey?: string): string;
export function toAnnotationLine(message: unknown): string;
export function validateBaseUrl(rawUrl?: string): string;
export function validateEnvConfig(env: Record<string, string | undefined>): ReviewEnvConfig;
export function filterDiffFiles(diffText: string): string;
export function buildDiff(baseSha: string, headSha: string): string;
export function buildReviewMessages(opts: {
  standards: string;
  title: string;
  body: string;
  diff: string;
  headSha: string;
}): ReviewMessage[];
export function parseReviewResponse(payload: unknown): ReviewResult;
export function callLlmReview(opts: {
  apiKey: string;
  baseUrl: string;
  model: string;
  messages: ReviewMessage[];
  timeoutMs?: number | undefined;
  maxTokens?: number | undefined;
  reasoningEffort?: string | undefined;
  fetchImpl?: typeof fetch | undefined;
}): Promise<ReviewResult>;
export function formatReviewComment(opts: { result: ReviewResult; headSha: string }): string;
export function upsertPrComment(opts: {
  repository: string;
  prNumber: string | number;
  token: string;
  body: string;
  timeoutMs?: number | undefined;
  fetchImpl?: typeof fetch | undefined;
}): Promise<"created" | "updated">;
export function runReview(opts: {
  env: Record<string, string | undefined>;
  standards: string;
  diff: string;
  headSha: string;
  fetchImpl?: typeof fetch | undefined;
}): Promise<ReviewResult>;
