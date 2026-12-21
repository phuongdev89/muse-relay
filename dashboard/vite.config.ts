import { execFileSync } from "node:child_process";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

function getCommitLabel(): string {
  let hash = process.env.VITE_BUILD_COMMIT;
  let date = process.env.VITE_BUILD_COMMIT_DATE;
  if (!hash || !date) {
    try {
      [hash, date] = execFileSync("git", ["log", "-1", "--format=%H%n%cI"], {
        cwd: import.meta.dirname,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }).trim().split("\n");
    } catch {
      return "";
    }
  }
  if (!hash || !/^[a-f0-9]{6,40}$/i.test(hash) || !date) return "";
  const committedAt = new Date(date);
  if (!Number.isFinite(committedAt.getTime())) return "";
  const formattedDate = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Ho_Chi_Minh",
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).format(committedAt);
  return `${hash.slice(0, 6)} - ${formattedDate}`;
}

const buildCommitLabel = getCommitLabel();

// Frontend SPA proxied to the Express backend (`/api/*`) in dev; in production
// `server/` serves both `/api/*` and the built `dashboard/dist` static bundle.
export default defineConfig({
  plugins: [
    react(),
    {
      name: "relay-build-commit",
      apply: "build",
      generateBundle() {
        if (buildCommitLabel) {
          this.emitFile({
            type: "asset",
            fileName: "build-commit.txt",
            source: `${buildCommitLabel}\n`,
          });
        }
      },
    },
  ],
  define: {
    "import.meta.env.VITE_BUILD_COMMIT_LABEL": JSON.stringify(buildCommitLabel),
  },
  server: {
    watch: {
      usePolling: true,
      interval: 1000,
      ignored: ["**/node_modules/**", "**/dist/**"],
    },
    proxy: {
      // /v1 (and the /api family) live on the Express server — without the
      // /v1 proxy a dev-mode request like /v1/models falls through to the
      // SPA and renders the dashboard instead of the gateway.
      "/v1": {
        target: process.env.VITE_API_ORIGIN || "http://127.0.0.1:3000",
        changeOrigin: true,
      },
      "/api": {
        target: process.env.VITE_API_ORIGIN || "http://127.0.0.1:3000",
        // Keep the browser-facing Host so the backend can validate Origin.
        changeOrigin: false,
      },
      "/functions": {
        target: process.env.VITE_API_ORIGIN || "http://127.0.0.1:3000",
        changeOrigin: true,
        ws: true,
      },
    },
  },
});
