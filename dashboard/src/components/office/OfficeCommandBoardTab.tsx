import { useState } from "react";
import type { OfficeMember, OfficeTask } from "../../types";

interface OfficeCommandBoardTabProps {
  tasks: OfficeTask[];
  members: OfficeMember[];
  onApprove: (taskId: string) => Promise<void>;
  onReject: (taskId: string, note: string) => Promise<void>;
  onLlmReview: (taskId: string) => Promise<void>;
  onRemind: (taskId: string) => Promise<void>;
}

export function OfficeCommandBoardTab({
  tasks,
  members,
  onApprove,
  onReject,
  onLlmReview,
  onRemind,
}: OfficeCommandBoardTabProps) {
  const [rejectNotes, setRejectNotes] = useState<Record<string, string>>({});
  const [busyId, setBusyId] = useState<string | null>(null);
  const memberMap = new Map(members.map((m) => [m.id, m]));

  const sorted = [...tasks].sort((a, b) => {
    if (a.status === "needs_approval" && b.status !== "needs_approval") return -1;
    if (b.status === "needs_approval" && a.status !== "needs_approval") return 1;
    return b.updated_at.localeCompare(a.updated_at);
  });

  const runAction = async (taskId: string, fn: () => Promise<void>) => {
    setBusyId(taskId);
    try {
      await fn();
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div className="office-tab-pane">
      {sorted.length === 0 && <div className="office-empty">Chưa có lệnh nào trong phòng.</div>}
      {sorted.map((t) => {
        const assignee = t.assignee_member_id ? memberMap.get(t.assignee_member_id) : null;
        const outputText = t.linked_result?.output?.text || t.linked_result?.output?.notes || "";
        const files = t.linked_result?.output?.files ?? [];

        return (
          <div key={t.id} className={`office-card status-${t.status}`}>
            <div className="office-card-head">
              <strong>
                {t.urgent ? "🔥 " : ""}
                {t.title}
              </strong>
              <span className={`office-state-badge status-${t.status}`}>{t.status}</span>
            </div>
            <div className="office-card-meta">
              <span>Người nhận: {assignee?.display_name ?? "—"}</span>
              <span>
                {t.done_count}/{t.total_count}
              </span>
            </div>

            {outputText && <pre className="office-result-preview">{outputText}</pre>}
            {files.length > 0 && (
              <div className="office-files-row">
                {files.map((f, idx) => (
                  <a
                    key={idx}
                    href={f.url}
                    target="_blank"
                    rel="noreferrer"
                    className="office-file-chip"
                  >
                    {f.name || "Tệp đính kèm"}
                  </a>
                ))}
              </div>
            )}

            {t.status === "needs_approval" && (
              <div className="office-review-box">
                <input
                  type="text"
                  className="office-input"
                  placeholder="Ghi chú nếu từ chối..."
                  value={rejectNotes[t.id] ?? ""}
                  onChange={(e) =>
                    setRejectNotes((prev) => ({ ...prev, [t.id]: e.target.value }))
                  }
                />
                <div className="office-actions-row">
                  <button
                    type="button"
                    className="office-btn-approve"
                    disabled={busyId === t.id}
                    onClick={() => runAction(t.id, () => onApprove(t.id))}
                  >
                    ✓ DUYỆT
                  </button>
                  <button
                    type="button"
                    className="office-btn-reject"
                    disabled={busyId === t.id}
                    onClick={() =>
                      runAction(t.id, () => onReject(t.id, rejectNotes[t.id] ?? ""))
                    }
                  >
                    ✕ TỪ CHỐI
                  </button>
                  <button
                    type="button"
                    className="office-btn-sm"
                    disabled={busyId === t.id}
                    onClick={() => runAction(t.id, () => onLlmReview(t.id))}
                  >
                    LLM DUYỆT
                  </button>
                </div>
              </div>
            )}

            {(t.status === "working" || t.status === "waiting" || t.status === "rejected") && (
              <div className="office-actions-row">
                <button
                  type="button"
                  className="office-btn-sm"
                  disabled={busyId === t.id}
                  onClick={() => runAction(t.id, () => onRemind(t.id))}
                >
                  NHẮC @{assignee?.login_handle || assignee?.display_name || "agent"}
                </button>
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}
