# Changelog

## [Unreleased] - Hiển thị đúng mô tả (description) trên thẻ dự án Tool Studio

- Cập nhật `StudioView` (`dashboard/src/components/views/StudioView.tsx`): hiển thị `proj.description` cho `snippetText` trên thẻ dự án ở trang Tool Studio thay vì ưu tiên `summary.topic` (kịch bản).

## [Unreleased] - Sửa nghẽn polling khi Gen Canvas và đối soát kết quả chat GPT đến muộn

- Bổ sung chế độ `async: true` trả `202 Accepted` ngay kèm `job_id` trong `POST /api/tools/projects/:id/generate` (`server/src/tools.ts`), thêm `startToolMediaAsync` (`dashboard/src/lib/api.ts`) và `runAsyncTrackedGeneration` (`dashboard/src/components/views/CinemaFlowCanvas.tsx`) cho gen ảnh và video trên Canvas để không giữ kết nối SSE dài khi upload tham chiếu lớn sang Muse4AI và không làm nghẽn vòng poll `fetchToolProjectJobs`.
- Bổ sung `reply_message_id` trong `POST /api/openai/chat` (`server/src/openai.ts`): không hủy request upstream khi kết nối SSE phía trình duyệt rớt giữa chừng nếu đã gắn `reply_message_id`, ràng buộc đúng `agent_ref` và gộp các lượt gửi trùng đang chạy/đã hoàn tất, tự lưu kết quả hoàn tất hoặc lỗi cuối cùng vào `relay_openai_messages`; thêm `GET /api/openai-messages/:id` (`server/src/ownerApi.ts`), `fetchOpenAIMessageById` (`dashboard/src/lib/api.ts`) và `reconcileLateOpenAiReply` (`dashboard/src/components/studio/openaiChatReconcile.ts`) trong `ConversationRoom.tsx` để đối soát theo đúng ID tin nhắn tới trạng thái cuối (`done`/`failed`), không ghi nhãn `failed` giả khi tin còn `pending` hoặc nằm ngoài trang 20 tin mới nhất.
- Bổ sung kiểm thử hồi quy `server/tests/canvas-gen-chat-upstream.test.mts`.

## [Unreleased] - Tự lưu Canvas mỗi 60 giây và dùng thumbnail nén cho preview

- Bổ sung `createCanvasAutosaveScheduler` (`dashboard/src/components/studio/canvasAutosave.ts`, chu kỳ `60_000` ms) và nối vào `CinemaFlowCanvas.tsx`: chỉ tự lưu khi có thay đổi chưa lưu (`dirty`), không reset nhịp 60 giây khi chỉnh sửa liên tục, không gửi chồng request khi lần lưu trước còn chạy, giữ trạng thái `dirty` nếu phát sinh chỉnh sửa trong lúc đang lưu, bỏ lưu ngay ở `handleAutoArrange` để gộp vào nhịp 60 giây, giữ đúng `project.id` khi đổi Canvas và giữ nguyên lưu thủ công.
- Cập nhật `TimelinePreviewNodeCard.tsx` dùng `getResourceThumbUrl(activeImagePath, "card")`; cập nhật `getResourceThumbUrl` (`dashboard/src/lib/api.ts`) và `GET /api/m4a/direct/:agent/assets/:asset` (`server/src/muse4ai/direct.ts`) hỗ trợ `?thumb=card|preview` (WebP nén `<= 480 px` cho `card`, giữ `Cache-Control` 7 ngày) cho cả `gw://` và `m4a://`, trong khi tải xuống và gửi ảnh tham chiếu vẫn dùng tệp gốc.
- Bổ sung kiểm thử `server/tests/canvas-autosave-thumbnail.test.mts`.

## [Unreleased] - Hiển thị avatar Muse4AI trên màn Agent và khung chat

- Bổ sung fallback `avatar` từ `listMuse4aiEmployees` trong `GET /api/muse4ai/accounts` (`server/src/muse4ai/settings.ts`) khi Desktop Mirror không có hoặc chưa trả về `avatar` cho tài khoản đã gắn nhân viên.
- Tách component dùng chung `Muse4aiAvatar` và `resolveM4aAvatarUrl` (`dashboard/src/components/common/Muse4aiAvatar.tsx`), hỗ trợ đầy đủ `avatar` từ `0` đến `7` (`/m4a-avatars/a{0..7}.png`) và fallback chữ cái đầu/icon khi thiếu dữ liệu.
- Sửa `Muse4aiAccountsView` (`dashboard/src/components/views/Muse4aiViews.tsx`) truyền `avatar={emp.avatar}` cho danh sách nhân viên và fallback `employeeAvatarById` cho tài khoản; thêm `Muse4aiAvatar` vào tiêu đề và bong bóng trả lời của `Muse4aiDirectView`, `MessageBubble` (`dashboard/src/components/chat/MessageBubble.tsx`) và `ConversationRoom` (`dashboard/src/components/views/ConversationRoom.tsx`).
- Bổ sung kiểm thử `server/tests/avatar-agent-chat.test.mts`.

## [Unreleased] - Hiển thị hạn mức tuần còn lại trên màn Agent

- Cập nhật cột hạn mức tuần trên màn Agent (`dashboard/src/components/views/Muse4aiViews.tsx`): tính phần trăm còn lại (`100 - weekly_used_percent`, giữ `null` khi thiếu hoặc `NaN`), đồng bộ thanh `<progress>`, nhãn hiển thị và `aria-label` sang `Quota tuần còn lại` (vi) / `Weekly quota remaining` (en) cho thống nhất với hạn mức bổ sung.

## [Unreleased] - Nâng cấp REST API tương thích OpenAI (hội thoại nhiều lượt, ảnh và video qua Muse4AI)

- Bổ sung bảng `relay_openai_conversations`, `relay_openai_media_jobs`, `relay_openai_assets`, `relay_openai_idempotency` trong `server/src/db/schema.ts`, dọn lock hội thoại treo khi khởi động trong `server/src/db.ts`, và cộng dồn tải job video OpenAI đang chạy vào `getActiveProductionLoadMap` (`server/src/productionQuota.ts`).
- Nâng cấp `POST /v1/chat/completions` (`server/src/muse4ai/openaiCompat.ts`, `server/src/gateway.ts`): trả về handle `conversation_id` mờ trong cả JSON và SSE, cho phép gửi lại `conversation_id` để nối tiếp đúng hội thoại/account trên Muse4AI (chỉ gửi lượt user mới), giữ khóa chống đụng độ lượt đang chạy (`409 conversation_busy`), kiểm tra khớp `model` (`400 conversation_model_mismatch`), cách ly theo Relay API key (`404 conversation_not_found`), và phân biệt `conversation_id` trong fingerprint `Idempotency-Key`.
- Bổ sung `POST /v1/images/generations`, `POST /v1/videos`, `GET /v1/videos/{id}`, `GET /v1/videos/{id}/content`, và `GET /v1/assets/{id}/content` (`server/src/muse4ai/openaiMedia.ts`, `server/src/gateway.ts`): áp dụng chính sách phân bổ production (`reserveM4aProduction` trong `server/src/muse4ai/production.ts`) cho media kể cả `n > 1` (rải candidate), giới hạn tải, retry/failover khi lỗi upstream (giữ reservation trong suốt lượt retry, không tạo job mới khi poll video lỗi tạm thời, gộp poll đồng thời và kiểm tra chặt `account`/`kind`/MIME), URL tải ảnh ký HMAC hết hạn sau 60 phút, và kiểm tra quyền sở hữu theo API key.
- Bổ sung tài liệu API chi tiết tại `docs/openai-api.md`, cập nhật `MUSE4AI_OPENAPI_DOCUMENT` (`server/src/muse4ai/openaiCompat.ts`), liên kết và ví dụ trong `README.md`; bổ sung bộ kiểm thử HTTP `scripts/openai-m4a-tests.mts`.

## [Unreleased] - Hiển thị trực tiếp trạng thái Muse4AI trên Canvas

- Bổ sung `resolveCanvasJobStatusText` trong `dashboard/src/components/studio/canvasJobProgress.ts` và cập nhật `CanvasJobPlaceholderCard` (`dashboard/src/components/studio/CanvasJobProgressList.tsx`): hiển thị trực tiếp trạng thái Muse4AI (`preparing`, `generating`, `downloading`, …) làm nhãn tiến độ duy nhất khi có phản hồi M4A, dùng trạng thái hàng đợi Relay (`Đang chờ`) trước khi có `m4a_job_id`, và bỏ nhãn chung `Đang chạy` khỏi thẻ tiến độ Canvas.
- Cập nhật kiểm thử DOM trong `server/tests/studio-job-progress.test.mts`.

## [Unreleased] - Cập nhật 6 status/14 state M4A trên Canvas và typing/cancel/resubmit trong chat Tool Studio

- Mở rộng `Muse4aiJob` (`server/src/muse4ai/client.ts`) với đủ 14 `state` M4A và hàm `resolveMuse4aiJobStatus` ánh xạ về 6 `status` (`queued`, `running`, `needs_review`, `succeeded`, `failed`, `cancelled`); cập nhật `runM4aProduction` (`server/src/muse4ai/production.ts`) để phát `onStatusChange` mỗi khi `state` hoặc `status` đổi.
- Cập nhật `GenerationJobMeta` và `handleProjectGenerate` trong `server/src/tools.ts` để lưu và phát SSE `slot_status` kèm `state` và phát `emitToolProjectUpdated` ngay khi khởi tạo job; mở rộng `POST /api/tools/projects/:id/jobs/:jobId/slots/:index/cancel` cho phép hủy cả slot `queued` và `running` bên cạnh `needs_review` (trả `409 slot_not_cancelable` nếu đã kết thúc).
- Cập nhật `dashboard/src/types.ts`, `dashboard/src/lib/api.ts`, `dashboard/src/lib/i18n.ts`, `canvasJobProgress.ts`, `CanvasJobPlaceholderCard` (`CanvasJobProgressList.tsx`) và `CinemaFlowCanvas.tsx` để ánh xạ đủ 14 `state` về 6 `status`, hiển thị chi tiết `state`, và cho phép hủy job trên Muse4AI khi đang `queued`, `running` hoặc `needs_review`.
- Nối `active_jobs` và `subscribeToolProjectEvents` vào `ConversationRoom.tsx` cho mọi cuộc hội thoại gắn `production_project_id`: hiển thị typing của đúng agent nhận job khi `queued`/`running`, dừng typing khi `needs_review` hoặc kết thúc, cập nhật trạng thái theo bảng ánh xạ, và hỗ trợ nút Hủy (`queued`/`running`/`needs_review`) hoặc Gửi lại (`needs_review`).
- Bổ sung kiểm thử trong `server/tests/canvas-job-progress.test.mts` và `server/tests/studio-job-progress.test.mts`.
- Hoàn thiện nghiệm thu Studio và các bổ sung:
  - Sửa `ConversationRoom.tsx` để giữ trạng thái và nút Hủy/Gửi lại ngay cả khi đã có typing bubble cùng `message_id`, đồng thời kiểm tra `activeProdIdRef` tránh race khi chuyển project.
  - Bổ sung phím `Delete` xóa nhanh phương án đang preview trong `CinemaFlowCanvas.tsx` (bỏ qua khi đang gõ trong input/textarea/select/contentEditable hoặc khi node bị khóa), và cho phép đổi tên trực tiếp node tài sản (`asset_i`) bên cạnh node nhân vật.
  - Sửa treo progress ảnh x4 (`0/1 xong…`) bằng cách xóa `frameTotalMap`/`frameCompletedMap` và `videoTotalMap`/`videoCompletedMap` khi SSE `onDone` kết thúc và tính `readyCount` đúng cho node Ingredients (`ingredientImages.length`).
  - Thêm nút khóa/mở khóa node ảnh và video (`locked` trên `CinemaFlowFrameState`/`CinemaFlowVideoState`, `UnlockIcon` trong `Icons.tsx`), chặn xóa/tạo thêm trên UI và trả `409 node_locked` trên server (`handleProjectGenerate`, `handleGenerateLlmNodeImage`) trong khi vẫn cho phép preview, làm tham chiếu và nhận kết quả từ job đã phát trước khi khóa.
  - Bổ sung đồng bộ realtime cho `CinemaFlowCanvas.tsx` qua `subscribeToolProjectEvents` (hỗ trợ `onReconnect` kể cả khi lần kết nối SSE đầu tiên lỗi, gộp request tránh đua khi cập nhật liên tiếp, cập nhật thêm/sửa/xóa `assets`, `scenes`, `edges`, `characters` từ Desk CLI mà vẫn giữ nguyên chỉnh sửa và thao tác bỏ chọn chưa lưu trên Canvas trong `mergeRefreshedProjectMedia`); bổ sung kiểm thử `server/tests/desk-canvas-realtime.test.mts`.

## [Unreleased] - Modal preview luôn có nút Xóa, xóa ảnh giữa batch và badge phụ thuộc một hàng

