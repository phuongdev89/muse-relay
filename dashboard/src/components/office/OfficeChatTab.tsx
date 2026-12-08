import { useEffect, useState } from "react";
import { fetchGroupThread, sendGroupMessage } from "../../lib/api";
import { useLang } from "../../lib/i18n";
import type { GroupBubble, OfficeMember } from "../../types";
import { extractGatewayPathsFromText, ResourceCards } from "../chat/MessageBubble";
import { ErrorMsg } from "../common/ui";

interface OfficeChatTabProps {
  conversationId: string | null;
  members: OfficeMember[];
  initialBubbles?: GroupBubble[];
}

export function OfficeChatTab({ conversationId, members, initialBubbles }: OfficeChatTabProps) {
  const { t } = useLang();
  const [bubbles, setBubbles] = useState<GroupBubble[]>(initialBubbles ?? []);
  const [draft, setDraft] = useState("");
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState("");

  useEffect(() => {
    if (!conversationId) return;
    let alive = true;
    const load = async () => {
      const res = await fetchGroupThread(conversationId);
      if (alive && res.bubbles) setBubbles(res.bubbles);
    };
    load();
    const timer = setInterval(load, 4000);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [conversationId]);

  const mentionMatch = draft.match(/@([a-zA-Z0-9_-]*)$/);
  const mentionQuery = mentionMatch ? mentionMatch[1].toLowerCase() : null;
  const suggestions =
    mentionQuery !== null
      ? members.filter((m) =>
          (m.login_handle || m.display_name).toLowerCase().includes(mentionQuery),
        )
      : [];

  const insertMention = (handle: string) => {
    setDraft((prev) => prev.replace(/@([a-zA-Z0-9_-]*)$/, `@${handle} `));
  };

  const handleSend = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!conversationId || !draft.trim()) return;
    if (/cinemaflow/i.test(draft)) {
      setSendError(t("convRoom.cinemaFlowBannedErr"));
      return;
    }
    setSendError("");
    setSending(true);
    try {
      const { error } = await sendGroupMessage({
        groupId: conversationId,
        prompt: draft.trim(),
        ownerName: "Owner",
      });
      if (error) {
        setSendError(error);
        return;
      }
      setDraft("");
      const res = await fetchGroupThread(conversationId);
      if (res.bubbles) setBubbles(res.bubbles);
    } finally {
      setSending(false);
    }
  };

  if (!conversationId) {
    return (
      <div className="office-tab-pane">
        <div className="office-empty">
          Phòng này chưa gắn `conversation_id`. Hãy tạo hoặc gắn phòng chat ở tab QUẢN LÝ.
        </div>
      </div>
    );
  }

  return (
    <div className="office-tab-pane office-chat-pane">
      <div className="office-chat-list">
        {bubbles.length === 0 && <div className="office-empty">Chưa có tin nhắn nào.</div>}
        {bubbles.map((b, idx) => {
          const paths = [...new Set([...(b.paths ?? []), ...extractGatewayPathsFromText(b.text)])];
          const refPaths = b.refPaths ?? [];
          return (
            <div key={`${b.batchId}-${idx}`} className="office-chat-msg">
              <div className="office-chat-sender">{b.name}</div>
              {paths.length > 0 && <ResourceCards paths={paths} />}
              {refPaths.length > 0 && (
                <>
                  <div className="statusline">{t("convRoom.handoffAssets")}</div>
                  <ResourceCards paths={refPaths} />
                </>
              )}
              {b.text && <div className="office-chat-body">{b.text}</div>}
            </div>
          );
        })}
      </div>

      {suggestions.length > 0 && (
        <div className="office-mention-box">
          {suggestions.slice(0, 5).map((m) => (
            <button
              key={m.id}
              type="button"
              className="office-mention-item"
              onClick={() => insertMention(m.login_handle || m.display_name)}
            >
              @{m.login_handle || m.display_name} — {m.display_name}
            </button>
          ))}
        </div>
      )}

      {sendError && <ErrorMsg text={sendError} />}
      <form className="office-chat-form" onSubmit={handleSend}>
        <input
          type="text"
          className="office-input"
          placeholder="Nhắn tin phòng họp (@tên để mention)..."
          value={draft}
          onChange={(e) => {
            setDraft(e.target.value);
            if (sendError) setSendError("");
          }}
        />
        <button type="submit" className="office-btn-primary" disabled={sending || !draft.trim()}>
          Gửi
        </button>
      </form>
    </div>
  );
}
