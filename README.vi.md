[English](README.md) | **Tiếng Việt**

# Muse Relay

> Trung tâm điều phối bất đồng bộ, API gateway tương thích OpenAI cho Muse, Tool Studio và kênh vá bảo trì ký chữ ký Ed25519 kết nối dashboard của owner với các AI agent Muse (mỗi agent cô lập trong Dropbox root riêng) cùng các endpoint tương thích OpenAI.

Muse Relay cho phép một owner đã xác thực gửi các tác vụ `chat`, `image`, `video` và `command` (`/usage`, `/version`) tới từng Muse độc lập, tổ chức agent theo **Projects & Conversations** (1:1, nhóm Muse điều phối bằng `@mention`, OpenAI collaborator hoặc hỗn hợp cross-tag), sản xuất chuỗi video nhiều cảnh trong **Tool Studio (CinemaFlow)**, mở cổng API tương thích OpenAI **`/v1/*`** cho Muse, và phát hành bản vá/migration ký Ed25519 đồng bộ toàn hạm đội.

Hệ thống kết hợp backend Supabase (Auth, Postgres, Storage và 6 Deno Edge Functions) với server **Node.js (>= 20.11) + Express 5 + TypeScript** dùng SQLite cục bộ (`data/relay.db`) (`server/`) và giao diện **React 18 + Vite 6 + TypeScript** SPA (`dashboard/`).

---

## Khởi chạy nhanh (Quick Start)

> **Yêu cầu**: **Node.js >= 20.11** (bắt buộc cho `import.meta.dirname` trong `server/`), **npm**, **Python 3** (kèm thư viện `cryptography` cho `scripts/sign-patch.py`), một **Supabase project**, và trên Windows cần **Git Bash** để chạy các script `.sh`. Xem hướng dẫn chi tiết từng bước tại [Hướng dẫn Cài đặt & Vận hành](docs/setup-guide.vi.md).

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

> **Lưu ý npm 12+ (`allowScripts`)**: Cả [`server/package.json`](server/package.json) và [`dashboard/package.json`](dashboard/package.json) đều đã khai báo `allowScripts` (`better-sqlite3@12.4.1`, `esbuild@0.28.2` và `esbuild@0.25.12`) để native module/binary được phép biên dịch khi cài đặt. Nếu đổi phiên bản Node hoặc hệ điều hành và cần rebuild thủ công native module, hãy chạy `npm --prefix server rebuild better-sqlite3`.

Cho **production** (biên dịch `server/dist/` và `dashboard/dist/`, phục vụ `/api/*`, `/v1/*`, `/api/v1/*` và static SPA trên cùng 1 cổng `PORT`, mặc định `3000`):

```bash
npm run build
npm start
```

Áp dụng migration Supabase, deploy 6 Edge Functions, sinh khóa Ed25519 và chạy bộ kiểm thử nghiệm thu live:

```bash
# Áp dụng từng SQL migration additive qua Management API (cần SUPABASE_ACCESS_TOKEN)
bash scripts/apply-migration.sh supabase/migrations/<file>.sql

# Deploy đủ 6 Edge Functions (submit_message, claim_message, submit_result, submit_patch, claim_patch, submit_patch_result)
bash scripts/deploy-functions.sh

# Sinh cặp khóa Ed25519 cho bản vá vào .env (PATCH_PUBLIC_KEY & PATCH_PRIVATE_KEY)
python scripts/sign-patch.py keygen

# Chạy bộ kiểm thử nghiệm thu live
bash scripts/acceptance-tests.sh
```

> **Lưu ý về migration**: Project remote không lưu lịch sử migration CLI khi áp dụng qua Management API, nên `supabase db push` sẽ chạy lại toàn bộ các file cũ. Hãy dùng `scripts/apply-migration.sh` để chạy từng migration mới (đều là additive + idempotent); SQL rollback cho `20261128001100_group_rules.sql` nằm ở [`scripts/rollback-group-rules.sql`](scripts/rollback-group-rules.sql).

---

## Cấu hình biến môi trường (`.env.example`)

Sao chép [`.env.example`](.env.example) thành `.env` và điền các nhóm biến sau:

