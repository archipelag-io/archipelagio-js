/**
 * Archipelag.io SDK Types
 */

/**
 * A Job's state, as the Coordinator reports it.
 * `succeeded`, `failed`, `cancelled` and `expired` are terminal.
 */
export type JobState =
  | 'submitted'
  | 'queued'
  | 'assigned'
  | 'started'
  | 'streaming'
  | 'retrying'
  | 'succeeded'
  | 'failed'
  | 'cancelled'
  | 'expired';

/**
 * The states a Job ends in
 */
export type TerminalJobState = 'succeeded' | 'failed' | 'cancelled' | 'expired';

export type RuntimeType = 'container' | 'wasm' | 'llmcpp' | 'diffusers' | (string & {});

/**
 * Kind of event `streamJob` yields. The Coordinator's SSE events map as:
 * `state` → `status`, `chunk` → `token`, `progress` → `progress`,
 * `image` → `image`, `result` → `result`, `complete` → `done`,
 * `timeout` → `error`.
 */
export type StreamEventType =
  | 'token'
  | 'status'
  | 'progress'
  | 'image'
  | 'result'
  | 'error'
  | 'done';

/**
 * Token/resource usage information
 */
export interface Usage {
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
  creditsUsed: number;
}

/**
 * What a Job produced so far
 */
export interface JobOutput {
  /** Streamed text (LLM Cargos); may be empty */
  text?: string;
  /**
   * The Cargo's result object. For an image Cargo:
   * `{ type: 'result', image: '<base64>', format: 'png', width, height, seed }`
   */
  result?: Record<string, unknown>;
  /** Further objects the Cargo reported */
  events?: unknown[];
}

/**
 * A Job, as `createJob`, `getJob`, `listJobs` and `waitForJob` return it
 */
export interface Job {
  id: string;
  state: JobState;
  /** Slug of the Cargo that runs the Job */
  workload: string;
  input: Record<string, unknown>;
  /** `null` until the Job produced something. `listJobs` leaves `result` and `events` out. */
  output: JobOutput | null;
  error: string | null;
  createdAt: string;
  startedAt: string | null;
  completedAt: string | null;
}

/**
 * Answer to `cancelJob`
 */
export interface CancelJobResult {
  id: string;
  state: JobState;
  message: string;
}

/**
 * Event from `streamJob`
 */
export interface StreamEvent {
  type: StreamEventType;
  /** `token`: the text chunk */
  content?: string;
  /** `status` and `done`: the Job's state */
  state?: JobState;
  /** `progress`: current step and step count */
  step?: number;
  total?: number;
  /** `image`: base64 image data and its details */
  imageData?: string;
  imageFormat?: string;
  width?: number;
  height?: number;
  seed?: number;
  /** `result`: a container Cargo's result object */
  result?: Record<string, unknown>;
  /** `done`: the Job's output, when the Job had already finished as the stream opened */
  output?: JobOutput | null;
  /** `error`: what went wrong (for a stream timeout, the Job may still be running) */
  error?: string;
}

/**
 * Chat completion result
 */
export interface ChatResult {
  content: string;
  jobId: string;
  usage: Usage;
  model?: string;
  finishReason?: string;
}

/**
 * Image generation result
 */
export interface ImageResult {
  imageData: string;
  imageFormat: string;
  width: number;
  height: number;
  seed?: number;
  jobId: string;
}

/**
 * A Cargo in the catalog (`/api/v1/workloads`). Prices are in credits.
 */
export interface Workload {
  slug: string;
  name: string;
  description: string | null;
  /** For example `llmcpp`, `diffusers`, `container`, `wasm` */
  runtimeType: string;
  requirements: {
    vramMb: number | null;
    cpuCores: number | null;
    ramMb: number | null;
  };
  pricing: {
    perJob: number;
    perToken: number;
    perSecond: number;
  };
}

/**
 * API key information (the key itself is only returned on creation)
 */
export interface ApiKey {
  id: number;
  name: string | null;
  keyPrefix: string;
  scopes: string[];
  createdAt: string | null;
  lastUsedAt: string | null;
}

/**
 * Your account (`/api/v1/account`)
 */
export interface Account {
  id: number;
  email: string;
  name: string | null;
  /** Credits balance */
  credits: number;
  role: string | null;
}

/**
 * Client configuration options
 */
export interface ClientOptions {
  apiKey: string;
  baseUrl?: string;
  timeout?: number;
}

/**
 * Chat request options
 */
export interface ChatOptions {
  systemPrompt?: string;
  maxTokens?: number;
  temperature?: number;
  workload?: string;
}

/**
 * Image generation options. Defaults: 512×512, 20 steps, guidance scale 7.5,
 * Cargo `diffusers-stable-diffusion`.
 */
export interface ImageOptions {
  negativePrompt?: string;
  width?: number;
  height?: number;
  steps?: number;
  guidanceScale?: number;
  seed?: number;
  workload?: string;
}

/**
 * Stream callbacks
 */
export interface StreamCallbacks {
  onToken?: (token: string) => void;
  onProgress?: (step: number, total: number) => void;
  onImage?: (imageData: string, format: string) => void;
  onError?: (error: string) => void;
  onDone?: (usage: Usage) => void;
}

