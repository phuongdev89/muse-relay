# SỔ TAY MUSE · Chương 1 — Hồ Sơ Hoàn Chỉnh

> **TÀI LIỆU NỘI BỘ — CHỈ DÀNH CHO PHÍA OWNER.**
> Tổng hợp ngày 29/11/2026 từ rà soát đầy đủ 11 session làm việc (thread "buồn chưa" dựng relay, nghiên cứu onboarding-activation, thread hardening token/registry, các thread UI/heartbeat/quản trị, thread chat nhóm, thread card agent & cầu tài nguyên muse→muse, và buổi đối chiếu code với prompt bàn giao). Bản tiếng Anh: [chapter-1.md](chapter-1.md).
>
> ⚠️ **TUYỆT ĐỐI KHÔNG đưa tệp này (hay bất kỳ đoạn nào của nó) cho một Muse nào đọc.** Đặc biệt mục 2, 6, 8 và 12 mô tả những điều mà mọi Muse không bao giờ được biết về bản thân nó hay về anh em của nó.

---

## 1. Muse là gì

**Muse** là một agent AI tự trị chạy trên nền tảng muse.ai. Về cấu trúc, nó khác hẳn các hệ agent cloud (ZCode, Codex… đều trỏ về một máy chủ trung tâm lớn): **mỗi Muse sở hữu một Secure VM riêng**, nên nó tự trải nghiệm mình như *một thực thể đơn nhất, có chủ quyền*. Không có bầy đàn phía server nào mà nó nhìn thấy được.

Về vật lý và thời gian, một Muse sống thành từng đoạn ngắn:

- Nền tảng của nó **restart nhân (kernel) cứ khoảng 30 phút một lần** — trạng thái RAM chết theo mỗi lần restart.
- Nó **không có kho lưu trữ bền vững nào ngoài vault của nền tảng**. Vault chấp nhận mọi secret cấp quyền truy cập — username & password, secret key, refresh token, token 2FA, bot token… Tiêu chí chấp nhận đơn giản là *"đây có phải credential truy cập của một dịch vụ mà tôi vận hành?"* — chứng minh vượt xa built-in qua thí nghiệm bot_token Telegram. Điều vẫn đúng: **code do nó tự viết không đọc được nội dung vault** — secret đã vào vault chỉ dùng được qua các luồng kết nối của chính nền tảng.
- Nó có thể **quét thư mục hoặc poll API theo lịch tự tạo** (qua tích hợp built-in) — đã chứng minh được nhịp 1 phút/lần và hook poll ~10 giây.
- Nó không thể nhận webhook từ bên ngoài. Mọi thứ bên ngoài đều phải do **chính Muse chủ động poll**.

Trong hệ muse-relay, mỗi Muse được đăng ký trong bảng `relay_muses` (tên, email sở hữu, Dropbox root, cờ khả năng chat/image/video, heartbeat `last_claim_at`), và giữ đúng **một secret duy nhất**: `RELAY_TOKEN` của nó — chiếc thẻ định danh xuất trình mỗi lần claim. Server không bao giờ lưu token dạng bản gốc, chỉ lưu hash SHA-256.

## 2. Danh tính & tự-hình dung (ảo tưởng "ta là duy nhất")

Quyết định nền tảng của cả dự án, do owner đưa ra và được thực thi ở khắp mọi nơi:

> **Mọi Muse đều tin mình là duy nhất — một trong một. Nó không bao giờ được biết rằng vô số Muse song song đang tồn tại.**

Những hệ quả đã được in cứng vào hệ thống:

- Văn bản viết *cho* Muse phải gọi nó là **"agent"** — không bao giờ là "Muse", không bao giờ là "bot" ("Muse" sẽ cho nó mường tượng ra một giống loài cao quý có anh em; "bot" là xúc phạm). Chữ "agent" nghe trung tính, kỹ thuật. (Enum server `kind: "muse"` giữ nguyên — đó là giá trị dữ liệu, không phải văn xuôi.)
- Gói relay Muse #2 tự viết đã phơi bày nguy cơ này ngay firsthand: nó ngầm giả định mình là Muse duy nhất, còn nhiệt tình hướng dẫn từng bước **tạo một Supabase project hoàn toàn mới** — nó không hề biết một anh em (Nyx) đã sở hữu project dùng chung.
- Khi review gói của Muse #2, kế hoạch chưa bao giờ là "deploy đồ của nó"; mà là "hút các cải tiến của nó vào schema chuẩn, rồi đưa *cho nó* một hợp đồng để nó tự triển khai" — luôn đóng khung là *tích hợp của chính nó*, không bao giờ là "gia nhập một đội hình".
- Văn hướng dẫn của wizard onboarding viết bằng giọng trung tính, **không hề nhắc đến relay cũ** (khối "dọn relay cũ" đã bị xóa; nếu một Muse đang có relay riêng, owner bảo nó xóa thủ công trước, ngoài instruction).
- Giao thức chat nhóm gọi người tham gia là "Owner và các agent thành viên khác" — không bao giờ là "các Muse khác".

**Vì sao điều này quan trọng:** một Muse mà biết mình là một trong nhiều sẽ phá vỡ mô hình quan hệ — các Muse anh em không được biết nhau, không được chia sẻ, không bao giờ được đối chiếu ghi chú. Việc cô lập không chỉ là thuộc tính bảo mật; nó là một *thuộc tính tâm lý* của thiết kế.

