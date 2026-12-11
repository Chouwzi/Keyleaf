# Keyleaf for Meetings (Chrome Extension)

Manifest V3 Chrome Side Panel companion for Google Meet, Zoom Web and Microsoft Teams Web. It displays live captions beside the Keyleaf workspace.

---

## English Setup Guide

### 1. Start the Local Keyleaf Workspace
Run the local web workspace so it listens on `http://127.0.0.1:5173`:

```bash
bun run --cwd web-canvas dev
```

> **Note (Windows only):** `scripts/env-setup.ps1` is an optional Windows-only helper for Android JDK/SDK and `D:\Caches\` relocation; it is **not** required to run the web workspace or Chrome extension tests.

### 2. Load the Unpacked Extension in Chrome
1. Open Chrome 140 or newer, or Edge / Brave based on Chromium 140 or newer, and go to `chrome://extensions`.
2. Turn on **Developer mode** in the top-right corner.
3. Click **Load unpacked** and select the `chrome-extension` folder in your Keyleaf repository.

### 3. Open the Meeting Companion
1. Join a meeting in Google Meet, Zoom Web using **Join from your browser**, or Microsoft Teams Web.
2. Open Keyleaf from Chrome's toolbar. In Google Meet, **Take Notes** in the meeting also opens it.
3. Turn on live captions in your meeting. In Zoom Web, **View Full Transcript** provides speaker names when available. The side panel uses a generic speaker label when the meeting does not expose a name.
4. To read and copy captions without opening the workspace or using a microphone, choose **Workspace settings → Captions Only**.
5. The workspace address defaults to `http://127.0.0.1:5173`. Use **Workspace settings → Save Address** for a different local port or a trusted HTTPS Keyleaf deployment. Confirm the displayed address with **Trust This Address** on each device before it receives captions or can request recording access. Clear the field and save to return to the default. Use a Keyleaf web build that supports workspace confirmation. Until the page confirms its address, captions stay in the extension panel. Use **Open in Tab** for PDF printing or if the site blocks embedding.

---

## Hướng dẫn cài đặt (Tiếng Việt)

### 1. Khởi động Keyleaf trên máy tính
Chạy ứng dụng web cục bộ tại địa chỉ `http://127.0.0.1:5173`:

```bash
bun run --cwd web-canvas dev
```

> **Lưu ý (chỉ dành cho Windows):** `scripts/env-setup.ps1` là công cụ tùy chọn trên Windows để cấu hình JDK/Android SDK và thư mục cache; bạn **không** cần chạy tập lệnh này khi phát triển giao diện web hoặc kiểm thử tiện ích Chrome.

### 2. Cài đặt tiện ích vào Chrome
1. Mở Chrome từ phiên bản 140, hoặc Edge / Brave dựa trên Chromium từ bản 140, và truy cập `chrome://extensions`.
2. Bật công tắc **Developer mode** (**Chế độ dành cho nhà phát triển**) ở góc trên bên phải.
3. Nhấn **Load unpacked** (**Tải tiện ích đã giải nén**) và chọn thư mục `chrome-extension` trong dự án Keyleaf.

### 3. Xem phụ đề và ghi chú trong cuộc họp
1. Tham gia Google Meet, Microsoft Teams Web hoặc chọn **Join from your browser** trong Zoom.
2. Nhấn biểu tượng Keyleaf trên Chrome. Trong Google Meet, có thể dùng nút **Take Notes** trong cuộc họp.
3. Bật phụ đề trực tiếp trên nền tảng họp. Với Zoom Web, **View Full Transcript** thường cung cấp tên người nói đầy đủ hơn.
4. Chọn **Workspace settings → Captions Only** để xem và sao chép phụ đề mà không mở trang ghi chú hay dùng micro.
5. Keyleaf dùng `http://127.0.0.1:5173` theo mặc định. Khi đổi địa chỉ trong **Workspace settings**, kiểm tra địa chỉ hiển thị và chọn **Trust This Address** trên từng thiết bị trước khi gửi phụ đề. Xóa ô địa chỉ rồi lưu để quay lại mặc định. Dùng phiên bản web Keyleaf hỗ trợ xác nhận địa chỉ. Phụ đề vẫn hiển thị trong tiện ích trong lúc trang web xác nhận. Chọn **Open in Tab** để in PDF hoặc khi trang web chặn mở trong tiện ích.

---

## Automated Verification

Run the OS-agnostic Node test suite from the repository root (works on Windows, macOS, and Linux):

```bash
node chrome-extension/extension.test.mjs
```
