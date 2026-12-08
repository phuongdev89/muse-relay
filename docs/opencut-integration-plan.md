# 🏛️ Kế hoạch Tích hợp OpenCut vào `muse-relay` — Architectural Blueprint & Governance Plan

> **Phạm vi:** Nghiên cứu repository [OpenCut-app/OpenCut](https://github.com/opencut-app/opencut) và [OpenCut-app/opencut-classic](https://github.com/opencut-app/opencut-classic), thiết kế kiến trúc tích hợp trình dựng phim đa track (multi-track NLE) vào quy trình CinemaFlow của `muse-relay`.
> **Trạng thái:** Proposal / Architecture Blueprint (chưa thay đổi mã nguồn ứng dụng).

---

## 1. 🎓 Conceptual Masterclass: Philosophy, First Principles & Landscape

### 1.1 Phát hiện Quan trọng từ Repository Upstream (Ground Truth)

Qua kiểm tra trực tiếp hai repository chính thức của OpenCut trên GitHub:

1. **`opencut-app/opencut` (Nhánh Rewrite mới — Chưa sẵn sàng nhúng ngay):**
   - Theo `README.md` của `opencut-app/opencut`: *"OpenCut is being rewritten from the ground up... We're not set up to take outside contributions yet while the architecture is being designed."*
   - Cấu trúc monorepo sử dụng `moonrepo` + `proto`, gồm `apps/web` (`TanStack Start` + `Vite 8` + `React 19.2` + `@cloudflare/vite-plugin`), `apps/api`, `apps/desktop`, và lõi Rust `crates/media` (đang định hình Editor API, plugin system, MCP server, headless rendering).
   - **Hệ quả:** Đây là tương lai dài hạn (đặc biệt vì bản rewrite chuyển sang Vite và định nghĩa Editor API/headless mode), nhưng **không phải bản ổn định để tích hợp vào production ngay hôm nay**.

2. **`opencut-app/opencut-classic` (Bản Production đang chạy `opencut.app` hôm nay):**
   - Theo `README.md` của `opencut-app/opencut`: *"You can still find the previous version at `opencut-app/opencut-classic`, which is the one to reach for today."* (giấy phép **MIT**).
   - **Tech Stack đã xác minh (`apps/web/package.json`, `next.config.ts`, `docker-compose.yml`):**
     - **Framework:** Next.js `16.1.3` (`output: "standalone"`), React `19.0.0`, Tailwind CSS v4, Zustand `^5.0.2`, Radix UI, Lucide + Hugeicons.
     - **Engine dựng & xuất video (100% Client-Side):**
       - `mediabunny` (`^1.29.1`): `Mp4OutputFormat`, `WebMOutputFormat`, `CanvasSource`, `AudioBufferSource` (`apps/web/src/services/renderer/scene-exporter.ts`) chạy trên **WebCodecs** (`VideoEncoder` / `AudioEncoder`) + HTML5 Canvas / WebGPU (`gpu-renderer.ts`).
       - `opencut-wasm` (`^0.2.10`): lõi Rust biên dịch sang WebAssembly xử lý `FrameRate`, `MediaTime`, `TICKS_PER_SECOND`, và compositor nodes.
       - Âm thanh & phụ đề: `wavesurfer.js` (`^7.9.8`), `soundtouchjs` (`^0.3.0`), `@huggingface/transformers` (`^3.8.1`).
       - Lưu ý thực tế trong `apps/web/src/app/editor/[project_id]/page.tsx`: trình duyệt không hỗ trợ đầy đủ WebCodecs/GPU sẽ hiện `DegradedRendererBanner` (*"For the best experience, open OpenCut in Chrome."*).
     - **Lưu trữ phía trình duyệt (`apps/web/src/services/storage/service.ts`):**
       - `IndexedDBAdapter`: lưu cấu trúc project (`SerializedProject` trong `video-editor-projects`) và metadata media (`MediaAssetData` trong `video-editor-media-${projectId}`).
       - `OPFSAdapter` (`opfs-adapter.ts`): lưu file binary video/audio/image thực tế trong Origin Private File System (`navigator.storage.getDirectory()`, thư mục `media-files-${projectId}`).
     - **Thành phần Server tùy chọn trong `docker-compose.yml`:** PostgreSQL 17 (`drizzle-orm`) + Redis (`@upstash/redis` / `serverless-redis-http`) + `better-auth` phục vụ tính năng tài khoản/waitlist của bản cloud, **nhưng toàn bộ lõi editor và render hoạt động thuần client-side trên trình duyệt**.

### 1.2 Vị trí của OpenCut trong Quy trình `muse-relay`

Hiện tại trong `muse-relay`:
- `StudioView.tsx`, `CinemaFlowCanvas.tsx`, và `CinemaFlowLlmCanvas.tsx` điều phối quy trình tạo **Storyboard → Assets → `startFrame` / `endFrame` → `scenes[i].video.file_path`** (`gw://<uuid>/<filename>`), có QA tự động trong `cinemaManager.ts` và ép thời lượng từng clip bằng `conformGatewayVideoDuration()` (`server/src/files.ts:690–737`).
- Tuy nhiên, sau khi các scene video được duyệt (`approved`), **hệ thống chưa có trình dựng phim hậu kỳ (NLE)** để ghép chuỗi scene thành một video hoàn chỉnh, cắt ghép nhịp điệu (`trimStart`/`trimEnd`), chèn ảnh/text/sticker overlay, lồng voiceover/nhạc nền, thêm phụ đề và xuất file MP4 tổng hợp cuối cùng.

**Vai trò của OpenCut:** Là bước **Post-Production NLE Stage** nối tiếp CinemaFlow:
1. Người dùng duyệt xong các scene/asset trong `CinemaFlowCanvas` / `CinemaFlowLlmCanvas` (hoặc trên card dự án ở `StudioView`).
2. Nhấn **"Mở trong OpenCut" (Open in OpenCut)**.
3. Timeline được **dựng sẵn (pre-assembled)** từ `ToolProject.state` (`scenes[]`, `aspectRatio`, `assets[]`).
4. Người dùng tinh chỉnh đa track (cắt, chuyển cảnh, overlay, audio/voiceover, caption), bấm **Export**, kết quả MP4 được upload thẳng về `POST /api/resources/upload` (lưu thành `gw://...`) và gắn vào `ToolProject.state` của dự án.

### 1.3 So sánh 3 Phương án Kiến trúc Tích hợp

| Tiêu chí | Option A: **Reverse-Proxied Service (`/opencut/*`) + Iframe / Dedicated Tab + `postMessage` Bridge** *(Khuyến nghị)* | Option B: **Standalone Sidecar Container trên Subdomain riêng (`opencut.domain.com`)** | Option C: **Tách package Editor của OpenCut nhúng trực tiếp vào `dashboard/` (Vite + React 18)** |
| :--- | :--- | :--- | :--- |
| **Xung đột React / Build Stack** | **Không có** — `dashboard` giữ nguyên Vite 6 + React 18; OpenCut chạy Next.js 16 + React 19 độc lập (`output: "standalone"`). | **Không có** — tách container hoàn toàn. | **Rất cao** — `dashboard` dùng React 18 (`^18.3.1`), OpenCut dùng React 19 + Next.js App Router + Tailwind v4 + `opencut-wasm`. Phải viết lại router, provider và nâng cấp toàn bộ `dashboard`. |
| **Xác thực (`mr_session` Cookie)** | **Liền mạch (Same-Origin)** — `auth.ts` đặt cookie `mr_session` với `HttpOnly; SameSite=Lax; Path=/`. Khi chạy cùng origin dưới `/opencut/*`, mọi request lấy media đều mang cookie hợp lệ (hoặc dùng signed URL `/api/files/:id?exp=&sig=`). | **Phức tạp** — `SameSite=Lax` không gửi cookie qua cross-origin `fetch`/iframe; phải dựng OAuth/JWT handoff và CORS phức tạp. | **Liền mạch**, nhưng trả giá bằng chi phí fork & refactor cực lớn. |
| **Kiểm soát COOP / COEP (`SharedArrayBuffer`)** | **Cách ly sạch sẽ** — gắn header COOP/COEP chọn lọc hoặc qua tab/iframe chuẩn xác mà không ép toàn bộ `dashboard` khi không cần. | **Dễ cấu hình header**, nhưng lại kẹt CORS + `CORP: cross-origin` cho toàn bộ `/api/files/*`. | **Bắt buộc áp COOP/COEP lên toàn bộ Vite SPA**, dễ va chạm với các view khác nếu có tài nguyên nhúng ngoài. |
| **Nâng cấp theo Upstream** | **Dễ** — pin một fork/tag ổn định của `opencut-classic` (và sau này tráo sang bản rewrite `opencut` qua cùng `postMessage` contract). | **Dễ**, tương tự Option A nhưng tốn thêm TLS/DNS/CORS config. | **Cực khó** — mỗi lần kéo code từ upstream đều xung đột nặng. |

**Kết luận chọn Option A:** Chạy `opencut-classic` (`apps/web`, chế độ stateless editor — loại bỏ phần auth/DB Postgres bắt buộc nếu không dùng) như một service nội bộ được reverse-proxy tại cùng origin `/opencut/*` (qua Express proxy ở production và `dashboard/vite.config.ts` ở dev), giao tiếp với `muse-relay` qua **`postMessage` + Gateway Signed URLs / Same-Origin API**.

---

## 2. 🔍 Surgical Critique & Red Teaming (What Could Break?)

Dưới đây là **5 bẫy kỹ thuật chí mạng** nếu triển khai tích hợp OpenCut mà không xử lý trước:

### 2.1 Bẫy COOP / COEP & Browser Security Context (Rất hay gặp trên LAN!)
1. **Quy tắc kế thừa `crossOriginIsolated` trong Iframe:**
   - Nếu nhúng OpenCut qua `<iframe>` và cần `SharedArrayBuffer` (cho `opencut-wasm` đa luồng hoặc FFmpeg.wasm), **một mình response của `/opencut/*` gửi `COOP: same-origin` + `COEP: require-corp/credentialless` là CHƯA ĐỦ**. Theo đặc tả HTML, iframe chỉ đạt `window.crossOriginIsolated === true` khi **chính trang cha (`dashboard`) cũng gửi COOP + COEP** VÀ thẻ iframe có thuộc tính `allow="cross-origin-isolated"`.
   - **Giải pháp kép:**
     - **Chế độ Iframe (Mặc định nếu chạy HTTPS/localhost):** Gửi `Cross-Origin-Opener-Policy: same-origin` + `Cross-Origin-Embedder-Policy: credentialless` cho cả dashboard shell (đã kiểm tra `OfficeCanvas3D.tsx` dùng `three` thuần procedural, không load texture CDN ngoài nên tương thích `credentialless`), đồng thời luôn trả `Cross-Origin-Resource-Policy: same-origin` trên `/api/files/:id`, `/api/resources/raw`, `/api/resources/thumb`.
     - **Chế độ Dedicated Tab Fallback (`/opencut/editor/:projectId` với `rel="noopener"`):** Nếu không muốn áp COOP/COEP lên toàn Dashboard, mở OpenCut ở tab mới cùng origin thì riêng route `/opencut/*` tự cô lập `crossOriginIsolated` mà không ảnh hưởng tab Dashboard!
2. **Bẫy Plain HTTP trên LAN (`http://192.168.x.x:3000`):**
   - Trong codebase `muse-relay` (`dashboard/src/components/common/ui.tsx:169` và `dashboard/src/lib/uuid.ts:2`), tác giả đã ghi nhận rõ owner thường truy cập qua LAN `http://192.168.x.x`.
   - **Cảnh báo:** Trên plain HTTP non-localhost, trình duyệt **tắt cả `SharedArrayBuffer`, `OPFS` (`navigator.storage.getDirectory()`), và một số API WebCodecs** (chỉ mở trong **Secure Context**: `https://` hoặc `http://localhost` / `http://127.0.0.1`).
   - **Bắt buộc:** Tài liệu vận hành & UI phải kiểm tra `window.isSecureContext` và `OPFSAdapter.isSupported()` + `typeof VideoEncoder !== "undefined"`, hiển thị cảnh báo rõ ràng hướng dẫn bật HTTPS (Caddy/mkcert/Tailscale/Cloudflare Tunnel) hoặc mở qua `localhost` khi dùng OpenCut.

### 2.2 Bẫy Garbage Collector (`server/src/fileGc.ts`) Xóa Mất Video Xuất từ OpenCut!
- Qua kiểm tra `server/src/fileGc.ts` (dòng 445–534): `gcUnreferencedOwnerFiles()` quét cột `state_json` của `relay_tool_projects` (cùng các bảng khác) để tìm chuỗi `gw:<uuid>/...`. Bất kỳ file nào trong `relay_files` **không còn được tham chiếu** sau `DEFAULT_DRAFT_PROTECT_MS` (15 phút) sẽ bị **xóa vĩnh viễn cả dòng DB lẫn file trên disk**.
- **Rủi ro:** Nếu OpenCut render xong MP4 và chỉ gọi `POST /api/resources/upload` lấy `gw://...` mà quên lưu `gw://` path đó vào `relay_tool_projects.state_json` (hoặc lưu vào file `opencut.json` ngoài SQLite mà không đăng ký trong `state_json`), GC sẽ âm thầm xóa mất video thành phẩm sau 15 phút!
- **Mitigation bắt buộc:** Mọi file export từ OpenCut (và file manifest nếu lưu dạng `gw://`) **phải** được ghi vào `state_json.opencut.exports[]` qua `PATCH /api/tools/projects/:id` ngay sau khi upload thành công, hoặc bổ sung `data/studio-projects/<id>/opencut.json` vào danh sách quét của `fileGc.ts`.

### 2.3 Giới hạn Upload 50 MB vs Video Master Dài (`server/src/index.ts` & `files.ts`)
- Hiện tại:
  - `POST /api/resources/upload` (`server/src/index.ts:85`) dùng `express.raw({ limit: "50mb" })`.
  - `POST /api/files/upload` (`server/src/files.ts:977`) dùng `express.raw({ limit: "100mb" })`, và `MAX_GATEWAY_FILE_BYTES = 100 * 1024 * 1024` (`files.ts:15`).
- Một video CinemaFlow 10–20 cảnh ghép lại + bitrate cao xuất từ OpenCut có thể vượt 50 MB (thậm chí > 100 MB nếu xuất 1080p `very_high`). Ngoài ra `express.raw` giữ toàn bộ Buffer trong RAM.
- **Mitigation:** Ở Phase 2, bổ sung endpoint upload riêng hoặc tăng giới hạn cho export (tối thiểu 100 MB trên `/api/files/upload` ngay ở Phase 1, và chunked/streaming upload lên đến 500 MB ở Phase 2-3 cho master video).

### 2.4 Bẫy `state_revision` Optimistic Locking khi Hai Canvas Mở Song Song
- `relay_tool_projects` có `state_revision` (tăng mỗi lần `handleUpdateProject` / `updateProjectTx`). Nếu người dùng vừa mở CinemaFlow vừa mở OpenCut và cả hai cùng `PUT/PATCH` `state_json`, request sau có thể ghi đè mất scene vừa gen hoặc mất timeline OpenCut vừa lưu.
- **Mitigation:** Tách payload timeline nặng sang tệp `data/studio-projects/<projectId>/opencut.json` + API riêng `GET/PUT /api/tools/projects/:id/opencut`, chỉ ghi tham chiếu nhẹ (`opencut.exports[]`, `opencut.updatedAt`) vào `state_json` bằng atomic patch server-side có kiểm tra `state_revision`.

### 2.5 Anti-Scope Creep Filter
- **CẤM** nhúng Postgres + Redis của `opencut-classic`'s `docker-compose.yml` vào `muse-relay` chỉ để chạy OpenCut — toàn bộ auth, workspace và persistence phải đi qua `muse-relay` (`owner_sessions` + `data/studio-projects/` + `gw://`).
- **CẤM** cố hỗ trợ server-side headless rendering trong Phase 1–2 (hiện `opencut-classic` chỉ render client-side qua `mediabunny` + WebCodecs; server-side FFmpeg render chỉ xem xét ở Phase 3+ nếu người dùng dùng thiết bị yếu).
- **CẤM** tích hợp `opencut-app/opencut` (nhánh rewrite Rust/TanStack chưa hoàn thiện) cho Phase 1.

---

## 3. 🗺️ Implementation Plan Blueprint (File Map & State Contracts)

### 3.1 Kiến trúc Tổng thể & Luồng Dữ liệu

```mermaid
sequenceDiagram
    actor Owner
    participant CF as Dashboard (CinemaFlowCanvas / StudioView)
    participant API as Muse Relay Server (Express + SQLite)
    participant OC as OpenCut Service (/opencut/*)
    participant OPFS as Browser OPFS & IndexedDB

    Owner->>CF: Bấm "Mở trong OpenCut"
    CF->>API: GET /api/tools/projects/:id + POST /api/tools/projects/:id/opencut/bootstrap
    API-->>CF: Signed media URLs (/api/files/:id?exp&sig) + OpenCut Project Payload (saved or mapped)
    CF->>OC: Mở Iframe / Tab (/opencut/editor/:projectId?embed=muse)
    OC-->>CF: postMessage { type: "opencut:ready" }
    CF->>OC: postMessage { type: "muse:init-project", payload: MuseToOpenCutPayload }
    OC->>API: Fetch video/image media via Signed URLs (HTTP Range 206 + CORP)
    OC->>OPFS: Cache media blobs vào OPFSAdapter & timeline vào IndexedDB
    Owner->>OC: Chỉnh sửa timeline, audio, text, cắt ghép
    OC->>API: PUT /api/tools/projects/:id/opencut (lưu serialized timeline JSON)
    Owner->>OC: Bấm "Export to Muse Relay"
    OC->>OC: SceneExporter (CanvasRenderer + mediabunny -> MP4 ArrayBuffer)
    OC->>API: POST /api/files/upload (x-file-name, x-mime-type: video/mp4)
    API-->>OC: { file_path: "gw://<uuid>/final.mp4" }
    OC->>API: POST /api/tools/projects/:id/opencut/exports (đăng ký gw:// vào state_json tránh FileGC)
    OC-->>CF: postMessage { type: "opencut:exported", gwPath, projectId }
    CF->>Owner: Hiển thị video thành phẩm ngay trong CinemaFlow / StudioView
```

### 3.2 Data Bridge: Mapping `CinemaFlowProjectState` → `OpenCut TProject`

Ánh xạ chính xác từ `dashboard/src/types.ts` sang `opencut-classic` (`apps/web/src/project/types.ts`, `apps/web/src/timeline/types.ts`, `apps/web/src/services/storage/types.ts`):

1. **Kích thước Canvas (`aspectRatio` → `TProjectSettings.canvasSize`):**
   - `"9:16"` → `{ width: 1080, height: 1920 }`
   - `"16:9"` → `{ width: 1920, height: 1080 }`
   - `"1:1"` → `{ width: 1080, height: 1080 }`
   - `"4:5"` → `{ width: 1080, height: 1350 }`
   - `"3:4"` → `{ width: 1080, height: 1440 }`
   - `fps`: `{ numerator: 30, denominator: 1 }` (khớp `conformGatewayVideoDuration` dùng `fps=30` trong `server/src/files.ts:720`).

2. **Thư viện Media (`MediaAssetData`):**
   - Duyệt `state.scenes[i]`:
     - Nếu `scene.video.file_path` hợp lệ (`gw://...`): tạo media asset `type: "video"`, resolve sang signed URL `/api/files/:id?exp=...&sig=...` (TTL 4h từ `buildGatewayApiProxyUrl` trong `server/src/files.ts:866–875`).
     - Fallback nếu scene chưa render video nhưng có `startFrame.selected?.file_path` / `endFrame.selected?.file_path`: tạo media asset `type: "image"` để người dùng vẫn dựng storyboard animatic sớm được.
   - Duyệt `state.assets[]` & `state.characterImages[]`: nạp vào bảng Media Library của OpenCut để dùng làm B-roll / overlay.

3. **Dựng Timeline ban đầu (`SceneTracks`):**
   - **`tracks.main` (`VideoTrack`):** Nối tuần tự các `scenes[i]` (theo thứ tự `0..N-1`):
     - `startTime` tích lũy (tính theo `MediaTime` ticks của `opencut-wasm`, quy đổi từ giây qua `secondsToMediaTime` hoặc giữ adapter chuyển đổi khi import vào store OpenCut).
     - `duration`: ưu tiên duration thực tế của clip video; fallback `scene.plan.durationSeconds || state.defaultVideoDuration`.
     - `name`: `${scene.plan.id} — ${scene.plan.nameVi}`.
   - **`tracks.overlay` (`TextTrack` tùy chọn từ `editorialTrimNotes` / `Bookmark[]`):**
     - Đưa `scene.plan.editorialTrimNotes` thành `Bookmark` trên timeline tại mốc `startTime` của scene đó để editor biết điểm cần cắt/chú ý mà **không chèn text đè lên hình** (tôn trọng `WONDER_MINIS_KNOWLEDGE.principles.forbidden` trong `CinemaFlowCanvas.tsx:109–113`).
   - **`tracks.audio`:** Khởi tạo rỗng sẵn sàng cho người dùng kéo thả nhạc nền/voiceover.

### 3.3 Storage, Streaming & Auth Contract

1. **Streaming Media `gw://` cho OpenCut (`server/src/files.ts`):**
   - `streamGatewayFileToResponse()` (dòng 893–959) đã hỗ trợ sẵn `Accept-Ranges: bytes`, HTTP `206 Partial Content`, `ETag`, `Cache-Control: private, max-age=300`.
   - **Cần bổ sung:**
     - Header `Cross-Origin-Resource-Policy: same-origin` (hoặc `cross-origin` nếu bật chế độ subdomain) để không bị chặn bởi `COEP: require-corp` / `credentialless`.
     - Hỗ trợ `HEAD /api/files/:id` nếu trình duyệt/mediabunny gửi pre-probe kích thước file trước khi đọc range.
2. **Persistence Timeline & Exports trên Server:**
   - Lưu timeline OpenCut serialized tại `data/studio-projects/<projectId>/opencut.json` (cùng thư mục với `verbose.jsonl` theo `getProjectVerbosePath` trong `server/src/productionVerbose.ts:28–30`, nằm trong volume `./data:/app/data` của `docker-compose.yml`).
   - Trong `relay_tool_projects.state_json`, bổ sung trường nhẹ:
     ```ts
     opencut?: {
       hasTimeline: boolean;
       updatedAt: string;
       exports: Array<{
         id: string;
         file_path: string; // "gw://<uuid>/<filename>" -> được fileGc.ts giữ an toàn!
         name: string;
         durationSec?: number;
         format: "mp4" | "webm";
         createdAt: string;
       }>;
     }
     ```
3. **Auth & RBAC Boundary:**
   - Các API mới `/api/tools/projects/:id/opencut/*` dùng `requireOwnerAuth` và kiểm tra `owner_id === auth.userId` giống hệt các route `/api/tools/projects/:id` hiện hành trong `server/src/tools.ts`.
   - Iframe/Tab `/opencut/*` xác thực qua cookie `mr_session` (`SameSite=Lax`, same-origin) khi gửi request lưu timeline hoặc upload file kết quả; media URLs dùng signed URL ngắn hạn (`buildGatewayApiProxyUrl`, TTL 4h) hoặc cookie auth.
   - Đảm bảo `Content-Security-Policy` / `X-Frame-Options` trên `/opencut/*` chỉ cho phép `frame-ancestors 'self'` (chống clickjacking từ trang ngoài).

### 3.4 File Mutation Manifest & Lộ trình Triển khai theo Pha

> ⚠️ Manifest dưới đây là kế hoạch kiến trúc để review; chưa sửa bất kỳ file code nào.

#### Phase 1 — MVP: Reverse-Proxy Embed + Media Import từ CinemaFlow
- `[NEW]` `docker/opencut/` (hoặc submodule `vendor/opencut-classic` ghim commit tag cố định, build Next.js `standalone` tắt phần auth/DB cloud không cần thiết, bật `basePath: "/opencut"` trong `next.config.ts`).
- `[NEW]` `server/src/opencutBridge.ts`:
  - Reverse proxy `/opencut/*` sang OpenCut service nội bộ (chỉ khi `OPENCUT_UPSTREAM_URL` được cấu hình).
  - Endpoint `GET /api/tools/projects/:id/opencut/bootstrap` (trả về danh sách media `gw://` kèm signed URLs, metadata scene, và timeline đã lưu nếu có).
- `[MODIFY]` `server/src/files.ts`: Thêm `Cross-Origin-Resource-Policy: same-origin` trong `streamGatewayFileToResponse` (`dòng 893–959`) và hỗ trợ `HEAD`.
- `[MODIFY]` `server/src/index.ts`: Mount `opencutBridge` trước static dashboard fallback; cấu hình COOP/COEP headers có điều kiện cho `/opencut/*` (và tùy chọn cho dashboard nếu bật chế độ iframe).
- `[MODIFY]` `dashboard/vite.config.ts`: Thêm proxy rule `"/opencut"` trỏ sang `OPENCUT_UPSTREAM_URL` (mặc định `http://127.0.0.1:3100`) khi dev.
- `[NEW]` `dashboard/src/components/studio/OpenCutEditorModal.tsx` (hoặc view route `/studio/:toolId/:projectId/edit`): Kiểm tra `isSecureContext` + WebCodecs, mở iframe/tab OpenCut và gửi `muse:init-project` qua `postMessage`.
- `[MODIFY]` `dashboard/src/components/views/CinemaFlowCanvas.tsx` & `CinemaFlowLlmCanvas.tsx`: Thêm nút **"Open in OpenCut"** trên thanh header toolbar (cạnh `ProjectDoneButton` tại `CinemaFlowCanvas.tsx:4767` và `CinemaFlowLlmCanvas.tsx:3812`).

#### Phase 2 — Bidirectional Project Save & Export Back to `gw://`
- `[MODIFY]` `server/src/opencutBridge.ts`:
  - `GET / PUT /api/tools/projects/:id/opencut/timeline`: Lưu/đọc `data/studio-projects/<projectId>/opencut.json` (kiểm tra `owner_id` và `fs.promises.writeFile` atomic rename).
  - `POST /api/tools/projects/:id/opencut/exports`: Ghi nhận `gw://...` vừa upload vào `relay_tool_projects.state_json.opencut.exports[]` trong transaction, đồng thời emit `relayEvents.emitToolProjectUpdated(projectId)` để CinemaFlow/StudioView cập nhật ngay qua SSE.
- `[MODIFY]` `server/src/tools.ts`: Trong `handleUpdateProject` (`dòng 2714`) và `updateProjectTx` (`dòng 2588–2712`, tương tự cách bảo toàn `PRODUCTION_SETTING_KEYS` tại `dòng 2623–2627` sau `mergeIncomingProjectState`), bảo toàn field server-managed `opencut` để các lần lưu canvas CinemaFlow từ trình duyệt không vô tình ghi đè mất `state_json.opencut`. *(Điểm kiểm tra cực kỳ quan trọng khi implement)*.
- `[MODIFY]` `server/src/files.ts`: Bổ sung `HEAD /api/files/:id` và xem xét tăng/bổ sung upload streaming cho export MP4 > 100 MB (hoặc chunked upload).
- `[MODIFY]` `dashboard/src/types.ts` & `CinemaFlowCanvas.tsx` / `CinemaFlowLlmCanvas.tsx`: Hiển thị danh sách `Final Exports` (preview video.js + nút download + timestamp) ngay trên dự án CinemaFlow.

#### Phase 3 — AI-Assisted Timeline Pre-Assembly & Automation
- `[NEW]` `server/src/opencutPreassemble.ts`:
  - Tự động sinh timeline OpenCut nâng cao từ `CinemaFlowStoryboard` (tính `Bookmark` theo `role`: `hook`/`setup`/`body`/`reward`, đặt sẵn track phụ đề/caption hoặc voiceover nếu Muse sinh thêm audio asset trong tương lai).
- Đánh giá chuyển đổi upstream từ `opencut-classic` sang `opencut-app/opencut` (bản rewrite Vite + Rust/WASM + MCP/Headless mode) khi upstream phát hành bản ổn định chính thức, giúp **headless batch render trên server hoặc AI agent tự dựng timeline qua MCP** mà không phụ thuộc trình duyệt người dùng.

---

## 4. 🧪 Validation Protocol & Ground Truth Verification

1. **Kiểm tra Môi trường Trình duyệt & Headers (Phase 1):**
   - Kiểm tra response headers của `/opencut/*` và `/api/files/:id`:
     - `Cross-Origin-Opener-Policy: same-origin`
     - `Cross-Origin-Embedder-Policy: credentialless` (hoặc `require-corp`)
     - `Cross-Origin-Resource-Policy: same-origin`
     - `Accept-Ranges: bytes` và HTTP `206` khi seek video trong OpenCut.
   - Xác minh `window.crossOriginIsolated === true` trong context OpenCut (trên `https://` và `http://localhost`), và xác minh thông báo graceful fallback khi truy cập qua plain LAN `http://192.168.x.x`.
2. **Kiểm tra Tương thích Ngược Dashboard (Phase 1):**
   - Xác minh `OfficeView` (`OfficeCanvas3D.tsx`), `CinemaFlowCanvas`, `CinemaFlowLlmCanvas`, tải ảnh `/api/resources/thumb`, SSE `/api/tools/projects/:id/events`, và WebSocket `/functions/v1/ws` hoạt động bình thường không bị block bởi COEP.
3. **Kiểm tra Chu trình Khép kín Import → Edit → Save → Export → GC Safety (Phase 2):**
   - Tạo project CinemaFlow 4 scenes có `video.file_path` (`gw://...`) → mở OpenCut → xác minh 4 clip nối đúng thứ tự & `aspectRatio` → cắt 1s trên clip #1 → lưu timeline → đóng/mở lại bằng trình duyệt ẩn danh (empty OPFS/IndexedDB) → xác minh timeline khôi phục từ `opencut.json` và tải lại media từ `gw://`.
   - Xuất MP4 → xác minh upload thành công nhận `gw://<id>/...`, hiện trong `CinemaFlow`, và chạy `gcUnreferencedOwnerFiles()` nhiều lần để chắc chắn file export **không bị xóa nhầm**.
4. **Kiểm tra RBAC & Bảo mật (Phase 1–2):**
   - User B không thể `bootstrap`, đọc/ghi `opencut.json`, hay gắn export `gw://` của User A vào project của mình (`404`/`403`).

---

## 5. 🔄 Rollback Strategy & Failure Containment

- **Tắt tính năng tức thì (< 30 giây):**
  - Toàn bộ UI và route proxy OpenCut được điều khiển bởi `OPENCUT_ENABLED=true|false` (hoặc vắng mặt `OPENCUT_UPSTREAM_URL`). Khi tắt:
    - `/api/config` trả `opencutEnabled: false` → nút **"Open in OpenCut"** tự ẩn khỏi UI `CinemaFlowCanvas` / `CinemaFlowLlmCanvas`.
    - Proxy `/opencut/*` trả `503 opencut_disabled`.
    - Dữ liệu `data/studio-projects/<id>/opencut.json` và các file `gw://` đã export vẫn nằm nguyên vẹn trên đĩa và vẫn xem/tải bình thường trong CinemaFlow.
- **Cô lập lỗi Runtime (Failure Containment):**
  - Nếu container/process OpenCut bị crash hoặc OOM khi chạy Next.js SSR, Express proxy chỉ trả lỗi cục bộ tại `/opencut/*`; toàn bộ `muse-relay` (Muse WebSocket, Queue, CinemaManager, Chat) hoàn toàn không bị ảnh hưởng.
  - Nếu client trình duyệt không đủ RAM/WebCodecs để export video 4K bằng `mediabunny`, lỗi chỉ xảy ra trong tab/iframe OpenCut và người dùng vẫn tải được từng clip `gw://` gốc của CinemaFlow.
