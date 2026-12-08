# Kế hoạch Gateway cho Desk trong Muse Relay

Muse Relay cung cấp API quản trị cho repo Desk độc lập. Web Relay và Desk thao tác trên cùng project Studio, storyboard, job, group và tài nguyên. Repo Desk chịu trách nhiệm lập kế hoạch nội dung, bố trí workspace và dựng bản xuất.

## Điểm tích hợp hiện có

| Nghiệp vụ | Mã cần tái dùng |
| --- | --- |
| Project Studio, storyboard, generate, jobs, hủy và events | [`server/src/tools.ts`](../server/src/tools.ts) |
| Vòng đời Cinema Manager | [`server/src/cinemaManager.ts`](../server/src/cinemaManager.ts) |
| Group, quy tắc và luồng hội thoại | [`server/src/ownerApi.ts`](../server/src/ownerApi.ts) |
| Upload và tải tài nguyên | [`server/src/files.ts`](../server/src/files.ts) |
| Tham khảo API key và gateway tương thích OpenAI | [`server/src/apikeys.ts`](../server/src/apikeys.ts), [`server/src/gateway.ts`](../server/src/gateway.ts) |

API Studio hiện dùng `requireOwnerAuth`. Tách nghiệp vụ cần dùng chung khỏi lớp HTTP khi handler đang phụ thuộc trực tiếp vào request web. Route Desk và route web gọi cùng nghiệp vụ và cùng phát sự kiện cập nhật dashboard. Giữ `/v1` tương thích với các client hiện có. Mọi payload đến agent tiếp tục đi qua hợp đồng và kiểm tra của Relay. Áp dụng hai chương Muse Handbook trước khi sửa phần liên quan.

## Hợp đồng đề xuất

Base path `/api/desk/v1`. Các route và tên trường dưới đây là thiết kế để chốt vào OpenAPI trong mốc đầu.

| Tài nguyên | Thao tác |
| --- | --- |
| `GET /capabilities` | Năng lực media và thao tác Gateway khả dụng cho credential hiện tại |
| `POST /projects`, `GET/PATCH /projects/{id}` | Tạo và quản trị cùng project Studio, đọc revision và `orchestrator` |
| `PUT /projects/{id}/storyboard` | Lưu phân cảnh với ID ổn định và revision kỳ vọng. Trả `409` nếu có sửa đồng thời |
| `POST /projects/{id}/jobs` | Nhận scene ID, loại job và ID tài nguyên tham chiếu. Trả `202` cùng `job_id` sau khi ghi job bền vững |
| `GET /projects/{id}/jobs`, `GET /projects/{id}/jobs/{job_id}` | Đọc danh sách, trạng thái và kết quả. Job hoàn tất trả ID tài nguyên, job lỗi trả mã lỗi và khả năng retry |
| `POST /projects/{id}/jobs/{job_id}/cancel` | Hủy theo khả năng hiện hành của Relay, phản ánh riêng yêu cầu hủy và kết quả cuối |
| `GET/POST /projects/{id}/assets`, `GET /projects/{id}/assets/{asset_id}` | Liệt kê, upload, tải có kiểm tra quyền, gắn vào cảnh hoặc đánh dấu là bản xuất |
| `GET/POST /projects/{id}/groups`, `GET/PATCH /projects/{id}/groups/{group_id}` | Tạo và liên kết nhóm, đọc và cập nhật thành viên cùng quy tắc theo quyền được cấp |
| `GET/POST /projects/{id}/groups/{group_id}/messages` | Đọc lịch sử phân trang và gửi tin theo quy tắc mention hiện có |

Gateway chuẩn hóa vòng đời job thành `queued`, `running`, `succeeded`, `failed`, `cancelled`, dựa trên các chuyển trạng thái thực tế của backend. Bản đầu Desk poll theo ID. Web đọc cùng bản ghi và sự kiện Studio. Tiến độ chi tiết chỉ hiển thị khi gắn được với đúng job ID.

## Các bước triển khai

1. **Hợp đồng và dữ liệu mẫu.** Chốt OpenAPI, fixture cho từng trạng thái và ví dụ từ tạo project đến upload bản xuất. Xác minh cách lưu quan hệ Studio project ↔ group và scene ↔ job ↔ asset hiện có. Nếu thiếu, thêm quan hệ ở lớp dữ liệu mới hoặc migration bổ sung.
2. **Quyền và chống trùng.** Owner cấp và thu hồi credential Desk. Credential có quyền tạo project khi được cấp và chỉ đọc, ghi các project được gán theo scope. Kiểm tra owner và project tại mọi truy cập job, group và asset. Lưu fingerprint request và khóa `Idempotency-Key` cho các thao tác tạo có side effect. Ghi nhận khóa và tài nguyên bằng cơ chế nguyên tử. Cùng khóa và cùng payload trả lại cùng ID, khác payload trả `409`. Audit ghi principal, thao tác và ID, loại bỏ bí mật khỏi log.
3. **CinemaFlow và tài nguyên.** Mở project, storyboard, tạo job bất đồng bộ, query, cancel và upload/download. Thêm lựa chọn `orchestrator: desk | cinema_manager`, duy trì mặc định cũ cho project hiện có. Kiểm tra quyền điều phối ngay khi chuyển chế độ và khi enqueue. Từ chối chuyển chế độ khi bên cũ còn giữ lượt chạy. Xác minh hành vi retry sau timeout và restart.
4. **Group và web.** Tái dùng logic group hiện có. Desk thao tác dưới quyền Owner đã cấp và giữ quy tắc định tuyến mention. Hiển thị group, job, tài nguyên và bản xuất trong cùng project web. Giữ luồng Studio chạy tốt khi project chưa có group.

## Nghiệm thu và bàn giao

- Kiểm thử hợp đồng và hồi quy web cùng `/v1`. Xác nhận credential bị thu hồi, sai scope và truy cập chéo project bị chặn trên cả tài nguyên trực tiếp lẫn tham chiếu.
- Gửi đồng thời hai lần cùng khóa, mất phản hồi rồi gửi lại và restart server giữa lúc Desk theo dõi. Xác minh một bản ghi job, một ID và kết quả nhất quán. Thử tranh quyền điều phối với Cinema Manager.
- Chạy Desk từ repo riêng trên môi trường nghiệm thu. Tạo Studio project, ghi storyboard, chạy job video, theo dõi từ web, thử group chat và gắn bản xuất. Dùng agent nghiệm thu riêng khi chạy job thật.
- Bàn giao OpenAPI có phiên bản, fixture, hướng dẫn cấp quyền, môi trường thử nghiệm và kết quả kiểm thử. Desk có thể bắt đầu bằng fixture ngay sau khi chốt hợp đồng.
