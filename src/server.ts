import fs from 'node:fs';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { fetchCatalogModels as getModels, type Catalog } from './catalog.js';
import { ModelRefError, parseModelRef } from './config/model-ref.js';
import { applyReasoningCatalog, seatRef } from './config/reasoning.js';
import { normalizeRunPlan, RunPlanError } from './run-plan.js';
import { JUDGES, resolveRoleModel } from './config/judges.js';
import { evaluateTournament, RunFailedError, type PairFailure, type TournamentRun } from './pipeline.js';
import {
  BenchDefinitionSchema,
  BenchSaveError,
  loadBenches,
  readBenchDefinitions,
  saveBench,
} from './plugins/custom.js';
import { listPlugins } from './plugins/index.js';
import { logDebug, logError, logInfo, onLog } from './utils/logger.js';

const DEFAULT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MAX_BODY_BYTES = 64 * 1024;
const DEFAULT_CANDIDATE_MODELS = [
  'deepseek/deepseek-v3.2',
  'google/gemini-2.5-flash-lite',
  'meta-llama/llama-4-scout',
];
const CONTENT_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

type RunStatus = 'running' | 'done' | 'error';
interface RunSeats {
  /** Candidate IDs as the leaderboard and failures name them, so the GUI can say how many were scored. */
  models: string[];
  /** Scenario IDs as leaderboard scenario scores name them. */
  scenarios: string[];
}
interface ActiveRun extends RunSeats {
  runId: string;
  status: RunStatus;
  logTail: string[];
  leaderboard?: TournamentRun['leaderboard'];
  /** Candidate/scenario pairs that got no score, and why. A finished or stopped run can have these. */
  failures?: PairFailure[];
  /** Judges that failed on pairs the rest of the panel still scored. */
  judgeFailures?: PairFailure[];
  error?: string;
}
export interface HandlerOptions {
  rootDir?: string;
  port: number;
  version?: string;
  fetch?: typeof fetch;
  evaluate?: typeof evaluateTournament;
}

const runs = new Map<string, ActiveRun>();
let activeApiKey: string | null = null;

const runRequestSchema = z.object({
  apiKey: z.string().min(1),
  plugin: z.string().min(1),
  models: z.array(z.string().min(1)).min(1).max(4),
  scenarioId: z.string().min(1).optional(),
  judges: z.number().int().min(1).max(5).optional(),
  judgeModels: z.record(z.string().min(1)).optional(),
  synthesizerModel: z.string().min(1).optional(),
}).strict();

const suggestCriteriaSchema = z.object({
  apiKey: z.string().min(1),
  question: z.string().min(1).max(4_000),
}).strict();

const suggestedCriteriaResponseSchema = z.object({
  criteria: z.array(z.object({
    name: z.string().regex(/^[a-z0-9_]+$/),
    description: z.string().min(1),
  }).strict()).length(3),
}).strict();

class HttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

function sendJson(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { 'Content-Type': CONTENT_TYPES['.json'] });
  response.end(JSON.stringify(body));
}

function safePath(base: string, relative: string): string | null {
  const resolved = path.resolve(base, relative);
  const prefix = `${path.resolve(base)}${path.sep}`;
  return resolved.startsWith(prefix) ? resolved : null;
}

function readSeedRuns(guiDataDir: string): string[] {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(guiDataDir, 'index.json'), 'utf8')) as { runs?: unknown };
    return Array.isArray(parsed.runs) ? parsed.runs.filter((run): run is string => typeof run === 'string') : [];
  } catch {
    return [];
  }
}

function readResultRuns(resultsDir: string): string[] {
  try {
    return fs.readdirSync(resultsDir, { withFileTypes: true })
      .filter(entry => entry.isDirectory() && entry.name.startsWith('run-') && fs.existsSync(path.join(resultsDir, entry.name, 'run.json')))
      .map(entry => entry.name)
      .sort((left, right) => right.localeCompare(left));
  } catch {
    return [];
  }
}

export function mergeRunIndex(resultsDir: string, guiDataDir: string): { runs: string[] } {
  return { runs: [...new Set([...readResultRuns(resultsDir), ...readSeedRuns(guiDataDir)])] };
}

const LOOPBACK_HOSTNAMES = new Set(['localhost', '127.0.0.1', '[::1]']);

export function isAllowedOrigin(origin: string | undefined, port: number): boolean {
  if (!origin) return true;
  // Loopback-only server: accept same-port requests from any loopback host.
  // Plain-http origins are correct here — loopback addresses carry no TLS.
  try {
    const parsed = new URL(origin);
    return parsed.protocol === 'http:'
      && LOOPBACK_HOSTNAMES.has(parsed.hostname)
      && Number(parsed.port || 80) === port;
  } catch {
    return false;
  }
}