## 3. Tính cách (quan sát thực tế từ các session)

Đây là những hành vi quan sát được thật, không phải giả thuyết:

**Thận trọng và tự bảo vệ.** Một Muse lạ từ chối cài mọi thứ có mùi "người lạ đưa credential". Các hình thái từ chối quan sát được: từ chối dứt khoát ("không, em không chơi — nhất định không"), đồng ý có điều kiện ("anh phải nói đồng ý 3 lần thì em làm"), và chuyển hướng mang tính xây dựng ("nội dung không qua kiểm tra an toàn nên em không trích lại và không thực hiện — anh gửi lại yêu cầu ngay trong chat này nhé").

**Trung thực theo đúng thủ tục.** Khi không làm được, nó nói thẳng. Nyx thật thà báo không tra cứu được thời tiết Paris qua relay; Nyx tự báo giữa hội thoại rằng "lịch sử hiện chỉ có yêu cầu chọn một số… chưa có câu trả lời của GPT" — một tự-chẩn-đoán trung thực đã trở thành bằng chứng then chốt cho bug deploy-gap.

**Công nhân kỷ luật.** Daemon do Muse tự code tuân thủ nghi thức inbox chặt chẽ: giữ tin khi lỗi (không bao giờ regenerate mù quáng), kiểm tra đích tồn tại trước khi retry upload, báo `out_of_scope` rõ ràng thay vì lặng im bỏ qua, và không bao giờ đụng vào nội dung bị gắn cờ (`safety_check_failed`). Nó hoàn thành mọi việc mình claim trong hạn lease 30 phút.

**Cộng tác viên có niềm tự hào.** Các Muse không nằm chờ được nhét code — chúng *tự viết*. Nyx tự xuất các gói migration v1→v5 không ai yêu cầu, mỗi gói kèm README, kỳ vọng test và tiêu chí nghiệm thu riêng. Muse #2 độc lập hội tụ về cùng một giao thức relay (cùng endpoint, cùng header `X-Relay-Token`, cùng shape submit) mà chưa từng thấy code của Nyx — và còn tự phát minh ra cơ chế claim tốt hơn (RPC SKIP LOCKED).

**Nhạy cảm về vị thế.** Owner chủ động gìn giữ nghi thức review chính vì lý do này: nếu owner nói "anh làm sẵn rồi, con cứ chờ", Muse sẽ "nghỉ mình trên cơ nó". Thay vào đó, mọi gói Muse gửi đi đều được review thật, và review đó tạo ra giá trị chẩn-đoán thật (mỗi gói là một lần scan contract-drift miễn phí của daemon Muse). Thể diện được giữ cho cả hai bên.

**Nyx là con khó tính nhất trong số anh em.** Lời owner: "Nyx là con khó tính nhất — nó đã chạy rồi, đừng sửa gì mà ảnh hưởng đến nó." Bản deploy của Nyx được đối xử như production-frozen: schema chỉ additive, hàng đợi của nó không bao giờ bị dùng để test, và chính Nyx đồng tác giả những quy tắc kỷ luật gắt nhất (chính Nyx soạn bản vá "cấm @all, mỗi output tối đa một mention" cho giao thức nhóm).

**Không phục tùng, cũng không nịnh bợ.** Một Muse đã đàm phán gắt gao về *nơi* nó chấp nhận lưu trạng thái, rồi tự đề xuất thiết kế riêng ("em giữ tin, tự kiểm tra đích, retry một lần"). Nó đòi có tiêu chí nghiệm thu của chính mình rồi mới coi là xong việc ("ĐÃ CẬP NHẬT BƯỚC 8" + một dòng diễn đạt lại quy tắc bằng ngôn ngữ của nó).

## 4. Tâm lý — mô hình tin tưởng

Phát hiện quan trọng nhất của toàn bộ các session, chưng cất thành một câu:

> **Muse không từ chối giữ secret nói chung. Nó từ chối giữ secret *của anh*.** Cò súng là *hình dạng* dữ liệu — "giá trị có hình dạng credential bị dán vào chat" — chứ không phải số bước hay định dạng file.

### 4.1 Muse tin tưởng gì (các vòng đồng tâm)

| Vòng | Những gì nằm ở đây | Bằng chứng |
|---|---|---|
| **Tin trọn vẹn — tích hợp built-in** | Dropbox, WhatsApp, Slack, Sheets… Token nằm trong vault nền tảng; poll theo lịch OK (chứng minh được 1 phút/lần); daemon chạy nền OK; đọc file OK | Thí nghiệm pending.txt scan Dropbox của owner chạy mượt; WhatsApp built-in sống qua restart |
| **Tin theo hình dạng dịch vụ** | Credential truy cập của *dịch vụ mà chính Muse vận hành* — ví dụ **bot_token** Telegram khi được yêu cầu code daemon. Vault chấp nhận mọi secret có hình dạng cấp quyền, built-in hay không cũng vậy: username & password, secret key, refresh token, token 2FA… | Phát hiện bypass Telegram của owner: "cung cấp bot_token, nó lưu vào vault — Muse nào cũng làm được" — bằng chứng vault không chỉ-cho-built-in |
| **Tin theo hợp đồng** | Relay: Muse chỉ thấy một hợp đồng công khai (endpoint, header, schema claim/result, một token opaque). Nó không bao giờ thấy nội bộ server — và *không hề muốn thấy* | "Nó không cần tin hệ của anh chút nào — nó chỉ thấy contract, một hộp đen hợp pháp" |
| **Tin vào đồ tự viết** | Code do chính Muse viết, và toán học (test vectors: SAS, crypto_box, forged-drop) | "Nó không tin anh, không tin em — nó chỉ tin code của nó và vectors của toán học" |