- Bổ sung nút Xóa (`handleDeletePreviewMedia` + `removeImageFromAsset` / `removeImageFromFrame` trong `canvasAssets.ts`) cho `previewMedia` ảnh trong `CinemaFlowCanvas.tsx`: xóa ảnh tài sản khỏi cả `selected` và `candidates` nếu trùng, với Start/End ngoài Ingredients chỉ xóa ảnh đang xem mà giữ các phương án khác và job đang chạy; phạm vi hóa dấu xóa theo node (`deleted_node_paths` / `deletedNodePathsRef`), remap theo chỉ số mới qua `remapDeletedNodePathsAfterAssetDelete` và truyền `deleted_asset_ids` (`deletedAssetIdsRef`) để `preserveStaleAssetsAndCharacters` (`server/src/tools.ts`) hợp nhất theo định danh ổn định, không chèn lại node tài sản đã xóa (đầu, giữa, cuối, duy nhất) và vẫn giữ toàn bộ tài sản thêm đồng thời từ server dù cùng hay khác chiều dài danh sách.
- Nối `resolveScopedAssetsForTarget` vào node ảnh (`start_i`/`end_i`) và `video_i` để hiển thị tài sản kế thừa từ `branch_i`/`root`, gộp phụ thuộc (node trước, nhân vật, tài sản) thành một hàng badge (`buildNodeDependencyBadges` trong `canvasAssets.ts`, `.cf-dep-row` / `.cf-dep-badge` trong `CinemaFlowCanvas.css`) theo màu node nguồn (`S*_IMAGES` xanh dương, `S*_END` tím, `S*_VIDEO` vàng cam, nhân vật hồng, tài sản xanh ngọc) có khử trùng, và tăng độ đậm viền node.

## [Unreleased] - Gộp một lưới ảnh cho node Ingredients và giữ thứ tự slot khi hoàn tất

- Gộp hai tab Phương án và Ảnh đã chọn trong node Ingredients (`dashboard/src/components/views/CinemaFlowCanvas.tsx`, `dashboard/src/lib/studioTools.ts`) thành một lưới `CanvasCandidateGrid` duy nhất: hợp nhất và khử trùng `candidates`, `selectedImages` và `selected` khi mở project cũ, cho phép giữ tạm trên 5 ảnh (như gen x10) để người dùng tự xóa trong khi vẫn giữ giới hạn tối đa 5 ảnh khi tạo video và hiển thị cảnh báo vượt mức.
- Sửa lỗi đổi vị trí ảnh khi lượt gen hoàn tất (kể cả khi kết quả về lệch thứ tự): thêm `reorderBatchCandidatesBySlot` trong `finalizeGenerationJobTx` (`server/src/tools.ts`) và `mergeRefsInBatchSlotOrder` + sắp theo `index` trong `extractRefsFromGenerationJob` (`CinemaFlowCanvas.tsx`).

## [Unreleased] - Hiển thị tiến độ từng job ảnh/video trong Canvas và xử lý needs_review

- Bổ sung `resubmitMuse4aiJob` trong `server/src/muse4ai/client.ts` và các tùy chọn `onStatusChange`, `waitWhileNeedsReview`, `cancelRemoteOnAbort` trong `runM4aProduction` (`server/src/muse4ai/production.ts`) để theo dõi trạng thái từng slot M4A (`queued`, `running`, `needs_review`, `succeeded`, `failed`, `cancelled`) và dừng tạm ở `needs_review` mà không hủy job M4A khi người dùng hủy theo dõi cục bộ.
- Mở rộng `GenerationJobMeta` và `handleProjectGenerate` trong `server/src/tools.ts`, bổ sung các endpoint `POST /api/tools/projects/:id/jobs/:jobId/slots/:index/stop-tracking` (hủy theo dõi cục bộ, bỏ qua kết quả đến muộn ở `mergeGenerationResultTx` / `finalizeGenerationJobTx` và giữ các slot còn lại tiếp tục), `/resubmit` (gọi `POST /v1/jobs/{id}/resubmit` trên cùng job ID, đưa về `queued`), và `/cancel` (gọi `POST /v1/jobs/{id}/cancel` khi ở `needs_review`), kèm kiểm tra quyền sở hữu project/job/account và giữ nguyên trạng thái khi M4A báo lỗi.
- Thêm `dashboard/src/components/studio/canvasJobProgress.ts`, `CanvasJobPlaceholderCard` (`CanvasJobProgressList.tsx`), cập nhật `dashboard/src/types.ts`, `dashboard/src/lib/api.ts`, `dashboard/src/lib/i18n.ts` và `CinemaFlowCanvas.tsx` (+ `CinemaFlowCanvas.css`) để hiển thị ngay các khung chờ cùng kích thước thẻ kết quả (gồm 3 khung khi gen x3), thay thế đúng vị trí khi kết quả về lệch thứ tự, đặt nhóm mới phía trên kết quả cũ, giữ Cancel cục bộ trước `needs_review` (kèm khôi phục khung nếu gặp race `409 slot_needs_review`) và Resubmit/Cancel qua REST M4A khi ở `needs_review`.
- Bổ sung kiểm thử `server/tests/canvas-job-progress.test.mts`.

## [Unreleased] - Sửa tiến độ ảo khi xóa phương án, hồi sinh phương án đã xóa và nối Asset Node vào kịch bản Canvas

- Sửa xóa phương án ảnh/video trên Canvas (`CinemaFlowCanvas.tsx` `handleDeleteCandidate`, `handleDeleteVideoCandidate`, `pollActiveJobs`): khi xóa hết phương án trong lúc không có job chạy thì reset `isGenerating`/`isRendering` về `false` và xóa `frameTotalMap`/`frameCompletedMap`/`videoTotalMap`/`videoCompletedMap`, tránh hiện `0/1 xong` hoặc spinner giả.
- Sửa lỗi phương án đã xóa hồi sinh sau reload/poll (`server/src/tools.ts` `updateProjectTx`): khi nhận `deleted_candidate_paths`, lọc bỏ các đường dẫn đã xóa khỏi `relay_tool_generation_jobs.results_json` bên cạnh `state_json`.
- Khôi phục kéo nối `asset_k -> branch_i` (node kịch bản) và `asset_k -> root` trên Canvas (`CinemaFlowCanvas.tsx`, `CinemaFlowLlmCanvas.tsx` `sanitizeEdges`): giữ cạnh qua lưu/tải lại để mọi node ảnh/video thuộc scene được nối (`start_i`, `end_i`, `video_i`) đều nhận ảnh tài sản làm tham chiếu.
- Bổ sung kiểm thử `server/tests/canvas-candidates-asset-edges.test.mts`.

## [Unreleased] - Hỗ trợ Desk Asset Node độc lập trên Studio/Gateway

- Bổ sung `supports_asset_nodes: true` trong `GET /api/desk/v1/capabilities` (`server/src/deskAuth.ts`) và mở rộng `ASSET_KINDS` / `CinemaFlowAssetKind` hỗ trợ thêm `background` và `character` bên cạnh `prop`, `product`, `setting`, `other`.
- Thêm CRUD `GET/POST /api/desk/v1/projects/:id/asset-nodes` và `PATCH/DELETE /api/desk/v1/projects/:id/asset-nodes/:nodeId` (`server/src/deskStudio.ts`, `server/src/tools.ts`): hỗ trợ tạo node từ `asset_id` hoặc `prompt`, gắn vào `scene_ids` (đồng bộ `referenceAssetIds` và `imageEdges`, kiểm tra `max_reference_assets`, `scene_not_found`, `asset_not_found`), idempotency khi retry, đổi ảnh, xóa node kèm re-index, và trả về cùng snapshot `asset_nodes`, `scene_references`, `state_revision`.
- Bổ sung kiểm thử `server/tests/desk-asset-nodes.test.mts`.

## [Unreleased] - Sửa đuôi tệp đầu ra Muse4AI và preview đính kèm không đuôi trong chat

- Thêm helper `ensureFilenameExtension` trong `server/src/muse4ai/client.ts`: tự động gắn đuôi tệp từ MIME (`image/webp`, `video/mp4`, v.v.) khi lưu đầu ra Muse4AI thiếu `output.filename` (như `saveDeskM4aOutputs`, `server/src/tools.ts`, `privateChat.ts`, `rooms.ts`) và khi tải tệp tham chiếu lên `POST /v1/references` trong `server/src/muse4ai/production.ts`.
- Trả thêm `mime_type` trong `POST /api/resources/temp-link` (`server/src/resources.ts`, `dashboard/src/lib/api.ts`) và dùng `mimeType` làm fallback phân loại trong `resourceKind`, `resourceLabel`, `previewKindOf`, `ResourceKindIcon`, `ResourceCard`, `MediaLightbox`, `ResourcePreviewBody` để các tệp `gw://` cũ không có đuôi tệp (như project `155821ba` node S05) vẫn hiển thị đúng định dạng và mở được xem trước trong khung chat.
- Bổ sung kiểm thử `server/tests/m4a-extensionless-ref-preview.test.mts`.

## [Unreleased] - Studio: gen tất cả mục tiêu, đồng bộ SHA-1 prompt, WebP & badge mention

- Thêm nút “Gen tất cả mục tiêu” trong nhóm thao tác node gia phả (`dashboard/src/components/views/CinemaFlowCanvas.tsx` + `collectEligibleObjectiveTargets` trong `canvasAssets.ts`) để tạo mục tiêu cho toàn bộ node ảnh/video đủ điều kiện có prompt, chặn phát trùng và giữ giới hạn production.
- Thêm `prompt_sha1` cho bảng `relay_tool_media_objectives` (`server/src/db/schema.ts`, `server/src/tools.ts`) và `mediaObjectiveStore.ts` / `MediaObjective.tsx`: xóa mục tiêu khi SHA-1 của prompt sau `trim()` đổi, giữ nguyên khi chỉ đổi khoảng trắng đầu/cuối, chặn kết quả gen cũ trả về muộn ghi lại, và đối chiếu mục tiêu cũ chưa có hash qua prompt lưu trước khi chỉnh sửa.
- Hỗ trợ preview `.webp` kể cả khi thiếu MIME trong `server/src/resources.ts` (`handleResourceThumb`) và `dashboard/src/components/chat/Composer.tsx`.
- Đồng bộ `bubbleMentionNames` trong `dashboard/src/components/views/ConversationRoom.tsx` để hiển thị badge mention (`@Name`, `@all`) trong tin nhắn đã gửi như v2.
- Bổ sung kiểm thử `server/tests/studio-objectives-chat.test.mts`.

## [Unreleased] - Studio Ingredients tự gen ảnh tuần tự qua từng node

- Tách helper `resolveNextSequentialStep` và `shouldResumeSequentialOnSelect` trong `dashboard/src/components/studio/canvasAssets.ts` và cập nhật `runSequentialPipeline` / `handleSelectCandidate` / `stopSequentialPipeline` trong `dashboard/src/components/views/CinemaFlowCanvas.tsx`: khi chạy tuần tự ở chế độ `ingredients`, mỗi node gen ảnh xong (kể cả khi trả nhiều candidate `x4`) tự động chuyển sang node kế tiếp mà không chờ chốt ảnh, đồng thời tránh phát trùng hoặc ngắt chuỗi khi người dùng chốt ảnh giữa lúc chuỗi đang chạy; giữ nguyên hành vi Start–End Frames và nút Dừng.
- Bổ sung kiểm thử `server/tests/studio-ingredients-sequential.test.mts`.

## [Unreleased] - Ô chú thích tự lưu trên Timeline Embed

- Thêm bảng `relay_timeline_embed_notes`, `relay_timeline_shares`, API cấp short link `/s/<code>` (redirect sang `/embed/timeline?p=<slug>&s=<code>`), API đọc/lưu chú thích (`/api/timeline-embed/note`) và ô nhập chú thích tự lưu trên Timeline Embed.
- Thêm nút `Share Timeline` ngay tại danh sách project Tool Studio (`StudioView`) và sửa nút copy link hoạt động ổn định cả trên HTTP (fallback `execCommand`).
- Bỏ `window.confirm` trên `ProjectDoneButton` trong Canvas để nút đánh dấu Done hoạt động ổn định trong mọi ngữ cảnh trình duyệt/webview.
- Đặt tên tệp tải lẻ trên Timeline Embed theo `<slug>_scene-<số>.mp4` và tệp `.zip` theo `<slug>.zip` gồm 2 thư mục `shots/shot-S<NN>-<idx>.<ext>` và `clips/clip-S<NN>.mp4`.

## [Unreleased] - Tự nhả danh sách khóa project sau 5 phút và cho phép HTTP cho Desktop sync

- Tự động giải phóng bản ghi khóa tài khoản theo project (`relay_project_agent_exclusions`, gồm `failed_content_hashes_json` và `consecutive_blocked`) sau 5 phút kể từ lần ghi nhận lỗi gần nhất (`PROJECT_AGENT_EXCLUSION_TTL_MS`).
- Cho phép `MUSE4AI_DESKTOP_URL` sử dụng cả `http://` và `https://` trong [`resolveDesktopQuotaConfig`](server/src/muse4ai/quotaRefresh.ts) và hiển thị rõ lỗi `muse4ai_quota_desktop_invalid_url` / `muse4ai_quota_desktop_unavailable` trên UI Agents.
- Dùng chung `reference_id` cho các candidate cùng lượt trong Canvas (`referenceCache`) và bật retry backoff khi `POST /v1/references` gặp `429 rate_limited`.

## [Unreleased] - Sửa làm mới quota Desktop và retry ảnh M4A

- Phân biệt `muse4ai_quota_desktop_unconfigured` với `muse4ai_quota_desktop_invalid_url` khi `MUSE4AI_DESKTOP_URL` dùng HTTP hoặc sai định dạng origin HTTPS.
- Phân tích `Retry-After` / `retryAfterS` từ Muse4AI (`429 rate_limited`) và backoff có giới hạn khi gọi API an toàn lặp lại (`GET`, `HEAD`, `POST` kèm `Idempotency-Key`), tránh nhân đôi job.
- Bổ sung chờ slot có giới hạn (`reserveM4aProductionWithWait`) cho nhánh Canvas thủ công và ảnh nhân vật khi worker hợp lệ chỉ đang bận tạm thời (`busyOnly`).

## [Unreleased] - Sửa preview WebP

- Tải ảnh preview của agent bằng phiên xác thực Dashboard và MIME ảnh từ Muse4AI để hiển thị WebP trong gallery.

## [Unreleased] - Preview tài nguyên của agent

