import type { OfficeMember, OfficeTask } from "../../types";

interface OfficeMissionBoardTabProps {
  members: OfficeMember[];
  tasks: OfficeTask[];
  approvedDocsCount: number;
}

export function OfficeMissionBoardTab({
  members,
  tasks,
  approvedDocsCount,
}: OfficeMissionBoardTabProps) {
  const isMemberWorking = (m: (typeof members)[number]) =>
    m.live_status === "working" ||
    tasks.some((t) => t.assignee_member_id === m.id && t.status === "working");
  const working = members.filter(isMemberWorking).length;
  const sleeping = members.filter(
    (m) => !isMemberWorking(m) && (m.live_status === "sleeping" || m.muse_online === false),
  ).length;
  const presenting = tasks.filter((t) => t.status === "needs_approval").length;
  const rejected = tasks.filter((t) => t.status === "rejected").length;

  return (
    <div className="office-tab-pane">
      <div className="office-kpi-grid">
        <div className="office-kpi">
          <span className="office-kpi-val">{working}</span>
          <span className="office-kpi-lbl">Đang làm</span>
        </div>
        <div className="office-kpi">
          <span className="office-kpi-val">{sleeping}</span>
          <span className="office-kpi-lbl">Đang ngủ</span>
        </div>
        <div className="office-kpi">
          <span className="office-kpi-val">{presenting}</span>
          <span className="office-kpi-lbl">Chờ duyệt</span>
        </div>
        <div className="office-kpi">
          <span className="office-kpi-val">{approvedDocsCount}</span>
          <span className="office-kpi-lbl">Đã duyệt</span>
        </div>
      </div>

      {rejected > 0 && (
        <div className="office-card status-rejected">
          <strong>{rejected}</strong> công việc đang bị từ chối / cần làm lại.
        </div>
      )}

      <div className="office-table-wrap">
        <table className="office-table">
          <thead>
            <tr>
              <th>Thành viên</th>
              <th>Khu vực</th>
              <th>Trạng thái</th>
            </tr>
          </thead>
          <tbody>
            {members.map((m) => (
              <tr key={m.id}>
                <td>{m.display_name}</td>
                <td>
                  {m.live_status === "sleeping" || m.muse_online === false
                    ? "Giường tầng"
                    : m.live_status === "presenting" || m.live_status === "briefing"
                      ? "Phòng họp"
                      : "Phòng làm việc"}
                </td>
                <td>{m.live_status ?? (m.muse_online === false ? "sleeping" : "idle_awake")}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
