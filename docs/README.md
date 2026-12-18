**English** | [Tiếng Việt](setup-guide.vi.md)

# Muse Relay Documentation

Welcome to the Muse Relay documentation suite. Use the index below to find the guide that matches your role.

| Document | Language | Audience & Purpose |
|---|---|---|
| [Setup, Deployment & Operations Guide](setup-guide.md) | English | **Operators & developers** setting up a fresh local or production instance: prerequisites, `.env` variables, owner auth & Ed25519 keygen, dashboard workflows, local acceptance tests, and troubleshooting. |
| [Hướng dẫn Cài đặt, Triển khai & Vận hành](setup-guide.vi.md) | Tiếng Việt | **Người vận hành & lập trình viên** (bản tiếng Việt đầy đủ): yêu cầu hệ thống, cấu hình `.env`, khởi tạo xác thực & khóa Ed25519, chạy dev/production, sử dụng Dashboard, chạy suite kiểm thử cục bộ và xử lý sự cố. |
| [Architecture & Security Reference](architecture.md) | English | **Engineers & security reviewers**: Express `server/` routes and SQLite WAL storage, React `dashboard/` module layout, `/functions/v1/*` WebSocket/HTTP contracts, Gateway-native `gw://` file transport, `relay_muses` telemetry, and security invariants. |
| [Protocol v2.1.0 Specification](protocol-v2.1.0.md) | English | **Backend & agent integrators**: `X-Muse-Id` identity metadata, multi-submit `progress` with fixed 1800s lease reset, proactive `notify` with 7-day deduplication, `/progress <message_id>`, and `/watcher`. |
| [Protocol v2.0.0 Specification](protocol-v2.0.0.md) | English | **Backend & agent integrators**: WebSocket (`/functions/v1/ws`), HTTP long-poll fallback, Gateway-native `gw://` upload/download, Ed25519 patch channel, and `/version` telemetry. |
| [Client Submission Example](examples/submit-example.ts) | TypeScript | **Integrators**: minimal TypeScript example demonstrating Gateway owner login, `/api/resources/upload`, and `/api/messages/submit` invocation for `chat`, `image`, and `video`. |
| [Kết nối Desk với Gateway v1](desk-gateway-setup.vi.md) | Tiếng Việt | Cấp quyền, tích hợp [OpenAPI](desk-gateway.v1.openapi.yaml) và chạy thử với [fixture](examples/desk-gateway-v1.json). |

## Quick Links

- [Quy tắc phân bổ lệnh sản xuất](production-dispatch-policy.vi.md) — Owner-confirmed priority order for every production dispatch, including round-robin and retries.

- [Project Overview (English)](../README.md)
- [Tổng quan dự án (Tiếng Việt)](../README.vi.md)
- [Environment Template](../.env.example)
- [Root Package Scripts](../package.json)
