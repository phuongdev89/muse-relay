# Thiết kế agent tạo ảnh OpenAI compatible

Ngày: 06/12/2026. Trạng thái: **đã triển khai và kiểm tra với provider giả**.

## 1. Mục tiêu và phạm vi

Admin đăng ký agent tạo/sửa ảnh từ một nhà cung cấp OpenAI compatible. Người dùng thêm agent vào project, chọn khi tạo hội thoại mới hoặc thêm vào hội thoại đang có, rồi tạo/sửa ảnh ngay trong timeline.

- Tạo ảnh mới: gọi upstream `POST /v1/images/generations`.
- Sửa ảnh/tham chiếu ảnh: gọi upstream `POST /v1/images/edits`.
- Agent ảnh dùng được cùng agent chat và các thành viên hiện có.
- Admin quản lý endpoint, model, key và khả năng; User dùng cấu hình được cấp mà không nhận API key.
- Job chạy trên backend, tiếp tục khi đóng tab; ảnh được lưu trong Gateway để dùng lại.

V1 không gồm: vẽ mask, ảnh streaming, API tạo video, tự gọi ảnh theo quyết định của LLM, tự động tạo ảnh từ agent-to-agent mentions, tự nhận mọi schema riêng của mọi provider, hay thay đổi giao thức relay hiện có. Không gọi dịch vụ trả phí để kiểm tra cấu hình một cách ngầm định.

## 2. Quyết định kiến trúc

Giữ `AgentKind = muse | openai`. Thêm `modality = chat | image` cho registry OpenAI, mặc định `chat` cho mọi bản ghi cũ. Trong UI, đây là **Agent tạo ảnh** với badge **Ảnh**; không yêu cầu người dùng biết enum nội bộ.

Không thêm `images` vào `wire_api`: trường này hiện phục vụ giao thức chat. Agent ảnh có adapter và cấu hình riêng, không bao giờ đi vào `/chat/completions`, `/responses` hoặc `/messages`.

Cơ sở từ code hiện tại:

| Thành phần | Điểm tích hợp |
|---|---|
| `server/src/db/schema.ts` | Registry `relay_agents_openai`, project membership và conversation participants đã dùng `openai`; bảng chat có `file_paths`. |
| `dashboard/src/components/modals/OpenAIAgentModal.tsx` | Dùng lại quy ước form đăng ký, hiển thị endpoint và model. |
| `ProjectWizard.tsx`, `NewConversationModal.tsx` | Dùng lại bộ chọn agent và thêm badge khả năng. |
| `ConversationRoom.tsx` | Cần tách agent chat/ảnh; hiện `dispatchOpenAI()` gọi mọi OpenAI participant và poller tự dispatch mọi message `pending`. |
| `server/src/relay/groups.ts` | Hiện cross-tag OpenAI tạo pending chat request; phải loại image modality khỏi nhánh này. |
| `server/src/files.ts` | Dùng lại kiểm tra quyền file, `saveGatewayFile()`, `gw://` và preview. |
| `server/src/tools.ts` | Job Tool Studio gắn scene/node; không dùng trực tiếp làm job ảnh hội thoại. |

Các selector LLM cho Office/CinemaFlow/Studio phải chỉ lấy `modality=chat`. Agent ảnh không được trở thành LLM lập kế hoạch do cùng nằm trong registry.

## 3. Trải nghiệm người dùng

### 3.1. Đăng ký agent — Admin

**Mission Control → Agents → Thêm agent tạo ảnh**.

Form chính:

- Tên: ví dụ `Designer`.
- Base URL: ví dụ `https://provider.example/v1`.
- API key: lưu phía server, theo quy tắc bảo vệ key hiện có.
- Model: nhập đúng model của provider, không hardcode một hãng/model.
- Khả năng: **Tạo ảnh mới**, **Sửa ảnh**; phải bật ít nhất một.
- Mặc định: số ảnh, kích thước, chất lượng, định dạng; chỉ hiện trường profile hỗ trợ.
- Style mặc định tùy chọn: văn bản ghép vào prompt; không giả định Images API nhận `system` message.

