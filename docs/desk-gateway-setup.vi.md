# Kết nối Desk với Muse Relay Gateway v1

Desk dùng base URL `/api/desk/v1` trên máy chủ Relay. Project và storyboard được mở từ Studio trên web theo cùng project ID. Dùng [OpenAPI](desk-gateway.v1.openapi.yaml) để tích hợp HTTP và [fixture JSON](examples/desk-gateway-v1.json) để mô phỏng vòng đời job trước khi dùng máy chủ thử nghiệm.

## Cấp quyền từ Relay

Dùng tài khoản admin, mở **API Keys**, chọn **Tạo API key mới** rồi chọn loại **Desktop Agent**. Bật **Cho phép tạo project Studio** nếu Desk cần khởi tạo project. Sao chép khóa `sk-desk-…` từ hộp thoại hoặc bảng vào cấu hình Desk. Khóa cũ từng chỉ lưu mã băm cần được cấp lại nếu đã mất bản sao. Cột **Loại khóa** trong bảng cho biết khóa dùng cho Desk hay API OpenAI Compatible.

Dùng phiên đăng nhập admin của workspace để gọi các endpoint quản trị. Phiên admin chỉ dùng cho thao tác quản trị Desk credential.

| Thao tác | Yêu cầu |
| --- | --- |
| Tạo credential | `POST /api/desk/credentials` với `{"name":"Desk nghiệm thu","can_create_projects":true}`. Giữ `id` và lưu `token` vào kho bí mật của Desk ngay khi nhận phản hồi. |
| Xem các credential | `GET /api/desk/credentials`. Phiên admin xem được khóa đầy đủ đối với credential mới. |
| Cấp quyền trên project có sẵn | `PUT /api/desk/credentials/{id}/projects/{project_id}` với `{"scope":"read"}` hoặc `{"scope":"write"}`. Quyền `write` bao gồm quyền đọc. |
| Xóa credential | `DELETE /api/desk/credentials/{id}`. Khóa bị xóa khỏi bảng và hết hiệu lực. |
| Thu hồi credential | `POST /api/desk/credentials/{id}/revoke`. Các yêu cầu tiếp theo với token cũ bị từ chối. |

Chỉ cấp `can_create_projects` khi Desk cần khởi tạo project mới. Credential tạo project được cấp quyền ghi trên project đó. Để gửi request từ Desk, nạp token vào credential store của client và dùng header `Authorization: Bearer <token>`. Lưu ý không đưa token vào manifest, fixture, lịch sử lệnh hoặc log.

## Môi trường nghiệm thu

Dùng một bản Relay riêng với DB SQLite và thư mục dữ liệu riêng. Thiết lập môi trường theo [hướng dẫn Relay](setup-guide.vi.md) và đặt `RELAY_DB_PATH` trỏ vào DB thử nghiệm. Dùng tài khoản thử nghiệm cho tác vụ tạo media và mở web của chính bản Relay đó để theo dõi project. Với Desk chạy từ repo riêng, cấu hình URL của Relay thử nghiệm và credential có quyền tạo project.

Trước khi kết nối môi trường có agent, chạy client với fixture để kiểm tra đọc trạng thái, hiển thị lỗi và ghi manifest. Chạy tác vụ media thật với agent nghiệm thu riêng.

Tại thư mục gốc của Relay, chạy kiểm thử Gateway cục bộ với DB tạm.

```sh
npm --prefix server run build
node server/node_modules/tsx/dist/cli.mjs scripts/desk-gateway-tests.mts
```

## Từ project đến bản xuất

