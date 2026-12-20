# Kế hoạch triển khai Muse Relay v3

## Phạm vi đã chốt

- Giữ Dashboard với Tool Studio, chat riêng và phòng chat chung. Dùng lại điểm truy cập từ xa của Relay v2.
- Muse4AI giữ tài khoản, phiên đăng nhập, proxy, hàng đợi thực thi và kết quả. Relay gọi REST của Muse4AI. Agent dùng MCP với hướng dẫn trong skill.
- Server Relay giữ đăng nhập Dashboard, API key Muse4AI, trạng thái phòng chung và phần điều phối của Tool Studio.
- Ngừng sử dụng relay-helper phía Muse. Không cần Muse2API hoặc lớp tương thích OpenAI trong kiến trúc v3.

## 1. Kết nối Muse4AI và chuyển chat riêng

- Thêm client REST phía server. Giữ API key ở server và kiểm tra quyền truy cập hội thoại, job và file theo người dùng Relay.
- Chuyển gửi chat từ helper sang `POST /v1/jobs` với `kind: "chat"`. Lưu ánh xạ cuộc chat Relay với `conversation_id`. Dùng lại ID đó cho các lượt tiếp theo và dùng khóa idempotency ổn định khi gửi lại cùng yêu cầu.
- Giữ điểm truy cập public hiện có của Relay. Kết nối từ server Relay đến Muse4AI qua địa chỉ riêng phù hợp với nơi hai tiến trình chạy.
- Kiểm tra đăng nhập từ xa, chat nhiều lượt, tải file và tiếp tục chat sau khi tải lại hoặc đổi thiết bị. Kiểm tra truy cập khi máy chạy Muse4AI khóa màn hình.
- API Muse4AI chỉ cho gửi tiếp hội thoại mà API key sở hữu. Mở lại hội thoại tạo trong Muse4AI Desktop cần bổ sung quyền chia sẻ ở Muse4AI nếu chủ dự án xác nhận cần tính năng này.

Điểm sửa chính trong [server Relay](../server/src/index.ts), [API chủ sở hữu](../server/src/ownerApi.ts) và [client Dashboard](../dashboard/src/lib/api.ts).

## 2. Chuyển phòng chat chung

- Giữ timeline, thành viên và cách nhận `@mention` của Relay v2. Tin không mention chỉ xuất hiện trên timeline.
- Duy trì hội thoại Muse4AI riêng và mốc giao riêng cho từng cặp phòng và agent. Khi có mention, lấy toàn bộ tin từ sau mốc đã giao đến tin kích hoạt. Nếu lịch sử vượt giới hạn gửi, giữ mốc và xử lý rõ phần còn thiếu.
- Lưu yêu cầu gửi đủ bền để retry cùng nội dung và cùng khóa idempotency. Tuần tự hóa theo cặp phòng và agent. Chỉ tiến mốc khi có xác nhận giao.
- Kiểm thử các lượt mention liên tiếp, nhiều agent trong một phòng, retry, lỗi giữa chừng và đoạn lịch sử dài hơn 30 tin.

Điểm tái sử dụng gồm [định tuyến mention và lịch sử phòng](../server/src/relay/groups.ts). Timeline v2 gắn với bản ghi helper nên cần thiết kế lưu trữ và migration trước khi chuyển luồng phòng.

## 3. Chuyển Tool Studio

- Giữ canvas, project, storyboard, thư viện và liên kết kết quả với từng node.
- Chuyển gửi job, upload tham chiếu, theo dõi tiến độ và nhận ảnh/video sang Muse4AI. Rà các luồng canvas thủ công, Desk/API, Cinema Manager, Media Objective và retry.
- Đối chiếu tỷ lệ khung hình, thời lượng và chế độ video frames/ingredients trước khi chuyển. Schema REST Muse4AI hiện thiếu các trường này. Cần kiểm chứng cách hỗ trợ từng thiết lập hoặc hiển thị rõ giới hạn trên Studio.
- Xác minh nguồn dữ liệu định danh, quota miễn phí, email ngoài Gmail, token bổ sung, tải và trạng thái tài khoản. Giữ đúng [chính sách phân bổ production](production-dispatch-policy.vi.md), gồm thứ tự ưu tiên, giới hạn tải, retry và ngoại lệ nhiều candidate.
- Kiểm thử kết quả về đúng node, job bị gián đoạn, tiếp tục theo dõi sau khi tải lại và các tình huống retry.

Điểm sửa chính trong [Tool Studio](../server/src/tools.ts), [Desk Studio](../server/src/deskStudio.ts) và [Cinema Manager](../server/src/cinemaManager.ts).

### Điều kiện chuyển Tool Studio

Đối chiếu mã Muse4AI tại commit `72546ab`:

- `POST /v1/jobs` nhận `mode: text | reference`, ID ảnh tham chiếu, `repeat` và alias tài khoản. Schema từ chối trường lạ và chưa có tỷ lệ khung hình, thời lượng yêu cầu hay phân biệt start/end frame với ingredients. Mỗi lựa chọn cần được kiểm chứng từ job đến file kết quả hoặc được báo rõ là chưa hỗ trợ trước khi gửi.
- `GET /v1/status` trả phần trăm quota tuần theo lần đọc gần nhất, nhãn token bổ sung và số tác vụ đang chạy. `GET /v1/accounts` trả định danh, trạng thái và giới hạn tải. Hai API thiếu dữ liệu để áp dụng đầy đủ ưu tiên email ngoài Gmail và đối chiếu slot thực thi tại thời điểm phân bổ.
- Lịch tự động của Muse4AI xếp tình trạng đường gửi và tải trước nhóm quota. Gửi alias chỉ ghim tài khoản, không giữ slot theo tiêu chí production của Relay. Hợp đồng tích hợp cần hỗ trợ quyết định và giữ slot nhất quán theo đúng thứ tự ưu tiên, kể cả khi nhiều job tranh slot, cấp lại slot hoặc rải nhiều candidate.

