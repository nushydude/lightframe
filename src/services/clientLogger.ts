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

const POSIX_SENSITIVE_ROOTS = ['/Users/', '/home/', '/mnt/', '/Volumes/', '/tmp/'] as const;

const HARD_PROSE_STOPWORDS = new Set([
  'failed',
  'error',
  'denied',
  'missing',
  'not',
  'no',
  'is',
  'was',
  'could',
  'cannot',
  'unable',
  'cleanly',
  'successfully',
  'because',
  'while',
  'when',
  'after',
  'before',
  'during',
  'returned',
  'exited',
  'timed',
  'blocked',
  'rejected',
  'unavailable',
  'expired',
  'invalid',
  'corrupt',
  'empty',
  'found',
  'exists',
  'opened',
  'closed',
  'saved',
  'loaded',
  'deleted',
  'removed',
  'moved',
  'copied',
  'renamed',
  'written',
  'read',
  'code',
  'status',
  'exit',
]);

const CONNECTOR_STOPWORDS = new Set(['and', 'or', 'with', 'for', 'from', 'to', 'in', 'on', 'at']);

function isAsciiAlpha(ch: string | undefined): boolean {
  if (!ch) return false;
  const code = ch.charCodeAt(0);
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function isAsciiAlnum(ch: string | undefined): boolean {
  if (!ch) return false;
  const code = ch.charCodeAt(0);
  return (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function isAsciiWhitespace(ch: string | undefined): boolean {
  return ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n' || ch === '\f' || ch === '\v';
}

function startsWithIgnoreCase(text: string, pos: number, prefix: string): boolean {
  return text.slice(pos, pos + prefix.length).toLowerCase() === prefix.toLowerCase();
}

function startsPosixSensitivePath(text: string, pos: number): boolean {
  return POSIX_SENSITIVE_ROOTS.some((root) => text.startsWith(root, pos));
}

function startsDrivePath(text: string, pos: number): boolean {
  if (pos + 2 >= text.length) return false;
  return (
    isAsciiAlpha(text[pos]) &&
    text[pos + 1] === ':' &&
    (text[pos + 2] === '\\' || (text[pos + 2] === '/' && text[pos + 3] !== '/'))
  );
}

function startsPathOrUrlAt(text: string, pos: number): boolean {
  if (pos >= text.length) return false;
  if (
    startsWithIgnoreCase(text, pos, 'file://') ||
    startsWithIgnoreCase(text, pos, 'asset://') ||
    startsWithIgnoreCase(text, pos, 'lightframe-media://') ||
    startsWithIgnoreCase(text, pos, 'http://') ||
    startsWithIgnoreCase(text, pos, 'https://') ||
    text.startsWith('\\\\', pos) ||
    text.startsWith('//', pos) ||
    startsPosixSensitivePath(text, pos)
  ) {
    return true;
  }
  return startsDrivePath(text, pos);
}

const HARD_PATH_DELIMITERS = new Set(['\r', '\n', '\t', '"', '`', '<', '>', '|', ';', ']', '}']);
const TOKEN_DELIMITERS = new Set(["'", '"', '`', '<', '>', '|', ',', ';', ')', ']', '}']);

function isHardUnquotedPathDelimiter(
  text: string,
  pos: number,
  pathStart: number,
  minColonOffset: number
): boolean {
  const ch = text[pos];
  if (HARD_PATH_DELIMITERS.has(ch)) {
    return true;
  }
  if (ch === ':' && pos - pathStart > minColonOffset) {
    const next = text[pos + 1];
    return next === undefined || isAsciiWhitespace(next) || next === ':';
  }
  return false;
}

function endsWithFileExtension(segment: string): boolean {
  const dotIndex = segment.lastIndexOf('.');
  if (dotIndex <= 0) return false;
  const stem = segment.slice(0, dotIndex);
  const ext = segment.slice(dotIndex + 1);
  if (!stem || stem.endsWith('/') || stem.endsWith('\\') || stem.endsWith(' ')) {
    return false;
  }
  if (ext.length < 1 || ext.length > 8) return false;
  let hasAlpha = false;
  for (let i = 0; i < ext.length; i += 1) {
    if (!isAsciiAlnum(ext[i])) return false;
    if (isAsciiAlpha(ext[i])) hasAlpha = true;
  }
  return hasAlpha;
}

function isHardProseStopword(word: string): boolean {
  return HARD_PROSE_STOPWORDS.has(word.toLowerCase());
}

function isConnectorStopword(word: string): boolean {
  return CONNECTOR_STOPWORDS.has(word.toLowerCase());
}

function readTrimmedTokenBounds(
  text: string,
  from: number,
  limit: number
): { start: number; end: number; next: number } | null {
  let pos = from;
  while (pos < limit && isAsciiWhitespace(text[pos])) pos += 1;
  const tokStart = pos;
  while (pos < limit && !isAsciiWhitespace(text[pos])) pos += 1;
  if (tokStart >= pos) return null;

  let trimmedEnd = pos;
  while (trimmedEnd > tokStart && (text[trimmedEnd - 1] === ',' || text[trimmedEnd - 1] === ':')) {
    trimmedEnd -= 1;
  }
  return { start: tokStart, end: trimmedEnd, next: pos };
}

function findLastExtensionEnd(text: string, from: number, limit: number): number {
  let pos = from;
  let lastExtEnd = -1;

  while (pos < limit) {
    const bounds = readTrimmedTokenBounds(text, pos, limit);
    if (!bounds) break;
    pos = bounds.next;
    if (bounds.end <= bounds.start) continue;

    const token = text.slice(bounds.start, bounds.end);
    if (endsWithFileExtension(token)) {
      lastExtEnd = bounds.end;
    } else if (isHardProseStopword(token) || (lastExtEnd >= 0 && isConnectorStopword(token))) {
      break;
    }
  }

  return lastExtEnd;
}

function readNextToken(text: string, from: number, limit: number): string {
  let tokStart = from;
  while (tokStart < limit && text[tokStart] === ' ') tokStart += 1;
  let tokEnd = tokStart;
  while (tokEnd < limit && !isAsciiWhitespace(text[tokEnd])) tokEnd += 1;
  return text.slice(tokStart, tokEnd);
}

function isUnquotedSpaceBoundary(text: string, pos: number): boolean {
  return (
    startsPathOrUrlAt(text, pos + 1) || text.startsWith(' / ', pos) || text.startsWith(' \\ ', pos)
  );
}

function findUnquotedLookaheadEnd(
  text: string,
  from: number,
  pathStart: number,
  minColonOffset: number
): number {
  let pos = from;
  while (pos < text.length) {
    if (
      isHardUnquotedPathDelimiter(text, pos, pathStart, minColonOffset) ||
      (text[pos] === ' ' && isUnquotedSpaceBoundary(text, pos))
    ) {
      break;
    }
    pos += 1;
  }
  return pos;
}

function currentPathSegment(text: string, start: number, end: number): string {
  const slice = text.slice(start, end);
  const sepIdx = Math.max(slice.lastIndexOf('/'), slice.lastIndexOf('\\'));
  return sepIdx >= 0 ? slice.slice(sepIdx + 1) : slice;
}

function scanTokenEnd(text: string, start: number, quotedDelim: string | null): number {
  let end = start;
  while (end < text.length) {
    const ch = text[end];
    if (quotedDelim) {
      if (ch === quotedDelim || ch === '\r' || ch === '\n') break;
    } else if (isAsciiWhitespace(ch) || TOKEN_DELIMITERS.has(ch)) {
      break;
    }
    end += 1;
  }
  return end;
}

const SINGLE_QUOTE_PATH_PREV_DELIMS = new Set([' ', "'", ',', ';']);

function findSingleQuotedScanBounds(
  text: string,
  start: number
): { limit: number; lastSep: number } {
  let scan = start;
  let lastSep = -1;
  while (scan < text.length) {
    const ch = text[scan];
    if (ch === '\r' || ch === '\n') break;
    if (
      scan > start &&
      SINGLE_QUOTE_PATH_PREV_DELIMS.has(text[scan - 1]) &&
      startsPathOrUrlAt(text, scan)
    ) {
      break;
    }
    if (ch === '\\' || ch === '/') lastSep = scan;
    scan += 1;
  }
  return { limit: scan, lastSep };
}

function isClosingSingleQuote(text: string, start: number, end: number, lastSep: number): boolean {
  if (isAsciiAlnum(text[end + 1])) return false;
  if (endsWithFileExtension(currentPathSegment(text, start, end))) return true;
  return end >= lastSep;
}

function scanSingleQuotedPathEnd(text: string, start: number): number {
  const { limit, lastSep } = findSingleQuotedScanBounds(text, start);
  let end = start;
  while (end < limit) {
    if (text[end] === "'" && isClosingSingleQuote(text, start, end, lastSep)) {
      break;
    }
    end += 1;
  }
  return end;
}

function scanQuotedPathEnd(text: string, start: number, quotedDelim: string): number {
  if (quotedDelim === "'") {
    return scanSingleQuotedPathEnd(text, start);
  }
  let end = start;
  while (end < text.length) {
    const ch = text[end];
    if (ch === quotedDelim || ch === '\r' || ch === '\n') break;
    end += 1;
  }
  return end;
}

function endsWithFileExtensionAt(
  text: string,
  segStart: number,
  end: number,
  lastDot: number
): boolean {
  if (lastDot <= segStart || lastDot >= end) return false;
  const extLen = end - lastDot - 1;
  if (extLen < 1 || extLen > 8) return false;
  const prev = text[lastDot - 1];
  if (prev === '/' || prev === '\\' || prev === ' ') return false;
  let hasAlpha = false;
  for (let i = lastDot + 1; i < end; i += 1) {
    if (!isAsciiAlnum(text[i])) return false;
    if (isAsciiAlpha(text[i])) hasAlpha = true;
  }
  return hasAlpha;
}

function isSpaceStoppingUnquotedPath(
  text: string,
  end: number,
  spanEnd: number,
  segmentHasExt: boolean,
  hasContinuation: boolean
): boolean {
  if (segmentHasExt) {
    return !hasContinuation;
  }
  if (hasContinuation) {
    return false;
  }
  const nextToken = readNextToken(text, end + 1, spanEnd);
  const trimmed = nextToken.replace(/[,:]+$/, '');
  return (
    !trimmed ||
    nextToken.startsWith('(') ||
    isHardProseStopword(trimmed) ||
    isConnectorStopword(trimmed)
  );
}

function isSoftDelimiterStoppingUnquotedPath(
  text: string,
  end: number,
  spanEnd: number,
  segmentHasExt: boolean,
  hasContinuation: boolean
): boolean {
  const ch = text[end];
  if (ch === "'") {
    return !isAsciiAlnum(text[end + 1]) && !hasContinuation;
  }
  if (ch === ',') {
    return segmentHasExt || !hasContinuation;
  }
  if (ch === ' ') {
    return isSpaceStoppingUnquotedPath(text, end, spanEnd, segmentHasExt, hasContinuation);
  }
  return isAsciiWhitespace(ch);
}

function scanPathEnd(
  text: string,
  start: number,
  quotedDelim: string | null,
  minColonOffset: number
): number {
  if (quotedDelim) {
    return scanQuotedPathEnd(text, start, quotedDelim);
  }

  const spanEnd = findUnquotedLookaheadEnd(text, start, start, minColonOffset);
  const spanSlice = text.slice(start, spanEnd);
  const lastSepRel = Math.max(spanSlice.lastIndexOf('\\'), spanSlice.lastIndexOf('/'));
  const lastSep = lastSepRel >= 0 ? start + lastSepRel : -1;
  const lastExtEnd = findLastExtensionEnd(text, lastSep >= 0 ? lastSep + 1 : start, spanEnd);

  let end = start;
  let openParens = 0;
  let segStart = start;
  let lastDot = -1;

  while (end < spanEnd) {
    const ch = text[end];
    if (ch === '\\' || ch === '/') {
      segStart = end + 1;
      lastDot = -1;
    } else if (ch === '.') {
      lastDot = end;
    } else if (ch === '(') {
      openParens += 1;
    } else if (ch === ')') {
      if (openParens === 0) break;
      openParens -= 1;
    } else if (
      isSoftDelimiterStoppingUnquotedPath(
        text,
        end,
        spanEnd,
        endsWithFileExtensionAt(text, segStart, end, lastDot),
        end < lastSep || end < lastExtEnd
      )
    ) {
      break;
    }
    end += 1;
  }

  return end;
}

function matchUrlSpan(
  text: string,
  start: number,
  quotedDelim: string | null
): { end: number; replacement: string } | null {
  if (
    startsWithIgnoreCase(text, start, 'asset://') ||
    startsWithIgnoreCase(text, start, 'http://asset.localhost') ||
    startsWithIgnoreCase(text, start, 'https://asset.localhost') ||
    startsWithIgnoreCase(text, start, 'lightframe-media://') ||
    startsWithIgnoreCase(text, start, 'http://lightframe-media.localhost') ||
    startsWithIgnoreCase(text, start, 'https://lightframe-media.localhost')
  ) {
    return { end: scanTokenEnd(text, start, quotedDelim), replacement: '[redacted-asset-url]' };
  }

  if (startsWithIgnoreCase(text, start, 'file://')) {
    return { end: scanPathEnd(text, start, quotedDelim, 4), replacement: '[redacted-path]' };
  }

  return null;
}

function matchWindowsOrUncSpan(
  text: string,
  start: number,
  prev: string | undefined,
  quotedDelim: string | null
): { end: number; replacement: string } | null {
  const isVerbatimUnc =
    startsWithIgnoreCase(text, start, '\\\\?\\UNC\\') ||
    startsWithIgnoreCase(text, start, '//?/UNC/');
  if (isVerbatimUnc && prev !== ':') {
    return { end: scanPathEnd(text, start, quotedDelim, 4), replacement: '[redacted-unc-path]' };
  }

  const isVerbatimPrefix = text.startsWith('\\\\?\\', start) || text.startsWith('//?/', start);
  if (isVerbatimPrefix && startsDrivePath(text, start + 4)) {
    return { end: scanPathEnd(text, start, quotedDelim, 6), replacement: '[redacted-path]' };
  }

  const uncChar = text[start + 2];
  if (
    text.startsWith('\\\\', start) &&
    uncChar &&
    !isAsciiWhitespace(uncChar) &&
    uncChar !== '\\'
  ) {
    return { end: scanPathEnd(text, start, quotedDelim, 2), replacement: '[redacted-unc-path]' };
  }

  if (startsDrivePath(text, start) && !isAsciiAlnum(prev)) {
    return { end: scanPathEnd(text, start, quotedDelim, 2), replacement: '[redacted-path]' };
  }

  return null;
}

function matchSensitiveSpan(
  text: string,
  start: number
): { end: number; replacement: string } | null {
  const prev = start > 0 ? text[start - 1] : undefined;
  const quotedDelim = prev === "'" || prev === '"' || prev === '`' ? prev : null;

  const urlMatch = matchUrlSpan(text, start, quotedDelim);
  if (urlMatch) return urlMatch;

  const winMatch = matchWindowsOrUncSpan(text, start, prev, quotedDelim);
  if (winMatch) return winMatch;

  const posixBoundaryOk =
    prev === undefined || (!isAsciiAlnum(prev) && prev !== '_' && prev !== '/');
  if (posixBoundaryOk && startsPosixSensitivePath(text, start)) {
    return { end: scanPathEnd(text, start, quotedDelim, 1), replacement: '[redacted-path]' };
  }

  return null;
}

/** Redact local filesystem paths and asset URLs before storing or forwarding log strings. */
export function sanitizeLogText(value: string): string {
  if (!value) {
    return '';
  }

  let out = '';
  let i = 0;
  while (i < value.length) {
    const match = matchSensitiveSpan(value, i);
    if (match) {
      out += match.replacement;
      i = match.end;
      continue;
    }
    out += value[i];
    i += 1;
  }
  return out;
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