| Nhóm biến | Các biến | Mục đích |
|---|---|---|
| **Supabase** | `SUPABASE_URL`, `SUPABASE_PUBLISHABLE_KEY`, `SUPABASE_SECRET_KEY`, `SUPABASE_JWT_SECRET` (tùy chọn dự phòng HS256; ES256 tự xác thực qua JWKS), `RELAY_DB_PATH` (tùy chọn đường dẫn SQLite, mặc định `data/relay.db`), `SUPABASE_ACCESS_TOKEN` (chỉ dùng cho CLI/deploy) | Kết nối `server/`, `dashboard/` (qua `/api/config`) và các script deploy tới Supabase và SQLite cục bộ |
| **Owner** | `RELAY_OWNER_ID` | UUID duy nhất của owner được allowlist khi kiểm tra JWT |
| **Signing Secret** | `RELAY_SIGNING_SECRET` | Khóa bí mật HMAC-SHA256 dùng để ký `relay_messages` lúc gửi và xác minh lúc claim |
| **Credential Muse** | `RELAY_TOKEN`, `RELAY_RECIPIENT_ID` | Token và recipient UUID của Nyx/Muse thử nghiệm dùng cho `scripts/acceptance-tests.sh` |
| **Server & Dropbox** | `PORT` (mặc định `3000`), `OWNER_DISPLAY_NAME` (mặc định `Owner`), `DROPBOX_APP_KEY`, `DROPBOX_APP_SECRET`, `DROPBOX_REFRESH_TOKEN`, `DROPBOX_ACCESS_TOKEN`, `OWNER_DROPBOX_ROOT` (mặc định `/owner/`) | Cổng Express, tên hiển thị owner và proxy Dropbox OAuth/API trực tiếp (0 tốn egress Supabase) |
| **Khóa vá Ed25519** | `PATCH_PUBLIC_KEY`, `PATCH_PRIVATE_KEY` | Khóa công khai Ed25519 (32-byte raw base64, cấp vào hướng dẫn onboarding qua `/api/config`) và khóa bí mật PKCS8 để ký manifest (hỗ trợ thêm `PATCH_PRIVATE_KEY_PATH`, mặc định `data/owner_patch_private.pem`) |

---

## Kiến trúc & Các Route

```text
Trình duyệt (React 18 + Vite 6 + TypeScript SPA — dashboard/)
    ├──► Express 5 Server (Node.js >= 20.11 + TypeScript — server/) + SQLite (data/relay.db)
    │      ├─ Health & Config:   GET /api/health, GET /api/config (kèm patchPublicKey)
    │      ├─ Dropbox Proxy:     GET /api/dropbox/raw, POST /api/dropbox/{upload,temp-link,thumb,distribute}
    │      ├─ OpenAI Proxy:      POST /api/openai/{test,chat}
    │      ├─ Tool Studio:       GET/POST/PATCH/DELETE /api/tools/projects*, /storyboard, /generate
    │      ├─ Bản vá / Migrations: GET/POST /api/patches/migrations, POST /api/patches/{sync,retry}
    │      ├─ Keys & Usage:      GET/POST/DELETE /api/keys*, GET /api/usage/{summary,relay-summary,logs}
    │      ├─ API Gateway Muse:  /v1/* và /api/v1/* (tương thích OpenAI, Bearer sk-relay-...)
    │      └─ Static SPA:        GET /* (phục vụ dashboard/dist/ trong production)
    │
    └──► Supabase (Auth + Postgres + Storage + 6 Deno Edge Functions)
           ├─ Edge Functions phía Owner (verify_jwt = true):  submit_message, submit_patch
           ├─ Edge Functions phía Muse  (x-relay-token):      claim_message, submit_result, claim_patch, submit_patch_result
           └─ Postgres (22 migrations strictly additive, RLS owner-only)
```

### Các Route Express 5 (`server/src/`)

- **Cơ bản**:
  - `GET /api/health` — Kiểm tra server sống (`{ ok: true }`).
  - `GET /api/config` — Đọc `.env` lúc runtime (`Cache-Control: no-store`) và trả `{ supabaseUrl, supabasePublishableKey, ownerDisplayName, dropboxConfigured, patchPublicKey }` để `dashboard/dist/` không chứa secret hardcode.
- **Dropbox Proxy (`server/src/dropbox.ts`)**:
  - `GET /api/dropbox/raw` — Proxy media thô dùng token HMAC ký theo query (phục vụ thẻ `<img>`/`<video>`).
  - `POST /api/dropbox/upload` — Yêu cầu JWT owner; nhận raw `application/octet-stream` tối đa **50 MB** ghi thẳng vào `dropbox_root` của Muse.
  - `POST /api/dropbox/temp-link`, `POST /api/dropbox/thumb`, `POST /api/dropbox/distribute` — Yêu cầu JWT owner; tạo link tạm, thumbnail và copy/phân phối file Dropbox giữa các Muse.
