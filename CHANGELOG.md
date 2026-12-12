# Changelog

## [Unreleased] - 2026-12-12 (`feat/canvas-release`)

### Added
- **Canvas Header Reorganization**: Grouped canvas topbar actions (`+ Tài sản`, `+ Release`), status/zoom controls, and project/panel buttons into structured `.cf-topbar-group` clusters with dividers in both `CinemaFlowCanvas` and `CinemaFlowLlmCanvas`.
- **Release Node (`release`)**:
  - Added `+ Release` button in canvas header (enforced maximum 1 Release node per canvas; can be deleted and re-created).
  - Supports connecting multiple `video_*` nodes into `release` via port-to-port wiring or one-click "Nối tất cả video", plus edge deletion.
  - Added **Download ZIP**: packs only finalized (`file_path` locked) videos from connected video nodes using pure-TS Store ZIP (`dashboard/src/lib/releaseZip.ts`), named by node (`<SCENE_ID>_VIDEO.<ext>`) with case-insensitive collision deduplication (`_2`, `_3`, ...).
  - Added **Chuyển qua Calendar** button (temporarily disabled with explicit note: waiting for CLI/API for target `03_visuals`).
  - Reconciled Release node position, `videoEdges`, and `pendingConnectFrom` on storyboard regeneration/replacement in both canvases.
- **Tests**: Added `scripts/canvas-release-tests.mts`.

### Deployment Notes
- Frontend-only change (`dashboard/`); no database schema or migration changes required.
