import { useCallback, useEffect, useRef, useState } from "react";
import {
  fetchUsageReports,
  getOfficeRoom,
  updateOfficeRoom,
  type UsageReport,
} from "../../lib/api";
import type { Muse, OfficeRoomSnapshot, OpenAIAgent, ToolProject } from "../../types";
import { ConversationRoom } from "../views/ConversationRoom";
import { OfficeCanvas3D } from "./OfficeCanvas3D";
import { playOfficeSound } from "./officeSound";
import { ChevronLeftIcon, PanelRightIcon, XIcon } from "../common/Icons";
import "./Office3DView.css";

interface Office3DViewProps {
  project: ToolProject;
  muses: Muse[];
  openaiAgents: OpenAIAgent[];
  onBack: () => void;
}

export function Office3DView({ project, muses, openaiAgents, onBack }: Office3DViewProps) {
  const [snapshot, setSnapshot] = useState<OfficeRoomSnapshot | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [usageReports, setUsageReports] = useState<Map<string, UsageReport>>(new Map());
  const [selectedMemberId, setSelectedMemberId] = useState<string | null>(null);
  const [chatOpen, setChatOpen] = useState(() => window.matchMedia("(min-width: 1100px)").matches);
  const prevPresentingCountRef = useRef(0);
  const loadingRef = useRef(false);
  useEffect(() => {
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") setChatOpen(false);
    };
    window.addEventListener("keydown", closeOnEscape);
    return () => window.removeEventListener("keydown", closeOnEscape);
  }, []);

  const loadRoom = useCallback(async () => {
    if (loadingRef.current) return;
    loadingRef.current = true;
    try {
      const res = await getOfficeRoom(project.id);
      if (res.snapshot) {
        setSnapshot(res.snapshot);
        setLoadError(null);
        const presentingCount = res.snapshot.members.filter(
          (m) => m.member_kind !== "openai" && m.live_status === "presenting",
        ).length;
        if (
          res.snapshot.room.sound_enabled &&
          presentingCount > prevPresentingCountRef.current
        ) {
          playOfficeSound("needs_approval");
        }
        prevPresentingCountRef.current = presentingCount;
      } else {
        setLoadError(res.error || "Không thể tải phòng làm việc");
      }
    } finally {
      loadingRef.current = false;
    }
  }, [project.id]);

  useEffect(() => {
    void loadRoom();
    const timer = setInterval(() => void loadRoom(), 2000);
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
  const staffMembers = members.filter(
    (m) => m.member_kind !== "openai" && m.id !== director?.id,
  );
  const tasks = snapshot?.tasks ?? [];
  const soundEnabled = room?.sound_enabled ?? true;
  const briefingActive = Boolean(room?.briefing_active);

  const receivingCount = staffMembers.filter((m) => m.live_status === "receiving").length;
  const isMemberWorking = (m: (typeof staffMembers)[number]) =>
    m.live_status === "working" ||
    tasks.some((t) => t.assignee_member_id === m.id && t.status === "working");
  const workingCount = staffMembers.filter(isMemberWorking).length;
  const presentingCount = staffMembers.filter((m) => m.live_status === "presenting").length;
  const sleepingCount = staffMembers.filter(
    (m) =>
      m.live_status !== "receiving" &&
      m.live_status !== "presenting" &&
      !isMemberWorking(m) &&
      (m.live_status === "sleeping" || m.muse_online === false),
  ).length;
  const idleCount = Math.max(
    0,
    staffMembers.length - receivingCount - workingCount - presentingCount - sleepingCount,
  );

  const handleToggleSound = async () => {
    await updateOfficeRoom(project.id, { sound_enabled: !soundEnabled });
    await loadRoom();
  };

  const conversation = snapshot?.conversation ?? null;
  const chatProject = snapshot?.chatProject ?? null;

  return (
    <div className={`office3d-root${chatOpen ? " is-chat-open" : ""}`}>
      <header className="office3d-topbar">
        <div className="office3d-topbar-left">
          <button type="button" className="office-btn-sm office3d-back" onClick={onBack} title="Về Studio" aria-label="Về Studio">
            <ChevronLeftIcon size={16} /><span>Studio</span>
          </button>
          <h2 className="office3d-title">{room?.room_title || project.name || "Agent Office 3D"}</h2>
          <span className="office3d-stats">
            {receivingCount > 0 ? `${receivingCount} Nhận việc · ` : ""}
            {workingCount} Đang làm · {presentingCount > 0 ? `${presentingCount} Trình kết quả · ` : ""}
            {idleCount} Rảnh · {sleepingCount} Ngủ
          </span>
        </div>

        <div className="office3d-topbar-right">
          <button type="button" className="office-btn-sm" onClick={handleToggleSound}>
            {soundEnabled ? "🔊 ÂM THANH: BẬT" : "🔇 ÂM THANH: TẮT"}
          </button>
          <button type="button" className="office-btn-sm office3d-chat-toggle"
            aria-label={chatOpen ? "Đóng chat" : "Mở chat"}
            title={chatOpen ? "Đóng chat" : "Mở chat"}
            aria-expanded={chatOpen} aria-controls="office-project-chat"
            onClick={() => setChatOpen((open) => !open)}>
            <PanelRightIcon size={18} />
          </button>
        </div>
      </header>

      {loadError && (
        <div className="office3d-error-banner" role="alert">
          <span>⚠️ Lỗi tải văn phòng: {loadError}</span>
          <button type="button" className="office-btn-sm" onClick={() => void loadRoom()}>
            Thử lại
          </button>
        </div>
      )}

      <div className="office3d-body">
        <div className="office3d-canvas-pane">
          <OfficeCanvas3D
            director={director}
            members={staffMembers}
            tasks={tasks}
            briefingActive={briefingActive}
            approvedDocsCount={snapshot?.approvedDocsCount ?? 0}
            usageReports={usageReports}
            selectedMemberId={selectedMemberId}
            onSelectMember={setSelectedMemberId}
          />
        </div>

        <aside id="office-project-chat" hidden={!chatOpen}
          className="office3d-drawer office3d-chat-sidebar" aria-label="Khung chat dự án">
          <div className="office3d-chat-head">
            <span title={conversation?.title}>{conversation?.title || "Chat dự án"}</span>
            <button type="button" className="office-btn-sm office3d-chat-close" title="Đóng chat"
              aria-label="Đóng chat" onClick={() => setChatOpen(false)}>
              <XIcon size={16} />
            </button>
          </div>
          {conversation && chatProject ? (
            <ConversationRoom
              key={conversation.id}
              embedded
              project={chatProject}
              conversation={conversation}
              muses={muses}
              openaiAgents={openaiAgents}
              inspectorOpen={false}
              onToggleInspector={() => {}}
              onPathsChange={() => {}}
              onConversationDeleted={() => {}}
              onConversationUpdated={() => void loadRoom()}
              onMessageSent={() => void loadRoom()}
              onThreadActivity={() => void loadRoom()}
            />
          ) : (
            <div className="office-empty">
              {snapshot ? "Chưa có khung chat đi kèm cho dự án này." : "Đang tải khung chat dự án..."}
            </div>
          )}
        </aside>
      </div>
    </div>
  );
}
