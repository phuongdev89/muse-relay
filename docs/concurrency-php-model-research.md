# 🏛️ Nghiên cứu Hướng Xử lý Đa luồng Giống PHP cho `muse-relay` — Architectural Blueprint & Governance Plan

> **Phạm vi:** Tài liệu nghiên cứu kiến trúc và kế hoạch chuyển dịch xử lý đồng thời (concurrency) cho `muse-relay`, đối chiếu mô hình **PHP-FPM / Swoole / FrankenPHP** với thực trạng **single-process Node.js event loop + `better-sqlite3` + SSE/WebSocket** trong codebase hiện tại.
> **Trạng thái:** Proposal / Architecture Blueprint (chưa thay đổi mã nguồn ứng dụng).

---

## 1. 🎓 Conceptual Masterclass: Philosophy, First Principles & Landscape

### 1.1 Bản chất vấn đề (The Core Problem)

`muse-relay` hiện vận hành toàn bộ hệ thống — HTTP API, static SPA serving, WebSocket hub cho Muse runners, SSE streams cho Dashboard & OpenAI chat, hàng loạt background schedulers (`cinemaManager`, `imageJobs`, `usageScheduler`, `patches`, `leaseSweeper`, `productionVerbose`), xử lý ảnh (`sharp`), và truy vấn SQLite đồng bộ (`better-sqlite3`) — bên trong **một tiến trình Node.js duy nhất** (`server/src/index.ts`, chạy bằng `CMD ["node", "server/dist/index.js"]` trong `Dockerfile`).

Trên một tiến trình Node.js đơn:
- **I/O bất đồng bộ (network fetch, socket streaming)** chia sẻ tốt trên 1 event loop nhờ `libuv` (`epoll`/`kqueue`).
- **Tác vụ đồng bộ / CPU-bound** (truy vấn SQLite đồng bộ, `fs.readFileSync`/`fs.writeFileSync` buffer tới 100 MB, giải mã/thẩm định ảnh bằng `sharp` hoặc `decodeImageBase64`, băm SHA-256, `JSON.parse`/`JSON.stringify` trên `state_json` lớn) **chiếm giữ V8 main thread hoặc khóa ghi SQLite**. Khi main thread bị nghẽn dù chỉ 200–1500 ms:
  - Các kết nối **SSE keepalive** (`tools.ts`), **WebSocket ping/pong** (`relay/ws.ts`), và **long-poll `/functions/v1/claim_message`** bị trễ nhịp hàng loạt.
  - Nhiều request API khác từ Dashboard (`/api/tools/projects`, `/api/resources/thumb`, `/api/openai/chat`) bị xếp hàng chờ event loop rảnh mới được phục vụ.

### 1.2 Giải phẫu mô hình thực thi của PHP (Và lý do câu hỏi này xuất hiện)

Khi kỹ sư hỏi *"Làm sao để xử lý đa luồng/request độc lập giống như PHP?"*, họ thường nhắm tới **hai đặc tính cốt lõi** của hệ sinh thái PHP:

1. **PHP-FPM (FastCGI Process Manager — Classic Shared-Nothing Multi-Process):**
   - Nginx/Caddy đứng trước, chuyển mỗi HTTP request tới **một worker process độc lập** trong pool (`pm.max_children = N`).
   - **Cô lập lỗi & CPU hoàn toàn (Shared-Nothing Isolation):** Nếu Worker #3 đang parse JSON 20 MB, resize ảnh, hoặc chạy một vòng lặp nặng, OS scheduler vẫn lập lịch cho Worker #1, #2, #4 trên các CPU core khác phục vụ request bình thường. Một worker crash (`SIGSEGV`/OOM) chỉ làm chết đúng request đó và được master respawn, **không làm sập SSE/WebSocket của các người dùng khác**.
   - **Đánh đổi của PHP-FPM:** Không chia sẻ được bộ nhớ in-memory giữa các request (`EventEmitter`, `Map`, `WebSocket` giữ kết nối dài không sống tự nhiên trong PHP-FPM); mọi trạng thái dùng chung phải đưa ra ngoài (DB, Redis, disk).

2. **Swoole / FrankenPHP / RoadRunner (Long-Lived Worker Pool + Coroutines):**
   - Khởi tạo `N` worker processes giữ app sẵn trong RAM (tránh cold-boot mỗi request), kết hợp coroutine/fiber cho I/O không khóa luồng, và **Task Worker Pool** riêng cho các tác vụ CPU-bound/blocking.
   - Trạng thái real-time (WebSocket/PubSub) vẫn phải đồng bộ qua IPC/Shared Table/Redis nếu vượt qua ranh giới 1 worker process.

### 1.3 Thực trạng Kiến trúc Hiện tại của `muse-relay` (Codebase Ground Truth)

Qua kiểm tra trực tiếp mã nguồn `server/src/`, hệ thống hiện có **4 nhóm điểm nghẽn và ràng buộc trạng thái** cần nhận diện chính xác trước khi chọn mô hình song song hóa:

