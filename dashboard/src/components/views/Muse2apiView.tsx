import { useState } from "react";
import { gatewayRequest } from "../../lib/api";
import { useLang } from "../../lib/i18n";
import { MarkdownBody } from "../chat/MarkdownBody";
import { ErrorMsg, LangToggle } from "../common/ui";

interface Turn {
  prompt: string;
  reply: string;
}

export function Muse2apiView({ onLogout }: { onLogout: () => void }) {
  const { lang, t } = useLang();
  const vi = lang === "vi";
  const [message, setMessage] = useState("");
  const [turns, setTurns] = useState<Turn[]>([]);
  const [conversationId, setConversationId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function send() {
    const prompt = message.trim();
    if (busy || !prompt) return;
    setBusy(true);
    setError("");
    const result = await gatewayRequest("/api/muse2api/chat", {
      method: "POST",
      body: JSON.stringify({ message: prompt, conversationId }),
    });
    setBusy(false);
    if (result.error || typeof result.payload?.reply !== "string") {
      const messages: Record<string, string> = {
        muse2api_conversation_not_found: vi ? "Phiên chat đã hết hạn. Hãy mở cuộc trò chuyện mới." : "This chat expired. Start a new conversation.",
        muse2api_conversation_busy: vi ? "Muse2API đang xử lý tin nhắn." : "Muse2API is already processing a message.",
        muse2api_upstream_failed: vi ? "Muse2API không trả lời được. Kiểm tra gateway rồi thử lại." : "Muse2API could not reply. Check the gateway and try again.",
        muse2api_unconfigured: vi ? "Muse2API chưa được cấu hình trong .env." : "Muse2API is not configured in .env.",
      };
      setError(messages[String(result.payload?.error)] ?? result.error ?? t("api.invalidJson"));
      return;
    }

    const reply = result.payload.reply;
    setTurns((current) => [...current, { prompt, reply }]);
    setConversationId(typeof result.payload.conversationId === "string" ? result.payload.conversationId : null);
    setMessage("");
  }

  return (
    <main className="muse2api-chat">
      <header className="m4a-heading">
        <h1>Muse2API</h1>
        <div className="m4a-actions">
          <LangToggle compact />
          <button type="button" className="btn-ghost" disabled={busy} onClick={() => {
            setTurns([]);
            setMessage("");
            setError("");
            setConversationId(null);
          }}>
            {vi ? "Chat mới" : "New chat"}
          </button>
          <button type="button" className="btn-ghost" onClick={onLogout}>
            {vi ? "Đăng xuất" : "Sign out"}
          </button>
        </div>
      </header>
      <div role="log" aria-label={vi ? "Cuộc trò chuyện" : "Conversation"}>
        {turns.map((turn, index) => (
          <article key={index}>
            <p className="muse2api-prompt">{turn.prompt}</p>
            <MarkdownBody text={turn.reply} />
          </article>
        ))}
      </div>
      <form onSubmit={(event) => { event.preventDefault(); void send(); }}>
        <label htmlFor="muse2api-message">{vi ? "Tin nhắn" : "Message"}</label>
        <textarea id="muse2api-message" value={message} maxLength={12000} rows={3}
          disabled={busy} onChange={(event) => setMessage(event.target.value)} required />
        <ErrorMsg text={error} />
        <button type="submit" className="btn" disabled={busy || !message.trim()}>
          {busy ? (vi ? "Đang chờ trả lời…" : "Waiting for reply…") : (vi ? "Gửi" : "Send")}
        </button>
      </form>
    </main>
  );
}