Hiển thị hai URL đã chuẩn hóa bên dưới Base URL. Base URL là tiền tố API, có thể chứa đường dẫn tùy chỉnh; không tự thêm một `/v1` nữa. Nếu nhập nguyên endpoint, UI yêu cầu chuẩn hóa hoặc xác nhận tiền tố rõ ràng.

Phần **Tương thích nâng cao**: kiểu field multipart `image`/`image[]`, giới hạn ảnh vào/ra, tập giá trị options cho phép, kiểu kết quả `auto`/`b64_json`/`url`, timeout và tùy chọn request được hỗ trợ. Các trường này là schema có kiểm tra, không phải JSON tự do ghi đè headers, URL hoặc key.

Hai thao tác kiểm tra tách biệt:

- **Kiểm tra cấu hình**: chỉ kiểm tra nội bộ URL/giá trị; không khẳng định model/key đã hoạt động.
- **Tạo thử 1 ảnh**: hành động rõ ràng có thể tính phí, đi qua cùng job service, lưu được kết quả kiểm tra. Không mặc định phụ thuộc `/models` hay giả định có endpoint kiểm tra edits miễn phí.

Không cho đổi `modality` sau khi đã tạo. Muốn đổi loại thì tạo agent mới, tránh thay đổi hành vi của các cuộc chat đang dùng agent.

### 3.2. Thêm vào project và chat

- Project → chỉnh sửa → chọn `Designer · Ảnh · <model>` như agent khác.
- Chat mới → danh sách agent thuộc project có cả agent ảnh; có thể chọn riêng agent ảnh hoặc cùng các thành viên khác.
- Chat đang có → **Thành viên → Thêm agent ảnh**; danh sách chỉ gồm agent ảnh còn hoạt động và đã thuộc project.
- Có lối tắt **Thêm vào project** nếu agent chưa được gán; server vẫn kiểm tra đầy đủ hai bước.
- Thêm/xóa image participant không phát lệnh, không gửi lại lịch sử, không tự sinh ảnh.
- Xóa image participant khỏi chat giữ lịch sử và output; ngăn job mới, hủy job đang xếp hàng của participant đó. Job đã gửi provider có thể hoàn tất và được lưu về chat còn tồn tại.
- Nếu bỏ image participant cuối cùng, giữ chat/lịch sử và hiện nút chọn lại agent; không dùng cleanup hiện tại vốn xóa cuộc chat khi không còn participant.

### 3.3. Tạo và sửa ảnh trong composer

```text
[Chat] [Tạo ảnh]               Agent: [Designer ▾]  [Tùy chọn]

Ảnh tham chiếu: [ảnh A ×] [ảnh B ×]
Mô tả: Đổi nền sản phẩm sang studio màu kem...

Thao tác: Sửa ảnh       Kích thước: [Theo mặc định ▾]    [Sửa ảnh]
```

- Chat chỉ có image agent: mở sẵn chế độ ảnh, chọn sẵn nếu chỉ có một agent.
- Chat hỗn hợp: mặc định chế độ Chat. Chọn **Tạo ảnh** mới mở bộ chọn image agent.
- V1 mỗi lần gửi chọn đúng **một** image agent. Nhiều agent thì cần chọn đích, không fan-out tốn phí bất ngờ.
- Không có reference → operation `generate`; có ảnh được chọn rõ → `edit`. UI hiển thị thao tác trước khi gửi. Nếu agent không hỗ trợ operation, giữ draft và báo lỗi, không lặng lẽ bỏ ảnh hoặc đổi API.
- Autocomplete `@Designer` do người dùng chọn có thể chuyển sang chế độ ảnh và đặt target; nút gửi đổi rõ thành **Tạo ảnh/Sửa ảnh**. Không coi mọi chuỗi `@` trong quote, email hay code là lệnh ảnh.
- Tin nhắn Chat thông thường, `@all`, hoặc mention do agent khác sinh ra không gọi image agent trong V1. Backend cũng thực thi giới hạn này.
- Upload dùng luồng Gateway hiện có; request job chỉ chứa `gw://` đã được kiểm tra quyền.
- **Sửa ảnh này** trên từng output chọn chính xác file đó làm reference, giữ agent/options còn hợp lệ. Không đính kèm cả batch khi chỉ chọn một ảnh.
- **Reply** chỉ trích dẫn văn bản; không tự đưa ảnh được quote vào edits. Không tự gửi mọi ảnh trong history.
- Lượt sửa tiếp theo gửi lại ảnh đã chọn; không giả định upstream Images API giữ trạng thái hội thoại.
- Giới hạn V1 đề xuất: tối đa 4 reference, tối đa 10 MiB/reference, PNG/JPEG/WebP, mặc định 1 output; cấu hình provider có thể chặt hơn. Đây là giới hạn sản phẩm, không phải khẳng định giới hạn chung của OpenAI.