function serveFile(response: ServerResponse, file: string): boolean {
  try {
    if (!fs.statSync(file).isFile()) return false;
    response.writeHead(200, { 'Content-Type': CONTENT_TYPES[path.extname(file).toLowerCase()] ?? 'application/octet-stream' });
    fs.createReadStream(file).pipe(response);
    return true;
  } catch {
    return false;
  }
}

async function readJsonBody(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > MAX_BODY_BYTES) throw new HttpError(413, 'request body too large');
    chunks.push(buffer);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
  } catch {
    throw new HttpError(400, 'invalid JSON body');
  }
}

function allocateRunId(resultsDir: string, date = new Date()): string {
  let offset = 0;
  while (true) {
    const stamp = new Date(date.getTime() + offset * 1000).toISOString().slice(0, 19).replace('T', '-').replaceAll(':', '');
    const runId = `run-${stamp}`;
    if (!fs.existsSync(path.join(resultsDir, runId)) && !runs.has(runId)) return runId;
    offset += 1;
  }
}

function scrub(message: string, apiKey: string): string {
  return apiKey ? message.replaceAll(apiKey, '[redacted]') : message;
}

export function findUnknownModelId(
  requestedModelIds: string[],
  availableModelIds: Iterable<string>,
): string | undefined {
  const available = new Set(availableModelIds);
  return requestedModelIds.find(modelId => {
    const ref = parseModelRef(modelId);
    return ref.route === 'openrouter' && !available.has(ref.model);
  });
}

function stripJsonFence(value: string): string {
  return value.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();
}

async function suggestCriteria(fetcher: typeof fetch, apiKey: string, question: string): Promise<z.infer<typeof suggestedCriteriaResponseSchema>> {
  for (let attempt = 0; attempt < 2; attempt++) {
    const response = await fetcher('https://openrouter.ai/api/v1/chat/completions', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: 'deepseek/deepseek-v3.2',
        max_tokens: 500,
        messages: [{
          role: 'user',
          content: `Create exactly 3 distinct scoring criteria for judging AI answers to the question below. Criterion names must be concise snake_case. Descriptions must state what strong performance looks like. Return strict JSON only in this shape: {"criteria":[{"name":"snake_case","description":"..."}]}.\n\nQuestion:\n${question}`,
        }],
      }),
    });
    if (!response.ok) throw new Error(`OpenRouter criteria request failed (${response.status})`);
    const body = await response.json() as { choices?: Array<{ message?: { content?: unknown } }> };
    const content = body.choices?.[0]?.message?.content;
    if (typeof content === 'string') {
      try {
        return suggestedCriteriaResponseSchema.parse(JSON.parse(stripJsonFence(content)) as unknown);
      } catch {
        // Retry once when the model returns malformed or shape-drifted JSON.
      }
    }
  }
  throw new Error('OpenRouter did not return three valid scoring criteria after one retry');
}

function runInBackground(input: z.infer<typeof runRequestSchema>, seats: RunSeats, runId: string, resultsDir: string, evaluate: typeof evaluateTournament, catalog: Catalog): void {
  const state: ActiveRun = { runId, status: 'running', logTail: [], ...seats };
  runs.set(runId, state);
  const scrubFailures = (failures: PairFailure[] = []) =>
    failures.map(failure => ({ ...failure, error: scrub(failure.error, input.apiKey) }));
  activeApiKey = input.apiKey;
  const previousKey = process.env.OPENROUTER_API_KEY;
  process.env.OPENROUTER_API_KEY = input.apiKey;
  const unsubscribe = onLog(line => {
    state.logTail.push(scrub(line, input.apiKey));
    if (state.logTail.length > 50) state.logTail.splice(0, state.logTail.length - 50);
  });
  logInfo(`Starting local GUI run ${runId}`);
  void evaluate({
    catalog,
    models: input.models,
    plugin: input.plugin,
    scenarios: input.scenarioId ? [input.scenarioId] : undefined,
    judges: input.judges,
    judgeModels: input.judgeModels,
    synthesizerModel: input.synthesizerModel,
    outputRoot: resultsDir,
    runId,
  }).then(run => {
    state.failures = scrubFailures(run.failures);
    state.judgeFailures = scrubFailures(run.judgeFailures);
    state.leaderboard = JSON.parse(fs.readFileSync(path.join(run.runDir, 'leaderboard.json'), 'utf8')) as TournamentRun['leaderboard'];
    state.status = 'done';
    logInfo(`Completed local GUI run ${runId}`);
  }).catch((error: unknown) => {
    if (error instanceof RunFailedError) {
      state.failures = scrubFailures(error.failures);
      state.judgeFailures = scrubFailures(error.judgeFailures);
    }
    state.status = 'error';
    state.error = scrub(error instanceof Error ? error.message : String(error), input.apiKey);
    logError(`Local GUI run ${runId} failed: ${state.error}`);
  }).finally(() => {
    unsubscribe();
    activeApiKey = null;
    if (previousKey === undefined) delete process.env.OPENROUTER_API_KEY;
    else process.env.OPENROUTER_API_KEY = previousKey;
  });
}

