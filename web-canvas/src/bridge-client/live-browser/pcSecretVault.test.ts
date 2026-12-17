import { webcrypto } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BrowserLiveHostLink } from '../browserLiveHostLink';
import { createHostRuntime, type HostRuntime } from '../hostRuntime';
import { NotebookStore } from '../notebookStore';
import { makeMemoryStorage } from '../testCatalogFixtures';
import {
  PC_SECRET_VAULT_DATA_STORE,
  PC_SECRET_VAULT_KEY_STORE,
  PC_SECRET_VAULT_MASTER_KEY_ID,
  PC_SECRET_VAULT_RECORD_ID,
  PcSecretVault,
  REMEMBER_SECRETS_STORAGE_KEY,
  type SecretVaultStoreAdapter,
} from './pcSecretVault';
import {
  LEGACY_PC_SECRETS_SESSION_KEY,
  PC_SECRETS_SESSION_KEY,
  PcStorageNotebookPersistence,
} from './pcStorage';

function createInMemoryVaultAdapter(options?: {
  failNextPut?: boolean;
}): {
  adapter: SecretVaultStoreAdapter;
  stores: Map<string, Map<string, unknown>>;
  setFailNextPut: (fail: boolean) => void;
} {
  const stores = new Map<string, Map<string, unknown>>([
    [PC_SECRET_VAULT_KEY_STORE, new Map()],
    [PC_SECRET_VAULT_DATA_STORE, new Map()],
  ]);
  let failNextPut = options?.failNextPut ?? false;

  const adapter: SecretVaultStoreAdapter = {
    async get<T>(storeName: string, key: string): Promise<T | undefined> {
      return stores.get(storeName)?.get(key) as T | undefined;
    },
    async put(storeName: string, key: string, value: unknown): Promise<void> {
      if (failNextPut) {
        failNextPut = false;
        throw new Error('Simulated IndexedDB QuotaExceededError');
      }
      stores.get(storeName)?.set(key, value);
    },
    async delete(storeName: string, key: string): Promise<void> {
      stores.get(storeName)?.delete(key);
    },
    async clearAll(): Promise<void> {
      stores.get(PC_SECRET_VAULT_KEY_STORE)?.clear();
      stores.get(PC_SECRET_VAULT_DATA_STORE)?.clear();
    },
  };

  return {
    adapter,
    stores,
    setFailNextPut: (fail) => {
      failNextPut = fail;
    },
  };
}

function createTestVault(adapter: SecretVaultStoreAdapter): PcSecretVault {
  return new PcSecretVault({
    storeAdapter: adapter,
    subtle: webcrypto.subtle as unknown as SubtleCrypto,
    getRandomValues: (arr) => webcrypto.getRandomValues(arr as unknown as Uint8Array) as unknown as typeof arr,
  });
}

let activeRuntime: HostRuntime | null = null;

afterEach(() => {
  activeRuntime?.dispose();
  activeRuntime = null;
  vi.restoreAllMocks();
});

