import { describe, expect, test } from 'bun:test';

const EXPECTED_TABLES = [
  'courses',
  'lectures',
  'note_blocks',
  'sync_ops',
  'audio_objects',
  'studio_preferences',
] as const;

const EXPECTED_STUDIO_PREF_COLUMNS = [
  'summary_style',
  'custom_summary_prompt',
  'final_review_depth',
  'capture_pace',
  'mic_sensitivity',
  'noise_suppression',
  'auto_record_meetings',
  'save_local_audio_backup',
] as const;

const SECRET_PATTERNS: ReadonlyArray<{ name: string; regex: RegExp }> = [
  { name: 'Google API key', regex: /AIza[0-9A-Za-z\-_]{35}/ },
  { name: 'Google AQ API key', regex: /AQ\.[0-9A-Za-z\-_.]{24,}/ },
  { name: 'GitHub PAT', regex: /gh[pousr]_[A-Za-z0-9_]{30,}/ },
  { name: 'AWS Access Key', regex: /AKIA[0-9A-Z]{16}/ },
  { name: 'Private Key block', regex: /-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----/ },
  { name: 'OpenAI/Anthropic sk key', regex: /\bsk-(?:proj-|ant-)?[A-Za-z0-9_-]{28,}\b/ },
];

async function readRelativeText(relPath: string): Promise<string> {
  const url = new URL(relPath, import.meta.url);
  return Bun.file(url).text();
}

