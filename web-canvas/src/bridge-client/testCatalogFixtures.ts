import { DEFAULT_AI_MODEL } from './types';
import type { CloudModelCatalog, CloudServerModel } from './pwa/cloudSyncClient';

export function makeMemoryStorage(): Storage {
  const backing = new Map<string, string>();
  return {
    get length() {
      return backing.size;
    },
    clear: () => backing.clear(),
    getItem: (key: string) => backing.get(key) ?? null,
    key: (index: number) => Array.from(backing.keys())[index] ?? null,
    removeItem: (key: string) => {
      backing.delete(key);
    },
    setItem: (key: string, value: string) => {
      backing.set(key, value);
    },
  };
}

export function createSampleFastModel(overrides: Partial<CloudServerModel> = {}): CloudServerModel {
  return {
    id: DEFAULT_AI_MODEL,
    displayName: 'Gemini Flash Lite',
    provider: 'gemini',
    tier: 'fast',
    roles: ['fast', 'deep'],
    supportsAudio: true,
    supportsNativeOgg: true,
    supportsStreaming: true,
    priority: 10,
    isDefaultFast: true,
    isDefaultDeep: true,
    ...overrides,
  };
}

export function createSampleHostedCatalog(
  overrides: Partial<CloudModelCatalog> = {},
): CloudModelCatalog {
  return {
    catalogVersion: 1,
    updatedAt: 1765450000000,
    defaultFastModel: DEFAULT_AI_MODEL,
    defaultDeepModel: DEFAULT_AI_MODEL,
    models: [createSampleFastModel()],
    ...overrides,
  };
}

export function createCatalogJsonResponse(
  overrides: Record<string, unknown> = {},
  status = 200,
): Response {
  const body = {
    ...createSampleHostedCatalog(),
    ...overrides,
  };
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

export function createHealthJsonResponse(
  overrides: Record<string, unknown> = {},
  status = 200,
): Response {
  return new Response(
    JSON.stringify({
      ok: true,
      service: 'keyleaf-cloud-backbone',
      version: '1.5.0',
      ...overrides,
    }),
    { status, headers: { 'Content-Type': 'application/json' } },
  );
}

export function createValidWavBytes(length = 64): Uint8Array {
  const wav = new Uint8Array(Math.max(44, length));
  wav.set([0x52, 0x49, 0x46, 0x46], 0); // RIFF
  wav.set([0x57, 0x41, 0x56, 0x45], 8); // WAVE
  return wav;
}
