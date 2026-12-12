import { afterEach, describe, expect, it, vi } from 'vitest';
import { Archipelag } from '../src';

const BASE = 'https://app.archipelag.io/api/v1';

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

function mockFetch(...responses: Response[]) {
  const calls: Array<{ method: string; url: string; body?: unknown }> = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit = {}) => {
      calls.push({
        method: init.method || 'GET',
        url,
        body: init.body ? JSON.parse(String(init.body)) : undefined,
      });
      const next = responses.shift();
      if (!next) throw new Error('unexpected request');
      return next;
    })
  );
  return calls;
}

const client = () => new Archipelag({ apiKey: 'ak_test' });

/** A Cargo as /api/v1/workloads sends it */
const rawCargo = {
  slug: 'gguf-qwen3.5-4b',
  name: 'Qwen3.5-4B',
  description: null,
  runtime_type: 'llmcpp',
  requirements: { vram_mb: null, cpu_cores: null, ram_mb: 4000 },
  pricing: { per_job: '0.3', per_token: '0', per_second: '0' },
};

const rawKey = {
  id: 3,
  name: 'ci',
  key_prefix: 'ak_abc',
  scopes: ['read', 'write'],
  created_at: '2026-12-12T10:00:00Z',
};

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('getAccount', () => {
  it('reads the account, with credits as a number', async () => {
    mockFetch(json({ id: 7, email: 'c@example.com', name: null, credits: '12.50', role: 'user' }));
    expect(await client().getAccount()).toEqual({
      id: 7,
      email: 'c@example.com',
      name: null,
      credits: 12.5,
      role: 'user',
    });
  });
});

describe('Cargos', () => {
  it('lists Cargos from { workloads: [...] }', async () => {
    const calls = mockFetch(json({ workloads: [rawCargo], count: 1 }));
    const [cargo] = await client().listWorkloads();

    expect(calls[0].url).toBe(`${BASE}/workloads`);
    expect(cargo).toEqual({
      slug: 'gguf-qwen3.5-4b',
      name: 'Qwen3.5-4B',
      description: null,
      runtimeType: 'llmcpp',
      requirements: { vramMb: null, cpuCores: null, ramMb: 4000 },
      pricing: { perJob: 0.3, perToken: 0, perSecond: 0 },
    });
  });

  it('gets one Cargo by slug', async () => {
    const calls = mockFetch(json(rawCargo));
    const cargo = await client().getWorkload('gguf-qwen3.5-4b');
    expect(calls[0].url).toBe(`${BASE}/workloads/gguf-qwen3.5-4b`);
    expect(cargo.requirements.ramMb).toBe(4000);
  });
});

describe('API keys', () => {
  it('lists keys from { api_keys: [...] }', async () => {
    mockFetch(json({ api_keys: [{ ...rawKey, last_used_at: null }], count: 1 }));
    expect(await client().listApiKeys()).toEqual([
      {
        id: 3,
        name: 'ci',
        keyPrefix: 'ak_abc',
        scopes: ['read', 'write'],
        createdAt: '2026-12-12T10:00:00Z',
        lastUsedAt: null,
      },
    ]);
  });

  it('creates a key and returns the secret once', async () => {
    const calls = mockFetch(
      json({ api_key: { ...rawKey, key: 'ak_abc_secret' }, message: 'Save this key' }, 201)
    );
    const { apiKey, key } = await client().createApiKey('ci');

    expect(calls[0]).toMatchObject({ method: 'POST', url: `${BASE}/api-keys`, body: { name: 'ci' } });
    expect(apiKey.keyPrefix).toBe('ak_abc');
    expect(key).toBe('ak_abc_secret');
  });

  it('deletes a key by id', async () => {
    const calls = mockFetch(json({ message: 'API key revoked' }));
    await client().deleteApiKey(3);
    expect(calls[0]).toMatchObject({ method: 'DELETE', url: `${BASE}/api-keys/3` });
  });
});
