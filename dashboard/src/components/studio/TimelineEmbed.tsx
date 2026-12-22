import { useEffect, useRef, useState } from "react";
import { getTimelineShareByCode } from "../../lib/api";
import { readTimelineEmbedPayload } from "../../lib/timelineEmbed";
import type { TimelineConnectedVideo } from "../../lib/timelinePreview";
import { TimelinePlayer } from "./TimelinePreviewNodeCard";
import { TimelineEmbedDownloads, type TimelineEmbedShot } from "./TimelineEmbedDownloads";
import { TimelineEmbedNote } from "./TimelineEmbedNote";
import { TimelineEmbedViewport } from "./TimelineEmbedViewport";
import { TimelineEmbedTrack } from "./TimelineEmbedTrack";
import "../views/CinemaFlowCanvas.css";
import "./TimelineEmbed.css";

type ShareState =
  | { status: "loading" }
  | { status: "error"; message: string }
  | {
      status: "ready";
      key: string;
      clips: TimelineConnectedVideo[];
      shots: TimelineEmbedShot[];
      noteToken: string | null;
      projectName?: string;
    };

export default function TimelineEmbed() {
  const embedRef = useRef<HTMLElement>(null);
  const [locationKey, setLocationKey] = useState(() => `${window.location.search}|${window.location.hash}`);

  useEffect(() => {
    const update = () => setLocationKey(`${window.location.search}|${window.location.hash}`);
    window.addEventListener("hashchange", update);
    window.addEventListener("popstate", update);
    return () => {
      window.removeEventListener("hashchange", update);
      window.removeEventListener("popstate", update);
    };
  }, []);

  const [state, setState] = useState<ShareState>({ status: "loading" });

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const shortCode = params.get("s")?.trim() ?? "";
    const hash = window.location.hash;

    if (shortCode) {
      let cancelled = false;
      setState({ status: "loading" });
      void getTimelineShareByCode(shortCode).then((res) => {
        if (cancelled) return;
        if (res.error || !res.clips || res.clips.length === 0) {
          setState({ status: "error", message: "Link embed không hợp lệ hoặc đã hết hạn." });
          return;
        }
        if (res.projectName) {
          document.title = `${res.projectName} · Preview Timeline`;
        }
        setState({
          status: "ready",
          key: `s:${shortCode}`,
          clips: res.clips,
          shots: res.shots ?? [],
          noteToken: res.noteToken ?? null,
          projectName: res.projectName,
        });
      });
      return () => {
        cancelled = true;
      };
    }

    try {
      const { clips, noteToken } = readTimelineEmbedPayload(hash);
      setState({
        status: "ready",
        key: hash,
        clips,
        shots: [],
        noteToken,
      });
    } catch {
      setState({ status: "error", message: "Link embed không hợp lệ hoặc đã hết hạn." });
    }
  }, [locationKey]);

  if (state.status === "loading") {
    return <main className="cf-timeline-embed" role="status">Đang tải timeline…</main>;
  }
  if (state.status === "error") {
    return <main className="cf-timeline-embed" role="alert">{state.message}</main>;
  }

  return (
    <main ref={embedRef} className="cf-timeline-embed" aria-label={state.projectName ? `Preview Timeline · ${state.projectName}` : "Preview Timeline"}>
      <TimelinePlayer
        key={state.key}
        connectedVideos={state.clips}
        renderTrackDetails={(track) => <TimelineEmbedTrack {...track} />}
        wrapTrack={(track, progressPercent) => (
          <TimelineEmbedViewport fullscreenTarget={embedRef} progressPercent={progressPercent} sceneCount={state.clips.length}>
            {track}
          </TimelineEmbedViewport>
        )}
      />
      <TimelineEmbedDownloads key={`downloads-${state.key}`} clips={state.clips} shots={state.shots} projectName={state.projectName} />
      <TimelineEmbedNote key={`note-${state.noteToken ?? "none"}`} noteToken={state.noteToken} />
    </main>
  );
}
