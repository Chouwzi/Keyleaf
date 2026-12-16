import type { NotebookStoredSecrets } from '../notebookStore';

export const PC_SECRET_VAULT_DB_NAME = 'keyleaf_pc_secret_vault_v1';
export const PC_SECRET_VAULT_DB_VERSION = 1;
export const PC_SECRET_VAULT_KEY_STORE = 'keys';
export const PC_SECRET_VAULT_DATA_STORE = 'vault';
export const PC_SECRET_VAULT_MASTER_KEY_ID = 'device_master_v1';
export const PC_SECRET_VAULT_RECORD_ID = 'secrets_v1';
export const REMEMBER_SECRETS_STORAGE_KEY = 'keyleaf:pc:remember_secrets:v1';

const VAULT_AAD = new TextEncoder().encode('keyleaf:pc:secret_vault:v1');

interface EncryptedVaultRecord {
  version: 1;
  iv: Uint8Array;
  ciphertext: Uint8Array;
  updatedAt: number;
}

export type SecretVaultLoadResult =
  | { status: 'ok'; secrets: NotebookStoredSecrets }
  | { status: 'empty' }
  | { status: 'corrupted' }
  | { status: 'unsupported' };

export interface SecretVaultStoreAdapter {
  get<T>(storeName: string, key: string): Promise<T | undefined>;
  put(storeName: string, key: string, value: unknown): Promise<void>;
  delete(storeName: string, key: string): Promise<void>;
  clearAll(): Promise<void>;
}

export interface PcSecretVaultOptions {
  storeAdapter?: SecretVaultStoreAdapter;
  subtle?: SubtleCrypto | null;
  getRandomValues?: <T extends ArrayBufferView>(array: T) => T;
  clock?: () => number;
}

function openVaultDb(idb: IDBFactory): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = idb.open(PC_SECRET_VAULT_DB_NAME, PC_SECRET_VAULT_DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(PC_SECRET_VAULT_KEY_STORE)) {
        db.createObjectStore(PC_SECRET_VAULT_KEY_STORE);
      }
      if (!db.objectStoreNames.contains(PC_SECRET_VAULT_DATA_STORE)) {
        db.createObjectStore(PC_SECRET_VAULT_DATA_STORE);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('Could not open local key vault.'));
  });
}

function createIndexedDbVaultAdapter(idb: IDBFactory): SecretVaultStoreAdapter {
  let dbPromise: Promise<IDBDatabase> | null = null;
  const getDb = (): Promise<IDBDatabase> => {
    if (!dbPromise) {
      dbPromise = openVaultDb(idb).catch((err) => {
        dbPromise = null;
        throw err;
      });
    }
    return dbPromise;
  };

  return {
    async get<T>(storeName: string, key: string): Promise<T | undefined> {
      const db = await getDb();
      return new Promise((resolve, reject) => {
        const tx = db.transaction(storeName, 'readonly');
        const req = tx.objectStore(storeName).get(key);
        req.onsuccess = () => resolve(req.result as T | undefined);
        req.onerror = () => reject(req.error ?? new Error('Could not read local key vault.'));
      });
    },
    async put(storeName: string, key: string, value: unknown): Promise<void> {
      const db = await getDb();
      return new Promise((resolve, reject) => {
        const tx = db.transaction(storeName, 'readwrite');
        tx.objectStore(storeName).put(value, key);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error ?? new Error('Could not write local key vault.'));
        tx.onabort = () => reject(tx.error ?? new Error('Local key vault write aborted.'));
      });
    },
    async delete(storeName: string, key: string): Promise<void> {
      const db = await getDb();
      return new Promise((resolve, reject) => {
        const tx = db.transaction(storeName, 'readwrite');
        tx.objectStore(storeName).delete(key);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error ?? new Error('Could not delete from local key vault.'));
        tx.onabort = () => reject(tx.error ?? new Error('Local key vault delete aborted.'));
      });
    },
    async clearAll(): Promise<void> {
      const db = await getDb();
      return new Promise((resolve, reject) => {
        const tx = db.transaction(
          [PC_SECRET_VAULT_KEY_STORE, PC_SECRET_VAULT_DATA_STORE],
          'readwrite',
        );
        tx.objectStore(PC_SECRET_VAULT_DATA_STORE).delete(PC_SECRET_VAULT_RECORD_ID);
        tx.objectStore(PC_SECRET_VAULT_KEY_STORE).delete(PC_SECRET_VAULT_MASTER_KEY_ID);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error ?? new Error('Could not clear local key vault.'));
        tx.onabort = () => reject(tx.error ?? new Error('Local key vault clear aborted.'));
      });
    },
  };
}

