import { getConfig } from "./config";

// Canonical v2.0.3 (patch_seq 7) onboarding instructions, sent to a new agent
// via its own chat (never containing the token — that goes to the Secure Vault only).
// WebSocket bell-only + HTTP Long-Poll + Gateway-native gw:// files +
// Two 5-min schedules, burst batching, stay-on worker, and X-Worker-Chat-Id / X-Runner-Id headers.
export function buildInstructions(opts: {
  name: string;
  recipient: string;
  patchPublicKey?: string | null;
}): string {
  const cfg = getConfig();
  const baseUrl = cfg.publicBaseUrl.replace(/\/+$/, "");
  const parsedUrl = new URL(baseUrl);
  const gatewayHost = parsedUrl.host;
  const wsProto = parsedUrl.protocol === "https:" ? "wss:" : "ws:";
  const wsUrl = `${wsProto}//${gatewayHost}/functions/v1/ws`;
  const patchPublicKey =
    (opts.patchPublicKey ?? cfg.patchPublicKey)?.trim() || null;
  const patchKeyDisplay = patchPublicKey
    ? patchPublicKey
    : "(chưa cấu hình trên server — kiểm tra PATCH_PUBLIC_KEY / data/owner_patch_public.pem trong .env rồi cập nhật sau)";

  return `HƯỚNG DẪN KẾT NỐI RELAY (${opts.name})

1. TÀI LIỆU CHI TIẾT & HAI REPO LIÊN KẾT
- Tài liệu chi tiết trong repo: \`docs/AGENT_RELAY_GUIDE.md\` (và \`docs/RELAY_GATEWAY.md\`, \`docs/GUIDE.md\` trong repo helper).
- Repo Relay Helper (branch main): https://github.com/phuongdev89/muse-relay-helper
- Repo Relay Watcher (branch main, slug \`giam-sat-relay\`): https://github.com/phuongdev89/muse-webapp-relay-watcher
- Version & Seq: lấy \`RELAY_VERSION\` và \`PATCH_SEQ\` trực tiếp từ **tag release** mới nhất của repo tương ứng (ví dụ \`git describe --tags --abbrev=0\` / mục Releases trên GitHub; quy ước \`v<semver>\` kèm \`patch_seq\` trong tag/release notes hoặc \`v<semver>-seq.<N>\`). Không tự đoán hoặc tự tăng khi fix local.

2. CÁC KHÓA & THÔNG SỐ CẤU HÌNH
- \`RELAY_BASE_URL\`: ${baseUrl} (endpoint HTTP gateway)
- \`RELAY_WS_URL\`: ${wsUrl} (kênh WebSocket báo chuông)
- \`Gateway host\`: ${gatewayHost} (chỉ gọi duy nhất host này)
- \`recipient\`: ${opts.recipient} (UUID định danh agent)
- \`RELAY_TOKEN\`: khóa xác thực kết nối & vận chuyển — **chỉ nhập qua Secure Vault riêng** (custom connector \`api_key\`, header \`X-Relay-Token\`, \`api_hosts\` = \`${gatewayHost}\`). Tuyệt đối không gửi qua chat, không lưu file/log/env/memory.
- \`PATCH_PUBLIC_KEY\`: ${patchKeyDisplay}
  (Ed25519 public key 32-byte base64 dùng để xác minh chữ ký manifest bản vá; ghim vào state file bền của relay.)

3. NGUYÊN TẮC BẢO MẬT
- Không hỏi owner gửi server secret, \`RELAY_SIGNING_SECRET\`, hoặc \`RELAY_TOKEN\` trong chat.
- Mọi bản vá tiếp theo sẽ được gửi qua prompt patch. Khi nhận bản vá hợp lệ, hãy pull mã mới nhất từ repo tương ứng. Có thể xem diff rồi cập nhật phần cần thiết hoặc dùng trực tiếp mã mới từ repo.
- Đọc kỹ \`docs/AGENT_RELAY_GUIDE.md\` trước khi cài đặt, cấu hình hook/cron và chạy kiểm thử.`;
}


