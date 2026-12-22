# Kế hoạch Relay cho Desk chạy trực tiếp qua Muse4AI

## Mục tiêu và phạm vi

Codex và Antigravity đều chạy skill Muse Desk và Desk CLI. CLI dùng Relay qua `/api/desk/v1` với token Desk. Relay gọi Muse4AI bằng cấu hình và khóa của workspace trên máy chủ. Muse Relay Helper được loại bỏ hoàn toàn và không phải điều kiện chạy Desk.

Cuộc hội thoại này triển khai `muse-relay`. Kế hoạch phía client nằm trong repo bên cạnh tại `muse-relay-agent/docs/desk-m4a-agent-plan.vi.md`. Hai bên có thể bắt đầu song song. Relay chịu trách nhiệm công bố hợp đồng HTTP và cung cấp môi trường tích hợp cho Agent.

## Điểm xuất phát

Rà soát tại Relay `6dd0a38` và Agent `00cf51f` xác nhận Desk API không được đăng ký trong cấu hình mặc định, trả `404 not_found`. Cấp token Desk trả `410 relay_helper_retired`. Bật cờ Helper từng mở lại các route nhưng là đường thực thi đã bị loại bỏ. Chỉ mở lại router sẽ để job Desk đi vào hàng đợi cũ.

Đọc [README](../README.md), [AGENTS.md](../AGENTS.md) và [chính sách phân bổ production](production-dispatch-policy.vi.md). Đọc README và desktop/AGENTS.md trong checkout Muse4AI. Đối chiếu với OpenAPI và schema đúng phiên bản Desktop trước khi triển khai.

## Công việc

1. **Khôi phục Desk API và quyền.** Tách đăng ký Desk router, cấp và thu hồi credential, grant project và điều khiển phiên Desk khỏi Helper. Kiểm tra token hiện có, quyền tạo project, đọc và ghi project, heartbeat, tệp và tài nguyên trong group. Duy trì đồng bộ quyền điều khiển giữa Canvas và Desk. Điểm vào chính là `server/src/index.ts`, `deskAuth.ts`, `deskProductionRoutes.ts`, `deskStudio.ts` và `deskResources.ts`.
2. **Chuyển phát job Desk sang Muse4AI.** Mở rộng `reserveM4aProduction` và `runM4aProduction` trong `server/src/muse4ai/production.ts` cùng cơ chế ghi kết quả của Studio. Kiểm kê các đường tạo ảnh, video, ảnh nhân vật, retry, failover và hủy. Dùng roster M4A của project và kiểm tra quyền sở hữu tệp trước khi upload reference hoặc trả output. Dùng chung giới hạn tải, cooldown và xếp hạng với Canvas. Khi chờ hoặc cấp lại slot, loại worker đã thất bại ở slot đó. Với job nhiều candidate, ưu tiên worker hợp lệ chưa nhận candidate trong cùng job trước, sau đó xếp hạng theo quota miễn phí, email ngoài Gmail và các tiêu chí còn lại theo chính sách.
3. **Khôi phục job qua restart.** Lưu trạng thái mỗi slot, định danh kết nối, job Muse4AI và khóa idempotency ổn định. Khi khởi động lại, đối chiếu job đã nhận và candidate đã lưu trước khi cấp slot hay gửi yêu cầu mới. Xử lý mất phản hồi giữa lúc Muse4AI nhận job và Relay ghi ID. Hủy hoặc đối chiếu trên đúng kết nối. Giải phóng slot đúng một lần và giữ output đã hoàn thành trong job nhiều candidate. Kiểm kê các điểm vào `enqueueDeskStudioJob`, `scheduleDeskStudioJob`, `startDeskStudioJobs` và logic khôi phục Canvas trong `server/src/tools.ts`.
4. **Giữ hành vi sản xuất mà CLI dùng.** Đồng bộ revision và UID đích giữa storyboard, Canvas, job, attach và duyệt candidate. Kiểm tra luồng Ingredients và Frames, nhận/hoàn tất tin nhắn chủ dự án, lưu/tải kết quả và upload bản export. Với group chat đã được công bố qua capabilities, định tuyến sang phòng Muse4AI và áp dụng quyền project. Nếu đường Manager chưa có backend Muse4AI tương đương, biểu thị khả năng đó rõ ràng và hỗ trợ bàn giao về Desk theo điều kiện phiên/quyền của project.
5. **Công bố capabilities và hợp đồng.** Lấy khả năng thực tế từ kết nối và tài khoản Muse4AI đủ điều kiện. Phân biệt ảnh tham chiếu với điều khiển chính xác hai keyframe, và thời lượng hướng dẫn trong prompt với giới hạn cứng. Công bố mã lỗi máy đọc được cho kết nối chưa cấu hình, tính năng thiếu, hết slot, revision conflict và job bị gián đoạn. Đối chiếu từng thay đổi với `muse-relay-agent/contracts/desk-v1.openapi.yaml`.
6. **Nâng cấp dữ liệu và gỡ Helper.** Giữ ID project, storyboard, asset, quyền Desk và lịch sử. Với roster cũ, yêu cầu chọn hoặc xác nhận roster M4A trước khi phát tiếp nếu chưa có ánh xạ đáng tin cậy. Đưa job Helper đang dở về trạng thái rõ ràng để người dùng chủ động retry. Kiểm kê và loại bỏ các route, worker, WebSocket, cấu hình môi trường, UI và tài liệu chỉ phục vụ Helper. Nếu đổi schema hay dữ liệu, tạo migration theo repo và thử trên bản sao SQLite đã kiểm tra toàn vẹn. Cập nhật changelog.