#### A. Truy cập SQLite đồng bộ & Single-Writer (`server/src/db.ts`)
- `db = new Database(dbPath)` sử dụng `better-sqlite3` (`^12.4.1`) với:
  - `journal_mode = WAL`
  - `busy_timeout = 5000`
  - `synchronous = NORMAL`
  - `foreign_keys = ON`
- Toàn bộ truy vấn và transaction (`db.transaction(...)`, `.immediate()`) đều là **lời gọi C++ đồng bộ trên main thread**.
- Các điểm ghi/đọc nặng đáng chú ý:
  - `relay/queue.ts`: `claimMessage()` dùng `claimTx.immediate()` (khóa ghi `BEGIN IMMEDIATE` trên toàn DB), `recordClaimHeartbeat()`, `submitResult()`.
  - `fileGc.ts`: `gcUnreferencedOwnerFiles()` dùng `db.transaction(runGc).immediate()` và quét toàn bảng qua `LIKE '%gw:%'` trên 9 bảng (`relay_tool_projects`, `relay_tool_generation_jobs`, `relay_cinema_managers`, `relay_image_jobs`, `relay_messages`, `relay_results`, `relay_openai_messages`, `office_tasks`, `relay_tool_runs`, dòng 445–482).
  - `db.ts`: `startMaintenance()` chạy `pruneOldUsage()` và `await db.backup(dest)` (tạo snapshot nightly).
  - `productionVerbose.ts`: đã loại bỏ các SQLite `verbose_*` triggers, bảng `relay_verbose_details` / `relay_production_verbose`, và vòng lặp polling 1s trong DB (`installProductionVerboseJournal` tại dòng 140–157 thực hiện dọn trigger/bảng cũ một lần, `flushProductionVerboseJournal` tại dòng 160–162 là no-op, và `startProductionVerbose` tại dòng 431–434 chỉ gọi cleanup và trả về `() => {}`). Hiện tại log được ghi trực tiếp qua `appendRotatingJsonl()` (dòng 57–74: `mkdirSync`, `statSync`, `rotateJsonlFile` xoay vòng theo ngưỡng `MAX_VERBOSE_FILE_BYTES = 10 MB` tối đa 5 file, và `appendFileSync` đồng bộ) vào `data/studio-projects/<projectId>/verbose.jsonl` và `data/logs/debug.jsonl`.

#### B. Tác vụ CPU-bound & Disk I/O Đồng bộ trên Main Thread
- **`sharp` & Validation ảnh (`server/src/imageProviders.ts`, `server/src/imageJobs.ts`, `server/src/resources.ts`):**
  - `validateRasterImage()` (`imageProviders.ts:88–98`) gọi `sharp(bytes, { limitInputPixels: maxPixels, failOn: "warning", animated: true })`, sau đó gọi `await image.metadata()` và `await image.stats()` (cưỡng bức decode toàn bộ raster để chống ảnh giả mạo). Dù `sharp`/libvips chạy trên libuv threadpool riêng, việc **truyền buffer lớn, `decodeImageBase64` (`Buffer.from(..., "base64")` + re-encode `buffer.toString("base64")` để verify tại dòng 143–148)**, và `JSON.parse` payload tới `~112 MB` (`max_output_bytes * max_output_images * 1.4` khi `max_output_bytes = 20MB`, `max_output_images = 4` trong `requestProviderImages()`) vẫn diễn ra **hoàn toàn trên V8 main thread**.
  - `handleResourceThumb()` (`resources.ts:300–384`) và `generateAndCacheThumb()` (`resources.ts:233–293`) đã sử dụng `fs/promises` (`readFile`, `writeFile`, `rename`) với disk cache bền vững tại `data/thumb-cache/`, cơ chế `inFlightThumbs` coalescing, và `sharp` resize sang WebP (`480px` cho `card` / `1400px` cho `preview`). Tuy nhiên toàn bộ pipeline `sharp` (decode + rotate + resize + WebP encode) vẫn chạy ngay bên trong tiến trình Node đơn (dùng chung `libuv` threadpool và heap/buffer của server chính), nên khi nhiều thumbnail miss cache đồng thời hoặc gặp ảnh đầu vào lớn/lỗi, CPU và bộ nhớ vẫn tranh chấp trực tiếp với HTTP/WS/SSE.