- Khôi phục thumbnail, gallery xem ảnh, video và tài liệu trả về trong kênh chat trực tiếp Muse4AI, kèm tải xuống.

## [Unreleased] - Desk qua Muse4AI

- Mở Desk API và cấp credential theo quyền project. Job Desk ảnh và video dùng kết nối Muse4AI của workspace, với cùng quy tắc phân bổ như Canvas.
- Lưu trạng thái từng candidate để tiếp tục theo dõi job Muse4AI sau khi Relay khởi động lại. Job Desk Helper đang dở được đánh dấu gián đoạn.
- Yêu cầu chọn roster Muse4AI cho project cũ còn roster Helper chưa ánh xạ. Công bố khả năng tham chiếu ảnh và hướng dẫn thời lượng trong prompt qua Desk capabilities.

## [Unreleased] - Kế hoạch Desk qua Muse4AI

- Thêm kế hoạch khôi phục API Desk và chuyển thực thi job Desk sang Muse4AI.

## [Unreleased] - Chi tiết thẻ agent Muse4AI

- Thẻ agent có ô theo dõi slot HTTP/UI, thanh token bổ sung, nhãn proxy và đồng hồ từ lần hoạt động cuối. Avatar dùng ảnh gốc Muse4AI khi có chỉ số từ Desktop.
- Nút làm mới quota tất cả gửi từng yêu cầu theo thứ tự và báo số tài khoản đã cập nhật.

## [Unreleased] - Làm mới hạn mức theo tài khoản

- Thêm nút đọc lại hạn mức trên thẻ và bảng agent Muse4AI, với phản hồi riêng từng tài khoản. Hiển thị ngày đặt lại của tuần.

## [Unreleased] - Hạn mức và proxy Muse4AI

- Relay có thể đọc lại hạn mức theo từng tài khoản qua quyền đồng bộ Desktop. Lịch chờ một giờ tính từ hoạt động hoặc lần đọc gần nhất và chỉ đọc một tài khoản mỗi lượt.
- Kiểm tra proxy ngay khi thêm qua Relay. Chỉ báo thêm thành công khi Muse4AI xác nhận kết nối.
- Kiểm tra đúng proxy được chỉ định trước khi thêm tài khoản Muse4AI nếu proxy chưa được xác nhận khỏe.

## [Unreleased] - Ảnh dự phòng trong Preview Timeline

- Player trong node Preview Timeline hiển thị ảnh đã chốt khi cảnh chưa có video, giữ thời lượng cảnh và để trống khi chưa chốt ảnh.

## [Unreleased] - Timeline embed tràn chiều rộng

- Mở rộng player và timeline theo toàn bộ chiều rộng cửa sổ hoặc iframe ở chế độ xem mặc định. Timeline nhiều cảnh cuộn ngang ngay ở mức 1×.

## [Unreleased] - Toàn màn hình và zoom Timeline embed

- Mở trang Timeline embed ở chế độ toàn màn hình, phóng timeline từ 1× đến 16× và cuộn ngang bằng chuột, trackpad hoặc thanh điều hướng.

## [Unreleased] - Điều khiển và tải video trên Timeline embed

- Trang Timeline embed có thanh tua lớn với vạch thời gian, phân cảnh, waveform âm thanh khi trình duyệt đọc được, phím Space và tải từng cảnh hoặc toàn bộ cảnh sẵn sàng dưới dạng ZIP.

## [Unreleased] - Share Preview Timeline

- Tạo link embed có hạn cho các clip nối vào Timeline trong Canvas. Trang embed mở trực tiếp chỉ với player và thanh timeline kéo tua.

## [Unreleased] - Tải video lên Canvas thủ công

- Cho phép tải tệp MP4, WebM hoặc MOV vào node video và lưu tệp làm video đã chọn của cảnh.

## [Unreleased] - Chat dự án trong Canvas

- Ghi một tin giao việc vào chat dự án cho mỗi yêu cầu tạo ảnh, tạo video hoặc hỏi mục tiêu node. Các phương án của cùng một yêu cầu tạo ảnh hoặc video dùng chung tin giao việc.
- Khôi phục thanh bên phải trên Canvas để mở và dùng chat dự án trong lúc chỉnh sửa.

## [Unreleased] - Reply và khung soạn chat nhóm

- Reply tự gửi đến Muse đã trả lời và gộp các Muse được mention trong nội dung. Máy chủ xác minh tin được trích thuộc đúng nhóm.
- Hiển thị tag mention trên một hàng cuộn ngang, giữ nút đính kèm bên trái và đặt trạng thái typing sau tin gửi.

## [Unreleased] - Canvas và hàng đợi chat Muse4AI

- Phát job ảnh, video và mục tiêu node từ Canvas qua tài khoản Muse4AI thuộc project. Kết quả ảnh/video được lưu vào Gateway và cập nhật node qua luồng kết quả hiện tại.
- Mở chat Muse4AI trong project Canvas và xếp hàng nhiều tin liên tiếp trong kênh trực tiếp. Migration thay unique index giới hạn một tin chờ bằng index tra hàng đợi theo kênh.
- Gỡ menu Cài đặt khỏi sidebar, ẩn phần tên miền trong nhãn tên Muse và thay giường tầng trong Agent Office bằng khu vực làm việc chung.

## [Unreleased] - Commit trong menu tray Ubuntu

- Hiển thị sáu ký tự đầu của commit và thời điểm commit đến giây theo giờ Việt Nam, lấy từ cùng thông tin build với Dashboard.

## [Unreleased] - Tạo ảnh và video trên Canvas Muse4AI

- Báo rõ khi Canvas chưa thể phát job ảnh hoặc video qua Muse4AI. Chặn trước khi cập nhật trạng thái các node để giữ kết quả hiện có và tắt yêu cầu tạo mục tiêu qua cùng luồng.

## [Unreleased] - Phản hồi theo từng agent trong chat nhóm Muse4AI

- Cập nhật khung chat ngay khi Relay lưu phản hồi hoặc lỗi của từng agent qua thông báo SSE. Dashboard tiếp tục làm mới định kỳ khi kết nối SSE bị gián đoạn.

## [Unreleased] - Đồng bộ màn Agent với đặc tả OpenAPI Muse4AI

- Bổ sung đầy đủ các trường `PATCH /v1/accounts/{ref}` trên màn Agent (`exec_mode`, `ui_max_concurrent` 1–5, `max_concurrent` 1–20, thay thế `cookies`, `force` khi đổi proxy lúc bận) và hiển thị cảnh báo `execution.http_state` (`degraded`/`down`).
- Bổ sung API Relay (`/api/muse4ai/employees*`) và giao diện quản lý nhân viên Muse4AI (`GET/POST/PATCH/DELETE /v1/employees`, gắn/đổi/gỡ tài khoản `/account`, sao lưu `/sync`) ngay trong màn Agent.

## [Unreleased] - Chọn Muse4AI hoặc Muse2API khi đăng nhập

- Thêm lựa chọn API theo phiên đăng nhập và màn chat văn bản Muse2API dành cho chủ workspace.
- Đọc địa chỉ và khóa Muse4AI, Muse2API từ môi trường máy chủ. Bỏ nhập và lưu endpoint, API key Muse4AI từ Dashboard.

## [Unreleased] - Quản lý tài khoản Muse4AI và Proxy trên Dashboard

- Bổ sung API Relay và giao diện Dashboard cho phép quản trị viên thêm (trình duyệt/cookie), sửa, xóa tài khoản Muse4AI; chọn proxy cụ thể, ngẫu nhiên hoặc Direct; bảo toàn proxy hiện tại khi sửa các trường khác.
- Bổ sung quản lý Proxy (thêm, sửa, xóa, kiểm tra kết nối và hiển thị trạng thái `healthy`/`failed` kể cả khi HTTP 200) trên Dashboard, giữ nguyên ba công tắc định tuyến Chat, Ảnh, Video và che thông tin xác thực.

## [Unreleased] - Tài liệu tham chiếu Muse4AI

- AGENTS.md yêu cầu đọc tài liệu Muse4AI theo phạm vi công việc và đối chiếu hợp đồng API với phiên bản đang dùng.

## [Unreleased] - Quy tắc làm việc Relay v3

- Viết lại AGENTS.md, quy định mỗi thành viên phải đọc và xác nhận bộ Agency global theo vai trò khi chủ dự án gọi team. Gộp các quy tắc bảo mật còn áp dụng vào cùng tệp.

## [Unreleased] - Gộp tài liệu Relay v3

- Dùng một README tại thư mục gốc cho cài đặt, kết nối Muse4AI và API. Xóa tài liệu v2/rollback, các bản hướng dẫn trùng và tham chiếu tới chúng trong hướng dẫn helper và bài kiểm thử. Các đường dẫn ghi bằng mã trong các mục cũ là dấu vết lịch sử.

## [Unreleased] - Chế độ chat, phòng Muse và Office 3D

- Khôi phục vòng hạn mức trên sidebar và Office 3D, hiển thị tài khoản M4A cùng lối mở chat trực tiếp từ văn phòng.
- Cho phép quản trị viên bật hoặc tắt Chat, Ảnh và Video theo tài khoản. Khung soạn trực tiếp hiển thị các chế độ được bật và do M4A hỗ trợ. Tệp tải lên đi qua bộ nhớ tạm của Relay.
- Dự án chat dùng danh sách M4A hiện tại và có thể lưu danh sách riêng. Phòng Muse hỗ trợ thêm thành viên M4A và giữ lại lịch sử khi chuyển phòng cũ sang M4A.
- Migration SQLite thêm cấu hình chế độ, danh sách tài khoản dự án và thành viên phòng, đồng thời đánh dấu loại lượt trực tiếp. Sao lưu SQLite trước khi khởi động bản mới.

## [Unreleased] - Thư viện KOC, Tool Studio và chat trực tiếp M4A

- Thư viện KOC hiện tối đa hai ảnh trên thẻ. Ô Xem thêm mở thư viện đầy đủ có nút tải ảnh và hỗ trợ kéo thả. Sidebar chuyển hash và ngày giờ commit theo giờ Việt Nam xuống chân thanh điều hướng.
- API Keys tải và quản lý được khóa Desk cũ khi relay-helper tắt. Tạo khóa Desk mới cần bật relay-helper.
- Tool Studio lấy danh sách tài khoản M4A cho dự án mới và dự án hiện có. Migration SQLite thêm trường lưu lựa chọn M4A và dọn tham chiếu phân công cũ trong chế độ M4A. Sao lưu DB trước khi khởi động phiên bản mới.
- Chat trực tiếp dùng lại bố cục hội thoại của relay-helper. Tệp đính kèm đi qua bộ nhớ tạm của Relay đến M4A.
- Xóa tài liệu lịch sử và phần ghi chép hành vi. Muse Handbook giữ quy tắc kỹ thuật và bảo mật.

## [Unreleased] - Thanh điều khiển trang Agents

- Dùng chung Thẻ/Bảng, tìm kiếm và làm mới cho danh sách agent. Bỏ trạng thái trống của danh sách cũ khi trang đang hiển thị tài khoản M4A.

## [Unreleased] - Bố cục Agents và ô soạn tin Muse4AI

- Dùng lại Composer của Relay với tab Chat mặc định, đính kèm M4A và giữ nội dung soạn khi gửi thất bại. Danh sách M4A dùng lại kiểu thẻ và bảng của màn Agents.

## [Unreleased] - Giao diện Agent và kênh trực tiếp Muse4AI

- Dàn danh sách agent thành các hàng có trạng thái, thanh quota và nút nhắn tin. Cập nhật kênh trực tiếp với lịch sử cuộn riêng, ô soạn tin cố định và nút đính kèm gọn hơn.

## [Unreleased] - Danh sách tài khoản M4A và Tool Studio

- Mở danh sách tài khoản Muse4AI sau khi lưu kết nối. Khôi phục mục Tool Studio để mở và chỉnh sửa dự án, kèm trạng thái phát job đang tạm khóa.

## [Unreleased] - Bố cục cài đặt Muse4AI

- Hiển thị form kết nối Muse4AI trong Dashboard sau đăng nhập, giữ sidebar và menu trên điện thoại. Các mục quản lý độc lập vẫn truy cập được trước khi lưu kết nối.

## [Unreleased] - Dashboard kết nối trực tiếp Muse4AI

- Thêm màn thiết lập endpoint và API key Muse4AI sau đăng nhập. Relay lưu key mã hóa phía server và xác minh quyền Staff trước khi kết nối. Danh sách tài khoản lấy ID, trạng thái, quota và khả năng thực thi trực tiếp từ Muse4AI.
- Mỗi kênh chat trực tiếp gắn với một hội thoại Muse4AI theo ID tài khoản. Relay lưu timeline và quyền truy cập file. Muse4AI giữ nội dung file và tài nguyên tham chiếu.
- API Keys dùng REST Muse4AI cho danh sách model và chat theo định dạng OpenAI. OpenAI Agent, Agent tạo ảnh, KOC và quản lý người dùng vẫn có luồng riêng.
- Tắt mặc định HTTP, WebSocket và tác vụ nền của relay-helper. Studio production cần Muse4AI hỗ trợ đủ hợp đồng phân bổ. Các bảng lịch sử v2 được giữ. Các bảng SQLite mới được thêm khi khởi động.

## [Unreleased] - Relay v3 qua Muse4AI cho chat Dashboard

- Thêm kết nối REST Muse4AI phía server cho chat riêng và phòng chung đủ điều kiện. Chat lưu job, ánh xạ hội thoại và khóa gửi lại trong SQLite. Phòng chung lưu mốc giao riêng theo agent, gửi phần lịch sử chưa giao khi có mention và giữ timeline v2 để tra cứu.
- Migration bổ sung bảng và view qua `initSchema`. Ở giai đoạn này, hai luồng dùng các cờ cấu hình riêng. Dashboard v3 hiện cấu hình kết nối từ Cài đặt. Tool Studio và các luồng production tiếp tục chạy qua helper cho đến khi REST Muse4AI hỗ trợ tham số video và chính sách phân bổ của Relay.