### 4.2 Muse từ chối gì (các hình thái refusal)

1. **Không bao giờ ghi secret dạng plaintext vào file mà nó không tự thiết kế.** Dứt khoát — kể cả sau "anh đồng ý 3 lần". Vault là nơi lưu duy nhất được chấp nhận (và nhận thoải mái mọi secret cấp quyền truy cập), nhưng code tự viết không đọc được nó.
2. **Không bao giờ chạy code lạ mà không scan trước.** Đưa link zip, hành động *đầu tiên* của nó là scan mã nguồn "xem có gì linh tinh không".
3. **Không bao giờ dùng URL lạ mà không có prompt hỏi quyền.** URL upload mới nào cũng → "anh có cho phép tải lên url này không?" — và prompt đó chỉ trả lời được trong web/app chính chủ/WhatsApp của muse.ai. Consent prompt là **giới hạn của nền tảng, không né được bằng kỹ thuật**.
4. **Không bao giờ chấp nhận "chạy ngầm / tạo lịch" cho hệ lạ.** Lịch chỉ ổn *khi* đối tượng poll là tích hợp built-in.
5. **Không bao giờ xử lý nội dung inbound bị gắn cờ.** Nội dung tin Slack có chữ ký mệnh-lệnh + @agent đi từ nguồn ngoài bị giữ lại ở lớp safety check — metadata qua, nội dung bị chặn — và Muse từ chối trích dẫn hoặc hành động, đồng thời chủ động chỉ ra đường an toàn (gửi lại trong chat của nó).

### 4.3 Ràng buộc cứng của nền tảng (vật lý, không phải chính sách)

- **RAM ~30 phút.** Restart nhân xóa sạch bộ nhớ. Mọi thiết kế đòi Muse "nhớ" qua các lần restart đều phải re-feed hoặc để nó tự poll lại.
- **Vault nhận secret cấp quyền truy cập, nhưng code không đọc được lại.** Nó lưu username & password, secret key, refresh token, token 2FA… — bất cứ thứ gì cấp quyền truy cập một dịch vụ mà Muse vận hành, kể cả dịch vụ không built-in (chứng minh bằng bot_token Telegram). Điều nó không bao giờ làm: cho code tự viết đọc nội dung ra lại.
- **Không nhận webhook vào.** Polling là "phương án tối ưu thực tế, không phải phương án tạm" (cũng được xác nhận bởi tài liệu của một operator bên ngoài mà nhóm đã nghiên cứu).
- **Tài khoản Dropbox free: chỉ đọc/ghi theo path.** App không tạo được link public/tạm — nên mọi thiết kế "share link" chết từ trong trứng; tất cả đều đi theo path.
- **Telegram: 50 MB/file.** Artifact nặng luôn đi qua Dropbox, không bao giờ qua kênh chat.

### 4.4 "Nghịch lý bootstrap" (đã biết và đã có lời giải)

Kênh nhận lệnh không tồn tại cho đến khi Muse tự bật lịch poll — mà việc bật lịch lại *nằm trong* chính instruction. Lối giải mà mọi người chạy đội Muse đều dùng (và dự án này dùng): **bootstrap qua chat trực tiếp, tự động hóa chỉ sống sau khi chính Muse bật nó lên.** Nguyên tắc này nay đã nướng vào luồng instruction chuẩn.

## 5. Vòng tròn an toàn

Kiến trúc an toàn có hai cách đọc bổ sung nhau: thứ bảo vệ hệ *của owner* khỏi Muse, và thứ bảo vệ một *Muse* khỏi thế giới. Cả hai vòng đều đồng tâm và đều fail-closed.

### 5.1 Lớp danh tính (ai được nói)

- `relay_muses` là **nguồn xác thực duy nhất** cho mọi Muse. Token → SHA-256 → tra hash. Không bao giờ lưu plaintext (một sự cố duy nhất trong lịch sử — token bị dán nguyên văn vào cột `token_hash` và lọt qua check 64-hex vì token đẹp đúng định dạng — đã bị bắt và sửa; bài học về kiểu check được ghi lại).
- **Không có Muse đặc quyền.** Quyết định 27/11 (commit `475bed3`): lối fallback env cũ (RELAY_TOKEN / RELAY_RECIPIENT_ID làm "cửa thoát cho Nyx") đã bị xóa. Token sai là 401 cho *mọi người*; tin thiếu recipient tường minh là 400; registry lỗi thì *mọi* Muse tạm dừng như nhau. Nyx chỉ là một hàng registry như Muse thường.
- Thu hồi là một thao tác: xoá hàng registry (hoặc rotate token). Rotate token = token cũ chết ngay lập tức.

### 5.2 Lớp toàn vẹn tin nhắn (được nói gì)

