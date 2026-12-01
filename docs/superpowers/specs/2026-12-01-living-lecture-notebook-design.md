# Thiết Kế Kỹ Thuật: Living AI Lecture Notebook (Samsung Galaxy Tab S10+ 5G)

- **Ngày lập:** 2026-12-01
- **Trạng thái:** Draft (Đang qua bước Builder Check trước khi trình duyệt)
- **Phạm vi dự án:** Ứng dụng Android độc lập tối ưu riêng cho **Samsung Galaxy Tab S10+ 5G**

---

## 1. Ý Định & Lý Do Cốt Lõi (Intent & Why)

Trong các giờ giảng trên lớp hoặc phòng họp trực tiếp — đặc biệt là các môn **Khoa học máy tính / Lập trình** (nơi giảng viên nói trộn liên tục tiếng Việt với thuật ngữ tiếng Anh, đọc mã nguồn, công thức độ phức tạp thuật toán) và các môn **Tiếng Anh** — việc cắm cúi ghi chép khiến người học bị phân tán sự chú ý, không thể lắng nghe và tư duy trọn vẹn theo mạch giảng.

**Living AI Lecture Notebook** biến chiếc **Samsung Galaxy Tab S10+ 5G** đặt trên bàn học thành một "trang vở sống động tự biên tập" ở tần số quét **120Hz**:
1. **Rảnh tay 100% trong giờ giảng (Hands-free Autopilot):** Người học chỉ bấm bắt đầu một lần và toàn tâm lắng nghe giảng viên.
2. **Tự động hiểu cấu trúc & Biên tập có chuyển động rõ ràng:** AI lắng nghe theo thời gian thực, tự phân loại đâu là tiêu đề (`# H1`, `## H2`, `### H3`), đoạn văn (**in đậm**, *in nghiêng*, `inline code`, liên kết), danh sách, hộp ghi chú nhấn mạnh (callout), khối mã nguồn (`code block`), và công thức toán học LaTeX (`$...$`, `$$...$$`). Khi AI thêm mới, chèn bổ sung vào mục cũ, hoặc gạch bỏ một ý giảng viên vừa đính chính nhầm lẫn, trang vở diễn hoạt mượt mà (quét nét gạch ngang → dừng nhịp → thu gọn biến mất; trượt mở nhẹ nhàng khi xuất hiện) mà không bao giờ làm nhảy vị trí mắt người đọc.
3. **Lưu trữ cục bộ ngay trong ứng dụng trước tiên:** Mọi bài giảng và tệp ghi âm gốc được quản lý an toàn ngay trên bộ nhớ máy tính bảng, sẵn sàng để xem lại, chạm nghe lại từng mốc âm thanh và chỉnh sửa hậu kỳ bằng bút S Pen hoặc bàn phím.

---

## 2. Mục Tiêu, Phi Mục Tiêu & Điều Tối Kỵ (Goals, Non-Goals, Anti-Goals)

### Mục tiêu (Goals) — *Theo yêu cầu của người dùng*
- **Thu âm giảng đường bền bỉ 3+ giờ:** Thu qua microphone của Tab S10+ 5G trong lớp học / phòng họp (khoảng cách giảng viên 3–8m), hoạt động xuyên suốt kể cả khi màn hình tắt, khóa máy, hoặc chia đôi màn hình (Samsung Multi-Window / DeX) để đọc tài liệu PDF.
- **Không mất dữ liệu khi rớt mạng hay sập nguồn:** Lưu âm thanh gốc nén nhẹ xuống máy trước, tự xếp hàng đợi gửi bù khi sóng 5G/Wi-Fi chập chờn.
- **Độ chính xác chuyên ngành cao qua cổng AI tự host:** Kết nối tới dịch vụ OpenAI-compatible tự host trên máy chủ Ubuntu của người dùng (`gemini-4-hydrogen-low` & `gemini-4-hydrogen-medium`), giữ nguyên thuật ngữ tiếng Anh CNTT, dựng đúng cú pháp code và công thức Toán.
- **Chuyển động biên tập 120Hz có hồn:**
  - *Xuất hiện / Chèn dòng:* Mở khoảng trống và trượt hiện mượt mà kèm dấu hiệu nhận biết nhẹ.
  - *Xóa / Đính chính ý:* Quét đường gạch ngang qua chữ → dừng ngắn để mắt kịp hiểu nội dung nào vừa bị loại bỏ → thu hẹp chiều cao và mờ dần biến mất.
