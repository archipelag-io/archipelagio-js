/**
 * Archipelag.io SDK Client
 */

import {
  ArchipelagError,
  AuthenticationError,
  InsufficientCreditsError,
  JobFailedError,
  NotFoundError,
  RateLimitError,
  TimeoutError,
  ValidationError,
  parseErrorBody,
} from './errors';
import { Tools } from './tool-cargos';
import type {
  Account,
  AgentOptions,
  AgentResult,
  ChatCompletion,
  ChatCompletionChunk,
  ChatCompletionParams,
  ChatMessage,
  CompletionUsage,
  Tool,
  ToolCall,
  ToolDefinition,
  ApiKey,
  BatchJob,
  BatchOptions,
  BatchProgress,
  BatchProgressCallback,
  CancelJobResult,
  ChatOptions,
  ChatResult,
  ClientOptions,
  CreateJobRequest,
  ImageOptions,
  ImageResult,
  Job,
  JobOutput,
  JobState,
  StreamCallbacks,
  StreamEvent,
  Usage,
  Workload,
} from './types';

/** This package's version */
export const SDK_VERSION = '0.4.0';

const DEFAULT_BASE_URL = 'https://app.archipelag.io';
const DEFAULT_TIMEOUT = 60000;
// Chat completions wait for an Island to generate the whole answer
const CHAT_TIMEOUT = 180000;
const DEFAULT_MAX_STEPS = 6;

const DEFAULT_IMAGE_WORKLOAD = 'diffusers-stable-diffusion';
// The image can be stored a moment after the Job's state becomes "succeeded"
const IMAGE_WAIT_MS = 10000;
const IMAGE_POLL_MS = 500;

const TERMINAL_STATES: readonly string[] = ['succeeded', 'failed', 'cancelled', 'expired'];

interface SseMessage {
  /** The `event:` name; `message` when there is none */
  event: string;
  data: string;
}

/** Split a fetch body into SSE messages, across chunk boundaries */
async function* sseMessages(response: Response): AsyncGenerator<SseMessage> {
  const reader = response.body?.getReader();
  if (!reader) {
    throw new ArchipelagError('No response body');
  }
  const decoder = new TextDecoder();
  let buffer = '';
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, '\n');
      let boundary = buffer.indexOf('\n\n');
      while (boundary !== -1) {
        const block = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        let event = 'message';
        const data: string[] = [];
        for (const line of block.split('\n')) {
          if (line.startsWith('event:')) event = line.slice(6).trim();
          else if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
        }
        if (data.length > 0) yield { event, data: data.join('\n') };
        boundary = buffer.indexOf('\n\n');
      }
    }
  } finally {
    reader.releaseLock();
  }
}

/** Split a fetch body into SSE `data:` payloads */
async function* sseData(response: Response): AsyncGenerator<string> {
  for await (const message of sseMessages(response)) yield message.data;
}

/** A Job as the API sends it (snake_case, no envelope) */
interface RawJob {
  id: string;
  state: Job['state'];
  workload: string;
  input?: Record<string, unknown> | null;
  output?: JobOutput | null;
  error?: string | null;
  created_at: string;
  started_at?: string | null;
  completed_at?: string | null;
}

function toJob(raw: RawJob): Job {
  return {
    id: raw.id,
    state: raw.state,
    workload: raw.workload,
    input: raw.input ?? {},
    output: raw.output ?? null,
    error: raw.error ?? null,
    createdAt: raw.created_at,
    startedAt: raw.started_at ?? null,
    completedAt: raw.completed_at ?? null,
  };
}

interface RawWorkload {
  slug: string;
  name: string;
  description?: string | null;
  runtime_type: string;
  requirements?: { vram_mb?: number | null; cpu_cores?: number | null; ram_mb?: number | null };
  pricing?: { per_job?: string | number; per_token?: string | number; per_second?: string | number };
}

interface RawApiKey {
  id: number;
  name?: string | null;
  key_prefix: string;
  scopes?: string[];
  created_at?: string | null;
  last_used_at?: string | null;
}

interface RawAccount {
  id: number;
  email: string;
  name?: string | null;
  credits: string | number;
  role?: string | null;
}

/** The API sends prices and credits as decimal strings */
const toNumber = (value: string | number | null | undefined): number =>
  value === null || value === undefined || value === '' ? 0 : Number(value);

