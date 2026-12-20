import { OfficeProductionLogs } from "./OfficeProductionLogs";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { fetchUsageReports, getOfficeFleet, type UsageReport } from "../../lib/api";
import { getConfig } from "../../lib/config";
import { tNow, useLang, type I18nKey } from "../../lib/i18n";
import type { Muse4aiAccount } from "../../lib/muse4ai";
import type { Muse, OfficeMember, OfficeRoomSnapshot } from "../../types";
import { OfficeCanvas3D, type OfficeCameraPreset } from "./OfficeCanvas3D";
import { playOfficeSound } from "./officeSound";
import "./Office3DView.css";

const OFFICE_SOUND_KEY = "mr_office_sound";

const CAMERA_PRESETS: ReadonlyArray<{ id: OfficeCameraPreset; labelKey: I18nKey }> = [
  { id: "overview", labelKey: "office3d.cam.overview" },
  { id: "workroom", labelKey: "office3d.cam.workroom" },
  { id: "executive", labelKey: "office3d.cam.executive" },
  { id: "canteen", labelKey: "office3d.cam.canteen" },
];

function readOfficeSoundPref(): boolean {
  try {
    return localStorage.getItem(OFFICE_SOUND_KEY) !== "false";
  } catch {
    return true;
  }
}

interface Office3DViewProps {
  muses: Muse[];
  m4aAccounts?: Muse4aiAccount[];
  m4aError?: string;
  onRefreshM4a?: () => void;
  usageReports?: Map<string, UsageReport>;
  onOpenMuse?: (recipient: string) => void;
}

