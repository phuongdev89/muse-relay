[English](README.md) | **Tiếng Việt**

# Muse Relay

> Trung tâm điều phối bất đồng bộ, API gateway tương thích OpenAI, Tool Studio và kênh vá bảo trì ký chữ ký Ed25519 kết nối dashboard của owner với các AI agent qua WebSocket, HTTP Long-Poll và truyền tải tài nguyên Gateway (`gw://`) trên một host duy nhất.

Muse Relay cho phép một owner đã xác thực gửi các tác vụ `chat`, `image`, `video` và `command` (`/usage`, `/version`) tới từng agent độc lập, tổ chức theo **Projects & Conversations** (1:1, nhóm điều phối bằng `@mention`, OpenAI collaborator hoặc hỗn hợp cross-tag), sản xuất chuỗi video nhiều cảnh trong **Tool Studio (CinemaFlow)**, mở cổng API tương thích OpenAI **`/v1/*`**, và phát hành bản vá/migration ký Ed25519 đồng bộ toàn hạm đội.

Hệ thống chạy hoàn toàn trên server **Node.js (>= 20.11) + Express 5 + TypeScript** (`server/`) với **SQLite WAL** cục bộ (`data/relay.db`) và kho file Gateway (`data/files/`), cùng giao diện **React 18 + Vite 6 + TypeScript** SPA (`dashboard/`).

---

## Khởi chạy nhanh (Quick Start)

> **Yêu cầu**: **Node.js >= 20.11** (bắt buộc cho `import.meta.dirname` trong `server/`), **npm**, và **Python 3** (kèm thư viện `cryptography` cho `scripts/sign-patch.py`). Xem thêm [Hướng dẫn Cài đặt & Vận hành](docs/setup-guide.vi.md).

```bash
# 1. Tạo .env từ bản mẫu (xem .env.example)
cp .env.example .env

# 2. Cài dependencies cho cả server/ và dashboard/
npm run install:all

# 3. Kiểm tra kiểu TypeScript ở cả server/ và dashboard/
npm run typecheck

# 4. Chạy chế độ dev (Express :3000 + Vite HMR :5173 với proxy /api)
npm run dev
```

Cho **production** (biên dịch `server/dist/` và `dashboard/dist/`, phục vụ `/api/*`, `/functions/v1/*`, `/v1/*`, `/api/v1/*` và static SPA trên cùng 1 cổng `PORT`, mặc định `3000`):

```bash
npm run build
npm start
```

Chạy bộ acceptance test cục bộ (tự khởi tạo server Express + SQLite + WebSocket cô lập):

```bash
npm test
```

---

## Cấu hình biến môi trường (`.env.example`)

Sao chép [`.env.example`](.env.example) thành `.env` và điền:

| Biến | Mục đích |
|---|---|
| `PORT`, `PUBLIC_BASE_URL`, `OWNER_DISPLAY_NAME` | Cổng HTTP/WS (mặc định `3000`), URL public của Gateway (cho `/api/config` & CSRF), và tên hiển thị của owner |
| `OWNER_EMAIL`, `OWNER_PASSWORD` / `OWNER_PASSWORD_HASH` | Tài khoản owner khởi tạo lần đầu vào `owner_users` khi DB trống |
| `FILE_STORAGE`, `FREEZE_SUBMIT`, `RELAY_DB_PATH` | Chế độ file Gateway (`gateway`), đóng băng submit khi bảo trì (`false`), đường dẫn SQLite (mặc định `data/relay.db`) |
| `RELAY_SIGNING_SECRET` | Khóa HMAC-SHA256 ký `relay_messages`, signed URL file (`/functions/v1/files/:id`, `/api/files/:id`) và resource proxy |
| `PATCH_PUBLIC_KEY`, `PATCH_PRIVATE_KEY` | Cặp khóa Ed25519 (hoặc `PATCH_PRIVATE_KEY_PATH`) để ký/xác minh manifest bản vá (`python scripts/sign-patch.py keygen`) |
| `RELAY_OWNER_ID` *(tùy chọn)* | Allowlist UUID owner duy nhất nếu muốn khóa cứng |

---

## Kiến trúc & Các Route