function toWorkload(raw: RawWorkload): Workload {
  return {
    slug: raw.slug,
    name: raw.name,
    description: raw.description ?? null,
    runtimeType: raw.runtime_type,
    requirements: {
      vramMb: raw.requirements?.vram_mb ?? null,
      cpuCores: raw.requirements?.cpu_cores ?? null,
      ramMb: raw.requirements?.ram_mb ?? null,
    },
    pricing: {
      perJob: toNumber(raw.pricing?.per_job),
      perToken: toNumber(raw.pricing?.per_token),
      perSecond: toNumber(raw.pricing?.per_second),
    },
  };
}

function toApiKey(raw: RawApiKey): ApiKey {
  return {
    id: raw.id,
    name: raw.name ?? null,
    keyPrefix: raw.key_prefix,
    scopes: raw.scopes ?? [],
    createdAt: raw.created_at ?? null,
    lastUsedAt: raw.last_used_at ?? null,
  };
}

function toAccount(raw: RawAccount): Account {
  return {
    id: raw.id,
    email: raw.email,
    name: raw.name ?? null,
    credits: toNumber(raw.credits),
    role: raw.role ?? null,
  };
}

/** The image in a succeeded image Job's `output.result`, if it is there yet */
function jobImage(job: Job): ImageResult | null {
  const result = job.output?.result;
  const image = result?.image;
  if (typeof image !== 'string' || image === '') return null;
  const num = (value: unknown) => (typeof value === 'number' ? value : undefined);
  return {
    imageData: image,
    imageFormat: typeof result?.format === 'string' ? result.format : 'png',
    width: num(result?.width) ?? 0,
    height: num(result?.height) ?? 0,
    seed: num(result?.seed),
    jobId: job.id,
  };
}