- **OpenAI Proxy (`server/src/openai.ts`)**:
  - `POST /api/openai/test`, `POST /api/openai/chat` — Yêu cầu JWT owner; tra cứu `relay_agents_openai` qua RLS, tự chèn `system_prompt` và gọi `/chat/completions` từ Node.
- **Tool Studio (`server/src/tools.ts`)**:
  - `GET /api/tools/projects`, `POST /api/tools/projects`, `GET /api/tools/projects/:id`, `PATCH /api/tools/projects/:id`, `DELETE /api/tools/projects/:id`
  - `POST /api/tools/projects/:id/storyboard` — Sinh kịch bản phân cảnh CinemaFlow JSON (4–25 cảnh) qua OpenAI Agent của project.
  - `POST /api/tools/projects/:id/generate` — Điều phối tác vụ `image` (`count` 1–4) hoặc `video` (`duration_seconds` 5–10) theo vòng xoay round-robin nguyên tử lọc đúng khả năng Muse, tự động copy `reference_dropbox_paths` chéo Muse khi cần.
- **Kênh vá / Migrations (`server/src/patches.ts`)**:
  - `GET /api/patches/migrations`, `POST /api/patches/migrations`, `POST /api/patches/sync`, `POST /api/patches/retry` — Tự ký manifest Ed25519 từ `.env` (`PATCH_PRIVATE_KEY` / `PATCH_PUBLIC_KEY` hoặc file PEM dự phòng) và phát hành tuần tự tới toàn bộ Muse (kèm vòng lặp đồng bộ nền mỗi 60 giây `startPatchSyncLoop()`).
- **API Keys & Usage (`server/src/apikeys.ts`)**:
  - `POST /api/keys`, `GET /api/keys`, `POST /api/keys/:id/revoke`, `DELETE /api/keys/:id`
  - `GET /api/usage/summary`, `GET /api/usage/relay-summary`, `GET /api/usage/logs` (`days=7|14|30`, `key_id`, `outcome=ok|error`, `limit=1..200`, `offset`).
- **Gateway Muse tương thích OpenAI (`server/src/gateway.ts` — `/v1/*` và `/api/v1/*`)**:
  - `GET /v1/openapi.json` — Đặc tả OpenAPI 3.1 công khai (không cần auth).
  - `GET /v1/models` — Danh sách Muse theo slug tên (`muse/<recipient>` vẫn được nhận làm alias tương thích).
  - `POST /v1/chat/completions`, `POST /v1/images/generations`, `POST /v1/images/edits` (multipart ≤ 10 MB, không hỗ trợ mask), `POST /v1/videos/generations`, `POST /v1/videos/edits`, `GET /v1/videos/generations/:id`.
  - `GET/POST /v1/projects`, `PATCH/DELETE /v1/projects/:id`, `GET/POST /v1/conversations`, `PATCH/DELETE /v1/conversations/:id`, `GET/POST /v1/conversations/:id/messages`.
  - Xác thực qua `Authorization: Bearer sk-relay-...`, giới hạn tốc độ in-memory `120 req/min/key`, giữ kết nối đồng bộ tối đa `300 s` cho chat/ảnh.

### SQLite cục bộ (`data/relay.db` — `server/src/db.ts`)

`server/` lưu toàn bộ dữ liệu riêng của server vào SQLite (`WAL` mode, tự dọn usage quá 90 ngày và sao lưu mỗi đêm vào `data/backups/`, giữ 14 bản):

- `relay_api_keys` (import snapshot từ Supabase khi khởi động, lưu SHA-256 `key_hash` và `key_secret` cho owner xem lại)
- `relay_api_usage` (log telemetry mọi request `/v1/*`)
- `relay_tools`, `relay_tool_runs`, `relay_tool_projects` (lưu project Tool Studio, JSON trạng thái và con trỏ round-robin `rr_cursors_json` theo từng capability)

### Supabase Edge Functions & Migrations (`supabase/`)

