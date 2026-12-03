# VoiceNote for Google Meet (Chrome Extension)

Manifest V3 Chrome Side Panel companion that opens **VoiceNote** right beside active Google Meet calls (`https://meet.google.com/*`) for bot-free meeting audio capture, live speaker-attributed captions, and in-session Q&A.

---

## English Setup Guide

### 1. Start the Local VoiceNote Workspace
Run the local web workspace so it listens on `http://127.0.0.1:5173`:

```powershell
. .\scripts\env-setup.ps1
bun run --cwd web-canvas dev
```

### 2. Load the Unpacked Extension in Chrome
1. Open Google Chrome (or Edge / Brave) and go to `chrome://extensions`.
2. Turn on **Developer mode** in the top-right corner.
3. Click **Load unpacked** and select:
   `e:\Projects\VoiceNote\chrome-extension`

### 3. Capture Notes During a Google Meet Call
1. Join any call at `https://meet.google.com/...`.
2. Click **Take Notes** on the top-right VoiceNote bar (or click the VoiceNote icon in the browser toolbar) to open the Side Panel alongside the call.
3. In the Side Panel (`http://127.0.0.1:5173/?live=1&meet=1`), **Online meeting** audio is pre-selected. Click **Start Lecture**, select your Google Meet tab, and enable **Also share tab audio**.
4. *(Optional)* Turn on captions in Google Meet (`c` shortcut) to stream live speaker-attributed lines into the **Live captions** drawer at the bottom of the Side Panel.
5. Need a wider desktop layout or full-tab screen-share permissions? Click **Open in Tab** in the Side Panel top bar.

---

## Hướng dẫn cài đặt (Tiếng Việt)

### 1. Khởi động VoiceNote trên máy tính
Chạy ứng dụng web cục bộ tại địa chỉ `http://127.0.0.1:5173`:

```powershell
. .\scripts\env-setup.ps1
bun run --cwd web-canvas dev
```

### 2. Cài đặt tiện ích vào Chrome
1. Mở trình duyệt Chrome (hoặc Edge / Brave) và truy cập `chrome://extensions`.
2. Bật công tắc **Developer mode** (**Chế độ dành cho nhà phát triển**) ở góc trên bên phải.
3. Nhấn **Load unpacked** (**Tải tiện ích đã giải nén**) và chọn thư mục:
   `e:\Projects\VoiceNote\chrome-extension`

### 3. Ghi chú trực tiếp trong cuộc gọi Google Meet
1. Tham gia cuộc gọi tại `https://meet.google.com/...`.
2. Nhấn nút **Take Notes** trên thanh công cụ nhỏ ở góc trên bên phải màn hình cuộc gọi (hoặc nhấn biểu tượng VoiceNote trên thanh tiện ích Chrome) để mở bảng ghi chú ngay cạnh cuộc gọi.
3. Trong bảng ghi chú (`http://127.0.0.1:5173/?live=1&meet=1`), nguồn âm thanh **Online meeting** đã được chọn sẵn. Nhấn **Start Lecture**, chọn thẻ trình duyệt Google Meet và tích chọn **Also share tab audio** (**Chia sẻ cả âm thanh thẻ**) để thu đồng thời tiếng người nói trong cuộc họp và micro của bạn mà không cần bot tham gia phòng họp.
4. *(Tùy chọn)* Bật phụ đề trực tiếp trên Google Meet (phím tắt `c`) để tự động hiển thị lời thoại kèm tên người nói ở ngăn **Live captions** phía dưới bảng bên.
5. Nếu muốn giao diện rộng toàn màn hình, nhấn **Open in Tab** ở thanh trên cùng của bảng bên.

---

## Automated Verification

```powershell
. .\scripts\env-setup.ps1
node chrome-extension/extension.test.mjs
```
