/*
 * Keyleaf Landing Page Controller — Bilingual VI/EN Tuple Store,
 * Mobile Navigation Sheet, and Pinned-Chapters Click Navigation.
 * Zero innerHTML, zero external dependencies, strict CSP compliant.
 */
(() => {
  'use strict';

  const STORAGE_KEY = 'keyleaf:landing_lang';

  // Compact [key, vi, en] tuple rows to eliminate mirrored dictionary duplication
  const COPY = [
    ['page_title', 'Keyleaf: sổ tay ghi chú trực tiếp cho học và họp', 'Keyleaf: live lecture and meeting notebook'],
    ['page_desc', 'Biến bài giảng và cuộc họp song ngữ Việt Anh thành ghi chú có công thức toán, sơ đồ, đoạn mã, khối tự khóa và mốc nghe lại theo giây. Tài khoản miễn phí $0, tự động lưu trên máy chủ Keyleaf.', 'Turn live bilingual lectures and meetings into structured notes with math equations, diagrams, code blocks, protected edits, and clickable audio timestamps. Free $0 account with server sync.'],
    ['skip_link', 'Chuyển thẳng tới nội dung chính', 'Skip to main content'],
    ['nav_aria', 'Điều hướng chính', 'Primary navigation'],
    ['lang_aria', 'Chuyển ngôn ngữ giữa tiếng Việt và tiếng Anh', 'Switch language between Vietnamese and English'],
    ['menu_aria', 'Mở trình đơn điều hướng', 'Toggle navigation menu'],
    ['nav_features', 'Tính năng', 'Features'],
    ['nav_capture', 'Thu âm & Di động', 'Capture & Mobile'],
    ['nav_privacy', 'Quyền riêng tư', 'Privacy'],
    ['nav_pricing', 'Bảng giá', 'Pricing'],
    ['nav_about', 'Giới thiệu', 'About'],
    ['nav_faq', 'Câu hỏi thường gặp', 'Questions'],
    ['cta_primary', 'Mở ứng dụng web', 'Launch Web App'],
    ['hero_h1', 'Sổ tay ghi chú trực tiếp Keyleaf', 'Keyleaf live lecture and meeting notebook'],
    ['hero_lead', 'Biến lời giảng và cuộc họp song ngữ thành ghi chú có công thức toán, sơ đồ, đoạn mã và mốc nghe lại theo giây. Tài khoản miễn phí $0, tự động lưu trên máy chủ Keyleaf.', 'Turn live bilingual speech into structured notes with math equations, diagrams, code blocks, and per-second audio jumps. Free $0 account with automatic server sync.'],
    ['hero_cta_secondary', 'Xem tính năng', 'See features'],
    ['hero_meta', 'Web, macOS, Windows, Android, iOS và Chrome cho Google Meet · Tài khoản Keyleaf miễn phí, tự động lưu trên máy chủ', 'Web, macOS, Windows, Android, iOS, and Chrome for Google Meet · Free Keyleaf account required, notes synced on server'],
    ['alt_hero', 'Giao diện ứng dụng Keyleaf hiển thị bài giảng Chia để trị và Merge Sort với công thức Định lý Master, ghi chú tự khóa và mốc thời gian nghe lại', 'Keyleaf workspace showing a Divide and Conquer lecture with Master Theorem math, a protected personal note, and clickable audio timestamps'],
    ['feat_h2', 'Ghi chú Keyleaf tự sắp xếp theo mạch nói', 'Keyleaf structures notes as people speak'],
    ['feat_1_title', 'Tách công thức, sơ đồ và mã vào ghi chú', 'Structures math, diagrams, and code in notes'],
    ['feat_1_body', 'Nhận diện biểu thức, sơ đồ cây và đoạn mã trong bài giảng song ngữ Việt và Anh để bạn tập trung theo dõi giảng viên.', 'Organizes equations, recursion diagrams, and highlighted code during bilingual Vietnamese and English sessions while you follow the speaker.'],
    ['alt_visuals', 'Trang ghi chú Keyleaf hiển thị sơ đồ cây đệ quy Merge Sort và đoạn mã Python có đánh dấu cú pháp kèm mốc thời gian', 'Keyleaf lecture sheet showing a Merge Sort recursion tree diagram and highlighted Python code block with margin timestamps'],
    ['feat_2_title', 'Bảo vệ ghi chú tự sửa và hỏi đáp theo giây', 'Protects edited notes and answers with timestamps'],
    ['feat_2_body', 'Mọi dòng bạn chỉnh sửa giữa buổi đều khóa khỏi ghi đè. Trợ lý trả lời từ buổi học kèm nút nhảy về đúng giây gốc.', 'Every line you edit mid-session locks against AI overwrite. The study assistant answers strictly from your notes with clickable timestamp jumps.'],
    ['alt_qa', 'Khung trợ lý Hỏi AI trên Keyleaf trả lời câu hỏi về độ phức tạp kèm nút nhảy tới mốc 04:28 và 08:10 cùng khối ghi chú tự khóa', 'Keyleaf Ask AI study panel answering an algorithm question with clickable 04:28 and 08:10 audio jump buttons beside a locked personal note'],
    ['feat_3_title', 'Quản lý ghi chú bài giảng theo từng môn học', 'Organizes lecture notes by course'],
    ['feat_3_body', 'Tách rõ từng môn học và dự án kèm thời lượng bản ghi, dấu sao ôn tập và tìm kiếm nhanh toàn thư viện ngay khi ngoại tuyến.', 'Groups courses and project meetings with saved audio durations, starred review markers, and instant offline search across your library.'],
    ['alt_library', 'Thư viện bài giảng Keyleaf nhóm theo các môn CS204 Giải thuật, Product Sync Q4, Toán rời rạc và Machine Learning 101', 'Keyleaf course library listing recorded lectures and product sync meetings grouped by course with saved audio indicators'],
    ['cap_h2', 'Ghi chú Keyleaf từ lớp học tới Google Meet', 'Capture Keyleaf notes from class to Google Meet'],
    ['cap_lead', 'Thu trực tiếp bằng micro trên máy, theo dõi Google Meet qua bảng cạnh Chrome không cần bot tham gia, hoặc tải lên bản ghi âm và video có sẵn.', 'Capture from your device microphone, follow Google Meet in the Chrome side panel without adding a call bot, or upload recorded audio and videos.'],
    ['plat_web', 'Ứng dụng Web và Chrome cho Google Meet', 'Web App and Chrome for Google Meet'],
    ['plat_mobile', 'Android, iOS và iPadOS', 'Android, iOS, and iPadOS'],
    ['plat_desktop', 'Windows và macOS', 'Windows and macOS'],
    ['plat_ready', 'Sẵn sàng ngay', 'Ready now'],
    ['plat_preview', 'Bản thử nghiệm', 'Early preview'],
    ['cap_link', 'Mở Keyleaf trên trình duyệt', 'Open Keyleaf in your browser'],
    ['alt_mobile', 'Màn hình Keyleaf trên điện thoại hiển thị bài giảng Chia để trị với công thức toán và nút thu âm nổi', 'Keyleaf mobile canvas displaying the Merge Sort lecture with formatted math and a floating recorder control'],
    ['alt_mobile_qa', 'Bảng trợ lý Hỏi AI và bộ theo dõi thu âm trên điện thoại với các mốc nhảy 04:28 và 08:10', 'Keyleaf mobile studio sheet showing the voice monitor and Ask AI answer with clickable 04:28 and 08:10 timestamps'],
    ['priv_h2', 'Biết rõ ghi chú Keyleaf nằm ở đâu', 'Where your Keyleaf notes stay'],
    ['priv_lead', 'Mọi môn học lưu riêng theo tài khoản trên máy chủ Keyleaf. Bạn chọn dùng khóa AI cá nhân hoặc Cloud Pro.', 'Every course saves to your private Keyleaf Server account. Use your own AI key free or turn on Cloud Pro.'],
    ['alt_arch', 'Sơ đồ luồng dữ liệu Keyleaf từ nguồn thu âm vào tài khoản miễn phí lưu trên máy chủ Keyleaf và tùy chọn Cloud Pro AI', 'Keyleaf data flow diagram from live microphone or Google Meet into your free Keyleaf Server account and optional Cloud Pro hosted AI'],
    ['arch_src_title', 'Micro · Google Meet', 'Mic · Google Meet'],
    ['arch_src_sub', 'Tệp ghi âm và video', 'Recorded audio and video'],
    ['arch_local_title', 'Tài khoản Keyleaf ($0)', 'Keyleaf Account ($0)'],
    ['arch_local_sub', 'Lưu & đồng bộ máy chủ', 'Server save & device sync'],
    ['arch_local_key', 'Dùng khóa AI cá nhân', 'Bring your own AI key'],
    ['arch_cloud_title', 'Cloud Pro (Tùy chọn)', 'Cloud Pro (Optional)'],
    ['arch_cloud_sub', 'Keyleaf Server AI sẵn có', 'Built-in Keyleaf AI'],
    ['priv_table_aria', 'Đối chiếu gói Cá nhân miễn phí và Cloud Pro', 'Comparison between Free Personal account and Cloud Pro'],
    ['tbl_col_area', 'Hạng mục', 'Area'],
    ['tbl_col_local', 'Cá nhân · Miễn phí & BYOK', 'Personal · Free & BYOK'],
    ['tbl_col_cloud', 'Keyleaf Cloud Pro (Tùy chọn)', 'Keyleaf Cloud Pro (Optional)'],
    ['tbl_r1_label', 'Lưu & đồng bộ ghi chú', 'Server save & sync'],
    ['tbl_r1_local', 'Lưu trên máy chủ Keyleaf, đồng bộ mọi máy.', 'Saved on Keyleaf Server across all devices.'],
    ['tbl_r1_cloud', 'Lưu máy chủ Keyleaf kèm sao lưu trọn gói.', 'Synced on Keyleaf Server with full backup.'],
    ['tbl_r2_label', 'Xử lý AI trực tiếp', 'Live AI setup'],
    ['tbl_r2_local', 'Dùng khóa truy cập AI cá nhân bạn tự chọn.', 'Uses your personal AI access key directly.'],
    ['tbl_r2_cloud', 'Sẵn sàng qua máy chủ Keyleaf, không cần khóa.', 'Ready out of the box on Keyleaf Server AI.'],
    ['tbl_r3_label', 'Tài khoản đăng nhập', 'Account & sign-in'],
    ['tbl_r3_local', 'Tài khoản Keyleaf miễn phí, không cần thẻ.', 'Free Keyleaf account; no payment card needed.'],
    ['tbl_r3_cloud', 'Đăng nhập email mật khẩu hoặc tài khoản liên kết.', 'Sign in with email or linked account providers.'],
    ['tbl_r4_label', 'Xuất và xóa dữ liệu', 'Export and delete'],
    ['tbl_r4_local', 'Xuất PDF, tệp ghi chú hoặc xóa tài khoản ngay.', 'Export PDFs, note files, or delete data anytime.'],
    ['tbl_r4_cloud', 'Xuất PDF, tệp ghi chú hoặc xóa bản trên máy chủ.', 'Export PDFs, note files, or clear server copies.'],
    ['price_h2', 'Bảng giá Keyleaf', 'Keyleaf pricing'],
    ['price_lead', 'Tài khoản cá nhân miễn phí mãi mãi, lưu và đồng bộ ghi chú trên máy chủ Keyleaf. Chỉ trả phí khi cần Keyleaf AI tích hợp sẵn.', 'Free personal account forever with server note storage and sync. Pay only when you want built-in Keyleaf AI.'],
    ['teams_title', 'Keyleaf cho nhóm và trường học', 'Keyleaf for teams and schools'],
    ['teams_body', 'Ưu đãi cho lớp học, câu lạc bộ học thuật và nhóm nghiên cứu cần hạn mức dùng chung.', 'Custom rollout and group seats for classrooms, study groups, and research labs.'],
    ['teams_cta', 'Liên hệ nhóm phát triển', 'Contact our team'],
    ['lockin_note', 'Không khóa dữ liệu: xuất mọi ghi chú bất cứ lúc nào và vẫn giữ tài khoản miễn phí kèm đồng bộ máy chủ nếu dừng Cloud Pro.', 'No lock-in: export every notebook anytime and keep your free account with server sync if you stop Cloud Pro.'],
    ['t1_name', 'Sổ tay Cá nhân · BYOK', 'Personal Notebook · BYOK'],
    ['t1_period', 'Tài khoản miễn phí mãi mãi', 'Free account forever'],
    ['t1_f1', 'Lưu và đồng bộ mọi môn học trên máy chủ Keyleaf', 'Automatic server saving and sync across your devices'],
    ['t1_f2', 'Dùng khóa truy cập AI cá nhân (BYOK) không giới hạn', 'Use your own personal AI access key with no caps'],
    ['t1_f3', 'Đầy đủ công thức toán, sơ đồ, mốc nghe lại và khối khóa', 'Full math equations, diagrams, audio jumps, and locks'],
    ['t1_f4', 'Xuất tệp ghi chú và bản in PDF mọi lúc', 'Export portable note files and printable PDFs anytime'],
    ['t1_cta', 'Đăng ký miễn phí', 'Create free account'],
    ['t2_name', 'Keyleaf Cloud Pro', 'Keyleaf Cloud Pro'],
    ['t2_badge', 'Early Access Beta', 'Early Access Beta'],
    ['t2_price', 'Miễn phí Beta', 'Free in Beta'],
    ['t2_period', 'Dự kiến $9 / tháng sau giai đoạn Beta', 'Planned $9 / month after Beta'],
    ['t2_f1', 'Mọi tính năng Cá nhân và đồng bộ đa thiết bị', 'Everything in Personal plus cross-device sync'],
    ['t2_f2', 'Keyleaf Server AI tích hợp sẵn ngay khi đăng nhập', 'Built-in Keyleaf Server AI ready on sign-in'],
    ['t2_f3', 'Lưu trữ máy chủ bảo vệ nguyên vẹn mọi đoạn đã khóa', 'Server storage keeping every edit you locked intact'],
    ['t2_f4', 'Chuyển đổi linh hoạt giữa máy chủ Keyleaf và khóa cá nhân', 'Switch freely between hosted AI and your own access key'],
    ['t2_cta', 'Dùng thử Cloud Pro', 'Try Cloud Pro'],
    ['about_h2', 'Về sổ tay Keyleaf', 'About Keyleaf'],
    ['about_p1', 'Keyleaf do bốn kỹ sư xây dựng sau nhiều năm vừa chép công thức vừa đuổi theo mạch giảng. Công cụ chép lời thông thường đổ ra một khối chữ rời rạc và hay ghi đè mất phần bạn tự bổ sung.', 'Four engineers built Keyleaf after years of missing explanations while copying formulas on the board. Standard transcription tools dump walls of text and overwrite your own edits.'],
    ['about_p2', 'Dự án đang ở giai đoạn phát triển công khai cùng những người dùng sớm. Không có biểu trưng khách hàng giả hay thống kê tự dựng: bạn có thể mở ứng dụng web và kiểm chứng trong hai phút.', 'Keyleaf is in early public development alongside its first users. There are no invented metrics or fake company logos: open the web app and test it yourself in two minutes.'],
    ['about_github', 'Xem mã nguồn trên GitHub', 'View source on GitHub'],
    ['faq_h3', 'Câu hỏi thường gặp về Keyleaf', 'Keyleaf questions'],
    ['faq_1_q', 'Có cần tạo tài khoản trước khi sử dụng Keyleaf không?', 'Do I need an account to use Keyleaf?'],
    ['faq_1_a', 'Có. Đăng ký tài khoản Keyleaf miễn phí bằng email để bắt đầu sử dụng và tự động lưu, đồng bộ mọi bài giảng trên máy chủ Keyleaf mà không cần thẻ thanh toán.', 'Yes. Register a free Keyleaf account with your email to open the workspace and automatically save and sync every lecture on Keyleaf Server with no payment card required.'],
    ['faq_2_q', 'Khi mình sửa ghi chú giữa buổi, AI có ghi đè mất không?', 'Will live updates overwrite edits I type myself?'],
    ['faq_2_a', 'Không. Bất kỳ khối nào bạn chỉnh sửa đều được tự động khóa bảo vệ để các đoạn lời giảng mới xếp gọn xung quanh mà không sửa chữ của bạn.', 'No. Any block you edit locks automatically so incoming live speech structures around your wording without altering it.'],
    ['faq_3_q', 'Keyleaf có xử lý được lớp học xen kẽ tiếng Việt và tiếng Anh không?', 'Does Keyleaf handle mixed Vietnamese and English?'],
    ['faq_3_a', 'Có. Keyleaf giữ đúng thuật ngữ chuyên ngành, công thức toán và đoạn mã khi người nói trộn lẫn tiếng Việt và tiếng Anh trong cùng một câu.', 'Yes. Keyleaf preserves technical terms, equations, and code when speakers switch between Vietnamese and English mid-sentence.'],
    ['faq_4_q', 'Đổi thiết bị hoặc ngừng Cloud Pro thì dữ liệu đi đâu?', 'What happens on a new device or if I stop Cloud Pro?'],
    ['faq_4_a', 'Đăng nhập lại trên trình duyệt hoặc thiết bị mới để tải đủ toàn bộ môn học và ghi chú từ máy chủ. Nếu dừng Cloud Pro, tài khoản miễn phí vẫn lưu máy chủ và xuất tệp bình thường.', 'Sign in on any new browser or device to restore every course and note from Keyleaf Server. Stopping Cloud Pro keeps your free account, server sync, and exports intact.'],
    ['faq_5_q', 'Có thể tải tệp ghi âm hoặc video bài giảng ghi sẵn lên không?', 'Can I upload recorded lecture audio or video files?'],
    ['faq_5_a', 'Có. Bạn có thể nhập tệp âm thanh, tài liệu hoặc video bài giảng có sẵn để Keyleaf tạo trang ghi chú cùng định dạng ngay trong môn học.', 'Yes. Import existing audio files, documents, or lecture recordings to generate structured notes inside any course.'],
    ['close_h2', 'Mở sổ tay Keyleaf cho buổi học tiếp theo', 'Open Keyleaf for your next lecture'],
    ['close_lead', 'Đăng ký miễn phí và chạy ngay trên trình duyệt. Ghi chú tự động lưu và đồng bộ trên máy chủ Keyleaf.', 'Create a free account and launch right in your browser. Your notes save and sync automatically on Keyleaf Server.'],
    ['footer_lede', 'Sổ tay ghi chú trực tiếp song ngữ cho bài giảng và cuộc họp.', 'Live bilingual notebook for lectures and meetings.'],
    ['footer_product', 'Sản phẩm', 'Product'],
    ['footer_resources', 'Tài nguyên', 'Resources'],
    ['footer_webapp', 'Ứng dụng web', 'Web App'],
    ['close_f1_k', 'Tài khoản miễn phí', 'Free account'],
    ['close_f1_v', '$0 lưu trên máy chủ', '$0 server note sync'],
    ['close_f2_k', 'Không cần cài đặt', 'Zero install required'],
    ['close_f2_v', 'Đăng nhập ngay trên trình duyệt', 'Sign in right in your browser'],
    ['close_f3_k', 'Dữ liệu thuộc về bạn', 'Your notes stay yours'],
    ['close_f3_v', 'Xuất bản in PDF mọi lúc', 'Export printable PDF anytime'],
    ['footer_langs', 'Tiếng Việt · English', 'Vietnamese · English'],
  ];

  const LOOKUP = new Map(COPY.map(([k, vi, en]) => [k, { vi, en }]));

  function buildSrcset(shot, lang, theme, widths) {
    return widths
      .map((w) => `/assets/shots/${shot}-${lang}-${theme}-${w}w.webp ${w}w`)
      .join(', ');
  }

  function updateScreenshots(lang) {
    document.querySelectorAll('picture[data-shot]').forEach((pic) => {
      if (pic.dataset.bilingual === 'false') return;
      const shot = pic.dataset.shot;
      const widths = (pic.dataset.widths || '720,1280').split(',');
      const sources = pic.querySelectorAll('source');
      const img = pic.querySelector('img');
      if (sources[0]) sources[0].srcset = buildSrcset(shot, lang, 'dark', widths);
      if (sources[1]) sources[1].srcset = buildSrcset(shot, lang, 'light', widths);
      if (img) img.src = `/assets/shots/${shot}-${lang}-light-1280w.webp`;
    });
  }

  function applyLang(lang) {
    const code = lang === 'en' ? 'en' : 'vi';
    document.documentElement.lang = code;

    const title = LOOKUP.get('page_title');
    if (title) document.title = title[code];
    const desc = LOOKUP.get('page_desc');
    const metaDesc = document.querySelector('meta[name="description"]');
    if (desc && metaDesc) metaDesc.setAttribute('content', desc[code]);

    document.querySelectorAll('[data-i18n]').forEach((el) => {
      const entry = LOOKUP.get(el.dataset.i18n);
      if (!entry) return;
      const textSpan = el.querySelector(':scope > span:first-child');
      if (textSpan && el.querySelector('.m-arrow')) {
        textSpan.textContent = entry[code];
      } else {
        el.textContent = entry[code];
      }
    });

    document.querySelectorAll('[data-i18n-aria]').forEach((el) => {
      const entry = LOOKUP.get(el.dataset.i18nAria);
      if (entry) el.setAttribute('aria-label', entry[code]);
    });

    document.querySelectorAll('[data-i18n-alt]').forEach((el) => {
      const entry = LOOKUP.get(el.dataset.i18nAlt);
      if (entry) el.setAttribute('alt', entry[code]);
    });

    document.querySelectorAll('[data-lang-pill]').forEach((pill) => {
      pill.dataset.active = String(pill.dataset.langPill === code);
    });

    updateScreenshots(code);
    try {
      window.localStorage.setItem(STORAGE_KEY, code);
    } catch {
      /* ignore storage restrictions */
    }
  }

  function initLanguage() {
    let saved = 'vi';
    try {
      const stored = window.localStorage.getItem(STORAGE_KEY);
      if (stored === 'en' || stored === 'vi') saved = stored;
    } catch {
      /* default vi */
    }
    const toggle = document.getElementById('lang-switch');
    if (toggle) {
      toggle.addEventListener('click', () => {
        applyLang(document.documentElement.lang === 'vi' ? 'en' : 'vi');
      });
    }
    if (saved === 'en') applyLang('en');
  }

  function initMobileSheet() {
    const btn = document.getElementById('nav-toggle');
    const sheet = document.getElementById('mobile-nav');
    if (!btn || !sheet) return;

    const close = () => {
      btn.setAttribute('aria-expanded', 'false');
      sheet.hidden = true;
    };

    btn.addEventListener('click', () => {
      const open = btn.getAttribute('aria-expanded') === 'true';
      btn.setAttribute('aria-expanded', String(!open));
      sheet.hidden = open;
    });

    sheet.querySelectorAll('[data-sheet-link]').forEach((a) => a.addEventListener('click', close));
    document.addEventListener('keydown', (ev) => {
      if (ev.key === 'Escape' && !sheet.hidden) {
        close();
        btn.focus();
      }
    });
  }

  function initChapterClick() {
    const section = document.getElementById('features');
    if (!section) return;
    section.querySelectorAll('.mo-pc__step').forEach((step, idx, all) => {
      step.addEventListener('click', () => {
        if (!section.classList.contains('is-live')) return;
        const top = section.getBoundingClientRect().top + window.scrollY;
        const holdSpan = Math.max(1, section.offsetHeight - window.innerHeight);
        const targetY = top + ((idx + 0.15) / all.length) * holdSpan;
        window.scrollTo({ top: targetY, behavior: 'auto' });
      });
    });
  }

  function initNavCurrent() {
    const links = Array.from(document.querySelectorAll('.nav__links .nav__link[href^="#"]'));
    if (!links.length) return;
    const targets = links
      .map((a) => ({ a, el: document.getElementById(a.getAttribute('href').slice(1)) }))
      .filter((item) => item.el);
    if (!targets.length) return;

    let raf = 0;
    const sync = () => {
      raf = 0;
      const mid = window.scrollY + window.innerHeight * 0.4;
      let active = null;
      for (const item of targets) {
        if (item.el.offsetTop <= mid) active = item;
      }
      for (const item of targets) {
        if (item === active) {
          item.a.setAttribute('aria-current', 'location');
        } else {
          item.a.removeAttribute('aria-current');
        }
      }
    };
    const onScroll = () => {
      if (!raf) raf = requestAnimationFrame(sync);
    };
    window.addEventListener('scroll', onScroll, { passive: true });
    sync();
  }

  function initEntrance() {
    requestAnimationFrame(() => {
      document.documentElement.classList.add('m-enter-done');
      document.documentElement.dataset.ready = '1';
    });
  }

  initLanguage();
  initMobileSheet();
  initChapterClick();
  initNavCurrent();
  initEntrance();
})();