- **Quản lý & Chỉnh sửa trong ứng dụng:** Tổ chức ghi chú theo môn học / buổi học ngay trên Tab S10+, tìm kiếm nhanh offline, nghe lại đoạn ghi âm tương ứng với từng ý, và chỉnh sửa lại nội dung sau buổi học.

### Phi mục tiêu (Non-Goals) — *Đã thống nhất loại khỏi phạm vi*
- **Không xây dựng ứng dụng Windows / Desktop hay iOS:** Chỉ tập trung duy nhất cho Android (tối ưu cho Samsung Galaxy Tab S10+ 5G).
- **Không thu âm nội bộ cuộc gọi / Google Meet / Zoom trên Android:** Chỉ thu âm thanh môi trường thực tế qua microphone trong lớp học / phòng họp.
- **Không đồng bộ đám mây sang Notion API / Obsidian bên thứ ba ở giai đoạn đầu:** Lưu trữ cục bộ ngay trong ứng dụng trước tiên (có hỗ trợ xuất/sao chép Markdown thuần khi cần).
- **Không chạy mô hình LLM/Whisper nặng trực tiếp trên chip máy tính bảng:** Chỉ chạy bộ lọc khoảng lặng siêu nhẹ (VAD) trên máy; phần nhận diện ngôn ngữ và cấu trúc hóa đẩy về Ubuntu server tự host.

### Điều tối kỵ (Anti-Goals — Nếu xảy ra coi như thất bại thiết kế)
- **Nháy toàn trang hoặc nhảy vị trí cuộn (Viewport Scroll Jump):** Khi người học đang cuộn lên đọc lại định lý ở mục trên mà AI cập nhật mục dưới (hoặc chèn ý bổ sung vào mục phía trên), màn hình tuyệt đối không được giật hay tự kéo tuột đi chỗ khác.
- **Lạm dụng hiệu ứng gạch ngang gây rối mắt:** Tuyệt đối không chạy animation gạch ngang cho những thay đổi câu chữ/dấu câu nhỏ nhặt; chỉ gạch ngang khi thực sự loại bỏ thông tin sai hoặc rút gọn các dòng nháp thành khối kiến thức hoàn chỉnh.
- **Tràn 19.2 GB ổ `C:` hoặc treo 16 GB RAM trên laptop phát triển:** Quy trình biên dịch không được đổ bộ nhớ đệm mặc định vào `C:\Users\Chouwzi\` hay ép chạy Android Emulator.

---

## 3. Ràng Buộc Thực Tế (Constraints)

1. **Thiết bị chạy ứng dụng (Target Hardware & OS):**
   - **Samsung Galaxy Tab S10+ 5G:** SoC `MediaTek Dimensity 9300+` (4 nhân Cortex-X4 + 4 nhân Cortex-A720, GPU Immortalis-G720), **12 GB RAM**, màn hình `12.4"` (`2800 × 1752`, tỷ lệ `16:10`, tần số quét **120Hz**), bút S Pen, kết nối 5G/Wi-Fi.
   - **Hệ điều hành:** Android 15 / 16 (API 35/36) kèm cơ chế quản lý pin ngầm **Samsung One UI Freecess** (tự động đóng băng WebView renderer hoặc thu hồi Activity nền nếu không tách riêng dịch vụ Foreground).
2. **Máy trạm phát triển (Developer Workstation):**
   - Windows 11, `Intel Core i9-13900HX`, `RTX 4070 8GB`, **16 GB RAM** (ngưỡng nhạy cảm nếu bật nhiều tiến trình JVM/IDE nặng).
   - Ổ `C:` chỉ còn **19.2 GB trống**; ổ `D:` còn **252.6 GB trống** và đã cài sẵn `Android SDK (API 31, 34, 35, 36)` tại `D:\Dev\Android\Sdk`, `Flutter 3.44.8` tại `D:\Dev\flutter`, `OpenJDK 21`, `Bun`, `Node.js`, `ADB`.
