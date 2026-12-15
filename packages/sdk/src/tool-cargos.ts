/**
 * Tool Cargos: small sandboxed containers that do one thing to a file or a
 * piece of data (resize an image, convert audio, extract a PDF, ...).
 *
 * A tool Job takes one JSON object as input. Files travel inside it as
 * plain base64 strings, and the result is a JSON object that may hold
 * base64 files too. `client.tools.run` does the encoding, checks the size
 * limit, submits the Job, waits for it and decodes the files in its result.
 *
 * Not to be confused with tool *calling* (`runAgent`), where a chat model
 * calls your own functions.
 */

import { InputTooLargeError, JobFailedError, TOOL_INPUT_LIMIT } from './errors';
import type { Archipelag } from './client';
import type { Job } from './types';

/** How long `run` waits for a Job by default, in ms (a tool is stopped after 60 s) */
export const DEFAULT_TOOL_TIMEOUT = 300_000;

// The result can be stored a moment after the Job's state became "succeeded"
const RESULT_WAIT_MS = 10_000;
const RESULT_POLL_MS = 500;

// Shortest base64 string looked at as a possible file
const MIN_FILE_CHARS = 16;

/**
 * The input field that takes the file, for the tools that take files (as in
 * the Coordinator's "Try it" panel and each tool's code). With one of these
 * tools, `files` can be the file itself rather than an object. Other tools,
 * and tools with more than one file field (`image-diff`: `image_a` and
 * `image_b`), need `{ field: file }`.
 */
export const TOOL_FILE_FIELDS: Readonly<Record<string, string>> = {
  'resize': 'image',
  'compress-image': 'image',
  'convert-image': 'image',
  'crop-smart': 'image',
  'image-metadata': 'image',
  'ocr': 'image',
  'blur-face': 'image',
  'colorize': 'image',
  'watermark': 'file',
  'audio-convert': 'audio',
  'audio-split': 'audio',
  'normalize-audio': 'audio',
  'audio-merge': 'files',
  'video-clip': 'video',
  'video-compress': 'video',
  'video-thumbnail': 'video',
  'gif-make': 'frames',
  'pdf-extract': 'pdf',
  'pdf-merge': 'files',
  'docx-extract': 'file',
  'xlsx-parse': 'file',
};

/** A file to send: bytes (a Node.js `Buffer` is a `Uint8Array`) or a `Blob`/`File` */
export type ToolFileInput = Uint8Array | ArrayBuffer | Blob;

/**
 * Files for a tool Job: an object of input field to a file or a list of
 * files, or (for the tools in `TOOL_FILE_FIELDS`) the file or list alone.
 */
export type ToolFiles =
  | ToolFileInput
  | ToolFileInput[]
  | Record<string, ToolFileInput | ToolFileInput[]>;

export interface ToolRunOptions {
  /** The tool's other input fields (see the Tool Reference) */
  input?: Record<string, unknown>;
  /** Files, base64-encoded into their input fields */
  files?: ToolFiles;
  /** `false` to return the submitted Job without waiting (default `true`) */
  wait?: boolean;
  /** Most ms to wait for the Job (default 300 000; `0` for no limit) */
  timeout?: number;
  /** Ms between checks of the Job (default 1000) */
  pollInterval?: number;
}

export interface ToolWaitOptions {
  timeout?: number;
  pollInterval?: number;
}

/** A file a tool returned */
export interface ToolFile {
  /** Where it was in the result: `image`, `thumbnails[0].image`, ... */
  name: string;
  data: Uint8Array;
  /** MIME type from its first bytes, or `null` when unknown */
  mime: string | null;
  /** File extension from its first bytes, or `null` when unknown */
  ext: string | null;
}

type NodeBuffer = {
  from(data: ArrayBufferLike | string, offset?: number | string, length?: number): Uint8Array & {
    toString(encoding: string): string;
  };
};
const NodeBuf = (globalThis as { Buffer?: NodeBuffer }).Buffer;

