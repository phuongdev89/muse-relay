import { isChatAgent } from "../../lib/imageAgents";
import { useState } from "react";
import type { Muse, OfficeMember, OpenAIAgent } from "../../types";

interface OfficeManageTabProps {
  members: OfficeMember[];
  muses: Muse[];
  openaiAgents: OpenAIAgent[];
  onAddMember: (body: {
    member_kind: "muse" | "openai" | "human";
    member_ref: string;
    display_name: string;
    avatar_color: string;
    desk_slot: number;
    bunk_slot: number;
  }) => Promise<void>;
  onUpdateMember: (
    memberId: string,
    patch: { avatar_color?: string; desk_slot?: number; bunk_slot?: number },
  ) => Promise<void>;
  onDeleteMember: (memberId: string) => Promise<void>;
}

export function OfficeManageTab({
  members,
  muses,
  openaiAgents: allOpenaiAgents,
  onAddMember,
  onUpdateMember,
  onDeleteMember,
}: OfficeManageTabProps) {
  const openaiAgents = allOpenaiAgents.filter(isChatAgent);
  const [kind, setKind] = useState<"muse" | "openai">("muse");
  const [refId, setRefId] = useState(muses[0]?.recipient ?? "");
  const [color, setColor] = useState("#38bdf8");
  const [deskSlot, setDeskSlot] = useState(members.length);
  const [bunkSlot, setBunkSlot] = useState(members.length);
  const [busy, setBusy] = useState(false);

  const handleAdd = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!refId) return;
    const displayName =
      kind === "muse"
        ? muses.find((m) => m.recipient === refId)?.name || refId
        : openaiAgents.find((a) => a.id === refId)?.name || refId;
    setBusy(true);
    try {
      await onAddMember({
        member_kind: kind,
        member_ref: refId,
        display_name: displayName,
        avatar_color: color,
        desk_slot: deskSlot,
        bunk_slot: bunkSlot,
      });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="office-tab-pane">
      <form className="office-form" onSubmit={handleAdd}>
        <div className="office-grid-2">
          <label className="office-field">
            <span>Loại</span>
            <select
              className="office-input"
              value={kind}
              onChange={(e) => {
                const next = e.target.value as "muse" | "openai";
                setKind(next);
                setRefId(
                  next === "muse" ? muses[0]?.recipient ?? "" : openaiAgents[0]?.id ?? "",
                );
              }}
            >
              <option value="muse">Muse (Nhân viên)</option>
              <option value="openai">OpenAI Agent (Giám đốc)</option>
            </select>
          </label>
          <label className="office-field">
            <span>Màu Avatar</span>
            <input
              type="color"
              className="office-input"
              value={color}
              onChange={(e) => setColor(e.target.value)}
            />
          </label>
        </div>

        <label className="office-field">
          <span>Chọn {kind === "muse" ? "Muse" : "OpenAI Agent"}</span>
          <select
            className="office-input"
            value={refId}
            onChange={(e) => setRefId(e.target.value)}
          >
            {kind === "muse"
              ? muses.map((m) => (
                  <option key={m.recipient} value={m.recipient}>
                    {m.name || m.recipient}
                  </option>
                ))
              : openaiAgents.map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.name}
                  </option>
                ))}
          </select>
        </label>

        <div className="office-grid-2">
          <label className="office-field">
            <span>Bàn số</span>
            <input
              type="number"
              min={0}
              max={11}
              className="office-input"
              value={deskSlot}
              onChange={(e) => setDeskSlot(Number(e.target.value) || 0)}
            />
          </label>
          <label className="office-field">
            <span>Giường số</span>
            <input
              type="number"
              min={0}
              max={11}
              className="office-input"
              value={bunkSlot}
              onChange={(e) => setBunkSlot(Number(e.target.value) || 0)}
            />
          </label>
        </div>

        <button type="submit" className="office-btn-primary" disabled={busy || !refId}>
          {busy ? "Đang thêm..." : "+ Thêm vào phòng"}
        </button>
      </form>

      <div className="office-manage-list">
        {members.map((m) => (
          <div key={m.id} className="office-card">
            <div className="office-card-head">
              <strong>{m.display_name}</strong>
              <button
                type="button"
                className="office-btn-reject"
                onClick={() => onDeleteMember(m.id)}
              >
                Xóa
              </button>
            </div>
            <div className="office-grid-2">
              <label className="office-field">
                <span>Màu</span>
                <input
                  type="color"
                  value={m.avatar_color || "#38bdf8"}
                  onChange={(e) => onUpdateMember(m.id, { avatar_color: e.target.value })}
                />
              </label>
              <label className="office-field">
                <span>Bàn #{m.desk_slot}</span>
                <input
                  type="number"
                  min={0}
                  max={11}
                  className="office-input"
                  value={m.desk_slot}
                  onChange={(e) =>
                    onUpdateMember(m.id, { desk_slot: Number(e.target.value) || 0 })
                  }
                />
              </label>
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}