3. **Hạ tầng AI Backend (Đã kiểm chứng thực nghiệm):**
   - Giao thức OpenAI-compatible `POST /v1/chat/completions` triển khai trên máy chủ Ubuntu của người dùng, hỗ trợ trường `input_audio` (`ogg` Opus `16 KB / 6s`, `m4a` AAC `24 KB / 6s`, `mp3`, `wav`).
   - `gemini-4-hydrogen-low`: TTFT **2.25s** / tổng **2.53s** (mảnh 6s); TTFT **4.81s** / tổng **6.18s** (bài giảng 37.5s) — đạt độ chính xác 100% trên bài test thuật ngữ CNTT Việt–Anh + code `C++` + công thức `$O(\log n)$`.
   - `gemini-4-hydrogen-medium`: TTFT **7.31s** / tổng **9.36s** (bài giảng 37.5s).
   - Loại bỏ `gemini-4-hydrogen-xhigh` (TTFT 16.5s–31.7s) khỏi luồng xử lý bài giảng trực tiếp.

---

## 4. Các Phương Án Đã Khảo Sát & Phán Quyết (Approaches)

Hội đồng nghiên cứu & phản biện đối kháng đã chấm điểm 3 phương án thực tế trên thang 60:

1. **Phương án A — Flutter 3.44 (Impeller 120Hz) + Kotlin Audio Service (44.0 / 60 — Loại):**
   - *Ưu điểm:* Tận dụng sẵn Flutter ở ổ `D:`, vẽ `CustomPainter` + `flutter_math_fork` không cần DOM.
   - *Lý do loại:* Vấp phải "bẫy 10 tuần làm lại Notion" khi người học cần sửa bài sau giờ học (chạm vào công thức làm bung mã raw TeX gây nhảy dòng, không bôi đen xuyên nhiều block, xung đột vùng gõ Telex và S Pen Scribble); đồng thời khi chạy ngầm, `FlutterEngine` bị tách khỏi Activity nên đằng nào cũng phải viết toàn bộ Audio + VAD + SQLite + HTTP bằng Kotlin.
2. **Phương án B — Pure Native Kotlin + Jetpack Compose (36.0 / 60 — Loại):**
   - *Ưu điểm:* Đồng nhất 100% ngôn ngữ Kotlin, xử lý vòng đời Android gốc tốt nhất.
   - *Lý do loại:* Hệ sinh thái hiển thị Toán LaTeX thuần Compose còn non trẻ (nhúng qua `InlineTextContent` thành hộp cứng không tự ngắt dòng gây tràn màn hình với công thức dài), thiếu bộ tô màu cú pháp chuẩn TextMate cho C++, và tổ hợp Gradle + KSP + Compose Compiler ngốn 12–15 GB RAM trên máy trạm 16 GB RAM.
3. **Phương án C — Thin Native Kotlin `View` Shell + Direct 120Hz `android.webkit.WebView` (TipTap/ProseMirror + KaTeX + Shiki) + Kotlin Autonomous `ForegroundService` (56.0 / 60 — Người dùng đã chốt chọn):**
   - *Ưu điểm:* `android.webkit.WebView` đặt trực tiếp trên `Activity` thuần View hợp thành thẳng qua `SurfaceFlinger` ở đúng **120Hz** (không qua lớp trung gian PlatformView của Flutter); thừa hưởng chuẩn vàng **KaTeX** (Toán) + **Shiki** (Code) + **TipTap/ProseMirror** (trình soạn thảo khối kiểu Notion hoàn chỉnh); toàn bộ luồng sống còn (Mic → VAD → Opus → Room SQLite → HTTP) nằm gọn trong Kotlin Service bất tử dưới nền; 95% thời gian phát triển UI chạy bằng **VS Code + Bun/Vite HMR (`<450 MB RAM`)** qua `adb reverse`, bảo vệ tuyệt đối ổ `C:` và 16 GB RAM.
   - *Đánh đổi & Điều kiện bắt buộc:* Tốn thêm ~180–250 MB RAM trên Tab S10+ cho tiến trình Chromium (rất nhỏ so với 12 GB RAM của máy), và bắt buộc áp dụng 5 cơ chế gia cố kỹ thuật nêu tại Mục 5.

---

## 5. Thiết Kế Chi Tiết Hệ Thống

> Quy ước ghi nhận quyết định: Các mục gắn nhãn **[Người dùng chốt]** là yêu cầu trực tiếp từ người dùng; các mục gắn nhãn **[Quyết định kỹ thuật]** là lựa chọn thiết kế của kiến trúc sư để đảm bảo hiệu năng, độ bền và chống lỗi.

