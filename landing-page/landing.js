/*
 * Keyleaf Landing Page Controller
 * - Browser-language auto-detection (VI/EN) with manual switcher synced across `/` and `/app/`
 * - Top-level Mobile Navigation Drawer (scroll lock, backdrop close, Escape, resize guard)
 * - Clean scroll-spy resetting at the closing footer (#contact)
 * Safe textContent/setAttribute DOM APIs only, zero external dependencies, strict CSP compliant.
 */
(() => {
  'use strict';

  const APP_STORAGE_KEY = 'keyleaf.language.v1';
  const STORAGE_KEY = 'keyleaf:landing_lang';

  const COPY = [
    ['page_title', 'Keyleaf: Nghe trọn vẹn. Ghi chú tự thành hình.', 'Keyleaf: Listen fully. Notes take shape.'],
    [
      'page_desc',
      'Biến bài giảng và cuộc họp song ngữ Việt Anh thành ghi chú có công thức toán, sơ đồ, đoạn mã, phần tự sửa được bảo vệ và mốc nghe lại theo giây. Tài khoản miễn phí $0, tự động lưu trên máy chủ Keyleaf.',
      'Turn live bilingual lectures and meetings into structured notes with math equations, diagrams, code blocks, protected personal edits, and instant audio replay. Free $0 account with automatic Keyleaf Server sync.',
    ],
    ['skip_link', 'Chuyển thẳng tới nội dung chính', 'Skip to main content'],
    ['nav_aria', 'Điều hướng chính', 'Primary navigation'],
    ['lang_aria', 'Chọn ngôn ngữ giao diện', 'Select display language'],
    ['menu_open_aria', 'Mở trình đơn điều hướng', 'Open navigation menu'],
    ['menu_close_aria', 'Đóng trình đơn điều hướng', 'Close navigation menu'],
    ['nav_drawer_aria', 'Trình đơn điều hướng', 'Navigation menu'],
    ['nav_features', 'Tính năng', 'Features'],
    ['nav_capture', 'Thiết bị', 'Platforms'],
    ['nav_privacy', 'Quyền riêng tư', 'Privacy'],
    ['nav_pricing', 'Bảng giá', 'Pricing'],
    ['nav_about', 'Giới thiệu', 'About'],
    ['nav_faq', 'Hỏi đáp', 'Questions'],
    ['nav_cta', 'Mở ứng dụng', 'Open Web App'],
    ['cta_primary', 'Mở ứng dụng web', 'Open Web App'],

    /* Hero & Hairline Factual Ledger */
    ['hero_h1_line1', 'Nghe trọn vẹn.', 'Listen fully.'],
    ['hero_h1_line2', 'Ghi chú tự thành hình.', 'Notes take shape.'],
    [
      'hero_lead',
      'Biến bài giảng và cuộc họp song ngữ Việt Anh thành trang ghi chú mạch lạc có công thức toán, đoạn mã, phần tự sửa được bảo vệ và mốc nghe lại theo giây.',
      'Turn live bilingual lectures and meetings into structured notes with math equations, code blocks, protected personal edits, and instant audio replay.',
    ],
    ['hero_cta_secondary', 'Xem cách hoạt động', 'See how it works'],
    ['hero_ledger_aria', 'Điểm cốt lõi của Keyleaf', 'Keyleaf highlights'],
    ['hl_1_k', 'Song ngữ Việt và Anh', 'Bilingual Vietnamese and English'],
    [
      'hl_1_v',
      'Giữ đúng thuật ngữ chuyên ngành, công thức toán và đoạn mã nguồn.',
      'Preserves technical terms, equations, and code blocks accurately.',
    ],
    ['hl_2_k', 'Khóa phần bạn tự sửa', 'Protected personal edits'],
    [
      'hl_2_v',
      'Mọi dòng chú thích bạn thêm giữa buổi không bao giờ bị ghi đè.',
      'Lines you annotate mid-session stay untouched as new notes arrive.',
    ],
    ['hl_3_k', 'Nghe lại đúng từng giây', 'Per-second audio replay'],
    [
      'hl_3_v',
      'Mỗi đoạn ghi chú gắn mốc thời gian [mm:ss] dẫn thẳng về bản ghi gốc.',
      'Every note carries a [mm:ss] timestamp linking straight to original audio.',
    ],
    ['hl_4_k', 'Tài khoản miễn phí $0', 'Free $0 account'],
    [
      'hl_4_v',
      'Tự động lưu và đồng bộ mọi môn học trên máy chủ Keyleaf.',
      'Automatic saving and cross-device sync on Keyleaf Server.',
    ],

    /* Chapter 2: Features */
    ['feat_h2_lead', 'Sổ tay tự định hình theo mạch nói.', 'Notes structure themselves as people speak.'],
    [
      'feat_h2_muted',
      'Không còn cảnh vừa chép công thức vừa bỏ lỡ lời giảng.',
      'Follow the explanation without scrambling to copy the board.',
    ],
    ['feat_1_title', 'Công thức toán, sơ đồ và đoạn mã', 'Equations, diagrams, and code'],
    [
      'feat_1_body',
      'Nhận diện và tách riêng biểu thức toán học, bảng so sánh, sơ đồ cây và đoạn mã nguồn ngay khi giảng viên trình bày bằng tiếng Việt xen kẽ tiếng Anh.',
      'Recognizes and formats mathematical formulas, comparison tables, diagrams, and code blocks live, even when speakers switch between Vietnamese and English.',
    ],
    ['feat_2_title', 'Bảo vệ nguyên vẹn phần bạn tự sửa', 'Protected personal annotations'],
    [
      'feat_2_body',
      'Bất kỳ dòng nào bạn chỉnh sửa hoặc chú thích giữa buổi đều được khóa bảo vệ khỏi ghi đè, để các đoạn lời giảng mới xếp gọn xung quanh mà không làm thay đổi chữ của bạn.',
      'Any line you edit or annotate mid-session locks automatically against overwrites so incoming lecture notes arrange cleanly around your wording.',
    ],
    ['feat_3_title', 'Nghe lại theo mốc và hỏi đáp có dẫn chứng', 'Timestamped audio replay and study Q&A'],
    [
      'feat_3_body',
      'Mỗi ý chính đều gắn mốc thời gian [mm:ss] để nghe lại đúng câu giảng viên giải thích. Phần hỏi đáp bám sát nội dung buổi học và trỏ thẳng về đoạn ghi chú gốc.',
      'Each point carries a clickable [mm:ss] margin timestamp to replay the exact spoken moment. Study questions are answered directly from the lecture with source citations.',
    ],
    ['feat_4_title', 'Thư viện gọn gàng theo từng môn học', 'Organized by course and project'],
    [
      'feat_4_body',
      'Phân loại toàn bộ bài giảng và cuộc họp theo từng môn học kèm thời lượng bản ghi âm, đánh dấu phần trọng tâm và tìm kiếm nhanh xuyên suốt thư viện của bạn.',
      'Groups every lecture and meeting by course with saved recording durations, review markers, and instant search across your entire notebook library.',
    ],

    /* Chapter 3: Capture & Platforms */
    ['cap_h2_lead', 'Từ giảng đường đến Google Meet.', 'From lecture halls to Google Meet.'],
    ['cap_h2_muted', 'Một không gian gọn nhẹ trên mọi thiết bị.', 'One quiet notebook across every session.'],
    [
      'cap_lead',
      'Thu trực tiếp bằng micro trên máy, theo dõi Google Meet qua bảng cạnh Chrome mà không cần bot tham gia cuộc gọi, hoặc tải lên tệp ghi âm và video bài giảng có sẵn.',
      'Capture directly with your device microphone, follow Google Meet from the Chrome side panel without adding a call bot, or upload recorded audio and video files.',
    ],
    ['cap_link', 'Mở Keyleaf ngay trên trình duyệt', 'Open Keyleaf in your browser'],
    ['cap_list_aria', 'Tình trạng hỗ trợ nền tảng', 'Platform availability'],
    ['plat_web', 'Ứng dụng Web', 'Web App'],
    ['plat_web_note', 'Chạy trực tiếp trên trình duyệt máy tính và di động', 'Runs directly in desktop and mobile browsers'],
    ['plat_chrome', 'Bảng cạnh Chrome cho Google Meet', 'Chrome side panel for Google Meet'],
    ['plat_chrome_note', 'Ghi chú song song cuộc họp mà không cần bot tham gia', 'Side-by-side meeting notes without a call bot'],
    ['plat_mobile', 'Android, iOS và iPadOS', 'Android, iOS, and iPadOS'],
    ['plat_mobile_note', 'Ứng dụng cho điện thoại và máy tính bảng', 'Phone and tablet apps'],
    ['plat_desktop', 'Windows và macOS', 'Windows and macOS'],
    ['plat_desktop_note', 'Ứng dụng cài đặt cho máy tính để bàn', 'Desktop apps for Windows and macOS'],
    ['plat_ready', 'Sẵn sàng ngay', 'Ready now'],
    ['plat_preview', 'Bản thử nghiệm', 'Early preview'],

    /* Chapter 4: Privacy */
    ['priv_h2_lead', 'Biết rõ ghi chú của bạn nằm ở đâu.', 'Clear ownership of every note.'],
    ['priv_h2_muted', 'Đồng bộ riêng tư và chủ động hoàn toàn dữ liệu.', 'Private server sync and full control over your files.'],
    ['priv_flow_aria', 'Luồng lưu trữ và đồng bộ dữ liệu Keyleaf', 'Keyleaf data storage and sync flow'],
    ['flow_1_title', 'Thu và xử lý theo phiên', 'Private session capture'],
    [
      'flow_1_body',
      'Âm thanh từ micro, Google Meet hoặc tệp ghi âm tải lên được chuyển thành ghi chú có cấu trúc trong phiên làm việc riêng của tài khoản bạn.',
      'Audio from your microphone, Google Meet, or uploaded recordings structures into clean notes inside your private account session.',
    ],
    ['flow_2_title', 'Lưu và đồng bộ trên máy chủ Keyleaf', 'Automatic Keyleaf Server sync'],
    [
      'flow_2_body',
      'Mọi môn học tự động lưu trên máy chủ Keyleaf và đồng bộ giữa các thiết bị ngay từ tài khoản miễn phí $0. Bạn chọn dùng khóa truy cập AI cá nhân hoặc Cloud Pro.',
      'Every course saves automatically on Keyleaf Server and syncs across devices starting on the free $0 account. Use your own personal AI access key or Cloud Pro.',
    ],
    ['flow_3_title', 'Xuất tệp và xóa dữ liệu bất kỳ lúc nào', 'Export or delete anytime'],
    [
      'flow_3_body',
      'Xuất bản in PDF hoặc tệp ghi chú bất cứ khi nào cần ôn tập. Xóa từng buổi học hay xóa toàn bộ tài khoản trên máy chủ ngay lập tức, không khóa dữ liệu.',
      'Export printable PDFs or portable note files whenever you study. Delete individual sessions or your entire server account at any time with zero lock-in.',
    ],

    /* Chapter 5: Pricing */
    ['price_h2_lead', 'Bắt đầu miễn phí.', 'Start free.'],
    ['price_h2_muted', 'Chỉ nâng cấp khi cần Keyleaf AI tích hợp sẵn.', 'Upgrade only if you want built-in Keyleaf AI.'],
    ['t1_name', 'Tài khoản Cá nhân', 'Personal Account'],
    ['t1_price', '$0', '$0'],
    ['t1_period', 'Miễn phí mãi mãi, không cần thẻ thanh toán', 'Free forever, no payment card required'],
    ['t1_f1', 'Lưu và đồng bộ tự động mọi môn học trên máy chủ Keyleaf', 'Automatic saving and cross-device sync on Keyleaf Server'],
    ['t1_f2', 'Kết nối khóa truy cập AI cá nhân của riêng bạn không giới hạn', 'Connect your own personal AI access key with no usage caps'],
    ['t1_f3', 'Đầy đủ công thức toán, sơ đồ, mốc nghe lại và khóa phần tự sửa', 'Full equations, diagrams, audio replay, and protected edits'],
    ['t1_f4', 'Xuất tệp ghi chú và bản in PDF bất cứ lúc nào', 'Export portable note files and printable PDFs anytime'],
    ['t1_cta', 'Tạo tài khoản miễn phí', 'Create Free Account'],

    ['t2_name', 'Keyleaf Cloud Pro', 'Keyleaf Cloud Pro'],
    ['t2_badge', 'Mở dùng thử', 'Open preview'],
    ['t2_price', 'Miễn phí', 'Free'],
    [
      't2_period',
      'Trong giai đoạn mở dùng thử, dự kiến $9 mỗi tháng sau đó',
      'Free during open preview, planned $9 per month afterward',
    ],
    ['t2_f1', 'Mọi tính năng của tài khoản Cá nhân và đồng bộ đa thiết bị', 'Everything in Personal plus cross-device sync'],
    ['t2_f2', 'Keyleaf Server AI tích hợp sẵn ngay khi đăng nhập, không cần cấu hình', 'Built-in Keyleaf Server AI ready on sign-in with no key setup'],
    ['t2_f3', 'Chuyển đổi linh hoạt giữa máy chủ Keyleaf và khóa cá nhân', 'Switch freely between Keyleaf Server AI and your personal key'],
    [
      't2_f4',
      'Dừng nâng cấp vẫn giữ nguyên tài khoản miễn phí và toàn bộ ghi chú',
      'Stop anytime while keeping your free account and every note',
    ],
    ['t2_cta', 'Dùng thử Cloud Pro', 'Try Cloud Pro'],
    [
      'teams_body',
      'Cần triển khai cho lớp học, câu lạc bộ học thuật hoặc nhóm nghiên cứu?',
      'Rolling out for a class, student club, or research group?',
    ],
    ['teams_cta', 'Liên hệ nhóm phát triển', 'Contact the team'],

    /* Chapter 6: About & FAQ */
    ['about_h2', 'Về Keyleaf', 'About Keyleaf'],
    [
      'about_p1',
      'Keyleaf được xây dựng bởi bốn kỹ sư từng nhiều năm vừa chép công thức trên bảng vừa cố theo kịp mạch giảng. Các công cụ chép lời thông thường đổ ra một khối chữ rời rạc và dễ ghi đè lên phần bạn tự bổ sung.',
      'Keyleaf is built by four engineers who spent years copying formulas from the board while trying not to miss the explanation. Ordinary transcription tools leave walls of raw text and overwrite your own annotations.',
    ],
    [
      'about_p2',
      'Chúng tôi phát triển Keyleaf công khai cùng sinh viên và các nhóm học thuật muốn có một cuốn sổ tay trực tiếp gọn gàng, đáng tin cậy cho những buổi học và cuộc họp song ngữ Việt Anh.',
      'We build Keyleaf in the open with students and teams who want a calm, structured notebook they can trust across bilingual Vietnamese and English sessions.',
    ],
    ['about_github', 'Xem mã nguồn trên GitHub', 'View source on GitHub'],

    ['faq_h3', 'Câu hỏi thường gặp', 'Frequently asked questions'],
    ['faq_1_q', 'Có cần tạo tài khoản trước khi sử dụng Keyleaf không?', 'Do I need an account to use Keyleaf?'],
    [
      'faq_1_a',
      'Có. Bạn đăng ký tài khoản Keyleaf miễn phí bằng email mà không cần thẻ thanh toán để tự động lưu và đồng bộ mọi bài giảng trên máy chủ Keyleaf.',
      'Yes. Create a free Keyleaf account with your email and no payment card to automatically save and sync every lecture on Keyleaf Server.',
    ],
    ['faq_2_q', 'Khi mình sửa ghi chú giữa buổi, AI có ghi đè mất không?', 'Will live updates overwrite edits I type myself?'],
    [
      'faq_2_a',
      'Không. Bất kỳ khối nào bạn chỉnh sửa đều được tự động khóa bảo vệ để các đoạn lời giảng mới xếp gọn xung quanh mà không làm thay đổi chữ của bạn.',
      'No. Every note you edit locks automatically so incoming lecture updates arrange neatly around your wording without changing it.',
    ],
    ['faq_3_q', 'Keyleaf có xử lý được lớp học xen kẽ tiếng Việt và tiếng Anh không?', 'Does Keyleaf handle mixed Vietnamese and English?'],
    [
      'faq_3_a',
      'Có. Keyleaf giữ đúng thuật ngữ chuyên ngành, công thức toán và đoạn mã ngay cả khi giảng viên chuyển giữa tiếng Việt và tiếng Anh trong cùng một câu.',
      'Yes. Keyleaf preserves technical terms, equations, and code even when speakers switch between Vietnamese and English mid-sentence.',
    ],
    ['faq_4_q', 'Đổi thiết bị hoặc dừng Cloud Pro thì dữ liệu đi đâu?', 'What happens on a new device or if I stop Cloud Pro?'],
    [
      'faq_4_a',
      'Chỉ cần đăng nhập lại trên trình duyệt hoặc thiết bị mới để tải đủ toàn bộ môn học và ghi chú từ máy chủ. Nếu dừng Cloud Pro, tài khoản miễn phí vẫn đồng bộ và xuất tệp bình thường.',
      'Sign in on any new browser or device to restore every course and note from Keyleaf Server. Stopping Cloud Pro keeps your free account, server sync, and exports intact.',
    ],
    ['faq_5_q', 'Có thể tải tệp ghi âm hoặc video bài giảng ghi sẵn lên không?', 'Can I upload recorded lecture audio or video files?'],
    [
      'faq_5_a',
      'Có. Bạn có thể nhập tệp âm thanh, tài liệu hoặc video bài giảng có sẵn để Keyleaf tạo trang ghi chú cùng định dạng ngay trong môn học.',
      'Yes. Import existing audio files, documents, or lecture recordings to create structured notes inside any course.',
    ],

    /* Chapter 7: Closing & Footer */
    ['close_h2', 'Mở sổ tay Keyleaf cho buổi học tiếp theo.', 'Open Keyleaf for your next lecture.'],
    [
      'close_lead',
      'Đăng ký miễn phí bằng email và bắt đầu ngay trên trình duyệt. Ghi chú tự động lưu và đồng bộ trên máy chủ Keyleaf.',
      'Create a free account with your email and start right in your browser. Every note saves and syncs automatically on Keyleaf Server.',
    ],
    ['footer_lede', 'Sổ tay ghi chú trực tiếp song ngữ cho bài giảng và cuộc họp.', 'Live bilingual notebook for lectures and meetings.'],
    ['footer_product', 'Sản phẩm', 'Product'],
    ['footer_resources', 'Tài nguyên', 'Resources'],
    ['footer_webapp', 'Ứng dụng web', 'Web App'],
    ['footer_langs', 'Hỗ trợ tiếng Việt và tiếng Anh', 'Vietnamese and English'],
  ];

  const NOT_FOUND_COPY = {
    not_found_page_title: { vi: 'Keyleaf: Không tìm thấy trang', en: 'Keyleaf: Page not found' },
    not_found_title: { vi: 'Không tìm thấy trang này.', en: 'This page could not be found.' },
    not_found_body: {
      vi: 'Đường dẫn có thể đã thay đổi hoặc không còn tồn tại. Bạn có thể quay về trang chủ hoặc mở thẳng ứng dụng ghi chú Keyleaf.',
      en: 'This link may have moved or no longer exists. Return to the Keyleaf home page or open the web app directly.',
    },
    not_found_home: { vi: 'Về trang chủ', en: 'Back to home' },
  };

  const LOOKUP = new Map(COPY.map(([key, vi, en]) => [key, { vi, en }]));
  let currentLang = 'en';

  function getText(key) {
    const entry = LOOKUP.get(key) || (Object.hasOwn(NOT_FOUND_COPY, key) ? NOT_FOUND_COPY[key] : null);
    return entry ? entry[currentLang] : '';
  }

  function hydrateLangSwitches() {
    const svgNs = 'http://www.w3.org/2000/svg';
    const globePaths = ['M3 12h18', 'M12 3a14.5 14.5 0 0 0 0 18', 'M12 3a14.5 14.5 0 0 1 0 18'];
    const langChoices = [
      { code: 'vi', label: 'Tiếng Việt', text: 'VI' },
      { code: 'en', label: 'English', text: 'EN' },
    ];

    document.querySelectorAll('[data-lang-switch]').forEach((container) => {
      if (container.childElementCount > 0) {
        container.hidden = false;
        return;
      }
      container.setAttribute('role', 'group');
      container.setAttribute('data-i18n-aria', 'lang_aria');
      container.setAttribute('aria-label', getText('lang_aria') || 'Select display language');

      const svg = document.createElementNS(svgNs, 'svg');
      svg.setAttribute('class', 'lang-switch__icon');
      svg.setAttribute('width', '14');
      svg.setAttribute('height', '14');
      svg.setAttribute('viewBox', '0 0 24 24');
      svg.setAttribute('fill', 'none');
      svg.setAttribute('stroke', 'currentColor');
      svg.setAttribute('stroke-width', '1.6');
      svg.setAttribute('stroke-linecap', 'round');
      svg.setAttribute('stroke-linejoin', 'round');
      svg.setAttribute('aria-hidden', 'true');

      const circle = document.createElementNS(svgNs, 'circle');
      circle.setAttribute('cx', '12');
      circle.setAttribute('cy', '12');
      circle.setAttribute('r', '9');
      svg.appendChild(circle);

      for (const d of globePaths) {
        const path = document.createElementNS(svgNs, 'path');
        path.setAttribute('d', d);
        svg.appendChild(path);
      }
      container.appendChild(svg);

      for (const choice of langChoices) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'lang-pill';
        btn.dataset.langBtn = choice.code;
        btn.setAttribute('aria-pressed', 'false');
        btn.setAttribute('aria-label', choice.label);
        btn.textContent = choice.text;
        container.appendChild(btn);
      }
      container.hidden = false;
    });
  }

  function detectBrowserLang() {
    const candidates = [];
    if (typeof window !== 'undefined' && window.navigator) {
      if (Array.isArray(window.navigator.languages)) {
        candidates.push(...window.navigator.languages);
      }
      if (typeof window.navigator.language === 'string') {
        candidates.push(window.navigator.language);
      }
    }
    for (const raw of candidates) {
      if (typeof raw !== 'string') continue;
      const normalized = raw.trim().toLowerCase();
      if (normalized === 'vi' || normalized.startsWith('vi-') || normalized.startsWith('vi_')) {
        return 'vi';
      }
      if (normalized === 'en' || normalized.startsWith('en-') || normalized.startsWith('en_')) {
        return 'en';
      }
    }
    return 'en';
  }

  function readStoredLang() {
    try {
      const appStored = window.localStorage.getItem(APP_STORAGE_KEY);
      if (appStored === 'en' || appStored === 'vi') return appStored;
      const landingStored = window.localStorage.getItem(STORAGE_KEY);
      if (landingStored === 'en' || landingStored === 'vi') return landingStored;
    } catch {
      /* ignore restricted storage */
    }
    return null;
  }

  function persistLang(lang) {
    try {
      window.localStorage.setItem(APP_STORAGE_KEY, lang);
      window.localStorage.setItem(STORAGE_KEY, lang);
    } catch {
      /* ignore restricted storage */
    }
  }

  function applyLang(lang, persist) {
    currentLang = lang === 'vi' ? 'vi' : 'en';
    document.documentElement.lang = currentLang;

    const titleKey = (document.body && document.body.dataset && document.body.dataset.i18nTitle) || 'page_title';
    const title = getText(titleKey);
    if (title) document.title = title;

    const metaDesc = document.querySelector('meta[name="description"]');
    const desc = getText('page_desc');
    if (metaDesc && desc) metaDesc.setAttribute('content', desc);

    document.querySelectorAll('[data-i18n]').forEach((el) => {
      const value = getText(el.dataset.i18n);
      if (value) el.textContent = value;
    });

    document.querySelectorAll('[data-i18n-aria]').forEach((el) => {
      const value = getText(el.dataset.i18nAria);
      if (value) el.setAttribute('aria-label', value);
    });

    document.querySelectorAll('[data-lang-btn]').forEach((btn) => {
      btn.setAttribute('aria-pressed', String(btn.dataset.langBtn === currentLang));
    });

    if (persist) {
      persistLang(currentLang);
    }
  }

  function initLanguage() {
    hydrateLangSwitches();
    const initial = readStoredLang() || detectBrowserLang();

    document.querySelectorAll('[data-lang-btn]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const target = btn.dataset.langBtn;
        if (target && (target === 'vi' || target === 'en')) {
          applyLang(target, true);
        }
      });
    });

    window.addEventListener('storage', (ev) => {
      if (ev.storageArea && ev.storageArea !== window.localStorage) {
        return;
      }
      if (ev.key === APP_STORAGE_KEY || ev.key === STORAGE_KEY) {
        if ((ev.newValue === 'vi' || ev.newValue === 'en') && ev.newValue !== currentLang) {
          applyLang(ev.newValue, false);
        }
      }
    });

    applyLang(initial, false);
  }

  function initMobileDrawer() {
    const toggle = document.getElementById('nav-toggle');
    const drawer = document.getElementById('mobile-nav');
    if (!toggle || !drawer) return;

    const backdrop = drawer.querySelector('[data-drawer-backdrop]');
    const firstLink = drawer.querySelector('[data-drawer-link]');

    const close = (restoreFocus) => {
      if (drawer.hidden) return;
      drawer.hidden = true;
      toggle.setAttribute('aria-expanded', 'false');
      toggle.dataset.i18nAria = 'menu_open_aria';
      toggle.setAttribute('aria-label', getText('menu_open_aria') || 'Open navigation menu');
      document.body.classList.remove('has-drawer-open');
      if (restoreFocus) toggle.focus();
    };

    const open = () => {
      drawer.hidden = false;
      toggle.setAttribute('aria-expanded', 'true');
      toggle.dataset.i18nAria = 'menu_close_aria';
      toggle.setAttribute('aria-label', getText('menu_close_aria') || 'Close navigation menu');
      document.body.classList.add('has-drawer-open');
      if (firstLink) firstLink.focus();
    };

    toggle.addEventListener('click', () => {
      if (drawer.hidden) open();
      else close(false);
    });

    if (backdrop) {
      backdrop.addEventListener('click', () => close(true));
    }

    drawer.querySelectorAll('[data-drawer-link]').forEach((link) => {
      link.addEventListener('click', () => close(false));
    });

    document.addEventListener('keydown', (ev) => {
      if (ev.key === 'Escape' && !drawer.hidden) {
        close(true);
      }
    });

    const desktopMql = window.matchMedia('(min-width: 1024px)');
    const onResize = (ev) => {
      if (ev.matches && !drawer.hidden) close(false);
    };
    if (typeof desktopMql.addEventListener === 'function') {
      desktopMql.addEventListener('change', onResize);
    }
  }

  function initScrollSpy() {
    const navLinks = Array.from(document.querySelectorAll('.nav__links .nav__link[href^="#"]'));
    if (!navLinks.length) return;

    const sections = navLinks
      .map((link) => ({
        link,
        el: document.getElementById(link.getAttribute('href').slice(1)),
      }))
      .filter((item) => item.el);
    const contact = document.getElementById('contact');
    if (!sections.length) return;

    let rafId = 0;
    const sync = () => {
      rafId = 0;
      const probeY = window.scrollY + window.innerHeight * 0.35;

      if (contact && contact.getBoundingClientRect().top <= window.innerHeight * 0.55) {
        sections.forEach((item) => item.link.removeAttribute('aria-current'));
        return;
      }

      let active = null;
      for (const item of sections) {
        const top = item.el.getBoundingClientRect().top + window.scrollY;
        if (top <= probeY) active = item;
      }

      sections.forEach((item) => {
        if (item === active) {
          item.link.setAttribute('aria-current', 'location');
        } else {
          item.link.removeAttribute('aria-current');
        }
      });
    };

    const schedule = () => {
      if (!rafId) rafId = window.requestAnimationFrame(sync);
    };

    window.addEventListener('scroll', schedule, { passive: true });
    window.addEventListener('resize', schedule, { passive: true });
    sync();
  }

  initLanguage();
  initMobileDrawer();
  initScrollSpy();
})();