function parseJson(data: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(data);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

/** Map one of the Coordinator's named SSE events onto a `StreamEvent` */
function toStreamEvent(event: string, data: string): StreamEvent | null {
  const d = parseJson(data);
  const str = (value: unknown) => (typeof value === 'string' ? value : undefined);
  const num = (value: unknown) => (typeof value === 'number' ? value : undefined);
  switch (event) {
    case 'state':
      return { type: 'status', state: d.state as JobState };
    case 'chunk':
      return { type: 'token', content: str(d.content) ?? '' };
    case 'progress':
      return { type: 'progress', step: num(d.step), total: num(d.total) };
    case 'image':
      return {
        type: 'image',
        imageData: str(d.image),
        imageFormat: str(d.format) ?? 'png',
        width: num(d.width),
        height: num(d.height),
        seed: num(d.seed),
      };
    case 'result':
      return { type: 'result', result: d };
    case 'complete': {
      const done: StreamEvent = { type: 'done', state: d.state as JobState };
      if ('output' in d) done.output = (d.output as JobOutput | null) ?? null;
      return done;
    }
    case 'timeout':
      return { type: 'error', error: str(d.message) ?? 'Stream timeout' };
    default:
      return null;
  }
}

function toDefinition(tool: Tool | ToolDefinition): ToolDefinition {
  if ('type' in tool && tool.type === 'function') return tool;
  const t = tool as Tool;
  return {
    type: 'function',
    function: { name: t.name, description: t.description, parameters: t.parameters },
  };
}

function chatPayload(
  messages: ChatMessage[],
  params: ChatCompletionParams
): Record<string, unknown> {
  const { tools, model, ...rest } = params;
  const payload: Record<string, unknown> = { model: model || 'auto', messages };
  for (const [key, value] of Object.entries(rest)) {
    if (value !== undefined) payload[key] = value;
  }
  if (tools && tools.length > 0) payload.tools = tools.map(toDefinition);
  return payload;
}

async function runToolCall(tools: Map<string, Tool>, call: ToolCall): Promise<ChatMessage> {
  const name = call.function?.name;
  const message = (content: string): ChatMessage => ({
    role: 'tool',
    tool_call_id: call.id,
    name,
    content,
  });
  const tool = tools.get(name);
  if (!tool) return message(`Error: unknown tool '${name}'`);
  try {
    const args = call.function.arguments ? JSON.parse(call.function.arguments) : {};
    const result = await tool.run(args);
    return message(typeof result === 'string' ? result : JSON.stringify(result));
  } catch (error) {
    // The model sees the failure and can recover
    return message(`Error: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function addUsage(total: CompletionUsage, usage?: CompletionUsage): CompletionUsage {
  return {
    prompt_tokens: total.prompt_tokens + (usage?.prompt_tokens || 0),
    completion_tokens: total.completion_tokens + (usage?.completion_tokens || 0),
    total_tokens: total.total_tokens + (usage?.total_tokens || 0),
  };
}

/**
 * Archipelag.io API Client
 *
 * @example
 * ```typescript
 * const client = new Archipelag({ apiKey: 'ak_xxx' });
 *
 * // Chat
 * const result = await client.chat('Hello!');
 * console.log(result.content);
 *
 * // Streaming
 * await client.chatStream('Tell me a story', {
 *   onToken: (token) => process.stdout.write(token),
 *   onDone: (usage) => console.log(`\n[${usage.totalTokens} tokens]`),
 * });
 * ```
 */
export class Archipelag {
  private apiKey: string;
  private baseUrl: string;
  private timeout: number;

  /**
   * Run tool Cargos (`resize`, `convert-image`, `pdf-extract`, ...): files
   * in, files out. See `Tools.run`.
   */
  readonly tools: Tools;

  constructor(options: ClientOptions) {
    this.apiKey = options.apiKey;
    this.baseUrl = (options.baseUrl || DEFAULT_BASE_URL).replace(/\/$/, '');
    this.timeout = options.timeout || DEFAULT_TIMEOUT;
    this.tools = new Tools(this);
  }

  /**
   * Make an API request
   */
  private async request<T>(
    method: string,
    path: string,
    body?: unknown
  ): Promise<T> {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), this.timeout);

    try {
      const response = await fetch(`${this.baseUrl}${path}`, {
        method,
        headers: {
          'Authorization': `Bearer ${this.apiKey}`,
          'Content-Type': 'application/json',
          'User-Agent': `@archipelag/sdk/${SDK_VERSION}`,
        },
        body: body ? JSON.stringify(body) : undefined,
        signal: controller.signal,
      });

      clearTimeout(timeoutId);
      return this.handleResponse<T>(response);
    } catch (error) {
      clearTimeout(timeoutId);
      if (error instanceof Error && error.name === 'AbortError') {
        throw new ArchipelagError('Request timed out');
      }
      throw error;
    }
  }

  /**
   * Handle API response
   */
  private async handleResponse<T>(response: Response): Promise<T> {
    if (response.ok) {
      // The API answers with the object itself, not a `{data: ...}` envelope
      if (response.status === 204) return undefined as T;
      return (await response.json()) as T;
    }

    let body: unknown;
    try {
      body = await response.json();
    } catch {
      // Not JSON: the status text is the message
    }
    const { message, code, details } = parseErrorBody(
      body,
      response.statusText || `HTTP ${response.status}`
    );
    const status = response.status;

    let error: ArchipelagError;
    switch (status) {
      case 401:
        error = new AuthenticationError(message, status);
        break;
      case 402:
        error = new InsufficientCreditsError(message, undefined, undefined, status);
        break;
      case 404:
        error = new NotFoundError(message, status);
        break;
      case 400:
      case 413:
      case 422:
        error = new ValidationError(
          message,
          Object.keys(details).length > 0 ? (details as Record<string, string[]>) : undefined,
          status
        );
        break;
      case 429: {
        const retryAfter = response.headers.get('Retry-After');
        error = new RateLimitError(
          message,
          retryAfter && /^\d+$/.test(retryAfter) ? parseInt(retryAfter, 10) : undefined,
          status
        );
        break;
      }
      default:
        error = new ArchipelagError(message, status);
    }
    error.responseBody = body;
    error.code = code;
    error.details = details;
    throw error;
  }

  // ===========================================================================
  // Account
  // ===========================================================================

  /**
   * Get current account information
   */
  async getAccount(): Promise<Account> {
    return toAccount(await this.request<RawAccount>('GET', '/api/v1/account'));
  }

  // ===========================================================================
  // Jobs
  // ===========================================================================

  /**
   * Submit a Job to a Cargo.
   *
   * @example
   * ```typescript
   * const job = await client.createJob('diffusers-stable-diffusion', { prompt: 'a lighthouse' });
   * console.log(job.id, job.state); // "…", "submitted"
   * ```
   */
  async createJob(workload: string, input: Record<string, unknown>): Promise<Job> {
    return toJob(await this.request<RawJob>('POST', '/api/v1/jobs', { workload, input }));
  }

  /**
   * Get a Job by ID
   */
  async getJob(jobId: string): Promise<Job> {
    return toJob(await this.request<RawJob>('GET', `/api/v1/jobs/${jobId}`));
  }

  /**
   * List your most recent Jobs, newest first (`limit` 1 to 100, default 20).
   * The list leaves `output.result` and `output.events` out; use `getJob` for them.
   */
  async listJobs(limit = 20): Promise<Job[]> {
    const response = await this.request<{ jobs: RawJob[] }>(
      'GET',
      `/api/v1/jobs?limit=${limit}`
    );
    return (response.jobs || []).map(toJob);
  }

  /**
   * Cancel a Job. Throws `ArchipelagError` with status 409 if the Job has
   * already finished.
   */
  async cancelJob(jobId: string): Promise<CancelJobResult> {
    return this.request<CancelJobResult>('DELETE', `/api/v1/jobs/${jobId}`);
  }

  /**
   * Poll a Job until it reaches a terminal state and return it once it
   * succeeded. Throws `JobFailedError` when it failed, was cancelled or
   * expired (`errorCode` is the state), and `TimeoutError` after `timeout` ms.
   */
  async waitForJob(
    jobId: string,
    pollInterval = 1000,
    timeout?: number
  ): Promise<Job> {
    const start = Date.now();

    while (true) {
      const job = await this.getJob(jobId);

      if (this.isJobComplete(job)) {
        if (job.state !== 'succeeded') {
          const reason =
            job.error ||
            (job.state === 'failed' ? 'Job failed' : `Job ${job.state}`);
          throw new JobFailedError(reason, jobId, job.state);
        }
        return job;
      }

      if (timeout && Date.now() - start > timeout) {
        throw new TimeoutError(`Job ${jobId} did not complete within ${timeout}ms`);
      }

      await this.sleep(pollInterval);
    }
  }

  /**
   * Stream a Job's events (SSE). The generator ends after the `done` event,
   * or after an `error` event when the stream timed out (the Job may still
   * be running then; use `waitForJob`).
   *
   * @example
   * ```typescript
   * for await (const event of client.streamJob(job.id)) {
   *   if (event.type === 'token') process.stdout.write(event.content!);
   *   if (event.type === 'progress') console.log(`${event.step}/${event.total}`);
   *   if (event.type === 'image') save(event.imageData!, event.imageFormat!);
   *   if (event.type === 'done') console.log(event.state); // "succeeded" or "failed"
   * }
   * ```
   */
  async *streamJob(jobId: string): AsyncGenerator<StreamEvent> {
    const response = await fetch(
      `${this.baseUrl}/api/v1/jobs/${jobId}/stream`,
      {
        headers: {
          'Authorization': `Bearer ${this.apiKey}`,
          'Accept': 'text/event-stream',
        },
      }
    );

    if (!response.ok) {
      await this.handleResponse(response);
    }

    for await (const message of sseMessages(response)) {
      const event = toStreamEvent(message.event, message.data);
      if (!event) continue;
      yield event;
      if (event.type === 'done' || event.type === 'error') return;
    }
  }

  // ===========================================================================
  // Workloads
  // ===========================================================================

  /**
   * List available workloads
   */
  async listWorkloads(): Promise<Workload[]> {
    const body = await this.request<{ workloads: RawWorkload[] }>('GET', '/api/v1/workloads');
    return (body.workloads ?? []).map(toWorkload);
  }

  /**
   * Get a Cargo by slug
   */
  async getWorkload(slug: string): Promise<Workload> {
    return toWorkload(
      await this.request<RawWorkload>('GET', `/api/v1/workloads/${encodeURIComponent(slug)}`)
    );
  }

  // ===========================================================================
  // API Keys
  // ===========================================================================

  /**
   * List API keys
   */
  async listApiKeys(): Promise<ApiKey[]> {
    const body = await this.request<{ api_keys: RawApiKey[] }>('GET', '/api/v1/api-keys');
    return (body.api_keys ?? []).map(toApiKey);
  }

  /**
   * Create a new API key
   */
  async createApiKey(name: string): Promise<{ apiKey: ApiKey; key: string }> {
    const response = await this.request<{ api_key: RawApiKey & { key: string } }>(
      'POST',
      '/api/v1/api-keys',
      { name }
    );
    return { apiKey: toApiKey(response.api_key), key: response.api_key.key };
  }

  /**
   * Delete an API key
   */
  async deleteApiKey(keyId: number | string): Promise<void> {
    await this.request<void>('DELETE', `/api/v1/api-keys/${keyId}`);
  }

  // ===========================================================================
  // High-level helpers
  // ===========================================================================

  /**
   * POST to the chat API, which answers in OpenAI shape
   */
  private async postChat(payload: Record<string, unknown>, signal?: AbortSignal): Promise<Response> {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), Math.max(this.timeout, CHAT_TIMEOUT));
    signal?.addEventListener('abort', () => controller.abort());

    try {
      const response = await fetch(`${this.baseUrl}/api/v1/chat/completions`, {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${this.apiKey}`,
          'Content-Type': 'application/json',
          // Servers that only accept JSON reject a bare text/event-stream
          'Accept': payload.stream ? 'text/event-stream, application/json' : 'application/json',
        },
        body: JSON.stringify(payload),
        signal: controller.signal,
      });
      if (!response.ok) {
        await this.handleResponse(response);
      }
      return response;
    } catch (error) {
      if (error instanceof Error && error.name === 'AbortError') {
        throw new ArchipelagError(signal?.aborted ? 'Request cancelled' : 'Request timed out');
      }
      throw error;
    } finally {
      clearTimeout(timeoutId);
    }
  }

  /**
   * Create a chat completion (OpenAI-compatible).
   *
   * @example
   * ```typescript
   * const completion = await client.chatCompletion(
   *   [{ role: 'user', content: 'What is an archipelago?' }],
   *   { model: 'auto', temperature: 0.3 }
   * );
   * console.log(completion.choices[0].message.content);
   * ```
   */
  async chatCompletion(
    messages: ChatMessage[],
    params: ChatCompletionParams = {}
  ): Promise<ChatCompletion> {
    const response = await this.postChat(chatPayload(messages, params));
    return (await response.json()) as ChatCompletion;
  }

  /**
   * Stream a chat completion as OpenAI `chat.completion.chunk` objects.
   * Throws `JobFailedError` if the Island fails mid-stream.
   */
  async *chatCompletionStream(
    messages: ChatMessage[],
    params: ChatCompletionParams & { signal?: AbortSignal } = {}
  ): AsyncGenerator<ChatCompletionChunk> {
    const { signal, ...rest } = params;
    const payload = { ...chatPayload(messages, rest), stream: true };
    const response = await this.postChat(payload, signal);

    for await (const data of sseData(response)) {
      if (data === '[DONE]') return;
      const chunk = JSON.parse(data);
      if (chunk.error) {
        throw new JobFailedError(chunk.error.message || 'Chat completion failed');
      }
      yield chunk as ChatCompletionChunk;
    }
  }

  /**
   * Run a tool-using conversation until the model answers.
   *
   * Each round sends the conversation with the tools; when the model asks
   * for tools, they run in your process (concurrently) and their results go
   * back to it.
   *
   * @example
   * ```typescript
   * const result = await client.runAgent(
   *   [{ role: 'user', content: 'Weather in Oslo?' }],
   *   [{
   *     name: 'get_weather',
   *     description: 'Current weather for a city',
   *     parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] },
   *     run: async ({ city }) => ({ city, temp: 4 }),
   *   }]
   * );
   * console.log(result.content);
   * ```
   */
  async runAgent(
    messages: ChatMessage[],
    tools: Tool[],
    options: AgentOptions = {}
  ): Promise<AgentResult> {
    const { maxSteps = DEFAULT_MAX_STEPS, onStep, ...params } = options;
    const byName = new Map(tools.map((t) => [t.name, t]));
    const conversation = [...messages];
    let usage: CompletionUsage = { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 };

    for (let step = 0; step <= maxSteps; step++) {
      const completion = await this.chatCompletion(conversation, { ...params, tools });
      usage = addUsage(usage, completion.usage);
      const choice = completion.choices[0];
      const message = choice.message;
      conversation.push(message);
      onStep?.(message);

      const calls = message.tool_calls || [];
      if (calls.length === 0) {
        return {
          content: message.content || '',
          messages: conversation,
          steps: step,
          finishReason: choice.finish_reason,
          usage,
        };
      }
      if (step === maxSteps) break;
      conversation.push(...(await Promise.all(calls.map((c) => runToolCall(byName, c)))));
    }

    throw new ArchipelagError(`Model still calling tools after ${maxSteps} rounds`);
  }

  /**
   * Send a chat message and get a response
   */
  async chat(prompt: string, options: ChatOptions = {}): Promise<ChatResult> {
    const completion = await this.chatCompletion(simpleMessages(prompt, options), {
      model: options.workload,
      max_tokens: options.maxTokens,
      temperature: options.temperature,
    });
    const choice = completion.choices[0];

    return {
      content: choice.message.content || '',
      jobId: completion.id,
      usage: toUsage(completion.usage),
      model: completion.model,
      finishReason: choice.finish_reason,
    };
  }

  /**
   * Send a chat message and stream the response
   */
  async chatStream(
    prompt: string,
    callbacks: StreamCallbacks,
    options: ChatOptions = {}
  ): Promise<void> {
    let usage: CompletionUsage | undefined;
    try {
      for await (const chunk of this.chatCompletionStream(simpleMessages(prompt, options), {
        model: options.workload,
        max_tokens: options.maxTokens,
        temperature: options.temperature,
        stream_options: { include_usage: true },
      })) {
        if (chunk.usage) usage = chunk.usage;
        for (const choice of chunk.choices || []) {
          if (choice.delta?.content) callbacks.onToken?.(choice.delta.content);
        }
      }
    } catch (error) {
      callbacks.onError?.(error instanceof Error ? error.message : String(error));
      return;
    }
    callbacks.onDone?.(toUsage(usage));
  }

  /**
   * Generate an image from a text prompt.
   *
   * Runs the `diffusers-stable-diffusion` Cargo (Stable Diffusion 1.5) unless
   * `options.workload` names another. Defaults: 512×512, 20 steps, guidance
   * scale 7.5. Islands clamp width and height to 256..1024, multiples of 8.
   *
   * @example
   * ```typescript
   * const image = await client.generateImage('a lighthouse at dusk', { seed: 42 });
   * const src = `data:image/${image.imageFormat};base64,${image.imageData}`;
   * ```
   */
  async generateImage(
    prompt: string,
    options: ImageOptions = {}
  ): Promise<ImageResult> {
    const input: Record<string, unknown> = {
      prompt,
      width: options.width ?? 512,
      height: options.height ?? 512,
      steps: options.steps ?? 20,
      guidance_scale: options.guidanceScale ?? 7.5,
    };
    if (options.negativePrompt !== undefined) input.negative_prompt = options.negativePrompt;
    if (options.seed !== undefined) input.seed = options.seed;

    const job = await this.createJob(options.workload || DEFAULT_IMAGE_WORKLOAD, input);
    let completed = await this.waitForJob(job.id);

    // The image can be stored a moment after the state becomes "succeeded"
    const deadline = Date.now() + IMAGE_WAIT_MS;
    let image = jobImage(completed);
    while (!image && Date.now() < deadline) {
      await this.sleep(IMAGE_POLL_MS);
      completed = await this.getJob(job.id);
      image = jobImage(completed);
    }
    if (!image) {
      throw new JobFailedError(
        `Job ${job.id} succeeded but returned no image within ${IMAGE_WAIT_MS / 1000}s ` +
          `(is '${completed.workload}' an image Cargo?)`,
        job.id,
        'no_image'
      );
    }

    return {
      ...image,
      width: image.width || (input.width as number),
      height: image.height || (input.height as number),
    };
  }

  /**
   * Create multiple jobs at once
   */
  async batch(jobs: CreateJobRequest[]): Promise<Job[]> {
    const created: Job[] = [];
    for (const spec of jobs) {
      const job = await this.createJob(spec.workload, spec.input);
      created.push(job);
    }
    return created;
  }

  /**
   * Wait for multiple jobs to complete
   */
  async waitAll(
    jobs: Job[],
    pollInterval = 1000,
    timeout?: number
  ): Promise<Job[]> {
    const results: Job[] = [];
    for (const job of jobs) {
      const completed = await this.waitForJob(job.id, pollInterval, timeout);
      results.push(completed);
    }
    return results;
  }

  // ===========================================================================
  // Server-side Batch Jobs
  // ===========================================================================

  /**
   * Submit a batch job to be distributed across multiple Islands
   */
  async submitBatch(
    workload: string,
    inputs: Record<string, unknown>[],
    options: BatchOptions = {}
  ): Promise<BatchJob> {
    const body: Record<string, unknown> = {
      workload,
      inputs,
      merge_strategy: options.mergeStrategy || 'concat',
      fail_mode: options.failMode || 'best_effort',
    };
    if (options.maxParallelism !== undefined) body.max_parallelism = options.maxParallelism;
    if (options.region !== undefined) body.region = options.region;
    if (options.bidPrice !== undefined) body.bid_price = String(options.bidPrice);

    // Raw request: the batch answer is mapped to camelCase below
    const response = await fetch(`${this.baseUrl}/api/v1/jobs/batch`, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${this.apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
    });

    if (!response.ok) {
      await this.handleResponse(response);
    }

    const data = await response.json();
    return this.mapBatchJob(data);
  }

  /**
   * Get batch job progress
   */
  async getBatchStatus(batchId: string): Promise<BatchProgress> {
    const response = await fetch(
      `${this.baseUrl}/api/v1/jobs/${batchId}/batch-status`,
      {
        headers: {
          'Authorization': `Bearer ${this.apiKey}`,
          'Content-Type': 'application/json',
        },
      }
    );

    if (!response.ok) {
      await this.handleResponse(response);
    }

    const data = await response.json();
    return {
      parentId: data.parent_id,
      parentState: data.parent_state,
      chunkCount: data.chunk_count,
      mergeStrategy: data.merge_strategy,
      failMode: data.fail_mode,
      childStates: data.child_states || {},
      children: (data.children || []).map((c: any) => ({
        id: c.id,
        batchIndex: c.batch_index,
        state: c.state,
        error: c.error,
        hostId: c.host_id,
      })),
    };
  }

  /**
   * Wait for a batch job to complete
   */
  async waitForBatch(
    batchId: string,
    pollInterval = 2000,
    timeout?: number,
    onProgress?: BatchProgressCallback
  ): Promise<BatchProgress> {
    const start = Date.now();

    while (true) {
      const progress = await this.getBatchStatus(batchId);

      if (onProgress) {
        const completed = progress.childStates['succeeded'] || 0;
        const failed = progress.childStates['failed'] || 0;
        onProgress(completed, failed, progress.chunkCount);
      }

      if (['succeeded', 'failed', 'cancelled'].includes(progress.parentState)) {
        if (progress.parentState === 'failed') {
          throw new JobFailedError('Batch failed', batchId);
        }
        return progress;
      }

      if (timeout && Date.now() - start > timeout) {
        throw new ArchipelagError(`Batch ${batchId} did not complete within ${timeout}ms`);
      }

      await this.sleep(pollInterval);
    }
  }

  private mapBatchJob(data: any): BatchJob {
    return {
      id: data.id,
      state: data.state,
      workload: data.workload,
      batch: {
        chunkCount: data.batch?.chunk_count || 0,
        mergeStrategy: data.batch?.merge_strategy || 'concat',
        failMode: data.batch?.fail_mode || 'best_effort',
        completed: data.batch?.completed || 0,
        failed: data.batch?.failed || 0,
      },
      children: (data.children || []).map((c: any) => ({
        id: c.id,
        batchIndex: c.batch_index,
        state: c.state,
        error: c.error,
        hostId: c.host_id,
      })),
      createdAt: data.created_at,
    };
  }

  // ===========================================================================
  // Helpers
  // ===========================================================================

  private isJobComplete(job: Job): boolean {
    return TERMINAL_STATES.includes(job.state);
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
}

function simpleMessages(prompt: string, options: ChatOptions): ChatMessage[] {
  const messages: ChatMessage[] = [];
  if (options.systemPrompt) messages.push({ role: 'system', content: options.systemPrompt });
  messages.push({ role: 'user', content: prompt });
  return messages;
}

function toUsage(usage?: CompletionUsage): Usage {
  return {
    promptTokens: usage?.prompt_tokens,
    completionTokens: usage?.completion_tokens,
    totalTokens: usage?.total_tokens,
    creditsUsed: 0,
  };
}