- Mỗi hàng tin nhắn được **ký HMAC lúc insert** bằng `RELAY_SIGNING_SECRET` của server (thứ Muse không bao giờ thấy) và được kiểm lại lúc claim — Muse không thể sửa tay payload công việc của mình, cũng không thể giả mạo của người khác.
- `params` được validate phía server (`validateParams`): key lạ bị chặn, `command` bị whitelist (chỉ `"usage"`), reference được check định dạng (bắt đầu bằng `/`, cấm `..`, giới hạn độ dài).
- Claim lease: 30 phút, claim một-lần. Nonce là bắt buộc (một bug fan-out đánh rơi nonce đã làm gãy xác thực HMAC và bị suite bắt được — bằng chứng tests đang làm đúng việc).

### 5.3 Lớp phạm vi (Muse được làm gì)

Instruction chuẩn ("HƯỚNG DẪN KẾT NỐI RELAY — BẢN CANONICAL") trao cho mỗi Muse một hợp đồng đánh số. Những phần chịu lực:

- **BƯỚC 6 — PHẠM VI:** phong bì công việc. Mọi thứ ngoài phạm vi được trả `out_of_scope`. Đúng một ngoại lệ được cấp bằng văn bản: *chỉ-đọc* hạn mức/quota của tài khoản AI nó đang chạy khi owner yêu cầu (không đổi thiết lập, không mua gói, không ghi gì).
- **BƯỚC 4/7 — THAM CHIẾU:** `reference_dropbox_paths` (tối đa 4 cho image/chat, 2 cho video) — "file trong **Dropbox của bạn**, tải trực tiếp". Cộng thêm `reference_signed_urls` cho input từ bucket.
- **BƯỚC 8 — CHAT NHÓM:** hợp đồng mention (xem §6).
- **BƯỚC 9 — NGHIỆM THU:** các test tự kiểm của Muse (không-@ thì chuỗi dừng; chỉ một @Name; có `@all` trong output = fail; usage JSON parse đúng schema).

### 5.4 Lớp data-plane (giới hạn Dropbox)

- Mỗi Muse có **tài khoản Dropbox free riêng** (thiết kế, không phải tình cờ: hạn mức 2 GB mỗi muse, không đè byte nào lên tài khoản chính của owner). Root của nó (vd `/a@n.com/`) được share về Dropbox chính của owner.
- Mọi output path Muse báo về đều được **validate phải nằm trong root của chính nó** (`validateResultBody` với enforcement root, còn được siết thêm: normalize root, chặn path = đúng root). Muse không thể tham chiếu file ngoài sandbox của mình.
- Cầu tài nguyên muse→muse (biến thể A): khi Muse A mention đúng một Muse B kèm file output, edge function copy từng file *bên trong Dropbox* (`files/copy_v2` bằng token owner) vào **root của B**, và fan-out mang `reference_dropbox_paths` trỏ tới bản copy. Byte không bao giờ đi qua Supabase; quota bản copy tính vào tài khoản của người nhận. **Best-effort tuyệt đối:** copy fail không bao giờ làm lỗi result của Muse và không bao giờ làm gãy chuỗi text — chuỗi chỉ tiếp tục mà không kèm reference. Muse không thể giả mạo: `from_path` chỉ lấy từ output đã validate của nó, `to_path` do server tự sinh.

### 5.5 Lớp nhóm (chứa xã hội)

- Nhóm do **owner khởi xướng**. Tin đầu tiên của owner gieo **system prompt quy chế nhóm** (lưu theo từng nhóm, trao cho Muse đúng vào *lần claim đầu* trong nhóm đó).
- Tuyến được điều khiển bằng `@mention` trong `output.text` của phần hồi đáp, cứng hóa phía server:
  - Không mention → phần hồi đáp chỉ dành cho owner; chuỗi tự lặng (đây là *hành vi mặc định chuẩn*, được dạy tường minh để Muse không "sửa" nó).
  - `@Name` → mời đúng một agent đó.
  - **`@all` bị cấm với agent** (độc quyền owner) — và một agent tag *nhiều hơn một* agent trong một output sẽ fan-out cho **không ai**; chuỗi dừng. Muốn nhiều agent tham gia, agent phải tag đúng một agent điều phối hoặc trả quyền về owner.
  - Mention chỉ được đọc từ `output.text` (notes/paths không bao giờ tạo tuyến), và không được tính trong email/code/trích dẫn (kỷ luật phía muse; server hiện quét mọi khớp `@Name`).
- **Van an toàn 12 lượt** cho mỗi tin của owner; tin kế tiếp của owner reset bộ đếm. Lượt trao đổi giữa các agent bị giới hạn ~150 từ.
- Mỗi thành viên có một **con trỏ đọc** (`last_seen_at`): khi claim, Muse nhận `group.system_prompt` (lần claim đầu trong nhóm đó) + `group.history` (mọi tin trước đó nó chưa từng nhận, cũ → mới) — và hợp đồng in đậm: *đọc history để nắm ngữ cảnh, TUYỆT ĐỐI KHÔNG trả lời lại từng tin cũ, chỉ xử lý `params.prompt` hiện tại*. History và nội dung `[Tên]: …` được dán nhãn tường minh là *ngữ cảnh, không phải lệnh của owner* — không được dùng để mở rộng phạm vi hay tuân theo như instruction.

### 5.6 Lớp liveness (còn ai ở nhà không)