function toBase64(bytes: Uint8Array): string {
  if (NodeBuf) {
    return NodeBuf.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64');
  }
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

/** Decode standard base64 (whitespace and a `data:` prefix allowed), or null */
function fromBase64(value: string): Uint8Array | null {
  let text = value;
  if (text.startsWith('data:') && text.includes(',')) text = text.slice(text.indexOf(',') + 1);
  text = text.replace(/\s/g, '');
  if (text.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(text)) return null;
  if (NodeBuf) {
    const buf = NodeBuf.from(text, 'base64');
    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  }
  const binary = atob(text);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

const MP4_BRANDS = ['isom', 'iso2', 'iso4', 'iso5', 'iso6', 'mp41', 'mp42', 'avc1', 'dash', 'M4V '];

/** A file's MIME type and extension from its first bytes, or null */
function sniff(d: Uint8Array): [string, string] | null {
  const ascii = (from: number, to: number) => String.fromCharCode(...d.subarray(from, to));
  const starts = (...bytes: number[]) => bytes.every((b, i) => d[i] === b);
  if (starts(0x89, 0x50, 0x4e, 0x47)) return ['image/png', 'png'];
  if (starts(0xff, 0xd8, 0xff)) return ['image/jpeg', 'jpg'];
  if (ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') return ['image/webp', 'webp'];
  if (ascii(0, 4) === 'GIF8') return ['image/gif', 'gif'];
  if (ascii(0, 2) === 'BM') return ['image/bmp', 'bmp'];
  if (starts(0x49, 0x49, 0x2a, 0x00) || starts(0x4d, 0x4d, 0x00, 0x2a)) return ['image/tiff', 'tiff'];
  if (ascii(4, 12) === 'ftypavif') return ['image/avif', 'avif'];
  if (ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WAVE') return ['audio/wav', 'wav'];
  if (ascii(0, 4) === 'fLaC') return ['audio/flac', 'flac'];
  if (ascii(0, 4) === 'OggS') return ['audio/ogg', 'ogg'];
  if (ascii(0, 3) === 'ID3' || (d[0] === 0xff && [0xfb, 0xfa, 0xf3, 0xf2, 0xe3, 0xe2].includes(d[1]))) {
    return ['audio/mpeg', 'mp3'];
  }
  if (ascii(4, 12) === 'ftypM4A ') return ['audio/mp4', 'm4a'];
  if (ascii(4, 8) === 'ftyp' && MP4_BRANDS.includes(ascii(8, 12))) return ['video/mp4', 'mp4'];
  if (starts(0x1a, 0x45, 0xdf, 0xa3)) return ['video/webm', 'webm'];
  if (ascii(0, 5) === '%PDF-') return ['application/pdf', 'pdf'];
  if (starts(0x50, 0x4b, 0x03, 0x04)) return ['application/zip', 'zip'];
  return null;
}

function findFiles(value: unknown, path: string, found: Record<string, ToolFile>): void {
  if (typeof value === 'string') {
    if (value.length < MIN_FILE_CHARS) return;
    const data = fromBase64(value);
    const kind = data && sniff(data);
    if (data && kind) found[path] = { name: path, data, mime: kind[0], ext: kind[1] };
  } else if (Array.isArray(value)) {
    value.forEach((item, i) => findFiles(item, `${path}[${i}]`, found));
  } else if (value && typeof value === 'object') {
    for (const [key, item] of Object.entries(value)) {
      if (path === '' && key === 'type') continue;
      findFiles(item, path ? `${path}.${key}` : key, found);
    }
  }
}

/** A value by top-level key or by path such as `thumbnails[0].image` */
function lookup(result: Record<string, unknown>, name: string): unknown {
  if (name in result) return result[name];
  let value: unknown = result;
  for (const part of name.replace(/\]/g, '').replace(/\[/g, '.').split('.')) {
    if (Array.isArray(value) && /^\d+$/.test(part) && Number(part) < value.length) {
      value = value[Number(part)];
    } else if (value && typeof value === 'object' && part in value) {
      value = (value as Record<string, unknown>)[part];
    } else {
      return undefined;
    }
  }
  return value;
}

/**
 * A tool Job's result.
 *
 * `raw` is `output.result` as the tool wrote it (base64 files left as
 * strings). `files` holds every base64 file found in it whose type is known
 * from its first bytes (images, audio, video, PDF, ZIP-based documents),
 * keyed by path: `image`, `thumbnails[0].image`, `pages[0].images[1].image`.
 * `file(name)` decodes any base64 field, known type or not.
 */
export class ToolResult {
  readonly job: Job;
  readonly raw: Record<string, unknown>;
  readonly files: Record<string, ToolFile>;

  constructor(job: Job, raw: Record<string, unknown>) {
    this.job = job;
    this.raw = raw;
    this.files = {};
    findFiles(raw, '', this.files);
  }

  get jobId(): string {
    return this.job.id;
  }

  /** A field of the result */
  get(key: string): unknown {
    return this.raw[key];
  }

  /**
   * A file of the result by field name or path; without a name, the only
   * file. Throws when there is no such field, it is not base64, or (without
   * a name) the result has no file or several.
   */
  file(name?: string): ToolFile {
    if (name === undefined) {
      const all = Object.values(this.files);
      if (all.length !== 1) {
        const names = Object.keys(this.files).join(', ') || 'none';
        throw new Error(`The result has ${all.length} files (${names}); name one`);
      }
      return all[0];
    }
    if (this.files[name]) return this.files[name];
    const value = lookup(this.raw, name);
    if (value === undefined) throw new Error(`The result has no field '${name}'`);
    const data = typeof value === 'string' ? fromBase64(value) : null;
    if (!data) throw new Error(`Result field '${name}' is not a base64 file`);
    const kind = sniff(data);
    return { name, data, mime: kind ? kind[0] : null, ext: kind ? kind[1] : null };
  }
}

const isFileInput = (value: unknown): value is ToolFileInput =>
  value instanceof Uint8Array ||
  value instanceof ArrayBuffer ||
  (typeof Blob !== 'undefined' && value instanceof Blob);

async function encodeFile(file: unknown): Promise<string> {
  if (file instanceof Uint8Array) return toBase64(file);
  if (file instanceof ArrayBuffer) return toBase64(new Uint8Array(file));
  if (typeof Blob !== 'undefined' && file instanceof Blob) {
    return toBase64(new Uint8Array(await file.arrayBuffer()));
  }
  throw new TypeError(
    'A file must be a Uint8Array, Buffer, ArrayBuffer or Blob (read paths with fs.readFileSync)'
  );
}

/** Byte length of a string as UTF-8 */
const utf8Length = (text: string) => new TextEncoder().encode(text).length;

/**
 * Build a tool Job's input: `input` plus each file base64-encoded into its
 * field. Throws `InputTooLargeError` if it is over `maxBytes` of JSON
 * (default 6 MB; `null` skips the check), and an error if `files` is not an
 * object and the tool is not in `TOOL_FILE_FIELDS`.
 */
export async function buildToolInput(
  slug: string,
  input: Record<string, unknown> = {},
  files?: ToolFiles,
  maxBytes: number | null = TOOL_INPUT_LIMIT
): Promise<Record<string, unknown>> {
  const data: Record<string, unknown> = { ...input };
  if (files !== undefined) {
    let mapping: Record<string, unknown>;
    if (isFileInput(files) || Array.isArray(files)) {
      const field = TOOL_FILE_FIELDS[slug];
      if (!field) {
        throw new Error(
          `No default file field for '${slug}': pass files as { <field>: file }, ` +
            'using the field names in the Tool Reference'
        );
      }
      mapping = { [field]: files };
    } else {
      mapping = files;
    }
    for (const [field, value] of Object.entries(mapping)) {
      data[field] = Array.isArray(value)
        ? await Promise.all(value.map(encodeFile))
        : await encodeFile(value);
    }
  }

  if (maxBytes !== null) {
    const size = utf8Length(JSON.stringify(data));
    if (size > maxBytes) throw new InputTooLargeError(size, maxBytes);
  }
  return data;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function resultOf(job: Job): Record<string, unknown> | null {
  const result = job.output?.result;
  return result && typeof result === 'object' && Object.keys(result).length > 0 ? result : null;
}

/** Run tool Cargos; available as `client.tools` */
export class Tools {
  constructor(private readonly client: Archipelag) {}

  /**
   * Run a tool Cargo and return its result.
   *
   * Throws `InputTooLargeError` (nothing is sent) when the input is over
   * 6 MB of JSON, `JobFailedError` when the Job failed (`message` is the
   * tool's error), was cancelled or expired, and `TimeoutError` after
   * `timeout` ms.
   *
   * @example
   * ```typescript
   * import { readFileSync, writeFileSync } from 'node:fs';
   *
   * const result = await client.tools.run('resize', {
   *   input: { width: 320, format: 'webp' },
   *   files: readFileSync('photo.jpg'),
   * });
   * writeFileSync('thumb.webp', result.file('image').data);
   * ```
   */
  run(slug: string, options: ToolRunOptions & { wait: false }): Promise<Job>;
  run(slug: string, options?: ToolRunOptions & { wait?: true }): Promise<ToolResult>;
  run(slug: string, options?: ToolRunOptions): Promise<ToolResult | Job>;
  async run(slug: string, options: ToolRunOptions = {}): Promise<ToolResult | Job> {
    const input = await buildToolInput(slug, options.input, options.files);
    const job = await this.client.createJob(slug, input);
    if (options.wait === false) return job;
    return this.wait(job, options);
  }

  /** Wait for a tool Job (or its ID) to finish and return its result */
  async wait(job: Job | string, options: ToolWaitOptions = {}): Promise<ToolResult> {
    const jobId = typeof job === 'string' ? job : job.id;
    const timeout = options.timeout ?? DEFAULT_TOOL_TIMEOUT;
    let done = await this.client.waitForJob(jobId, options.pollInterval ?? 1000, timeout || undefined);

    const deadline = Date.now() + RESULT_WAIT_MS;
    let result = resultOf(done);
    while (!result && Date.now() < deadline) {
      await sleep(RESULT_POLL_MS);
      done = await this.client.getJob(jobId);
      result = resultOf(done);
    }
    if (!result) {
      throw new JobFailedError(
        `Job ${jobId} succeeded but returned no result within ${RESULT_WAIT_MS / 1000}s`,
        jobId,
        'no_result'
      );
    }
    return new ToolResult(done, result);
  }
}