### 3.4. Kết quả và tiến trình

Timeline hiển thị prompt của người gửi và một card công việc của agent:

`Đang tải reference → Đang chờ → Đang tạo/sửa → Đang lưu ảnh → Hoàn tất/Lỗi`.

Không hiển thị phần trăm giả. Card có thời gian đã chờ, agent/model, operation và tùy chọn. Thành công hiển thị gallery qua resource components hiện có, với **Xem**, **Tải**, **Sửa ảnh này**, **Dùng làm tham chiếu**. Chi tiết có prompt gốc/effective options, không có key hoặc header bí mật.

Lỗi upload giữ draft; lỗi job giữ prompt/reference. **Tạo lại** luôn là một job mới có thể tính phí. **Lưu lại kết quả** chỉ tải/lưu lại output đã nhận nếu còn dùng được, không gọi generation lần nữa.

V1 cho **Hủy** khi còn queued. Job đã gửi upstream tiếp tục chạy nền; đóng card/tab không đồng nghĩa hủy ở nhà cung cấp. Không hứa hoàn phí hoặc ngắt được generation. Nếu sau này thêm abort running thì phải mô tả là best effort.

Nhãn VI/EN, bàn phím, trạng thái cho screen reader và bố cục mobile theo quy ước dashboard hiện tại.

## 4. Thêm ảnh vào chat cũ mà không mất lịch sử

`ConversationMode` hiện điều khiển đường đọc/gửi relay, không chỉ nhãn UI. Không đổi `muse_single` thành `mixed` một cách máy móc chỉ vì thêm image agent: việc đó có thể chuyển từ direct-thread sang group và làm lịch sử cũ không được nạp.

Quy tắc:

- Thêm/bớt **image-only participant** giữ nguyên `mode` và `group_id` của chat hiện có.
- Khi tạo chat mới, suy ra transport mode từ các thành viên **không phải image**: một relay participant → `muse_single`; nhiều relay participant → `muse_group`; relay + chat OpenAI → `mixed`; chỉ API agents/ảnh → `openai`.
- Nguồn dữ liệu image job và image messages được nạp độc lập với transport mode, kể cả trong `muse_single` và `muse_group`.
- Các chỗ đang giả định `participants.length === 1` cần chuyển sang đếm transport participants khi phục vụ relay/chat dispatch; bộ đếm thành viên UI vẫn đếm tất cả.
- V1 chỉ thêm API quản lý **image participants**, không mở rộng thành công cụ thay đổi toàn bộ topology của chat cũ.

## 5. Dữ liệu và API nội bộ đề xuất

### 5.1. Migration additive