## [Unreleased] - Sửa gen tuần tự, loại agent fail theo lượt & nội dung, resize Timeline Preview và segment trống

- **Gen tuần tự (`dashboard/src/components/studio/canvasAssets.ts`, `CinemaFlowCanvas.tsx`):** Bổ sung `shouldSkipSequentialFrame` để `runSequentialPipeline` và `autoReuse` bỏ qua các node đã có ảnh chốt, có candidate hợp lệ chưa chốt, hoặc đang gen dở, tránh gen đè khi chốt lại node trước đó.
- **Loại agent fail (`server/src/db/schema.ts`, `server/src/productionQuota.ts`, `server/src/tools.ts`, `server/src/cinemaManager.ts`):** Thêm bảng `relay_project_agent_exclusions` (kèm cột `last_failed_at_ms`, khởi tạo idempotent trong `initSchema`); khi agent trả `failed`/`timeout` với bất kỳ lý do nào, loại agent đó khỏi mọi retry của cùng nội dung (`contentHash` chuẩn hóa tập ref không phân biệt thứ tự, không giới hạn 64 hash) và khỏi lượt cấp phát kế tiếp trong cùng project (`consecutive_blocked = 1`), chỉ tiêu thụ lượt chặn khi thực sự cấp được việc (không tiêu thụ khi polling rỗng) và bỏ qua success đến muộn của job phát trước lần fail mới nhất.
- **Resize Timeline & Segment trống (`dashboard/src/types.ts`, `dashboard/src/lib/timelinePreview.ts`, `TimelinePreviewNodeCard.tsx`, `CinemaFlowCanvas.tsx`, `CinemaFlowLlmCanvas.tsx`, `CinemaFlowCanvas.css`):** Thêm tay nắm resize `.cf-timeline-resize-handle` lưu `timelinePreview.width` (`[300, 960]`, chia theo `transform.zoom`, không kéo di chuyển node); `buildTimelineSegments` giữ slot trống (`isGap: true`) theo thời lượng kế hoạch/mặc định cho mọi scene nối vào timeline, dọn `<video>` khỏi player khi scrub vào vùng trống và phát/tua mượt qua hai phía.
- **Kiểm thử & DB:** Thêm `server/tests/phase2-sequential-retry-timeline.test.mts` (bao gồm ca 1 agent/polling rỗng, 2 job song song success đến muộn, >64 hash, 2 agent cùng fail đồng thời & B bị loại trùng nội dung không có fallback cho A, nâng cấp từ DB thật tạo bởi `main` `f6dea66` + giữ dữ liệu qua restart), cập nhật `server/tests/desk-video-failover.test.mts`, và QA trình duyệt bằng bundle mock tĩnh (Playwright: resize, zoom, reload giữ width, scrub qua gap, gen tuần tự bỏ qua node đã có candidate/ảnh chốt). Không cần migration tách rời (`CREATE TABLE IF NOT EXISTS` trong `initSchema`); chưa chạm DB production (Backup DB: không áp dụng).

## [Unreleased] - Sửa phân bổ agent không LLM qua scheduler & hỗ trợ Desk tạo ảnh/video theo `target_key` mục tiêu

- **Không ghim `controller_recipient` khi project chạy không có LLM (`server/src/tools.ts`):** `generateMediaObjective` chỉ dùng `controller_recipient` hoặc `openai_agent_id` khi project thực sự ở chế độ có LLM (`orchestrator === "cinema_manager"` và `manager.enabled`), còn lại đi qua `dispatchMediaObjectiveToMuseWorker` -> `reserveMuseRoundRobinTx`.
- **Giữ thứ tự ưu tiên production & random khi hòa (`server/src/tools.ts`):** Bỏ `rrOffset` trong `reserveMuseRoundRobinTx` để khi hòa P1 (free quota), P2 (email ngoài `gmail.com`) và cơ chế phụ, `sortByDispatchPolicy` xét tiếp P3–P5 và chọn ngẫu nhiên ở P6 (`Math.random()`).
- **Desk tạo ảnh/video cho mục tiêu đã có (`server/src/tools.ts`, `server/src/deskAssetStore.ts`, `dashboard/src/types.ts`, `dashboard/src/components/studio/canvasAssets.ts`, `dashboard/src/components/views/CinemaFlowLlmCanvas.tsx`, `dashboard/src/lib/api.ts`):** `POST /api/desk/v1/projects/:id/jobs` (`enqueueDeskStudioJob`) hỗ trợ `target_key` (`asset_<i>`, `<i>:startFrame`, `<i>:endFrame`, `<i>:video`), kiểm tra tương thích `kind`/target, nối kết quả vào `state.assets[i]` hoặc `state.scenes[i]`, gắn định danh ổn định `uid` duy nhất trên `state.assets[i]` (giữ xuyên suốt qua Canvas đọc/lưu và `saveDeskStudioStoryboard`, bỏ hoàn toàn kế thừa theo metadata/index khi thiếu `uid` và khử trùng lặp `uid` đầu vào) để `resolveAssetTargetIndex`, `listAssetJobsChronological` và `deskStudioJobDto` (`target_key` động hoặc `null` kèm `target_missing: true` khi mất đích) truy vết chính xác, từ chối ghi/duyệt nếu `uid` thiếu hoặc đã bị xóa/thay thế, đăng ký output asset (`scene_id` nullable), và hỗ trợ chọn candidate cho `asset` qua `PUT /api/desk/v1/projects/:id/jobs/:jobId/selection`.
- **Kiểm thử & DB:** Thêm `server/tests/dispatch-desk-objective.test.mts`. Không thay đổi schema/dữ liệu DB (Backup DB/Migration: N/A).

## [Unreleased] - Ràng buộc X-Scene-Id và X-Expected-Revision khi gắn asset theo X-Target-Key

- **`server/src/deskResources.ts`:** Khi `POST /api/desk/v1/projects/:id/assets` nhận `X-Target-Key` cho cảnh (`<idx>:startFrame|endFrame`), xác thực `X-Scene-Id` khớp ID cảnh tại `<idx>` (trả `409 scene_target_mismatch` nếu lệch) và hỗ trợ `X-Expected-Revision` (trả `409 revision_conflict` nếu cũ), đồng thời không đưa `X-Expected-Revision` vào `fingerprintPayload` để replay idempotent sau khi đã commit không bị `409 idempotency_conflict`.
- **Kiểm thử & DB:** Thêm test trong `scripts/desk-gateway-tests.mts`. Không tác động schema/dữ liệu DB (Backup DB/Migration: N/A).

## [Unreleased] - Ẩn node END và sửa đường nối IMAGES → VIDEO trên canvas Desk/LLM ở chế độ Ingredients

- **`CinemaFlowLlmCanvas.tsx`:** Khi `isIngredients` là `true` (các project `ingredients` do `muse-desk` hoặc LLM Manager điều phối), ẩn node `END` (`{!isIngredients && renderFrameNode("end", ...)}`), đổi nhãn node ảnh thành `${scene.plan.id}_IMAGES`, và nối cạnh dọc `ev-${idx}` từ `startPos` → `videoPos` thay vì `endPos` → `videoPos`.
- **Kiểm thử & DB:** Không tác động schema/dữ liệu DB (Backup DB/Migration: N/A).

## [Unreleased] - Định dạng Export/Import JSON `cinemaflow-canvas-v2` đầy đủ cấu hình project, node, path tài nguyên và đường nối

- **Export/Import JSON `cinemaflow-canvas-v2` (`dashboard/src/components/studio/canvasAssets.ts`, `CinemaFlowCanvas.tsx`, `CinemaFlowLlmCanvas.tsx`):** `buildCanvasExportPayload` xuất cấu trúc `cinemaflow-canvas-v2` không trùng lặp prompt, gồm: `project` (cấu hình riêng của project: `aspectRatio`, `genCountPerNode`, `videoAspectRatio`, `videoGenCountPerNode`, `defaultVideoDuration`, `autoSequential`, `autoReuseImages`, `deskQualityTier`, `deskQaMode`, `imageAgentId`, `managerTimeoutSeconds`, `qaPassScore`, `maxQaFails`, `imageQaFailsBeforeFallback`), `nodes` (`characters`, `assets`, `scenes` kèm `image.objective`/`video.objective` và đầy đủ path tài nguyên `candidates`/`selected`/`selectedImages`/`file_path`, `release`, `timelinePreview`, `positions`, `referenceOrder`) và `edges` (`characterEdges`, `imageEdges`, `videoEdges`); riêng chế độ `ingredients` không còn `startPrompt`/`endPrompt`. Bổ sung `parseCanvasImportV2` để import lại toàn bộ cấu hình, node, path tài nguyên, mục tiêu và đường nối (vẫn tương thích `cinemaflow-canvas-v1` và JSON kịch bản đơn giản), và cập nhật modal **Mẫu JSON** (`getSampleCanvasJsonData`) theo đúng định dạng `cinemaflow-canvas-v2` của từng chế độ (`ingredients` / `frames`).
- **Kiểm thử & DB:** Không tác động schema/dữ liệu DB (Backup DB/Migration: N/A).

## [Unreleased] - Ẩn tạm nút Hỏi tiến độ và khôi phục đường nối giữa node ảnh Start và End

- **Ẩn nút "Hỏi tiến độ" (`dashboard/src/components/chat/ProgressBlock.tsx`):** Tạm ẩn `AskProgressControl` (trả `null`) trong khung chat do worker/agent chưa hỗ trợ lệnh `/progress`.
- **Đường nối Start ↔ End trên canvas (`dashboard/src/components/studio/canvasAssets.ts`):** Cập nhật `isRenderableImageEdge` để nhận cả định dạng key canvas (`start_i` / `end_i`) lẫn định dạng cũ (`i:startFrame` / `i:endFrame`), khôi phục đường nối `start_i -> end_i` và `end_{i-1} -> start_i` trên chế độ Start-End Frames.
- **Kiểm thử & DB:** Không tác động schema/dữ liệu DB (Backup DB/Migration: N/A).

## [Unreleased] - Sửa độ rộng nút Gốc gia phả, chiều cao nút node Tài sản và timeout job theo cài đặt project

- **Nút Gốc gia phả (`CinemaFlowCanvas.tsx`, `CinemaFlowLlmCanvas.tsx`, `CinemaFlowCanvas.css`):** Tăng `ROOT_WIDTH` từ `660` lên `760` và đặt `flex-wrap: nowrap; white-space: nowrap` cho `.cf-root-col-main .cf-root-io .cf-row-actions` để 3 nút `Import JSON`, `Export JSON`, `Mẫu JSON` nằm gọn trên một hàng không xuống dòng.
- **Nút node Tài sản (`CinemaFlowCanvas.css`):** Cố định lưới 2 cột đều nhau (`repeat(2, minmax(0, 1fr))`) và đồng bộ `height: 2.125rem; margin: 0; line-height: 1; display: inline-flex; align-items: center` cho cả `<label>` (`Tải ảnh lên`, tránh bị lệch do `margin` mặc định của thẻ `label` trong `app.css`) và `<button>` (`Tạo ảnh`) trong `.cf-asset-actions`.
- **Timeout job theo cài đặt project (`server/src/tools.ts`, `server/src/productionQuota.ts`):** Bỏ hằng số cứng `MUSE_JOB_TIMEOUT_MS = 300_000` trong `runSingleMuseGenerationJob`; thay bằng `getProjectJobTimeoutMs(projectId, ownerId)` đọc `productionPolicy(state).timeoutMs` (`managerTimeoutSeconds * 1000`, fallback `JOB_WAIT_TIMEOUT_MS`) để mọi lượt tạo ảnh/video thủ công, Studio và Desk đều tôn trọng timeout cấu hình trong project; đồng thời cập nhật mã lỗi động `job_timeout_<N>s` và regex phân loại `job_timeout_\d+s` trong `classifyDeskJobError` và `isRetryableInfraError`.
- **Kiểm thử & DB:** Không tác động schema/dữ liệu DB (Backup DB/Migration: N/A).

## [Unreleased] - Khôi phục ngưỡng 8 và nhóm contact sheet theo loại nguồn cho job ảnh Muse

- **Ngưỡng 8 & nhóm contact sheet (`server/src/referenceContactSheet.ts`, `server/src/tools.ts`, `server/src/cinemaManager.ts`):** Khôi phục `MUSE_DIRECT_IMAGE_REF_LIMIT = 8` (khớp giới hạn transport 8 `reference_file_paths` trong `validateParams("image", ...)`). Với 1–8 ảnh nguồn, job ảnh Muse gửi trực tiếp không tạo sheet; từ 9 ảnh trở lên, đóng gói toàn bộ ảnh nhân vật vào 1 sheet, toàn bộ ảnh tài sản vào 1 sheet, và xử lý từng node rời riêng (node 1 ảnh luôn gửi nguyên ảnh, node nhiều ảnh tạo 1 sheet riêng), giữ nguyên thứ tự và badge tên nguồn gốc. Nếu tổng tệp sau gom nhóm vẫn vượt trần 8 của transport, báo lỗi rõ `contact_sheet_exceeds_transport_limit` thay vì tự ghép chung các node 1 ảnh.
- **Kiểm thử & DB:** Không tác động schema/dữ liệu DB (Backup DB/Migration: N/A). Cập nhật test trong `server/tests/studio-canvas-dispatch.test.mts` cho 1/5/8 ảnh trực tiếp, ví dụ 10 ảnh (5 nhân vật + 2 tài sản + 3 node 1 ảnh -> 2 sheet + 3 ảnh rời), nhiều node nhiều ảnh, trường hợp vượt ngưỡng sau nhóm và x8 dispatch.

