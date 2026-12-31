import { logClientEvent, type ClientLogLevel } from './tauriCommands';

export const MAX_CLIENT_LOG_ENTRIES = 150;
const FORWARD_WINDOW_MS = 10_000;
const MAX_FORWARDS_PER_WINDOW = 20;
const DEDUPE_WINDOW_MS = 2_000;
const MAX_DEDUPE_ENTRIES = 200;

export type { ClientLogLevel };

export interface ClientLogEntry {
  id: number;
  timestamp: string;
  level: ClientLogLevel;
  source: string;
  message: string;
  stack?: string;
}

const entries: ClientLogEntry[] = [];
const forwardTimestamps: number[] = [];
const recentForwardByKey = new Map<string, number>();
let nextEntryId = 1;

/** Redact local filesystem paths and asset URLs before storing or forwarding log strings. */
export function sanitizeLogText(value: string): string {
  if (!value) {
    return '';
  }

  return value
    .replace(/\b(?:asset:\/\/|https?:\/\/asset\.localhost)[^\s"'`<>)]+/gi, '[redacted-asset-url]')
    .replace(
      /\bfile:\/\/(?:\/?[A-Za-z]:(?:\\|\/(?!\/))|\/)?(?:[^\s"'`<>\\/:*?)]+(?: [^\s"'`<>\\/:*?)]+)*[\\/])*[^\s"'`<>\\/:*?)]*/gi,
      '[redacted-path]'
    )
    .replace(
      /(?:\\\\\?\\|\/\/\?\/)UNC[\\/][^\s\\/"'`<>?]+[\\/](?:[^\s"'`<>\\/:*?]+(?: [^\s"'`<>\\/:*?]+)*[\\/])*[^\s"'`<>\\/:*?]*/gi,
      '[redacted-unc-path]'
    )
    .replace(
      /(?:\\\\\?\\|\/\/\?\/)[A-Za-z]:(?:\\|\/(?!\/))(?:[^\s"'`<>\\/:*?]+(?: [^\s"'`<>\\/:*?]+)*[\\/])*[^\s"'`<>\\/:*?]*/g,
      '[redacted-path]'
    )
    .replace(
      /\\\\[^\s\\/"'`<>?]+\\(?:[^\s"'`<>\\/:*?]+(?: [^\s"'`<>\\/:*?]+)*[\\/])*[^\s"'`<>\\/:*?]*/g,
      '[redacted-unc-path]'
    )
    .replace(
      /\b[A-Za-z]:(?:\\|\/(?!\/))(?:[^\s"'`<>\\/:*?]+(?: [^\s"'`<>\\/:*?]+)*[\\/])*[^\s"'`<>\\/:*?]*/g,
      '[redacted-path]'
    )
    .replace(
      /(?:^|(?<=[\s"'(=,:]))\/(?:Users|home)\/(?:[^\s"'`<>\\/:*?]+(?: [^\s"'`<>\\/:*?]+)*\/)*[^\s"'`<>\\/:*?]*/g,
      '[redacted-path]'
    );
}

function extractRawErrorDetails(error: unknown): { rawMessage: string; rawStack?: string } {
  if (error instanceof Error) {
    return {
      rawMessage: error.message.trim() || error.name || 'Error',
      rawStack: error.stack?.trim() || undefined,
    };
  }
  if (typeof error === 'string') {
    return { rawMessage: error.trim() || 'Unknown error' };
  }
  if (error == null) {
    return { rawMessage: 'Unknown error' };
  }

  let serialized: string;
  try {
    serialized = typeof error === 'object' ? JSON.stringify(error) : String(error);
  } catch {
    serialized = String(error);
  }
  return { rawMessage: serialized.trim() || 'Unknown error' };
}

function combineStackContext(
  rawStack?: string,
  contextOrStack?: string | null
): string | undefined {
  const trimmedContext = contextOrStack?.trim();
  if (rawStack && trimmedContext) {
    return `${rawStack}\n${trimmedContext}`;
  }
  return rawStack ?? (trimmedContext || undefined);
}

function normalizeErrorDetails(
  error: unknown,
  contextOrStack?: string | null
): { message: string; stack?: string } {
  const { rawMessage, rawStack } = extractRawErrorDetails(error);
  const combinedStack = combineStackContext(rawStack, contextOrStack);
  const message = sanitizeLogText(rawMessage);
  const stack = combinedStack ? sanitizeLogText(combinedStack) : undefined;
  return stack ? { message, stack } : { message };
}

function pushEntry(
  level: ClientLogLevel,
  source: string,
  message: string,
  stack?: string
): ClientLogEntry {
  const sanitizedSource = sanitizeLogText(source.trim() || 'frontend');
  const sanitizedMessage = sanitizeLogText(message.trim() || 'Unknown event');
  const sanitizedStack = stack?.trim() ? sanitizeLogText(stack.trim()) : undefined;

  const entry: ClientLogEntry = {
    id: nextEntryId++,
    timestamp: new Date().toISOString(),
    level,
    source: sanitizedSource,
    message: sanitizedMessage,
    ...(sanitizedStack ? { stack: sanitizedStack } : {}),
  };

  entries.push(entry);
  if (entries.length > MAX_CLIENT_LOG_ENTRIES) {
    entries.splice(0, entries.length - MAX_CLIENT_LOG_ENTRIES);
  }

  return entry;
}

function shouldForwardEntry(entry: ClientLogEntry, nowMs: number): boolean {
  if (entry.level !== 'error' && entry.level !== 'warn') {
    return false;
  }

  while (forwardTimestamps.length > 0 && nowMs - forwardTimestamps[0] >= FORWARD_WINDOW_MS) {
    forwardTimestamps.shift();
  }
  if (forwardTimestamps.length >= MAX_FORWARDS_PER_WINDOW) {
    return false;
  }

  for (const [key, seenAt] of recentForwardByKey) {
    if (nowMs - seenAt >= DEDUPE_WINDOW_MS) {
      recentForwardByKey.delete(key);
    }
  }

  const dedupeKey = `${entry.level}:${entry.source}:${entry.message}`;
  const lastSeenAt = recentForwardByKey.get(dedupeKey);
  if (lastSeenAt !== undefined && nowMs - lastSeenAt < DEDUPE_WINDOW_MS) {
    return false;
  }

  if (recentForwardByKey.size >= MAX_DEDUPE_ENTRIES) {
    const oldestKey = recentForwardByKey.keys().next().value;
    if (oldestKey !== undefined) {
      recentForwardByKey.delete(oldestKey);
    }
  }

  recentForwardByKey.set(dedupeKey, nowMs);
  forwardTimestamps.push(nowMs);
  return true;
}

function forwardEntryToBackend(entry: ClientLogEntry): void {
  if (!shouldForwardEntry(entry, Date.now())) {
    return;
  }

  try {
    void logClientEvent({
      level: entry.level,
      source: entry.source,
      message: entry.message,
      context: entry.stack ?? null,
    }).catch(() => undefined);
  } catch {
    // Never let transport errors propagate out of logging paths.
  }
}

export function logClientError(
  source: string,
  error: unknown,
  contextOrStack?: string | null
): ClientLogEntry {
  const { message, stack } = normalizeErrorDetails(error, contextOrStack);
  const entry = pushEntry('error', source, message, stack);
  forwardEntryToBackend(entry);
  return entry;
}

// fallow-ignore-next-line unused-export -- public warning logger API paired with logClientError
export function logClientWarn(
  source: string,
  message: string,
  context?: string | null
): ClientLogEntry {
  const entry = pushEntry('warn', source, message, context ?? undefined);
  forwardEntryToBackend(entry);
  return entry;
}

// fallow-ignore-next-line unused-export -- public info logger API paired with logClientError
export function logClientInfo(
  source: string,
  message: string,
  context?: string | null
): ClientLogEntry {
  return pushEntry('info', source, message, context ?? undefined);
}

export function getClientLogEntries(): ClientLogEntry[] {
  return [...entries];
}

// fallow-ignore-next-line unused-export -- test-only reset helper for deterministic ring-buffer specs
export function clearClientLogEntriesForTests(): void {
  entries.length = 0;
  forwardTimestamps.length = 0;
  recentForwardByKey.clear();
  nextEntryId = 1;
}

export function installGlobalErrorHandlers(): () => void {
  const handleError = (event: ErrorEvent) => {
    const location = event.filename
      ? `${event.filename}:${event.lineno ?? 0}:${event.colno ?? 0}`
      : undefined;
    logClientError(
      'window.error',
      event.error ?? (event.message || 'Uncaught window error'),
      location
    );
  };

  const handleUnhandledRejection = (event: PromiseRejectionEvent) => {
    logClientError('window.unhandledrejection', event.reason ?? 'Unhandled promise rejection');
  };

  window.addEventListener('error', handleError);
  window.addEventListener('unhandledrejection', handleUnhandledRejection);

  return () => {
    window.removeEventListener('error', handleError);
    window.removeEventListener('unhandledrejection', handleUnhandledRejection);
  };
}
