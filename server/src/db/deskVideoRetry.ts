import type Database from "better-sqlite3";

/** Promote legacy Desk retries that completed while the preceding job's video was still active. */
export function backfillDeskVideoRetries(db: Database.Database): void {
  if (Number(db.pragma("user_version", { simple: true })) >= 2) return;
  db.transaction(() => {
    if (Number(db.pragma("user_version", { simple: true })) >= 2) return;
    const replacements = db.prepare(`
      WITH successful AS (
        SELECT *, ROW_NUMBER() OVER (
          PARTITION BY project_id, owner_id, scene_id ORDER BY updated_at DESC, rowid DESC
        ) AS latest
        FROM relay_tool_generation_jobs
        WHERE kind = 'video' AND node_type = 'video' AND scene_id IS NOT NULL AND status = 'done'
      )
      SELECT p.id AS project_id, p.owner_id, scene.key AS scene_index, j.id AS job_id,
             json_extract(output.value, '$.file_paths[0]') AS file_path,
             json_extract(output.value, '$.recipient') AS recipient,
             json_extract(output.value, '$.muse_name') AS agent_name,
             json_extract(j.desk_launch_json, '$.durationSeconds') AS duration,
             asset.id AS asset_id
      FROM successful j
      JOIN relay_tool_projects p ON p.id = j.project_id AND p.owner_id = j.owner_id
      JOIN json_each(p.state_json, '$.scenes') scene ON json_extract(scene.value, '$.plan.id') = j.scene_id
      JOIN json_each(j.results_json) output
      JOIN relay_desk_assets asset ON asset.id IN (SELECT value FROM json_each(j.result_asset_ids_json))
        AND asset.project_id = p.id AND asset.scene_id = j.scene_id
      JOIN relay_files f ON f.id = asset.file_id AND f.owner_id = p.owner_id
        AND f.id = substr(json_extract(output.value, '$.file_paths[0]'), 6, 36)
      WHERE p.orchestrator = 'desk' AND j.latest = 1 AND j.expected_count = 1
        AND j.desk_launch_json IS NOT NULL
        AND json_extract(j.desk_launch_json, '$.reviewCandidates') IS NULL
        AND json_type(j.desk_launch_json, '$.keepExisting') IS NULL
        AND json_extract(scene.value, '$.video.file_path') <> json_extract(output.value, '$.file_paths[0]')
        AND EXISTS (
          SELECT 1 FROM successful old, json_each(old.results_json) result, json_each(result.value, '$.file_paths') path
          WHERE old.project_id = j.project_id AND old.owner_id = j.owner_id AND old.scene_id = j.scene_id
            AND old.latest > 1 AND path.value = json_extract(scene.value, '$.video.file_path')
        )
    `).all() as Array<{
      project_id: string;
      owner_id: string;
      scene_index: number;
      job_id: string;
      file_path: string;
      recipient: string;
      agent_name: string;
      duration: number;
      asset_id: string;
    }>;
    const updateProject = db.prepare(`
      UPDATE relay_tool_projects
      SET state_json = json_set(state_json,
            @node || '.file_path', @file, @node || '.asset_id', @asset,
            @node || '.muse_recipient', @recipient, @node || '.muse_name', @name,
            @node || '.lastRenderDuration', @duration, @node || '.error', NULL,
            @node || '.candidates', json('[]')),
          state_revision = state_revision + 1, updated_at = @now
      WHERE id = @project AND owner_id = @owner
      RETURNING state_revision
    `);
    const updateJob = db.prepare("UPDATE relay_tool_generation_jobs SET last_state_revision = ? WHERE id = ?");
    const now = new Date().toISOString();
    for (const row of replacements) {
      const updated = updateProject.get({
        now, project: row.project_id, owner: row.owner_id, node: `$.scenes[${row.scene_index}].video`,
        file: row.file_path, asset: row.asset_id, recipient: row.recipient,
        name: row.agent_name, duration: Math.max(5, row.duration),
      }) as { state_revision: number };
      updateJob.run(updated.state_revision, row.job_id);
    }
    db.pragma("user_version = 2");
  }).immediate();
}