- `relay_agents_openai`: thêm `modality`, `image_config_json`, `archived_at` tùy chọn cho agent ảnh. Cấu hình cũ tiếp tục hoạt động với mặc định `chat`.
- `relay_conversations`: thêm `image_membership_revision` mặc định `0` để phát hiện sửa danh sách đồng thời.
- `relay_openai_messages`: thêm `execution_kind=chat|image` mặc định `chat` và liên kết `image_job_id`. Giữ CHECK trạng thái message hiện có; trạng thái chi tiết nằm ở job.
- Tạo `relay_image_jobs`: `id`, `owner_id`, `actor_id`, `conversation_id` nullable cho thử cấu hình, `agent_id`, `client_request_id`, `request_hash`, `owner_message_id`, `result_message_id`, `operation`, `prompt`, `input_json`, `options_json`, snapshot tên/model/profile không chứa key, `status`, `stage`, `upstream_started_at`, `provider_request_id`, `output_json`, mã/lời lỗi an toàn và timestamps.
- Unique `(owner_id, client_request_id)`; index theo workspace/conversation/time và status/time; liên kết kết quả bảo đảm mỗi job chỉ có một result message.
- Không sửa bảng relay core `relay_messages`/`relay_results` hoặc contract agent.

`owner_id` là workspace, lấy từ `auth.userId`; `actor_id` là người bấm gửi, lấy từ `auth.actorId`. Không nhận hai giá trị này từ browser.

### 5.2. Endpoints

| API | Quyền | Hành vi |
|---|---|---|
| CRUD `/api/openai-agents` hiện có | Admin | Mở rộng schema để lưu/lọc modality và image config. User chỉ đọc metadata cần thiết; key vẫn bị loại khỏi response User. |
| `POST /api/admin/image-agent-tests` | Admin | Tạo test job rõ ràng; không cần tạo project/chat giả; test jobs vẫn có owner/actor và quota. |
| `PATCH /api/conversations/:id/image-agents` | Dashboard authenticated | `{add, remove, expected_revision}`; kiểm tra project/agent/chat, giữ nguyên non-image participants và transport, trả revision mới; lệch revision → `409`. |
| `POST /api/conversations/:id/image-jobs` | Dashboard authenticated | Kiểm tra toàn bộ quyền/đầu vào rồi atomically tạo owner message + job + result placeholder; trả `202` cùng IDs. |
| `GET /api/conversations/:id/image-jobs` | Dashboard authenticated | Cursor pagination để tải lại trạng thái job trong chat. |
| `GET /api/image-jobs/:id` | Dashboard authenticated | Trạng thái, stage, output files và lỗi đã làm sạch. |
| `POST /api/image-jobs/:id/cancel` | Dashboard authenticated | Chỉ hủy queued bằng compare-and-set; running trả `409 job_already_running`. |

Body gửi ảnh:

```json
{
  "agent_id": "24b45008-d5a8-4f09-98f2-257ca4526708",
  "client_request_id": "8a6b1436-e3c9-46ad-a4b4-3ee64881083f",
  "operation": "auto",
  "prompt": "Đổi nền sang studio màu kem, giữ nguyên sản phẩm",
  "reference_file_paths": ["gw://0e3476a9-f109-41dc-97eb-1ec698b8db3c/product.png"],
  "options": {"n": 1}
}
```

Các UUID phía trên chỉ minh họa; `gw://<uuid>/<filename>` theo đúng parser Gateway hiện có. `reply_to_message_id` là trường UUID tùy chọn, phải trỏ vào đúng chat và không tự bổ sung reference. Backend quyết định operation cuối cùng và đối chiếu reference/khả năng; prompt mặc định/style được nối rõ ràng, không tự thêm toàn bộ transcript. Cùng `client_request_id` và hash → trả lại cùng job; khác payload → `409`, không tạo message hay upstream call mới.

## 6. Worker và tích hợp Images API

```mermaid
flowchart LR
  U[Người dùng chọn agent và prompt] --> API[Kiểm tra quyền và tạo job]
  API --> DB[(SQLite + timeline)]
  DB --> W[Backend image worker]
  W --> O{Có reference?}
  O -->|Không| G[images/generations]
  O -->|Có| E[images/edits]
  G --> F[Lưu output vào Gateway]
  E --> F
  F --> DB
  DB --> UI[Gallery và trạng thái trong chat]
```

