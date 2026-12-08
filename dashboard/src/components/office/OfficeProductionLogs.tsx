import { useEffect, useState } from "react";
import { fetchOpenAIMessages, listToolProjects } from "../../lib/api";
import { useLang } from "../../lib/i18n";
import type { OpenAIMessage, ToolProject } from "../../types";

/** Read-only production journal: deliberately has no composer or send action. */
export function OfficeProductionLogs({ onClose }: { onClose: () => void }) {
  const { lang } = useLang();
  const [projects, setProjects] = useState<ToolProject[]>([]);
  const [projectId, setProjectId] = useState("");
  const [messages, setMessages] = useState<OpenAIMessage[]>([]);
  const [error, setError] = useState("");
  useEffect(() => {
    let cancelled = false;
    const load = async () => {
      const result = await listToolProjects("cinemaflow");
      if (cancelled) return;
      if (result.error) { setError(result.error); return; }
      const managed = result.projects.filter(p => p.manager?.conversation_id);
      setProjects(managed);
      setProjectId(current => managed.some(p => p.id === current) ? current : (managed.find(p => p.manager?.status === "running") ?? managed[0])?.id ?? "");
    };
    void load();
    const timer = setInterval(() => void load(), 5000);
    return () => { cancelled = true; clearInterval(timer); };
  }, []);
  const conversationId = projects.find(p => p.id === projectId)?.manager?.conversation_id;
  useEffect(() => {
    let cancelled = false;
    let loading = false;
    setMessages([]);
    if (!conversationId) return;
    const load = async () => {
      if (loading) return;
      loading = true;
      try {
        const result = await fetchOpenAIMessages(conversationId, {limit: 100});
        if (cancelled) return;
        setError(result.error ?? "");
        if (!result.error) setMessages(result.data);
      } finally { loading = false; }
    };
    void load();
    const timer = setInterval(() => void load(), 2000);
    return () => { cancelled = true; clearInterval(timer); };
  }, [conversationId]);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => { if (event.key === "Escape") onClose(); };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onClose]);
  return <aside id="office-production-logs" className="office-production-logs" aria-label="Production logs">
    <header><strong>{lang === "vi" ? "Nhật ký sản xuất" : "Production logs"}</strong><button type="button" className="office-btn-sm" onClick={onClose} aria-label={lang === "vi" ? "Đóng nhật ký" : "Close logs"}>×</button></header>
    <select aria-label={lang === "vi" ? "Project sản xuất" : "Production project"} value={projectId} onChange={event => setProjectId(event.target.value)}>
      {projects.map(project => <option key={project.id} value={project.id}>{project.name} · {project.manager?.status}</option>)}
    </select>
    {error && <p role="alert">{error}</p>}
    <div className="office-production-log-items" role="log" aria-live="off">
      {messages.length === 0 && <p>{lang === "vi" ? "Chưa có nhật ký sản xuất." : "No production logs yet."}</p>}
      {messages.map(message => <article key={message.id}><small>{message.created_at} · {message.agent_name ?? message.role}</small><pre>{message.content || message.error || message.status}</pre></article>)}
    </div>
  </aside>;
}