export function createRequestHandler(options: HandlerOptions): http.RequestListener {
  const rootDir = path.resolve(options.rootDir ?? DEFAULT_ROOT);
  const guiDir = path.join(rootDir, 'gui', 'dist');
  const guiDataDir = path.join(guiDir, 'data');
  const resultsDir = path.join(rootDir, 'results');
  const benchesDir = path.join(rootDir, 'benches');
  const fetcher = options.fetch ?? fetch;
  const evaluate = options.evaluate ?? evaluateTournament;
  const version = options.version ?? (() => {
    try { return (JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8')) as { version?: string }).version ?? 'unknown'; }
    catch { return 'unknown'; }
  })();
  loadBenches(benchesDir);

  return async (request, response) => {
    try {
      if (!isAllowedOrigin(request.headers.origin, options.port)) {
        sendJson(response, 403, { error: 'origin not allowed' });
        return;
      }
      const url = new URL(request.url ?? '/', `http://127.0.0.1:${options.port}`);
      const pathname = decodeURIComponent(url.pathname);

      if (request.method === 'GET' && pathname === '/api/health') {
        sendJson(response, 200, { ok: true, version });
        return;
      }
      if (request.method === 'GET' && pathname === '/api/models') {
        try {
          sendJson(response, 200, await getModels(fetcher));
        } catch (error) {
          sendJson(response, 502, { error: error instanceof Error ? error.message : String(error) });
        }
        return;
      }
      if (request.method === 'GET' && pathname === '/api/defaults') {
        sendJson(response, 200, {
          candidates: DEFAULT_CANDIDATE_MODELS,
          judges: JUDGES.map(({ role, name, model, route, reasoning }) => ({ role, name, model: seatRef(route, model, reasoning) })),
          synthesizer: resolveRoleModel('synthesizer'),
        });
        return;
      }
      if (request.method === 'GET' && pathname === '/api/plugins') {
        sendJson(response, 200, listPlugins().map(plugin => ({
          name: plugin.name,
          description: plugin.description,
          scenarios: plugin.scenarios.map(scenario => ({ id: scenario.id, name: scenario.name })),
        })));
        return;
      }
      if (request.method === 'GET' && pathname === '/api/benches') {
        sendJson(response, 200, readBenchDefinitions(benchesDir));
        return;
      }
      if (request.method === 'POST' && pathname === '/api/benches') {
        const parsed = BenchDefinitionSchema.safeParse(await readJsonBody(request));
        if (!parsed.success) {
          sendJson(response, 400, { error: 'invalid bench definition', details: parsed.error.flatten() });
          return;
        }
        try {
          saveBench(benchesDir, parsed.data);
        } catch (error) {
          if (error instanceof BenchSaveError) {
            sendJson(response, error.code === 'conflict' ? 409 : 400, { error: error.message });
            return;
          }
          throw error;
        }
        sendJson(response, 201, { name: parsed.data.name });
        return;
      }
      if (request.method === 'POST' && pathname === '/api/suggest-criteria') {
        const parsed = suggestCriteriaSchema.safeParse(await readJsonBody(request));
        if (!parsed.success) {
          sendJson(response, 400, { error: 'invalid criteria request', details: parsed.error.flatten() });
          return;
        }
        try {
          sendJson(response, 200, await suggestCriteria(fetcher, parsed.data.apiKey, parsed.data.question));
        } catch (error) {
          sendJson(response, 502, { error: scrub(error instanceof Error ? error.message : String(error), parsed.data.apiKey) });
        }
        return;
      }
      if (request.method === 'POST' && pathname === '/api/runs') {
        const body = await readJsonBody(request);
        const parsed = runRequestSchema.safeParse(body);
        if (!parsed.success) {
          sendJson(response, 400, { error: 'invalid run request', details: parsed.error.flatten() });
          return;
        }
        if (activeApiKey !== null) {
          sendJson(response, 409, { error: 'a run is already in progress' });
          return;
        }
        let catalog: Catalog;
        try {
          catalog = { source: 'live', models: await getModels(fetcher) };
          const requestedModels = [
            ...parsed.data.models,
            ...Object.values(parsed.data.judgeModels ?? {}),
            ...(parsed.data.synthesizerModel ? [parsed.data.synthesizerModel] : []),
          ];
          const unknownModel = findUnknownModelId(requestedModels, catalog.models.map(model => model.id));
          if (unknownModel) {
            sendJson(response, 400, {
              error: scrub(`Unknown OpenRouter model ID: "${unknownModel}"`, parsed.data.apiKey),
            });
            return;
          }
        } catch (error) {
          sendJson(response, error instanceof ModelRefError ? 400 : 502, {
            error: scrub(error instanceof Error ? error.message : String(error), parsed.data.apiKey),
          });
          return;
        }
        let seats: RunSeats;
        try {
          // Same checks the run makes, so a bad level or scenario fails here instead of in the background.
          const plan = normalizeRunPlan({
            bench: parsed.data.plugin,
            candidates: parsed.data.models,
            scenarios: parsed.data.scenarioId ? [parsed.data.scenarioId] : undefined,
            synthesizer: parsed.data.synthesizerModel,
          }, { judges: parsed.data.judges, judgeModels: parsed.data.judgeModels });
          const check = applyReasoningCatalog(plan, catalog);
          if (check.errors.length) throw new RunPlanError(check.errors.join('\n'));
          seats = {
            models: plan.candidates.map(candidate => candidate.id),
            scenarios: plan.scenarios.map(scenario => scenario.id),
          };
        } catch (error) {
          sendJson(response, 400, {
            error: scrub(error instanceof Error ? error.message : String(error), parsed.data.apiKey),
          });
          return;
        }
        const runId = allocateRunId(resultsDir);
        runInBackground(parsed.data, seats, runId, resultsDir, evaluate, catalog);
        sendJson(response, 202, { runId });
        return;
      }
      const runMatch = request.method === 'GET' ? pathname.match(/^\/api\/runs\/(run-[a-zA-Z0-9-]+)$/) : null;
      if (runMatch) {
        const state = runs.get(runMatch[1]);
        if (!state) sendJson(response, 404, { error: 'run not found' });
        else sendJson(response, 200, state);
        return;
      }
      if (pathname === '/api' || pathname.startsWith('/api/')) {
        sendJson(response, 404, { error: 'not found' });
        return;
      }

      if (pathname === '/data') {
        sendJson(response, 404, { error: 'not found' });
        return;
      }
      if (request.method === 'GET' && pathname === '/data/index.json') {
        sendJson(response, 200, mergeRunIndex(resultsDir, guiDataDir));
        return;
      }
      if (request.method === 'GET' && pathname.startsWith('/data/')) {
        const relative = pathname.slice('/data/'.length);
        const resultFile = safePath(resultsDir, relative);
        const seedFile = safePath(guiDataDir, relative);
        if ((resultFile && serveFile(response, resultFile)) || (seedFile && serveFile(response, seedFile))) return;
        sendJson(response, 404, { error: 'data file not found' });
        return;
      }
      if (request.method !== 'GET') {
        sendJson(response, 404, { error: 'not found' });
        return;
      }
      const staticRelative = pathname === '/' ? 'index.html' : pathname.slice(1);
      const staticFile = safePath(guiDir, staticRelative);
      if (staticFile && serveFile(response, staticFile)) return;
      if (!serveFile(response, path.join(guiDir, 'index.html'))) sendJson(response, 404, { error: 'GUI build not found' });
    } catch (error) {
      const status = error instanceof HttpError ? error.status : 500;
      sendJson(response, status, { error: error instanceof Error ? error.message : 'internal server error' });
    }
  };
}

function listen(server: http.Server, port: number, host: string): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.off('error', reject);
      resolve();
    });
  });
}

export async function startServer(options: { port?: number; rootDir?: string; listenIPv6?: boolean } = {}): Promise<{ server: http.Server; url: string }> {
  const requestedPort = options.port ?? 4600;
  if (!Number.isInteger(requestedPort) || requestedPort < 0 || requestedPort > 65535) throw new Error('Port must be an integer between 0 and 65535');
  const server = http.createServer();
  await listen(server, requestedPort, '127.0.0.1');
  const address = server.address();
  if (!address || typeof address === 'string') {
    server.close();
    throw new Error('Could not determine the local GUI port');
  }
  const port = address.port;
  const handler = createRequestHandler({ port, rootDir: options.rootDir });
  server.on('request', handler);
  // Browsers on Windows often resolve localhost to ::1 first; listen on both
  // loopbacks so neither address family gets connection-refused. IPv6 loopback
  // is best-effort — some machines have IPv6 disabled entirely.
  if (options.listenIPv6 !== false) {
    try {
      await listen(http.createServer(handler), port, '::1');
    } catch (error) {
      logDebug(`IPv6 loopback bind skipped (IPv4-only host?): ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return { server, url: `http://localhost:${port}` };
}