- Generations: JSON `model`, `prompt`, và options profile cho phép.
- Edits: adapter V1 gửi multipart chứa model, prompt, file binary và options được hỗ trợ. Không tự đặt boundary; field đơn/mảng tùy profile. Không gửi literal `gw://` lên provider.
- Endpoint được tạo từ base URL đã lưu; request User không được ghi đè host/path/model/key/headers.
- Không ép `response_format` cho mọi model: một số profile trả base64 mặc định, một số hỗ trợ URL hoặc tham số này. Chỉ gửi trường đã khai báo hỗ trợ.
- Kết quả chuẩn hóa từ `data[].b64_json` hoặc `data[].url`; chỉ metadata có thật được lưu. Schema async riêng của provider chưa thuộc V1 và phải báo unsupported, không giả thành thành công.
- Lưu tất cả output thành file Gateway, gắn `file_paths` vào đúng result message; browser dùng URL ký/preview hiện có. Không đưa base64 lớn vào JSON timeline.
- Poll trạng thái từ client, không dùng browser làm worker. Job hoàn tất dù tab đóng. Có thể bổ sung SSE sau, không cần đổi contract công việc.

### Trạng thái và phục hồi

`queued → running → persisting → succeeded`, hoặc `failed`, `cancelled`, `unknown`.

- Worker claim atomically; concurrency V1 đề xuất 1 job đang chạy/actor và 2/workspace, thêm giới hạn provider cấu hình. Giới hạn queue/rate/ảnh mỗi request là kiểm tra backend.
- Trước khi bắt đầu, đọc lại actor còn hoạt động, agent còn dùng được, project/chat membership và quyền reference; không chạy queued job của tài khoản đã bị khóa.
- Sau restart: queued được tiếp tục; running đã/khả năng đã gửi upstream chuyển `unknown`, không tự generation lại. Nếu provider có retrieval/idempotency thì chỉ tận dụng khi profile xác nhận.
- Timeout/mất kết nối sau khi gửi không chứng minh provider chưa tạo hoặc chưa tính phí. UI nêu “chưa xác định kết quả”; chạy lại là hành động mới của người dùng.
- Stage persisting ghi metadata/staging bền vững trước khi publish timeline; retry local import/save khi có dữ liệu còn dùng được, không gọi generation lại. Output theo ordinal được dedup, thành công một phần vẫn giữ các ảnh đã lưu và báo phần thiếu.
- V1 không cam kết exactly-once ở provider; chỉ bảo đảm không gọi lặp do double-click, refresh hoặc nhiều tab với cùng request ID.
- Xóa conversation/project hủy queued, ngăn worker publish vào đối tượng đã xóa; không tái tạo chat. Thao tác xóa agent ảnh được triển khai thành archive, không đi qua helper xóa OpenAI hiện tại vốn xóa cả messages và có thể xóa chat rỗng. Giữ snapshot tên/model cùng lịch sử ảnh; chỉ chặn job mới và hủy queued. Xóa project có chủ đích vẫn tuân theo cleanup hiện có.

## 7. Kiểm tra quyền và đường biên an toàn

- Kiểm tra agent tồn tại, `modality=image`, chưa archive, cùng workspace, thuộc project và là participant của đúng chat. Tên/model không lấy từ client.
- Mọi file được `getGatewayFileForOwner()` xác thực **trước** `readGatewayFileBuffer()`; kiểm tra chữ ký định dạng, kích thước, pixel budget và tổng bytes, không chỉ đuôi/MIME do client khai.
- Validate options theo profile, giới hạn prompt/n/timeout; reject field lạ hoặc giá trị không hỗ trợ, không lặng lẽ bỏ reference.
- Khi output là URL: tải phía server, giới hạn redirect/timeout/bytes; kiểm tra URL và IP/DNS ở mỗi hop, chặn loopback/link-local/private ngoài allowlist Admin khai báo. Cho gateway nội bộ dùng base URL riêng không tự mở quyền tải output từ mọi host nội bộ.
- Không gửi API Authorization sang URL ảnh đầu ra. Không log key, base64 hoặc URL có query token; error upstream được làm sạch.
- Job/result `execution_kind=image` thuộc server. Các API POST/PATCH/claim message chat cũ phải chặn tạo/sửa/claim image-linked rows. Frontend skip thôi là chưa đủ; tab cũ cũng không được gọi ảnh thành chat.
- `/api/openai/chat`, cross-tag relay/group và mọi consumer chat phải reject/exclude modality ảnh. Client không được giả một `agent_ref` khác để vượt nhánh này.
- Ảnh không tự tạo mention/fan-out. Chuyển ảnh cho một thành viên khác là hành động riêng của người dùng qua attachment contract đã có; caption không có nghĩa thành viên kia đã nhìn thấy pixels.
- RBAC dùng middleware/cookie CSRF sẵn có. Quyền User có thể gán/sử dụng agent đã đăng ký trong workspace; không thể cấu hình provider hoặc gọi admin test endpoint.