## [Unreleased] - Gộp tin giao việc x8 (8 tag, 1 prompt) & tự đóng gói contact sheet khi vượt ngưỡng 4 ảnh tham chiếu

- **Gộp tin giao việc x8 (`server/src/tools.ts`, `server/src/cinemaManager.ts`):** Khi tạo ảnh nhiều phương án (`varyShot`), `runSingleMuseGenerationJob` chỉ gắn hậu tố biến thể góc máy vào prompt gửi cho worker (`relay_messages`), không truyền làm `assigneePrompt` khác biệt sang `logGroupedProjectDispatch`; đồng thời dùng prompt gốc và `refPaths` gốc để `dispatchKey` gom đủ 8 tag vào 1 prompt duy nhất và giữ badge tên tài nguyên gốc.
- **Ngưỡng 4 ảnh & đóng gói contact sheet (`server/src/referenceContactSheet.ts`, `server/src/tools.ts`, `server/src/cinemaManager.ts`, `CinemaFlowCanvas.tsx`, `CinemaFlowLlmCanvas.tsx`):** Đặt ngưỡng đóng gói `MUSE_DIRECT_IMAGE_REF_LIMIT = 4` (khớp giới hạn transport worker/provider), bỏ chặn 4 ảnh trên UI Studio và `collectLlmNodeReferencePaths`; khi có từ 5 ảnh tham chiếu trở lên (cả luồng Muse, Manager lẫn OpenAI image agent), backend tự ghép toàn bộ ảnh theo đúng thứ tự thành 1–4 contact sheet JPEG có nhãn `#1..#N` và bảng ánh xạ trong prompt, giữ nguyên báo lỗi rõ ràng nếu ảnh nguồn thiếu/hỏng.
- **Kiểm thử & DB:** Không tác động schema/dữ liệu DB (Backup DB/Migration: N/A). Bổ sung test x8 + ngưỡng 4/5/10 ảnh trong `server/tests/studio-canvas-dispatch.test.mts`.

## [Unreleased] - Sửa modal View mục tiêu, đồng bộ Gen qua F5 và nối nhân vật vào node kịch bản

- **Modal View mục tiêu (`dashboard/src/components/common/ui.tsx`, `dashboard/src/components/studio/MediaObjective.tsx`):** Đưa `Modal` ra `document.body` qua `createPortal` để modal không bị kẹt trong stacking context/transform của `.cf-world` / `.cf-node-branch`, giúp bấm nút `View` (và hộp thoại xác nhận Gen lại) hiển thị đúng trên canvas; chặn `onMouseDown` lan ra canvas trên hai nút `View`/`Gen`.
- **Đồng bộ Gen mục tiêu qua F5 (`server/src/tools.ts`, `dashboard/src/lib/api.ts`, `dashboard/src/components/studio/MediaObjective.tsx`):** `GET /api/tools/projects/:id/media-objective` trả thêm cờ `pending` từ `pendingMediaObjectives`; sau khi F5 trong lúc Gen đang chờ LLM, `MediaObjective` giữ trạng thái đang hỏi và tự poll `GET` mỗi 1,5 giây cho tới khi có kết quả đã lưu (cập nhật cả node kịch bản và preview qua `mediaObjectiveStore`) mà không gửi lại yêu cầu Gen mới.
- **Nối nhân vật vào cổng trên node kịch bản (`CinemaFlowCanvas.tsx`, `CinemaFlowLlmCanvas.tsx`):** Bỏ điều kiện `outSide === "bottom"` chặn nhầm sau khi cổng ra của node nhân vật đã chuyển xuống cạnh đáy (và đổi `handleCharacterOutputPortMouseDown` sang `outSide: "bottom"` ở `CinemaFlowLlmCanvas`), cho phép cả nhân vật và tài sản nối chung vào cổng trên của `branch_i` trên cả Ingredients và Start-End Frames.
- **Kiểm thử & DB:** Không tác động schema/dữ liệu DB (Backup DB/Migration: N/A).

## [Unreleased] - Cổng ra gốc gia phả & sắp xếp lại nút node tài sản

- **Cổng ra trên gốc gia phả (`CinemaFlowCanvas.tsx`, `CinemaFlowLlmCanvas.tsx`, `canvasEdgeGeom.ts`, `CinemaFlowCanvas.css`):** Bổ sung cổng ra có mũi tên `.cf-port-out-bottom.cf-port-root.cf-port-structural` ở cạnh đáy node `root`, đo chiều cao thực tế của `.cf-node-root` qua `ResizeObserver` và dùng `getBottomPortWorldPos` / `getTopPortWorldPos` + `computeDirectionalBezier(..., "bottom", "top")` để mọi đường `root -> branch_i` (và `root -> asset_i`) xuất phát đúng tâm cổng trên cả Ingredients và Start-End Frames (kể cả khi kéo node, zoom và auto arrange).
- **Nhóm nút node tài sản (`CinemaFlowCanvas.tsx`, `CinemaFlowLlmCanvas.tsx`, `CinemaFlowCanvas.css`):** Tách `.cf-asset-actions` (grid `repeat(auto-fit, minmax(112px, 1fr))`, chiều cao & viền đồng nhất, tự xuống hàng khi node hẹp) khỏi `.cf-node-head .cf-row-actions` để nút xóa `✕` ở header không bị giãn và các nút thao tác tài sản gọn, cân đối hơn.
- **Kiểm thử & DB:** Không tác động schema/dữ liệu DB (Backup DB/Migration: N/A). Bổ sung test tọa độ tâm cổng `root -> branch` trong `server/tests/studio-canvas-dispatch.test.mts`.

## [Unreleased] - Đồng bộ mục tiêu ảnh/video hai chiều giữa preview và node kịch bản, đổi tiêu đề và cuộn Biến chuyển / Thước đo

- **Đồng bộ mục tiêu hai chiều (`dashboard/src/components/studio/mediaObjectiveStore.ts`, `MediaObjective.tsx`):** Bổ sung store cache + pub/sub theo cặp `projectId:mediaKey` giúp `MediaObjective` ở modal preview và node kịch bản (`branch_i`) tự cập nhật lẫn nhau ngay khi Gen hoặc Gen lại thành công mà không cần tải lại, đồng thời giữ cô lập ảnh/video và không ghi nhầm khi đổi cảnh/phương án lúc request đang chạy.
- **Tiêu đề node kịch bản & cuộn Biến chuyển / Thước đo (`dashboard/src/lib/i18n.ts`, `CinemaFlowCanvas.css`, `CinemaFlowCanvas.tsx`, `CinemaFlowLlmCanvas.tsx`):** Đổi tiêu đề hai ô mục tiêu trên node kịch bản thành `"Mục tiêu của ảnh"` và `"Mục tiêu của video"`; bỏ cắt dòng `.cf-branch-meta p` để hiển thị đầy đủ `Biến chuyển` và `Thước đo` với xuống dòng trong khung cuộn `.cf-branch-meta.nowheel` (`max-height: 120px`, không kéo canvas).
- **Kiểm thử & DB:** Không tác động schema/dữ liệu DB (Backup DB/Migration: N/A). Bổ sung test đồng bộ hai chiều và cô lập cảnh/loại media trong `scripts/canvas-preview-tests.mts`.

## [Unreleased] - Chỉnh đường nối, cổng vào duy nhất ở node kịch bản và bố cục gốc gia phả / node tài sản

- **Bỏ đường nối cũ từ `root` tới `config` / `config_video` (`CinemaFlowCanvas.tsx`, `CinemaFlowLlmCanvas.tsx`):** Xóa `top-img-cfg` và `top-vid-cfg` khỏi lớp SVG trên cả hai canvas Studio (bao gồm khi mở project đã lưu), giữ nguyên toàn bộ cấu hình ảnh/video và các đường nối hợp lệ.
- **Một cổng vào ở cạnh trên node kịch bản (`CinemaFlowCanvas.tsx`, `CinemaFlowLlmCanvas.tsx`):** Đặt cổng vào duy nhất của `branch_i` ở cạnh trên (`cf-port-in-top`), cho phép cả nhân vật và tài sản cùng nối chung.
- **Đường nối theo hướng cổng (`dashboard/src/components/studio/canvasEdgeGeom.ts`, `CinemaFlowCanvas.tsx`, `CinemaFlowLlmCanvas.tsx`):** Bổ sung `computeDirectionalBezier` tính tiếp tuyến theo hướng cổng ra (`right`/`bottom`) và cổng vào (`left`/`top`), giảm uốn vòng ngược khi kéo node sang phía đối diện hoặc đổi zoom.
- **Cân cột phải gốc gia phả & nhóm nút node tài sản (`CinemaFlowCanvas.css`):** Cân chiều cao `.cf-root-col-main` theo cột cấu hình bên trái (`.cf-root-grid { align-items: stretch }`), ghim `.cf-root-io` ở đáy với nút Import/Export/Sample tự co giãn, và căn đều nhóm nút của `.cf-node-asset`.
- **Kiểm thử & DB:** Không tác động schema/dữ liệu DB (Backup DB/Migration: N/A). Bổ sung test `computeDirectionalBezier` trong `server/tests/studio-canvas-dispatch.test.mts`.

## [Unreleased] - Cải tiến ô mục tiêu ảnh/video trên node kịch bản Ingredients (chiều cao cố định, cuộn riêng, View modal, xác nhận Gen lại)

- **Ô mục tiêu ảnh & video gọn, đồng nhất & cuộn riêng (`dashboard/src/components/studio/MediaObjective.tsx`, `dashboard/src/components/views/CinemaFlowCanvas.css`):** Đặt chiều cao cố định `124px` cho `.cf-media-objective.is-compact-gen`, header nút thao tác cố định, phần nội dung `.cf-media-objective-body.nowheel` cuộn dọc độc lập mà không kéo/zoom canvas.
- **Nút View & xác nhận Gen lại (`dashboard/src/components/studio/MediaObjective.tsx`):** Bổ sung nút `View` khi ô có nội dung để mở modal lớn `.cf-objective-view-dialog` đọc toàn văn (giữ xuống dòng, cuộn khi dài, đóng bằng nút hoặc `Esc`); ô trống vẫn `Gen` trực tiếp, còn khi đã có nội dung thì bấm `Gen` lại sẽ mở modal xác nhận trước khi gửi yêu cầu.
- **Kiểm thử & DB:** Không tác động schema/dữ liệu DB (Backup DB/Migration: N/A). Kiểm chứng `npm --prefix dashboard run typecheck`, `npm --prefix dashboard run build` và bổ sung test cho `MediaObjective` (`image` & `video`).

## [Unreleased] - Studio canvas: gộp chat giao việc & badge tham chiếu, 3 khung Ingredients, phạm vi tài sản, cổng/z-index, nhập cấu hình vào gốc & preview nhân vật

- **Gộp tag/prompt & badge tham chiếu trong chat (`server/src/cinemaManager.ts`, `dashboard/src/components/views/ConversationRoom.tsx`, `dashboard/src/styles/app.css`):** `formatGroupedDispatchContent` gộp các người nhận có cùng prompt và tập tham chiếu thành một nhóm tag `@a @b @c @d @e` + một bản `Prompt:`, tách nhóm riêng khi khác prompt hoặc tham chiếu; `resolveDispatchRefLabels` + `.chat-ref-badge` hiển thị tên tài nguyên tham chiếu dạng badge, không hiển thị thumbnail trong nội dung chat (`file_paths: '[]'`).
- **3 khung kịch bản/mục tiêu ở Ingredients (`dashboard/src/components/studio/MediaObjective.tsx`, `CinemaFlowCanvas.tsx`, `CinemaFlowLlmCanvas.tsx`):** Node kịch bản mỗi cảnh ở chế độ Ingredients luôn hiển thị kịch bản ở trên cùng với hai khung mục tiêu ảnh và video ở dưới; hỗ trợ khung trống + nút `Gen` (`manualGen`) để sinh mục tiêu trước khi tạo ảnh/video.
- **Node tài sản chỉ có đầu ra & phạm vi cảnh/project (`server/src/characterScope.ts`, `tools.ts`, `cinemaManager.ts`, `dashboard/src/components/studio/canvasAssets.ts`, `CinemaFlowCanvas.tsx`, `CinemaFlowLlmCanvas.tsx`):** Gỡ cổng nhận khỏi node tài sản; bổ sung `resolveAssetRefsForTarget` và `resolveScopedAssetsForTarget` hỗ trợ nối `asset_k` vào `branch_i` (áp dụng cả ảnh & video của cảnh) hoặc `root` (áp dụng toàn project như nhân vật), tự cập nhật khi bỏ nối.
- **Cổng dưới, mũi tên hướng vào/ra, phân lớp & nhập cấu hình vào gốc (`CinemaFlowCanvas.css`, `CinemaFlowCanvas.tsx`, `CinemaFlowLlmCanvas.tsx`):** Đặt đầu ra nhân vật/tài sản ở cạnh dưới, thêm mũi tên hướng vào cho đầu nhận và hướng ra cho đầu phát, đặt `.cf-node` (`z-index: 4`) trên `.cf-edge-del-btn` (`z-index: 2`) và `.cf-edges-svg` (`z-index: 1`); nhập hai node cấu hình ảnh/video vào cột trái của node `root` (2 cột), giữ tương thích đọc/lưu cấu hình project cũ.
- **Auto arrange, fit khi mở project & preview nhân vật (`dashboard/src/lib/canvasArrange.ts`, `CinemaFlowCanvas.tsx`, `CinemaFlowLlmCanvas.tsx`):** Auto arrange đặt tài sản phía trên nhân vật và nhân vật phía trên `root`; mở project tự fit toàn bộ node (`computeFitViewTransform`); preview node nhân vật dùng `CanvasCandidateGrid` (1: toàn khung, 2: chia 2, 3: chia 3, 4: 2x2, >4: phân trang, `object-fit: contain`) cùng thanh điều khiển thu gọn (icon có nhãn truy cập).
- **Kiểm thử & DB:** Không tác động schema/dữ liệu DB (Backup DB/Migration: N/A). Bổ sung `server/tests/studio-canvas-dispatch.test.mts`.