## Hợp đồng bàn giao giữa hai repo

- Giữ base path `/api/desk/v1`, Desk bearer token, định danh Relay, cấu trúc request/response hiện có và các semantics session, revision và idempotency. Ưu tiên trường bổ sung tương thích ngược.
- CLI cần có thể dùng capabilities, project list/create/get/takeover, storyboard/revise, job create/poll/retry/cancel/select, session/heartbeat, tài sản và export. Group chat và các tính năng phụ thuộc provider phải được công bố đúng khả năng thực tế.
- Relay cung cấp cho Agent commit kiểm thử, danh sách endpoint/DTO/mã lỗi thay đổi, và cách chạy Relay với Muse4AI giả lập. Agent chiếu fixture và OpenAPI của mình theo hợp đồng này. Truyền credential qua cơ chế cấu hình được phê duyệt.
- Phát hành Relay trước, sau đó phát hành Agent theo cặp phiên bản đã chạy chung. Chỉ triển khai sau diễn tập migration và nghiệm thu.

## Nghiệm thu

- Relay khởi động và cấp khóa Desk với Helper đã được gỡ. Kiểm tra quyền theo project và từ chối truy cập chéo workspace, job và tệp.
- Job Desk đi qua Muse4AI cho cả ảnh và video. Kiểm tra chờ slot, tranh tải với Canvas, thứ tự quota, phân bổ nhiều candidate, failover, replay sau restart và hủy job.
- Duyệt candidate và attach sửa đúng UID đích, kể cả khi thay đổi thứ tự cảnh. Canvas và workspace đọc cùng kết quả.
- Bản sao SQLite của dữ liệu cũ mở được, kiểm tra toàn vẹn đạt, giữ cảnh đã duyệt và quyền Desk, có trạng thái rõ ràng cho job cũ.
- Gate liên repo gồm một lượt Codex, một lượt Antigravity, một lượt ngắt rồi tiếp tục, và xác minh MP4 bằng ffprobe. Kiểm tra Muse4AI thật riêng với bộ test giả lập.

Đây là tài liệu bàn giao triển khai. Việc thêm tài liệu không chạy migration hay triển khai dịch vụ.
