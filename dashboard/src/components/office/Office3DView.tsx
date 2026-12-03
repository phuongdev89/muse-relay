import { useCallback, useEffect, useRef, useState } from "react";
import {
  addOfficeMember,
  createOfficeTask,
  deleteOfficeMember,
  fetchUsageReports,
  getOfficeRoom,
  llmReviewOfficeTask,
  remindOfficeTask,
  reviewOfficeTask,
  updateOfficeMember,
  updateOfficeRoom,
  type UsageReport,
} from "../../lib/api";
import type { Muse, OfficeRoomSnapshot, OpenAIAgent, ToolProject } from "../../types";
import { toast } from "../common/ui";
import { OfficeAssignTab } from "./OfficeAssignTab";
import { OfficeCanvas3D } from "./OfficeCanvas3D";
import { OfficeChatTab } from "./OfficeChatTab";
import { OfficeCommandBoardTab } from "./OfficeCommandBoardTab";
import { OfficeManageTab } from "./OfficeManageTab";
import { OfficeMembersTab } from "./OfficeMembersTab";
import { OfficeMissionBoardTab } from "./OfficeMissionBoardTab";
import { playOfficeSound } from "./officeSound";
import "./Office3DView.css";

type OfficeTab = "members" | "command" | "assign" | "mission" | "chat" | "manage";

interface Office3DViewProps {
  project: ToolProject;
  muses: Muse[];
  openaiAgents: OpenAIAgent[];
  onBack: () => void;
}