/**
 * Job creation request
 */
export interface CreateJobRequest {
  workload: string;
  input: Record<string, unknown>;
}

// ===========================================================================
// Batch Jobs
// ===========================================================================

/**
 * A child job within a batch
 */
export interface BatchChild {
  id: string;
  batchIndex: number;
  state: string;
  error?: string;
  hostId?: string;
}

/**
 * Batch configuration and counters
 */
export interface BatchConfig {
  chunkCount: number;
  mergeStrategy: string;
  failMode: string;
  completed: number;
  failed: number;
}

/**
 * A batch job with its children
 */
export interface BatchJob {
  id: string;
  state: string;
  workload: string;
  batch: BatchConfig;
  children: BatchChild[];
  createdAt: string;
}

/**
 * Batch progress information
 */
export interface BatchProgress {
  parentId: string;
  parentState: string;
  chunkCount: number;
  mergeStrategy: string;
  failMode: string;
  childStates: Record<string, number>;
  children: BatchChild[];
}

/**
 * Options for submitting a batch job
 */
export interface BatchOptions {
  mergeStrategy?: 'concat' | 'flatten';
  failMode?: 'best_effort' | 'fail_fast';
  maxParallelism?: number;
  region?: string;
  bidPrice?: number;
}

/**
 * Callback for batch progress updates
 */
export interface BatchProgressCallback {
  (completed: number, failed: number, total: number): void;
}

// =============================================================================
// Chat completions (OpenAI-compatible) and tool calling
// =============================================================================

/**
 * A tool call the model made (OpenAI shape)
 */
export interface ToolCall {
  id: string;
  type: 'function';
  function: {
    name: string;
    /** JSON-encoded arguments */
    arguments: string;
  };
}

/**
 * A message in a conversation (OpenAI shape)
 */
export interface ChatMessage {
  role: 'system' | 'developer' | 'user' | 'assistant' | 'tool';
  content: string | null;
  /** Assistant turns that call tools */
  tool_calls?: ToolCall[];
  /** Tool results: the call this answers */
  tool_call_id?: string;
  name?: string;
  /** A reasoning model's thinking (responses only) */
  reasoning_content?: string;
}

/**
 * An OpenAI tool definition
 */
export interface ToolDefinition {
  type: 'function';
  function: {
    name: string;
    description?: string;
    /** JSON schema for the arguments */
    parameters?: Record<string, unknown>;
  };
}

/**
 * Parameters for `chatCompletion`. Any other OpenAI parameter is passed
 * through as-is.
 */
export interface ChatCompletionParams {
  /** Cargo slug, OpenAI alias, or 'auto' (default) */
  model?: string;
  tools?: Array<Tool | ToolDefinition>;
  tool_choice?: 'auto' | 'none' | 'required' | { type: 'function'; function: { name: string } };
  temperature?: number;
  top_p?: number;
  max_tokens?: number;
  seed?: number;
  stop?: string | string[];
  response_format?: Record<string, unknown>;
  /** false skips the thinking phase of reasoning models */
  enable_thinking?: boolean;
  /**
   * Go on with the last message, an assistant message cut off by `max_tokens`,
   * from its last character. The response holds only the new text. GGUF models
   * only, without `tools` or `response_format`.
   */
  continue_final_message?: boolean;
  [key: string]: unknown;
}

/**
 * Token counts reported by the chat API
 */
export interface CompletionUsage {
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
}

/**
 * A chat completion (OpenAI shape)
 */
export interface ChatCompletion {
  id: string;
  object: 'chat.completion';
  created: number;
  model: string;
  choices: Array<{
    index: number;
    message: ChatMessage;
    finish_reason: 'stop' | 'length' | 'tool_calls' | string;
  }>;
  usage?: CompletionUsage;
}

/**
 * One streamed chunk (OpenAI shape). The last chunk may carry only `usage`.
 */
export interface ChatCompletionChunk {
  id?: string;
  object: 'chat.completion.chunk';
  created?: number;
  model?: string;
  choices: Array<{
    index: number;
    delta: Partial<ChatMessage> & { tool_calls?: Array<Partial<ToolCall> & { index: number }> };
    finish_reason: string | null;
  }>;
  usage?: CompletionUsage;
}

/**
 * A tool the model can call, implemented in your code
 */
export interface Tool {
  name: string;
  description?: string;
  /** JSON schema for the arguments */
  parameters?: Record<string, unknown>;
  /** Runs the tool; the return value is sent to the model (as JSON unless a string) */
  run: (args: Record<string, unknown>) => unknown | Promise<unknown>;
}

/**
 * Options for `runAgent`
 */
export interface AgentOptions extends Omit<ChatCompletionParams, 'tools'> {
  /** Most tool rounds before giving up (default 6) */
  maxSteps?: number;
  /** Called with each assistant message as it arrives */
  onStep?: (message: ChatMessage) => void;
}

/**
 * Outcome of `runAgent`
 */
export interface AgentResult {
  /** The model's final answer */
  content: string;
  /** The whole conversation, including tool calls and results */
  messages: ChatMessage[];
  /** How many tool rounds ran */
  steps: number;
  finishReason?: string;
  usage: CompletionUsage;
}