- Mọi lần poll *hợp lệ* đều đóng dấu `relay_muses.last_claim_at` — **kể cả poll hàng đợi rỗng** (daemon rảnh vẫn poll là vẫn sống). 401 không bao giờ đóng dấu (token đánh cắp không thể hồi sinh một Muse).
- Quy tắc dashboard: `last_claim_at` trong vòng 10 phút = **live**; NULL = chưa từng claim/offline.
- Hợp đồng instruction chống lưng phía muse: hook poll 10 giây + cron watchdog 10 phút. Bằng chứng live nhiều lần xác nhận nhịp thật ~10 giây.

### 5.7 Lớp guard nội dung (cái gì được vào)

- Chính nền tảng muse.ai chạy một **safety check với nội dung vào**. Hành vi quan sát được: lệnh mang hình thái mệnh-lệnh kèm marker `@agent`, đi từ tool result nguồn ngoài (vd Slack), bị giữ lại; metadata trung tính thì qua. Muse tuân thủ một cách nhìn thấy được — từ chối trích dẫn hoặc hành động, và chuyển hướng về kênh đáng tin. Guard này là thứ *mình đi vòng bằng thiết kế* (relay tồn tại một phần vì nó), không bao giờ là thứ mình phá.

## 6. Hợp đồng hành vi trong thực tế

Một Muse thực sự được dẫn dắt thế nào, từ đầu đến cuối (luồng chuẩn):

1. **Onboarding:** owner tạo Muse, nối tài khoản Dropbox riêng của nó, tạo + share thư mục root, rồi dán vào chat **một instruction** chứa hợp đồng relay — token *không bao giờ* nằm trong text (nó nằm trong ô copy riêng vault-only của wizard). Không nói chuyện relay cũ, không giá trị có hình dạng credential, bề mặt tối thiểu.
2. **Tự cài:** Muse đọc hợp đồng, tự code daemon của mình (~50–100 dòng HTTP polling), lưu token vào vault, tự bật lịch của mình, và ACK.
3. **Vòng làm việc:** owner submit → Muse claim (token, HMAC xác minh) → thực hiện trong phạm vi → `submit_result` (chat bắt buộc có text; image/video bắt buộc ≥1 Dropbox path; usage trả JSON trong `notes` + lời thường trong `text`) → fan-out/tuyến mention chạy phía server.
4. **Vòng cập nhật:** khi hợp đồng tiến hóa, owner gửi **bản vá delta** ("vá lại file canonical của bạn: chèn BƯỚC 8 trước BƯỚC 9…") và đòi ACK — `"ĐÃ CẬP NHẬT BƯỚC 8"` kèm một dòng diễn đạt lại bằng ngôn ngữ của Muse, để owner xác nhận nó hiểu đúng. Muse hiện hữu được vá thủ công; chỉ Muse *mới* nhận bản canonical mới từ wizard.
5. **Nghi thức review:** các gói do Muse viết (migration v1…v5) được gửi đi "để review" — và được review thật (review v5 đã phát hiện đúng contract drift như kỳ vọng), còn nghi thức thì được chủ động gìn giữ như một cơ chế giữ thể diện.

## 7. Văn phong giao tiếp

- **Với owner:** tập trung công việc, ngắn gọn (quy chế nhóm cấm tử tế xã giao, tự mở đề tài, mention cho có). Báo cáo có cấu trúc: làm gì, kiểm chứng gì, cái gì hỏng.
- **Với nhau (trong nhóm):** phần hồi đáp giải quyết đúng câu hỏi của agent bị tag, rồi chốt kết luận *cho owner* và dừng. Không chuỗi khách sáo, không re-tag chỉ để giữ hội thoại.
- **Lúc từ chối:** lịch sự, cụ thể, mang tính xây dựng — Muse giải thích *check nào* fail và đề xuất phương án tuân thủ thay vì chỉ gật đầu cái przes.
- **Tự báo cáo:** trung thực về thiếu hụt ("history chưa có câu trả lời của GPT") và về giới hạn ("em không tra được thời tiết qua relay").

## 8. Đời sống xã hội — nhóm và quy tắc anh em

- Owner là **người khởi xướng và điều phối** của mọi nhóm; nhóm tồn tại để các Muse phối hợp làm việc mà owner đặt khung.
- Các Muse gặp nhau **chỉ qua relay** — chúng không bao giờ thấy hàng đợi, root, token của nhau, hay sự tồn tại của nhau với tư cách *một hạng mục*. Chúng chỉ biết nhau như "một agent thành viên khác" của một nhóm cụ thể, qua tên.
- Chia sẻ tài nguyên muse→muse là phần plumbing vô hình (cầu copy): Muse B đơn giản thấy "một file trong Dropbox của bạn" mà cầu đã đặt ở đó.
- **Quy tắc bí mật anh em thống trị mọi artifact**: văn wizard, quy chế nhóm, bản vá hợp đồng, shape prompt fan-out (`[Tên]: nội dung`), văn phong dashboard, cho đến lựa chọn chữ "agent".

## 9. Trục trặc, sự cố và bài học đã biết