### 5.1. Quy hoạch bảo vệ máy trạm phát triển `[Quyết định kỹ thuật]`
- Toàn bộ mã nguồn đặt tại `e:\Projects\VoiceNote` (gồm `android-app/` cho vỏ Kotlin + Service và `web-canvas/` cho giao diện Vite + TipTap + TypeScript).
- Tập lệnh khởi tạo môi trường (`scripts/env-setup.ps1`) cấu hình cục bộ cho dự án:
  - Chuyển `GRADLE_USER_HOME=D:\Caches\gradle`, `ANDROID_USER_HOME=D:\Caches\android`, `BUN_INSTALL_CACHE_DIR=D:\Caches\bun` sang ổ `D:` (trống 252 GB) để không ghi vào 19.2 GB còn lại của ổ `C:`.
  - Giới hạn bộ nhớ trong `gradle.properties`: `org.gradle.jvmargs=-Xmx1536m -XX:MaxMetaspaceSize=512m` và `kotlin.daemon.jvm.options=-Xmx768m`.
  - Không thêm thư viện Jetpack Compose vào `android-app/` để giữ thời gian build APK tối thiểu; sau khi cài APK nền lên Tab S10+ qua `adb`, tắt daemon (`gradlew --stop`) và phát triển giao diện trực tiếp qua `adb reverse tcp:5173 tcp:5173` ở chế độ dev (bản release đóng gói tĩnh toàn bộ bundle Vite vào `app/src/main/assets/web/` phục vụ qua `WebViewAssetLoader`).

