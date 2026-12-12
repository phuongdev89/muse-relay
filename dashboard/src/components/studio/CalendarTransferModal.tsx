import { useEffect, useMemo, useState } from "react";
import {
  fetchCalendarTasks,
  uploadCalendarClip,
  type CalendarClipUploadResult,
} from "../../lib/api";
import {
  filterCalendarTasks,
  matchCalendarTasksByProjectName,
  type CalendarTask,
  type CalendarTaskMatchResult,
} from "../../lib/calendarTransfer";
import type { ResolvedReleaseZipEntry } from "../../lib/releaseZip";
import { Modal } from "../common/ui";
import { CheckIcon, FolderIcon, SearchIcon, XIcon } from "../common/Icons";

type TransferPhase = "loading" | "load_error" | "select" | "confirm" | "uploading" | "done";

interface FileTransferRow {
  entry: ResolvedReleaseZipEntry;
  status: "pending" | "uploading" | "ok" | "kept_409" | "error";
  httpStatus?: number;
  detail?: string;
}

export function CalendarTransferModal(props: {
  open: boolean;
  projectName: string;
  entries: ResolvedReleaseZipEntry[];
  onClose: () => void;
}) {
  const { open, projectName, entries, onClose } = props;
  const [phase, setPhase] = useState<TransferPhase>("loading");
  const [loadError, setLoadError] = useState<string | null>(null);
  const [tasks, setTasks] = useState<CalendarTask[]>([]);
  const [matchResult, setMatchResult] = useState<CalendarTaskMatchResult | null>(null);
  const [selectedTask, setSelectedTask] = useState<CalendarTask | null>(null);
  const [searchQuery, setSearchQuery] = useState("");
  const [rows, setRows] = useState<FileTransferRow[]>([]);

  const loadTasks = async () => {
    setPhase("loading");
    setLoadError(null);
    setSelectedTask(null);
    setSearchQuery("");
    setRows(entries.map((entry) => ({ entry, status: "pending" })));

    const res = await fetchCalendarTasks();
    if (res.error) {
      setLoadError(res.error);
      setPhase("load_error");
      return;
    }

    setTasks(res.tasks);
    const matched = matchCalendarTasksByProjectName(res.tasks, projectName);
    setMatchResult(matched);
    if (matched.kind === "single") {
      setSelectedTask(matched.task);
      setPhase("confirm");
    } else {
      setPhase("select");
    }
  };

  useEffect(() => {
    if (!open) return;
    void loadTasks();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, projectName]);

  const orderedTasks = useMemo(() => {
    if (searchQuery.trim()) {
      return filterCalendarTasks(tasks, searchQuery);
    }
    if (matchResult?.kind === "multiple" && matchResult.matches.length > 0) {
      const matchIds = new Set(matchResult.matches.map((m) => m.id));
      return [...matchResult.matches, ...tasks.filter((t) => !matchIds.has(t.id))];
    }
    return tasks;
  }, [matchResult, searchQuery, tasks]);

  const handleConfirmUpload = async () => {
    if (!selectedTask || entries.length === 0 || phase === "uploading") return;
    setPhase("uploading");
    const initialRows: FileTransferRow[] = entries.map((entry) => ({
      entry,
      status: "pending",
    }));
    setRows(initialRows);

    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i]!;
      setRows((prev) =>
        prev.map((row, idx) => (idx === i ? { ...row, status: "uploading" } : row)),
      );

      const result: CalendarClipUploadResult = await uploadCalendarClip(selectedTask.id, {
        file_path: entry.filePath,
        filename: entry.zipFilename,
      });

      setRows((prev) =>
        prev.map((row, idx) => {
          if (idx !== i) return row;
          if (result.ok) {
            return {
              ...row,
              status: "ok",
              httpStatus: result.httpStatus,
              detail: "Đã lưu vào 03_visuals (category=clips)",
            };
          }
          if (result.keptExisting || result.httpStatus === 409) {
            return {
              ...row,
              status: "kept_409",
              httpStatus: 409,
              detail: result.detail || "Giữ tệp đích đã tồn tại (HTTP 409)",
            };
          }
          return {
            ...row,
            status: "error",
            httpStatus: result.httpStatus,
            detail: result.detail || `HTTP ${result.httpStatus}`,
          };
        }),
      );
    }

    setPhase("done");
  };

  if (!open) return null;

  const isUploading = phase === "uploading";
  const okCount = rows.filter((r) => r.status === "ok").length;
  const keptCount = rows.filter((r) => r.status === "kept_409").length;
  const errCount = rows.filter((r) => r.status === "error").length;

  return (
    <Modal
      open={open}
      dismissable={!isUploading}
      labelledBy="cf-calendar-modal-title"
      dialogStyle={{ maxWidth: "560px" }}
      onClose={() => {
        if (!isUploading) onClose();
      }}
    >
      <div className="modal-head">
        <h2 id="cf-calendar-modal-title">Chuyển video qua Calendar (03_visuals)</h2>
      </div>
      <div className="cf-cal-modal">
        {phase === "loading" && (
          <div className="cf-cal-loading">
            <span className="cf-spinner" aria-hidden="true" />
            <span>Đang tải danh sách task từ Script Calendar...</span>
          </div>
        )}

        {phase === "load_error" && (
          <div className="cf-cal-section">
            <div className="cf-error-banner">
              Không thể lấy danh sách task Calendar: {loadError}
            </div>
            <div className="cf-cal-actions">
              <button type="button" className="btn-ghost btn-sm" onClick={onClose}>
                Đóng
              </button>
              <button type="button" className="btn btn-sm" onClick={() => void loadTasks()}>
                Thử lại
              </button>
            </div>
          </div>
        )}

        {phase === "select" && (
          <div className="cf-cal-section">
            <div className="cf-cal-hint">
              {matchResult?.kind === "multiple" ? (
                <>
                  Tìm thấy <strong>{matchResult.matches.length}</strong> task khớp với tên dự án{" "}
                  <strong>{projectName}</strong>. Vui lòng chọn đúng task đích:
                </>
              ) : (
                <>
                  Không tìm thấy task nào khớp tên dự án <strong>{projectName}</strong>. Tìm và
                  chọn task Calendar đích:
                </>
              )}
            </div>

            <div className="cf-cal-search-wrap">
              <SearchIcon size={14} />
              <input
                type="text"
                className="cf-cal-search-input"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Tìm kiếm task theo tên, TASK_ID, KOC..."
                autoFocus
              />
              {searchQuery && (
                <button
                  type="button"
                  className="btn-ghost btn-xs"
                  onClick={() => setSearchQuery("")}
                  aria-label="Xóa tìm kiếm"
                >
                  <XIcon size={12} />
                </button>
              )}
            </div>

            <div className="cf-cal-select-list" role="listbox" aria-label="Danh sách task Calendar">
              {orderedTasks.length === 0 ? (
                <div className="cf-cal-empty">Không có task nào phù hợp.</div>
              ) : (
                orderedTasks.map((task) => {
                  const isSelected = selectedTask?.id === task.id;
                  return (
                    <button
                      key={task.id}
                      type="button"
                      role="option"
                      aria-selected={isSelected}
                      className={`cf-cal-option${isSelected ? " selected" : ""}`}
                      onClick={() => setSelectedTask(task)}
                    >
                      <div className="cf-cal-option-title">{task.title || task.id}</div>
                      <div className="cf-cal-option-meta">
                        <code>{task.id}</code>
                        {task.koc && <span>{task.koc}</span>}
                        {(task.scheduled_date || task.date) && (
                          <span>{task.scheduled_date || task.date}</span>
                        )}
                        {task.status && <span>{task.status}</span>}
                      </div>
                    </button>
                  );
                })
              )}
            </div>

            <div className="cf-cal-actions">
              <button type="button" className="btn-ghost btn-sm" onClick={onClose}>
                Hủy
              </button>
              <button
                type="button"
                className="btn btn-sm"
                disabled={!selectedTask}
                onClick={() => setPhase("confirm")}
              >
                Tiếp tục xác nhận
              </button>
            </div>
          </div>
        )}

        {phase === "confirm" && selectedTask && (
          <div className="cf-cal-section">
            <div className="cf-cal-confirm-card">
              <div className="cf-cal-confirm-row">
                <span className="cf-cal-label">Task đích</span>
                <strong className="cf-cal-value">{selectedTask.title || selectedTask.id}</strong>
              </div>
              <div className="cf-cal-confirm-row">
                <span className="cf-cal-label">TASK_ID</span>
                <code className="cf-cal-task-id">{selectedTask.id}</code>
              </div>
              {(selectedTask.koc || selectedTask.scheduled_date || selectedTask.status) && (
                <div className="cf-cal-confirm-meta">
                  {selectedTask.koc && <span>KOC: {selectedTask.koc}</span>}
                  {(selectedTask.scheduled_date || selectedTask.date) && (
                    <span>Ngày: {selectedTask.scheduled_date || selectedTask.date}</span>
                  )}
                  {selectedTask.status && <span>Trạng thái: {selectedTask.status}</span>}
                </div>
              )}
            </div>

            <div className="cf-cal-files-box">
              <div className="cf-cal-files-head">
                <span>
                  Danh sách video sẽ gửi ({entries.length} tệp · <code>category=clips</code> · tối đa
                  256 MB/tệp)
                </span>
              </div>
              <div className="cf-cal-files-list">
                {entries.map((entry) => (
                  <div key={entry.sceneIndex} className="cf-cal-file-row">
                    <span>{entry.zipFilename}</span>
                    <span className="cf-cal-file-node">{entry.nodeName}</span>
                  </div>
                ))}
              </div>
            </div>

            <div className="cf-cal-actions">
              <button
                type="button"
                className="btn-ghost btn-sm"
                onClick={() => setPhase("select")}
              >
                Chọn task khác
              </button>
              <div className="cf-cal-actions-right">
                <button type="button" className="btn-ghost btn-sm" onClick={onClose}>
                  Hủy
                </button>
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() => void handleConfirmUpload()}
                >
                  <FolderIcon size={13} />
                  <span>Xác nhận & Chuyển ({entries.length})</span>
                </button>
              </div>
            </div>
          </div>
        )}

        {(phase === "uploading" || phase === "done") && selectedTask && (
          <div className="cf-cal-section">
            <div className="cf-cal-confirm-card">
              <div className="cf-cal-confirm-row">
                <span className="cf-cal-label">TASK_ID</span>
                <code className="cf-cal-task-id">{selectedTask.id}</code>
              </div>
              <div className="cf-cal-confirm-row">
                <span className="cf-cal-label">Task</span>
                <span className="cf-cal-value">{selectedTask.title || selectedTask.id}</span>
              </div>
            </div>

            <div className="cf-cal-results-list">
              {rows.map((row) => (
                <div key={row.entry.sceneIndex} className={`cf-cal-result-row status-${row.status}`}>
                  <div className="cf-cal-result-main">
                    <span className="cf-cal-result-name">{row.entry.zipFilename}</span>
                    <span className={`cf-cal-result-badge status-${row.status}`}>
                      {row.status === "pending" && "Chờ gửi"}
                      {row.status === "uploading" && "Đang gửi..."}
                      {row.status === "ok" && (
                        <>
                          <CheckIcon size={11} /> Thành công ({row.httpStatus ?? 200})
                        </>
                      )}
                      {row.status === "kept_409" && "Giữ tệp đích (HTTP 409)"}
                      {row.status === "error" && `Lỗi (HTTP ${row.httpStatus ?? "?"})`}
                    </span>
                  </div>
                  {row.detail && <div className="cf-cal-result-detail">{row.detail}</div>}
                </div>
              ))}
            </div>

            {phase === "done" && (
              <div className="cf-cal-summary">
                Hoàn tất: <strong>{okCount}</strong> thành công · <strong>{keptCount}</strong> giữ
                tệp đích (409) · <strong>{errCount}</strong> lỗi.
              </div>
            )}

            <div className="cf-cal-actions">
              <button
                type="button"
                className="btn btn-sm"
                disabled={isUploading}
                onClick={onClose}
              >
                {isUploading ? "Đang chuyển..." : "Đóng"}
              </button>
            </div>
          </div>
        )}
      </div>
    </Modal>
  );
}