1. Gọi `GET /capabilities` để kiểm tra quyền và khả năng media. Với project sẵn có, cấp quyền ghi trước khi sửa storyboard hoặc tạo job.
2. Gọi `POST /projects` với tên, `orchestrator: "desk"` và `muse_recipients` là các ID recipient sản xuất do owner chọn trong Relay. Có thể khởi tạo project trước rồi cấu hình recipient bằng `PATCH`, nhưng cần có agent đủ năng lực và đang hoạt động khi gửi job. Với project sẵn có, dùng `PATCH /projects/{project_id}` để chọn Desk khi Cinema Manager đã nhả lượt chạy. Phản hồi tạo, đọc và sửa project có dạng `{ "project": { ... } }`. Lưu `project.id` và `project.state_revision`.
3. Dùng `PUT /projects/{project_id}/storyboard` với `expected_revision` và các cảnh có ID ổn định. Giữ ID này khi chỉnh lời nhắc hoặc thay thứ tự. Phản hồi là `{ "project": { ... } }`. Đọc revision mới ở `project.state_revision` và phân cảnh đã lưu ở `project.state.storyboard.scenes`. Với `409 revision_conflict`, tải lại project, hòa giải dữ liệu rồi gửi revision mới.
4. Dùng `POST /projects/{project_id}/jobs` với `scene_id`, `kind` và các `reference_asset_ids` đã đăng ký. Lưu `job_id` từ phản hồi `202`. Poll `GET /projects/{project_id}/jobs/{job_id}` cho đến `succeeded`, `failed` hoặc `cancelled`.
5. Dùng các ID trong `result_asset_ids` để tải tệp từ `GET /projects/{project_id}/assets/{asset_id}`. Sau khi dựng xong, gửi byte của bản xuất qua `POST /projects/{project_id}/assets` với `Content-Type: application/octet-stream`, `X-File-Name: final.mp4`, `X-Mime-Type: video/mp4` và `X-Asset-Kind: export`. Lấy asset ID từ phản hồi để khôi phục liên kết sau khi mở lại Desk.
6. Có thể tạo group và gửi tin trong cùng project. Tin có mention dùng định tuyến Relay. Tin không mention được lưu vào lịch sử. Dùng `before` và `before_id` từ `next_cursor` để đọc trang cũ hơn. Nếu cập nhật nhóm do Cinema Manager quản lý, Gateway trả `409 manager_group_locked`.

Ghi `Idempotency-Key` vào manifest **trước** khi gửi lệnh tạo. Nếu mất phản hồi hoặc Desk khởi động lại, giữ nguyên khóa và payload khi gửi lại. Mã `409 idempotency_conflict` cho biết khóa đã gắn với payload khác. Nếu Relay khởi động lại giữa lúc job còn `queued` hoặc `running`, tiếp tục poll cùng ID. Relay dùng dữ liệu đã lưu để tiếp tục job và theo dõi lượt đã gửi. Nếu job chuyển sang `failed`, dùng `error.code` và `error.retryable` để quyết định bước tiếp theo. Một lần chạy lại do người dùng chọn cần khóa mới.

Khi yêu cầu hủy, hiển thị `cancellation_requested` cùng trạng thái từ lần poll sau. Chỉ kết thúc theo dõi khi job đạt trạng thái cuối.

## Tích hợp prototype Desk

Prototype trong `muse-relay-agent` cần cập nhật `HttpDeskGatewayClient` hoặc thêm lớp chuyển đổi theo OpenAPI của Relay trước khi chạy với server. Client cần đọc các envelope `project` và `job`, lấy `job_id` từ phản hồi `202`, ánh xạ các trường cảnh như `durationSeconds` và `videoPrompt`, gửi upload dạng byte và tải trực tiếp từ URL tài nguyên. Lớp chuyển đổi cũng cần dùng cặp con trỏ lịch sử `before` và `before_id`, cùng các trường group và lỗi HTTP trong OpenAPI.

## Kết quả kiểm thử phía Relay

- Bộ kiểm thử Gateway với SQLite tạm và agent giả lập kiểm tra cấp quyền, thu hồi, truy cập chéo project, revision, định tuyến mention, upload và tải tệp, kết quả job trong Studio, hủy job và khôi phục sau khi Relay khởi động lại.
- Bộ hồi quy Relay và `/v1` đạt 38/38. Bộ phân quyền dashboard đạt 12/12. Build server và dashboard hoàn tất.
- Bộ Cinema Manager dừng ở kiểm tra số lệnh `/version`. Lỗi này cũng tái hiện trên bản gốc trước thay đổi Desk.
- Nghiệm thu xuyên repo với client Desk và video do agent thật tạo vẫn cần chạy trên môi trường nghiệm thu.