- **Đọc/ghi file đồng bộ tới 100 MB (`server/src/files.ts`, `server/src/resources.ts`):**
  - `saveGatewayFile()` (`files.ts:389–505`): tính `createHash("sha256").update(opts.buffer).digest("hex")` đồng bộ (dòng 424) trên buffer tối đa `MAX_GATEWAY_FILE_BYTES = 100 MB`, sau đó gọi `fs.writeFileSync(absPath, opts.buffer)` đồng bộ (dòng 479) **bên trong `db.transaction(...)` (dòng 429–505)**! Nghĩa là **khóa ghi SQLite bị giữ trong suốt thời gian disk I/O `writeFileSync` hoàn tất**.
  - `readGatewayFileBuffer()` (`files.ts:661–687`): gọi `fs.existsSync` + `fs.readFileSync(abs)` đồng bộ cho tệp tới 100 MB (vẫn được gọi bởi `downloadResourceBuffer()` tại `resources.ts:81–105`, `conformGatewayVideoDuration()` tại `files.ts:690–737`, `readGatewayImageAsDataUrl()` tại `files.ts:814–833`, và `qaImages()` tại `cinemaManager.ts:1534–1580`).
  - `POST /api/resources/upload` (`index.ts:85`) và `POST /api/files/upload` (`files.ts:977`) nạp toàn bộ body `50 MB` / `100 MB` vào RAM bằng `express.raw(...)` trước khi hash và ghi xuống đĩa.
- **FFmpeg / FFprobe Subprocess (`files.ts`, `cinemaManager.ts`):**
  - `conformGatewayVideoDuration()` (`files.ts:690–737`), `imageBufferToVisionDataUrl()` (`files.ts:740–812`), và `qaImages()` (`cinemaManager.ts:1534–1580`) đã tách chuyển mã video/ảnh sang tiến trình con `execFileAsync("ffmpeg"/"ffprobe")`, nhưng vẫn `readGatewayFileBuffer` (sync) và giữ nhiều `Buffer` + base64 frame trong RAM cùng lúc.

#### C. Trạng thái In-Memory & Kết nối Dài (Long-lived Connections)
Toàn bộ các thành phần sau phụ thuộc vào **một bộ nhớ chung duy nhất** trong `server/src/index.ts`:
- `relayEvents` (`server/src/events.ts`): `EventEmitter` trong RAM điều phối:
  - Long-poll `waitForRecipientMessage` / `waitForRecipientPatch` (`/functions/v1/claim_message`, timeout tối đa 25s trong `relay/routes.ts`).
  - `waitForMessageResult` (đồng bộ kết quả cho API callers).
  - `emitToolProjectUpdated` → SSE stream `GET /api/tools/projects/:id/events` (`tools.ts:1478–1551`, `4660`).
- **WebSocket Hub (`server/src/relay/ws.ts`):** giữ `activeSockets = new Set<SocketState>()` gắn trực tiếp vào `HttpServer` (`/functions/v1/ws`), nhận `relayEvents.onMessageQueued` / `onPatchQueued` để bắn frame `message_available` / `patch_available` tức thì tới Muse runner.
- **6 Vòng lặp nền Singleton + Startup Hook khởi động trong `server/src/index.ts` (dòng 169–176):**
  1. `startMaintenance()` (`db.ts`) — prune usage + nightly `db.backup()`
  2. `startPatchSyncLoop()` (`patches.ts`) — đồng bộ migration cho fleet Muse
  3. `startLeaseSweeper()` (`relay/queue.ts`) — quét lease hết hạn
  4. `startUsageScheduler()` (`usageScheduler.ts`) — mỗi 1 giờ gửi `/usage` command cho mọi Muse
  5. `startCinemaManagers()` (`cinemaManager.ts`) — `setInterval(..., 15_000)` + các `Map`/`Set` in-memory (`working`, `activeRuns`, `scheduledRuns`, `inFlightQa`, `jobWaiters`, `roundTimeoutTimers`, `projectAbortControllers`)
  6. `startImageJobs()` (`imageJobs.ts`) — `setInterval(pump, 500)` + `active = new Map()` điều tiết concurrency theo actor/owner/provider
  7. *(One-time cleanup hook)* `startProductionVerbose()` (`productionVerbose.ts:431–434`) — không còn interval polling DB; chỉ dọn legacy triggers/bảng một lần lúc boot, trong khi `productionVerbose.ts` vẫn giữ `fingerprints = new Map()` (`MAX_FINGERPRINT_ENTRIES = 500`) in-memory và ghi rotating JSONL bằng `appendFileSync`.
- **Bộ đệm & Rate-limit In-Memory khác:**
  - `auth.ts`: `loginFailuresByIp` (anti brute-force 5 lần / 15 phút), `lastSeenWrites`
  - `relay/routes.ts`: `failedAuthByIp` (30 lần / 60s), `shuttingDown`
  - `relay/queue.ts`: `lastHeartbeatWriteMs` (throttle ghi DB 60s)
  - `tools.ts`: `activeJobControllers = new Map<string, AbortController>()`
  - `resources.ts`: `inFlightThumbs = new Map<string, Promise<ThumbResult>>()` (coalesce cache-miss thumbnail trong RAM của 1 process)

### 1.4 Harmonic Efficiency: Tôn trọng Thiết kế Cũ & Nguyên tắc Chọn Kiến trúc

