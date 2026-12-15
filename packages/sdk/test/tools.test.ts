import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  Archipelag,
  ArchipelagError,
  AuthenticationError,
  InputTooLargeError,
  JobFailedError,
  NotFoundError,
  TOOL_INPUT_LIMIT,
  ToolResult,
  ValidationError,
  buildToolInput,
  parseErrorBody,
} from '../src';

const BASE = 'https://app.archipelag.io/api/v1';

// A 1x1 PNG, a tiny PDF and the start of a JPEG
const PNG_B64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC';
const PNG = new Uint8Array(Buffer.from(PNG_B64, 'base64'));
const PDF = new TextEncoder().encode('%PDF-1.7\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF\n');
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, ...new Array(32).fill(0)]);

const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64');

interface Call {
  method: string;
  url: string;
  body?: Record<string, unknown>;
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

function rawJob(overrides: Record<string, unknown> = {}) {
  return {
    id: 'job-1',
    state: 'queued',
    workload: 'resize',
    input: {},
    output: null,
    error: null,
    created_at: '2026-12-15T10:00:00Z',
    started_at: null,
    completed_at: null,
    ...overrides,
  };
}

const succeeded = (result?: Record<string, unknown>) =>
  rawJob({ state: 'succeeded', output: result ? { text: '', result } : null });

const resizeResult = {
  type: 'result',
  image: PNG_B64,
  width: 1,
  height: 1,
  original_width: 2,
  original_height: 2,
  format: 'png',
};

/** Answer requests in order; the last answer repeats */
function mockFetch(...responses: Response[]) {
  const calls: Call[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit = {}) => {
      calls.push({
        method: init.method || 'GET',
        url,
        body: init.body ? JSON.parse(String(init.body)) : undefined,
      });
      const next = responses.length > 1 ? responses.shift() : responses[0];
      if (!next) throw new Error('unexpected request');
      return next.clone();
    })
  );
  return calls;
}

/** Run a promise that sleeps between polls to the end, on fake timers */
async function settle<T>(promise: Promise<T>): Promise<T> {
  const outcome = promise.then(
    (value) => ({ value }),
    (error) => ({ error })
  );
  await vi.runAllTimersAsync();
  const result = (await outcome) as { value?: T; error?: unknown };
  if ('error' in result) throw result.error;
  return result.value as T;
}

const client = () => new Archipelag({ apiKey: 'ak_test' });

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('buildToolInput', () => {
  it('puts a file into the tool’s default field', async () => {
    expect(await buildToolInput('resize', { width: 320 }, JPEG)).toEqual({
      width: 320,
      image: b64(JPEG),
    });
  });

  it('takes Buffers, ArrayBuffers, Blobs and lists', async () => {
    expect(await buildToolInput('pdf-extract', {}, Buffer.from(PDF))).toEqual({ pdf: b64(PDF) });
    expect(await buildToolInput('pdf-extract', {}, PDF.slice().buffer)).toEqual({ pdf: b64(PDF) });
    expect(await buildToolInput('pdf-extract', {}, new Blob([PDF]))).toEqual({ pdf: b64(PDF) });
    expect(await buildToolInput('pdf-merge', { operation: 'merge' }, [PDF, PDF])).toEqual({
      operation: 'merge',
      files: [b64(PDF), b64(PDF)],
    });
  });

  it('takes named fields', async () => {
    expect(
      await buildToolInput('image-diff', { threshold: 5 }, { image_a: PNG, image_b: JPEG })
    ).toEqual({ threshold: 5, image_a: b64(PNG), image_b: b64(JPEG) });
  });

  it('needs a field name for a tool it does not know', async () => {
    await expect(buildToolInput('svg-to-png', {}, PNG)).rejects.toThrow(/pass files as/);
  });

  it('refuses an input over 6 MB of JSON', async () => {
    // 4.8 MB of file is 6.4 MB as base64
    const error = await buildToolInput('resize', { width: 10 }, new Uint8Array(4_800_000)).catch(
      (e) => e
    );
    expect(error).toBeInstanceOf(InputTooLargeError);
    expect(error).toBeInstanceOf(ValidationError);
    expect(error.code).toBe('input_too_large');
    expect(error.statusCode).toBeUndefined();
    expect(error.limit).toBe(TOOL_INPUT_LIMIT);
    expect(TOOL_INPUT_LIMIT).toBe(6 * 1024 * 1024);
    expect(error.size).toBeGreaterThan(error.limit);
    expect(error.message).toContain('over the 6 MB limit');
    expect(error.message).toContain('4.5 MB');
  });

  it('counts compact JSON in UTF-8 bytes, like the Coordinator', async () => {
    const overhead = '{"text":""}'.length;
    await buildToolInput('language-detect', { text: 'a'.repeat(TOOL_INPUT_LIMIT - overhead) });
    await expect(
      buildToolInput('language-detect', { text: 'a'.repeat(TOOL_INPUT_LIMIT - overhead + 1) })
    ).rejects.toBeInstanceOf(InputTooLargeError);
    await expect(
      buildToolInput('language-detect', { text: 'é'.repeat(TOOL_INPUT_LIMIT / 2) })
    ).rejects.toBeInstanceOf(InputTooLargeError);
  });
});