- **6 Edge Functions đang hoạt động**:
  - `submit_message` (`verify_jwt = true`) — Owner gửi tin (trực tiếp hoặc fan-out nhóm `@mention`, ký HMAC-SHA256).
  - `claim_message` (`verify_jwt = false`, `x-relay-token`) — Muse nhận job, đánh dấu `setup_done`, `last_claim_at` và cập nhật telemetry `X-Relay-Version` / `X-Patch-Seq` theo thời gian thực.
  - `submit_result` (`verify_jwt = false`, `x-relay-token`) — Kiểm tra lease & prefix `dropbox_root`, ghi nhận kết quả `/usage` & `/version`, và chuyển tiếp chuỗi `@mention` nhóm + copy tài nguyên cầu nối Dropbox.
  - `submit_patch` (`verify_jwt = true`) — Kiểm tra chữ ký Ed25519 của manifest và ghi vào `relay_patches`.
  - `claim_patch` (`verify_jwt = false`, `x-relay-token`, vẫn nhận `x-patch-token` cũ) — Ép thứ tự migration tuần tự và xác minh chữ ký Ed25519 trước khi giao bản vá.
  - `submit_patch_result` (`verify_jwt = false`, `x-relay-token`, vẫn nhận `x-patch-token` cũ) — Ghi trạng thái áp dụng (`applied` / `failed`) và đồng bộ `relay_version`, `patch_seq`, `relay_code_sha256` lên `relay_muses`.
- **22 SQL Migrations strictly additive** (`supabase/migrations/20261127000000_relay.sql` → `20261130002000_relay_migrations.sql`):
  - `relay_messages`, `relay_results` (production-frozen cho Nyx), `relay_muses` (SHA-256 `token_hash`, caps, heartbeat & telemetry phiên bản), `relay_groups` / `relay_group_members` / `relay_group_posts`, `relay_agents_openai` / `relay_projects` / `relay_project_agents` / `relay_conversations` / `relay_openai_messages`, `relay_api_keys` / `relay_api_usage` (bản Supabase đóng băng), `relay_patches` / `relay_patch_results` và `relay_migrations`.

---

## Tính năng Dashboard (`dashboard/`)

### Mission Control

- **Dashboard**: Thống kê KPI tổng quan, biểu đồ đường request/lỗi theo ngày, biểu đồ cột tác vụ relay (`chat`, `image`, `video`), top model và lượt gọi theo API key (`7 | 14 | 30` ngày).
- **Agents**:
  - Dải KPI hạm đội, thanh tìm kiếm/lọc (`Tất cả | Muse Relay | OpenAI Compatible`) và nút **`Bản vá`** ngay tại tiêu đề trang `.pane-head` (`ConsoleView.tsx`) để mở `MigrationsView` (kèm nút `Quay lại Agents`, không chiếm chỗ ở sidebar và vẫn giữ sáng mục `Agents` trên thanh bên).
  - **Wizard Thêm Muse 3 bước (`AddMuseWizard.tsx`)**:
    1. **Danh tính & Khả năng**: Nhập Tên, Email sở hữu Muse (tự sinh `/<email>/`) và tích chọn routing (`chat`, `image`, `video`).
    2. **Hướng dẫn tạo & chia sẻ Dropbox**: Copy nhanh tên thư mục (`<email>`), đường dẫn đầy đủ (`/<email>/`), email Owner nhận share, quyền chia sẻ `Can edit` và các OAuth scopes (`files.metadata.read`, `files.content.read`, `files.content.write`).
    3. **Hướng dẫn kết nối chuẩn & Token**: Khung hướng dẫn đặt ở trên cùng (`RELAY_VERSION="1.1.1"`, header `X-Relay-Version` / `X-Patch-Seq`, JSON chuẩn `/version`, `PATCH_OWNER_PUBLIC_KEY` lấy từ `/api/config`, dùng chung `x-relay-token` cho kênh vá) kèm nút **Copy hướng dẫn** và **Tải xuống (.md)**, cùng khung **`RELAY_TOKEN`** (`TokenPanel`) hiển thị 1 lần ở bên dưới (khóa đóng bằng Escape/click nền ở Bước 3 để tránh mất token).
  - **OpenAI-Compatible Agents**: Thêm/sửa endpoint `/chat/completions` và test kết nối/độ trễ trực tiếp từ server.
  - **Kiểm tra nhanh Muse**: Gửi lệnh `/usage` (thanh hạn mức AI + vòng tròn quota ở sidebar) và `/version` (semver, `patch_seq`, `code_sha256`) ngay trên card Muse hoặc gõ trực tiếp `/usage` / `/version` trong kênh chat 1:1.
- **API Keys**: Tạo, xem/copy, thu hồi (revoke) và xóa key `sk-relay-...`.
- **API Docs**: Tài liệu lệnh `curl` tự động điền sẵn origin hiện tại và API key đang hoạt động.
- **Lịch sử request**: Bảng phân trang `/api/usage/logs` lọc theo số ngày, API key và kết quả (`ok` / `error`).

