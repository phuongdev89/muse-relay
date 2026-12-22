import { useEffect, useState } from "react";
import { readTimelineEmbed } from "../../lib/timelineEmbed";
import { TimelinePlayer } from "./TimelinePreviewNodeCard";
import { TimelineEmbedDownloads } from "./TimelineEmbedDownloads";
import { TimelineEmbedTrack } from "./TimelineEmbedTrack";
import "../views/CinemaFlowCanvas.css";
import "./TimelineEmbed.css";

export default function TimelineEmbed() {
  const [hash, setHash] = useState(() => window.location.hash);
  useEffect(() => {
    const update = () => setHash(window.location.hash);
    window.addEventListener("hashchange", update);
    return () => window.removeEventListener("hashchange", update);
  }, []);
  try {
    const clips = readTimelineEmbed(hash);
    return (
      <main className="cf-timeline-embed" aria-label="Preview Timeline">
        <TimelinePlayer key={hash} connectedVideos={clips} renderTrackDetails={(track) => <TimelineEmbedTrack {...track} />} />
        <TimelineEmbedDownloads key={`downloads-${hash}`} clips={clips} />
      </main>
    );
  } catch {
    return <main className="cf-timeline-embed" role="alert">Link embed không hợp lệ hoặc đã hết hạn.</main>;
  }
}
