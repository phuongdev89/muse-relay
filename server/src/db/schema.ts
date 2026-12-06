import type Database from "better-sqlite3";

function ensureColumn(
  db: Database.Database,
  table: string,
  column: string,
  definitionSql: string,
): void {
  const cols = db
    .prepare(`PRAGMA table_info(${table})`)
    .all() as Array<{ name: string }>;
  if (!cols.some((c) => c.name === column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definitionSql}`);
  }
}

/**
 * Initializes all 23 SQLite tables (6 tool/API tables, 15 relay tables,
 * and 2 local owner auth tables), triggers, indexes, and idempotent
 * schema/JSON migrations.
 */
export function initSchema(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS relay_reported_status (
      muse_id TEXT PRIMARY KEY,
      status TEXT NOT NULL,
      at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS relay_runner_progress (
      owner_id TEXT NOT NULL,
      recipient TEXT NOT NULL,
      runner_id TEXT NOT NULL,
      stage TEXT NOT NULL CHECK(stage IN ('booting','idle','processing','done','stuck','sleeping')),
      message_id TEXT,
      message_ids TEXT NOT NULL DEFAULT '[]',
      note TEXT,
      at TEXT NOT NULL,
      PRIMARY KEY(owner_id, recipient, runner_id)
    );
    CREATE INDEX IF NOT EXISTS relay_runner_progress_latest
      ON relay_runner_progress(owner_id, recipient, at DESC);
    CREATE TABLE IF NOT EXISTS relay_claim_progress (
      message_id TEXT PRIMARY KEY,
      claim_id TEXT NOT NULL,
      at TEXT NOT NULL
    );
  `);
  db.exec(`
    -- ---- Existing local tables (6) ----------------------------------------

    CREATE TABLE IF NOT EXISTS relay_api_keys (
      id TEXT PRIMARY KEY,
      owner_id TEXT NOT NULL,
      name TEXT NOT NULL,
      prefix TEXT NOT NULL,
      key_hash TEXT NOT NULL UNIQUE,
      key_secret TEXT,
      created_at TEXT NOT NULL,
      last_used_at TEXT,
      revoked_at TEXT,
      expires_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_relay_api_keys_owner
      ON relay_api_keys(owner_id);

    CREATE TABLE IF NOT EXISTS relay_api_usage (
      id TEXT PRIMARY KEY,
      owner_id TEXT NOT NULL,
      key_id TEXT,
      endpoint TEXT NOT NULL,
      model TEXT,
      status INTEGER NOT NULL,
      latency_ms INTEGER NOT NULL,
      prompt_tokens INTEGER,
      completion_tokens INTEGER,
      error TEXT,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_relay_api_usage_owner_created
      ON relay_api_usage(owner_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_relay_api_usage_key
      ON relay_api_usage(key_id);

    CREATE TABLE IF NOT EXISTS relay_tools (
      id TEXT PRIMARY KEY,
      owner_id TEXT NOT NULL,
      name TEXT NOT NULL,
      definition_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_relay_tools_owner
      ON relay_tools(owner_id, updated_at);

    CREATE TABLE IF NOT EXISTS relay_tool_runs (
      id TEXT PRIMARY KEY,
      tool_id TEXT NOT NULL,
      owner_id TEXT NOT NULL,
      recipient TEXT NOT NULL,
      status TEXT NOT NULL,
      error TEXT,
      params_json TEXT NOT NULL,
      steps_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_relay_tool_runs_tool
      ON relay_tool_runs(tool_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_relay_tool_runs_owner
      ON relay_tool_runs(owner_id, created_at);

    CREATE TABLE IF NOT EXISTS relay_tool_projects (
      id TEXT PRIMARY KEY,
      owner_id TEXT NOT NULL,
      tool_id TEXT NOT NULL,
      name TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      openai_agent_id TEXT NOT NULL,
      muse_recipients_json TEXT NOT NULL,
      state_json TEXT NOT NULL DEFAULT '{}',
      state_revision INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'active',
      rr_cursors_json TEXT NOT NULL DEFAULT '{"image":0,"video":0,"chat":0}',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_relay_tool_projects_owner_tool
      ON relay_tool_projects(owner_id, tool_id, updated_at DESC);

    CREATE TABLE IF NOT EXISTS relay_cinema_managers (
      project_id TEXT PRIMARY KEY REFERENCES relay_tool_projects(id) ON DELETE CASCADE,
      owner_id TEXT NOT NULL,
      conversation_id TEXT NOT NULL REFERENCES relay_conversations(id) ON DELETE CASCADE,
      group_id TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1,
      status TEXT NOT NULL DEFAULT 'idle',
      progress_json TEXT NOT NULL DEFAULT '{}',
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS relay_tool_generation_jobs (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      owner_id TEXT NOT NULL,
      scene_index INTEGER NOT NULL,
      node_type TEXT NOT NULL,
      kind TEXT NOT NULL,
      status TEXT NOT NULL,
      expected_count INTEGER NOT NULL DEFAULT 1,
      results_json TEXT NOT NULL DEFAULT '[]',
      jobs_meta_json TEXT NOT NULL DEFAULT '[]',
      last_state_revision INTEGER NOT NULL DEFAULT 0,
      error TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_relay_tool_gen_jobs_proj_status
      ON relay_tool_generation_jobs(project_id, status, created_at DESC);

    -- ---- Local Owner Auth tables (2) --------------------------------------

    CREATE TABLE IF NOT EXISTS owner_users (
      id TEXT PRIMARY KEY,
      email TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      display_name TEXT NOT NULL DEFAULT 'Owner',
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
      updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    );

    CREATE TABLE IF NOT EXISTS owner_sessions (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES owner_users(id) ON DELETE CASCADE,
      token_hash TEXT NOT NULL UNIQUE,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
      expires_at TEXT NOT NULL,
      last_seen_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_owner_sessions_user
      ON owner_sessions(user_id);
    CREATE INDEX IF NOT EXISTS idx_owner_sessions_expires
      ON owner_sessions(expires_at);

    -- ---- Core Relay tables (14) -------------------------------------------

    CREATE TABLE IF NOT EXISTS relay_muses (
      id TEXT PRIMARY KEY,
      owner_id TEXT NOT NULL,
      recipient TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 64),
      token_hash TEXT CHECK (
        token_hash IS NULL OR (length(token_hash) = 64 AND token_hash NOT GLOB '*[^0-9a-f]*')
      ),
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
      last_claim_at TEXT,
      setup_done INTEGER NOT NULL DEFAULT 0 CHECK (setup_done IN (0, 1)),
      first_connected_at TEXT,
      last_result_at TEXT,
      token_rotated_at TEXT,
      email_owner TEXT,
      cap_chat INTEGER NOT NULL DEFAULT 1 CHECK (cap_chat IN (0, 1)),
      cap_image INTEGER NOT NULL DEFAULT 1 CHECK (cap_image IN (0, 1)),
      cap_video INTEGER NOT NULL DEFAULT 1 CHECK (cap_video IN (0, 1)),
      relay_version TEXT,
      patch_seq INTEGER,
      relay_features TEXT,
      relay_code_sha256 TEXT,
      version_checked_at TEXT,
      patch_token_hash TEXT CHECK (
        patch_token_hash IS NULL OR (length(patch_token_hash) = 64 AND patch_token_hash NOT GLOB '*[^0-9a-f]*')
      )
    );
    CREATE UNIQUE INDEX IF NOT EXISTS relay_muses_token_hash_key
      ON relay_muses(token_hash)
      WHERE token_hash IS NOT NULL;
    CREATE UNIQUE INDEX IF NOT EXISTS relay_muses_patch_token_hash_key
      ON relay_muses(patch_token_hash)
      WHERE patch_token_hash IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_relay_muses_owner
      ON relay_muses(owner_id, created_at);

    CREATE TRIGGER IF NOT EXISTS trg_relay_muses_connection_state_insert
    AFTER INSERT ON relay_muses
    FOR EACH ROW
    WHEN NEW.last_claim_at IS NOT NULL AND (NEW.setup_done = 0 OR NEW.first_connected_at IS NULL)
    BEGIN
      UPDATE relay_muses
      SET setup_done = 1,
          first_connected_at = COALESCE(first_connected_at, NEW.last_claim_at)
      WHERE id = NEW.id;
    END;

    CREATE TRIGGER IF NOT EXISTS trg_relay_muses_connection_state_update
    AFTER UPDATE OF last_claim_at ON relay_muses
    FOR EACH ROW
    WHEN NEW.last_claim_at IS NOT NULL AND (NEW.setup_done = 0 OR NEW.first_connected_at IS NULL)
    BEGIN
      UPDATE relay_muses
      SET setup_done = 1,
          first_connected_at = COALESCE(first_connected_at, NEW.last_claim_at)
      WHERE id = NEW.id;
    END;

    CREATE TABLE IF NOT EXISTS relay_agents_openai (
      id TEXT PRIMARY KEY,
      owner_id TEXT NOT NULL,
      name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 64),
      base_url TEXT NOT NULL CHECK (length(base_url) BETWEEN 1 AND 512),
      model TEXT NOT NULL CHECK (length(model) BETWEEN 1 AND 128),
      api_key TEXT NOT NULL CHECK (length(api_key) BETWEEN 1 AND 512),
      wire_api TEXT NOT NULL DEFAULT 'chat_completions' CHECK (wire_api IN ('chat_completions', 'responses', 'anthropic')),
      system_prompt TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    );
    CREATE INDEX IF NOT EXISTS relay_agents_openai_owner_idx
      ON relay_agents_openai(owner_id, created_at);

    CREATE TABLE IF NOT EXISTS relay_projects (
      id TEXT PRIMARY KEY,
      owner_id TEXT NOT NULL,
      name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 64),
      description TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    );
    CREATE INDEX IF NOT EXISTS relay_projects_owner_idx
      ON relay_projects(owner_id, created_at);

    CREATE TABLE IF NOT EXISTS relay_project_agents (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES relay_projects(id) ON DELETE CASCADE,
      owner_id TEXT NOT NULL,
      agent_kind TEXT NOT NULL CHECK (agent_kind IN ('muse', 'openai')),
      agent_ref TEXT NOT NULL CHECK (length(agent_ref) BETWEEN 1 AND 128),
      agent_name TEXT NOT NULL CHECK (length(agent_name) BETWEEN 1 AND 64),
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
      UNIQUE (project_id, agent_kind, agent_ref)
    );
    CREATE INDEX IF NOT EXISTS relay_project_agents_project_idx
      ON relay_project_agents(project_id, created_at);

    CREATE TABLE IF NOT EXISTS relay_messages (
      id TEXT PRIMARY KEY,
      owner_id TEXT NOT NULL,
      recipient TEXT NOT NULL CHECK (
        recipient = 'nyx'
        OR (
          length(recipient) = 36
          AND recipient GLOB '[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]'
        )
      ),
      action TEXT NOT NULL CHECK (action IN ('chat', 'image', 'video', 'command')),
      params TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'processing', 'done', 'failed')),
      nonce TEXT NOT NULL UNIQUE,
      expires_at TEXT NOT NULL,
      expires_at_unix INTEGER NOT NULL,
      signature TEXT NOT NULL,
      claim_id TEXT,
      claim_expires_at TEXT,
      claimed_at TEXT,
      completed_at TEXT,
      attempts INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    );
    CREATE INDEX IF NOT EXISTS relay_messages_pending_idx
      ON relay_messages(status, created_at)
      WHERE status = 'pending';
    CREATE INDEX IF NOT EXISTS relay_messages_recipient_pending_idx
      ON relay_messages(recipient, status, created_at)
      WHERE status IN ('pending', 'processing');
    CREATE INDEX IF NOT EXISTS relay_messages_owner_idx
      ON relay_messages(owner_id, created_at DESC);

    CREATE TABLE IF NOT EXISTS relay_results (
      id TEXT PRIMARY KEY,
      message_id TEXT NOT NULL UNIQUE REFERENCES relay_messages(id) ON DELETE CASCADE,
      owner_id TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('done', 'failed')),
      output TEXT NOT NULL DEFAULT '{"file_paths":[],"notes":null}',
      error TEXT,
      claim_id TEXT,
      payload_sha256 TEXT,
      worker_chat_id TEXT,
      runner_id TEXT,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    );
    CREATE INDEX IF NOT EXISTS relay_results_owner_idx
      ON relay_results(owner_id, created_at DESC);

    CREATE TABLE IF NOT EXISTS relay_groups (
      id TEXT PRIMARY KEY,
      owner_id TEXT NOT NULL,
      name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 64),
      rules TEXT,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    );
    CREATE INDEX IF NOT EXISTS relay_groups_owner_idx
      ON relay_groups(owner_id, created_at);

    CREATE TABLE IF NOT EXISTS relay_conversations (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES relay_projects(id) ON DELETE CASCADE,
      owner_id TEXT NOT NULL,
      title TEXT NOT NULL CHECK (length(title) BETWEEN 1 AND 80),
      mode TEXT NOT NULL CHECK (mode IN ('muse_single', 'muse_group', 'openai', 'mixed')),
      group_id TEXT REFERENCES relay_groups(id) ON DELETE SET NULL,
      participants TEXT NOT NULL DEFAULT '[]',
      system_prompt TEXT,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    );
    CREATE INDEX IF NOT EXISTS relay_conversations_project_idx
      ON relay_conversations(project_id, created_at);
    CREATE INDEX IF NOT EXISTS relay_conversations_group_idx
      ON relay_conversations(group_id)
      WHERE group_id IS NOT NULL;

    CREATE TABLE IF NOT EXISTS relay_group_members (
      group_id TEXT NOT NULL REFERENCES relay_groups(id) ON DELETE CASCADE,
      muse_recipient TEXT NOT NULL,
      name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 64),
      joined_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
      last_seen_at TEXT,
      PRIMARY KEY (group_id, muse_recipient)
    );
    CREATE INDEX IF NOT EXISTS relay_group_members_group_idx
      ON relay_group_members(group_id);

    CREATE TABLE IF NOT EXISTS relay_group_posts (
      message_id TEXT PRIMARY KEY REFERENCES relay_messages(id) ON DELETE CASCADE,
      group_id TEXT NOT NULL REFERENCES relay_groups(id) ON DELETE CASCADE,
      owner_id TEXT NOT NULL,
      from_kind TEXT NOT NULL CHECK (from_kind IN ('owner', 'muse', 'openai')),
      from_name TEXT NOT NULL CHECK (length(from_name) BETWEEN 1 AND 64),
      turn INTEGER NOT NULL CHECK (turn BETWEEN 1 AND 999),
      batch_id TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    );
    CREATE INDEX IF NOT EXISTS relay_group_posts_group_idx
      ON relay_group_posts(group_id, created_at);

    CREATE TABLE IF NOT EXISTS relay_openai_messages (
      id TEXT PRIMARY KEY,
      conversation_id TEXT NOT NULL REFERENCES relay_conversations(id) ON DELETE CASCADE,
      owner_id TEXT NOT NULL,
      role TEXT NOT NULL CHECK (role IN ('owner', 'agent')),
      agent_ref TEXT,
      agent_name TEXT NOT NULL CHECK (length(agent_name) BETWEEN 1 AND 64),
      content TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'done' CHECK (status IN ('pending', 'done', 'failed')),
      error TEXT,
      file_paths TEXT NOT NULL DEFAULT '[]',
      reply_to TEXT,
      turn INTEGER CHECK (turn IS NULL OR (turn >= 1 AND turn <= 999)),
      claimed_at TEXT,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    );
    CREATE INDEX IF NOT EXISTS relay_openai_messages_conv_idx
      ON relay_openai_messages(conversation_id, created_at);

    CREATE TABLE IF NOT EXISTS relay_migrations (
      id TEXT PRIMARY KEY,
      owner_id TEXT NOT NULL,
      seq INTEGER NOT NULL CHECK (seq >= 1),
      semver TEXT NOT NULL,
      direction TEXT NOT NULL CHECK (direction IN ('upgrade', 'downgrade', 'rollback')),
      target_migration_seq INTEGER CHECK (target_migration_seq IS NULL OR target_migration_seq >= 0),
      target_semver TEXT,
      prompt TEXT NOT NULL CHECK (length(prompt) BETWEEN 1 AND 20000),
      notes TEXT,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
      UNIQUE (owner_id, seq)
    );
    CREATE INDEX IF NOT EXISTS relay_migrations_owner_seq_idx
      ON relay_migrations(owner_id, seq ASC);

    CREATE TABLE IF NOT EXISTS relay_patches (
      id TEXT PRIMARY KEY,
      owner_id TEXT NOT NULL,
      recipient TEXT NOT NULL,
      version_seq INTEGER NOT NULL CHECK (version_seq >= 1),
      semver TEXT NOT NULL,
      direction TEXT NOT NULL CHECK (direction IN ('upgrade', 'downgrade', 'rollback')),
      target_patch_seq INTEGER CHECK (target_patch_seq IS NULL OR target_patch_seq >= 0),
      target_semver TEXT,
      manifest TEXT NOT NULL,
      signature TEXT NOT NULL,
      artifact_path TEXT,
      artifact_sha256 TEXT,
      status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'processing', 'applied', 'failed')),
      nonce TEXT NOT NULL UNIQUE,
      expires_at TEXT NOT NULL,
      claim_id TEXT,
      claim_expires_at TEXT,
      claimed_at TEXT,
      completed_at TEXT,
      attempts INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
      migration_id TEXT REFERENCES relay_migrations(id) ON DELETE SET NULL,
      migration_seq INTEGER CHECK (migration_seq IS NULL OR migration_seq >= 1),
      UNIQUE (recipient, version_seq)
    );
    CREATE INDEX IF NOT EXISTS relay_patches_pending_idx
      ON relay_patches(recipient, status, version_seq)
      WHERE status IN ('pending', 'processing');
    CREATE INDEX IF NOT EXISTS relay_patches_owner_idx
      ON relay_patches(owner_id, created_at DESC);
    CREATE UNIQUE INDEX IF NOT EXISTS relay_patches_active_migration_idx
      ON relay_patches(recipient, migration_id)
      WHERE migration_id IS NOT NULL AND status IN ('pending', 'processing', 'applied');
    CREATE INDEX IF NOT EXISTS relay_patches_migration_order_idx
      ON relay_patches(recipient, status, migration_seq ASC, version_seq ASC);

    CREATE TABLE IF NOT EXISTS relay_patch_results (
      id TEXT PRIMARY KEY,
      patch_id TEXT NOT NULL UNIQUE REFERENCES relay_patches(id) ON DELETE CASCADE,
      owner_id TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('applied', 'failed')),
      result TEXT NOT NULL DEFAULT '{}',
      error TEXT,
      claim_id TEXT,
      payload_sha256 TEXT,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    );
    CREATE INDEX IF NOT EXISTS relay_patch_results_owner_idx
      ON relay_patch_results(owner_id, created_at DESC);

    CREATE TABLE IF NOT EXISTS relay_files (
      id TEXT PRIMARY KEY,
      owner_id TEXT NOT NULL,
      uploader_kind TEXT NOT NULL CHECK (uploader_kind IN ('owner', 'muse', 'api')),
      recipient TEXT,
      thread_id TEXT,
      message_id TEXT,
      claim_id TEXT,
      filename TEXT NOT NULL,
      mime_type TEXT NOT NULL DEFAULT 'application/octet-stream',
      size_bytes INTEGER NOT NULL,
      sha256 TEXT NOT NULL,
      disk_path TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    );
    CREATE INDEX IF NOT EXISTS idx_relay_files_owner_created
      ON relay_files(owner_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_relay_files_owner_sha256
      ON relay_files(owner_id, sha256);
    CREATE INDEX IF NOT EXISTS idx_relay_files_recipient
      ON relay_files(recipient, created_at DESC);

    CREATE TABLE IF NOT EXISTS relay_file_claims (
      owner_id TEXT NOT NULL,
      recipient TEXT NOT NULL,
      message_id TEXT NOT NULL,
      claim_id TEXT NOT NULL,
      file_id TEXT NOT NULL REFERENCES relay_files(id) ON DELETE CASCADE,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
      PRIMARY KEY (owner_id, recipient, message_id, claim_id, file_id)
    );
    CREATE INDEX IF NOT EXISTS idx_relay_file_claims_file
      ON relay_file_claims(file_id);
  `);

  ensureColumn(db, "relay_tool_projects", "state_revision", "INTEGER NOT NULL DEFAULT 0");
  ensureColumn(db, "relay_cinema_managers", "controller_recipient", "TEXT");
  ensureColumn(
    db,
    "relay_agents_openai",
    "wire_api",
    "TEXT NOT NULL DEFAULT 'chat_completions'",
  );
  ensureColumn(db, "relay_tool_projects", "status", "TEXT NOT NULL DEFAULT 'active'");
  ensureColumn(
    db,
    "relay_tool_generation_jobs",
    "last_state_revision",
    "INTEGER NOT NULL DEFAULT 0",
  );
  ensureColumn(db, "relay_results", "claim_id", "TEXT");
  ensureColumn(db, "relay_results", "payload_sha256", "TEXT");
  ensureColumn(db, "relay_results", "worker_chat_id", "TEXT");
  ensureColumn(db, "relay_results", "runner_id", "TEXT");
  ensureColumn(db, "relay_patch_results", "claim_id", "TEXT");
  ensureColumn(db, "relay_patch_results", "payload_sha256", "TEXT");
  ensureColumn(db, "relay_files", "message_id", "TEXT");
  ensureColumn(db, "relay_files", "claim_id", "TEXT");
  db.exec(`
    DROP INDEX IF EXISTS idx_relay_files_binding;
    DROP INDEX IF EXISTS idx_relay_files_binding_uniq;
    CREATE UNIQUE INDEX IF NOT EXISTS idx_relay_files_binding_file_uniq
      ON relay_files(owner_id, recipient, message_id, claim_id, filename, sha256)
      WHERE message_id IS NOT NULL AND claim_id IS NOT NULL AND recipient IS NOT NULL;
  `);

  migrateLegacyColumnsAndJson(db);
}