Codebase `muse-relay` được thiết kế khéo léo theo mô hình **Modular Monolith on Single Node + SQLite WAL**, ưu tiên **zero external dependencies** (chỉ cần 1 container Node 22 + `ffmpeg`, mount `./data:/app/data` trong `docker-compose.yml`). Nhờ vậy, triển khai rất gọn, latency đọc SQLite dưới 0.1 ms, và `RelayEventBus` đồng bộ tin nhắn tới WS/SSE trong vài micro-giây.

Vì vậy, ta **không** nên đập bỏ để chuyển sang microservices phức tạp khi chưa cần. Mục tiêu của thiết kế mới là **đạt được sự cô lập CPU/blocking giống PHP-FPM ở những điểm nghẽn thực sự, trong khi vẫn giữ được hiệu năng event-driven cho WebSocket/SSE và tính đơn giản vận hành**.

---

## 2. 🔍 Surgical Critique & Red Teaming (What Could Break?)

Nếu áp dụng **mô hình đa tiến trình kiểu PHP-FPM (`cluster` / PM2 / Nginx + N instance Node)** một cách ngây thơ lên `muse-relay` hiện tại, hệ thống sẽ gãy ở **6 vector nghiêm trọng** sau:

### 2.1 Split-Brain EventBus, WebSocket & SSE
- **Kịch bản lỗi:** Muse runner #1 giữ WebSocket tới **Worker Process A**. Owner bấm tạo ảnh/chat hoặc `cinemaManager` chạy ở **Worker Process B**, gọi `relayEvents.emitMessageQueued(recipient, id)`. Vì `EventEmitter` chỉ nằm trong RAM của Process B, Process A **không bao giờ nhận được chuông báo**, khiến Muse runner phải chờ timeout hoặc mất real-time. Tương tự, SSE `GET /api/tools/projects/:id/events` ở Process A không nhận được `emitToolProjectUpdated` từ Process B.

### 2.2 Nhân bản N lần Các Background Singleton Loops & Đụng độ Ghi Log Rotating
- **Kịch bản lỗi:** Nếu chạy 4 HTTP worker processes mà mỗi worker đều chạy `server/src/index.ts` nguyên bản:
  - `startUsageScheduler()` sẽ bắn **4 lệnh `/usage` cùng lúc** tới mỗi Muse mỗi giờ (trước khi dòng đầu tiên kịp ghi DB hoặc do race condition giữa SELECT-then-INSERT).
  - `startImageJobs()` chạy `pump()` 500ms/lần trên cả 4 process → `active` Map tách rời khiến tổng concurrency vượt ngưỡng `max_concurrency` của provider (dẫn tới HTTP 429 hoặc double-billing!).
  - `startCinemaManagers()` chạy 4 `executeCinemaManagerPass` song song cho cùng 1 `project_id` → trùng lặp prompt gửi tới Muse và ghi đè `progress_json`.
  - `productionVerbose.ts` (`appendRotatingJsonl` tại dòng 57–74): nếu nhiều worker process cùng gọi `appendFileSync` và `rotateJsonlFile` (`renameSync` / `rmSync`) đồng thời trên cùng `verbose.jsonl` hoặc `logs/debug.jsonl`, các tiến trình sẽ race khi xoay file (một process rename mất file đang ghi, hoặc đan xen dòng/lệch ngưỡng 10 MB), đồng thời `fingerprints` Map tách rời làm ghi trùng `conversation_snapshot`.
  - `startMaintenance()` chạy `db.backup()` 4 lần đồng thời làm kẹt disk I/O.

### 2.3 Bẫy `better-sqlite3` Multi-Writer Contention (`SQLITE_BUSY` Stall)
- **Kịch bản lỗi:** SQLite WAL cho phép **nhiều reader đọc song song với 1 writer**, nhưng **chỉ có đúng 1 writer tại một thời điểm**.
- Trong Node.js `better-sqlite3`, mọi hàm SQL đều là **đồng bộ (blocking)**. Khi Worker A đang chạy `claimTx.immediate()` hoặc `gcUnreferencedOwnerFiles()` hoặc `saveGatewayFile()` (hiện còn giữ `fs.writeFileSync` bên trong transaction!), Worker B cố thực hiện `INSERT`/`UPDATE`:
  - `busy_timeout = 5000` khiến C++ binding của `better-sqlite3` **ngủ/retry đồng bộ ngay trên V8 thread của Worker B** trong tối đa 5 giây.
  - Kết quả: thay vì "thoát nghẽn như PHP", cả Worker B bị treo cứng toàn bộ event loop (kể cả các SSE/WS đang bám trên Worker B)! Nếu vượt quá 5s, request nổ `SQLITE_BUSY` (`database is locked`).

