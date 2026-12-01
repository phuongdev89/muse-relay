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
 * Initializes all 22 SQLite tables (6 existing local tables, 14 relay tables
 * translated from Postgres, and 2 local owner auth tables), triggers, indexes,
 * and idempotent column migrations.
 */
export function initSchema(db: Database.Database): void {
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
      rr_cursors_json TEXT NOT NULL DEFAULT '{"image":0,"video":0,"chat":0}',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_relay_tool_projects_owner_tool
      ON relay_tool_projects(owner_id, tool_id, updated_at DESC);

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

    -- ---- Migrated Relay tables (14) ---------------------------------------

    CREATE TABLE IF NOT EXISTS relay_muses (
      id TEXT PRIMARY KEY,
      owner_id TEXT NOT NULL,
      recipient TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 64),
      token_hash TEXT CHECK (
        token_hash IS NULL OR (length(token_hash) = 64 AND token_hash NOT GLOB '*[^0-9a-f]*')
      ),
      dropbox_root TEXT NOT NULL CHECK (
        dropbox_root LIKE '/%'
        AND substr(dropbox_root, -1, 1) = '/'
        AND length(dropbox_root) <= 256
        AND instr(dropbox_root, '..') = 0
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
      output TEXT NOT NULL DEFAULT '{"dropbox_paths":[],"notes":null}',
      error TEXT,
      claim_id TEXT,
      payload_sha256 TEXT,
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
      dropbox_paths TEXT NOT NULL DEFAULT '[]',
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
    CREATE INDEX IF NOT EXISTS idx_relay_files_recipient
      ON relay_files(recipient, created_at DESC);
  `);

  ensureColumn(db, "relay_tool_projects", "state_revision", "INTEGER NOT NULL DEFAULT 0");
  ensureColumn(
    db,
    "relay_tool_generation_jobs",
    "last_state_revision",
    "INTEGER NOT NULL DEFAULT 0",
  );
  ensureColumn(db, "relay_results", "claim_id", "TEXT");
  ensureColumn(db, "relay_results", "payload_sha256", "TEXT");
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
}
