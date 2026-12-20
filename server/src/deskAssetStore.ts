import { randomUUID } from "node:crypto";
import { db } from "./db.js";
import { getGatewayFileById, parseGatewayFilePath, type GatewayFileRecord } from "./files.js";

type AssetKind = "reference" | "output" | "export";

type AssetRow = GatewayFileRecord & {
  asset_id: string;
  scene_id: string | null;
  kind: AssetKind;
  attached_at: string;
};

const assetSelect = `
  SELECT f.*, a.id AS asset_id, a.scene_id, a.kind, a.created_at AS attached_at
  FROM relay_desk_assets a
  JOIN relay_tool_projects p ON p.id = a.project_id
  JOIN relay_files f ON f.id = a.file_id AND f.owner_id = p.owner_id
  WHERE a.project_id = ? AND p.owner_id = ?
`;

export function listDeskAssets(projectId: string, ownerId: string): AssetRow[] {
  return db.prepare(`${assetSelect} ORDER BY a.created_at DESC, a.id`)
    .all(projectId, ownerId) as AssetRow[];
}

export function getDeskAsset(projectId: string, ownerId: string, assetId: string): AssetRow | undefined {
  return db.prepare(`${assetSelect} AND a.id = ?`).get(projectId, ownerId, assetId) as AssetRow | undefined;
}

export function deskAssetDto(row: AssetRow) {
  return {
    id: row.asset_id,
    scene_id: row.scene_id,
    kind: row.kind,
    filename: row.filename,
    file_path: `gw://${row.id}/${row.filename}`,
    mime_type: row.mime_type,
    size_bytes: row.size_bytes,
    sha256: row.sha256,
    created_at: row.attached_at,
  };
}

export function resolveDeskAssetPath(projectId: string, ownerId: string, assetId: string): string | null {
  const asset = getDeskAsset(projectId, ownerId, assetId);
  return asset ? `gw://${asset.id}/${asset.filename}` : null;
}

export function attachDeskAsset(projectId: string, fileId: string, sceneId: string | null, kind: AssetKind): string {
  if (kind === "output" && sceneId === null) {
    const existing = db.prepare(`
      SELECT id FROM relay_desk_assets
      WHERE project_id = ? AND file_id = ? AND scene_id IS NULL AND kind = 'output'
    `).get(projectId, fileId) as { id: string } | undefined;
    if (existing) return existing.id;
  }
  const id = randomUUID();
  db.prepare(`
    INSERT INTO relay_desk_assets (id, project_id, file_id, scene_id, kind, created_at)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(project_id, file_id, scene_id) WHERE kind = 'output' DO NOTHING
  `).run(id, projectId, fileId, sceneId, kind, new Date().toISOString());
  if (kind !== "output") return id;
  if (sceneId === null) {
    return (db.prepare(`
      SELECT id FROM relay_desk_assets
      WHERE project_id = ? AND file_id = ? AND scene_id IS NULL AND kind = 'output'
    `).get(projectId, fileId) as { id: string }).id;
  }
  return (db.prepare(`
    SELECT id FROM relay_desk_assets
    WHERE project_id = ? AND file_id = ? AND scene_id = ? AND kind = 'output'
  `).get(projectId, fileId, sceneId) as { id: string }).id;
}

export function registerDeskOutputAsset(
  projectId: string,
  ownerId: string,
  sceneId: string | null,
  gatewayPath: string,
): string | null {
  const parsed = parseGatewayFilePath(gatewayPath);
  if (!parsed || getGatewayFileById(parsed.fileId)?.owner_id !== ownerId) return null;
  const project = db.prepare("SELECT 1 FROM relay_tool_projects WHERE id = ? AND owner_id = ?")
    .get(projectId, ownerId);
  if (!project) return null;
  return attachDeskAsset(projectId, parsed.fileId, sceneId, "output");
}
