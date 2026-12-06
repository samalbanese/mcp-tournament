import type { ZodType, ZodTypeDef } from 'zod';
import type { ModelMessage, ModelResponse } from '../clients/types.js';
import { RETRY_ATTEMPTS } from '../config/constants.js';
import { logWarn } from '../utils/logger.js';
import { redactProviderKeys } from '../utils/redact.js';

export type JsonReply<T> = { ok: true; value: T } | { ok: false; error: string };

const MAX_REPORTED_ISSUES = 5;
// About 4K tokens: enough to show the JSON a model must fix, small enough that a re-ask
// after a long reasoning-heavy reply usually still fits the model's context window.
const MAX_ECHOED_REPLY = 16_000;
// A failed request's error ends up in the one-line failure reason the GUI shows.
const MAX_REQUEST_ERROR = 200;
// Each scan reuses the result of every `{` after it, so ordinary replies cost about one pass.
// Crafted brace and quote patterns can still cost braces × length; past this budget the reply
// is rejected, since an unscanned `{` could enclose the best object found so far.
const MAX_SCAN_STEPS = 10_000_000;
const TOO_TANGLED = 'The reply has too many braces outside its JSON to find the JSON object reliably.';

/**
 * Index of the `}` that closes the object opening at `start`, -1 if it never closes, or null if
 * the shared step budget ran out. String-aware, so braces inside JSON strings do not count.
 * `closes` holds the result for every `{` after `start`, so a nested object is skipped in one step.
 */
function closingBrace(text: string, start: number, closes: Map<number, number>, budget: { steps: number }): number | null {
  let depth = 0;
  let inString = false;
  for (let index = start; index < text.length; index++) {
    if (--budget.steps < 0) return null;
    const char = text[index];
    if (inString) {
      if (char === '\\') index++;
      else if (char === '"') inString = false;
    } else if (char === '"') inString = true;
    else if (char === '{') {
      // A scan from that `{` also started outside a string, so it saw what this one would.
      const close = closes.get(index);
      if (close === undefined) depth++;
      else if (close === -1) return -1;
      else index = close;
    } else if (char === '}' && --depth === 0) return index;
  }
  return -1;
}

/** One line of a failed request's error, without provider keys, for logs and failure reasons. */
function requestErrorLine(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  // Redact before cutting: a key cut in half would no longer match.
  const line = redactProviderKeys(message.replace(/\s+/g, ' ').trim());
  return line.length > MAX_REQUEST_ERROR ? `${line.slice(0, MAX_REQUEST_ERROR - 1)}…` : line;
}

function check<T>(candidate: string, schema: ZodType<T, ZodTypeDef, unknown>, prepare: (value: unknown) => unknown): JsonReply<T> {
  let value: unknown;
  try {
    value = JSON.parse(candidate);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { ok: false, error: `Invalid JSON: ${message.replace(/\s+/g, ' ')}` };
  }
  const result = schema.safeParse(prepare(value));
  if (result.success) return { ok: true, value: result.data };
  const issues = result.error.issues.slice(0, MAX_REPORTED_ISSUES)
    .map(issue => `${issue.path.join('.') || '(top level)'}: ${issue.message}`);
  return { ok: false, error: `The JSON does not match the required shape: ${issues.join('; ')}` };
}

/**
 * Reads the model's answer out of a reply. Models wrap their JSON in markdown fences,
 * explanations, or a visible reasoning preamble that itself contains braces and draft JSON
 * (qwen3.5-flash's "Thinking Process:" block). Every `{` is tried, from the last one back,
 * and the answer is the valid object that ends last; an object nested inside it never wins
 * over it. If the final object is broken, an earlier valid one (a complete draft) is used.
 * Corrupted JSON is never repaired by guessing: the error describes the final object so the
 * model can be asked to fix it. A reply too tangled to scan fully is rejected the same way.
 */