describe('tools.run', () => {
  it('encodes, submits, waits and decodes', async () => {
    const calls = mockFetch(
      json(rawJob({ state: 'submitted' }), 201),
      json(rawJob({ state: 'started' })),
      json(succeeded(resizeResult))
    );

    const result = await settle(
      client().tools.run('resize', { input: { width: 1, format: 'png' }, files: JPEG })
    );

    expect(calls[0]).toMatchObject({
      method: 'POST',
      url: `${BASE}/jobs`,
      body: { workload: 'resize', input: { width: 1, format: 'png', image: b64(JPEG) } },
    });
    expect(result).toBeInstanceOf(ToolResult);
    expect(result.jobId).toBe('job-1');
    expect(result.get('width')).toBe(1);
    expect(result.raw.original_width).toBe(2);
    expect(Object.keys(result.files)).toEqual(['image']);
    const image = result.file('image');
    expect(image.data).toEqual(PNG);
    expect([image.mime, image.ext]).toEqual(['image/png', 'png']);
    expect(result.file().data).toEqual(PNG);
  });

  it('finds nested files, and decodes any base64 field on request', async () => {
    mockFetch(
      json(rawJob(), 201),
      json(
        succeeded({
          type: 'result',
          thumbnails: [
            { timestamp: 0, image: b64(JPEG) },
            { timestamp: 1.5, image: PNG_B64 },
          ],
          pages: [{ page: 0, images: [{ image: PNG_B64, format: 'png' }] }],
          data: b64(new TextEncoder().encode('\u0000\u0001 unknown bytes here')),
          language: 'de',
          svg: "<svg xmlns='http://www.w3.org/2000/svg'/>",
        })
      )
    );

    const result = await settle(
      client().tools.run('video-thumbnail', { input: { count: 2 }, files: { video: PDF } })
    );

    expect(Object.keys(result.files).sort()).toEqual([
      'pages[0].images[0].image',
      'thumbnails[0].image',
      'thumbnails[1].image',
    ]);
    expect(result.files['thumbnails[0].image'].ext).toBe('jpg');
    expect(result.file('thumbnails[1].image').data).toEqual(PNG);
    expect(result.file('data').mime).toBeNull();
    expect(result.file('data').data[1]).toBe(1);
    expect(() => result.file('svg')).toThrow(/not a base64 file/);
    expect(() => result.file('nope')).toThrow(/no field/);
    expect(() => result.file()).toThrow(/name one/);
  });

  it('waits for a result stored just after the Job succeeded', async () => {
    mockFetch(json(rawJob(), 201), json(succeeded()), json(succeeded(resizeResult)));
    const result = await settle(client().tools.run('resize', { files: PNG }));
    expect(result.file('image').data).toEqual(PNG);
  });

  it('fails with no_result when no result arrives', async () => {
    mockFetch(json(rawJob(), 201), json(succeeded()));
    const error = await settle(client().tools.run('resize', { files: PNG })).catch((e) => e);
    expect(error).toBeInstanceOf(JobFailedError);
    expect(error.errorCode).toBe('no_result');
  });

  it('carries the tool’s error when the Job fails', async () => {
    mockFetch(
      json(rawJob(), 201),
      json(rawJob({ state: 'failed', error: 'cannot identify image file' }))
    );
    const error = await settle(client().tools.run('resize', { files: JPEG })).catch((e) => e);
    expect(error).toBeInstanceOf(JobFailedError);
    expect(error.message).toBe('cannot identify image file');
    expect(error.errorCode).toBe('failed');
  });

  it('returns the Job with wait: false', async () => {
    const calls = mockFetch(json(rawJob(), 201));
    const job = await client().tools.run('language-detect', {
      input: { text: 'Hallo' },
      wait: false,
    });
    expect(job.id).toBe('job-1');
    expect(calls).toHaveLength(1);
  });

  it('sends nothing when the input is too large', async () => {
    const calls = mockFetch(json(rawJob(), 201));
    await expect(
      client().tools.run('resize', { files: new Uint8Array(5_000_000) })
    ).rejects.toBeInstanceOf(InputTooLargeError);
    expect(calls).toHaveLength(0);
  });
});