### Tool Studio

- **Menu cha cố định**: Mục `Tool Studio` trên `Sidebar.tsx` liệt kê các công cụ cố định (`CinemaFlow`) và tự động thu gọn thanh bên (`railCollapsed`) khi bước vào Studio để tối đa không gian canvas.
- **Lịch sử Project theo từng công cụ (`StudioView.tsx`)**: Quản lý danh sách project đã lưu, tóm tắt chủ đề/số cảnh, OpenAI Agent phụ trách và các Muse tham gia kèm thẻ capability.
- **Ràng buộc Agent bắt buộc (`ToolProjectModal.tsx`)**: Mỗi project bắt buộc có **1 OpenAI Agent** (đạo diễn kịch bản) và **>= 1 Muse** (thực thi media), đồng thời cảnh báo nếu nhóm Muse chưa phủ đủ `cap_image` hoặc `cap_video`.
- **Xoay vòng Muse theo capability**: Khi tạo **x1 / x2 / x3 / x4** ảnh ứng viên cho mỗi node khung hình hoặc render video, server chia việc tuần tự qua vòng xoay round-robin nguyên tử trên đúng tập Muse có `cap_image` / `cap_video` và tự động copy ảnh tham chiếu chéo thư mục Dropbox giữa các Muse.
- **CinemaFlow (`CinemaFlowCanvas.tsx`)**: Canvas kịch bản đồ thị gia phả Top-to-Bottom gồm node cấu hình ảnh/video, ảnh tham chiếu nhân vật (tối đa 2 ảnh), node Root (lập kế hoạch kịch bản bằng AI + import/export JSON), các cột cảnh (`branch`, `startFrame`, `endFrame`, `video`), tái sử dụng hình ảnh nối tiếp (`End Frame S(n-1)` → `Start Frame S(n)`), chạy tự động tuần tự và render video hàng loạt.

---

## Kênh vá bảo trì Ed25519 & `scripts/sign-patch.py`

Mọi Muse xác thực vào kênh vá bảo trì (`claim_patch` / `submit_patch_result`) bằng chính **`RELAY_TOKEN`** (`x-relay-token`, không cần cấp `PATCH_TOKEN` riêng cho từng Muse) và xác minh chữ ký mọi manifest bằng khóa công khai Ed25519 dùng chung **`PATCH_OWNER_PUBLIC_KEY`** (`PATCH_PUBLIC_KEY`).

[`scripts/sign-patch.py`](scripts/sign-patch.py) quản lý cặp khóa Ed25519 trong `.env` (`PATCH_PUBLIC_KEY` và `PATCH_PRIVATE_KEY`) và đảm bảo tuần tự hóa JSON chuẩn (sắp xếp khóa đệ quy, không khoảng trắng thừa, chỉ chấp nhận số nguyên) khớp từng byte với [`supabase/functions/_shared/patch.ts`](supabase/functions/_shared/patch.ts):

```bash
# Sinh cặp khóa Ed25519 vào .env và in sẵn prompt cập nhật khóa cho Muse
python scripts/sign-patch.py keygen [--force] [--out-private data/owner_patch_private.pem]

# In khóa công khai Ed25519 (raw 32-byte base64) + prompt cập nhật cho Muse từ .env
python scripts/sign-patch.py public

# Ký file manifest JSON -> {manifest, signature} + prompt cập nhật cho Muse
python scripts/sign-patch.py sign --manifest path/to/manifest.json [--out signed.json]

# Xác minh file manifest JSON với PATCH_PUBLIC_KEY (từ .env hoặc --public-key)
python scripts/sign-patch.py verify --manifest path/to/manifest.json --signature "<base64>"
```

Mỗi lệnh `keygen`, `public` và `sign` đều in ra sẵn **Muse Public Key Update Prompt** (`PATCH_OWNER_PUBLIC_KEY=<base64>`) để gửi cho các Muse cập nhật Secure Vault khi khởi tạo hoặc xoay vòng khóa.

---

## Cấu trúc thư mục