function renameJsonKeysDeep(
  value: unknown,
  keyMap: Record<string, string>,
  dropKeys?: Set<string>,
): { value: unknown; changed: boolean } {
  if (Array.isArray(value)) {
    let changed = false;
    const nextArr = value.map((item) => {
      const res = renameJsonKeysDeep(item, keyMap, dropKeys);
      if (res.changed) changed = true;
      return res.value;
    });
    return { value: changed ? nextArr : value, changed };
  }

  if (value !== null && typeof value === "object") {
    const obj = value as Record<string, unknown>;
    let changed = false;
    const nextObj: Record<string, unknown> = {};

    for (const [k, v] of Object.entries(obj)) {
      if (dropKeys?.has(k)) {
        changed = true;
        continue;
      }
      const child = renameJsonKeysDeep(v, keyMap, dropKeys);
      if (child.changed) changed = true;

      const mappedKey = keyMap[k] ?? k;
      if (mappedKey !== k) {
        changed = true;
        if (!(mappedKey in nextObj) && !(mappedKey in obj)) {
          nextObj[mappedKey] = child.value;
        }
      } else {
        nextObj[k] = child.value;
      }
    }

    return { value: changed ? nextObj : value, changed };
  }

  return { value, changed: false };
}

function migrateLegacyColumnsAndJson(db: Database.Database): void {
  // 1. Rebuild relay_muses without dropbox_root, preserving rows, indexes, and triggers.
  const musesCols = db
    .prepare("PRAGMA table_info(relay_muses)")
    .all() as Array<{ name: string }>;
  if (musesCols.some((c) => c.name === "dropbox_root")) {
    const existingSet = new Set(musesCols.map((c) => c.name));
    const targetCols = [
      "id",
      "owner_id",
      "recipient",
      "name",
      "token_hash",
      "created_at",
      "last_claim_at",
      "setup_done",
      "first_connected_at",
      "last_result_at",
      "token_rotated_at",
      "email_owner",
      "cap_chat",
      "cap_image",
      "cap_video",
      "relay_version",
      "patch_seq",
      "relay_features",
      "relay_code_sha256",
      "version_checked_at",
      "patch_token_hash",
    ];
    const selectExprs = targetCols.map((col) =>
      existingSet.has(col) ? col : "NULL",
    );

    db.transaction(() => {
      db.exec(`
        CREATE TABLE relay_muses_new (
          id TEXT PRIMARY KEY,
          owner_id TEXT NOT NULL,
          recipient TEXT NOT NULL UNIQUE,
          name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 64),
          token_hash TEXT CHECK (
            token_hash IS NULL OR (length(token_hash) = 64 AND token_hash NOT GLOB '*[^0-9a-f]*')
          ),
          created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
          last_claim_at TEXT,
          setup_done INTEGER NOT NULL DEFAULT 0 CHECK (setup_done IN (0, 1)),
          first_connected_at TEXT,
          last_result_at TEXT,
          token_rotated_at TEXT,
          email_owner TEXT,
          cap_chat INTEGER NOT NULL DEFAULT 1 CHECK (cap_chat IN (0, 1)),
          cap_image INTEGER NOT NULL DEFAULT 1 CHECK (cap_image IN (0, 1)),
          cap_video INTEGER NOT NULL DEFAULT 1 CHECK (cap_video IN (0, 1)),
          relay_version TEXT,
          patch_seq INTEGER,
          relay_features TEXT,
          relay_code_sha256 TEXT,
          version_checked_at TEXT,
          patch_token_hash TEXT CHECK (
            patch_token_hash IS NULL OR (length(patch_token_hash) = 64 AND patch_token_hash NOT GLOB '*[^0-9a-f]*')
          )
        );
        INSERT INTO relay_muses_new (${targetCols.join(", ")})
        SELECT ${selectExprs.join(", ")} FROM relay_muses;
        DROP TABLE relay_muses;
        ALTER TABLE relay_muses_new RENAME TO relay_muses;
        CREATE UNIQUE INDEX IF NOT EXISTS relay_muses_token_hash_key
          ON relay_muses(token_hash)
          WHERE token_hash IS NOT NULL;
        CREATE UNIQUE INDEX IF NOT EXISTS relay_muses_patch_token_hash_key
          ON relay_muses(patch_token_hash)
          WHERE patch_token_hash IS NOT NULL;
        CREATE INDEX IF NOT EXISTS idx_relay_muses_owner
          ON relay_muses(owner_id, created_at);
        CREATE TRIGGER IF NOT EXISTS trg_relay_muses_connection_state_insert
        AFTER INSERT ON relay_muses
        FOR EACH ROW
        WHEN NEW.last_claim_at IS NOT NULL AND (NEW.setup_done = 0 OR NEW.first_connected_at IS NULL)
        BEGIN
          UPDATE relay_muses
          SET setup_done = 1,
              first_connected_at = COALESCE(first_connected_at, NEW.last_claim_at)
          WHERE id = NEW.id;
        END;
        CREATE TRIGGER IF NOT EXISTS trg_relay_muses_connection_state_update
        AFTER UPDATE OF last_claim_at ON relay_muses
        FOR EACH ROW
        WHEN NEW.last_claim_at IS NOT NULL AND (NEW.setup_done = 0 OR NEW.first_connected_at IS NULL)
        BEGIN
          UPDATE relay_muses
          SET setup_done = 1,
              first_connected_at = COALESCE(first_connected_at, NEW.last_claim_at)
          WHERE id = NEW.id;
        END;
      `);
    })();
  }

  // 2. Rename relay_openai_messages.dropbox_paths -> file_paths.
  const openaiCols = db
    .prepare("PRAGMA table_info(relay_openai_messages)")
    .all() as Array<{ name: string }>;
  if (
    openaiCols.some((c) => c.name === "dropbox_paths") &&
    !openaiCols.some((c) => c.name === "file_paths")
  ) {
    db.exec(
      "ALTER TABLE relay_openai_messages RENAME COLUMN dropbox_paths TO file_paths",
    );
  }

  // 3. Idempotent JSON key & rules migration pass on existing rows.
  db.transaction(() => {
    const resultRows = db
      .prepare(
        "SELECT id, output FROM relay_results WHERE output LIKE '%dropbox_paths%'",
      )
      .all() as Array<{ id: string; output: string }>;
    if (resultRows.length > 0) {
      const updResult = db.prepare(
        "UPDATE relay_results SET output = ? WHERE id = ?",
      );
      for (const row of resultRows) {
        try {
          const parsed = JSON.parse(row.output) as unknown;
          const migrated = renameJsonKeysDeep(parsed, {
            dropbox_paths: "file_paths",
          });
          if (migrated.changed) {
            updResult.run(JSON.stringify(migrated.value), row.id);
          }
        } catch {
          // leave malformed JSON untouched
        }
      }
    }

    const msgRows = db
      .prepare(
        "SELECT id, params FROM relay_messages WHERE params LIKE '%reference_dropbox_paths%' OR params LIKE '%reference_storage_paths%'",
      )
      .all() as Array<{ id: string; params: string }>;
    if (msgRows.length > 0) {
      const updMsg = db.prepare(
        "UPDATE relay_messages SET params = ? WHERE id = ?",
      );
      const dropSet = new Set(["reference_storage_paths"]);
      for (const row of msgRows) {
        try {
          const parsed = JSON.parse(row.params) as unknown;
          const migrated = renameJsonKeysDeep(
            parsed,
            { reference_dropbox_paths: "reference_file_paths" },
            dropSet,
          );
          if (migrated.changed) {
            updMsg.run(JSON.stringify(migrated.value), row.id);
          }
        } catch {
          // leave malformed JSON untouched
        }
      }
    }

    const toolKeyMap = {
      dropbox_path: "file_path",
      dropbox_paths: "file_paths",
      reference_dropbox_paths: "reference_file_paths",
    };

    const projectRows = db
      .prepare(
        "SELECT id, state_json FROM relay_tool_projects WHERE state_json LIKE '%dropbox_path%'",
      )
      .all() as Array<{ id: string; state_json: string }>;
    if (projectRows.length > 0) {
      const updProject = db.prepare(
        "UPDATE relay_tool_projects SET state_json = ? WHERE id = ?",
      );
      for (const row of projectRows) {
        try {
          const parsed = JSON.parse(row.state_json) as unknown;
          const migrated = renameJsonKeysDeep(parsed, toolKeyMap);
          if (migrated.changed) {
            updProject.run(JSON.stringify(migrated.value), row.id);
          }
        } catch {
          // leave malformed JSON untouched
        }
      }
    }

    const genJobRows = db
      .prepare(
        "SELECT id, results_json FROM relay_tool_generation_jobs WHERE results_json LIKE '%dropbox_path%'",
      )
      .all() as Array<{ id: string; results_json: string }>;
    if (genJobRows.length > 0) {
      const updGenJob = db.prepare(
        "UPDATE relay_tool_generation_jobs SET results_json = ? WHERE id = ?",
      );
      for (const row of genJobRows) {
        try {
          const parsed = JSON.parse(row.results_json) as unknown;
          const migrated = renameJsonKeysDeep(parsed, toolKeyMap);
          if (migrated.changed) {
            updGenJob.run(JSON.stringify(migrated.value), row.id);
          }
        } catch {
          // leave malformed JSON untouched
        }
      }
    }

    const groupRows = db
      .prepare(
        "SELECT id, rules FROM relay_groups WHERE rules IS NOT NULL AND (rules LIKE '%dropbox%' OR rules LIKE '%Dropbox%')",
      )
      .all() as Array<{ id: string; rules: string }>;
    if (groupRows.length > 0) {
      const updGroup = db.prepare(
        "UPDATE relay_groups SET rules = ? WHERE id = ?",
      );
      for (const row of groupRows) {
        const nextRules = row.rules
          .replace(/gửi Dropbox path\./g, "gửi Gateway path (gw://).")
          .replace(
            /- reference_dropbox_paths trong claim nhóm là tài nguyên agent khác chuyển cho bạn qua cầu relay, file nằm trong Dropbox của bạn, tải trực tiếp\./g,
            "- reference_file_paths trong claim nhóm là tài nguyên agent khác chuyển cho bạn qua cầu relay (dạng gw://), tải trực tiếp qua Gateway hoặc reference_signed_urls.",
          )
          .replace(/reference_dropbox_paths/g, "reference_file_paths")
          .replace(/Dropbox/g, "Gateway");
        if (nextRules !== row.rules) {
          updGroup.run(nextRules, row.id);
        }
      }
    }
  })();

  db.exec(`
    -- ---- Agent Office 3D tables (3) ---------------------------------------

    CREATE TABLE IF NOT EXISTS office_rooms (
      project_id TEXT PRIMARY KEY REFERENCES relay_tool_projects(id) ON DELETE CASCADE,
      owner_id TEXT NOT NULL,
      room_title TEXT NOT NULL,
      conversation_id TEXT,
      briefing_active INTEGER NOT NULL DEFAULT 0,
      sound_enabled INTEGER NOT NULL DEFAULT 1,
      approved_docs_count INTEGER NOT NULL DEFAULT 0,
      zones_json TEXT NOT NULL DEFAULT '[]',
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS office_members (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES relay_tool_projects(id) ON DELETE CASCADE,
      owner_id TEXT NOT NULL,
      member_kind TEXT NOT NULL CHECK (member_kind IN ('muse','openai','human')),
      member_ref TEXT NOT NULL DEFAULT '',
      display_name TEXT NOT NULL,
      login_handle TEXT NOT NULL DEFAULT '',
      role_label TEXT NOT NULL DEFAULT '',
      zone_id TEXT NOT NULL DEFAULT 'workroom',
      avatar_color TEXT NOT NULL DEFAULT '#38bdf8',
      desk_slot INTEGER NOT NULL DEFAULT 0,
      bunk_slot INTEGER NOT NULL DEFAULT 0,
      mood_state TEXT NOT NULL DEFAULT 'neutral',
      mood_until TEXT,
      is_active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_office_members_project
      ON office_members(project_id, owner_id);

    CREATE TABLE IF NOT EXISTS office_tasks (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES relay_tool_projects(id) ON DELETE CASCADE,
      owner_id TEXT NOT NULL,
      title TEXT NOT NULL,
      task_type TEXT NOT NULL DEFAULT 'general',
      urgent INTEGER NOT NULL DEFAULT 0,
      assigner_name TEXT NOT NULL DEFAULT 'Owner',
      assignee_member_id TEXT NOT NULL REFERENCES office_members(id) ON DELETE CASCADE,
      total_count INTEGER NOT NULL DEFAULT 1,
      done_count INTEGER NOT NULL DEFAULT 0,
      source_ref TEXT NOT NULL DEFAULT '',
      dest_ref TEXT NOT NULL DEFAULT '',
      deadline_at TEXT,
      completion_rule TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'working',
      review_note TEXT NOT NULL DEFAULT '',
      linked_message_id TEXT,
      last_reminded_at TEXT,
      read_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_office_tasks_project
      ON office_tasks(project_id, owner_id, status);
    CREATE INDEX IF NOT EXISTS idx_office_tasks_linked_msg
      ON office_tasks(linked_message_id);
  `);
}
