import { useEffect, useState } from "react";
import {
  downloadStudioProjectAsset,
  fetchToolProjectJobs,
  listStudioGroupPosts,
  listStudioProjectResources,
  type StudioAsset,
  type StudioGroup,
  type StudioGroupPost,
} from "../../lib/api";
import { useLang } from "../../lib/i18n";
import type { ToolGenerationJob } from "../../types";
import { ErrorMsg, Modal } from "../common/ui";
import "./StudioResourcesModal.css";

export function StudioResourcesModal({ projectId, onClose }: { projectId: string; onClose: () => void }) {
  const { lang, t } = useLang();
  const vi = lang === "vi";
  const [assets, setAssets] = useState<StudioAsset[]>([]);
  const [groups, setGroups] = useState<StudioGroup[]>([]);
  const [jobs, setJobs] = useState<ToolGenerationJob[]>([]);
  const [posts, setPosts] = useState<StudioGroupPost[]>([]);
  const [groupId, setGroupId] = useState("");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [historyError, setHistoryError] = useState("");
  const [downloadError, setDownloadError] = useState("");

  useEffect(() => {
    const controller = new AbortController();
    let timer: number;
    async function refresh() {
      const [resources, generation] = await Promise.all([
        listStudioProjectResources(projectId, controller.signal),
        fetchToolProjectJobs(projectId, undefined, true),
      ]);
      if (controller.signal.aborted) return;
      if (!resources.error) {
        setAssets(resources.assets);
        setGroups(resources.groups);
      }
      if (!generation.error) setJobs(generation.jobs);
      setError(resources.error || generation.error || "");
      setLoading(false);
      timer = window.setTimeout(refresh, 3000);
    }
    void refresh();
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [projectId]);

  useEffect(() => {
    setPosts([]);
    setHistoryError("");
    if (!groupId) return;
    const controller = new AbortController();
    let timer: number;
    async function refresh() {
      const result = await listStudioGroupPosts(projectId, groupId, controller.signal);
      if (controller.signal.aborted) return;
      if (!result.error) setPosts(result.items);
      setHistoryError(result.error ?? "");
      timer = window.setTimeout(refresh, 3000);
    }
    void refresh();
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [projectId, groupId]);

  const selectedGroup = groups.find((group) => group.id === groupId);
  const ownerBatches = new Set<string>();
  const visiblePosts = posts.filter((post) => {
    if (!post.text) return false;
    if (post.from_kind !== "owner") return true;
    if (ownerBatches.has(post.batch_id)) return false;
    ownerBatches.add(post.batch_id);
    return true;
  });
  const assetKinds = vi
    ? { reference: "Tham chiếu", output: "Kết quả tạo", export: "Bản xuất" }
    : { reference: "Reference", output: "Generated", export: "Export" };
  const statuses = vi
    ? { running: "Đang chạy", done: "Hoàn tất", failed: "Lỗi", cancelled: "Đã hủy" }
    : { running: "Running", done: "Completed", failed: "Failed", cancelled: "Cancelled" };

  async function download(asset: StudioAsset) {
    setDownloadError("");
    try {
      await downloadStudioProjectAsset(projectId, asset);
    } catch (err) {
      setDownloadError(err instanceof Error ? err.message : String(err));
    }
  }

  return (
    <Modal open onClose={onClose} labelledBy="studio-resources-title">
      <h2 id="studio-resources-title">{vi ? "Tài nguyên project" : "Project resources"}</h2>
      <ErrorMsg text={error} />
      <div className="studio-resources" aria-busy={loading}>
        {loading ? <p>{t("studio.loadingProjects")}</p> : (
          <>
            <section>
              <h3>{vi ? "Tệp và bản xuất" : "Files and exports"}</h3>
              <ErrorMsg text={downloadError} />
              {assets.length === 0 ? <p>{vi ? "Chưa có tệp." : "No files yet."}</p> : (
                <ul>
                  {assets.map((asset) => (
                    <li key={asset.id}>
                      <button className="btn-ghost btn-sm" type="button" onClick={() => void download(asset)}>
                        {asset.filename}
                      </button>
                      <span>{assetKinds[asset.kind]}{asset.scene_id && ` · ${asset.scene_id}`}</span>
                    </li>
                  ))}
                </ul>
              )}
            </section>
            <section>
              <h3>{vi ? "Job tạo nội dung" : "Generation jobs"}</h3>
              {jobs.length === 0 ? <p>{vi ? "Chưa có job." : "No jobs yet."}</p> : (
                <ul>
                  {jobs.map((job) => (
                    <li key={job.id}>
                      <span>{vi ? "Cảnh" : "Scene"} {job.scene_index + 1} · {job.node_type}</span>
                      <span title={job.id}>{statuses[job.status]}</span>
                      {job.error && <span>{job.error}</span>}
                    </li>
                  ))}
                </ul>
              )}
            </section>
            <section>
              <h3>{vi ? "Nhóm" : "Groups"}</h3>
              {groups.length === 0 ? <p>{vi ? "Chưa có nhóm." : "No groups yet."}</p> : (
                <>
                  <select aria-label={vi ? "Chọn nhóm" : "Select group"} value={groupId} onChange={(event) => setGroupId(event.target.value)}>
                    <option value="">{vi ? "Chọn nhóm" : "Select group"}</option>
                    {groups.map((group) => <option key={group.id} value={group.id}>{group.name}</option>)}
                  </select>
                  {selectedGroup && (
                    <>
                      {selectedGroup.members.length > 0 && (
                        <p>{selectedGroup.members.map((member) => member.name).join(", ")}</p>
                      )}
                      {selectedGroup.rules && (
                        <details>
                          <summary>{vi ? "Quy tắc nhóm" : "Group rules"}</summary>
                          <p className="studio-resources-rules">{selectedGroup.rules}</p>
                        </details>
                      )}
                      <ErrorMsg text={historyError} />
                      <ul>
                        {visiblePosts.map((post) => (
                          <li key={post.id}>
                            <strong>{post.from_name}</strong><span>{post.text}</span>
                          </li>
                        ))}
                      </ul>
                    </>
                  )}
                </>
              )}
            </section>
          </>
        )}
      </div>
    </Modal>
  );
}
