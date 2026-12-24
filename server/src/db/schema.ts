import { migrateMuse4aiProjectAgents } from "./muse4aiProjectAgents.js";
import { migrateDeskProduction } from "./deskProduction.js";
import { backfillDeskVideoRetries } from "./deskVideoRetry.js";
import { initMuse4aiPrivateSchema } from "./muse4aiPrivate.js";
import { migrateMuse4aiRooms } from "./muse4aiRooms.js";
import { migrateMuse4aiDirect } from "./muse4aiDirect.js";
import { migrateMuse4aiStudioRoster } from "./muse4aiStudio.js";
import { migrateMuse4aiSettings } from "./muse4aiSettings.js";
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
      desk_agent_name TEXT,
      desk_agent_model TEXT,
      desk_credential_id TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_relay_tool_projects_owner_tool
      ON relay_tool_projects(owner_id, tool_id, updated_at DESC);

    CREATE TABLE IF NOT EXISTS relay_tool_media_objectives (
      project_id TEXT NOT NULL REFERENCES relay_tool_projects(id) ON DELETE CASCADE,
      media_key TEXT NOT NULL,
      description TEXT NOT NULL,
      prompt_sha1 TEXT,
      PRIMARY KEY (project_id, media_key)
    );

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

    CREATE TABLE IF NOT EXISTS relay_cinema_jobs (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES relay_tool_projects(id) ON DELETE CASCADE,
      owner_id TEXT NOT NULL,
      scene_id TEXT,
      target_key TEXT NOT NULL,
      metadata_json TEXT NOT NULL,
      qa_status TEXT,
      qa_reason TEXT,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_relay_cinema_jobs_project
      ON relay_cinema_jobs(project_id, owner_id, created_at);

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
      role TEXT NOT NULL DEFAULT 'admin' CHECK (role IN ('admin', 'user')),
      disabled INTEGER NOT NULL DEFAULT 0 CHECK (disabled IN (0, 1)),
      workspace_owner_id TEXT REFERENCES owner_users(id) ON DELETE RESTRICT,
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

    CREATE TABLE IF NOT EXISTS relay_desk_credentials (
      id TEXT PRIMARY KEY,
      owner_id TEXT NOT NULL,
      issued_by TEXT NOT NULL REFERENCES owner_users(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      token_hash TEXT NOT NULL UNIQUE,
      can_create_projects INTEGER NOT NULL CHECK (can_create_projects IN (0, 1)),
      created_at TEXT NOT NULL,
      revoked_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_desk_credentials_owner ON relay_desk_credentials(owner_id, created_at);

    CREATE TABLE IF NOT EXISTS relay_desk_project_grants (
      credential_id TEXT NOT NULL REFERENCES relay_desk_credentials(id) ON DELETE CASCADE,
      project_id TEXT NOT NULL REFERENCES relay_tool_projects(id) ON DELETE CASCADE,
      scope TEXT NOT NULL CHECK (scope IN ('read', 'write')),
      PRIMARY KEY (credential_id, project_id)
    );

    CREATE TABLE IF NOT EXISTS relay_desk_idempotency (
      credential_id TEXT NOT NULL REFERENCES relay_desk_credentials(id) ON DELETE CASCADE,
      operation TEXT NOT NULL,
      project_key TEXT NOT NULL,
      request_key TEXT NOT NULL,
      fingerprint TEXT NOT NULL,
      status INTEGER NOT NULL,
      response_json TEXT NOT NULL,
      PRIMARY KEY (credential_id, operation, project_key, request_key)
    );

    CREATE TABLE IF NOT EXISTS relay_desk_audit (
      id INTEGER PRIMARY KEY,
      owner_id TEXT NOT NULL,
      principal_id TEXT NOT NULL,
      operation TEXT NOT NULL,
      project_id TEXT,
      resource_id TEXT,
      created_at TEXT NOT NULL
    );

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
      ),
      last_qa_score REAL,
      last_qa_at TEXT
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

    CREATE TABLE IF NOT EXISTS relay_group_dispatch_keys (
      owner_id TEXT NOT NULL,
      group_id TEXT NOT NULL,
      dispatch_key TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
      PRIMARY KEY (owner_id, group_id, dispatch_key)
    );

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
      fanout_dispatched_at TEXT,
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
      claim_ttl_minutes INTEGER CHECK (claim_ttl_minutes IS NULL OR claim_ttl_minutes BETWEEN 1 AND 1440),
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

    CREATE TABLE IF NOT EXISTS relay_desk_assets (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES relay_tool_projects(id) ON DELETE CASCADE,
      file_id TEXT NOT NULL REFERENCES relay_files(id) ON DELETE CASCADE,
      scene_id TEXT,
      kind TEXT NOT NULL CHECK (kind IN ('reference', 'export', 'output')),
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_relay_desk_assets_project ON relay_desk_assets(project_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_relay_desk_assets_file ON relay_desk_assets(file_id);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_relay_desk_output
      ON relay_desk_assets(project_id, file_id, scene_id) WHERE kind = 'output';

    CREATE TABLE IF NOT EXISTS relay_desk_project_groups (
      project_id TEXT NOT NULL REFERENCES relay_tool_projects(id) ON DELETE CASCADE,
      group_id TEXT PRIMARY KEY REFERENCES relay_groups(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_relay_desk_project_groups_project
      ON relay_desk_project_groups(project_id);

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

    CREATE TABLE IF NOT EXISTS relay_project_agent_exclusions (
      project_id TEXT NOT NULL,
      recipient TEXT NOT NULL,
      failed_content_hashes_json TEXT NOT NULL DEFAULT '[]',
      consecutive_blocked INTEGER NOT NULL DEFAULT 0 CHECK (consecutive_blocked IN (0, 1)),
      last_failed_at_ms INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (project_id, recipient)
    );

    CREATE TABLE IF NOT EXISTS relay_timeline_embed_notes (
      project_id TEXT PRIMARY KEY REFERENCES relay_tool_projects(id) ON DELETE CASCADE,
      note TEXT NOT NULL DEFAULT '',
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS relay_timeline_shares (
      code TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES relay_tool_projects(id) ON DELETE CASCADE,
      owner_id TEXT NOT NULL,
      project_name TEXT NOT NULL,
      clips_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL
    );
  `);
  ensureColumn(
    db,
    "relay_project_agent_exclusions",
    "last_failed_at_ms",
    "INTEGER NOT NULL DEFAULT 0",
  );

  // Existing owner accounts retain administration and their existing workspace.
  ensureColumn(db, "owner_users", "role", "TEXT NOT NULL DEFAULT 'admin' CHECK (role IN ('admin', 'user'))");
  ensureColumn(db, "owner_users", "disabled", "INTEGER NOT NULL DEFAULT 0 CHECK (disabled IN (0, 1))");
  ensureColumn(db, "owner_users", "workspace_owner_id", "TEXT REFERENCES owner_users(id) ON DELETE RESTRICT");
  ensureColumn(db, "relay_agents_openai", "modality", "TEXT NOT NULL DEFAULT 'chat' CHECK (modality IN ('chat','image'))");
  ensureColumn(db, "relay_agents_openai", "image_config_json", "TEXT");
  ensureColumn(db, "relay_agents_openai", "archived_at", "TEXT");
  ensureColumn(db, "relay_conversations", "image_membership_revision", "INTEGER NOT NULL DEFAULT 0");
  ensureColumn(db, "relay_conversations", "title_customized", "INTEGER NOT NULL DEFAULT 0");
  ensureColumn(db, "relay_openai_messages", "execution_kind", "TEXT NOT NULL DEFAULT 'chat' CHECK (execution_kind IN ('chat','image'))");
  ensureColumn(db, "relay_openai_messages", "image_job_id", "TEXT");
  db.exec(`
    CREATE TABLE IF NOT EXISTS relay_image_jobs (
      id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, actor_id TEXT NOT NULL,
      conversation_id TEXT REFERENCES relay_conversations(id) ON DELETE CASCADE,
      agent_id TEXT NOT NULL, client_request_id TEXT NOT NULL, request_hash TEXT NOT NULL,
      owner_message_id TEXT, result_message_id TEXT UNIQUE,
      operation TEXT NOT NULL CHECK(operation IN ('generate','edit')), prompt TEXT NOT NULL,
      input_json TEXT NOT NULL DEFAULT '[]', options_json TEXT NOT NULL DEFAULT '{}',
      snapshot_json TEXT NOT NULL DEFAULT '{}',
      status TEXT NOT NULL CHECK(status IN ('queued','running','persisting','succeeded','failed','cancelled','unknown')),
      stage TEXT NOT NULL, upstream_started_at TEXT, provider_request_id TEXT,
      output_json TEXT NOT NULL DEFAULT '[]', error_code TEXT, error_message TEXT,
      created_at TEXT NOT NULL, started_at TEXT, completed_at TEXT, updated_at TEXT NOT NULL,
      UNIQUE(owner_id,client_request_id)
    );
    CREATE INDEX IF NOT EXISTS image_jobs_conversation ON relay_image_jobs(owner_id,conversation_id,created_at,id);
    CREATE INDEX IF NOT EXISTS image_jobs_queue ON relay_image_jobs(status,created_at);
  `);
  db.exec("CREATE INDEX IF NOT EXISTS idx_owner_users_workspace ON owner_users(workspace_owner_id)");

  migrateDeskProduction(db);
  ensureColumn(db, "relay_tool_projects", "desk_storyboard_revision", "INTEGER NOT NULL DEFAULT 0");
  ensureColumn(db, "relay_tool_projects", "desk_agent_name", "TEXT");
  ensureColumn(db, "relay_tool_projects", "desk_agent_model", "TEXT");
  ensureColumn(db, "relay_tool_projects", "desk_credential_id", "TEXT");
  ensureColumn(db, "relay_tool_media_objectives", "prompt_sha1", "TEXT");
  ensureColumn(db, "relay_desk_credentials", "token_secret", "TEXT");
  ensureColumn(db, "relay_tool_projects", "orchestrator", "TEXT NOT NULL DEFAULT 'cinema_manager' CHECK (orchestrator IN ('cinema_manager', 'desk'))");
  ensureColumn(db, "relay_tool_generation_jobs", "desk_launch_json", "TEXT");
  ensureColumn(db, "relay_tool_generation_jobs", "scene_id", "TEXT");
  ensureColumn(db, "relay_tool_generation_jobs", "result_asset_ids_json", "TEXT NOT NULL DEFAULT '[]'");
  ensureColumn(db, "relay_tool_generation_jobs", "cancel_requested_at", "TEXT");
  ensureColumn(db, "relay_tool_projects", "state_revision", "INTEGER NOT NULL DEFAULT 0");
  ensureColumn(db, "relay_cinema_managers", "controller_recipient", "TEXT");
  ensureColumn(db, "relay_cinema_managers", "secondary_openai_agent_id", "TEXT");
  ensureColumn(db, "relay_cinema_managers", "secondary_controller_recipient", "TEXT");
  // Idempotent handoff invariant: Desk-orchestrated projects never retain an enabled or running Cinema Manager.
  db.prepare(`
    UPDATE relay_cinema_managers
    SET enabled = 0,
        status = CASE WHEN status = 'running' THEN 'paused' ELSE status END
    WHERE project_id IN (SELECT id FROM relay_tool_projects WHERE orchestrator = 'desk')
      AND (enabled != 0 OR status = 'running')
  `).run();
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
    CREATE TABLE IF NOT EXISTS relay_conversation_files (
      conversation_id TEXT NOT NULL REFERENCES relay_conversations(id) ON DELETE CASCADE,
      file_id TEXT NOT NULL REFERENCES relay_files(id) ON DELETE CASCADE,
      owner_id TEXT NOT NULL,
      first_seen_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
      last_seen_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
      PRIMARY KEY (conversation_id, file_id)
    );
    CREATE INDEX IF NOT EXISTS idx_relay_conversation_files_file
      ON relay_conversation_files(file_id);
    CREATE INDEX IF NOT EXISTS idx_relay_conversation_files_owner_file
      ON relay_conversation_files(owner_id, file_id);

    CREATE INDEX IF NOT EXISTS idx_relay_cinema_managers_conv
      ON relay_cinema_managers(conversation_id);
    CREATE INDEX IF NOT EXISTS idx_relay_cinema_managers_group
      ON relay_cinema_managers(group_id);
    CREATE INDEX IF NOT EXISTS idx_relay_openai_messages_owner
      ON relay_openai_messages(owner_id);
    CREATE INDEX IF NOT EXISTS idx_relay_tool_gen_jobs_owner
      ON relay_tool_generation_jobs(owner_id);
    CREATE INDEX IF NOT EXISTS idx_relay_files_message
      ON relay_files(message_id)
      WHERE message_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_relay_files_thread
      ON relay_files(thread_id)
      WHERE thread_id IS NOT NULL;

    DROP INDEX IF EXISTS idx_relay_files_binding;
    DROP INDEX IF EXISTS idx_relay_files_binding_uniq;
    CREATE UNIQUE INDEX IF NOT EXISTS idx_relay_files_binding_file_uniq
      ON relay_files(owner_id, recipient, message_id, claim_id, filename, sha256)
      WHERE message_id IS NOT NULL AND claim_id IS NOT NULL AND recipient IS NOT NULL;
  `);

  migrateLegacyColumnsAndJson(db);

  ensureColumn(
    db,
    "relay_muses",
    "gen_image_count",
    "INTEGER NOT NULL DEFAULT 0 CHECK (gen_image_count >= 0)",
  );
  ensureColumn(
    db,
    "relay_muses",
    "gen_video_count",
    "INTEGER NOT NULL DEFAULT 0 CHECK (gen_video_count >= 0)",
  );
  ensureColumn(
    db,
    "relay_muses",
    "gen_counter_epoch",
    "INTEGER NOT NULL DEFAULT 0 CHECK (gen_counter_epoch >= 0)",
  );
  ensureColumn(db, "relay_muses", "gen_counter_reset_at", "TEXT");
  ensureColumn(db, "relay_muses", "last_muse_id", "TEXT");
  ensureColumn(db, "relay_messages", "claim_muse_id", "TEXT");
  ensureColumn(db, "relay_results", "muse_id", "TEXT");
  ensureColumn(db, "relay_files", "muse_id", "TEXT");

  db.exec(`
    CREATE TABLE IF NOT EXISTS relay_message_progress (
      id TEXT PRIMARY KEY,
      message_id TEXT NOT NULL REFERENCES relay_messages(id) ON DELETE CASCADE,
      claim_id TEXT NOT NULL,
      owner_id TEXT NOT NULL,
      recipient TEXT NOT NULL,
      seq INTEGER NOT NULL CHECK (seq >= 1),
      output TEXT NOT NULL DEFAULT '{"file_paths":[],"notes":null,"text":null}',
      need_extend_lease INTEGER NOT NULL DEFAULT 0 CHECK (need_extend_lease IN (0, 1)),
      payload_sha256 TEXT NOT NULL,
      muse_id TEXT,
      worker_chat_id TEXT,
      runner_id TEXT,
      claim_expires_at TEXT,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
      UNIQUE (message_id, claim_id, seq)
    );
    CREATE INDEX IF NOT EXISTS idx_relay_message_progress_msg_seq
      ON relay_message_progress(message_id, seq ASC, created_at ASC);

    CREATE TABLE IF NOT EXISTS relay_muse_notifications (
      id TEXT PRIMARY KEY,
      owner_id TEXT NOT NULL,
      recipient TEXT NOT NULL,
      thread_id TEXT,
      kind TEXT NOT NULL CHECK (kind IN ('notify', 'error_report', 'question')),
      text TEXT NOT NULL,
      dedup_key TEXT NOT NULL,
      muse_id TEXT,
      worker_chat_id TEXT,
      runner_id TEXT,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
      created_at_ms INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_relay_muse_notifications_dedup
      ON relay_muse_notifications(owner_id, recipient, dedup_key, created_at_ms DESC);
    CREATE INDEX IF NOT EXISTS idx_relay_muse_notifications_thread
      ON relay_muse_notifications(owner_id, recipient, thread_id, created_at DESC);
  `);

  db.exec(`
    CREATE TABLE IF NOT EXISTS relay_agent_generation_attempts (
      message_id TEXT NOT NULL,
      claim_id TEXT NOT NULL,
      owner_id TEXT NOT NULL,
      recipient TEXT NOT NULL,
      media_type TEXT NOT NULL CHECK (media_type IN ('image', 'video')),
      counter_epoch INTEGER NOT NULL DEFAULT 0,
      counted INTEGER NOT NULL DEFAULT 0 CHECK (counted IN (0, 1)),
      outcome TEXT NOT NULL CHECK (outcome IN ('claimed', 'done', 'timeout', 'agent_failed', 'cancelled', 'system_failed', 'excluded')),
      terminal_payload_sha256 TEXT,
      claimed_at TEXT NOT NULL,
      resolved_at TEXT,
      PRIMARY KEY (message_id, claim_id, media_type)
    );
    CREATE INDEX IF NOT EXISTS idx_relay_gen_attempts_owner_rec
      ON relay_agent_generation_attempts(owner_id, recipient, counter_epoch);

    CREATE TABLE IF NOT EXISTS relay_project_dispatch_logs (
      dispatch_key TEXT NOT NULL,
      conversation_id TEXT NOT NULL REFERENCES relay_conversations(id) ON DELETE CASCADE,
      owner_id TEXT NOT NULL,
      openai_message_id TEXT NOT NULL REFERENCES relay_openai_messages(id) ON DELETE CASCADE,
      target_label TEXT NOT NULL,
      assignees_json TEXT NOT NULL DEFAULT '[]',
      job_ids_json TEXT NOT NULL DEFAULT '[]',
      updated_at TEXT NOT NULL,
      PRIMARY KEY (conversation_id, dispatch_key)
    );
    CREATE INDEX IF NOT EXISTS idx_relay_project_dispatch_logs_oai_msg
      ON relay_project_dispatch_logs(openai_message_id);

    CREATE TABLE IF NOT EXISTS relay_openai_conversations (
      id TEXT PRIMARY KEY,
      owner_id TEXT NOT NULL,
      key_id TEXT NOT NULL,
      connection_id TEXT NOT NULL,
      account_id TEXT NOT NULL,
      account_alias TEXT NOT NULL,
      m4a_conversation_id TEXT NOT NULL,
      active_job_id TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_relay_oai_conv_key
      ON relay_openai_conversations(owner_id, key_id, id);

    CREATE TABLE IF NOT EXISTS relay_openai_media_jobs (
      id TEXT PRIMARY KEY,
      owner_id TEXT NOT NULL,
      key_id TEXT NOT NULL,
      connection_id TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('video')),
      status TEXT NOT NULL CHECK (status IN ('queued', 'in_progress', 'completed', 'failed')),
      model TEXT,
      prompt TEXT NOT NULL,
      seconds INTEGER NOT NULL,
      size TEXT NOT NULL,
      account_id TEXT,
      account_alias TEXT,
      m4a_job_id TEXT,
      excluded_accounts_json TEXT NOT NULL DEFAULT '[]',
      attempt INTEGER NOT NULL DEFAULT 0,
      error_code TEXT,
      error_message TEXT,
      created_at INTEGER NOT NULL,
      completed_at INTEGER,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_relay_oai_media_key
      ON relay_openai_media_jobs(owner_id, key_id, id);
    CREATE INDEX IF NOT EXISTS idx_relay_oai_media_active
      ON relay_openai_media_jobs(owner_id, status);

    CREATE TABLE IF NOT EXISTS relay_openai_assets (
      id TEXT PRIMARY KEY,
      owner_id TEXT NOT NULL,
      key_id TEXT NOT NULL,
      connection_id TEXT NOT NULL,
      media_job_id TEXT,
      m4a_asset_id TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('image', 'video')),
      mime TEXT NOT NULL,
      filename TEXT,
      bytes INTEGER,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_relay_oai_assets_key
      ON relay_openai_assets(owner_id, key_id, id);
    CREATE INDEX IF NOT EXISTS idx_relay_oai_assets_job
      ON relay_openai_assets(media_job_id);

    CREATE TABLE IF NOT EXISTS relay_openai_idempotency (
      key_id TEXT NOT NULL,
      endpoint TEXT NOT NULL,
      idempotency_key TEXT NOT NULL,
      request_hash TEXT NOT NULL,
      status INTEGER NOT NULL,
      response_json TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (key_id, endpoint, idempotency_key)
    );
  `);
  migrateGenerationAttemptsTable(db);
  db.exec(`
    UPDATE relay_projects AS project
    SET name = 'Start-End Frames'
    WHERE project.name = 'CinemaFlow' AND project.description = ''
      AND EXISTS (
        SELECT 1 FROM relay_conversations AS conversation
        JOIN relay_cinema_managers AS manager ON manager.conversation_id = conversation.id
          AND manager.owner_id = conversation.owner_id
        WHERE conversation.project_id = project.id AND conversation.owner_id = project.owner_id
      );
  `);
  initMuse4aiPrivateSchema(db);
  migrateMuse4aiRooms(db);
  migrateMuse4aiSettings(db);
  migrateMuse4aiDirect(db);
  migrateMuse4aiStudioRoster(db);
  migrateMuse4aiProjectAgents(db);
  backfillConversationFiles(db);
  backfillMixedConversationModes(db);
  backfillDeskVideoRetries(db);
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
      "last_qa_score",
      "last_qa_at",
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
          ),
          last_qa_score REAL,
          last_qa_at TEXT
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
  } else {
    const existingSet = new Set(musesCols.map((c) => c.name));
    if (!existingSet.has("last_qa_score")) {
      db.exec("ALTER TABLE relay_muses ADD COLUMN last_qa_score REAL");
    }
    if (!existingSet.has("last_qa_at")) {
      db.exec("ALTER TABLE relay_muses ADD COLUMN last_qa_at TEXT");
    }
  }
  ensureColumn(db, "relay_migrations", "claim_ttl_minutes", "INTEGER");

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
  if (!openaiCols.some((c) => c.name === "fanout_dispatched_at")) {
    db.exec(
      "ALTER TABLE relay_openai_messages ADD COLUMN fanout_dispatched_at TEXT",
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

    const legacyTagRule =
      "- Muốn agent khác tiếp nối, phải tag chính xác @Tên agent đó trong output.text.";
    const strictTagRule =
      "- Muốn agent khác tiếp nối, BẮT BUỘC dùng đúng tên đầy đủ @Tên trong roster ở trên trong output.text (không tự rút gọn @Tên). Nếu Owner dùng tên viết tắt, chỉ suy ra tên đầy đủ khi tên viết tắt đó khớp DUY NHẤT một thành viên trong roster; nếu mơ hồ hoặc khớp nhiều thành viên thì không đoán mà hỏi lại Owner.";
    const strictTagGroupRows = db
      .prepare(
        "SELECT id, rules FROM relay_groups WHERE rules IS NOT NULL AND rules LIKE ?",
      )
      .all(`%${legacyTagRule}%`) as Array<{ id: string; rules: string }>;
    if (strictTagGroupRows.length > 0) {
      const updGroupTag = db.prepare(
        "UPDATE relay_groups SET rules = ? WHERE id = ?",
      );
      for (const row of strictTagGroupRows) {
        const nextRules = row.rules.replaceAll(legacyTagRule, strictTagRule);
        if (nextRules !== row.rules) {
          updGroupTag.run(nextRules, row.id);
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

    -- ---- KOC Library tables (2) -------------------------------------------

    CREATE TABLE IF NOT EXISTS relay_kocs (
      id TEXT PRIMARY KEY,
      owner_id TEXT NOT NULL,
      name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 80),
      persona TEXT NOT NULL DEFAULT '',
      avatar_image_id TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_relay_kocs_owner_updated
      ON relay_kocs(owner_id, updated_at DESC);

    CREATE TABLE IF NOT EXISTS relay_koc_images (
      id TEXT PRIMARY KEY,
      koc_id TEXT NOT NULL REFERENCES relay_kocs(id) ON DELETE CASCADE,
      owner_id TEXT NOT NULL,
      filename TEXT NOT NULL,
      mime_type TEXT NOT NULL,
      size_bytes INTEGER NOT NULL,
      sha256 TEXT NOT NULL,
      disk_path TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_relay_koc_images_koc_created
      ON relay_koc_images(koc_id, created_at ASC);
  `);
}

const GW_FILE_REF_RE =
  /gw:\/\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\//gi;

function extractGwIdsFromText(raw: string | null | undefined, out: Set<string>): void {
  if (!raw || typeof raw !== "string" || !raw.includes("gw:")) return;
  const text = raw.includes("\\/") ? raw.replace(/\\\//g, "/") : raw;
  GW_FILE_REF_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = GW_FILE_REF_RE.exec(text)) !== null) {
    if (match[1]) out.add(match[1].toLowerCase());
  }
}

function safeExtractThreadId(rawParams: string): string | null {
  if (!rawParams || typeof rawParams !== "string") return null;
  try {
    const parsed = JSON.parse(rawParams) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const tid = (parsed as Record<string, unknown>).thread_id;
      if (typeof tid === "string" && tid.trim().length > 0) {
        return tid.trim();
      }
    }
  } catch {
    // leave malformed JSON untouched
  }
  return null;
}

/**
 * Idempotently backfills `relay_conversation_files` from existing conversations,
 * OpenAI messages, image jobs, relay messages/results, group posts, and `relay_files.thread_id`.
 * Gated by `PRAGMA user_version` (`< 1` -> backfill + set `user_version = 1`).
 */
export function backfillConversationFiles(db: Database.Database): void {
  const currentVersion = Number(db.pragma("user_version", { simple: true }) ?? 0);
  if (currentVersion >= 1) return;

  const runBackfill = () => {
    const recheck = Number(db.pragma("user_version", { simple: true }) ?? 0);
    if (recheck >= 1) return;

    const convs = db
      .prepare("SELECT id, owner_id, group_id, created_at FROM relay_conversations")
      .all() as Array<{
      id: string;
      owner_id: string;
      group_id: string | null;
      created_at: string;
    }>;

    const convByOwnerAndId = new Map<string, string>();
    const convsByOwnerAndGroup = new Map<string, string[]>();
    for (const c of convs) {
      convByOwnerAndId.set(`${c.owner_id}:${c.id}`, c.id);
      if (c.group_id) {
        const key = `${c.owner_id}:${c.group_id}`;
        const list = convsByOwnerAndGroup.get(key) ?? [];
        list.push(c.id);
        convsByOwnerAndGroup.set(key, list);
      }
    }

    const mgrs = db
      .prepare("SELECT project_id, owner_id, conversation_id FROM relay_cinema_managers")
      .all() as Array<{ project_id: string; owner_id: string; conversation_id: string }>;
    const convByOwnerAndProject = new Map<string, string>();
    for (const m of mgrs) {
      convByOwnerAndProject.set(`${m.owner_id}:${m.project_id}`, m.conversation_id);
    }

    const resolveConvs = (ownerId: string, threadId: string | null): string[] => {
      if (!threadId) return [];
      const out = new Set<string>();
      const direct = convByOwnerAndId.get(`${ownerId}:${threadId}`);
      if (direct) out.add(direct);
      const byGroup = convsByOwnerAndGroup.get(`${ownerId}:${threadId}`);
      if (byGroup) {
        for (const cid of byGroup) out.add(cid);
      }
      if (threadId.length > 37 && threadId[36] === "-") {
        const byProject = convByOwnerAndProject.get(`${ownerId}:${threadId.slice(0, 36)}`);
        if (byProject) out.add(byProject);
      }
      return Array.from(out);
    };

    const insertLinkStmt = db.prepare(`
      INSERT INTO relay_conversation_files
        (conversation_id, file_id, owner_id, first_seen_at, last_seen_at)
      SELECT c.id, f.id, c.owner_id, ?, ?
      FROM relay_conversations c
      JOIN relay_files f ON f.id = ? AND f.owner_id = c.owner_id
      WHERE c.id = ? AND c.owner_id = ?
      ON CONFLICT(conversation_id, file_id) DO UPDATE SET
        last_seen_at = CASE
          WHEN excluded.last_seen_at > relay_conversation_files.last_seen_at
          THEN excluded.last_seen_at
          ELSE relay_conversation_files.last_seen_at
        END
    `);

    const nowIso = new Date().toISOString();
    const linkSet = (
      ownerId: string,
      convId: string,
      fileIds: Set<string>,
      ts: string | null | undefined,
    ) => {
      if (fileIds.size === 0) return;
      const seenAt = ts && ts.trim() ? ts : nowIso;
      for (const fileId of fileIds) {
        insertLinkStmt.run(seenAt, seenAt, fileId, convId, ownerId);
      }
    };

    // 1. relay_openai_messages
    const oaiRows = db
      .prepare(
        `SELECT conversation_id, owner_id, content, file_paths, reply_to, created_at
         FROM relay_openai_messages
         WHERE file_paths LIKE '%gw:%' OR content LIKE '%gw:%' OR (reply_to IS NOT NULL AND reply_to LIKE '%gw:%')`,
      )
      .all() as Array<{
      conversation_id: string;
      owner_id: string;
      content: string;
      file_paths: string;
      reply_to: string | null;
      created_at: string;
    }>;
    for (const row of oaiRows) {
      const ids = new Set<string>();
      extractGwIdsFromText(row.content, ids);
      extractGwIdsFromText(row.file_paths, ids);
      extractGwIdsFromText(row.reply_to, ids);
      linkSet(row.owner_id, row.conversation_id, ids, row.created_at);
    }

    // 2. relay_image_jobs
    const imgRows = db
      .prepare(
        `SELECT conversation_id, owner_id, input_json, output_json, created_at
         FROM relay_image_jobs
         WHERE conversation_id IS NOT NULL AND (input_json LIKE '%gw:%' OR output_json LIKE '%gw:%')`,
      )
      .all() as Array<{
      conversation_id: string;
      owner_id: string;
      input_json: string;
      output_json: string;
      created_at: string;
    }>;
    for (const row of imgRows) {
      const ids = new Set<string>();
      extractGwIdsFromText(row.input_json, ids);
      extractGwIdsFromText(row.output_json, ids);
      linkSet(row.owner_id, row.conversation_id, ids, row.created_at);
    }

    // 3. relay_messages / relay_results (via thread_id or relay_group_posts)
    const groupPosts = db
      .prepare("SELECT message_id, group_id, owner_id FROM relay_group_posts")
      .all() as Array<{ message_id: string; group_id: string; owner_id: string }>;
    const postGroupByMsgId = new Map<string, string>();
    for (const gp of groupPosts) {
      postGroupByMsgId.set(`${gp.owner_id}:${gp.message_id}`, gp.group_id);
    }

    const msgRows = db
      .prepare(
        `SELECT m.id, m.owner_id, m.params, m.created_at, r.output AS result_output
         FROM relay_messages m
         LEFT JOIN relay_results r ON r.message_id = m.id AND r.owner_id = m.owner_id
         WHERE m.params LIKE '%gw:%' OR (r.output IS NOT NULL AND r.output LIKE '%gw:%')`,
      )
      .all() as Array<{
      id: string;
      owner_id: string;
      params: string;
      created_at: string;
      result_output: string | null;
    }>;
    for (const row of msgRows) {
      const ids = new Set<string>();
      extractGwIdsFromText(row.params, ids);
      extractGwIdsFromText(row.result_output, ids);
      if (ids.size === 0) continue;

      const convTargets = new Set<string>();
      const threadId = safeExtractThreadId(row.params);
      for (const cid of resolveConvs(row.owner_id, threadId)) {
        convTargets.add(cid);
      }
      const postGroupId = postGroupByMsgId.get(`${row.owner_id}:${row.id}`) ?? null;
      for (const cid of resolveConvs(row.owner_id, postGroupId)) {
        convTargets.add(cid);
      }
      for (const convId of convTargets) {
        linkSet(row.owner_id, convId, ids, row.created_at);
      }
    }

    // 4. relay_files.thread_id
    const fileRows = db
      .prepare(
        `SELECT id, owner_id, thread_id, created_at
         FROM relay_files
         WHERE thread_id IS NOT NULL`,
      )
      .all() as Array<{
      id: string;
      owner_id: string;
      thread_id: string;
      created_at: string;
    }>;
    for (const row of fileRows) {
      const convTargets = resolveConvs(row.owner_id, row.thread_id);
      if (convTargets.length === 0) continue;
      const single = new Set([row.id.toLowerCase()]);
      for (const convId of convTargets) {
        linkSet(row.owner_id, convId, single, row.created_at);
      }
    }

    db.pragma("user_version = 1");
  };

  if (db.inTransaction) {
    runBackfill();
  } else {
    db.transaction(runBackfill).immediate();
  }
}

/**
 * Rebuilds `relay_agent_generation_attempts` atomically when an older schema
 * still uses `PRIMARY KEY (message_id, claim_id)` or lacks `'excluded'`,
 * preserving all rows, counts, epochs, outcomes, hashes, and timestamps.
 */
function migrateGenerationAttemptsTable(db: Database.Database): void {
  const columns = db
    .prepare("PRAGMA table_info('relay_agent_generation_attempts')")
    .all() as Array<{ name: string; pk: number }>;
  const pkCols = columns
    .filter((c) => Number(c.pk) > 0)
    .sort((a, b) => Number(a.pk) - Number(b.pk))
    .map((c) => c.name);
  const meta = db
    .prepare(
      `SELECT sql FROM sqlite_master
       WHERE type = 'table' AND name = 'relay_agent_generation_attempts'
       LIMIT 1`,
    )
    .get() as { sql?: string } | undefined;
  const hasExcludedOutcome = typeof meta?.sql === "string" && meta.sql.includes("'excluded'");
  if (pkCols.join(",") === "message_id,claim_id,media_type" && hasExcludedOutcome) {
    return;
  }

  const runMigration = () => {
    const before = db
      .prepare("SELECT COUNT(*) AS n FROM relay_agent_generation_attempts")
      .get() as { n: number };

    db.exec(`
      DROP TABLE IF EXISTS relay_agent_generation_attempts_new;
      CREATE TABLE relay_agent_generation_attempts_new (
        message_id TEXT NOT NULL,
        claim_id TEXT NOT NULL,
        owner_id TEXT NOT NULL,
        recipient TEXT NOT NULL,
        media_type TEXT NOT NULL CHECK (media_type IN ('image', 'video')),
        counter_epoch INTEGER NOT NULL DEFAULT 0,
        counted INTEGER NOT NULL DEFAULT 0 CHECK (counted IN (0, 1)),
        outcome TEXT NOT NULL CHECK (outcome IN ('claimed', 'done', 'timeout', 'agent_failed', 'cancelled', 'system_failed', 'excluded')),
        terminal_payload_sha256 TEXT,
        claimed_at TEXT NOT NULL,
        resolved_at TEXT,
        PRIMARY KEY (message_id, claim_id, media_type)
      );
      INSERT INTO relay_agent_generation_attempts_new
        (message_id, claim_id, owner_id, recipient, media_type, counter_epoch,
         counted, outcome, terminal_payload_sha256, claimed_at, resolved_at)
      SELECT
        message_id, claim_id, owner_id, recipient, media_type, counter_epoch,
        counted, outcome, terminal_payload_sha256, claimed_at, resolved_at
      FROM relay_agent_generation_attempts;
    `);

    const after = db
      .prepare("SELECT COUNT(*) AS n FROM relay_agent_generation_attempts_new")
      .get() as { n: number };
    if (after.n !== before.n) {
      throw new Error(`generation_attempts_migration_count_mismatch:${before.n}:${after.n}`);
    }

    db.exec(`
      DROP TABLE relay_agent_generation_attempts;
      ALTER TABLE relay_agent_generation_attempts_new RENAME TO relay_agent_generation_attempts;
      CREATE INDEX IF NOT EXISTS idx_relay_gen_attempts_owner_rec
        ON relay_agent_generation_attempts(owner_id, recipient, counter_epoch);
    `);
  };

  if (db.inTransaction) {
    runMigration();
  } else {
    db.transaction(runMigration).immediate();
  }
}

function backfillMixedConversationModes(db: Database.Database): void {
  const rows = db
    .prepare(
      `SELECT id, mode, participants
       FROM relay_conversations
       WHERE mode = 'muse_group' AND participants LIKE '%"openai"%'`,
    )
    .all() as Array<{ id: string; mode: string; participants: string }>;
  if (rows.length === 0) return;

  const updateStmt = db.prepare("UPDATE relay_conversations SET mode = ? WHERE id = ?");
  for (const row of rows) {
    try {
      const parsed = JSON.parse(row.participants) as Array<{ kind?: string }>;
      if (!Array.isArray(parsed)) continue;
      const hasOpenai = parsed.some((p) => p?.kind === "openai");
      if (!hasOpenai) continue;
      const hasMuse = parsed.some((p) => p?.kind === "muse");
      updateStmt.run(hasMuse ? "mixed" : "openai", row.id);
    } catch {
      // Ignore malformed participants JSON.
    }
  }
}