```text
Trình duyệt (React 18 + Vite 6 + TypeScript SPA — dashboard/)
    └──► Express 5 Server (Node.js >= 20.11 + TypeScript — server/) + SQLite WAL (data/relay.db) + Files (data/files/)
           ├─ Auth & Config:      /api/health, /api/config, /api/auth/*
           ├─ Owner Relay API:    /api/muses*, /api/groups*, /api/projects*, /api/conversations*, /api/messages/submit
           ├─ Endpoint Agent:     GET /functions/v1/ws (WebSocket), POST /functions/v1/{claim_message,submit_result,claim_patch,submit_patch_result,upload}, GET /functions/v1/files/:id
           ├─ Resource Proxy:     GET /api/resources/raw, POST /api/resources/{upload,temp-link,thumb,distribute}, POST /api/files/upload, GET /api/files/:id
           ├─ OpenAI Proxy:       POST /api/openai/{test,chat}
           ├─ Tool Studio:        /api/tools/projects*, /storyboard, /generate
           ├─ Bản vá / Migrations: /api/patches/{migrations,sync,retry}
           ├─ Keys & Usage:       /api/keys*, /api/usage/{summary,relay-summary,logs}
           ├─ OpenAI Gateway:     /v1/* và /api/v1/* (Bearer sk-relay-...)
           └─ Static SPA:         GET /* (phục vụ dashboard/dist/ trong production)
```

### Điểm nổi bật của giao thức v2.0.0
- **Kết nối lai (WebSocket + HTTP Long-Poll)**: Kênh chính `GET /functions/v1/ws` (xác thực `x-relay-token`, heartbeat `ping`/`pong`, tự đẩy message & patch mới, tự drain nhiều lượt khi reconnect) và fallback HTTP POST (`claim_message` / `claim_patch` hỗ trợ `wait_seconds: 0..25`).
- **Tài nguyên Gateway (`gw://<uuid>/<filename>`)**:
  - File đầu ra của agent upload lên `POST /functions/v1/upload` (tối đa `100 MiB`), **bắt buộc bind** với `message_id` + `claim_id` đang active và tự deduplicate theo `(message_id, claim_id, filename, sha256)` dùng SHA-256 server tự tính.
  - `submit_result` kiểm tra mọi đường dẫn trong `output.file_paths` thuộc đúng agent, đúng `message_id` và `claim_id`.
  - File tham chiếu đầu vào truyền qua `params.reference_file_paths` + URL ký HMAC hiệu lực 1 giờ `message.reference_signed_urls` (`GET /functions/v1/files/:id` hỗ trợ `Range`).
- **Graceful Shutdown 2 pha**: Khi nhận `SIGTERM` / `SIGINT`, `claim_message`/`claim_patch` trả ngay `503 server_shutting_down`, vẫn nhận các `submit_result`/`submit_patch_result` đang chạy trong `SHUTDOWN_GRACE_MS` (mặc định `15000`), rồi đóng WS và SQLite WAL an toàn.

---

## Tài khoản dashboard và phân quyền

Vào **Mission Control → Người dùng** (`/agents/users`) để thêm tài khoản. Tài khoản hiện có giữ quyền **Admin**. Admin có thể tạo user, đổi quyền, đặt lại mật khẩu, khóa hoặc xóa tài khoản. Tài khoản mới mặc định có quyền **User**, dùng chung workspace của Admin để làm việc với dự án, hội thoại và công cụ; không được truy cập Mission Control, cài đặt hệ thống, quản lý agent, API key, bản vá và nhật ký request. Backend kiểm tra quyền trên từng API quản trị. Thay đổi quyền, mật khẩu hoặc trạng thái sẽ thu hồi phiên đăng nhập; tài khoản chủ workspace được bảo vệ khỏi khóa, hạ quyền và xóa.

Kiểm thử phân quyền bằng `npm --prefix server run build` rồi `npm run test:rbac`; bộ kiểm thử dùng cơ sở dữ liệu tạm riêng.

## Tài liệu chi tiết

- [`docs/README.md`](docs/README.md) — Mục lục tài liệu (EN & VI).
- [`docs/protocol-v2.0.0.md`](docs/protocol-v2.0.0.md) — Đặc tả giao thức v2.0.0 (WebSocket, Long-Poll, upload bind `gw://`, `/version`).
- [`docs/patches/v2.0.0/muse.md`](docs/patches/v2.0.0/muse.md) — File template duy nhất để nâng cấp thủ công agent lên v2.0.0.
- [`docs/setup-guide.vi.md`](docs/setup-guide.vi.md) — Hướng dẫn cài đặt, Docker & vận hành ([English](docs/setup-guide.md)).
- [`docs/architecture.md`](docs/architecture.md) — Kiến trúc hệ thống, schema SQLite, routes và nguyên tắc bảo mật.
- [`docs/examples/submit-example.ts`](docs/examples/submit-example.ts) — Ví dụ TypeScript gọi gửi tin nhắn.