### 2.4 Rò rỉ Bảo mật Brute-Force & Throttle In-Memory
- `auth.ts` lưu `loginFailuresByIp` trong `Map` RAM (5 lần sai / 15 phút). Với 4 worker round-robin, kẻ tấn công có thể thử `5 × 4 = 20` mật khẩu trước khi bị chặn.
- `relay/queue.ts` dùng `lastHeartbeatWriteMs` trong RAM; `tools.ts` dùng `activeJobControllers` trong RAM → bấm Cancel job ở Worker B sẽ không abort được `AbortController` đang nằm ở Worker A! `inFlightThumbs` (`resources.ts:39`) cũng không coalescing được giữa các process nếu chưa khóa tập trung.

### 2.5 Ô nhiễm RAM khi Dùng `worker_threads` Sai Cách
- Nếu copy nguyên `Buffer` 50–100 MB (như payload ảnh `requestProviderImages` hoặc video upload) sang nhiều worker thread mà không chuyển quyền sở hữu (`transferList` với `ArrayBuffer`) hoặc không giới hạn `maxQueue` trong pool, peak RSS sẽ tăng vọt và kích hoạt OOM killer trên container nhỏ.

### 2.6 Anti-Scope Creep Filter (Những thứ CẤM làm ở giai đoạn đầu)
- **CẤM** chuyển toàn bộ schema SQLite (23 bảng, triggers SQLite `json_extract`, `PRAGMA`) sang PostgreSQL ngay lập tức khi chưa tách xong CPU bottleneck và Control-Plane — rủi ro regression quá lớn so với lợi ích.
- **CẤM** chạy `cluster` / PM2 đa tiến trình cho API server **trước khi** tách 6 background loops (và chuẩn hóa log writer) ra khỏi HTTP worker và bỏ `fs.writeFileSync` khỏi transaction SQLite.
- **CẤM** dùng `SharedArrayBuffer` giữa nhiều HTTP process (không khả thi giữa OS processes độc lập; chỉ dùng trong `worker_threads` cùng process nếu cần).

---

## 3. 🗺️ Implementation Plan Blueprint: Đánh giá 3 Phương án & Kiến trúc Đề xuất

### 3.1 Ma trận Đánh giá 3 Hướng Tiếp cận trong Node.js / TypeScript

| Tiêu chí | Hướng 1: **Worker Thread Pool (`node:worker_threads` / `piscina`)** | Hướng 2: **Multi-Process Cluster (`node:cluster` / PM2 / Nginx + N processes)** | Hướng 3: **Hybrid Architecture (Control-Plane Singleton + CPU Thread Pool + N Stateless Edge Workers)** *(Khuyến nghị)* |
| :--- | :--- | :--- | :--- |
| **Tương đồng mô hình PHP** | Giống **Swoole Task Workers**: main event loop xử lý I/O + SSE/WS, đẩy CPU-bound sang OS threads thật. | Giống **PHP-FPM**: `N` process tách biệt, shared-nothing trên mỗi HTTP request. | Giống **PHP-FPM / RoadRunner kết hợp Dedicated Queue & Socket Broker**: tách rạch ròi Control-Plane, CPU Pool, và Edge HTTP. |
| **Giải quyết nghẽn CPU (`sharp`, JSON lớn, hash, base64)** | **Rất tốt** — chạy song song trên nhiều CPU cores, zero-copy `ArrayBuffer` transfer. | **Tốt** — chia đều theo process, nhưng 1 request nặng vẫn làm kẹt các SSE/WS nằm chung worker đó. | **Tốt nhất** — vừa tách CPU khỏi event loop bằng `piscina`, vừa nhân bản HTTP Edge khi tải kết nối tăng. |
| **Tương thích `RelayEventBus`, WS, SSE** | **100% nguyên bản** — chỉ có 1 process nên `EventEmitter` và `activeSockets` chạy bình thường. | **Gãy** nếu làm ngây thơ — bắt buộc phải thêm Redis Pub/Sub + Sticky sessions cho WS/SSE. | **An toàn theo lộ trình** — Phase 1 giữ 1 HTTP/WS process + thread pool; Phase 2-3 tách Control-Plane + PubSub. |
| **Tương thích `better-sqlite3` WAL** | **100% an toàn** — vẫn là 1 process writer duy nhất (worker threads chỉ xử lý buffer/CPU, không mở connection ghi SQLite bừa bãi). | **Nguy hiểm** — N writers tranh lock `BEGIN IMMEDIATE`, dễ gây `SQLITE_BUSY` và đóng băng event loop. | **Kiểm soát chặt** — Phase 2 tập trung quyền ghi nền về Control-Plane; Phase 3 dùng SQLite queue/Redis hoặc chuyển writer sang async queue/Postgres nếu scale đa node. |
| **Độ phức tạp triển khai** | **Thấp** (không thêm hạ tầng ngoài `Dockerfile`). | **Cao** (cần Redis, sticky session, lock phân tán cho schedulers). | **Trung bình, chia pha rõ ràng** — mỗi pha đều ship được độc lập và có rollback ngay. |

### 3.2 Kiến trúc Đích Đề xuất (Hybrid Phased Architecture)