## [Unreleased] - Đảm bảo mỗi job ảnh Ingredients chỉ tạo và lưu 1 ảnh phương án

- **Sửa prompt planner & quy tắc nhóm cho chế độ Ingredients (`server/src/tools.ts`, `server/src/cinemaManager.ts`):** Cập nhật `buildCinemaFlowDirectorPrompt` (thêm nhánh `isIngredients = true`, không sinh hướng dẫn cặp `START`/`END` hay `endPrompt`/`start_i -> end_i`) và `buildCinemaManagerGroupRules` (bỏ wording `startFrame, endFrame` khi `tool_id === "ingredients"`).
- **Giới hạn 1 ảnh trả về mỗi job ở chế độ Ingredients (`server/src/tools.ts`, `server/src/cinemaManager.ts`):** Giữ `count: 1` trong payload gửi Muse và cắt `file_paths` về tối đa 1 ảnh mỗi job tại `runSingleMuseGenerationJob`, `saveDetachedJobResultTx` và `cinemaManager` harvest/QA khi `tool_id === "ingredients"` (giữ nguyên hành vi ở chế độ `Start-End Frames`).
- **Kiểm thử & DB:** Không tác động schema/dữ liệu DB (Backup DB/Migration: N/A). Thêm test hồi quy `server/tests/ingredients-single-image.test.mts` kiểm chứng `x1`, `x4` qua `handleProjectGenerate` và `Start-End Frames`.

## [Unreleased] - Modal duyệt phương án Ingredients, giới hạn 6.000 ký tự và tiếp tục project từ Muse Desk

- **Modal xem & xóa phương án ảnh Ingredients (`dashboard/src/components/studio/CinemaFlowPreviewModal.tsx`, `canvasPreview.ts`, `CinemaFlowCanvas.tsx`, `CinemaFlowLlmCanvas.tsx`, `CinemaFlowCanvas.css`):** Bổ sung chế độ carousel 3 ô cho canvas Ingredients: ảnh đang chọn ở giữa, hai ô bên cạnh nhỏ và mờ nhẹ hiển thị ảnh trước/sau theo thứ tự canvas (không quay vòng, giữ khung rỗng ở đầu/cuối dãy), hiển thị đầy đủ tên ảnh khi cùng node hoặc tên node khi khác node; hỗ trợ nút Delete và phím `Delete` để xóa phương án hiện tại (ưu tiên chuyển sang ảnh kế, rồi ảnh trước, hết ảnh thì đóng modal) và cho phép xóa phương án Ingredients ngay cả khi node đã có ảnh trong `selectedImages`.
- **Nâng giới hạn ký tự prompt lên 6.000 (`dashboard/src/components/chat/Composer.tsx`, `KocAdminView.tsx`, `server/src/relay/validation.ts`, `queue.ts`, `tools.ts`, `studioWorkspace.ts`, `gateway.ts`, `deskResources.ts`, `deskProduction.ts`, `kocLibrary.ts`, `cinemaManager.ts`):** Đồng bộ giới hạn `6000` ký tự (đếm UTF-16 `.length` tương thích giữa UI, API và Desk) cho các trường prompt/nội dung chỉnh sửa.
- **Liệt kê project & bàn giao thủ công sang Muse Desk (`server/src/deskStudio.ts`, `server/src/tools.ts`, `muse-relay-agent`):** Bổ sung `GET /api/desk/v1/projects` (lọc theo `tool_id`), cho phép `PATCH /projects/:id` chuyển `orchestrator` từ `cinema_manager`/thủ công sang `desk` (chặn `409 production_busy` nếu LLM Manager đang chạy lượt), bổ sung lệnh `desk projects`, cờ `desk init --project-id <id> --takeover` và hướng dẫn `/muse-desk` (không kèm prompt -> hỏi Tạo mới / Tiếp tục project sẵn có; bàn giao thủ công sang Desk) trong `skills/muse-desk/SKILL.md`.
- **Kiểm thử & DB:** Không tác động schema/dữ liệu DB (Backup DB/Migration: N/A). Bổ sung test trong `scripts/canvas-preview-tests.mts`, `scripts/desk-gateway-tests.mts` và `muse-relay-agent/tests/desk-projects-list.test.ts`.

## [Unreleased] - Bỏ giới hạn cứng ảnh tham chiếu Muse (contact sheet >8 ảnh), hiển thị prompt giao việc và sửa nối cạnh tài sản

- **Tham chiếu ảnh không giới hạn cho Muse & Contact Sheet >8 ảnh (`server/src/referenceContactSheet.ts`, `server/src/relay/validation.ts`, `server/src/tools.ts`, `server/src/cinemaManager.ts`, `dashboard/src/components/views/CinemaFlowCanvas.tsx`, `CinemaFlowLlmCanvas.tsx`):** Bỏ toàn bộ giới hạn cứng 4 ảnh tham chiếu cho Muse trên `handleProjectGenerate`, `enqueueDeskStudioJob`, `scheduleDeskStudioJob`, `cinemaManager.buildNodeRefs` và canvas frontend (giữ nguyên giới hạn của video và provider ảnh OpenAI); nâng ngưỡng `reference_file_paths` (`chat`, `image`, `reference_file_paths_by_recipient`) lên 8. Khi có `>8` ảnh tham chiếu cho job ảnh Muse, `prepareMuseImageReferences` dùng `sharp` ghép toàn bộ ảnh theo đúng thứ tự vào contact sheet có nhãn `#1..#N` + tên tệp và ánh xạ đầy đủ vào prompt (thất bại rõ ràng nếu thiếu/hỏng ảnh nguồn, không âm thầm bỏ ảnh).
- **Hiển thị prompt thực giao cho agent trong chat project (`server/src/cinemaManager.ts`, `server/src/tools.ts`):** Cập nhật `formatGroupedDispatchContent` và `logGroupedProjectDispatch` để hiển thị `Prompt: ...` thực tế trong tin `Giao việc`, kể cả biến thể `varyShot` theo từng candidate (`- @Agent: ...`), giữ nguyên gom nhóm 1 tin duy nhất cho cùng batch.
- **Sửa lỗi nối tài sản báo "Đường nối này đã tồn tại" nhưng không hiện cạnh (`dashboard/src/components/studio/canvasAssets.ts`, `dashboard/src/components/views/CinemaFlowCanvas.tsx`, `CinemaFlowLlmCanvas.tsx`):** Tách `isRenderableImageEdge` / `isRenderableVideoEdge` cho phép cạnh xuất phát từ `asset_X` tới frame và video, đồng thời bổ sung marker mũi tên `cf-arrow-teal` trong `CinemaFlowCanvas.tsx`.
- **Kiểm thử & DB:** Không tác động schema/dữ liệu DB (Backup DB/Migration: N/A). Bổ sung test hồi quy `server/tests/references-chat-asset-edges.test.mts` (gồm endpoint `handleProjectGenerate` và queue `enqueueDeskStudioJob`/`startDeskStudioJobs` với 5/8/9/12 ảnh, `varyShot` per-candidate prompt, và projection/remap cạnh asset).

## [Unreleased] - Sửa lỗi chat với LLM điều khiển trong project sản xuất

- **Đồng bộ `mode` hội thoại khi đổi controller (`server/src/tools.ts`, `server/src/db/schema.ts`):** Khi cập nhật controller của project sang OpenAI LLM (`updateProjectTx`), đồng bộ lại `relay_conversations.mode` sang `"mixed"` (hoặc `"openai"` / `"muse_group"` tùy danh sách `participants` sau cập nhật) thay vì chỉ cập nhật `participants` mà để kẹt `mode = 'muse_group'`. Bổ sung backfill idempotent `backfillMixedConversationModes` trong `initSchema` để tự sửa các phòng `muse_group` cũ đã có participant `kind = 'openai'`.
- **Roster `@mention`, chip & định tuyến gửi tin (`dashboard/src/lib/conversationRouting.ts`, `dashboard/src/components/views/ConversationRoom.tsx`):** Đưa non-image OpenAI LLM controller vào `composerMentionNames` (hiển thị chip & gợi ý `@Tên`) trong phòng `mixed`/`muse_group`, tắt `requireMention` bắt buộc tag Muse khi phòng có OpenAI LLM controller hoặc đang ở chế độ Desk, và định tuyến tin nhắn không tag Muse (hoặc chỉ tag `@<LLM>`) trực tiếp tới `dispatchOpenAI` mà không rơi vào nhánh `muse_group` hay gọi `@all`.
- **Kiểm thử & Backup DB:** Backup `data/relay.db` tại `data/backups/relay-pre-llm-chat-fix-20261218-231200.db` (`PRAGMA integrity_check = ok`). Bổ sung bộ test hồi quy `server/tests/project-llm-controller-chat.test.mts`.

## [Unreleased] - Hỗ trợ cảm ứng 1/2 ngón và đường nối gradient tĩnh trên Canvas

- **Cảm ứng di chuyển & thu phóng Canvas (`dashboard/src/components/studio/canvasViewport.ts`, `CinemaFlowCanvas.tsx`, `CinemaFlowLlmCanvas.tsx`):** Bổ sung hook dùng chung `useCanvasTouchGestures` (cùng `computePinchTransform`, `getTouchDistance`, `getTouchMidpoint`) hỗ trợ vuốt 1 ngón để pan canvas hoặc kéo node (`[data-drag-node]`) và thao tác 2 ngón để pan + pinch-zoom quanh tâm ngón tay trên điện thoại/máy tính bảng cho cả `CinemaFlowCanvas` và `CinemaFlowLlmCanvas`.
- **Đường nối gradient tĩnh không animation (`dashboard/src/components/studio/FlowGradientEdge.tsx`, `CinemaFlowCanvas.css`):** Gỡ bỏ `cf-flow-edge` / `@keyframes cfFlowDash` (chạy 60fps+ gây giật máy yếu) và thay toàn bộ đường nối SVG trên cả 2 canvas bằng `FlowGradientEdge` dùng `<linearGradient gradientUnits="userSpaceOnUse">` chuyển từ nhạt ở điểm nguồn sang đậm ở điểm đích, giữ nguyên chấm tròn nguồn và mũi tên đích.
- **DB & Migration:** Không áp dụng (chỉ thay đổi giao diện frontend `dashboard/`, không tác động DB).

## [Unreleased] - Gộp tin giao việc trùng nội dung trong project

- **Khóa nhóm & bảng ánh xạ (`server/src/db/schema.ts`, `server/src/cinemaManager.ts`):** Bổ sung bảng cộng thêm `relay_project_dispatch_logs` và hàm `buildProjectDispatchKey` / `logGroupedProjectDispatch` gom các tin `Giao việc <target> → @Agent1, @Agent2, ...` cùng nội dung và ngữ cảnh (`scope`, `projectId`, `conversationId`, `batchToken`, `role`, `actorRef`, `kind`, `imageModel`, `targetLabel`, `prompt`, `aspectRatio`, `durationSeconds`, `videoMode`, `refs`) trong cùng đợt thành **1 tin duy nhất** trên chat dự án, khử trùng tag theo `recipient` nhưng vẫn giữ nguyên toàn bộ `relay_messages`, `claim`, `candidate`, bộ đếm và chính sách phân bổ/cap riêng cho từng agent.
- **Tích hợp các đường giao việc (`server/src/cinemaManager.ts`, `server/src/tools.ts`, `server/src/productionVerbose.ts`, `server/src/relay/groups.ts`):** Áp dụng đồng bộ cho Cinema Manager (`dispatchNodeJob`), Canvas tạo thủ công (`handleProjectGenerate`), Desk Studio API (`enqueueDeskStudioJob`/`scheduleDeskStudioJob` gồm cả cấp phát bất đồng bộ và failover retry) và `generateDeskCharacterReference`. Mở rộng endpoint `/api/conversations/:id/messages/:messageId/verbose` để hiển thị đủ toàn bộ `request`/`response`/`exchanges` của mọi job gắn với tin gộp, đồng thời loại tin giao việc gộp khỏi `group.history` gửi xuống từng agent để giữ nguyên tắc biệt lập Muse Handbook.
- **Kiểm thử:** Thêm bộ kiểm thử cô lập `server/tests/project-dispatch-group.test.mts` phủ luồng x15 cùng nội dung, lặp agent khử trùng tag, tách biệt khi khác prompt/refs/params/kind/target/project/đợt, failover retry, Cinema Manager round/retry và bảo mật `group.history`.

## [Unreleased] - Relay Gateway 2.1.0 (Multi-submit `progress`, Proactive `notify`, `X-Muse-Id`, `/progress`, `/watcher`)