export function Office3DView({
  muses,
  m4aAccounts,
  m4aError,
  onRefreshM4a,
  usageReports: propUsageReports,
  onOpenMuse,
}: Office3DViewProps) {
  const { t, lang } = useLang();
  const m4aMode = m4aAccounts !== undefined;
  const [logsOpen, setLogsOpen] = useState(false);
  const [snapshot, setSnapshot] = useState<OfficeRoomSnapshot | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [fetchedUsageReports, setFetchedUsageReports] = useState<Map<string, UsageReport>>(
    new Map(),
  );
  const [selectedMemberId, setSelectedMemberId] = useState<string | null>(null);
  const [soundEnabled, setSoundEnabled] = useState<boolean>(() => readOfficeSoundPref());
  const [cameraPreset, setCameraPreset] = useState<OfficeCameraPreset | null>("overview");
  const [cameraPresetSeq, setCameraPresetSeq] = useState(0);

  const soundEnabledRef = useRef(soundEnabled);
  soundEnabledRef.current = soundEnabled;
  const prevPresentingCountRef = useRef(0);
  const loadingRef = useRef(false);

  const handleSelectCameraPreset = useCallback((preset: OfficeCameraPreset) => {
    setCameraPreset(preset);
    setCameraPresetSeq((s) => s + 1);
  }, []);

  const handleManualCameraControl = useCallback(() => {
    setCameraPreset((cur) => (cur === null ? cur : null));
  }, []);

  const loadOffice = useCallback(async () => {
    if (loadingRef.current) return;
    loadingRef.current = true;
    try {
      const res = await getOfficeFleet();
      if (res.snapshot) {
        setSnapshot(res.snapshot);
        setLoadError(null);
        const presentingCount = res.snapshot.members.filter(
          (m) => m.member_kind !== "openai" && m.live_status === "presenting",
        ).length;
        if (soundEnabledRef.current && presentingCount > prevPresentingCountRef.current) {
          playOfficeSound("needs_approval");
        }
        prevPresentingCountRef.current = presentingCount;
      } else {
        setLoadError(res.error || tNow("office3d.loadError"));
      }
    } finally {
      loadingRef.current = false;
    }
  }, []);

  useEffect(() => {
    if (m4aMode) return;
    if (!document.hidden) {
      void loadOffice();
    }
    const timer = setInterval(() => {
      if (!document.hidden) {
        void loadOffice();
      }
    }, 2000);
    const handleVisibilityChange = () => {
      if (!document.hidden) {
        void loadOffice();
      }
    };
    document.addEventListener("visibilitychange", handleVisibilityChange);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", handleVisibilityChange);
    };
  }, [loadOffice, m4aMode]);

  useEffect(() => {
    if (m4aMode || propUsageReports) return;
    let cancelled = false;
    void fetchUsageReports().then((res) => {
      if (!cancelled && res.reports) setFetchedUsageReports(res.reports);
    });
    return () => {
      cancelled = true;
    };
  }, [m4aMode, propUsageReports]);

  const usageReports = propUsageReports ?? fetchedUsageReports;
  const room = snapshot?.room;
  const director = snapshot?.director ?? null;
  const members = useMemo<OfficeMember[]>(() => {
    if (!m4aAccounts) return snapshot?.members ?? [];
    const palette = ["#799ff3", "#52c5a2", "#e1a652", "#bd93ed", "#ee818e"];
    return m4aAccounts.map((account, index) => {
      const jobs = (account.execution?.running_http ?? 0) + (account.execution?.running_ui ?? 0);
      return {
        id: account.id,
        project_id: "fleet",
        member_kind: "muse",
        member_ref: account.id,
        display_name: account.alias,
        login_handle: account.employee?.handle ?? account.alias,
        role_label: account.group ?? "",
        zone_id: "workroom",
        avatar_color: palette[index % palette.length],
        desk_slot: index,
        bunk_slot: index,
        mood_state: "neutral",
        mood_until: null,
        is_active: true,
        created_at: "",
        live_status: jobs > 0 ? "working" : account.available === false ? "sleeping" : "idle_awake",
        muse_online: account.available,
        active_jobs_count: jobs,
      };
    });
  }, [m4aAccounts, snapshot]);
  const staffMembers = useMemo(
    () => members.filter((m) => m.member_kind !== "openai" && m.id !== director?.id),
    [members, director?.id],
  );
  const tasks = snapshot?.tasks ?? [];
  const projects = snapshot?.projects ?? [];
  const guests = snapshot?.guests ?? projects;
  const recentApprovals = snapshot?.recentApprovals ?? [];
  const briefingActive = Boolean(room?.briefing_active);
  let configOwnerName = "";
  try {
    configOwnerName = getConfig().ownerDisplayName;
  } catch {
    configOwnerName = "";
  }
  const bossDisplayName =
    snapshot?.control_mode === "manual"
      ? snapshot.boss_name?.trim() || configOwnerName || "Owner"
      : director?.display_name || undefined;
  const secretaryDisplayName =
    snapshot?.control_mode === "manual"
      ? snapshot.secretary_name?.trim() || undefined
      : undefined;

  const isMemberWorking = (m: (typeof staffMembers)[number]) =>
    m.live_status === "working" ||
    tasks.some((task) => task.assignee_member_id === m.id && task.status === "working");

  const receivingCount = staffMembers.filter((m) => m.live_status === "receiving").length;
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

  const selectedMember = useMemo(
    () => (selectedMemberId ? staffMembers.find((m) => m.id === selectedMemberId) ?? null : null),
    [selectedMemberId, staffMembers],
  );

  const selectedRecipient = useMemo(() => {
    if (!selectedMember) return null;
    if (m4aMode) return selectedMember.member_ref;
    if (selectedMember.member_ref) {
      const matched = muses.find(
        (m) => m.recipient.toLowerCase() === selectedMember.member_ref.toLowerCase(),
      );
      return matched ? matched.recipient : selectedMember.member_ref;
    }
    return null;
  }, [selectedMember, muses, m4aMode]);

  const handleToggleSound = () => {
    setSoundEnabled((cur) => {
      const next = !cur;
      try {
        localStorage.setItem(OFFICE_SOUND_KEY, String(next));
      } catch {
        // ignore storage errors
      }
      return next;
    });
  };

  const error = m4aMode ? m4aError : loadError;
  const statParts: string[] = [];
  if (receivingCount > 0) statParts.push(t("office3d.stat.receiving", { count: receivingCount }));
  statParts.push(t("office3d.stat.working", { count: workingCount }));
  if (presentingCount > 0) statParts.push(t("office3d.stat.presenting", { count: presentingCount }));
  statParts.push(t("office3d.stat.idle", { count: idleCount }));
  statParts.push(t("office3d.stat.sleeping", { count: sleepingCount }));
  if (guests.length > 0) statParts.push(t("office3d.stat.guests", { count: guests.length }));

  return (
    <div className="office3d-root" style={{position: "relative"}}>
      {!m4aMode && logsOpen && <OfficeProductionLogs onClose={() => setLogsOpen(false)} />}
      <header className="office3d-topbar">
        <div className="office3d-topbar-left">
          <h2 className="office3d-title">{t("office3d.title")}</h2>
          <span className="office3d-stats">
            {(m4aMode || snapshot) && staffMembers.length === 0 && guests.length === 0
              ? t("office3d.emptyFleet")
              : statParts.join(" · ")}
          </span>
        </div>

        <div className="office3d-topbar-right">
          {!m4aMode && (
            <button type="button" className="office-btn-sm" aria-expanded={logsOpen} aria-controls="office-production-logs" onClick={() => setLogsOpen(open => !open)}>
              {lang === "vi" ? "Nhật ký" : "Logs"}
            </button>
          )}
          {selectedRecipient && onOpenMuse && (
            <button
              type="button"
              className="office-btn-sm"
              onClick={() => onOpenMuse(selectedRecipient)}
              title={selectedMember?.display_name}
            >
              {t("office3d.openMuse", { name: selectedMember?.display_name ?? selectedRecipient })}
            </button>
          )}
          <button
            type="button"
            className="office-btn-sm"
            aria-pressed={soundEnabled}
            onClick={handleToggleSound}
          >
            <span aria-hidden="true">{soundEnabled ? "🔊" : "🔇"}</span>{" "}
            <span>{t(soundEnabled ? "office3d.sound.on" : "office3d.sound.off")}</span>
          </button>
        </div>
      </header>

      {error && (
        <div className="office3d-error-banner" role="alert">
          <span>
            <span aria-hidden="true">⚠️</span>{" "}
            {t("office3d.loadErrorPrefix", { err: error })}
          </span>
          <button type="button" className="office-btn-sm" onClick={m4aMode ? onRefreshM4a : () => void loadOffice()}>
            {t("common.retry")}
          </button>
        </div>
      )}

      <div className="office3d-body">
        <div className="office3d-canvas-pane">
          <OfficeCanvas3D
            director={director}
            bossDisplayName={bossDisplayName}
            secretaryDisplayName={secretaryDisplayName}
            members={staffMembers}
            tasks={tasks}
            briefingActive={briefingActive}
            approvedDocsCount={snapshot?.approvedDocsCount ?? 0}
            projects={projects}
            guests={guests}
            recentApprovals={recentApprovals}
            usageReports={usageReports}
            selectedMemberId={selectedMemberId}
            onSelectMember={setSelectedMemberId}
            cameraPreset={cameraPreset}
            cameraPresetSeq={cameraPresetSeq}
            onManualCameraControl={handleManualCameraControl}
          />

          <div className="office3d-hint-pill" aria-hidden="true">
            {t("office3d.cam.hint")}
          </div>

          <div className="office3d-cam-hud" role="toolbar" aria-label={t("office3d.cam.aria")}>
            {CAMERA_PRESETS.map((preset) => {
              const active = cameraPreset === preset.id;
              return (
                <button
                  key={preset.id}
                  type="button"
                  className={`office3d-cam-btn${active ? " is-active" : ""}`}
                  aria-pressed={active}
                  onClick={() => handleSelectCameraPreset(preset.id)}
                >
                  {t(preset.labelKey)}
                </button>
              );
            })}
          </div>
        </div>
      </div>
    </div>
  );
}