## 8. Kế hoạch thực hiện

1. **Registry/profile:** migration additive; validation/config CRUD; UI tạo agent ảnh; lọc khỏi selector LLM cũ.
2. **Job + adapter:** thêm `server/src/imageProviders.ts`, `server/src/imageJobs.ts`; queue/recovery/idempotency; import output qua Gateway; test provider giả.
3. **Project/chat:** badge/picker; API thêm/bớt image participant; giữ transport/history cũ; bảo vệ chat dispatcher và server-owned rows.
4. **Composer/timeline:** chọn target, options, upload/reference, edit-one-image, tiến trình và gallery; VI/EN/mobile.
5. **Đánh giá và phát hành:** kiểm thử độc lập, typecheck/build, hồi quy chat/relay/RBAC, UI smoke test. Chỉ gọi thử provider thật khi có cấu hình và hành động tạo thử rõ ràng.

Không triển khai cơ chế mới chỉ ở frontend: phải có ownership, dispatch guard và job persistence trước khi bật nút gửi.

## 9. Tiêu chí nghiệm thu

- Admin thêm/chỉnh/archived image agent; User sử dụng được nhưng không đọc key hay cấu hình endpoint.
- Thêm agent vào project, chat mới và chat cũ; kiểm tra project/membership giả/cross-workspace đều bị từ chối.
- Chat cũ giữ đầy đủ direct/group history; thêm ảnh không đổi `mode`/`group_id`; revision conflict không mất cập nhật khác.
- Không reference gọi generations JSON; có reference gọi edits multipart đúng field/bytes, không lộ `gw://` hay key cho browser User.
- Image-only chat và mixed chat hiển thị kết quả; thường chat/`@all`/cross-tag không gọi ảnh; selector LLM không nhận image agent.
- Sửa riêng một ảnh trong batch; Reply thông thường không tự sửa ảnh; reference sai/không quyền/không hỗ trợ bị chặn trước upstream.
- Base64 và URL output đều lưu file bền vững, reload dùng lại được; nhiều output/một phần lỗi không mất ảnh đã lưu.
- Double-click, nhiều tab, retry HTTP cùng request ID chỉ tạo một job; reuse ID khác payload trả `409`.
- Queued cancel, disabled actor, removed membership, restart, timeout không tự tạo lại ảnh; lỗi lưu output không gọi generation lại.
- Tab cũ không claim/sửa image result; forged message endpoints hoặc trực tiếp chat API không bypass được modality.
- URL output SSRF/redirect/DNS/private host/bytes/pixel bomb đều bị chặn theo chính sách.
- Xóa/archive agent không làm mất lịch sử ảnh; xóa chat lúc job đang chạy không tái tạo chat hoặc publish nhầm nơi.
- Test bằng provider HTTP giả, SQLite/files tạm; không chạm queue/live agent. Sau đó mới smoke-test trả phí riêng khi người dùng yêu cầu.

## 10. Tài liệu API tham chiếu

- OpenAI Docs: [Images — Generate](https://developers.openai.com/api/reference/resources/images/methods/generate).
- OpenAI Docs: [Images — Edit](https://developers.openai.com/api/reference/typescript/resources/images/methods/edit).

Hai nguồn xác nhận endpoint và các dạng input/output của OpenAI. Tương thích thực tế của từng gateway/model vẫn phải khai báo bằng profile và kiểm chứng; không coi nhãn “OpenAI compatible” là cam kết hỗ trợ toàn bộ options.
