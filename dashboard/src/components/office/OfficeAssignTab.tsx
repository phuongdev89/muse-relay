import { useState } from "react";
import type { OfficeMember } from "../../types";

interface OfficeAssignTabProps {
  members: OfficeMember[];
  initialAssigneeId?: string | null;
  onCreateTask: (body: {
    title: string;
    task_type: string;
    urgent: boolean;
    assignee_member_id: string;
    total_count: number;
    source_ref: string;
    dest_ref: string;
    dispatch_to_muse: boolean;
    action: "chat" | "image" | "video";
  }) => Promise<void>;
}

export function OfficeAssignTab({
  members,
  initialAssigneeId,
  onCreateTask,
}: OfficeAssignTabProps) {
  const museMembers = members.filter((m) => m.member_kind === "muse");
  const [assigneeId, setAssigneeId] = useState(
    initialAssigneeId || museMembers[0]?.id || "",
  );
  const [title, setTitle] = useState("");
  const [taskType, setTaskType] = useState("general");
  const [action, setAction] = useState<"chat" | "image" | "video">("chat");
  const [urgent, setUrgent] = useState(false);
  const [totalCount, setTotalCount] = useState(1);
  const [sourceRef, setSourceRef] = useState("");
  const [destRef, setDestRef] = useState("");
  const [dispatchToMuse, setDispatchToMuse] = useState(true);
  const [submitting, setSubmitting] = useState(false);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!title.trim() || !assigneeId) return;
    setSubmitting(true);
    try {
      await onCreateTask({
        title: title.trim(),
        task_type: taskType,
        urgent,
        assignee_member_id: assigneeId,
        total_count: totalCount,
        source_ref: sourceRef.trim(),
        dest_ref: destRef.trim(),
        dispatch_to_muse: dispatchToMuse,
        action,
      });
      setTitle("");
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <form className="office-tab-pane office-form" onSubmit={handleSubmit}>
      <div className="office-briefing-notice">
        Phòng họp đang mở: các Muse đang thức đã tập trung nghe giao việc.
      </div>

      <label className="office-field">
        <span>Người nhận</span>
        <select
          className="office-input"
          value={assigneeId}
          onChange={(e) => setAssigneeId(e.target.value)}
        >
          {museMembers.map((m) => (
            <option key={m.id} value={m.id}>
              {m.display_name} ({m.muse_online === false ? "Đang ngủ" : "Sẵn sàng"})
            </option>
          ))}
        </select>
      </label>

      <label className="office-field">
        <span>Nội dung công việc</span>
        <textarea
          className="office-input"
          rows={3}
          required
          placeholder="Nhập lệnh giao việc..."
          value={title}
          onChange={(e) => setTitle(e.target.value)}
        />
      </label>

      <div className="office-grid-2">
        <label className="office-field">
          <span>Loại việc</span>
          <input
            type="text"
            className="office-input"
            value={taskType}
            onChange={(e) => setTaskType(e.target.value)}
          />
        </label>

        <label className="office-field">
          <span>Kênh thực thi</span>
          <select
            className="office-input"
            value={action}
            onChange={(e) => setAction(e.target.value as "chat" | "image" | "video")}
          >
            <option value="chat">Chat / Text</option>
            <option value="image">Image</option>
            <option value="video">Video</option>
          </select>
        </label>
      </div>

      <div className="office-grid-2">
        <label className="office-field">
          <span>Số lượng</span>
          <input
            type="number"
            min={1}
            className="office-input"
            value={totalCount}
            onChange={(e) => setTotalCount(Math.max(1, Number(e.target.value) || 1))}
          />
        </label>
        <label className="office-field">
          <span>Nguyên liệu (gw://)</span>
          <input
            type="text"
            className="office-input"
            placeholder="gw://..."
            value={sourceRef}
            onChange={(e) => setSourceRef(e.target.value)}
          />
        </label>
      </div>

      <label className="office-field">
        <span>Đích lưu / Ghi chú</span>
        <input
          type="text"
          className="office-input"
          value={destRef}
          onChange={(e) => setDestRef(e.target.value)}
        />
      </label>

      <label className="office-checkbox">
        <input
          type="checkbox"
          checked={urgent}
          onChange={(e) => setUrgent(e.target.checked)}
        />
        <span>URGENT (Ưu tiên cao)</span>
      </label>

      <label className="office-checkbox">
        <input
          type="checkbox"
          checked={dispatchToMuse}
          onChange={(e) => setDispatchToMuse(e.target.checked)}
        />
        <span>Gửi lệnh thật tới Muse qua Relay</span>
      </label>

      <button type="submit" className="office-btn-primary" disabled={submitting || !assigneeId}>
        {submitting ? "Đang giao việc..." : "Giao việc & Giải tán họp"}
      </button>
    </form>
  );
}