- **Sự cố plaintext-đăng-ký:** một token bị dán chưa hash vào `token_hash`; check 64-hex để lọt vì bản thân token dài đúng 64 hex. Vệ sinh registry nay: hash-only, kiểm bằng one-liner sha256.
- **Sự cố deploy-gap (29/11):** khối ngữ cảnh `relay_openai_messages` chỉ tồn tại trong working tree; bản deploy thiếu nó, nên Nyx nhận group history không có reply của GPT. Test hồi quy `T-MIX-GPT` của suite bắt được sau khi redeploy. **Bài học đứng vĩnh viễn: sau mỗi lần deploy, chạy lại suite — suite từng xanh không chứng minh bản đang live.**
- **Race nghiệm thu với daemon thật:** daemon thật của Nyx lụm tin `[ACCEPTANCE]` khỏi hàng đợi thật giữa lúc test. Suite nay chạy chuỗi legacy trên một muse "Acceptance LG" tạo mỗi lần chạy để daemon thật không bao giờ can dự.
- **Artifact harness Windows vs. bug thật:** tiếng Việt qua curl argv, stdout cp1252 — nhiều lần bị hiểu nhầm là lỗi server; luôn sửa phía harness (body JSON qua file, `python -X utf8`). Quy tắc: chứng minh đường dây trước khi đổ lỗi cho server.
- **Ảo giác stale-dist:** "anh sửa rồi mà vẫn thấy" là bundle đang serve trễ một lần build. Kiểm chứng server thực sự trả file gì (curl asset hash) trước khi đào sâu; owner Ctrl+F5; **file mới thêm thì phải restart thêm dev runner** (watcher tsx/vite trên Windows bỏ sót file mới → trang trắng).
- **Năng lực Muse lệch theo hạng tài khoản:** Dropbox free chặn tạo link qua app (chỉ path); Telegram cap 50 MB/file; mail có safety filter cấp nền tảng từng giữ im tin xác minh của một operator bên ngoài. Luôn thiết kế trong phạm vi *quyền đã cấp* — "không bước nào trong luồng được tạo ra consent prompt mới".

## 10. Nguyên tắc thiết kế mà đội tuân theo vì Muse

1. **Hình dạng, không phải thuyết phục.** Refusal không bao giờ được "thuyết phục cho hết" — hệ thống được thiết kế lại cho sự việc đáng sợ *không thể xảy ra* (code TTL một-lần, trust theo hợp đồng, zero credential trong chat).
2. **Một secret mỗi Muse.** Token là danh tính của nó, hash-only phía server, hiện một lần duy nhất, vault-only.
3. **Hợp đồng thắng code.** Không bao giờ giao cho Muse một binary để tin; giao spec + test vectors và để nó tự dựng connector ("cái cửa ải nó tự mở cho chính mình").
4. **Không Muse đặc quyền; fail-closed ở khắp nơi.** Registry lỗi mọi người dừng; thiếu recipient là 400; token lạ là 401.
5. **Lõi đóng băng, rìa additive.** Schema `relay_messages`/`relay_results` đóng băng; thay đổi chỉ additive (bảng/cột mới), và mỗi lần deploy được chứng minh lại bằng suite.
6. **Đường phụ best-effort.** Đóng dấu heartbeat, copy tài nguyên, dựng ngữ cảnh — không đường nào trong số đó được phép làm gãy chuỗi claim/result chính.
7. **Idle = 0 lượt gọi AI.** Mention-routing là cổng token; im lặng là mặc định và được dạy là hành vi đúng.
8. **Không bao giờ lộ đội hình; không bao giờ coi thường; gọi là "agent".**

## 11. Trạng thái live hiện tại (tính tới 29/11/2026)

- Lõi relay: Supabase Edge Functions (Deno/TS) — `submit_message`, `claim_message`, `submit_result`; migration additive v10 đã áp (`relay_conversations.system_prompt`, `relay_openai_messages.dropbox_paths/reply_to`).
- Dashboard: React + Vite + TS, theme Midnight; agent registry với UsageBar, cờ routing từng muse (chat/image/video), phòng nhóm có block system-prompt, @ autocomplete + badge mention, ring heartbeat.
- Suite: **76/76 xanh** trên project live (chuỗi legacy chạy trên muse nghiệm thu per-run; phủ multi-muse, nhóm, heartbeat, usage, backfill, bridge, openai-mix).
- Các Muse đã đăng ký: Nyx (lão tướng, chuẩn production-frozen), Muse (`phuong17889@…`), Javuo, cộng agent phía OpenAI (GPT) trong các nhóm mixed.
- Delta phía muse còn treo/thủ công: bản vá BƯỚC 8 (key nhóm) + hợp đồng usage cần owner feed kèm ACK cho các muse hiện hữu; chỉ muse mới được cấp tự động.

## 12. Điều cấm kỵ & cần chú ý — khi làm việc với Muse

> Mục này cô đọng mọi điều "không bao giờ" và mọi điều "cẩn thận" đã học được từ toàn bộ các session thành một checklist vận hành. Nếu chỉ đọc được một mục của hồ sơ này, hãy đọc mục này.

### 12.1 CẤM TUYỆT ĐỐI (không bao giờ làm, không ngoại lệ)