export function Office3DView({ project, muses, openaiAgents, onBack }: Office3DViewProps) {
  const [snapshot, setSnapshot] = useState<OfficeRoomSnapshot | null>(null);
  const [usageReports, setUsageReports] = useState<Map<string, UsageReport>>(new Map());
  const [activeTab, setActiveTab] = useState<OfficeTab>("members");
  const [selectedMemberId, setSelectedMemberId] = useState<string | null>(null);
  const [assignTargetId, setAssignTargetId] = useState<string | null>(null);
  const prevPendingCountRef = useRef(0);

  const loadRoom = useCallback(async () => {
    const res = await getOfficeRoom(project.id);
    if (res.snapshot) {
      setSnapshot(res.snapshot);
      const pendingCount = res.snapshot.pendingApprovals.length;
      if (
        res.snapshot.room.sound_enabled &&
        pendingCount > prevPendingCountRef.current
      ) {
        playOfficeSound("needs_approval");
      }
      prevPendingCountRef.current = pendingCount;
    }
  }, [project.id]);

  useEffect(() => {
    loadRoom();
    const timer = setInterval(loadRoom, 4000);
    return () => clearInterval(timer);
  }, [loadRoom]);

  useEffect(() => {
    fetchUsageReports().then((res) => {
      if (res.reports) setUsageReports(res.reports);
    });
  }, []);

  const room = snapshot?.room;
  const director = snapshot?.director ?? null;
  const members = snapshot?.members ?? [];
  const tasks = snapshot?.tasks ?? [];
  const pendingApprovals = snapshot?.pendingApprovals ?? [];
  const soundEnabled = room?.sound_enabled ?? true;
  const briefingActive = activeTab === "assign" || Boolean(room?.briefing_active);

  const workingCount = members.filter((m) => m.live_status === "working").length;
  const sleepingCount = members.filter(
    (m) => m.live_status === "sleeping" || m.muse_online === false,
  ).length;
  const idleCount = Math.max(0, members.length - workingCount - sleepingCount);

  const handleToggleSound = async () => {
    await updateOfficeRoom(project.id, { sound_enabled: !soundEnabled });
    await loadRoom();
  };

  const handleApprove = async (taskId: string) => {
    const res = await reviewOfficeTask(taskId, { decision: "approve" });
    if (res.ok) {
      if (soundEnabled) playOfficeSound("approve");
      toast("Đã duyệt & đặt tài liệu lên bàn Giám đốc");
      await loadRoom();
    } else {
      toast(res.error || "Lỗi duyệt bài");
    }
  };

  const handleReject = async (taskId: string, note: string) => {
    const res = await reviewOfficeTask(taskId, { decision: "reject", review_note: note });
    if (res.ok) {
      if (soundEnabled) playOfficeSound("reject");
      toast("Đã từ chối & trả về làm lại");
      await loadRoom();
    } else {
      toast(res.error || "Lỗi từ chối");
    }
  };

  const handleLlmReview = async (taskId: string) => {
    const res = await llmReviewOfficeTask(taskId);
    if (res.ok) {
      toast(res.suggestion || `LLM đề xuất: ${res.decision ?? "done"}`);
      await loadRoom();
    } else {
      toast(res.error || "LLM review thất bại");
    }
  };

  const handleRemind = async (taskId: string) => {
    const res = await remindOfficeTask(taskId);
    toast(res.ok ? "Đã gửi nhắc nhở vào chat phòng" : res.error || "Lỗi gửi nhắc");
  };

  return (
    <div className="office3d-root">
      <header className="office3d-topbar">
        <div className="office3d-topbar-left">
          <button type="button" className="office-btn-sm" onClick={onBack}>
            ← Studio
          </button>
          <h2 className="office3d-title">{room?.room_title || project.name || "Agent Office 3D"}</h2>
          <span className="office3d-stats">
            {workingCount} Đang làm · {sleepingCount} Ngủ · {idleCount} Rảnh ·{" "}
            {pendingApprovals.length} Chờ duyệt
          </span>
        </div>

        <div className="office3d-topbar-right">
          {pendingApprovals.length > 0 && (
            <button
              type="button"
              className="office3d-alert-banner"
              onClick={() => setActiveTab("command")}
            >
              ⚡ {pendingApprovals.length} kết quả đang trình bày — Chờ duyệt
            </button>
          )}
          <button type="button" className="office-btn-sm" onClick={handleToggleSound}>
            {soundEnabled ? "🔊 ÂM THANH: BẬT" : "🔇 ÂM THANH: TẮT"}
          </button>
        </div>
      </header>

      <div className="office3d-body">
        <div className="office3d-canvas-pane">
          <OfficeCanvas3D
            director={director}
            members={members}
            tasks={tasks}
            briefingActive={briefingActive}
            approvedDocsCount={snapshot?.approvedDocsCount ?? 0}
            usageReports={usageReports}
            selectedMemberId={selectedMemberId}
            onSelectMember={setSelectedMemberId}
          />
        </div>

        <aside className="office3d-drawer">
          <nav className="office3d-tabs">
            {(
              [
                ["members", "THÀNH VIÊN"],
                ["command", `BẢNG LỆNH${pendingApprovals.length ? ` (${pendingApprovals.length})` : ""}`],
                ["assign", "GIAO VIỆC"],
                ["mission", "MISSION BOARD"],
                ["chat", "CHAT"],
                ["manage", "QUẢN LÝ"],
              ] as Array<[OfficeTab, string]>
            ).map(([id, label]) => (
              <button
                key={id}
                type="button"
                className={`office3d-tab ${activeTab === id ? "is-active" : ""}`}
                onClick={() => setActiveTab(id)}
              >
                {label}
              </button>
            ))}
          </nav>

          <div className="office3d-drawer-content">
            {activeTab === "members" && (
              <OfficeMembersTab
                director={director}
                members={members}
                tasks={tasks}
                usageReports={usageReports}
                selectedMemberId={selectedMemberId}
                onSelectMember={setSelectedMemberId}
                onAssignToMember={(id) => {
                  setAssignTargetId(id);
                  setActiveTab("assign");
                }}
              />
            )}
            {activeTab === "command" && (
              <OfficeCommandBoardTab
                tasks={tasks}
                members={members}
                onApprove={handleApprove}
                onReject={handleReject}
                onLlmReview={handleLlmReview}
                onRemind={handleRemind}
              />
            )}
            {activeTab === "assign" && (
              <OfficeAssignTab
                members={members}
                initialAssigneeId={assignTargetId}
                onCreateTask={async (body) => {
                  const res = await createOfficeTask(project.id, body);
                  if (res.task) {
                    toast("Đã giao việc!");
                    setActiveTab("command");
                    await loadRoom();
                  } else {
                    toast(res.error || "Lỗi giao việc");
                  }
                }}
              />
            )}
            {activeTab === "mission" && (
              <OfficeMissionBoardTab
                members={members}
                tasks={tasks}
                approvedDocsCount={snapshot?.approvedDocsCount ?? 0}
              />
            )}
            {activeTab === "chat" && (
              <OfficeChatTab
                conversationId={room?.conversation_id ?? null}
                members={members}
              />
            )}
            {activeTab === "manage" && (
              <OfficeManageTab
                members={members}
                muses={muses}
                openaiAgents={openaiAgents}
                onAddMember={async (body) => {
                  const res = await addOfficeMember(project.id, body);
                  if (res.member) await loadRoom();
                  else toast(res.error || "Lỗi thêm thành viên");
                }}
                onUpdateMember={async (id, patch) => {
                  await updateOfficeMember(id, patch);
                  await loadRoom();
                }}
                onDeleteMember={async (id) => {
                  await deleteOfficeMember(id);
                  await loadRoom();
                }}
              />
            )}
          </div>
        </aside>
      </div>
    </div>
  );
}