describe('#140 Encrypted Browser BYOK Secret Vault (PcSecretVault + S5/S6)', () => {
  it('encrypts with non-extractable AES-GCM-256 CryptoKey, uses fresh 12-byte IVs, rejects tampered ciphertext, and survives rejected writes without poisoning writeChain (S5)', async () => {
    const { adapter, stores, setFailNextPut } = createInMemoryVaultAdapter();
    const vault = createTestVault(adapter);

    // 1. Concurrent first-time saves share a single non-extractable master key (single-flight S5)
    await Promise.all([
      vault.save({ apiKey: 'sk-first-secret-111', cfAccessClientSecret: '' }),
      vault.save({ apiKey: 'sk-second-secret-222', cfAccessClientSecret: 'cf-sec-999' }),
    ]);

    const masterKey = stores
      .get(PC_SECRET_VAULT_KEY_STORE)
      ?.get(PC_SECRET_VAULT_MASTER_KEY_ID) as CryptoKey | undefined;
    expect(masterKey).toBeDefined();
    expect(masterKey!.extractable).toBe(false);

    const rec1 = stores.get(PC_SECRET_VAULT_DATA_STORE)?.get(PC_SECRET_VAULT_RECORD_ID) as {
      iv: Uint8Array;
      ciphertext: Uint8Array;
    };
    expect(rec1.iv.byteLength).toBe(12);
    expect(new TextDecoder().decode(rec1.ciphertext)).not.toContain('sk-second-secret-222');

    const loaded1 = await vault.load();
    expect(loaded1).toEqual({
      status: 'ok',
      secrets: { apiKey: 'sk-second-secret-222', cfAccessClientSecret: 'cf-sec-999' },
    });

    // Second save produces a fresh 12-byte IV
    await vault.save({ apiKey: 'sk-second-secret-222', cfAccessClientSecret: 'cf-sec-999' });
    const rec2 = stores.get(PC_SECRET_VAULT_DATA_STORE)?.get(PC_SECRET_VAULT_RECORD_ID) as {
      iv: Uint8Array;
      ciphertext: Uint8Array;
    };
    expect(Buffer.from(rec2.iv).equals(Buffer.from(rec1.iv))).toBe(false);

    // 2. Guardrail S5: a rejected save NEVER poisons subsequent saves
    setFailNextPut(true);
    await expect(
      vault.save({ apiKey: 'sk-will-fail', cfAccessClientSecret: '' }),
    ).rejects.toThrow('Simulated IndexedDB QuotaExceededError');

    await vault.save({ apiKey: 'sk-after-recovery', cfAccessClientSecret: 'cf-ok' });
    expect(await vault.load()).toEqual({
      status: 'ok',
      secrets: { apiKey: 'sk-after-recovery', cfAccessClientSecret: 'cf-ok' },
    });

    // 3. Tampered ciphertext returns { status: 'corrupted' } safely without throwing
    const storedRec = stores.get(PC_SECRET_VAULT_DATA_STORE)?.get(PC_SECRET_VAULT_RECORD_ID) as {
      iv: Uint8Array;
      ciphertext: Uint8Array;
    };
    storedRec.ciphertext[0] = storedRec.ciphertext[0]! ^ 0xff;
    expect(await vault.load()).toEqual({ status: 'corrupted' });

    // 4. clear() wipes vault cleanly -> status: 'empty'
    await vault.clear();
    expect(await vault.load()).toEqual({ status: 'empty' });
  });

  it('persists BYOK keys across full browser restart (empty sessionStorage, zero localStorage cleartext), scrubs BOTH session keys, never migrates dev fallback sk-test, and awaits hydration before testEndpoint (S6)', async () => {
    const local = makeMemoryStorage();
    const session1 = makeMemoryStorage();
    session1.setItem(LEGACY_PC_SECRETS_SESSION_KEY, JSON.stringify({ apiKey: 'legacy-old' }));
    const { adapter } = createInMemoryVaultAdapter();
    const vault1 = createTestVault(adapter);

    // 1. Fresh boot with fallback dev secret 'sk-test' must NOT migrate 'sk-test' into IndexedDB (Guardrail S6)
    const devStore = new NotebookStore({
      persistence: new PcStorageNotebookPersistence({ storage: local, secretStorage: makeMemoryStorage() }),
      defaultEndpoint: { baseUrl: 'http://127.0.0.1:8045/v1' },
      defaultSecrets: { apiKey: 'sk-test', cfAccessClientSecret: '' },
    });
    const devLink = new BrowserLiveHostLink({
      store: devStore,
      secretVault: vault1,
      rememberKeysStorage: local,
      secretSessionStorage: makeMemoryStorage(),
    });
    devLink.start();
    await vi.waitFor(() => expect(devLink.secretPersistence.isHydrated()).toBe(true));
    expect(await vault1.load()).toEqual({ status: 'empty' });
    devLink.dispose();

    // 2. Save real user BYOK key via BrowserLiveHostLink -> awaits vault.save() before replyOk & scrubs BOTH session keys
    const store1 = new NotebookStore({
      persistence: new PcStorageNotebookPersistence({ storage: local, secretStorage: session1 }),
    });
    const link1 = new BrowserLiveHostLink({
      store: store1,
      secretVault: vault1,
      rememberKeysStorage: local,
      secretSessionStorage: session1,
    });
    const rt1 = createHostRuntime(link1);
    activeRuntime = rt1;
    rt1.start();

    const saveReply = await rt1.submit('vault.updateEndpoint', {
      config: { baseUrl: 'https://proxy.example.com/v1', liveModel: 'gemini-2.5-flash' },
      writeOnlySecrets: { apiKey: 'sk-real-student-key-999', cfAccessClientSecret: 'cf-real-secret' },
    });
    expect(saveReply.ok).toBe(true);
    expect(session1.getItem(PC_SECRETS_SESSION_KEY)).toBeNull();
    expect(session1.getItem(LEGACY_PC_SECRETS_SESSION_KEY)).toBeNull();
    for (let i = 0; i < local.length; i += 1) {
      const val = local.getItem(local.key(i)!) ?? '';
      expect(val).not.toContain('sk-real-student-key-999');
      expect(val).not.toContain('cf-real-secret');
    }
    rt1.dispose();
    activeRuntime = null;

    // 3. Simulate FULL BROWSER RESTART: brand-new empty sessionStorage, same localStorage + IndexedDB adapter!
    const session2 = makeMemoryStorage();
    const seenAuthKeys: string[] = [];
    const store2 = new NotebookStore({
      persistence: new PcStorageNotebookPersistence({ storage: local, secretStorage: session2 }),
    });
    const link2 = new BrowserLiveHostLink({
      store: store2,
      secretVault: createTestVault(adapter),
      rememberKeysStorage: local,
      secretSessionStorage: session2,
      aiClient: {
        testConnection: vi.fn(async (settings) => {
          seenAuthKeys.push(settings.apiKey);
          return { ok: true, latencyMs: 42, model: settings.liveModel };
        }),
        completeAudioChunk: vi.fn(),
        consolidateDrafts: vi.fn(),
      },
    });
    const rt2 = createHostRuntime(link2);
    activeRuntime = rt2;
    rt2.start();

    // Immediately invoke testEndpointForMode before hydration finishes -> MUST await hydration and send decrypted key!
    const health = await rt2.testEndpointForMode!({});
    expect(health.ok).toBe(true);
    expect(seenAuthKeys).toEqual(['sk-real-student-key-999']);
    expect(rt2.read().vault.hasApiKey).toBe(true);
    expect(rt2.read().vault.hasCfAccess).toBe(true);
    expect(session2.getItem(PC_SECRETS_SESSION_KEY)).toBeNull();

    // 4. Turning OFF Remember access keys wipes IndexedDB and falls back to sessionStorage only
    await rt2.secretPersistence!.setRememberKeys(false);
    expect(local.getItem(REMEMBER_SECRETS_STORAGE_KEY)).toBe('0');
    expect(await createTestVault(adapter).load()).toEqual({ status: 'empty' });
    expect(session2.getItem(PC_SECRETS_SESSION_KEY)).toContain('sk-real-student-key-999');
  });

  it('#161 Item 7 ultra-rare edge cases: missing master key, bad IV, Firefox Private Browsing IndexedDB failure fallback, and rapid Save+Clear+Reload', async () => {
    // 1. Missing master key & malformed IV length return { status: 'corrupted' } safely
    const { adapter, stores } = createInMemoryVaultAdapter();
    const vault = createTestVault(adapter);
    await vault.save({ apiKey: 'sk-valid-key', cfAccessClientSecret: '' });

    // Remove master key while ciphertext record remains
    stores.get(PC_SECRET_VAULT_KEY_STORE)?.delete(PC_SECRET_VAULT_MASTER_KEY_ID);
    expect(await vault.load()).toEqual({ status: 'corrupted' });

    // Re-save cleanly, then corrupt IV to bad length (3 bytes instead of 12)
    await vault.save({ apiKey: 'sk-recovered-key', cfAccessClientSecret: '' });
    const rec = stores.get(PC_SECRET_VAULT_DATA_STORE)?.get(PC_SECRET_VAULT_RECORD_ID) as {
      iv: Uint8Array;
      ciphertext: Uint8Array;
    };
    rec.iv = new Uint8Array([1, 2, 3]);
    expect(await vault.load()).toEqual({ status: 'corrupted' });

    // 2. Rapid concurrent Save -> Save -> Clear -> Reload never resurrects old secrets
    await Promise.all([
      vault.save({ apiKey: 'sk-race-1', cfAccessClientSecret: '' }),
      vault.save({ apiKey: 'sk-race-2', cfAccessClientSecret: 'cf-2' }),
      vault.clear(),
    ]);
    expect(await createTestVault(adapter).load()).toEqual({ status: 'empty' });

    // 3. Firefox Private Browsing / disabled IndexedDB: gracefully degrades to sessionStorage without throwing
    const throwingAdapter: SecretVaultStoreAdapter = {
      get: async () => {
        throw new Error('SecurityError: IndexedDB is disabled in private mode');
      },
      put: async () => {
        throw new Error('SecurityError: IndexedDB is disabled in private mode');
      },
      delete: async () => {
        throw new Error('SecurityError: IndexedDB is disabled in private mode');
      },
      clearAll: async () => {
        throw new Error('SecurityError: IndexedDB is disabled in private mode');
      },
    };
    const local = makeMemoryStorage();
    const session = makeMemoryStorage();
    const store = new NotebookStore({
      persistence: new PcStorageNotebookPersistence({ storage: local, secretStorage: session }),
    });
    const link = new BrowserLiveHostLink({
      store,
      secretVault: createTestVault(throwingAdapter),
      rememberKeysStorage: local,
      secretSessionStorage: session,
    });
    const rt = createHostRuntime(link);
    activeRuntime = rt;
    rt.start();

    const reply = await rt.submit('vault.updateEndpoint', {
      config: { baseUrl: 'https://proxy.example.com/v1' },
      writeOnlySecrets: { apiKey: 'sk-private-browsing-key' },
    });
    expect(reply.ok).toBe(true);
    expect(rt.read().vault.hasApiKey).toBe(true);
    expect(session.getItem(PC_SECRETS_SESSION_KEY)).toContain('sk-private-browsing-key');
  });
});