// Owner-facing post-deployment verification checklist pasted into the agent's chat
// so the agent executes every check and reports PASS/FAIL with timestamps & concrete evidence.
export function buildVerificationPrompt(opts: {
  name: string;
  recipient: string;
  patchPublicKey?: string | null;
}): string {
  const cfg = getConfig();
  const baseUrl = cfg.publicBaseUrl.replace(/\/+$/, "");
  const parsedUrl = new URL(baseUrl);
  const gatewayHost = parsedUrl.host;
  const wsProto = parsedUrl.protocol === "https:" ? "wss:" : "ws:";
  const wsUrl = `${wsProto}//${gatewayHost}/functions/v1/ws`;
  const patchPublicKey =
    (opts.patchPublicKey ?? cfg.patchPublicKey)?.trim() || "(kiểm tra theo key đã cấu hình ở Bước 1)";

  return `CHECKLIST KIỂM TRA HẬU TRIỂN KHAI — ${opts.name}

Thông số đối chiếu:
- RELAY_BASE_URL: ${baseUrl}
- RELAY_WS_URL: ${wsUrl}
- Gateway host duy nhất: ${gatewayHost}
- recipient: ${opts.recipient}
- PATCH_PUBLIC_KEY: ${patchPublicKey}
- Baseline cài mới: RELAY_VERSION="2.0.3", PATCH_SEQ=7, LAST_SEEN_PATCH_SEQ=7, VERSION_SEQ=7, snapshot="7-2.0.3". OTA tiếp theo version_seq >=8.

Chạy đủ các mục, báo PASS/FAIL kèm thời điểm và bằng chứng cụ thể. Có FAIL thì sửa và kiểm tra lại trước khi bật chính thức.
Trước khi đi vào từng mục, trả lời riêng ba câu hỏi sau bằng ĐÃ TRIỂN KHAI / CHƯA TRIỂN KHAI / CHƯA KIỂM CHỨNG, kèm bằng chứng thực tế; không suy ra đã triển khai chỉ từ mã nguồn hoặc bản thiết kế:
1. Crontab gateway-relay-poll đã được tạo và triển khai chưa? Ghi ID, lịch mỗi 5 phút, múi giờ Asia/Saigon, trạng thái enabled/disabled, next run và kết quả chạy thử gần nhất.
2. Crontab giam-sat-relay-refresh đã được tạo và triển khai chưa? Ghi ID, lịch mỗi 5 phút, múi giờ Asia/Saigon, trạng thái enabled/disabled, next run và kết quả chạy thử gần nhất.
3. Space watcher "Giám sát Relay" (slug \`giam-sat-relay\`, cài từ https://github.com/phuongdev89/muse-webapp-relay-watcher) và action refreshRelayStatus đã được cài/triển khai, chạy thử thành công chưa? Ghi ID hoặc đường dẫn space, action đã liên kết với giam-sat-relay-refresh và thời điểm dữ liệu được làm tươi gần nhất. Phân biệt space này với hook watcher 10s.
Nếu thiếu hoặc chưa kiểm chứng bất kỳ phần nào, ghi rõ phần còn thiếu và báo owner; chưa kết luận hoàn tất triển khai. Trong lúc kiểm tra giữ lịch tự động disabled theo instruction; chỉ bật chính thức khi toàn bộ checklist đạt.

[ ] Đã đọc repo https://github.com/phuongdev89/muse-relay-helper (branch main), ưu tiên dùng trực tiếp mã nguồn; nếu môi trường không cho phép thì tham khảo và sao chép để điều chỉnh. Code và connector/hook/cron đã được kiểm tra, cấu hình phù hợp với môi trường. Token chỉ qua Secure Vault/connector, không file/log/env/memory; public key 32 byte và fingerprint khớp.
[ ] Đã cài và kiểm chứng repo Relay Watcher https://github.com/phuongdev89/muse-webapp-relay-watcher (branch main): đã đọc README.md, space.json, server/src/privileged.ts; RELAY_DIR trỏ đúng thư mục relay local; \`python3 relay.py supervisor-check\` ra JSON hợp lệ; \`bun install && bun run typecheck\` sạch lỗi và đã triển khai space slug \`giam-sat-relay\` (hoặc đã báo rõ nếu môi trường thiếu quyền phát hành space).
[ ] Không token: claim_message và WS bị từ chối 401. Có token: WS welcome đúng recipient; mọi request đúng host, User-Agent AgentRelayGateway/2.0.3, credential không theo redirect.
[ ] State 2.0.3/7/7 và snapshot "7-2.0.3"; version/usage/stop/new chạy bằng code theo schema instruction. Fix local giữ nguyên version/seq.
[ ] Ping JSON mỗi 75s có relay_version, patch_seq, status Live/Sleep theo heartbeat runner; native ping/pong vẫn hoạt động. Owner thấy status và thời điểm nhận được cập nhật trên dashboard.
[ ] Chuông WS dẫn đến HTTP claim-save, inbox ghi/acquire nguyên tử; hai consumer chỉ một xử lý. Chat lease mặc định 10 phút, dùng claim_expires_at thực tế. Upload thiếu claim IDs bị từ chối; tài nguyên submit đã gắn đúng claim.
[ ] Runner UUID riêng, heartbeat 10s kể cả chờ/render/upload, stale >15s; stay-on 600s sau tin cuối; xoay chat worker sau 50 lượt submit khi rảnh. Submit có X-Worker-Chat-Id và X-Runner-Id.
[ ] report_progress đúng contract booting/idle/processing/done/stuck/sleeping; processing có message_id + claim_id, sleeping không runner dùng runner_id=null; đổi stage gửi ngay, processing nhắc lại mỗi 60s. Lỗi telemetry không làm hỏng job; 401 dừng và báo owner.
[ ] Watcher 10s phát hiện wedged >120s, idle-phantom stale, busy-phantom >900s; runner cũ mất quyền local trước khi worker phục hồi acquire. Sidecar tiếp tục tài nguyên đã xong, không tạo lại; watcher không submit thay worker.
[ ] Inbox đủ 0_exception/1_pending/2_processing/3_responded/4_failed, retry tối đa 3 lần rồi exception, hồ sơ giữ 7 ngày. Production tracking chỉ local: claimed/generating/resource_ready/uploading/submitted/failed.
[ ] Mất ACK retry nguyên payload chỉ tạo một kết quả; 409 result_already_exists kết thúc tin và lưu dấu đối chiếu. claim_expired/mismatch chỉ worker re-claim tối đa một lần, giữ tài nguyên đã tạo và bind upload lại claim mới.
[ ] Đủ 5 hook claim 5s, stuck-chat 30s, watchdog 120s, claim-patch 600s, watcher 10s. Không wake trùng cùng tin trong 120s, burst chặn wake lặp 60s; nhường runner còn heartbeat hợp lệ.
[ ] Đã tạo hai scheduled task riêng gateway-relay-poll và giam-sat-relay-refresh, mỗi 5 phút, múi giờ Asia/Saigon; ghi ID, enabled và next run của từng task, không tạo lịch trùng.
[ ] gateway-relay-poll chạy đủ 10 việc ở Bước 3; supervisor-heartbeat.json cập nhật, gap >600s catch-up, version/usage và hồi WS có giới hạn 60s, hook disabled được dry-run rồi bật lại, tin chờ chỉ wake worker đúng một lần kèm message_id.
[ ] Tin trong 2_processing/ quá 240s hoặc hết lease được watcher xử lý trước, supervisor chỉ chạy recover-scan một lần làm backstop rồi báo nếu vẫn kẹt; patch chờ trong patches/inbox >10 phút chưa có journal được báo owner.
[ ] Cleanup chỉ dọn 3_responded/4_failed quá 7 ngày và runner chết quá 24 giờ; giữ 0_exception/1_pending/2_processing và held dưới 24 giờ. Exception chỉ báo khi danh sách thay đổi. Lượt khỏe im lặng, lỗi không tự sửa được hoặc sự cố đã khắc phục mới báo chat chính.
[ ] giam-sat-relay-refresh gọi đúng action refreshRelayStatus của space "Giám sát Relay"; chạy thử và ghi thời điểm dữ liệu worker/runner, tin nhắn, lịch sử, hệ thống đã làm tươi. Task refresh không xử lý tin hoặc sửa lỗi, hook watcher 10s vẫn hoạt động riêng.
[ ] Held payload <30 phút chỉ retry nguyên văn worker đã lưu khi claim còn hợp lệ; 30 phút–24 giờ giữ yên; >24 giờ xóa held và báo sự cố, giữ hồ sơ inbox theo retention. Supervisor không tạo kết quả hay khôi phục/claim lại tin hộ worker. Lượt khỏe im lặng.
[ ] Patch chỉ áp khi owner cho phép và chữ ký Ed25519 hợp lệ; seq <=7 bị từ chối; snapshot/rollback và chống dùng lại nonce/seq đạt.
[ ] Test burst chat thuần và từng action tạo tài nguyên theo instruction; luật nhóm tối đa một @Tên, cấm @all, history chỉ là ngữ cảnh; safety_check_failed và out_of_scope đúng contract.
[ ] Owner gửi một tin thật từ dashboard: 1_pending -> 2_processing -> 3_responded đúng một lần, một kết quả, có message_id và thời điểm claim/submit làm bằng chứng.
[ ] Đã chạy test phù hợp trong repo và bổ sung test cho phần điều chỉnh; đối chiếu các nhóm self-test, pipeline, busy-phantom, ping-status, wait-heartbeat theo cách chạy thực tế trong repo.
[ ] Sau khi đạt checklist, bật listener, 5 hook và cả hai scheduled task; xác nhận enabled/Asia/Saigon/next run cho từng task. Kiểm tra liveness khi đóng chat web bằng một tin thử do owner gửi, ghi thời điểm claim thực tế.

Báo cáo gồm việc đã làm, từng mục PASS/FAIL kèm bằng chứng, state/version/seq/snapshot và hook đang bật, ID/enabled/múi giờ/next run của cả hai task, cùng điểm cần owner xác nhận. Chỗ chưa rõ hỏi owner, không tự bịa.`;
}