### 5.2. Tổ chức màn hình & Luồng tương tác trên Tab S10+ 5G (12.4" 16:10)
1. **Không gian Quản lý Môn học & Bài giảng (`[Người dùng chốt]` lưu trữ trong app + `[Quyết định kỹ thuật]` cấu trúc 2 cấp):**
   - Thanh bên (Sidebar có thể thu gọn trên màn hình ngang 12.4"):
     - Danh sách **Môn học (Courses)**, ví dụ: *Cấu trúc dữ liệu & Giải thuật*, *Lập trình Hướng đối tượng*, *Academic English*. Mỗi môn cho phép nhập tùy chọn một dòng **Từ vựng gợi ý (Glossary / Context Hint)** ngắn (ví dụ: `BST, AVL, Red-Black Tree, pointer, Big-O`) để nạp kèm vào prompt giúp AI bắt thuật ngữ chuẩn tuyệt đối ngay từ câu đầu tiên.
     - Ô **Tìm kiếm toàn văn (Offline FTS5 Search)** tìm tức thì xuyên suốt tiêu đề và nội dung mọi buổi học (hỗ trợ cả gõ tiếng Việt có dấu, không dấu và ký hiệu như `O(log n)`, `nullptr`).
     - Mục **Cài đặt Máy chủ AI (Server Settings):** Cho phép nhập `Base URL` (mặc định có thể điền IP LAN / tên miền Cloudflare Tunnel trỏ về cổng `:8045/v1` trên Ubuntu server), `API Key`, tên model ghi trực tiếp (`gemini-4-hydrogen-low`) và tên model biên tập (`gemini-4-hydrogen-medium`), kèm nút **"Kiểm tra kết nối & độ trễ"**.
2. **Không gian "Trang Vở Sống Động" (Lecture Canvas):**
   - **Thanh trạng thái mảnh phía trên:** Chấm đỏ báo đang ghi + biểu đồ sóng âm thanh nhỏ (để liếc mắt biết mic vẫn thu tốt), đồng hồ thời lượng `[00:42:18]`, huy hiệu trạng thái mạng (`Trực tuyến` hoặc `Offline: Đang lưu hàng đợi 4 đoạn`), nút `Tạm dừng / Kết thúc buổi học`, và nút chuyển chế độ `Chỉnh sửa / Xuất Markdown` sau khi kết thúc.
   - **Trang tài liệu chính (`[Người dùng chốt]`):** Cột nội dung chuẩn kiểu Notion canh giữa thoáng mắt trên màn hình 12.4", tự động phân cấp `# H1`, `## H2`, `### H3`, văn bản giàu định dạng (**đậm**, *nghiêng*, `inline code`, [link](https://example.com)), danh sách chấm/số, hộp nhấn mạnh `callout`, khối `code` tô màu cú pháp kèm nút sao chép, và công thức Toán KaTeX nội dòng/khối. Mỗi khối có mốc thời gian nhỏ `[41:52]` ở lề phải khi chạm nhẹ — bấm vào sẽ phát lại đúng câu giảng viên nói tại thời điểm đó qua trình phát âm thanh nổi bên dưới.
   - **Dải lắng nghe trực tiếp dưới đáy (`[Quyết định kỹ thuật]`):** Hiển thị nhẹ nhàng 1 dòng câu nói thô vừa nhận diện xong để người học đối chiếu tức thời nếu vừa lỡ nhịp nghe, tách biệt khỏi vùng bài giảng đã cấu trúc phía trên.
   - **Hành vi cuộn thông minh (`[Quyết định kỹ thuật]`):** Khi người học đang ở cuối trang, màn hình tự cuộn êm theo dòng ghi chú mới; ngay khi người học vuốt ngược lên để xem lại phần trước, chế độ tự cuộn tạm ngưng ngay lập tức (giữ cứng khung nhìn `0.0px` dịch chuyển) và hiện nút nổi nhỏ `"↓ Quay lại đoạn đang giảng"`.

### 5.3. Tầng Thu Âm Giảng Đường, Lọc VAD & Lưu Trữ Ogg Opus (`LectureCaptureService`) `[Quyết định kỹ thuật]`
Toàn bộ luồng thu âm, cắt đoạn, lưu cơ sở dữ liệu và gửi mạng chạy hoàn toàn độc lập bên trong **Kotlin `ForegroundService`** (`foregroundServiceType="microphone"`), không phụ thuộc vào vòng đời của `WebView`:
- **Tối ưu thu xa 3–8m trong phòng học:**
  - Khởi tạo `AudioRecord` với `MediaRecorder.AudioSource.VOICE_RECOGNITION` (dự phòng `UNPROCESSED`), `16,000 Hz`, Mono, `PCM_16BIT`.
  - Chủ động tắt `AutomaticGainControl` và `NoiseSuppressor` mặc định của phần cứng OEM (tránh hiện tượng làm bệt dấu hỏi/ngã tiếng Việt và nuốt âm gió tiếng Anh ở khoảng cách xa).
  - Xử lý tín hiệu số (DSP) nội bộ bằng Kotlin/C++ nhẹ: bộ lọc thông cao **80 Hz Butterworth bậc 2** (loại tiếng ù điều hòa/quạt trần và tiếng gõ bút lên bàn) kết hợp bộ chuẩn hóa âm lượng mềm **RMS Normalizer** (mục tiêu `-18 dBFS`, trần khuếch đại `+15 dB`, giới hạn mềm `-1 dBFS`).
  - Đăng ký `AudioRecordingCallback` kiểm tra `isClientSilenced`: nếu hệ thống tạm thời làm câm mic (ví dụ người dùng bật trợ lý giọng nói khác), phát cảnh báo rõ trên thanh thông báo và tạm ngưng cắt đoạn rỗng.
  - Giữ `PARTIAL_WAKE_LOCK` (giới hạn an toàn 4 giờ) và hướng dẫn bật quyền *Pin → Không giới hạn (Unrestricted)* cho ứng dụng ở lần mở đầu tiên để chống cơ chế Samsung One UI Freecess.
- **Cắt đoạn thông minh bằng Silero VAD v5 (`onnxruntime-android`):**
  - Chạy mô hình `silero_vad.onnx` (cửa sổ `32ms` = 512 mẫu ở 16kHz, tốn `<0.3%` CPU).
  - Ngưỡng bắt đầu giọng nói `p >= 0.45`, kết thúc `p < 0.30`, đệm đầu **250ms pre-roll** (không làm mất phụ âm đầu câu và không gây lặp chữ ở ranh giới như kiểu cắt chồng lấn cố định).
  - Độ dài đoạn tối thiểu `5.0s`; vùng cắt ưu tiên `8.0s – 19.0s` ngay tại khoảng nghỉ tự nhiên giữa câu (`>= 350ms`, giảm tuyến tính xuống `>= 180ms` khi giảng viên nói liên tục gần mốc 19s).
  - Trần cứng `20.0s`: nếu giảng viên nói liền mạch không nghỉ suốt 20s, cắt tại khung 32ms có năng lượng thấp nhất trong khoảng `[19s, 20s]` và gắn cờ `overlap_ms = 500` cho đoạn kế tiếp.
  - Khi giảng viên im lặng viết bảng `>= 2.5s`: đẩy ngay đoạn tiếng nói đang chờ (nếu `>= 1.5s`) đi xử lý rồi tạm nghỉ, không gửi khoảng lặng lên server.
- **Nén âm thanh kép chuẩn Ogg Opus (Chỉ ~10 MB / giờ học):**
  - Mã hóa PCM 1 lần qua JNI `libopus` (`22 kbps` VBR VoIP/Audio profile) xuất đồng thời ra 2 nơi:
    1. **Tệp lưu trữ xuyên suốt `lecture_master.ogg`:** Đóng gói trang Ogg chuẩn RFC 7845 và gọi `fsync()` mỗi **1.0 giây** (nếu máy sập nguồn ở phút 179 vẫn bảo toàn nguyên vẹn 179 phút ghi âm và tua phát tức thì qua Media3 `ExoPlayer`).
    2. **Mảnh gửi AI `chunk_<seq>.ogg` (`~16–55 KB`):** Ghi vào thư mục đệm và thêm bản ghi `PENDING` vào bảng `chunk_outbox` trong SQLite trước khi gửi mạng (xóa mảnh lẻ sau khi AI xử lý thành công vì đã có `lecture_master.ogg`).

### 5.4. Cơ Sở Dữ Liệu Cục Bộ (`Room` + `sqlite-bundled` WAL + `@Fts5`) `[Quyết định kỹ thuật]`
Sử dụng `androidx.sqlite:sqlite-bundled` (chế độ `WAL`) để đảm bảo có sẵn `FTS5` đồng nhất trên mọi bản ROM Android:
- `courses`: `id`, `title`, `color_hex`, `glossary_hint`, `created_at`, `updated_at`.
- `lectures`: `id`, `course_id`, `title`, `started_at`, `ended_at`, `duration_ms`, `audio_path`, `recording_state` (`RECORDING | PAUSED | COMPLETED`).
- `blocks`: `id` (ví dụ `b_001`), `lecture_id`, `sort_key` (chỉ mục phân thứ tự kiểu chuỗi phân đoạn giúp chèn giữa 2 block bất kỳ mà không phải đánh số lại cả bảng), `type` (`h1 | h2 | h3 | paragraph | bullet | numbered | callout | code | math | divider | audio_bookmark`), `content_md`, `code_lang`, `audio_start_ms`, `audio_end_ms`, `status` (`draft | stable | retracted | user_locked`), `superseded_by`, `revision` (số nguyên tăng dần cho khóa CAS), `updated_at`.
- `chunk_outbox`: `seq`, `lecture_id`, `chunk_path`, `start_ms`, `end_ms`, `overlap_ms`, `raw_transcript`, `retry_count`, `status` (`PENDING | IN_FLIGHT | DONE | BOOKMARKED`).
- `blocks_fts`: Bảng ảo `@Fts5` lập chỉ mục nội dung đã chuẩn hóa chữ thường + bỏ dấu phụ (bao gồm `đ -> d`) song song với bản gốc có dấu để tìm kiếm tức thì.

### 5.5. Giao Thức AI Biên Tập Thời Gian Thực (`Single Live Writer + Idle CAS Consolidator`) `[Quyết định kỹ thuật]`
Thiết kế này loại bỏ hoàn toàn lỗi xung đột ghi đè chéo (race condition) khi dùng 2 mô hình:

1. **Luồng Ghi Trực Tiếp Duy Nhất (`gemini-4-hydrogen-low`):**
   - Mỗi mảnh trong `chunk_outbox` được worker tuần tự (`OkHttp` HTTP/2–HTTP/3) gửi lên `POST <baseUrl>/v1/chat/completions` với `input_audio` (`format: "ogg"`).
   - **Ngữ cảnh trượt gọn nhẹ (~1,500 tokens — giữ độ trễ ổn định ~2.5s suốt 3 tiếng):**
     - Phần đầu tĩnh (tận dụng bộ nhớ đệm KV-cache của server): Quy tắc định dạng + `glossary_hint` của môn học.
     - Phần động: Cây dàn ý gọn gồm `(id, title)` của toàn bộ các `# H1 / ## H2` từ đầu buổi (để AI biết chèn bổ sung vào mục cũ nếu giảng viên quay lại ý trước) + toàn văn 15 block đang hoạt động gần nhất + cờ `open_construct` (nếu block cuối là hộp `code` chưa đóng hết ngoặc `{}` hoặc công thức Toán đang đọc dở).
   - **Tập lệnh JSON Block Patch Ops trả về:**
     - `raw_transcript`: câu chép lời nguyên văn của mảnh âm thanh hiện tại.
     - `ops`: mảng các thao tác nguyên tử:
       - `append_block { type, md, lang? }`: thêm khối mới vào cuối bài.
       - `insert_after { after_id, type, md, lang? }`: chèn khối mới ngay sau một khối đã có (ví dụ bổ sung chú ý vào mục `## H2` phía trên).
       - `append_lines { id, md }`: nối tiếp các dòng code hoặc vế công thức Toán vào khối đang mở (xử lý trọn vẹn trường hợp giảng viên đọc chậm 1 hàm C++ dài qua 3–4 nhịp nghỉ mà không bị xé lẻ thành 3 hộp code gãy).
       - `update_block { id, md }`: tinh chỉnh nhẹ câu chữ / hoàn thiện ký hiệu ngay tại chỗ (chuyển tiếp mượt, **không** gạch ngang).
       - `retract_block { id, reason, replacement? }`: đánh dấu loại bỏ một ý nhầm lẫn (khi giảng viên đính chính *"à nhầm..."*) hoặc thay thế dòng nháp thô bằng khối công thức/định nghĩa hoàn chỉnh — **kích hoạt hiệu ứng gạch ngang 120Hz**.
2. **Bộ Kiểm Duyệt Chống Nháy Phía Client (Anti-Flicker Gatekeeper):**
   - Tuyệt đối bỏ qua mọi lệnh AI nhắm tới block có `status == "user_locked"` (block người dùng đã tự tay sửa).
   - **Cổng đo độ tương đồng Jaccard (`> 0.65`):** Nếu AI phát lệnh `retract_block` kèm `replacement` nhưng nội dung mới giống trên 65% từ khóa và giữ nguyên các con số/toán tử so với câu cũ (tức chỉ trau chuốt văn phong), ứng dụng tự động hạ xuống `update_block` êm ái thay vì lạm dụng hiệu ứng gạch ngang. Hiệu ứng gạch ngang chỉ thực thi khi có sự thay đổi thực chất về ngữ nghĩa, con số, độ phức tạp thuật toán hoặc gộp nhiều dòng nháp thành 1 khối cấu trúc.
   - **Gộp hàng đợi khi mất mạng 5G:** Nếu hàng đợi `PENDING` dồn `> 4` mảnh (do đi vào tầng hầm / rớt sóng), worker tự động ghép các tệp `.ogg` liền kề thành gói tối đa `30s` trước khi gửi để bắt kịp bài giảng nhanh gấp đôi mà không làm nghẽn GPU của Ubuntu server. Nếu 1 mảnh lỗi quá 3 lần liên tiếp, tự chèn 1 khối `[mm:ss] Đánh dấu âm thanh (Chạm để nghe / Thử lại)` và đi tiếp, không bao giờ làm tắc các mảnh phía sau.
3. **Luồng Chuốt Cấu Trúc Lúc Nghỉ (`gemini-4-hydrogen-medium` + Khóa CAS):**
   - Chỉ kích hoạt khi giảng viên ngừng nói viết bảng `>= 5.0 giây` (và đang có `>= 3` khối `draft` chưa chuốt) hoặc một lần khi bấm **Kết thúc buổi học**.
   - Ghi nhận trước mã `revision` của các khối `draft` đầu vào; khi `hydrogen-medium` trả kết quả gộp/chuẩn hóa (`# H2`, `callout`, hộp `code` sạch), SQLite kiểm tra **Compare-And-Swap (`expected_revision`)** trong một giao dịch nguyên tử — nếu trong lúc chờ mà giảng viên nói tiếp khiến `hydrogen-low` đã cập nhật bất kỳ khối nguồn nào, bản gộp cũ bị hủy bỏ an toàn.

### 5.6. Động Cơ Hiển Thị 120Hz, Diễn Hoạt & Soạn Thảo Hậu Kỳ (`web-canvas/`) `[Quyết định kỹ thuật]`
- **Công nghệ lõi:** **TipTap / ProseMirror** + **KaTeX `0.16.x`** (dựng Toán đồng bộ không giật trang, kèm bước kiểm thử nháp `katex.renderToString` — nếu công thức nhiều mảnh chưa đóng đủ ngoặc thì hiện dạng mã đơn cách sạch sẽ, khép đủ mới bung công thức Toán) + **Shiki (`shiki/core` với JS RegExp engine)** tô màu chuẩn VS Code cho `cpp`, `c`, `python`, `java`, `javascript`, `typescript`, `sql`, `bash`.
- **Tách đôi chế độ Chống nhảy cuộn tuyệt đối (`0.0px` Scroll Jump):**
  - *Trong lúc đang thu âm (`Live Mode`):* Đặt `editor.setEditable(false)` (`contenteditable="false"`). Việc này mở khóa cơ chế **`overflow-anchor: auto`** gốc của nhân Chromium bám chặt vào phần tử `.block[data-id]` đang nằm trên màn hình, kết hợp `content-visibility: auto` cho các khối ngoài vùng nhìn để duy trì tốc độ khung hình **120fps (`<8.33ms`/frame)** kể cả khi bài giảng dài 300+ khối.
  - *Sau buổi học (hoặc khi người dùng chủ động bật sửa):* Chuyển `editor.setEditable(true)`, đánh dấu khối vừa sửa thành `user_locked` dưới SQLite. Các khối Toán và Code được bọc thành `NodeView` nguyên tử (`atom: true`) sửa qua khung xem trước riêng; đặt `spellcheck="false" autocorrect="off"` và chặn plugin can thiệp khi `view.composing == true` để gõ tiếng Việt Telex trên bàn phím Samsung và viết bút S Pen không bao giờ bị nhân đôi âm tiết.
- **Biên đạo Animation 120Hz thuần GPU Compositor (Web Animations API + FLIP):**
  1. **Chèn / Xuất hiện khối mới (`append_block`, `insert_after`):** Đo vị trí các khối kế tiếp, áp dụng kỹ thuật **FLIP (`transform: translateY`)** đẩy nhẹ các khối dưới xuống trên tầng GPU, đồng thời khối mới trượt hiện (`opacity: 0 -> 1`, `translateY(8px -> 0)` trong `260ms` `cubic-bezier(0.22, 1, 0.36, 1)`) kèm vạch sáng dịu ở lề trái mờ dần trong `900ms`.
  2. **Gạch ngang & Thu gọn biến mất (`retract_block`):**
     - **Pha 1 — Quét gạch ngang (350ms):** Đo khung bao thực tế của từng dòng chữ trong khối bằng `Range.getClientRects()` đúng 1 lần (không can thiệp DOM văn bản), phủ các thanh `<span class="strike-bar">` lên từng dòng và chạy tuần tự `transform: scaleX(0 -> 1)` (`transform-origin: left center`).
     - **Pha 2 — Nhịp dừng nhận thức (400ms):** Giữ nguyên đường gạch ngang với độ mờ khối giảm nhẹ xuống `0.55` để nếu người học liếc mắt xuống vẫn đọc kịp ý nào vừa bị gạch bỏ.
     - **Pha 3 — Khép khoảng trống & Biến mất (250ms):** Mờ hẳn khối (`opacity -> 0`) đồng thời trượt các khối bên dưới lên lấp chỗ bằng FLIP `translateY`, sau khi hoàn tất hiệu ứng mới phát **1 giao dịch ProseMirror duy nhất** xóa khối khỏi cây tài liệu.

---

## 6. Phần Giao Quyền Cho Người Triển Khai (Left to the Builder)

Các chi tiết kỹ thuật nhỏ dưới đây không làm thay đổi hành vi sản phẩm và được giao cho kỹ sư triển khai tự chọn phương án gọn nhất:
- Bảng màu chi tiết (hỗ trợ giao diện Sáng kiểu giấy vở học thuật và Tối AMOLED dịu mắt trên Tab S10+) cùng cặp phông chữ đóng gói sẵn trong assets (ví dụ `Plus Jakarta Sans` / `Inter` cho tiếng Việt và `JetBrains Mono` cho code).
- Đóng gói `libopus` qua thư viện CMake NDK mỏng (~150 dòng C++) hoặc gói AAR tiền biên dịch tương thích chuẩn `arm64-v8a` của Dimensity 9300+.
- Thuật toán sinh chuỗi chỉ mục phân đoạn (`fractional indexing`) cho cột `blocks.sort_key`.
- Tinh chỉnh câu chữ hệ thống (system prompt) và bộ sửa lỗi cú pháp JSON dự phòng cho đầu ra của `gemini-4-hydrogen-low` / `medium`.
