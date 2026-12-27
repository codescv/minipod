/**
 * Safe, user-facing error text extraction for UI action feedback.
 */
import { redactWebLog } from '../features/settings/web-diag-log';

/** Standard auto-dismiss duration for error snackbars across Add / Sync flows. */
export const ERROR_SNACKBAR_DURATION_MS = 4000;

const MAX_ERROR_MESSAGE_LEN = 240;
const STACK_FRAME_RE = /^\s*at\s+/;

/**
 * Extracts a concise single-line user-facing error message with credentials/tokens redacted
 * BEFORE truncation and stack frames stripped, falling back to a localized generic message
 * when the thrown value is empty or opaque.
 */
export function extractErrorMessage(err: unknown, fallback: string): string {
  const raw =
    err instanceof Error ? err.message : typeof err === 'string' ? err : '';
  const candidate =
    raw
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line.length > 0 && !STACK_FRAME_RE.test(line)) ?? '';
  if (!candidate) return fallback;
  const redacted = redactWebLog(candidate).trim();
  if (!redacted) return fallback;
  if (redacted.length <= MAX_ERROR_MESSAGE_LEN) return redacted;
  return `${redacted.slice(0, MAX_ERROR_MESSAGE_LEN - 1)}…`;
}