function resolveDefaultSubtle(): SubtleCrypto | null {
  try {
    if (typeof globalThis.crypto !== 'undefined' && globalThis.crypto.subtle) {
      return globalThis.crypto.subtle;
    }
  } catch {
    return null;
  }
  return null;
}

function resolveDefaultIdb(): IDBFactory | null {
  try {
    if (typeof indexedDB !== 'undefined') {
      return indexedDB;
    }
  } catch {
    return null;
  }
  return null;
}

function toExactUint8Array(value: unknown): Uint8Array | null {
  if (value instanceof Uint8Array) {
    return new Uint8Array(value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength));
  }
  if (value instanceof ArrayBuffer) {
    return new Uint8Array(value.slice(0));
  }
  return null;
}

export function isSecretPersistenceSupported(): boolean {
  return resolveDefaultIdb() !== null && resolveDefaultSubtle() !== null;
}

export function readRememberKeysPreference(storage?: Storage | null): boolean {
  try {
    const target =
      storage !== undefined
        ? storage
        : typeof window !== 'undefined'
          ? window.localStorage
          : null;
    if (!target) return true;
    const raw = target.getItem(REMEMBER_SECRETS_STORAGE_KEY);
    if (raw === '0' || raw === 'false') return false;
    return true;
  } catch {
    return true;
  }
}

export function writeRememberKeysPreference(remember: boolean, storage?: Storage | null): void {
  try {
    const target =
      storage !== undefined
        ? storage
        : typeof window !== 'undefined'
          ? window.localStorage
          : null;
    if (!target) return;
    target.setItem(REMEMBER_SECRETS_STORAGE_KEY, remember ? '1' : '0');
  } catch {
    // Ignore storage unavailability (private browsing / restricted storage)
  }
}

/**
 * Browser-local encrypted BYOK secret vault using IndexedDB + a non-extractable
 * 256-bit AES-GCM Web Crypto `CryptoKey`.
 *
 * Security & concurrency invariants:
 * - Zero cleartext secrets ever written to `localStorage`.
 * - Non-extractable (`extractable: false`) `CryptoKey` stored only as a structured clone in IndexedDB.
 * - Fresh 12-byte CSPRNG IV + fixed AAD on every `save()`.
 * - Single-flight serialized write queue (`writeChain`) where rejected operations NEVER poison
 *   later queued saves/clears (Guardrail S5), and master-key creation executes strictly inside the queue.
 */
export class PcSecretVault {
  private readonly store: SecretVaultStoreAdapter | null;
  private readonly subtle: SubtleCrypto | null;
  private readonly getRandomValues: <T extends ArrayBufferView>(array: T) => T;
  private readonly clock: () => number;
  private writeChain: Promise<void> = Promise.resolve();

  constructor(options: PcSecretVaultOptions = {}) {
    if (options.storeAdapter) {
      this.store = options.storeAdapter;
    } else {
      const idb = resolveDefaultIdb();
      this.store = idb ? createIndexedDbVaultAdapter(idb) : null;
    }
    this.subtle = options.subtle !== undefined ? options.subtle : resolveDefaultSubtle();
    this.getRandomValues =
      options.getRandomValues ??
      ((arr) => {
        if (typeof globalThis.crypto?.getRandomValues === 'function') {
          return globalThis.crypto.getRandomValues(arr);
        }
        throw new Error('Secure random generator is unavailable.');
      });
    this.clock = options.clock ?? (() => Date.now());
  }

  isSupported(): boolean {
    return this.store !== null && this.subtle !== null;
  }