```text
package.json                       Script gốc: install:all, dev, build, start, typecheck
.env.example                       Bản mẫu chú thích biến Supabase, Owner, Signing, Muse, Dropbox & Patch
README.md                          Tài liệu dự án (Tiếng Anh)
README.vi.md                       Tài liệu dự án (Tiếng Việt)
docs/
  ├─ README.md                     Mục lục tài liệu (EN + VI)
  ├─ setup-guide.md                Hướng dẫn cài đặt, triển khai & vận hành (EN)
  ├─ setup-guide.vi.md             Hướng dẫn cài đặt, triển khai & vận hành (VI)
  ├─ architecture.md               Tài liệu kiến trúc, schema, contract & bảo mật
  ├─ examples/
  │  └─ submit-example.ts          Ví dụ TypeScript phía client gọi submit_message
  └─ muse-handbook/
     ├─ chapter-1.md               Hồ sơ kiến trúc & nguyên tắc bất biến Muse (nội bộ owner, EN)
     ├─ chapter-1.vi.md            Hồ sơ kiến trúc & nguyên tắc bất biến Muse (nội bộ owner, VI)
     ├─ chapter-2.md               Ghi chép thực địa khi làm việc với Muse (nội bộ owner, EN)
     └─ chapter-2.vi.md            Ghi chép thực địa khi làm việc với Muse (nội bộ owner, VI)
server/                            Backend Node.js (>= 20.11) + Express 5 + TypeScript
  ├─ package.json                  Scripts: dev, typecheck, build, start (+ allowScripts cho better-sqlite3 & esbuild)
  ├─ tsconfig.json                 Cấu hình TypeScript NodeNext (src/ → dist/)
  └─ src/
     ├─ index.ts                   Express 5 app, /api/health, /api/config, /api/dropbox/*, /api/openai/*, static SPA
     ├─ env.ts                     Đọc .env lúc runtime, validate URL/Dropbox root & đường dẫn khóa vá
     ├─ auth.ts                    Middleware requireOwnerAuth (JWT Supabase + RELAY_OWNER_ID)
     ├─ db.ts                      SQLite cục bộ (data/relay.db), boot backfill, dọn 90 ngày & backup hằng đêm
     ├─ dropbox.ts                 Cache OAuth refresh token + handler raw/upload/temp-link/thumb/distribute
     ├─ openai.ts                  Proxy /api/openai/{test,chat} (tra cứu RLS + system_prompt)
     ├─ tools.ts                   CRUD /api/tools/projects*, sinh storyboard & điều phối Muse xoay vòng
     ├─ patches.ts                 Ký Ed25519 /api/patches/*, vòng lặp sync fleet & retry
     ├─ apikeys.ts                 CRUD /api/keys* + /api/usage/{summary,relay-summary,logs}
     ├─ gateway.ts                 Gateway Muse tương thích OpenAI /v1/* & /api/v1/* + /v1/openapi.json
     └─ supabase.ts                Helper PostgREST Supabase (JWT owner RLS & service role)
dashboard/                         App React 18 + Vite 6 + TypeScript (song ngữ EN/VI, Dark/Light)
  ├─ index.html                    Entrypoint với script khởi tạo theme & ngôn ngữ trước paint
  ├─ package.json                  Scripts: dev, typecheck, build, preview (+ allowScripts cho esbuild)
  ├─ tsconfig.json                 Cấu hình TypeScript frontend
  ├─ vite.config.ts                Proxy /api khi dev về VITE_API_ORIGIN (mặc định http://127.0.0.1:3000)
  └─ src/
     ├─ main.tsx                   Gọi loadRuntimeConfig() và initSupabase() trước khi mount
     ├─ App.tsx                    Root state, hash routing, tự thu gọn sidebar khi vào Studio, polling 10s
     ├─ types.ts                   Kiểu dữ liệu domain (Muse, Project, CinemaFlow, Migration, ConsoleTab)
     ├─ vite-env.d.ts              Khai báo kiểu môi trường Vite
     ├─ lib/
     │  ├─ api.ts                  Client Supabase REST, Edge Functions & /api/{dropbox,openai,tools,patches,keys,usage}
     │  ├─ config.ts               Nạp cấu hình runtime (gồm patchPublicKey) từ GET /api/config
     │  ├─ dropbox.ts              Chuẩn hóa Dropbox root (/email/), phân loại & giới hạn file
     │  ├─ format.ts               ownerState, summarizeMuseFleet, telemetry museConnectionInfo
     │  ├─ i18n.ts                 Từ điển song ngữ EN/VI & hook (localStorage: muse_relay_lang)
     │  ├─ instructions.ts         Bộ sinh hướng dẫn onboarding chuẩn v1.1.1 cho Muse mới
     │  ├─ mentions.ts             Tách & tô sáng @mention trong hội thoại nhóm
     │  ├─ reads.ts                Theo dõi mốc đã đọc cục bộ cho chấm tin chưa đọc
     │  ├─ sha256.ts               Helper SHA-256 trên trình duyệt
     │  ├─ studioTools.ts          Danh mục Tool Studio cố định (CinemaFlow)
     │  ├─ supabase.ts             Supabase browser client khởi tạo lazy
     │  ├─ theme.ts                Hook theme Dark/Light (localStorage: muse_relay_theme)
     │  └─ uuid.ts                 Bộ sinh UUID v4 phía client
     ├─ components/
     │  ├─ chat/
     │  │  ├─ Composer.tsx         Khung soạn thảo đa chế độ (chat/image/video, đính kèm, trích dẫn reply)
     │  │  ├─ MarkdownBody.tsx     Hiển thị nội dung Markdown
     │  │  ├─ MessageBubble.tsx    Bong bóng tin nhắn Owner/Muse, thẻ tài nguyên & preview URL
     │  │  ├─ ResourcePreview.tsx  Modal preview & thẻ file Dropbox (ảnh/video/tài liệu)
     │  │  ├─ UsageBar.tsx         Thanh hiển thị hạn mức AI
     │  │  └─ previewKind.ts       Phân loại định dạng file preview
     │  ├─ common/
     │  │  ├─ CapsPicker.tsx       Bộ chọn khả năng Muse (chat/image/video)
     │  │  ├─ Icons.tsx            Các icon SVG
     │  │  ├─ MarqueeText.tsx      Hiệu ứng chữ chạy khi tràn khung
     │  │  ├─ TokenPanel.tsx       Khung hiển thị & copy RELAY_TOKEN một lần
     │  │  ├─ charts.tsx           Biểu đồ LineChart, BarChart & HBarChart
     │  │  └─ ui.tsx               Modal, Chip, ErrorMsg, LangToggle, ToastHost & copyText
     │  ├─ layout/
     │  │  ├─ InspectorPanel.tsx   Ngăn inspector ngữ cảnh bên phải
     │  │  ├─ LoginView.tsx        Màn hình đăng nhập Owner qua Supabase
     │  │  └─ Sidebar.tsx          Thanh điều hướng trái (Tổng quan, Mission Control, Tool Studio, Project, Muse)
     │  ├─ modals/
     │  │  ├─ AddMuseWizard.tsx    Wizard thêm Muse 3 bước (Danh tính → Hướng dẫn Dropbox → Hướng dẫn & Token)
     │  │  ├─ MuseManage.tsx       Sửa Muse, đổi RELAY_TOKEN, xóa lịch sử kênh & xóa Muse
     │  │  ├─ NewConversationModal.tsx Tạo hội thoại 1:1 / Nhóm Muse / OpenAI / Hỗn hợp
     │  │  ├─ OpenAIAgentModal.tsx Tạo/sửa agent tương thích OpenAI
     │  │  ├─ ProjectWizard.tsx    Tạo/sửa Project hội thoại
     │  │  └─ ToolProjectModal.tsx Tạo/sửa Project Tool Studio (bắt buộc 1 OpenAI + >=1 Muse)
     │  └─ views/
     │     ├─ AgentsAdminView.tsx  Thẻ quản trị Muse & OpenAI, KPI, gửi probe /usage & /version
     │     ├─ ApiDocsView.tsx      Tài liệu curl trực tiếp cho các endpoint /v1/*
     │     ├─ ApiLogsView.tsx      Bảng phân trang lịch sử /api/usage/logs
     │     ├─ CinemaFlowCanvas.tsx Canvas đồ thị gia phả storyboard, sinh x1-x4 & chạy tuần tự tự động
     │     ├─ CinemaFlowCanvas.css Style cho node, dây nối và thanh công cụ canvas
     │     ├─ ConsoleView.tsx      Khung Mission Control (Dashboard, Agents + nút Bản vá, Keys, Docs, Logs)
     │     ├─ ConversationRoom.tsx Phòng chat Nhóm / OpenAI / Hỗn hợp & điều phối cross-tag
     │     ├─ MigrationsView.tsx   Phát hành bản vá Ed25519 toàn hạm đội, tiến độ & lịch sử
     │     ├─ MuseRoom.tsx         Phòng chat 1:1 với Muse kèm kéo-thả upload Dropbox
     │     ├─ OverviewView.tsx     Tổng quan hạm đội & luồng hoạt động gần đây
     │     ├─ ProjectView.tsx      Không gian Project & danh sách hội thoại
     │     ├─ StudioView.tsx       Lịch sử project Tool Studio & mở canvas
     │     └─ StudioView.css       Style cho danh sách & modal Tool Studio
     ├─ dev/
     │  ├─ MockApp.tsx             Bộ giả lập giao diện offline cho QA
     │  └─ fixtures.ts             Dữ liệu mẫu cho MockApp
     └─ styles/
        ├─ tokens.css              Token màu sắc & kích thước Dark/Light
        └─ app.css                 Stylesheet tổng thể của ứng dụng
supabase/
  ├─ config.toml                   Cấu hình verify_jwt (submit_message & submit_patch=true; claim/result=false)
  ├─ README.md                     Tài liệu kỹ thuật chi tiết bằng tiếng Việt
  ├─ functions/
  │  ├─ _shared/
  │  │  ├─ dropbox.ts              Helper copy tài nguyên Dropbox trên Edge
  │  │  ├─ patch.ts                Xác minh chữ ký Ed25519 chuẩn & xác thực x-relay-token cho bản vá
  │  │  └─ relay.ts                Ký HMAC-SHA256, tra cứu SHA-256, validate & group fan-out
  │  ├─ submit_message/index.ts    Owner gửi tin (trực tiếp hoặc fan-out nhóm)
  │  ├─ claim_message/index.ts     Muse poll/claim + ghi nhận heartbeat X-Relay-Version / X-Patch-Seq
  │  ├─ submit_result/index.ts     Muse trả kết quả + xử lý /version & /usage + điều phối nhóm
  │  ├─ submit_patch/index.ts      Gửi bản vá có chữ ký Ed25519
  │  ├─ claim_patch/index.ts       Muse nhận bản vá theo thứ tự tuần tự
  │  └─ submit_patch_result/index.ts Ghi kết quả áp dụng bản vá & đồng bộ version lên relay_muses
  └─ migrations/                   22 file SQL strictly additive:
     ├─ 20261127000000_relay.sql
     ├─ 20261127000100_relay_chat.sql
     ├─ 20261127000200_recipient_hash.sql
     ├─ 20261127000300_relay_muses.sql
     ├─ 20261127000400_relay_groups.sql
     ├─ 20261127000500_relay_muses_last_claim.sql
     ├─ 20261127000550_relay_projects.sql
     ├─ 20261127000600_cleanup_legacy_and_owner_delete.sql
     ├─ 20261127000700_muse_connection_state.sql
     ├─ 20261127000800_relay_muses_email_owner.sql
     ├─ 20261127000900_relay_muses_caps.sql
     ├─ 20261128001000_backfill_group_thread_id.sql
     ├─ 20261128001100_group_rules.sql
     ├─ 20261129001200_conv_prompt_attachments_reply.sql
     ├─ 20261129001300_api_v1.sql
     ├─ 20261129001400_group_openai_cross_tag.sql
     ├─ 20261129001500_openai_claimed_at.sql
     ├─ 20261129001600_api_key_secret.sql
     ├─ 20261130001700_relay_action_command.sql
     ├─ 20261130001800_relay_muses_version.sql
     ├─ 20261130001900_relay_patches.sql
     └─ 20261130002000_relay_migrations.sql
scripts/
  ├─ acceptance-tests.sh           Bộ test nghiệm thu end-to-end live
  ├─ apply-migration.sh            Áp dụng từng file SQL migration qua Supabase Management API
  ├─ deploy-functions.sh           Deploy đủ 6 Edge Functions từ .env
  ├─ rollback-group-rules.sql      Script rollback cho migration 20261128001100
  └─ sign-patch.py                 CLI keygen, public, sign & verify Ed25519 lưu khóa trong .env
```

---

## Tài liệu chi tiết

- [`docs/README.md`](docs/README.md) — Mục lục tài liệu (Tiếng Anh & Tiếng Việt).
- [`docs/setup-guide.vi.md`](docs/setup-guide.vi.md) — Hướng dẫn cài đặt, triển khai, sử dụng Dashboard, chạy test và xử lý sự cố ([Bản tiếng Anh](docs/setup-guide.md)).
- [`docs/architecture.md`](docs/architecture.md) — Tài liệu kiến trúc hệ thống, route Express, cấu trúc React, schema/RLS Supabase, contract Muse và telemetry.
- [`supabase/README.md`](supabase/README.md) — Tài liệu kỹ thuật Supabase, schema, contract và vận hành.
- [`docs/examples/submit-example.ts`](docs/examples/submit-example.ts) — Ví dụ TypeScript gọi `submit_message`.
- [`.env.example`](.env.example) — Bản mẫu chú thích các biến môi trường.