describe('API error shapes', () => {
  async function apiError(status: number, body: unknown): Promise<ArchipelagError> {
    mockFetch(typeof body === 'string' ? new Response(body, { status }) : json(body, status));
    return client()
      .createJob('resize', {})
      .then(
        () => {
          throw new Error('no error');
        },
        (e) => e
      );
  }

  it('reads { error: code, message, details }', async () => {
    const error = await apiError(400, {
      error: 'invalid_request',
      message: 'Input is 7 MB, over the maximum of 6 MB for this Cargo',
      details: { size: 7340032 },
    });
    expect(error).toBeInstanceOf(ValidationError);
    expect(error.code).toBe('invalid_request');
    expect(error.message).toMatch(/^Input is 7 MB/);
    expect(error.details).toEqual({ size: 7340032 });
    expect(error.statusCode).toBe(400);
    expect(error.status).toBe(400);
    expect((error.responseBody as Record<string, unknown>).error).toBe('invalid_request');
  });

  it('reads a bare code with details', async () => {
    const error = (await apiError(422, {
      error: 'validation_error',
      details: { workload: ["can't be blank"] },
    })) as ValidationError;
    expect(error).toBeInstanceOf(ValidationError);
    expect(error.code).toBe('validation_error');
    expect(error.message).toBe('Validation error');
    expect(error.errors).toEqual({ workload: ["can't be blank"] });
    expect(error.statusCode).toBe(422);
  });

  it('reads { error: text }', async () => {
    const error = await apiError(401, { error: 'Invalid API key' });
    expect(error).toBeInstanceOf(AuthenticationError);
    expect(error.message).toBe('Invalid API key');
    expect(error.code).toBeUndefined();
    expect(error.details).toEqual({});
  });

  it('reads the OpenAI-compatible { error: { message, type, code } }', async () => {
    const error = await apiError(404, {
      error: {
        message: "The model 'nope' does not exist",
        type: 'invalid_request_error',
        code: 'model_not_found',
      },
    });
    expect(error).toBeInstanceOf(NotFoundError);
    expect(error.message).toBe("The model 'nope' does not exist");
    expect(error.code).toBe('model_not_found');
    expect(error.details).toEqual({ type: 'invalid_request_error' });
  });

  it('uses the type as code when the OpenAI error has none', async () => {
    const error = await apiError(500, {
      error: { message: 'Island went away', type: 'server_error', code: null },
    });
    expect(error.constructor).toBe(ArchipelagError);
    expect(error.code).toBe('server_error');
    expect(error.statusCode).toBe(500);
  });

  it('falls back to the status text for a body that is not JSON', async () => {
    const error = await apiError(502, 'Bad Gateway');
    expect(error.statusCode).toBe(502);
    expect(error.code).toBeUndefined();
  });

  it('parseErrorBody handles any value', () => {
    expect(parseErrorBody(null, 'x')).toEqual({ message: 'x', details: {} });
    expect(parseErrorBody({ message: 'only text' }, 'x')).toEqual({
      message: 'only text',
      details: {},
    });
  });
});