describe('Supabase Migrations & Cloudflare Config Static Security Verification', () => {
  test('0001_keyleaf_core_schema.sql enforces ENABLE + FORCE RLS and all 4 auth.uid() policies on EVERY table', async () => {
    const sql = await readRelativeText('../../supabase/migrations/0001_keyleaf_core_schema.sql');

    // Discover every CREATE TABLE in the migration dynamically so no table can skip RLS.
    const tableMatches = [...sql.matchAll(/CREATE\s+TABLE\s+public\.([a-z0-9_]+)/gi)];
    const createdTables = tableMatches.map((m) => m[1]!.toLowerCase());
    expect(createdTables.sort()).toEqual([...EXPECTED_TABLES].sort());

    for (const table of createdTables) {
      expect(sql).toMatch(
        new RegExp(`ALTER\\s+TABLE\\s+public\\.${table}\\s+ENABLE\\s+ROW\\s+LEVEL\\s+SECURITY;`, 'i'),
      );
      expect(sql).toMatch(
        new RegExp(`ALTER\\s+TABLE\\s+public\\.${table}\\s+FORCE\\s+ROW\\s+LEVEL\\s+SECURITY;`, 'i'),
      );

      for (const operation of ['SELECT', 'INSERT', 'UPDATE', 'DELETE'] as const) {
        const policyPattern = new RegExp(
          `CREATE\\s+POLICY\\s+[a-z0-9_]+\\s+ON\\s+public\\.${table}[\\s\\S]{0,160}?FOR\\s+${operation}\\s+TO\\s+authenticated[\\s\\S]{0,200}?auth\\.uid\\(\\)\\s*=\\s*user_id`,
          'i',
        );
        expect(sql).toMatch(policyPattern);
      }
    }

    // note_blocks invariants: status enum, base-62 sort_key CHECK + COLLATE "C", revision >= 1
    expect(sql).toMatch(/sort_key\s+text\s+COLLATE\s+"C"\s+NOT\s+NULL/i);
    expect(sql).toContain("sort_key ~ '^[0-9A-Za-z]{1,128}$' AND right(sort_key, 1) <> '0'");
    expect(sql).toContain("status IN ('draft', 'stable', 'retracted', 'user_locked')");
    expect(sql).toContain('revision integer NOT NULL DEFAULT 1 CHECK (revision >= 1)');

    // sync_ops invariants: UNIQUE (user_id, client_op_id), 160-char rebalance headroom, reserved prefix CHECK, RPC-gated RLS, + append-only GRANTs
    expect(sql).toContain('char_length(client_op_id) BETWEEN 1 AND 160');
    expect(sql).toMatch(/UNIQUE\s*\(\s*user_id\s*,\s*client_op_id\s*\)/i);
    expect(sql).toContain("client_op_id LIKE 'rebalance:%'");
    expect(sql).toContain("client_op_id NOT LIKE 'rebalance:%'");
    expect(sql).toMatch(/GRANT\s+SELECT,\s+INSERT\s+ON\s+public\.sync_ops\s+TO\s+authenticated;/i);
    expect(sql).not.toMatch(/GRANT\s+[^;]*(?:UPDATE|DELETE)[^;]*ON\s+public\.sync_ops/i);

    // Direct PostgREST write bypass prevention (security-critic F1): gate sync_ops INSERT + note_blocks INSERT/UPDATE
    // with transaction-local keyleaf.in_sync_rpc GUC, leaving note_blocks DELETE un-gated for ON DELETE CASCADE.
    expect(sql).toMatch(
      /CREATE\s+POLICY\s+sync_ops_insert_own\s+ON\s+public\.sync_ops[\s\S]*?current_setting\('keyleaf\.in_sync_rpc',\s*true\)/i,
    );
    expect(sql).toMatch(
      /CREATE\s+POLICY\s+note_blocks_insert_own\s+ON\s+public\.note_blocks[\s\S]*?current_setting\('keyleaf\.in_sync_rpc',\s*true\)/i,
    );
    expect(sql).toMatch(
      /CREATE\s+POLICY\s+note_blocks_update_own\s+ON\s+public\.note_blocks[\s\S]*?current_setting\('keyleaf\.in_sync_rpc',\s*true\)/i,
    );
    const deleteBlockPolicy = sql.match(
      /CREATE\s+POLICY\s+note_blocks_delete_own\s+ON\s+public\.note_blocks[\s\S]*?;/i,
    )?.[0];
    expect(deleteBlockPolicy).toBeDefined();
    expect(deleteBlockPolicy!).not.toContain('keyleaf.in_sync_rpc');

    // audio_objects invariants: tenant-scoped r2_key, size_bytes, sha256_hex, duration_ms
    expect(sql).toContain("r2_key = 'audio/' || user_id::text || '/' || lecture_id || '.ogg'");
    expect(sql).toContain('sha256_hex');
    expect(sql).toContain('size_bytes');
    expect(sql).toContain('duration_ms');

    // studio_preferences invariants: all 8 non-secret fields + zero secret columns
    for (const column of EXPECTED_STUDIO_PREF_COLUMNS) {
      expect(sql).toContain(column);
    }
    expect(sql).toContain('mic_sensitivity >= 0 AND mic_sensitivity <= 100');
    expect(sql).toContain('char_length(custom_summary_prompt) <= 600');
    expect(sql).not.toMatch(/\bapi_key\b|\bcf_access_client_secret\b/i);

    // Deny anon access explicitly
    expect(sql).toMatch(/REVOKE\s+ALL\s+ON[\s\S]*?FROM\s+anon;/i);
  });

  test('0002_op_log_cas_and_rebalance.sql uses SECURITY INVOKER only, pg_advisory_xact_lock, user_locked CAS, and server rebalance', async () => {
    const rawSql = await readRelativeText('../../supabase/migrations/0002_op_log_cas_and_rebalance.sql');
    // Strip SQL line comments so assertions check executable DDL/PLpgSQL only.
    const sql = rawSql.replace(/--[^\r\n]*/g, '');

    // Zero SECURITY DEFINER functions anywhere in the migration!
    expect(sql).not.toMatch(/SECURITY\s+DEFINER/i);

    // All functions MUST declare SECURITY INVOKER and explicit search_path
    const fnCount = [...sql.matchAll(/CREATE\s+OR\s+REPLACE\s+FUNCTION/gi)].length;
    const invokerCount = [...sql.matchAll(/SECURITY\s+INVOKER/gi)].length;
    const searchPathCount = [...sql.matchAll(/SET\s+search_path\s*=\s*pg_catalog,\s*public/gi)].length;
    expect(fnCount).toBe(5);
    expect(invokerCount).toBe(fnCount);
    expect(searchPathCount).toBe(fnCount);

    // Required RPCs & invariants (including F1 RPC-gated GUC, reserved prefix guard, & F2 safe bigint parser)
    expect(sql).toContain('CREATE OR REPLACE FUNCTION public.is_valid_optional_non_negative_bigint');
    expect(sql).toContain("p_client_op_id LIKE 'rebalance:%'");
    expect(sql).toContain("pg_catalog.set_config('keyleaf.in_sync_rpc', '1', true)");
    expect(sql).toContain("pg_catalog.set_config('keyleaf.in_sync_rpc', '', true)");
    expect(sql).toContain('CREATE OR REPLACE FUNCTION public.apply_sync_op');
    expect(sql).toContain('CREATE OR REPLACE FUNCTION public.rebalance_lecture_sort_keys');
    expect(sql).toContain('pg_advisory_xact_lock');
    expect(sql).toContain("v_block.status = 'user_locked'");
    expect(sql).toContain("'CONFLICT'::text");
    expect(sql).toContain("'USER_LOCKED'::text");
    expect(sql).toContain('rebalance_epoch');
    expect(sql).toContain("'rebalance_lecture_keys'");
    expect(sql).toContain("'system_rebalance'");
  });

  test('wrangler.jsonc & .dev.vars.example configure Workers Paid R2 cleanly with zero committed secrets', async () => {
    const wrangler = await readRelativeText('../wrangler.jsonc');
    const devVarsExample = await readRelativeText('../.dev.vars.example');

    expect(wrangler).toContain('"R2_AUDIO"');
    expect(wrangler).toContain('"cpu_ms": 30000');
    expect(wrangler).not.toContain('GEMINI_API_KEY');
    expect(wrangler).not.toContain('OPENAI_API_KEY');

    for (const content of [wrangler, devVarsExample]) {
      for (const pattern of SECRET_PATTERNS) {
        expect(pattern.regex.test(content)).toBe(false);
      }
    }
    expect(wrangler).toContain('"observability"');
    expect(wrangler).toContain('"fetch_redirect_error"');
    expect(wrangler).toContain('"placement"');
    expect(wrangler).toContain('aiplatform.googleapis.com');
    expect(wrangler).toContain('"DEFAULT_FAST_MODEL": "gemini-3.1-flash-lite"');
    expect(wrangler).toContain('"DEFAULT_DEEP_MODEL": "gemini-3.1-flash-lite"');
  });

  test('0003_admin_models_users_quotas_audit.sql enforces ENABLE + FORCE RLS, 4 policies per table, SECURITY INVOKER only, and gemini-flash-lite-latest seed', async () => {
    const rawSql = await readRelativeText(
      '../../supabase/migrations/0003_admin_models_users_quotas_audit.sql',
    );
    const sql = rawSql.replace(/--[^\r\n]*/g, '');

    const expectedTables = [
      'ai_models',
      'user_profiles',
      'usage_events',
      'system_config',
      'admin_audit_logs',
      'server_error_logs',
      'rate_limit_buckets',
    ];
    const tableMatches = [...sql.matchAll(/CREATE\s+TABLE\s+public\.([a-z0-9_]+)/gi)];
    const createdTables = tableMatches.map((m) => m[1]!.toLowerCase());
    expect(createdTables.sort()).toEqual([...expectedTables].sort());

    for (const table of createdTables) {
      expect(sql).toMatch(
        new RegExp(`ALTER\\s+TABLE\\s+public\\.${table}\\s+ENABLE\\s+ROW\\s+LEVEL\\s+SECURITY;`, 'i'),
      );
      expect(sql).toMatch(
        new RegExp(`ALTER\\s+TABLE\\s+public\\.${table}\\s+FORCE\\s+ROW\\s+LEVEL\\s+SECURITY;`, 'i'),
      );
      for (const op of ['SELECT', 'INSERT', 'UPDATE', 'DELETE'] as const) {
        expect(sql).toMatch(
          new RegExp(`CREATE\\s+POLICY\\s+[a-z0-9_]+\\s+ON\\s+public\\.${table}[\\s\\S]{0,160}?FOR\\s+${op}\\s+TO\\s+authenticated`, 'i'),
        );
      }
    }

    // Zero SECURITY DEFINER functions; all functions MUST use SECURITY INVOKER + explicit search_path
    expect(sql).not.toMatch(/SECURITY\s+DEFINER/i);
    const fnCount = [...sql.matchAll(/CREATE\s+OR\s+REPLACE\s+FUNCTION/gi)].length;
    const invokerCount = [...sql.matchAll(/SECURITY\s+INVOKER/gi)].length;
    const searchPathCount = [...sql.matchAll(/SET\s+search_path\s*=\s*pg_catalog,\s*public/gi)].length;
    expect(fnCount).toBe(2);
    expect(invokerCount).toBe(fnCount);
    expect(searchPathCount).toBe(fnCount);

    expect(sql).toContain("'gemini-flash-lite-latest'");
    expect(sql).toContain("p_payload ? 'micSensitivity'");
    expect(sql).toContain('LEAST(100, GREATEST(0,');
    expect(sql).toContain('mic_sensitivity = EXCLUDED.mic_sensitivity');
    // CRITICAL-02: authenticated users MUST NOT be able to INSERT into public.user_profiles directly.
    expect(sql).toMatch(/GRANT\s+SELECT\s+ON\s+public\.user_profiles\s+TO\s+authenticated;/i);
    expect(sql).not.toMatch(/GRANT\s+[^;]*INSERT[^;]*ON\s+public\.user_profiles\s+TO\s+authenticated/i);
    expect(sql).toMatch(
      /CREATE\s+POLICY\s+user_profiles_insert_denied\s+ON\s+public\.user_profiles[\s\S]{0,160}?WITH\s+CHECK\s*\([\s\S]{0,60}?false\)/i,
    );
    // MEDIUM-03: no localhost CORS origins in default system_config seed.
    expect(sql).not.toContain('127.0.0.1:5173');
    // MEDIUM-04: safe length truncation, courseId regex + auto-ensure course, and jsonb_typeof boolean guards.
    expect(sql).toContain("left(btrim(p_payload->>'title'), 200)");
    expect(sql).toContain("left(btrim(p_payload->>'title'), 300)");
    expect(sql).toContain("jsonb_typeof(p_payload->'noiseSuppression') = 'boolean'");
    expect(sql).toContain("jsonb_typeof(p_payload->'autoRecordMeetings') = 'boolean'");
    expect(sql).toContain("jsonb_typeof(p_payload->'saveLocalAudioBackup') = 'boolean'");
    // MEDIUM-07: partial unique indexes on default fast & deep models.
    expect(sql).toContain('idx_ai_models_single_default_fast');
    expect(sql).toContain('idx_ai_models_single_default_deep');
    expect(sql).toMatch(/REVOKE\s+ALL\s+ON[\s\S]*?FROM\s+anon;/i);
    expect(sql).not.toMatch(/GRANT\s+[^;]*(?:UPDATE|DELETE)[^;]*ON\s+public\.admin_audit_logs/i);
  });

  test('0004_provider_key_pool.sql adds provider_api_keys incrementally with ENABLE+FORCE RLS, 4 deny policies, REVOKE ALL, and keyPoolStrategy backfill', async () => {
    const rawSql = await readRelativeText('../../supabase/migrations/0004_provider_key_pool.sql');
    const sql = rawSql.replace(/--[^\r\n]*/g, '');

    expect(sql).toMatch(/\bBEGIN\s*;/i);
    expect(sql).toMatch(/\bCOMMIT\s*;/i);
    expect(sql).not.toMatch(/SECURITY\s+DEFINER/i);
    expect(sql).toMatch(/CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+public\.provider_api_keys\b/i);
    expect(sql).toContain("encrypted_secret LIKE 'v1:%'");

    expect(sql).toMatch(/ALTER\s+TABLE\s+public\.provider_api_keys\s+ENABLE\s+ROW\s+LEVEL\s+SECURITY;/i);
    expect(sql).toMatch(/ALTER\s+TABLE\s+public\.provider_api_keys\s+FORCE\s+ROW\s+LEVEL\s+SECURITY;/i);
    for (const op of ['SELECT', 'INSERT', 'UPDATE', 'DELETE'] as const) {
      expect(sql).toMatch(
        new RegExp(
          `CREATE\\s+POLICY\\s+[a-z0-9_]+\\s+ON\\s+public\\.provider_api_keys[\\s\\S]{0,160}?FOR\\s+${op}\\s+TO\\s+authenticated[\\s\\S]{0,120}?false`,
          'i',
        ),
      );
    }

    expect(sql).toMatch(/REVOKE\s+ALL\s+ON\s+public\.provider_api_keys\s+FROM\s+PUBLIC;/i);
    expect(sql).toMatch(/REVOKE\s+ALL\s+ON\s+public\.provider_api_keys\s+FROM\s+anon;/i);
    expect(sql).toMatch(/REVOKE\s+ALL\s+ON\s+public\.provider_api_keys\s+FROM\s+authenticated;/i);
    expect(sql).not.toMatch(/GRANT\s+[^;]*ON\s+public\.provider_api_keys\s+TO\s+(?:PUBLIC|anon|authenticated)/i);
    expect(sql).toMatch(/ALTER\s+TABLE\s+public\.system_config[\s\S]*?keyPoolStrategy/i);
    expect(sql).toMatch(/jsonb_set\s*\([\s\S]*?keyPoolStrategy/i);

    for (const pattern of SECRET_PATTERNS) {
      expect(pattern.regex.test(rawSql)).toBe(false);
    }
  });

  test('0005_visual_grounding_usage_action.sql idempotently updates usage_events_action_check with visual_grounding while preserving all 7 existing actions', async () => {
    const rawSql = await readRelativeText(
      '../../supabase/migrations/0005_visual_grounding_usage_action.sql',
    );
    const sql = rawSql.replace(/--[^\r\n]*/g, '');

    expect(sql).toMatch(/\bBEGIN\s*;/i);
    expect(sql).toMatch(/\bCOMMIT\s*;/i);
    expect(sql).not.toMatch(/SECURITY\s+DEFINER/i);
    expect(sql).not.toMatch(/\bGRANT\b/i);
    expect(sql).toMatch(
      /ALTER\s+TABLE\s+public\.usage_events[\s\S]*?DROP\s+CONSTRAINT\s+IF\s+EXISTS\s+usage_events_action_check\s*;/i,
    );
    expect(sql).toMatch(
      /ALTER\s+TABLE\s+public\.usage_events[\s\S]*?ADD\s+CONSTRAINT\s+usage_events_action_check[\s\S]*?CHECK\s*\([\s\S]*?\)\s*NOT\s+VALID\s*;/i,
    );
    expect(sql).toMatch(
      /ALTER\s+TABLE\s+public\.usage_events[\s\S]*?VALIDATE\s+CONSTRAINT\s+usage_events_action_check\s*;/i,
    );

    const expectedActions = [
      'chunk_synthesis',
      'ask',
      'polish',
      'rebuild',
      'visual_grounding',
      'sync',
      'audio_upload',
      'byok_session',
    ] as const;
    for (const action of expectedActions) {
      expect(sql).toContain(`'${action}'`);
    }

    for (const pattern of SECRET_PATTERNS) {
      expect(pattern.regex.test(rawSql)).toBe(false);
    }
  });

  test('d1/migrations/0001_keyleaf_d1_schema.sql defines all 14 base tables, partial unique default indexes, avoids explicit BEGIN/COMMIT, and seeds gemini-flash-lite-latest cleanly in SQLite', async () => {
    const rawSql = await readRelativeText('../../d1/migrations/0001_keyleaf_d1_schema.sql');
    const sql = rawSql.replace(/--[^\r\n]*/g, '');

    expect(sql).not.toMatch(/\bBEGIN\b/i);
    expect(sql).not.toMatch(/\bCOMMIT\b/i);
    expect(sql).not.toContain('127.0.0.1:5173');
    expect(sql).toContain('idx_ai_models_single_default_fast');
    expect(sql).toContain('idx_ai_models_single_default_deep');
    expect(sql).toContain('idx_rate_limit_buckets_updated');

    const expectedD1Tables = [
      'users',
      'courses',
      'lectures',
      'note_blocks',
      'sync_ops',
      'audio_objects',
      'studio_preferences',
      'ai_models',
      'usage_events',
      'system_config',
      'admin_audit_logs',
      'server_error_logs',
      'rate_limit_buckets',
      'refresh_tokens',
    ];
    for (const table of expectedD1Tables) {
      expect(sql).toMatch(new RegExp(`CREATE\\s+TABLE\\s+IF\\s+NOT\\s+EXISTS\\s+${table}\\b`, 'i'));
    }
    expect(sql).not.toMatch(/CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+provider_api_keys\b/i);
    expect(sql).toContain("'gemini-flash-lite-latest'");

    const { SqliteD1TestDatabase } = await import('./d1Harness');
    const db = new SqliteD1TestDatabase();
    try {
      db.sqlite.exec(rawSql);
      const defModel = await db
        .prepare(`SELECT id, enabled, is_default_fast, is_default_deep FROM ai_models WHERE id = ?`)
        .bind('gemini-flash-lite-latest')
        .first<Record<string, unknown>>();
      expect(defModel).toEqual({
        id: 'gemini-flash-lite-latest',
        enabled: 1,
        is_default_fast: 1,
        is_default_deep: 1,
      });

      // MEDIUM-07: Partial unique index prevents two simultaneous default fast models.
      let uniqueBlocked = false;
      try {
        await db
          .prepare(`UPDATE ai_models SET is_default_fast = 1 WHERE id = ?`)
          .bind('gemini-2.5-flash')
          .run();
      } catch {
        uniqueBlocked = true;
      }
      expect(uniqueBlocked).toBe(true);
    } finally {
      db.close();
    }
  });

  test('d1/migrations/0005_single_gemini_3_1_flash_lite.sql removes all other models, adds aiplatform.googleapis.com, recovers NETWORK_ERROR cooldown keys, and is idempotent', async () => {
    const rawSql0001 = await readRelativeText('../../d1/migrations/0001_keyleaf_d1_schema.sql');
    const rawSql0002 = await readRelativeText('../../d1/migrations/0002_provider_key_pool.sql');
    const rawSql0003 = await readRelativeText('../../d1/migrations/0003_oauth_identities.sql');
    const rawSql0004 = await readRelativeText('../../d1/migrations/0004_usage_tokens_and_cache.sql');
    const rawSql0005 = await readRelativeText('../../d1/migrations/0005_single_gemini_3_1_flash_lite.sql');
    const sql = rawSql0005.replace(/--[^\r\n]*/g, '');

    expect(sql).not.toMatch(/\bBEGIN\b/i);
    expect(sql).not.toMatch(/\bCOMMIT\b/i);
    expect(sql).toContain("DELETE FROM ai_models");
    expect(sql).toContain("'gemini-3.1-flash-lite'");
    expect(sql).toContain("'aiplatform.googleapis.com'");
    for (const pattern of SECRET_PATTERNS) {
      expect(pattern.regex.test(rawSql0005)).toBe(false);
    }

    const { SqliteD1TestDatabase } = await import('./d1Harness');
    const db = new SqliteD1TestDatabase();
    try {
      db.sqlite.exec(rawSql0001);
      db.sqlite.exec(rawSql0002);
      db.sqlite.exec(rawSql0003);
      db.sqlite.exec(rawSql0004);

      // Simulate live D1 state before 0005: NETWORK_ERROR cooldown key + invalid key + legacy models
      await db
        .prepare(
          `INSERT INTO provider_api_keys (
             id, provider, label, masked_hint, key_fingerprint, encrypted_secret,
             enabled, status, cooldown_until, consecutive_errors, last_error_code, created_at, updated_at
           ) VALUES
             ('k-net-err', 'gemini', 'Vertex', 'AQ.A...SBFA', '${'a'.repeat(64)}', 'v1:iv:ct', 1, 'cooldown', 9999999999999, 7, 'NETWORK_ERROR', 1, 1),
             ('k-invalid', 'gemini', 'Revoked', 'AIza...0000', '${'b'.repeat(64)}', 'v1:iv:ct', 1, 'invalid', NULL, 2, 'HTTP_401', 1, 1)`,
        )
        .run();

      // Apply 0005 twice to guarantee strict idempotency
      db.sqlite.exec(rawSql0005);
      db.sqlite.exec(rawSql0005);

      const models = await db
        .prepare(
          `SELECT id, display_name, provider, enabled, is_default_fast, is_default_deep, input_cost_per_1m_usd, output_cost_per_1m_usd FROM ai_models`,
        )
        .all<Record<string, unknown>>();
      expect(models.results).toEqual([
        {
          id: 'gemini-3.1-flash-lite',
          display_name: 'Gemini 3.1 Flash-Lite',
          provider: 'gemini',
          enabled: 1,
          is_default_fast: 1,
          is_default_deep: 1,
          input_cost_per_1m_usd: 0.25,
          output_cost_per_1m_usd: 1.5,
        },
      ]);

      const cfgRow = await db
        .prepare(`SELECT allowed_upstream_hosts_json FROM system_config WHERE id = 1`)
        .first<Record<string, unknown>>();
      const hosts = JSON.parse(String(cfgRow?.['allowed_upstream_hosts_json'])) as string[];
      expect(hosts.filter((h) => h === 'aiplatform.googleapis.com')).toHaveLength(1);
      expect(hosts).toContain('generativelanguage.googleapis.com');

      const netKey = await db
        .prepare(`SELECT status, cooldown_until, consecutive_errors, last_error_code FROM provider_api_keys WHERE id = 'k-net-err'`)
        .first<Record<string, unknown>>();
      expect(netKey).toEqual({
        status: 'healthy',
        cooldown_until: null,
        consecutive_errors: 0,
        last_error_code: null,
      });

      const invKey = await db
        .prepare(`SELECT status, last_error_code FROM provider_api_keys WHERE id = 'k-invalid'`)
        .first<Record<string, unknown>>();
      expect(invKey).toEqual({
        status: 'invalid',
        last_error_code: 'HTTP_401',
      });
    } finally {
      db.close();
    }
  });

  test('d1/migrations/0002_provider_key_pool.sql upgrades pre-0002 D1 databases cleanly without data loss and is idempotent', async () => {
    const rawSql = await readRelativeText('../../d1/migrations/0002_provider_key_pool.sql');
    const sql = rawSql.replace(/--[^\r\n]*/g, '');

    expect(sql).not.toMatch(/\bBEGIN\b/i);
    expect(sql).not.toMatch(/\bCOMMIT\b/i);
    expect(sql).toMatch(/CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+provider_api_keys\b/i);
    expect(sql).toContain('keyPoolStrategy');

    const { SqliteD1TestDatabase } = await import('./d1Harness');
    const legacyDb = new SqliteD1TestDatabase();
    try {
      // Simulate pre-0002 live keyleaf-db with existing system_config row and no provider_api_keys table
      legacyDb.sqlite.exec(`
        CREATE TABLE system_config (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          cors_allowed_origins_json TEXT NOT NULL DEFAULT '["https://app.keyleaf.dev"]',
          allowed_upstream_hosts_json TEXT NOT NULL DEFAULT '["generativelanguage.googleapis.com"]',
          rate_limits_json TEXT NOT NULL DEFAULT '{}',
          default_user_quotas_json TEXT NOT NULL DEFAULT '{}',
          upload_caps_json TEXT NOT NULL DEFAULT '{}',
          features_json TEXT NOT NULL DEFAULT '{"hostedSynthesisEnabled":true,"byokAllowed":true,"registrationEnabled":true,"maintenanceMode":false,"maintenanceNotice":"Live notice"}',
          updated_at INTEGER NOT NULL DEFAULT 0,
          updated_by TEXT
        );
        INSERT INTO system_config (id, updated_at) VALUES (1, 1765450000000);
      `);

      // Apply 0002 migration onto legacy DB
      legacyDb.sqlite.exec(rawSql);

      const cfgRow = await legacyDb
        .prepare(`SELECT features_json FROM system_config WHERE id = 1`)
        .first<Record<string, unknown>>();
      const features = JSON.parse(String(cfgRow?.['features_json'])) as Record<string, unknown>;
      expect(features['keyPoolStrategy']).toBe('smart');
      expect(features['maintenanceNotice']).toBe('Live notice');

      // Custom strategy survives idempotent re-application of 0002!
      await legacyDb
        .prepare(`UPDATE system_config SET features_json = json_set(features_json, '$.keyPoolStrategy', 'round_robin') WHERE id = 1`)
        .run();
      legacyDb.sqlite.exec(rawSql);

      const afterRerun = await legacyDb
        .prepare(`SELECT features_json FROM system_config WHERE id = 1`)
        .first<Record<string, unknown>>();
      expect(JSON.parse(String(afterRerun?.['features_json']))['keyPoolStrategy']).toBe('round_robin');

      // provider_api_keys rejects plaintext (non-v1:) encrypted_secret at SQL CHECK layer
      let plaintextBlocked = false;
      try {
        await legacyDb
          .prepare(
            `INSERT INTO provider_api_keys (id, provider, label, masked_hint, key_fingerprint, encrypted_secret, created_at, updated_at)
             VALUES ('k1', 'gemini', 'bad', 'AIza...1234', '${'a'.repeat(64)}', 'plaintext-secret', 1, 1)`,
          )
          .run();
      } catch {
        plaintextBlocked = true;
      }
      expect(plaintextBlocked).toBe(true);
    } finally {
      legacyDb.close();
    }
  });

  test('d1/migrations/0003_oauth_identities.sql creates oauth_identities & oauth_exchange_codes with CASCADE FKs and idempotency', async () => {
    const rawSql = await readRelativeText('../../d1/migrations/0003_oauth_identities.sql');
    const sql = rawSql.replace(/--[^\r\n]*/g, '');

    expect(sql).not.toMatch(/\bBEGIN\b/i);
    expect(sql).not.toMatch(/\bCOMMIT\b/i);
    expect(sql).toMatch(/CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+oauth_identities\b/i);
    expect(sql).toMatch(/CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+oauth_exchange_codes\b/i);

    const { SqliteD1TestDatabase } = await import('./d1Harness');
    const db = await SqliteD1TestDatabase.createMigrated();
    try {
      // Idempotent re-application succeeds cleanly.
      db.sqlite.exec(rawSql);

      // Insert user + oauth identity + exchange code, then verify ON DELETE CASCADE.
      await db
        .prepare(
          `INSERT INTO users (id, email, display_name, created_at, updated_at)
           VALUES ('11111111-1111-4111-8111-111111111111', 'oauth@keyleaf.dev', 'OAuth User', 1, 1)`,
        )
        .run();
      await db
        .prepare(
          `INSERT INTO oauth_identities (provider, provider_user_id, user_id, provider_email, email_verified, created_at, updated_at)
           VALUES ('google', 'sub-123', '11111111-1111-4111-8111-111111111111', 'oauth@keyleaf.dev', 1, 1, 1)`,
        )
        .run();
      await db
        .prepare(
          `INSERT INTO oauth_exchange_codes (code_hash, user_id, expires_at, created_at)
           VALUES ('${'b'.repeat(64)}', '11111111-1111-4111-8111-111111111111', 999999, 1)`,
        )
        .run();

      // Unsupported provider blocked by CHECK constraint.
      let invalidProviderBlocked = false;
      try {
        await db
          .prepare(
            `INSERT INTO oauth_identities (provider, provider_user_id, user_id, created_at, updated_at)
             VALUES ('twitter', 'sub-999', '11111111-1111-4111-8111-111111111111', 1, 1)`,
          )
          .run();
      } catch {
        invalidProviderBlocked = true;
      }
      expect(invalidProviderBlocked).toBe(true);

      await db.prepare(`DELETE FROM users WHERE id = '11111111-1111-4111-8111-111111111111'`).run();
      const remainingLinks = await db.prepare(`SELECT COUNT(*) AS cnt FROM oauth_identities`).first<{ cnt: number }>();
      const remainingCodes = await db.prepare(`SELECT COUNT(*) AS cnt FROM oauth_exchange_codes`).first<{ cnt: number }>();
      expect(remainingLinks?.cnt).toBe(0);
      expect(remainingCodes?.cnt).toBe(0);
    } finally {
      db.close();
    }
  });

  test('d1/migrations/0004_usage_tokens_and_cache.sql upgrades pre-0004 D1 DBs cleanly, preserves existing cache flags, and enforces CASCADE & CHECKs', async () => {
    const rawSql0001 = await readRelativeText('../../d1/migrations/0001_keyleaf_d1_schema.sql');
    const rawSql0002 = await readRelativeText('../../d1/migrations/0002_provider_key_pool.sql');
    const rawSql0003 = await readRelativeText('../../d1/migrations/0003_oauth_identities.sql');
    const rawSql0004 = await readRelativeText('../../d1/migrations/0004_usage_tokens_and_cache.sql');
    const sql = rawSql0004.replace(/--[^\r\n]*/g, '');

    expect(sql).not.toMatch(/\bBEGIN\b/i);
    expect(sql).not.toMatch(/\bCOMMIT\b/i);
    expect(sql).toMatch(/CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+synthesis_cache\b/i);
    expect(sql).toContain('cached_input_tokens');
    expect(sql).toContain('thought_tokens');
    expect(sql).toContain('monthly_cached_tokens_used');
    expect(sql).toContain('responseCacheEnabled');
    expect(sql).toContain('responseCacheTtlSec');

    const { SqliteD1TestDatabase } = await import('./d1Harness');
    const pre0004 = new SqliteD1TestDatabase();
    try {
      pre0004.sqlite.exec(rawSql0001);
      pre0004.sqlite.exec(rawSql0002);
      pre0004.sqlite.exec(rawSql0003);

      // Seed existing pre-0004 user, usage event, and explicit false cache toggle
      await pre0004
        .prepare(
          `INSERT INTO users (id, email, display_name, created_at, updated_at)
           VALUES ('22222222-2222-4222-8222-222222222222', 'legacy@keyleaf.dev', 'Legacy', 1, 1)`,
        )
        .run();
      await pre0004
        .prepare(
          `INSERT INTO usage_events (user_id, action, provider, model_id, status_code, latency_ms, input_tokens, output_tokens, estimated_cost_usd, created_at)
           VALUES ('22222222-2222-4222-8222-222222222222', 'ask', 'gemini', 'gemini-flash-lite-latest', 200, 120, 500, 100, 0.001, 100)`,
        )
        .run();
      await pre0004
        .prepare(
          `UPDATE system_config SET features_json = json_set(features_json, '$.responseCacheEnabled', json('false')) WHERE id = 1`,
        )
        .run();

      // Upgrade with 0004
      pre0004.sqlite.exec(rawSql0004);

      const cfgRow = await pre0004
        .prepare(`SELECT features_json FROM system_config WHERE id = 1`)
        .first<Record<string, unknown>>();
      const features = JSON.parse(String(cfgRow?.['features_json'])) as Record<string, unknown>;
      // Explicit false MUST be preserved (never overwritten to true or 0!)
      expect(features['responseCacheEnabled']).toBe(false);
      expect(features['responseCacheTtlSec']).toBe(3600);

      const legacyEv = await pre0004
        .prepare(`SELECT cached_input_tokens, thought_tokens, cache_status FROM usage_events LIMIT 1`)
        .first<Record<string, unknown>>();
      expect(legacyEv).toEqual({
        cached_input_tokens: 0,
        thought_tokens: 0,
        cache_status: 'miss',
      });

      // Invalid cache action blocked by CHECK constraint
      let invalidActionBlocked = false;
      try {
        await pre0004
          .prepare(
            `INSERT INTO synthesis_cache (user_id, cache_key, lecture_id, action, provider, model_id, response_json, expires_at, created_at)
             VALUES ('22222222-2222-4222-8222-222222222222', '${'c'.repeat(64)}', 'lec-1', 'chunk_synthesis', 'gemini', 'm', '{}', 999, 1)`,
          )
          .run();
      } catch {
        invalidActionBlocked = true;
      }
      expect(invalidActionBlocked).toBe(true);

      // Valid synthesis_cache entry cascades cleanly on user deletion
      await pre0004
        .prepare(
          `INSERT INTO synthesis_cache (user_id, cache_key, lecture_id, action, provider, model_id, response_json, size_bytes, expires_at, created_at)
           VALUES ('22222222-2222-4222-8222-222222222222', '${'d'.repeat(64)}', 'lec-1', 'ask', 'gemini', 'm', '{}', 2, 999, 1)`,
        )
        .run();
      await pre0004
        .prepare(`DELETE FROM users WHERE id = '22222222-2222-4222-8222-222222222222'`)
        .run();
      const cacheCount = await pre0004
        .prepare(`SELECT COUNT(*) AS cnt FROM synthesis_cache`)
        .first<{ cnt: number }>();
      expect(cacheCount?.cnt).toBe(0);
    } finally {
      pre0004.close();
    }
  });

  test('wrangler.live.jsonc configures Free-tier D1 + unified dist-site Workers Static Assets without Paid cpu_ms, localhost CORS, or required R2', async () => {
    const live = await readRelativeText('../wrangler.live.jsonc');
    expect(live).toContain('"workers_dev": true');
    expect(live).toContain('"directory": "../../dist-site"');
    expect(live).toContain('"binding": "ASSETS"');
    expect(live).toContain('"not_found_handling": "404-page"');
    expect(live).toContain('"/v1/*"');
    expect(live).toContain('"/app/*"');
    expect(live).toContain('"!/app/assets/*"');
    expect(live).toContain('"/admin/*"');
    expect(live).toContain('"!/admin/assets/*"');
    expect(live).toContain('"d1_databases"');
    expect(live).toContain('"observability"');
    expect(live).toContain('"fetch_redirect_error"');
    expect(live).toContain('"placement"');
    expect(live).toContain('aiplatform.googleapis.com');
    expect(live).toContain('"DEFAULT_FAST_MODEL": "gemini-3.1-flash-lite"');
    expect(live).toContain('"DEFAULT_DEEP_MODEL": "gemini-3.1-flash-lite"');
    expect(live).not.toContain('"cpu_ms": 30000');
    expect(live).not.toContain('"R2_AUDIO"');
    expect(live).not.toContain('127.0.0.1:5173');
    expect(live).not.toContain('localhost:5173');
    for (const pattern of SECRET_PATTERNS) {
      expect(pattern.regex.test(live)).toBe(false);
    }
  });
});