export function parseJsonReply<T>(
  text: string,
  schema: ZodType<T, ZodTypeDef, unknown>,
  prepare: (value: unknown) => unknown = value => value,
): JsonReply<T> {
  let start = text.lastIndexOf('{');
  if (start === -1) return { ok: false, error: 'The reply has no JSON object.' };
  const budget = { steps: MAX_SCAN_STEPS };
  const closes = new Map<number, number>();
  let best: { end: number; value: T } | null = null;
  let final: { end: number; error: string } | null = null;
  while (start !== -1) {
    const end = closingBrace(text, start, closes, budget);
    if (end === null) return { ok: false, error: TOO_TANGLED };
    closes.set(start, end);
    // Starts only move backwards, so an object ending at or after the best one encloses it.
    // One ending earlier is a separate, earlier object and cannot beat it.
    if (end !== -1 && (!best || end >= best.end)) {
      // Parsing counts against the budget too, or many long candidates could each be parsed.
      budget.steps -= end + 1 - start;
      if (budget.steps < 0) return { ok: false, error: TOO_TANGLED };
      const result = check(text.slice(start, end + 1), schema, prepare);
      if (result.ok) best = { end, value: result.value };
      // Report the object that ends last; on a tie the later start is the real JSON, since
      // a stray brace in earlier prose would start before it.
      else if (!final || end > final.end) final = { end, error: result.error };
    }
    start = start > 0 ? text.lastIndexOf('{', start - 1) : -1;
  }
  if (best) return { ok: true, value: best.value };
  return {
    ok: false,
    error: final?.error ?? 'The reply has no complete JSON object; it may have been cut off.',
  };
}

/** The follow-up turn that shows a model why its reply could not be used. */
export function correctionRequest(error: string): string {
  return `Your reply could not be used. ${error}\n\nReply again with only the corrected JSON object: no reasoning, no markdown fence, nothing before or after it.`;
}

/**
 * The conversation for one attempt: the prompt, plus, after an unreadable reply, that reply
 * and the reason it failed. Only the latest failure is shown, so a re-ask stays one exchange
 * long however many attempts came before it.
 */
export function retryConversation(prompt: string, failure: { raw: string; error: string } | null): ModelMessage[] {
  const messages: ModelMessage[] = [{ role: 'user', content: prompt }];
  // An empty reply has nothing to correct, and some providers reject empty assistant turns.
  if (failure?.raw.trim()) {
    const shown = failure.raw.length > MAX_ECHOED_REPLY
      ? `[Earlier part of this reply omitted]\n${failure.raw.slice(-MAX_ECHOED_REPLY)}`
      : failure.raw;
    messages.push(
      { role: 'assistant', content: shown },
      { role: 'user', content: correctionRequest(failure.error) },
    );
  }
  return messages;
}

export interface JsonRequestResult<T> {
  value: T | null;
  /** The last reply received; kept for diagnosis when none was usable. */
  raw: string;
  /** Why the last reply could not be read; absent on success. */
  error?: string;
  /** How many replies came back; a request that failed outright is not counted. */
  replies: number;
  /** One line on the last request that failed after a reply came back, without provider keys. */
  requestError?: string;
  inputTokens: number;
  outputTokens: number;
}

/**
 * Asks for JSON up to RETRY_ATTEMPTS + 1 times. Budget models occasionally emit
 * token-corrupted JSON ("score":قم 8, reasoning text where a number belongs), so after an
 * unreadable reply the next request shows the model that reply and the parse error.
 */
export async function requestJson<T>(
  label: string,
  prompt: string,
  send: (messages: ModelMessage[]) => Promise<ModelResponse>,
  parse: (text: string) => JsonReply<T>,
): Promise<JsonRequestResult<T>> {
  let failure: { raw: string; error: string } | null = null;
  let showFailure = true;
  let requestError: string | undefined;
  let replies = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  for (let attempt = 0; attempt <= RETRY_ATTEMPTS; attempt++) {
    let response: ModelResponse;
    try {
      response = await send(retryConversation(prompt, showFailure ? failure : null));
    } catch (error) {
      // A failed first call is a real API failure. After an unreadable reply, keep that reply
      // (it is what gets saved for diagnosis) and spend any try left on the plain prompt: the
      // echoed reply may be what pushed the request past the model's context window.
      if (!failure) throw error;
      requestError = requestErrorLine(error);
      logWarn(`  ${label} re-ask failed: ${requestError}`);
      if (!showFailure) break;
      showFailure = false;
      continue;
    }
    replies++;
    inputTokens += response.usage.input_tokens;
    outputTokens += response.usage.output_tokens;
    const reply = parse(response.text);
    if (reply.ok) return { value: reply.value, raw: response.text, replies, inputTokens, outputTokens };
    failure = { raw: response.text, error: reply.error };
    logWarn(`  ${label} reply unreadable, try ${attempt + 1} of ${RETRY_ATTEMPTS + 1}: ${reply.error}`);
  }
  return { value: null, raw: failure?.raw ?? '', error: failure?.error, replies, requestError, inputTokens, outputTokens };
}