  /**
   * Serializes mutating operations while guaranteeing a rejected operation
   * never poisons subsequent queued work (Guardrail S5).
   */
  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = this.writeChain.then(task);
    this.writeChain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private async getOrCreateMasterKeyUnsafe(): Promise<CryptoKey> {
    if (!this.store || !this.subtle) {
      throw new Error('Encrypted local key storage is unavailable.');
    }
    const existing = await this.store.get<CryptoKey>(
      PC_SECRET_VAULT_KEY_STORE,
      PC_SECRET_VAULT_MASTER_KEY_ID,
    );
    if (existing && typeof existing === 'object' && 'type' in existing) {
      return existing;
    }
    const generated = await this.subtle.generateKey(
      { name: 'AES-GCM', length: 256 },
      false,
      ['encrypt', 'decrypt'],
    );
    await this.store.put(PC_SECRET_VAULT_KEY_STORE, PC_SECRET_VAULT_MASTER_KEY_ID, generated);
    return generated;
  }

  async load(): Promise<SecretVaultLoadResult> {
    if (!this.store || !this.subtle) {
      return { status: 'unsupported' };
    }
    await this.writeChain;
    try {
      const record = await this.store.get<EncryptedVaultRecord>(
        PC_SECRET_VAULT_DATA_STORE,
        PC_SECRET_VAULT_RECORD_ID,
      );
      if (!record) {
        return { status: 'empty' };
      }

      const key = await this.store.get<CryptoKey>(
        PC_SECRET_VAULT_KEY_STORE,
        PC_SECRET_VAULT_MASTER_KEY_ID,
      );
      const iv = toExactUint8Array(record.iv);
      const ciphertext = toExactUint8Array(record.ciphertext);
      if (!key || !iv || iv.byteLength !== 12 || !ciphertext || ciphertext.byteLength === 0) {
        return { status: 'corrupted' };
      }

      const decryptedBuf = await this.subtle.decrypt(
        {
          name: 'AES-GCM',
          iv: iv as BufferSource,
          additionalData: VAULT_AAD as BufferSource,
        },
        key,
        ciphertext as BufferSource,
      );
      const json = new TextDecoder().decode(new Uint8Array(decryptedBuf));
      const parsed = JSON.parse(json) as Partial<NotebookStoredSecrets>;
      const apiKey = typeof parsed?.apiKey === 'string' ? parsed.apiKey : '';
      const cfAccessClientSecret =
        typeof parsed?.cfAccessClientSecret === 'string' ? parsed.cfAccessClientSecret : '';
      if (!apiKey && !cfAccessClientSecret) {
        return { status: 'empty' };
      }
      return {
        status: 'ok',
        secrets: { apiKey, cfAccessClientSecret },
      };
    } catch {
      return { status: 'corrupted' };
    }
  }

  save(secrets: NotebookStoredSecrets): Promise<void> {
    return this.enqueue(async () => {
      if (!this.store || !this.subtle) {
        throw new Error('Encrypted local key storage is unavailable.');
      }
      const apiKey = secrets.apiKey.trim();
      const cfAccessClientSecret = secrets.cfAccessClientSecret.trim();
      if (!apiKey && !cfAccessClientSecret) {
        await this.store.delete(PC_SECRET_VAULT_DATA_STORE, PC_SECRET_VAULT_RECORD_ID);
        return;
      }

      const key = await this.getOrCreateMasterKeyUnsafe();
      const iv = this.getRandomValues(new Uint8Array(12));
      const plaintext = new TextEncoder().encode(
        JSON.stringify({ apiKey: secrets.apiKey, cfAccessClientSecret: secrets.cfAccessClientSecret }),
      );
      const encryptedBuf = await this.subtle.encrypt(
        {
          name: 'AES-GCM',
          iv: iv as BufferSource,
          additionalData: VAULT_AAD as BufferSource,
        },
        key,
        plaintext as BufferSource,
      );

      const record: EncryptedVaultRecord = {
        version: 1,
        iv: new Uint8Array(iv),
        ciphertext: new Uint8Array(encryptedBuf),
        updatedAt: this.clock(),
      };
      await this.store.put(PC_SECRET_VAULT_DATA_STORE, PC_SECRET_VAULT_RECORD_ID, record);
    });
  }

  clear(): Promise<void> {
    return this.enqueue(async () => {
      if (!this.store) return;
      await this.store.clearAll();
    });
  }
}
