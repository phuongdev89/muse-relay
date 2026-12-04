import type { UsageReport } from "../../lib/api";
import type { OfficeMember, OfficeTask } from "../../types";

interface OfficeMembersTabProps {
  director: OfficeMember | null;
  members: OfficeMember[];
  tasks: OfficeTask[];
  usageReports?: Map<string, UsageReport>;
  selectedMemberId: string | null;
  onSelectMember: (memberId: string) => void;
  onAssignToMember: (memberId: string) => void;
}

const STATE_LABELS: Record<string, string> = {
  working: "Đang gõ máy",
  sleeping: "Đang ngủ ở giường tầng",
  idle_awake: "Đang ngồi chơi",
  presenting: "Đang trình bày",
  briefing: "Đang họp giao việc",
};

export function OfficeMembersTab({
  director,
  members,
  tasks,
  usageReports,
  selectedMemberId,
  onSelectMember,
  onAssignToMember,
}: OfficeMembersTabProps) {
  const list = director
    ? [director, ...members.filter((m) => m.id !== director.id)]
    : members;

  return (
    <div className="office-tab-pane">
      {list.length === 0 && (
        <div className="office-empty">Chưa có thành viên nào. Hãy thêm ở tab QUẢN LÝ.</div>
      )}
      {list.map((m) => {
        const activeTasks = tasks.filter(
          (t) => t.assignee_member_id === m.id && t.status !== "done" && t.status !== "approved",
        );
        const isWorking =
          m.live_status === "working" ||
          activeTasks.some((t) => t.status === "working");
        const state = isWorking
          ? "working"
          : (m.live_status ?? (m.muse_online === false ? "sleeping" : "idle_awake"));
        const report = usageReports?.get(m.member_ref.toLowerCase());

        return (
          <div
            key={m.id}
            className={`office-card ${selectedMemberId === m.id ? "is-selected" : ""}`}
            onClick={() => onSelectMember(m.id)}
          >
            <div className="office-card-head">
              <div className="office-card-title">
                <span
                  className="office-color-swatch"
                  style={{ backgroundColor: m.avatar_color || "#38bdf8" }}
                />
                <strong>{m.display_name}</strong>
                {m.member_kind === "openai" && <span className="office-pill">Giám đốc LLM</span>}
              </div>
              <span className={`office-state-badge status-${state}`}>
                {STATE_LABELS[state] ?? state}
              </span>
            </div>
            <div className="office-card-meta">
              <span>{m.role_label || m.login_handle || m.member_ref.slice(0, 8)}</span>
              {report && (
                <span>
                  Quota: {Math.round(report.weeklyUsedPercent)}% · {report.weeklyResetAt}
                </span>
              )}
            </div>
            <div className="office-card-meta">
              <span>Việc đang giữ: {activeTasks.length}</span>
              {m.member_kind !== "openai" && (
                <button
                  type="button"
                  className="office-btn-sm"
                  onClick={(e) => {
                    e.stopPropagation();
                    onAssignToMember(m.id);
                  }}
                >
                  Giao việc
                </button>
              )}
            </div>
          </div>
        );
      })}
    </div>
  );
}
