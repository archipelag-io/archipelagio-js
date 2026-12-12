import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  Archipelag,
  ArchipelagError,
  JobFailedError,
  TimeoutError,
  type StreamEvent,
} from '../src';

const BASE = 'https://app.archipelag.io/api/v1';
const IMAGE = 'iVBORw0KGgo=';

interface Call {
  method: string;
  url: string;
  body?: Record<string, unknown>;
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

/** A Job as the Coordinator sends it */
function rawJob(overrides: Record<string, unknown> = {}) {
  return {
    id: 'job-1',
    state: 'queued',
    workload: 'diffusers-stable-diffusion',
    input: { prompt: 'a lighthouse' },
    output: null,
    error: null,
    created_at: '2026-12-12T10:00:00Z',
    started_at: null,
    completed_at: null,
    ...overrides,
  };
}

const imageResult = {
  type: 'result',
  image: IMAGE,
  format: 'png',
  width: 512,
  height: 512,
  seed: 42,
};

/** Answer requests in order; each entry gets the call and returns a Response */
function mockFetch(...responses: Array<Response | ((call: Call) => Response)>) {
  const calls: Call[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit = {}) => {
      const call: Call = {
        method: init.method || 'GET',
        url,
        body: init.body ? JSON.parse(String(init.body)) : undefined,
      };
      calls.push(call);
      const next = responses.length > 1 ? responses.shift() : responses[0];
      if (!next) throw new Error('unexpected request');
      return typeof next === 'function' ? next(call) : next.clone();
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

function sseResponse(events: Array<[string, unknown]>, pieceSize = 9): Response {
  const text = events
    .map(([event, data]) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
    .join('');
  const bytes = new TextEncoder().encode(text);
  const stream = new ReadableStream({
    start(controller) {
      for (let i = 0; i < bytes.length; i += pieceSize) controller.enqueue(bytes.slice(i, i + pieceSize));
      controller.close();
    },
  });
  return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

const client = () => new Archipelag({ apiKey: 'ak_test' });

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('createJob and getJob', () => {
  it('posts the Cargo and input, and maps the bare Job object', async () => {
    const calls = mockFetch(json(rawJob({ state: 'submitted' }), 201));
    const job = await client().createJob('diffusers-stable-diffusion', { prompt: 'a lighthouse' });

    expect(calls[0]).toMatchObject({
      method: 'POST',
      url: `${BASE}/jobs`,
      body: { workload: 'diffusers-stable-diffusion', input: { prompt: 'a lighthouse' } },
    });
    expect(job).toEqual({
      id: 'job-1',
      state: 'submitted',
      workload: 'diffusers-stable-diffusion',
      input: { prompt: 'a lighthouse' },
      output: null,
      error: null,
      createdAt: '2026-12-12T10:00:00Z',
      startedAt: null,
      completedAt: null,
    });
  });

  it('gets a Job with its output object', async () => {
    const calls = mockFetch(
      json(
        rawJob({
          state: 'succeeded',
          output: { text: '', result: imageResult },
          started_at: '2026-12-12T10:00:01Z',
          completed_at: '2026-12-12T10:00:09Z',
        })
      )
    );
    const job = await client().getJob('job-1');

    expect(calls[0]).toMatchObject({ method: 'GET', url: `${BASE}/jobs/job-1` });
    expect(job.state).toBe('succeeded');
    expect(job.output?.result?.image).toBe(IMAGE);
    expect(job.completedAt).toBe('2026-12-12T10:00:09Z');
  });

  it('reads the API error message and status', async () => {
    mockFetch(json({ error: 'not_found', message: "Workload 'sdxl' not found" }, 404));
    await expect(client().createJob('sdxl', {})).rejects.toThrow("Workload 'sdxl' not found");
  });
});

describe('listJobs and cancelJob', () => {
  it('reads the jobs list', async () => {
    const calls = mockFetch(json({ jobs: [rawJob(), rawJob({ id: 'job-2', state: 'failed' })], count: 2 }));
    const jobs = await client().listJobs(5);

    expect(calls[0].url).toBe(`${BASE}/jobs?limit=5`);
    expect(jobs.map((j) => [j.id, j.state])).toEqual([
      ['job-1', 'queued'],
      ['job-2', 'failed'],
    ]);
  });

  it('returns the cancel answer, and a 409 for a finished Job', async () => {
    const calls = mockFetch(
      json({ id: 'job-1', state: 'cancelled', message: 'Job cancelled' }),
      json({ error: 'already_terminal', message: 'Job has already completed' }, 409)
    );
    expect(await client().cancelJob('job-1')).toEqual({
      id: 'job-1',
      state: 'cancelled',
      message: 'Job cancelled',
    });
    expect(calls[0].method).toBe('DELETE');

    const error = await client().cancelJob('job-1').catch((e) => e);
    expect(error).toBeInstanceOf(ArchipelagError);
    expect(error.statusCode).toBe(409);
  });
});

describe('waitForJob', () => {
  it('polls until the Job succeeds', async () => {
    const calls = mockFetch(
      json(rawJob({ state: 'queued' })),
      json(rawJob({ state: 'started' })),
      json(rawJob({ state: 'succeeded', output: { text: 'done' } }))
    );
    const job = await settle(client().waitForJob('job-1', 1000));

    expect(calls).toHaveLength(3);
    expect(job.state).toBe('succeeded');
    expect(job.output?.text).toBe('done');
  });

  it('throws JobFailedError for failed, cancelled and expired Jobs', async () => {
    for (const [state, error, message] of [
      ['failed', 'Out of memory', 'Out of memory'],
      ['cancelled', null, 'Job cancelled'],
      ['expired', null, 'Job expired'],
    ] as const) {
      mockFetch(json(rawJob({ state, error })));
      const thrown = await settle(client().waitForJob('job-1')).catch((e) => e);
      expect(thrown).toBeInstanceOf(JobFailedError);
      expect(thrown.message).toBe(message);
      expect(thrown.errorCode).toBe(state);
      expect(thrown.jobId).toBe('job-1');
    }
  });

  it('throws TimeoutError when the Job does not finish in time', async () => {
    mockFetch(json(rawJob({ state: 'queued' })));
    await expect(settle(client().waitForJob('job-1', 1000, 3000))).rejects.toBeInstanceOf(TimeoutError);
  });
});

describe('generateImage', () => {
  it('sends the defaults to diffusers-stable-diffusion and reads output.result', async () => {
    const calls = mockFetch(
      json(rawJob({ state: 'submitted' }), 201),
      json(rawJob({ state: 'succeeded', output: { text: '', result: imageResult } }))
    );
    const image = await settle(client().generateImage('a lighthouse'));

    expect(calls[0].body).toEqual({
      workload: 'diffusers-stable-diffusion',
      input: { prompt: 'a lighthouse', width: 512, height: 512, steps: 20, guidance_scale: 7.5 },
    });
    expect(image).toEqual({
      imageData: IMAGE,
      imageFormat: 'png',
      width: 512,
      height: 512,
      seed: 42,
      jobId: 'job-1',
    });
  });

  it('sends only the options the caller set besides the defaults', async () => {
    const calls = mockFetch(
      json(rawJob(), 201),
      json(rawJob({ state: 'succeeded', output: { result: { ...imageResult, width: 768, seed: 7 } } }))
    );
    const image = await settle(
      client().generateImage('a lighthouse', {
        width: 768,
        negativePrompt: 'blurry',
        seed: 7,
        guidanceScale: 0,
        workload: 'image-gen',
      })
    );

    expect(calls[0].body).toEqual({
      workload: 'image-gen',
      input: {
        prompt: 'a lighthouse',
        width: 768,
        height: 512,
        steps: 20,
        guidance_scale: 0,
        negative_prompt: 'blurry',
        seed: 7,
      },
    });
    expect(image.width).toBe(768);
    expect(image.seed).toBe(7);
  });

  it('polls again when the succeeded Job has no image yet', async () => {
    const calls = mockFetch(
      json(rawJob(), 201),
      json(rawJob({ state: 'streaming' })),
      json(rawJob({ state: 'succeeded', output: { text: '' } })),
      json(rawJob({ state: 'succeeded', output: { text: '' } })),
      json(rawJob({ state: 'succeeded', output: { text: '', result: imageResult } }))
    );
    const image = await settle(client().generateImage('a lighthouse'));

    expect(calls).toHaveLength(5);
    expect(image.imageData).toBe(IMAGE);
  });

  it('gives up with a clear error when no image arrives', async () => {
    mockFetch(json(rawJob(), 201), json(rawJob({ state: 'succeeded', output: { text: '' } })));
    const start = Date.now();
    const error = await settle(client().generateImage('a lighthouse')).catch((e) => e);

    expect(error).toBeInstanceOf(JobFailedError);
    expect(error.errorCode).toBe('no_image');
    expect(error.message).toMatch(/succeeded but returned no image within 10s/);
    expect(Date.now() - start).toBeGreaterThanOrEqual(10000);
    expect(Date.now() - start).toBeLessThan(12000);
  });

  it('throws JobFailedError when the Job fails', async () => {
    const calls = mockFetch(
      json(rawJob(), 201),
      json(rawJob({ state: 'failed', error: 'No Island can run this Cargo' }))
    );
    const error = await settle(client().generateImage('a lighthouse')).catch((e) => e);

    expect(error).toBeInstanceOf(JobFailedError);
    expect(error.message).toBe('No Island can run this Cargo');
    expect(calls).toHaveLength(2);
  });
});

describe('streamJob', () => {
  it('maps the named SSE events and stops after complete', async () => {
    mockFetch(
      sseResponse([
        ['state', { state: 'started' }],
        ['progress', { step: 3, total: 20 }],
        ['chunk', { content: 'Hi' }],
        ['image', { image: IMAGE, format: 'png', width: 512, height: 512, seed: 42 }],
        ['result', { type: 'result', value: 1 }],
        ['complete', { state: 'succeeded' }],
        ['chunk', { content: 'never read' }],
      ])
    );
    const events: StreamEvent[] = [];
    for await (const event of client().streamJob('job-1')) events.push(event);

    expect(events).toEqual([
      { type: 'status', state: 'started' },
      { type: 'progress', step: 3, total: 20 },
      { type: 'token', content: 'Hi' },
      {
        type: 'image',
        imageData: IMAGE,
        imageFormat: 'png',
        width: 512,
        height: 512,
        seed: 42,
      },
      { type: 'result', result: { type: 'result', value: 1 } },
      { type: 'done', state: 'succeeded' },
    ]);
  });

  it('passes the output of an already finished Job, and reports a timeout', async () => {
    mockFetch(
      sseResponse([
        ['state', { state: 'succeeded' }],
        ['complete', { state: 'succeeded', output: { result: imageResult } }],
      ])
    );
    const events: StreamEvent[] = [];
    for await (const event of client().streamJob('job-1')) events.push(event);
    expect(events[1]).toEqual({ type: 'done', state: 'succeeded', output: { result: imageResult } });

    mockFetch(sseResponse([['timeout', { message: 'Stream timeout' }]]));
    const timeout: StreamEvent[] = [];
    for await (const event of client().streamJob('job-1')) timeout.push(event);
    expect(timeout).toEqual([{ type: 'error', error: 'Stream timeout' }]);
  });
});