```mermaid
graph TD
    Client["Dashboard / Muse Runners / /v1 API Clients"] --> Proxy["Reverse Proxy (Nginx / Caddy)<br/>Sticky WS/SSE or Same-Origin"]

    subgraph EdgePool["HTTP & Realtime Edge Layer (1 -> N Workers)"]
        HTTP1["Edge Worker 1 (Express + WS + SSE)"]
        HTTP2["Edge Worker N (Express + WS + SSE)"]
        CPUPool1["Worker Thread Pool (piscina)<br/>sharp decode/resize, sha256, JSON/ZIP"]
        HTTP1 --> CPUPool1
    end

    subgraph ControlPlane["Control-Plane Singleton Process (1 Instance)"]
        Sched["Schedulers:<br/>cinemaManager, imageJobs, usageScheduler,<br/>patchSync, leaseSweeper, productionVerbose, maintenance"]
        CPUPool2["Worker Thread Pool (piscina)<br/>QA frames, image staging"]
        Sched --> CPUPool2
    end

    Proxy --> HTTP1
    Proxy --> HTTP2

    HTTP1 <-->|"IPC / Redis PubSub<br/>(message_queued, project_updated, abort)"| ControlPlane
    HTTP2 <-->|"IPC / Redis PubSub"| ControlPlane

    EdgePool -->|"Reads + Short Writes (WAL)"| DB[("SQLite WAL + File Store<br/>data/relay.db & data/files/")]
    ControlPlane -->|"Batch / Background Writes"| DB
```

### 3.3 Giải thích Chi tiết 3 Trụ cột Kỹ thuật

1. **Trụ cột 1 — `piscina` Worker Thread Pool cho CPU & Sync Buffer (Làm ngay ở Phase 1):**
   - Tách toàn bộ hàm nặng khỏi V8 main thread sang `server/src/workers/cpuPool.ts` (dùng `piscina` với `minThreads: 1`, `maxThreads: Math.max(2, os.cpus().length - 1)`, `maxQueue` giới hạn backpressure để trả `503 server_busy` thay vì OOM).
   - **Các tác vụ đưa vào `piscina`:**
     - `validateRasterImage()` (`server/src/imageProviders.ts`): `sharp` metadata + `stats()` + decode check.
     - `decodeImageBase64()` (`imageProviders.ts`) và phần `sharp` resize/WebP encode trong `generateAndCacheThumb()` (`server/src/resources.ts:233–293`, vốn đã có async `data/thumb-cache/` và `inFlightThumbs` coalescing) để cô lập hoàn toàn CPU/RAM của `libvips` khỏi tiến trình HTTP chính khi có hàng loạt cache-miss.
     - `sha256` hashing cho file lớn (10–100 MB) trong `saveGatewayFile()` (`server/src/files.ts`) — hoặc streaming `createHash("sha256")` qua `fs.createReadStream` kết hợp async `fs/promises.writeFile` **bên ngoài** `db.transaction(...)`!
     - Đóng gói/parse JSON cực lớn (`captureProductionConversation` trong `productionVerbose.ts:232–284`, export storyboard/OpenCut project manifest).
   - **Quy tắc truyền dữ liệu:** Dùng `piscina.run({ ... }, { transferList: [uint8.buffer] })` cho buffer lớn hoặc truyền `filePath` để worker thread tự đọc/xử lý rồi trả metadata nhẹ về main thread — tránh copy bộ nhớ hai lần.

2. **Trụ cột 2 — Tách `fs` Sync I/O ra khỏi SQLite Transaction (Làm ngay ở Phase 1):**
   - Trong `server/src/files.ts` (`saveGatewayFile`, dòng 389–505): hiện tại `fs.writeFileSync(absPath, opts.buffer)` (dòng 479) nằm **bên trong** `db.transaction(...)`.
   - **Thiết kế lại:**
     1. Compute `sha256` bất đồng bộ (stream hoặc `piscina`).
     2. Kiểm tra dedup nhanh trong SQLite (`SELECT ... WHERE owner_id = ? AND sha256 = ?`).
     3. Ghi file ra đĩa bằng `await fs.promises.writeFile(tempPath, ...)` + `await fs.promises.rename(...)` **ngoài transaction**.
     4. Mở transaction SQLite siêu ngắn (< 1 ms) để `INSERT INTO relay_files` (nếu trong lúc ghi có race dedup thì xóa file tạm).
   - Tương tự cho `readGatewayFileBuffer` (`files.ts:661–687`, đang dùng `fs.readFileSync` trong `downloadResourceBuffer`, `conformGatewayVideoDuration`, `readGatewayImageAsDataUrl`, `qaImages`) và `appendRotatingJsonl` (`productionVerbose.ts:57–74`, đang dùng `statSync`/`appendFileSync`/`renameSync`): chuyển sang `fs/promises` hoặc streaming (`fs.createReadStream`), vì riêng `handleResourceThumb()` đã dùng `fs/promises.readFile`.

