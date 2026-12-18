import type { Language } from './translations';

const fileImportMessages = {
  courseDescription: {
    en: 'Create a new lecture for each file in {name}.',
    vi: 'Tạo một buổi học mới trong môn {name} cho mỗi tệp.',
  },
  lectureDescription: { en: 'Add a structured summary to {name}.', vi: 'Thêm bản tóm tắt vào buổi học {name}.' },
  targetCourse: { en: 'Destination course', vi: 'Môn học đích' },
  chooseCourse: { en: 'Choose a course', vi: 'Chọn môn học' },
  chooseFiles: { en: 'Choose Files', vi: 'Chọn tệp' },
  inputCourse: { en: 'Files to import', vi: 'Tệp cần nhập' },
  inputLecture: { en: 'Files to summarize', vi: 'Tệp cần tóm tắt' },
  stop: { en: 'Stop', vi: 'Dừng' },
  summarize: { en: 'Summarize', vi: 'Tóm tắt' },
  limits: {
    en: 'Up to {count} files. Word and audio can be up to 200 MB, PDF up to 50 MB, and video up to 2 GB per file.',
    vi: 'Tối đa {count} tệp. Word và âm thanh tối đa 200 MB, PDF tối đa 50 MB, video tối đa 2 GB mỗi tệp.',
  },
  courseHint: {
    en: 'Keyleaf summarizes Word and PDF files. Audio and video are saved as playable audio.',
    vi: 'Keyleaf tóm tắt tệp Word và PDF. Âm thanh và video được lưu để nghe lại.',
  },
  lectureHint: {
    en: 'Keyleaf extracts video audio on this computer and sends only the audio to Keyleaf AI.',
    vi: 'Keyleaf tách âm thanh của video trên máy này và chỉ gửi âm thanh đến Keyleaf AI.',
  },
  tooManyFiles: { en: 'Choose up to {count} files at a time.', vi: 'Chọn tối đa {count} tệp mỗi lần.' },
  uploading: { en: 'Uploading to Keyleaf', vi: 'Đang tải tệp lên Keyleaf' },
  preparing: { en: 'Preparing file', vi: 'Đang chuẩn bị tệp' },
  extracting: { en: 'Extracting audio', vi: 'Đang tách âm thanh' },
  summarizing: { en: 'Summarizing notes', vi: 'Đang tóm tắt nội dung' },
  switchingModel: { en: 'Trying another AI model', vi: 'Đang thử mô hình AI khác' },
  saving: { en: 'Saving notes', vi: 'Đang lưu ghi chú' },
  imported: { en: 'Imported', vi: 'Đã nhập' },
  addedToNotes: { en: 'Added to notes', vi: 'Đã thêm vào ghi chú' },
  waiting: { en: 'Waiting', vi: 'Đang chờ' },
  ready: { en: 'Ready', vi: 'Sẵn sàng' },
  importedCount: { en: '{count} imported.', vi: 'Đã nhập {count} tệp.' },
  addedCount: { en: '{count} added to notes.', vi: 'Đã thêm {count} tệp vào ghi chú.' },
  importFailed: {
    en: 'Could not import this file. Please try again.',
    vi: 'Không thể nhập tệp này. Hãy thử lại.',
  },
  summaryFailed: {
    en: 'Could not summarize this file. Please try again.',
    vi: 'Không thể tóm tắt tệp này. Hãy thử lại.',
  },
  badFormat: {
    en: 'Choose a supported Word, PDF, audio, or video file.',
    vi: 'Chọn tệp Word, PDF, âm thanh hoặc video được hỗ trợ.',
  },
  badMediaFormat: {
    en: 'Choose a supported audio or video file.',
    vi: 'Chọn tệp âm thanh hoặc video được hỗ trợ.',
  },
  badVideoFormat: { en: 'Choose a supported video file.', vi: 'Chọn tệp video được hỗ trợ.' },
  empty: { en: 'This file is empty.', vi: 'Tệp này trống.' },
  fileTooLarge: { en: 'Choose a file that is 200 MB or smaller.', vi: 'Chọn tệp không quá 200 MB.' },
  pdfTooLarge: { en: 'Choose a PDF that is 50 MB or smaller.', vi: 'Chọn tệp PDF không quá 50 MB.' },
  videoTooLarge: { en: 'Choose a video that is 2 GB or smaller.', vi: 'Chọn tệp video không quá 2 GB.' },
  fileUnreadable: {
    en: 'Check that the file can be played and try again.',
    vi: 'Hãy kiểm tra xem tệp có phát được không rồi thử lại.',
  },
  openLocalApp: {
    en: 'Open the local Keyleaf web app to import this file.',
    vi: 'Mở bản web Keyleaf chạy trên máy này để nhập tệp.',
  },
  openLocalSummary: {
    en: 'Open Keyleaf on this computer to summarize files.',
    vi: 'Mở Keyleaf trên máy này để tóm tắt tệp.',
  },
  connectGemini: {
    en: 'Connect Gemini on the local Keyleaf server to summarize files.',
    vi: 'Kết nối Gemini trên máy chủ Keyleaf cục bộ để tóm tắt tệp.',
  },
  noAudio: { en: 'This video does not have a readable audio track.', vi: 'Video này không có âm thanh đọc được.' },
  videoUnreadable: {
    en: 'Could not read the video audio. Try another copy or format.',
    vi: 'Không thể đọc âm thanh của video. Hãy thử bản sao hoặc định dạng khác.',
  },
  extractorUnavailable: {
    en: 'Video audio extraction needs FFmpeg and FFprobe on this computer.',
    vi: 'Máy này cần có FFmpeg và FFprobe để tách âm thanh từ video.',
  },
  splitVideo: {
    en: 'The video audio is too long to process in one file. Try splitting the video.',
    vi: 'Âm thanh trong video quá dài để xử lý cùng lúc. Hãy thử chia nhỏ video.',
  },
  notReadable: {
    en: 'No readable content was found to summarize.',
    vi: 'Không tìm thấy nội dung đọc được để tóm tắt.',
  },
  busy: { en: 'The server is busy. Try again shortly.', vi: 'Máy chủ đang bận. Hãy thử lại sau.' },
  timedOut: {
    en: 'This file took too long to process. Try a shorter file.',
    vi: 'Tệp này mất quá nhiều thời gian để xử lý. Hãy thử tệp ngắn hơn.',
  },
  courseMissing: { en: 'That course could not be found.', vi: 'Không tìm thấy môn học này.' },
  sessionMissing: { en: 'This session is no longer available.', vi: 'Buổi học này không còn khả dụng.' },
  finishRecording: {
    en: 'Finish recording before importing files.',
    vi: 'Hãy kết thúc ghi âm trước khi nhập tệp.',
  },
  waitForNoteReview: {
    en: 'Wait until note review finishes before summarizing files.',
    vi: 'Hãy đợi quá trình rà soát ghi chú hoàn tất trước khi tóm tắt tệp.',
  },
  geminiQuotaRetry: {
    en: 'Gemini has reached its usage limit for file summaries. Try again in about {time}.',
    vi: 'Gemini đã đạt giới hạn sử dụng để tóm tắt tệp. Hãy thử lại sau khoảng {time}.',
  },
  retryMinutes: { en: '{count} min', vi: '{count} phút' },
  retryHours: { en: '{count} hr', vi: '{count} giờ' },
  geminiDenied: {
    en: 'Gemini access was denied. Check your local server settings.',
    vi: 'Gemini từ chối kết nối. Hãy kiểm tra cài đặt máy chủ cục bộ.',
  },
  geminiFileLimit: {
    en: 'Gemini could not accept this file at its current size.',
    vi: 'Gemini không nhận được tệp ở dung lượng hiện tại.',
  },
  importingVideo: { en: 'Importing video', vi: 'Đang nhập video' },
  audioImported: { en: 'Audio imported', vi: 'Đã nhập âm thanh' },
  videoImported: { en: 'Video imported', vi: 'Đã nhập video' },
  couldNotImportAudio: { en: 'Could not import audio', vi: 'Không thể nhập âm thanh' },
  couldNotImportVideo: { en: 'Could not import video', vi: 'Không thể nhập video' },
} satisfies Record<string, Record<Language, string>>;

type FileImportTranslationKey = `fileImport.${keyof typeof fileImportMessages}`;

export function fileImportTranslations(language: Language): Record<FileImportTranslationKey, string> {
  const entries = Object.entries(fileImportMessages).map(([key, messages]) => [
    `fileImport.${key}`,
    messages[language],
  ]);
  return Object.fromEntries(entries) as Record<FileImportTranslationKey, string>;
}