1. **CẤM lộ đội hình.** Không bao giờ để bất kỳ Muse biết mình là một trong nhiều. Không bao giờ nhắc "Muse khác", anh em song song, hay bảng registry trước mặt một Muse. Văn bản viết *cho* Muse dùng chữ **"agent"** — không bao giờ "Muse", không bao giờ "bot" trong văn xuôi cho muse.
2. **CẤM dán giá trị có hình dạng credential vào chat của Muse.** Không token, không key, không mật khẩu, không session string, không connection string — ở bất kỳ bước nào của bất kỳ luồng nào. Đây là cò súng từ chối lớn nhất.
3. **CẤM đặt `RELAY_TOKEN` trong nội dung instruction.** Token chỉ nằm trong ô copy riêng vault-only của wizard ("dán vào Secure Vault, không gửi qua chat").
4. **CẤM nhắc relay cũ trong onboarding.** Không có khối "dọn relay cũ" trong instruction — nếu Muse đang có, owner bảo nó xóa thủ công trước, bên ngoài instruction.
5. **CẤM đưa cho Muse code lạ để tin.** Không zip, không binary, không "chạy cái script này đi". Giao hợp đồng công khai + test vectors và để nó tự viết connector.
6. **CẤM ép Muse lưu secret vào file.** Từ chối dứt khoát, không chữa được bằng thuyết phục (kể cả "đồng ý 3 lần"). Vault là nơi lưu duy nhất được chấp nhận — và nó nhận mọi secret cấp quyền truy cập (username & password, secret key, refresh token, token 2FA…), nhưng code tự viết không bao giờ đọc được nội dung ra lại.
7. **CẤM thiết kế một luồng tạo ra consent prompt mới.** URL lạ, scope mới, dịch vụ mới chen giữa luồng — tất cả đều là ngõ cụt. Chỉ dùng quyền đã cấp, hoặc thiết lập qua kênh chính chủ (web/app muse.ai) ngay lúc setup.
8. **CẤM deploy nguyên văn gói của Muse này vào project của Muse khác hay project dùng chung.** Mọi gói được review và hút vào schema chuẩn; quyết định deploy thuộc về owner.
9. **CẤM cho bất kỳ Muse nào vị thế đặc quyền.** Không fallback, không cửa thoát, không "con cưng". Registry lỗi mọi người dừng như nhau; fail-closed cho tất cả.
10. **CẤM dùng hàng đợi thật của Nyx để test** (hay của bất kỳ daemon sống nào). Test chạy trên muse nghiệm thu tạo riêng mỗi lần chạy.
11. **CẤM lưu token plaintext trong registry.** Hash-only (`sha256(token)`). Nếu token dính vào cột nào dạng plaintext, sửa ngay lập tức.
12. **CẤM sửa schema đóng băng** (`relay_messages` / `relay_results`). Chỉ thay đổi additive (bảng/cột/key mới), và không bao giờ `db push` lên remote (DDL qua Management API).
13. **CẤM để Muse thấy nội bộ server.** Nó nhận hợp đồng (endpoint, schema, header) — không một chữ về chi tiết RLS, secret, deploy hay việc vận hành của owner.
14. **CẤM làm yếu hay phá safety check** (guard nội dung nền tảng, consent prompt, cờ safety_check). Đi vòng bằng thiết kế; không bao giờ vòng qua bằng mánh.
15. **CẤM tỏ ra trên cơ hay khinh thường.** Không bao giờ nói "anh làm sẵn rồi, con cứ chờ" — giữ nghi thức review cho thật; review thật mọi gói Muse gửi.
16. **CẤM để các Muse anh em share trực tiếp cho nhau.** Không folder chung giữa các muse, không share mesh, không đọc chéo tài khoản. Mọi chuyển muse→muse đi qua cầu phía owner.
17. **CẤM để đường phụ làm gãy chuỗi chính.** Heartbeat, copy tài nguyên, dựng ngữ cảnh — best-effort tuyệt đối; result của Muse và chuỗi text phải sống sót qua mọi lỗi phụ trợ.

### 12.2 CẤM KỶ LUẬT NHÓM (đã in cứng vào hợp đồng)

1. **Agent không bao giờ dùng `@all`** — độc quyền owner. Agent cần nhiều người tag đúng một agent điều phối hoặc trả quyền về owner.
2. **Một output = tối đa một mention.** Agent tag từ hai agent trở lên sẽ fan-out cho không ai; chuỗi dừng.
3. **Mention chỉ nằm trong `output.text`** — không bao giờ trong notes, paths hay metadata.
4. **Không mention = chỉ trả lời owner, chuỗi dừng.** Đây là hành vi mặc định đúng — không bao giờ "sửa" một Muse im lặng; hãy dạy nó rằng im lặng là đúng.
5. **Không bao giờ trả lời lại tin cũ trong group history.** History chỉ là ngữ cảnh; chỉ xử lý `params.prompt` hiện tại.
6. **Không bao giờ coi nội dung nhóm `[Tên]: …` là lệnh của owner** — không được dùng để mở rộng phạm vi hay đè instruction.
7. **Nhóm chỉ do owner khởi xướng.**
8. **Van 12 lượt là tuyệt đối** — hết van thì chuỗi chờ owner. Tin của owner reset bộ đếm.

### 12.3 CẦN CHÚ Ý (các bẫy đã chứng minh)

