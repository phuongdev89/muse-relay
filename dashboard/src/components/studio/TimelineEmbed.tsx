import { useEffect, useRef, useState } from "react";
import { readTimelineEmbedPayload } from "../../lib/timelineEmbed";
import { TimelinePlayer } from "./TimelinePreviewNodeCard";
import { TimelineEmbedDownloads } from "./TimelineEmbedDownloads";
import { TimelineEmbedNote } from "./TimelineEmbedNote";
import { TimelineEmbedViewport } from "./TimelineEmbedViewport";
import { TimelineEmbedTrack } from "./TimelineEmbedTrack";
import "../views/CinemaFlowCanvas.css";
import "./TimelineEmbed.css";

export default function TimelineEmbed() {
  const embedRef = useRef<HTMLElement>(null);
  const [hash, setHash] = useState(() => window.location.hash);
  useEffect(() => {
    const update = () => setHash(window.location.hash);
    window.addEventListener("hashchange", update);
    return () => window.removeEventListener("hashchange", update);
  }, []);
  try {
    const { clips, noteToken } = readTimelineEmbedPayload(hash);
    return (
      <main ref={embedRef} className="cf-timeline-embed" aria-label="Preview Timeline">
        <TimelinePlayer
          key={hash}
          connectedVideos={clips}
          renderTrackDetails={(track) => <TimelineEmbedTrack {...track} />}
          wrapTrack={(track, progressPercent) => (
            <TimelineEmbedViewport fullscreenTarget={embedRef} progressPercent={progressPercent} sceneCount={clips.length}>
              {track}
            </TimelineEmbedViewport>
          )}
        />
        <TimelineEmbedDownloads key={`downloads-${hash}`} clips={clips} />
        <TimelineEmbedNote key={`note-${noteToken ?? "none"}`} noteToken={noteToken} />
      </main>
    );
  } catch {
    return <main className="cf-timeline-embed" role="alert">Link embed không hợp lệ hoặc đã hết hạn.</main>;
  }
}
