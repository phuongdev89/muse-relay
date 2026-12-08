import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

// Frontend SPA proxied to the Express backend (`/api/*`) in dev; in production
// `server/` serves both `/api/*` and the built `dashboard/dist` static bundle.
export default defineConfig({
  plugins: [react()],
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