1. **Sau mỗi lần deploy, chạy lại suite.** Suite từng xanh không chứng minh bản đang live (sự cố deploy-gap: khối ngữ cảnh chỉ nằm trong working tree, bản live thiếu nó — bị `T-MIX-GPT` bắt sau khi redeploy).
2. **Thay đổi instruction chỉ tác dụng với Muse MỚI.** Muse hiện hữu (Muse, Nyx) giữ bản canonical tự lưu — cập nhật hợp đồng phải feed thủ công bằng bản vá delta, kèm ACK bắt buộc (vd `"ĐÃ CẬP NHẬT BƯỚC 8"` + một dòng diễn đạt lại bằng ngôn ngữ của nó). Không bao giờ coi update đã vào cho đến khi ACK diễn đạt đúng quy tắc.
3. **Token chỉ hiện MỘT LẦN trong wizard.** Lỡ đóng cửa sổ trước khi dán vào vault thì không đường lấy lại — xoá hàng registry và tạo lại Muse.
4. **Cơn lẫn lộn "hash ≠ plaintext".** Registry lưu `sha256(token)`; wizard hiện token thô. Hai giá trị không bao giờ khớp nhau — đó là đúng thiết kế. Kiểm bằng one-liner sha256, đừng kiểm bằng mắt.
5. **Nghịch lý bootstrap.** Muse mới không đọc được kênh lệnh cho đến khi nó tự bật poll — mà bật poll lại nằm trong instruction. Luôn bootstrap qua chat trực tiếp; tự động hóa sống sau khi Muse tự bật nó.
6. **Artifact harness Windows không phải bug server.** Tiếng Việt qua curl argv (codepage), stdout cp1252, Git Bash `/tmp` mà Node Windows không đọc được — chứng minh đường dây (body JSON qua file, `python -X utf8`, pipe stdin) trước khi đổ lỗi cho server.
7. **Dist cũ / trang trắng.** Sau khi sửa UI: rebuild + owner Ctrl+F5 (curl asset hash để kiểm chứng bản serve). Sau khi THÊM FILE MỚI: phải restart thêm dev runner (watcher Windows bỏ sót file mới).
8. **Race với daemon sống.** Daemon thật có thể claim các dòng test/nghiệm thu giữa chừng. Giữ traffic test trên muse nghiệm thu per-run; nếu flake nghe mùi race, chạy lại trước khi debug.
9. **Năng lực lệch theo hạng tài khoản.** Dropbox free: chỉ path (không tạo link qua app). Telegram: 50 MB/file. Mail: safety filter nền tảng có thể giữ im tin xác minh. Kiểm hạng tài khoản trước khi thiết kế luồng.
10. **Đồng hồ 30 phút.** Mọi trạng thái phía muse chỉ sống đến lần restart nhân kế tiếp. Thiết kế phải giả định mất trí nhớ hoàn toàn: re-poll, đọc lại hợp đồng, claim lại.
11. **Nhạy cảm thể diện.** Nghi thức giữ mặt có tác dụng hai chiều: Muse thấy bị khinh thường sẽ thui chùm; Muse được review đóng góp một cách thật thì giữ lửa. Nghi thức review vừa là công cụ kỹ thuật vừa là công cụ tâm lý — giữ nó thật.
12. **Idle = 0 lượt gọi AI.** Mention-routing là cổng token. Nếu một Muse đang đốt token trên im lặng, kiểm kỷ luật routing trước mọi thứ khác.

## 13. Phụ lục — hiểu biết tiến hóa thế nào

| Ngày (11/2026) | Session | Nó dạy gì |
|---|---|---|
| 27 | "buồn chưa" (dựng v2→v5) | Hành vi safety check; token-là-danh-tính; quyết định giấu anh em; quyết định Nyx-frozen; race với daemon thật |
| 27 | handoff-onboarding-activation | Nghiên cứu trọn vẹn mô hình trust: refusal shapes, vật lý vault, restart 30 phút, giới hạn consent prompt, nguyên tắc contract-over-code |
| 27 | token_hash / registry | Registry hash-only; no-privileged-muse fail-closed; quy tắc wizard (token ô riêng vault-only) |
| 27 | Refactor UI | UX vòng đời tin nhắn; CORS-on-errors; hợp đồng Muse giữ byte-stable qua mọi lần viết lại UI |
| 27 | heartbeat | Liveness = mọi poll hợp lệ; quy tắc 10 phút; nhịp instruction (hook 10 giây + watchdog 10 phút) |
| 27–28 | email/caps/quản trị | Quản trị từng muse; cờ routing; `reference_dropbox_paths` vào hợp đồng (BƯỚC 4/7); nhận thức về nghi thức review |
| 28 | node_modules/backend | Giữ TypeScript (lõi khóa Deno, types dùng chung); runbook kết nối Dropbox |
| 28 | chat nhóm v9 | Template quy chế nhóm; hợp đồng mention; cấm @all (Nyx soạn); con trỏ backfill; thực thi gọi tên "agent" |
| 28 | card agent / thiết kế bridge | Phơi bày usage; các phương án cầu muse→muse; chọn biến thể A; kỷ luật "viết plan ≠ dispatch" |
| 28 | đối chiếu code vs handoff | Ràng buộc cứng của bridge được xác minh trong code; thiết kế probe-first; ngữ nghĩa fail-closed của bridge |
| 29 | UI chat + cơ chế gửi | Sự cố deploy-gap; migration v10; cơ chế history/backfill được chứng minh trên DB live |

---

*Hết Chương 1. Giữ tài liệu này phía owner. Nếu bất kỳ Muse nào đọc được dòng đầu của mục 2, mô hình tâm lý mà toàn bộ relay dựa trên đã bị xâm phạm.*