3. **Trụ cột 3 — Tách Control-Plane vs HTTP Edge Workers + Pub/Sub (Phase 2 & Phase 3):**
   - **Phase 2 (Tách vai trò — vẫn có thể chạy trong 2 process trên cùng host/`Dockerfile`):**
     - `server/src/controlPlane.ts` (Control-Plane, 1 bản duy nhất): chạy 6 vòng lặp nền (`startMaintenance`, `startPatchSyncLoop`, `startLeaseSweeper`, `startUsageScheduler`, `startCinemaManagers`, `startImageJobs`) và gom ghi log `productionVerbose.ts` (hoặc đồng bộ xoay vòng log an toàn).
     - `server/src/index.ts` (HTTP/WS/SSE Edge): chỉ mount Express + WebSocket + `piscina`, có cờ `RELAY_PROCESS_ROLE=edge | control | all` (mặc định `all` cho dev/single-container backward compatibility).
   - **Phase 3 (Scale `N` Edge Workers giống PHP-FPM khi lưu lượng HTTP/upload/chat tăng cao):**
     - Bổ sung `EventBus` adapter hỗ trợ **Redis Pub/Sub** (khi cấu hình `REDIS_URL`, giữ `RelayEventBus` `EventEmitter` làm driver mặc định khi không có Redis) để chuyển tiếp:
       - `message_queued:<recipient>`, `patch_queued:<recipient>`, `message_result:<id>`, `tool_project_updated:<projectId>`, `job_abort:<jobId>`.
     - Chuyển `loginFailuresByIp` (`auth.ts`), `failedAuthByIp` (`relay/routes.ts`), và `activeJobControllers` cancel flags sang Redis (hoặc bảng SQLite TTL ngắn / control-plane RPC).
     - Đặt Nginx / Caddy phía trước `N` Edge Worker processes với `ip_hash` / cookie sticky (tốt cho SSE/WS reconnect) và offload streaming file lớn nếu cần.
     - **Lưu ý ranh giới SQLite ở Phase 3:** Nếu mở rộng lên nhiều HTTP writer (`N >= 4`) hoặc multi-host, `better-sqlite3` sẽ chạm trần 1 writer lock. Lúc đó cân nhắc: (a) giữ mọi ghi nền nặng trong Control-Plane qua job queue (`relay_jobs` SQLite hoặc BullMQ), hoặc (b) chuyển tầng DB sang PostgreSQL (tách `db.ts` qua repository interface).

### 3.4 File Mutation Manifest (Cho Kế hoạch Triển khai Tương lai — Hiện chưa thực thi)

> ⚠️ Danh sách dưới đây là **manifest đề xuất** để team kỹ thuật rà soát trước khi viết code. Không có tệp nào bị sửa trong bước nghiên cứu này.

- **Phase 1 (Zero-Infra Thread Pool & Non-blocking I/O):**
  - `[NEW]` `server/src/workers/cpuPool.ts`: Quản lý `piscina` worker pool, giới hạn queue/backpressure và graceful shutdown (`pool.destroy()`).
  - `[NEW]` `server/src/workers/imageWorker.ts`: Thực thi `sharp` (`validateRasterImage`, thumbnail WebP resize) và `decodeImageBase64` trong worker thread.
  - `[MODIFY]` `server/src/imageProviders.ts`: Ủy quyền `validateRasterImage` & `decodeImageBase64` sang `cpuPool` (có fallback hoặc timeout rõ ràng).
  - `[MODIFY]` `server/src/files.ts`: Đưa `writeFile` bất đồng bộ ra ngoài `db.transaction` trong `saveGatewayFile`; thêm async reader/hasher cho `readGatewayFileBuffer`.
  - `[MODIFY]` `server/src/resources.ts`: Ủy quyền bước `sharp` resize/WebP encode trong `generateAndCacheThumb` sang `cpuPool` (giữ nguyên `data/thumb-cache/` và `inFlightThumbs` coalescing), đồng thời chuyển `downloadResourceBuffer` sang async file read.
  - `[MODIFY]` `server/src/index.ts`: Thêm đo Event Loop Lag (`/api/health` hoặc metrics nội bộ `monitorEventLoopDelay` từ `node:perf_hooks`) và đóng `cpuPool` trong `handleShutdown()`.

- **Phase 2 (Control-Plane vs Edge Split):**
  - `[NEW]` `server/src/controlPlane.ts`: Entrypoint singleton chạy 6 vòng lặp nền (`cinemaManager`, `imageJobs`, `usageScheduler`, `patches`, `leaseSweeper`, `maintenance`) + cleanup `installProductionVerboseJournal`.
  - `[MODIFY]` `server/src/index.ts`: Hỗ trợ biến môi trường `RELAY_PROCESS_ROLE=all|edge|control` (mặc định `all`).
  - `[NEW]` `server/src/bus/redisBus.ts`: Adapter Redis Pub/Sub cho `RelayEventBus` (`server/src/events.ts`) khi chạy tách process (`edge` + `control`).
  - `[MODIFY]` `server/src/events.ts`: Trừu tượng hóa `RelayEventBus` qua interface `EventTransport` (`InMemoryTransport` | `RedisPubSubTransport`).