- **Schema & Additive Migration (`server/src/db/schema.ts`, `server/src/db.ts`):** Giữ nguyên toàn bộ cột/ràng buộc đóng băng của `relay_messages` và `relay_results`; bổ sung cột nullable qua `ensureColumn` (`relay_muses.last_muse_id`, `relay_messages.claim_muse_id`, `relay_results.muse_id`, `relay_files.muse_id`) cùng 2 bảng cộng thêm `relay_message_progress` và `relay_muse_notifications` (và index tra cứu theo `seq`, `dedup_key`, `thread_id`); dọn dữ liệu trong `cleanupMuseLocalData`.
- **Hỗ trợ header `X-Muse-Id` (`validation.ts`, `routes.ts`, `ws.ts`, `queue.ts`, `progress.ts`, `files.ts`):** Bổ sung `x-muse-id` vào CORS, trích xuất trên các endpoint HTTP (`/claim_message`, `/submit_result`, `/report_progress`, `/upload`, `/files/:id`, `/claim_patch`, `/submit_patch_result`) và WebSocket `/functions/v1/ws` (cùng trường `muse_id` tùy chọn trên frame `submit_result`). Request thiếu/trống vẫn tương thích (`null`); sai định dạng UUID trả `400 invalid_muse_id`; log có cấu trúc không ghi `X-Relay-Token`.
- **Multi-submit `progress` & Reset Lease cố định 1800s (`validation.ts`, `queue.ts`):** Cho phép `POST /functions/v1/submit_result` nhận `status: "progress"` với `seq >= 1`, kiểm tra quyền `X-Muse-Id` (`403 muse_id_mismatch`), chống trùng `(message_id, claim_id, seq)` (`200 duplicate: true` không gia hạn thêm), `need_extend_lease: true` reset tuyệt đối `claim_expires_at = received_at + 1800s` (không cộng dồn, không dùng `600s`), làm mới `relay_claim_progress.at`, không đóng claim và không kích hoạt fan-out/result event.
- **Proactive `notify` & Dedupe 7 ngày (`validation.ts`, `queue.ts`):** Hỗ trợ `status: "notify"` với `claim_id: null`, `kind` thuộc `notify | error_report | question`, kiểm tra `recipient` và quyền `thread_id` (`403 thread_forbidden`), dedupe nguyên tử 7 ngày theo `(owner_id, LOWER(recipient), dedup_key)` (`200 duplicate: true`), không đặt giới hạn 5 tin/ngày phía server.
- **Lệnh `/progress <message_id>` & `/watcher` và Owner API (`ownerApi.ts`):** Mở rộng `validateParams("command", ...)` cho `progress` và `watcher` (không ghi đè `last_result_at`); thêm `POST /api/messages/:id/ask-progress` (chờ tối đa 30s, timeout trả `"worker chưa phản hồi"` không đóng/hỏng tin gốc), `GET /api/fleet/watcher-reports` (giữ đúng 3 khóa `messages`, `runners`, `workers`, không `by_state`, không trường thừa), và bề mặt `progress` / `notifications` / `last_muse_id` / `muse_id` trong `/api/muses`, `/thread`, `/api/fleet/activity`.
- **Kiểm thử & Tài liệu:** Thêm bộ test độc lập `server/tests/relay-210-contract.test.mts`, tài liệu `docs/protocol-v2.1.0.md`, cập nhật `docs/AGENT_RELAY_GUIDE.md` và `docs/README.md`.
- **Ghi chú triển khai & migration:** Bản DB trước khi triển khai đã được backup & kiểm chứng (`data/backups/relay-pre-relay-210-20261218-103500.db`, `PRAGMA integrity_check = ok`). Migration chạy tự động và idempotent khi server khởi động; ghi chú sau nghiệm thu để owner xác nhận việc đồng bộ Runtime Settings `CLAIM_LEASE_SECONDS` trên DB live từ `600` về `1800` nếu cần áp dụng cho claim ban đầu.

## [Unreleased] - Ghi nhận lượt tạo ảnh/video qua cửa chat vào bộ đếm agent

- Cho phép `relay_agent_generation_attempts` theo dõi riêng theo từng `(message_id, claim_id, media_type)` (`image` và/hoặc `video`), với migration cộng thêm và nguyên tử trong `server/src/db/schema.ts` bảo toàn đầy đủ lượt đếm, epoch, hash và lịch sử đã có.
- Bổ sung trường optional canonical `media_types?: ("image" | "video")[]` trên `POST /functions/v1/report_progress` (`stage = "processing"`, khớp đúng claim đang chạy) để agent khai báo khi thực sự khởi chạy công cụ tạo ảnh/video qua luồng `action = "chat"` (1:1 chat, group chat, Gateway `/v1/chat/*`), hỗ trợ 1 lượt chat tạo cả `1 image + 1 video`, đồng thời tính cả `timeout`/`cancelled` sau claim và loại khi `agent_failed` hoặc sau `reset`.
- Không suy đoán lượt tạo từ MIME file upload, preview `.webp` dựng cục bộ hay `params.resource_type` của tệp đính kèm/phân tích; bổ sung tương quan/provenance chống đếm đôi job con (`params.parent_message_id` + optional `params.parent_claim_id`, kiểm tra đúng cửa sổ thời gian/claim cha và chỉ tính job con thực sự có attempt generation, cùng kiểm tra file nguồn trên `relay_files` trong cửa sổ claim).
- Cập nhật tài liệu hợp đồng trong repo (`docs/relay-progress-v2.0.3.md`, `docs/protocol-v2.0.0.md`, `docs/AGENT_RELAY_GUIDE.md`) và hoàn thiện phần client trên nhánh riêng của `muse-relay-helper` (`production-update --stage generating --media-types ...`, `report-progress --media-types ...`, `watcher-tick` đồng bộ `production.media_types`); chưa gửi bản vá live cho agent hay deploy.
- Ghi chú triển khai: sao lưu SQLite (`data/relay.db`) trước khi khởi động bản server chứa migration nâng PK `(message_id, claim_id, media_type)` và phát hành bản cập nhật `muse-relay-helper` cho các agent live sau khi nghiệm thu.

## [Unreleased] - Bộ đếm lượt tạo ảnh/video theo agent Relay và instruction mở form bảo mật

- Bổ sung bộ đếm bền vững `gen_image_count`, `gen_video_count`, `gen_counter_epoch` và `gen_counter_reset_at` trên `relay_muses` cùng bảng ledger `relay_agent_generation_attempts` (additive migration tự động trong `server/src/db/schema.ts`, không tác động schema `relay_messages`/`relay_results`, giữ nguyên thứ tự ưu tiên phân bổ lệnh và không mở rộng sang OpenAI provider).
- Đếm mỗi attempt tạo `image`/`video` đã được agent `claim_message` đúng 1 lần (batch nhiều file vẫn tính 1 lượt, retry là attempt riêng; tính `done`, `timeout` và hủy sau claim; chỉ agent tự báo `failed` mới loại; hỗ trợ đối soát callback muộn và chống đếm trùng/âm số qua `gen_counter_epoch`).
- Bổ sung API `POST /api/muses/:recipient/reset-counters` (`requireAdminAuth`, kiểm tra `owner_id`) và cập nhật `GET /api/muses`; hiển thị số lượt `Ảnh`/`Video` cùng nút `Reset` từng agent trên `AgentsAdminView` (cả chế độ Thẻ và Bảng, desktop/mobile), giữ nguyên lịch sử và hạn mức.
- Cập nhật câu đầu tiên (dòng 1 tuyệt đối, trước tiêu đề) trong `dashboard/src/lib/instructions.ts` (`docs/AGENT_RELAY_GUIDE.md`, `docs/setup-guide.vi.md`) yêu cầu agent mở form bảo mật cho owner nhập `RELAY_TOKEN` vào Secure Vault trước khi tiếp tục.
- Ghi chú triển khai: sao lưu SQLite trước khi chạy server bản mới để áp dụng cột và bảng mới an toàn.

## [Unreleased] - Mặc định Desk Ingredients và gọn hóa dashboard Tool Studio

- Mặc định tạo project Desk (`POST /api/desk/v1/projects`) sang chế độ `ingredients` khi không truyền `tool_id`/`studio_type` (vẫn tôn trọng lựa chọn tường minh `cinemaflow` hoặc `studio_type: "start_end_frames"`), đồng bộ tài liệu OpenAPI `docs/desk-gateway.v1.openapi.yaml` và hỗ trợ lưu cờ `requiresExternalFirstLastFrame` / `externalServiceNote` trên scene plan.
- Bổ sung trường nhẹ `thumbnail_path` (kiểm tra quyền sở hữu media `gw://`, không trả full `scenes`) trong `GET /api/tools/projects` để hiển thị preview ảnh trên thẻ project.
- Thiết kế lại giao diện danh sách project trên dashboard Tool Studio (`StudioView.tsx`, `StudioView.css`): gộp bộ lọc và thống kê vào một command bar, bổ sung thumbnail 4:3 (có fallback), tóm gọn thông tin controller/fleet/cảnh và thanh hành động responsive trên desktop/mobile. Không tác động schema DB và không cần migration.

## [Unreleased] - Sửa vỡ layout modal Chọn KOC trên Canvas