Giữ các luồng sản xuất trên transport v2 cho tới khi kiểm thử được các điều kiện này qua canvas, Desk/API, Cinema Manager, Media Objective và retry. Việc tắt helper phụ thuộc vào kết quả kiểm thử đó.

## 4. Tắt helper và dọn code cũ

Thực hiện sau khi chat riêng, phòng chung và Tool Studio chạy qua Muse4AI, đồng thời các job v2 đang dở đã được xử lý.

- Gỡ wizard [cài agent kiểu cũ](../dashboard/src/components/modals/AddMuseWizard.tsx) cùng các thao tác Dashboard chỉ dùng cho onboarding helper, token, heartbeat và patch.
- Tắt route [claim và submit của helper](../server/src/relay/routes.ts), route patch và timer chỉ phục vụ helper. Sau khi kiểm tra nơi gọi, dọn mã ký và phân phối patch, hàng đợi helper và logic lease tương ứng.
- Rà người dùng gateway tương thích OpenAI và Desk trước khi tắt route cũ. Desk cần được xét theo từng chức năng còn dùng trong Tool Studio.
- Kiểm tra hàng đợi và kết nối WebSocket đã hết việc. Rà cả báo tiến độ, tải file, tác vụ quota định kỳ và trạng thái Office/Dashboard đang lấy dữ liệu từ helper.
- Giữ lịch sử chat, phòng, project và file v2 để tra cứu. Kế hoạch này chưa có bước xóa dữ liệu cũ.

## Triển khai và kiểm tra

Trước khi chạy migration hoặc triển khai lên dữ liệu thật, xác định DB, sao lưu theo quy trình dự án và kiểm tra bản sao. Kiểm thử migration trên môi trường kiểm thử, cập nhật changelog và xác minh kết quả sau khi merge vào main.

Relay đọc cấu hình Muse4AI từ môi trường server. Đặt `MUSE4AI_BASE_URL` thành origin mà tiến trình Relay truy cập được, `MUSE4AI_API_KEY` thành khóa có quyền tạo và đọc job cùng file của nó, và `MUSE4AI_ACCOUNT_MAP` thành JSON ánh xạ ID agent Relay sang alias riêng trên Muse4AI. Bật `MUSE4AI_PRIVATE_CHAT_ENABLED=true` hoặc `MUSE4AI_ROOMS_ENABLED=1` cho từng luồng cần kiểm tra. Giữ điểm truy cập Dashboard hiện có.

Phòng Dashboard chỉ chuyển luồng khi mọi thành viên có ánh xạ, các job v2 của phòng đã xong và phòng nằm ngoài các luồng OpenAI, Desk và Canvas. Gateway tương thích OpenAI vẫn dùng luồng v2. Hội thoại v3 đã chuyển sẽ tạm ngừng nhận lượt mới khi cấu hình bị tắt hoặc đổi định danh kết nối. Khôi phục cấu hình cũ để tiếp tục dùng ánh xạ đã lưu.

Migration bổ sung bảng và view SQLite bằng `initSchema`. Giữ nguyên API key, ánh xạ tài khoản và nguồn Muse4AI trong lúc còn job chờ. Kiểm tra đăng nhập qua điểm truy cập từ xa, gửi nhiều lượt, mở lại từ thiết bị khác, chuyển file hai chiều và chạy khi máy Muse4AI khóa màn hình trước khi bật cho người dùng.

Chỉ bật trên môi trường kiểm thử có tài khoản cố định cho đến khi Muse4AI xác nhận giữ đúng alias đã chỉ định cho cả lượt chat đầu tiên. Mã hiện tại có thể trả lượt đầu đang chờ về chế độ tự chọn khi tài khoản được chọn bị gỡ. Không dùng chế độ đó cho chat Relay vì nội dung có thể qua sai tài khoản.

## Cấu hình từ Dashboard

Quản trị viên nhập origin và API key quyền Staff trong **Cài đặt → Muse4AI**. API `/v1/accounts` cung cấp ID tài khoản ổn định cho danh sách agent và kênh trực tiếp. `/v1/status` bổ sung trạng thái, quota và khả năng thực thi. Kênh chat dùng lại ID hội thoại đã lưu qua các lượt và dừng gửi nếu đổi endpoint hoặc API key. Việc tải file qua Relay kiểm tra quyền sở hữu job. Nội dung file và tham chiếu do Muse4AI lưu trữ.

Gateway OpenAI-compatible cung cấp danh sách model và chat văn bản. Các luồng sinh media qua Tool Studio hoặc gateway vẫn cần hợp đồng phân bổ đã nêu ở trên. Các tác vụ nền và route riêng của helper tắt mặc định. Chỉ dùng `RELAY_ENABLE_LEGACY_HELPER=true` nếu phải đưa các kết nối cũ trở lại trong quá trình khôi phục.