- **Phase 3 (Multi-Worker Edge Pool kiểu PHP-FPM):**
  - `[MODIFY]` `server/src/auth.ts` & `server/src/relay/routes.ts`: Chia sẻ rate-limit (`loginFailuresByIp`, `failedAuthByIp`) qua store dùng chung (Redis/SQLite).
  - `[MODIFY]` `server/src/tools.ts` & `server/src/cinemaManager.ts`: Chuyển tín hiệu `abortJob` / `stopCinemaManager` qua `RelayEventBus` (cross-process) thay vì chỉ `activeJobControllers` cục bộ trong RAM.
  - `[MODIFY]` `server/src/productionVerbose.ts`: Điều phối ghi/xoay vòng `verbose.jsonl` & `debug.jsonl` an toàn đa tiến trình (atomic lock hoặc chuyển log stream qua Control-Plane/stdout JSON).
  - `[MODIFY]` `docker-compose.yml` & `Dockerfile`: Thêm tùy chọn profile multi-container (`muse-relay-control`, `muse-relay-edge` × N, `redis`, `nginx`/`caddy`).

---

## 4. 🧪 Validation Protocol & Ground Truth Verification

Để chứng minh thiết kế mới thật sự giải quyết nghẽn event loop mà không gây race condition:

1. **Đo lường Baseline trước & sau Phase 1 (`monitorEventLoopDelay`):**
   - Dùng `perf_hooks.monitorEventLoopDelay({ resolution: 10 })` ghi p50/p95/p99 event-loop lag khi tải đồng thời:
     - 10 client mở SSE `/api/tools/projects/:id/events`
     - 10 Muse WS giả lập ping mỗi 5s
     - Bắn liên tục 20 request `POST /api/resources/thumb` (cache-miss ảnh 8–15 MB) và `saveGatewayFile` (file 30–50 MB) + `validateRasterImage`.
   - **Ngưỡng đạt:** p99 event-loop lag < **50 ms** (so với hiện tại có thể nhảy lên hàng trăm ms–giây khi `readFileSync`/`writeFileSync` + `sharp`/base64 chạy dồn).

2. **Kiểm thử Stress & Contention cho SQLite WAL (Phase 1–2):**
   - Kịch bản song song: `claimMessage` (`claimTx.immediate()`) chạy liên tục ở Edge + `captureProductionConversation` / `recordProductionMessageExchange` + `gcUnreferencedOwnerFiles` + `saveGatewayFile` cùng sha256 (kiểm tra deduplication không bị lỗi `UNIQUE` hoặc orphan file trên disk).
   - Xác minh không xuất hiện `SQLITE_BUSY` chưa xử lý và toàn bộ `npm test` + `npm run typecheck` vượt qua.

3. **Kiểm thử Cross-Process Pub/Sub & Grace Shutdown (Phase 2–3):**
   - Chạy 1 `control` + 2 `edge` processes: Muse WS kết nối vào `edge-1`, request gửi tin hoặc CinemaManager tạo job từ `control`/`edge-2` → verify Muse nhận `message_available` trong `< 20 ms`, SSE dashboard cập nhật tức thì.
   - Gửi `SIGTERM` trong lúc có `submit_result` in-flight → xác nhận 2-phase shutdown (`SHUTDOWN_GRACE_MS=15000`) vẫn hoàn tất ở cả Edge lẫn Control-Plane.

---

## 5. 🔄 Rollback Strategy & Failure Containment

- **Cơ chế Feature Flag / Instant Rollback (< 60 giây):**
  - Phase 1: Bọc `cpuPool` sau env `ENABLE_WORKER_POOL=true|false` (mặc định bật sau khi test; đặt `false` để fallback ngay về thực thi trực tiếp trên main thread nếu native addon `sharp` trong `worker_threads` gặp sự cố trên Alpine/musl).
  - Phase 2–3: Giữ `RELAY_PROCESS_ROLE=all` làm mặc định. Nếu split process + Redis gặp lỗi hạ tầng, chỉ cần sửa env về `RELAY_PROCESS_ROLE=all` (và không chạy container `control`/`edge` phụ) rồi `docker compose up -d` để quay lại kiến trúc monolith ổn định trong < 30s mà **không cần migrate dữ liệu DB**.
- **Circuit Breakers:**
  - `piscina` đặt `maxQueue` (ví dụ 64 tác vụ ảnh/CPU): quá tải trả `503 retry_later` thay vì làm tràn RAM container.
  - Nếu `sharp` trong worker thread crash (segfault từ ảnh malformed), chỉ worker thread đó tự khởi động lại; main process HTTP/WS/SSE hoàn toàn vô sự (đạt đúng mục tiêu **crash isolation kiểu PHP-FPM**).