- Cố định chiều cao tối đa và hàng grid (`minmax(0, 1fr)`) cho modal [KocPickerModal.tsx](file:///mnt/d/AI/muse-relay/dashboard/src/components/studio/KocPickerModal.tsx), chống co ép thẻ KOC (`flex-shrink: 0`) và tràn ảnh đè lên thanh nút hành động. Không tác động DB.

## [Unreleased] - Hiển thị lượt hỏi mục tiêu ảnh/video lên khung chat

- Khi mở ảnh/video chưa có mục tiêu và backend gọi LLM hoặc Muse để sinh mô tả mục tiêu, cả lượt hỏi của chủ dự án và lượt trả lời (hoặc lỗi) được ghi vào khung chat của project (`relay_openai_messages`). Không cần migration hay thay đổi schema DB.

## [Unreleased] - Điều khiển sản xuất Desk trên Canvas

- Canvas hiển thị quyền điều hành của Desk và các nút Tạm dừng, Tiếp tục, Dừng hẳn tại node gốc. Khi quyền hết hạn hoặc được thu hồi, chủ dự án có thể thao tác thủ công.
- Gateway duy trì phiên bằng ping–pong, lưu lệnh điều khiển đến khi Desk xác nhận và kiểm tra phiên trước khi nhận thao tác sản xuất. Các job đã phát tiếp tục theo luồng hiện có.
- Desk nhận tin chủ dự án từ group chat gắn với project và phản hồi dưới danh tính Desk.
- Triển khai Gateway và dashboard đã build cùng CLI Desk tương ứng. Gateway khởi tạo migration SQLite bổ sung khi khởi động. Sao lưu DB trước khi cập nhật dịch vụ.

## [Unreleased] - Canvas Timeline và phiên bản sidebar

- Giữ tọa độ đã lưu của Timeline và các node khi mở lại Canvas thủ công hoặc tự động.
- Header sidebar hiển thị sáu ký tự đầu của commit đang chạy và ngày commit theo giờ Việt Nam.
- Build lại dashboard từ commit triển khai. Với Docker, truyền `VITE_BUILD_COMMIT="$(git rev-parse HEAD)"` và `VITE_BUILD_COMMIT_DATE="$(git log -1 --format=%cI)"` vào môi trường khi build.

## [Unreleased] - Đồng bộ ảnh Agent Desk

### Fixed

- Sửa lỗi 409 khi tải ảnh thủ công lên node Tài sản trong project do Agent Desk điều hành.
- Đồng bộ ảnh Agent Desk với node Tài sản và Nhân vật khi canvas đang mở và sau khi tải lại. Ảnh đã lưu có thể gắn lại qua `asset_id` mà không cần tải lại tệp.
- Dọn tệp ảnh mới nếu thao tác gắn node bị rollback và giữ tệp đã được dùng lại qua deduplication.

## [Unreleased] - Desk frames keyframe-only retry

- Allow an explicit per-job Desk frames retry to use the selected start and end keyframes without inherited character references. No migration required.


## [Unreleased] - Desk Fast keyframe selection

- Allow Desk to select a keyframe from a multi-image Fast batch with candidate review disabled, so video generation can proceed. Deploy the rebuilt Gateway. No database migration is required.

## [Unreleased] - Compact Canvas header

- Restored the compact header in manual and automatic Canvas, with character creation in the Add node menu and zoom, fit, and totals in the viewport. Kept Desk quality and controller status visible.
- Deploy the rebuilt dashboard and sync the Vite dev worktree to the same commit. No backend or database migration is required.

## [Unreleased] - 2026-12-14 (`codex/desk-revise-scene`)

### Added
- **Desk Gateway per-scene revision endpoint (`server/src/tools.ts`, `server/src/deskStudio.ts`, `docs/desk-gateway.v1.openapi.yaml`):**
  - Added `PATCH /api/desk/v1/projects/:id/scenes/:sceneId` (`reviseDeskStudioScene`) with `expected_revision` optimistic locking, scene-level busy checks (`409 production_busy` / `409 scene_busy` without blocking on unrelated scenes), and strict isolation of other scenes, IDs, order, topic, jobs, edges, and frame/video selections.
  - Supports partial updates for `start_prompt`, `end_prompt`, `video_prompt`, `duration_seconds` (`4..10`), `continuity_notes` (`""` clears `editorialTrimNotes`), `reference_asset_ids` (replace/clear), `add_reference_asset_ids` / `remove_reference_asset_ids` (order-preserving deduplication, no-op handling), and `clear_references`, including cross-scene output assets in the same project while rejecting foreign-project assets (`404 asset_not_found`) and conflicting reference combinations (`400 conflicting_reference_operations`).
  - Returns `changed_fields`, dependency-ordered `nodes_to_retry` (`["start", "end", "video"]`), `total_duration_seconds`, and `state_revision` / `storyboard_revision`, skipping revision bumps and SSE updates on no-op revisions.
  - Added isolated test coverage in `server/tests/desk-revise-scene.test.mts`.
- **Deployment notes:** Server and OpenAPI change only (`server/`, `docs/desk-gateway.v1.openapi.yaml`); no database schema migration required.

## [Unreleased] - Canvas character references and Desk quality

- Added multiple character nodes and reference inheritance by graph edge, plus a relay worker fallback for Desk media objectives.
- Added Desk quality presets and worker coverage reporting. The interactive prompt requires the Desk client update. Video frames with two keyframes reject additional mandatory references.
- No database migration is required. Rebuild the dashboard and backend and restart the backend service.

## [Unreleased] - 2026-12-13 (`feat/per-job-worker-spread`)

### Changed & Added
- **Multi-candidate per-job worker spread exception (`server/src/tools.ts`, `docs/production-dispatch-policy.vi.md`, `server/tests/dispatch-policy.test.mts`, `server/tests/desk-video-failover.test.mts`):**
  - Updated `reserveMuseRoundRobinTx`, `reserveSingleDeskSlotTx`, and `acquireGenerationMusesAsync` so multi-candidate jobs (`expected_count > 1`) select eligible workers with capacity who have not yet received a candidate in the same job (Group 1) before repeating workers in the job (Group 2), across initial reservation, queue wait, retry, and failover.
  - Preserved strict Priority 1 (free quota) -> Priority 2 (non-Gmail email) -> secondary mechanisms -> Priorities 3–6 ordering within each group, preserved baseline single-candidate (`count = 1`, Cinema Manager, manual 1-candidate) behavior, enforced `MAX_ACTIVE_TASKS_PER_AGENT = 3` and cooldown/eligibility limits, and avoided double-counting failed/reassigned slots in `usedInJob` and `getActiveProductionLoadMap`.
  - Documented the owner-confirmed multi-candidate exception in `docs/production-dispatch-policy.vi.md` and added isolated unit/integration tests covering 6 varied-quota workers, fewer-worker repeat via P1/P2, concurrent cap 3, queue wakeup, and failover.

## [Unreleased] - 2026-12-13 (`feat/select-frame-new-round`)

### Fixed & Added
- **Desk Gateway `select-frame` new-round replacement, stale/scope guards, & downstream cascade (`server/src/tools.ts`, `server/src/deskAssetStore.ts`):**
  - Allowed `selectDeskStudioFrame` to replace an already-approved `start`, `end`, or `video` asset using a verified candidate from a newer `reviewCandidates` round (`startsNewRound: true`), while preserving the previously approved asset during generation/early-review until selection succeeds and preventing arbitrary switching within the same already-approved round (`409 frame_already_selected`).
  - Allowed `recordGenerationCandidateTx` to record new-round candidates for `start`/`end` nodes with existing approved assets (without overwriting `selected`) and cleared stale candidates on non-`top_up` round starts.
  - Rejected candidates from stale/superseded/cancelled/failed rounds (`409 frame_candidate_stale`) and wrong project/scene/node scopes (`404 frame_candidate_not_found`), kept idempotent re-selection and `> 2/3` early-review guards, exposed `top_up` on Desk job DTOs, included `file_path` in `deskAssetDto`, and enriched `asset_id` on `startFrame.selected`/`endFrame.selected` and `video`.
  - Automatically reset dependent downstream nodes (`start` -> `end`/`video`; `end` -> `video`, plus graph edges in `imageEdges`/`deskReferenceEdges`/`videoEdges`) and stopped active downstream jobs upon replacement.
  - Kept dispatch priorities and SQLite schema unchanged; added isolated test coverage in `server/tests/desk-select-frame-new-round.test.mts`.

## [Unreleased] - 2026-12-13 (`feat/canvas-auto-arrange`)

### Added
- **Canvas Auto Arrange, Auto-Connect Timeline/Release, & Delivery Node Refresh (`dashboard/src/lib/canvasArrange.ts`, `CinemaFlowCanvas`, `CinemaFlowLlmCanvas`, `TimelinePreviewNodeCard`, `ReleaseNodeCard`):**
  - Added an **Auto arrange** button next to **Fit** in both Studio canvases (`CinemaFlowCanvas` and `CinemaFlowLlmCanvas`). Layout runs deterministically from source tiers to output nodes using measured `.cf-node` dimensions, preserves scene order, prevents overlaps, fits/persists coordinates via the existing save mechanism (`nodePositions`), and preserves edges and node content.
  - Auto-connects eligible scene video nodes (`video_0..video_{N-1}`) in ascending scene order when adding **Timeline** or **Release** (single-pass deduplicated edges; empty scene graphs remain valid; user-deleted edges stay deleted).
  - Added a **Refresh** action with loading and error states on both `TimelinePreviewNodeCard` and `ReleaseNodeCard` to reload project video/asset state via `getToolProject` while preserving connections, scene order, local selections, and unsaved local edits.
  - Added deterministic unit coverage in `scripts/canvas-auto-arrange-tests.mts`.

## [Unreleased] - 2026-12-13 (`feat/worker-progress-status`)

### Added
- **Desk Job Status per-task worker progress & distribution (`server/src/tools.ts`, `server/src/cinemaJobs.ts`, `docs/desk-gateway.v1.openapi.yaml`):**
  - Added `subTasks` (`index`, stable `taskId`, `agentId`, `agentName`, `status`, `updatedAt`, `errorCode`, `errorMessage`) and `agentDistribution` (active non-terminal task count keyed by worker name) to `GET /api/desk/v1/projects/:id/jobs`, `GET /api/desk/v1/projects/:id/jobs/:jobId`, and `POST /api/desk/v1/projects/:id/jobs/:jobId/cancel` for both Desk and Cinema Manager jobs.
  - Preserved `agentId: null` / `agentName: null` when `queued`, tracked `reassigned` transitions across failover in `jobs_meta_json` and `updated_at` in `jobs_meta_json`/`results_json`, mapped `worker_timeout` to `timeout`, and documented `SubTaskStatus` / `SubTask` in `docs/desk-gateway.v1.openapi.yaml`.
  - Kept dispatch priority ordering (`freeQuotaPercent` -> `nonGmailEmail` -> ...) and SQLite schema unchanged.
- **Tests (`server/tests/desk-worker-progress.test.mts`):**
  - Added tests covering 6-slot jobs (`queued`, `running`, `agentDistribution`, `reassigned` failover with stable `taskId`/`index`, `succeeded`, `failed`, `timeout`, cancellation), `owner_id` query scoping, cross-project/owner access boundaries, and Cinema Manager DTO parity.
- **Deployment notes:** Server and OpenAPI change only (`server/`, `docs/desk-gateway.v1.openapi.yaml`); no database schema migration or production DB modification required.

## [Unreleased] - Desk Gateway

### Fixed
- Desk project reads expose the saved Studio production settings. Jobs inherit the configured candidate count and expose candidate assets and failure diagnostics.
- Desk reserves workers across independent scene jobs while preserving free quota and email priorities. Successful video retries replace the active clip and agent unless the caller requests `keep_existing` or candidate review.
- Gateway startup migrates legacy single-output Desk retries where the preceding job's clip is still active.
- Dispatch policy now tracks per-agent queued, running, unlinked job slots, and in-flight allocations (`getActiveProductionLoadMap` / `reserveInFlightDispatchSlots`), enforces a 4-task/agent soft cap and candidate spread across concurrent scenes strictly after Priority 1 (`freeQuotaPercent`) and Priority 2 (`nonGmailEmail`) across Desk, Manual, and Cinema Manager paths.
- Dispatch and failover now perform atomic per-task slot reservation (`reserveSingleDeskSlotTx` / `reserveMuseRoundRobinTx`) with a hard cap of `3` active (`queued + running`) tasks per agent, apply immediate worker cooldown on `lease_expired` / `job_timeout_300s` / retryable worker failures before slot-release wakeups, hold queued tasks waiting via `waitForProductionSlot` when all eligible agents are at cap or in cooldown while preserving Priority 1 (`freeQuotaPercent`) then Priority 2 (`nonGmailEmail`) among available agents, and harden `claimMessage` / `sweepExpiredLeases` / job timeout cleanup against duplicate lease delivery or stale slots.
- Deployment notes: Server-only change (`server/`); no database schema or migration changes required.

## [Unreleased] - 2026-12-13 (`feat/canvas-video-ports`)

### Changed
- **Cinema Flow Video Delivery Ports & Edge Colors**:
  - Added a dedicated bottom output port (`.cf-port-out-bottom.cf-port-timeline`) on Video nodes for `Video → Timeline / Release` wiring, keeping the right-side output port dedicated exclusively to `Video → Video` reference connections.
  - Moved the input ports of `TimelinePreviewNodeCard` and `ReleaseNodeCard` to the top edge (`.cf-port-in-top`).
  - Colored `Video → Timeline` edges `#38bdf8` (sky) and `Video → Release` edges `#34d399` (emerald) with vertical bezier curves, keeping reference edges `#a855f7` (purple) across saved edges, manual wiring, and **Nối tất cả video** in both `CinemaFlowCanvas` and `CinemaFlowLlmCanvas`.

## [Unreleased] - 2026-12-13 (`feat/timeline-buffer`)

### Added
- **Timeline Preview Pre-Buffering & Real-Time Scrubbing**:
  - Added `dashboard/src/lib/timelineBuffer.ts` (`computeBufferPriorityOrder`, `TimelineBlobCache`) to pre-fetch video clips as in-memory `blob:` URLs, prioritizing the active clip and its two immediate neighbors (`±1`) before background-loading remaining clips within a 128 MB LRU memory budget (protecting active + neighbor clips from eviction and revoking evicted `blob:` URLs).
  - Updated `TimelinePreviewNodeCard` to scrub in real time during pointer drag, abort lower-priority background fetches in favor of the latest scrubbed position, reuse cached `blob:` URLs, display buffer progress (`Đệm X/Y`), and show a `Đang tải khung hình...` indicator when a frame is not yet ready.
- **Tests**: Added priority-ordering and LRU memory-eviction tests in `scripts/canvas-timeline-tests.mts`.

### Fixed
- Enforced strict 128 MiB cap in `TimelineBlobCache.set` (rejecting oversized clips or when protected neighbors leave no evictable room) and skipped failed/budget-rejected clips in `TimelinePreviewNodeCard` so pre-buffering never loops or blocks subsequent clips while still falling back to original URL playback.

## [Unreleased] - 2026-12-13 (`feat/timeline-preview-node`)

### Added
- **Preview Timeline Node (`timeline_preview`)**:
  - Added `+ Timeline` button in canvas topbar (max 1 per canvas, deletable and persistent via `timelinePreview` in `CinemaFlowProjectState`) in both `CinemaFlowCanvas` and `CinemaFlowLlmCanvas`.
  - Created `TimelinePreviewNodeCard` (`dashboard/src/components/studio/TimelinePreviewNodeCard.tsx`) and timeline math utilities (`dashboard/src/lib/timelinePreview.ts`) with port-to-port wiring, one-click **Nối tất cả video**, continuous sequential playback from video 1 to end, Play/Pause control, unified timeline scrubber with clip boundary markers, and live status for unready/rendering clips.
  - Always orders connected clips by `sceneIndex` ascending regardless of edge or render completion order, and preloads clip metadata durations for accurate cross-boundary seeking.
- **Tests**: Added `scripts/canvas-timeline-tests.mts`.

### Fixed
- Clamped `onTimeUpdate` on non-final timeline segments just below the clip boundary and ignored `timeupdate` when `video.ended` is true, preventing premature segment switching before `onEnded` advances to the next clip.

### Deployment Notes
- Frontend-only change (`dashboard/`); no database schema or migration changes required.

## [Unreleased] - 2026-12-12 (`feat/canvas-calendar`)

### Added
- **Calendar Transfer Integration (`Chuyển qua Calendar`)**:
  - Added server proxy endpoints `GET /api/calendar/tasks` and `POST /api/calendar/tasks/:taskId/upload` in `server/src/calendar.ts` (configurable via `CALENDAR_API_URL` / `CALENDAR_API_TOKEN`, default `http://192.168.10.132:59592`), enforcing 256 MB/file limit, sending one multipart file per request with `category=clips`, preserving target on HTTP `409`, and forwarding HTTP error status + response body.
  - Enabled **Chuyển qua Calendar** on `ReleaseNodeCard` in both `CinemaFlowCanvas` and `CinemaFlowLlmCanvas` with `CalendarTransferModal`: auto-matches project name against Calendar tasks (single match shows name + `TASK_ID` confirmation; zero/multiple matches open Select2-style searchable task selector), uploads finalized connected videos only after explicit confirmation, and displays `TASK_ID` + per-file results.
- **Tests**: Added `server/tests/calendar-release.test.mts` and `scripts/calendar-transfer-tests.mts`.

### Fixed
- Calendar uploads report success only on a direct HTTP 200 response from the upload endpoint. Redirects and other statuses report the upstream code and response.

## [Unreleased] - 2026-12-12 (`feat/canvas-release`)

### Added
- **Canvas Header Reorganization**: Grouped canvas topbar actions (`+ Tài sản`, `+ Release`), status/zoom controls, and project/panel buttons into structured `.cf-topbar-group` clusters with dividers in both `CinemaFlowCanvas` and `CinemaFlowLlmCanvas`.
- **Release Node (`release`)**:
  - Added `+ Release` button in canvas header (enforced maximum 1 Release node per canvas; can be deleted and re-created).
  - Supports connecting multiple `video_*` nodes into `release` via port-to-port wiring or one-click "Nối tất cả video", plus edge deletion.
  - Added **Download ZIP**: packs only finalized (`file_path` locked) videos from connected video nodes using pure-TS Store ZIP (`dashboard/src/lib/releaseZip.ts`), named by node (`<SCENE_ID>_VIDEO.<ext>`) with case-insensitive collision deduplication (`_2`, `_3`, ...).
  - Added **Chuyển qua Calendar** button (temporarily disabled with explicit note: waiting for CLI/API for target `03_visuals`).
  - Reconciled Release node position, `videoEdges`, and `pendingConnectFrom` on storyboard regeneration/replacement in both canvases.
- **Tests**: Added `scripts/canvas-release-tests.mts`.

### Deployment Notes
- Frontend-only change (`dashboard/`); no database schema or migration changes required.
