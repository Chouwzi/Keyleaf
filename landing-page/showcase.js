/*
 * Keyleaf Landing Page Interactive Showcase & Bilingual (VI / EN) Controller
 * Zero external dependencies. Safe DOM node construction only.
 */
(() => {
  'use strict';

  const STORAGE_KEY = 'keyleaf:landing_lang';
  const SVG_NS = 'http://www.w3.org/2000/svg';

  const DICT = {
    vi: {
      page_title: 'Keyleaf · Ghi chú sống cho bài giảng và cuộc họp',
      page_desc:
        'Keyleaf biến bài giảng và cuộc họp trực tiếp thành ghi chú song ngữ có cấu trúc với công thức toán, sơ đồ, mốc âm thanh và khối tự khóa không bị ghi đè.',
      skip_link: 'Chuyển thẳng tới nội dung chính',
      nav_primary_aria: 'Điều hướng chính',
      nav_features: 'Tính năng',
      nav_how: 'Cách hoạt động',
      nav_privacy: 'Quyền riêng tư',
      nav_pricing: 'Bảng giá',
      nav_about: 'Giới thiệu',
      nav_signin: 'Đăng nhập',
      nav_launch: 'Mở ứng dụng',
      lang_toggle_aria: 'Chuyển ngôn ngữ giữa tiếng Việt và tiếng Anh',
      mobile_menu_aria: 'Mở trình đơn điều hướng',
      hero_eyebrow: 'Sổ tay ghi chú trực tiếp · Song ngữ Việt & Anh',
      hero_title: 'Nghe trọn vẹn. Rời phòng với trang ghi chú hoàn chỉnh.',
      hero_subhead:
        'Keyleaf biến bài giảng và cuộc họp trực tiếp thành ghi chú mạch lạc có công thức toán, sơ đồ trực quan, đoạn mã và mốc nghe lại theo từng giây. Dùng miễn phí ngay trên trình duyệt.',
      hero_cta_primary: 'Mở ứng dụng web',
      hero_cta_secondary: 'Xem bản mô phỏng',
      hero_platform_note:
        'Hoạt động trên Web, Windows, macOS, Android, iOS và tiện ích Chrome cho Google Meet. Không bắt buộc tạo tài khoản để dùng thử.',
      showcase_aria: 'Bản mô phỏng trang ghi chú sống Keyleaf',
      scenario_group_aria: 'Chọn bối cảnh buổi học hoặc cuộc họp',
      stage_group_aria: 'Chọn bước xử lý ghi chú',
      scenario_stem: 'Bài giảng STEM',
      scenario_meeting: 'Họp nhóm',
      scenario_bilingual: 'Lớp song ngữ',
      stage_audio: 'Giọng nói trực tiếp',
      stage_notes: 'Ghi chú sống',
      stage_ask: 'Hỏi bài giảng',
      voice_rail_aria: 'Luồng giọng nói đang thu',
      live_status_label: 'Đang lắng nghe',
      rail_caption: 'Giọng nói vừa thu',
      rail_hint: 'Chạm vào bất kỳ mốc [mm:ss] nào bên trang ghi chú để đối chiếu đúng câu nói gốc.',
      features_eyebrow: 'Tính năng cốt lõi',
      features_title: 'Thiết kế cho những buổi học dày đặc kiến thức và cuộc họp kỹ thuật.',
      features_lead:
        'Mọi thành phần trên trang ghi chú đều phục vụ sự tập trung: gọn gàng, rõ ràng và giữ bạn ở vị trí làm chủ.',
      feat_1_title: 'Trang ghi chú sống theo thời gian thực',
      feat_1_body:
        'Thay vì đổ ra một bức tường chữ dài khó đọc, Keyleaf tự tách tiêu đề, định nghĩa, công thức toán, sơ đồ trực quan và đoạn mã nguồn ngay khi giảng viên hoặc đồng đội đang trình bày bằng tiếng Việt lẫn tiếng Anh.',
      feat_1_detail: 'Hỗ trợ công thức toán, sơ đồ luồng, bảng biểu và định dạng mã nguồn rõ ràng.',
      feat_2_title: 'Phần bạn tự sửa luôn được bảo vệ',
      feat_2_body:
        'Bạn có thể nhấn vào bất kỳ dòng nào để bổ sung ý hiểu của mình ngay giữa buổi học. Keyleaf tự động khóa bảo vệ đoạn đó để các lần sắp xếp sau không bao giờ ghi đè lên chữ của bạn.',
      feat_2_detail: 'AI làm phần tổ chức. Bạn luôn giữ quyền quyết định cuối cùng.',
      feat_3_title: 'Mốc âm thanh chạm là nghe lại ngay',
      feat_3_body:
        'Mỗi khối nội dung đều gắn sẵn một nút mốc [mm:ss] ngay lề phải. Khi ôn bài trước kỳ thi hoặc xem lại quyết định cuộc họp, chạm một lần để nhảy thẳng tới đúng câu nói gốc mà không phải tua mò.',
      feat_3_detail: 'Luôn hiển thị rõ ràng, không ẩn sau thao tác di chuột.',
      feat_4_title: 'Hỏi đáp bám sát nội dung buổi học',
      feat_4_body:
        'Cần giải thích lại một công thức khó, tóm tắt các đầu việc hay tự tạo câu hỏi ôn tập? Trợ lý học tập chỉ trả lời dựa trên chính buổi học của bạn kèm dẫn chứng mốc thời gian cụ thể để kiểm chứng.',
      feat_4_detail: 'Giảm đoán mò nhờ dẫn nguồn trực tiếp về đúng đoạn ghi chú.',
      feat_5_title: 'Lớp học, Google Meet và tệp ghi sẵn',
      feat_5_body:
        'Thu trực tiếp từ micro trên giảng đường, theo dõi phụ đề Google Meet bằng bảng cạnh Chrome không cần bot tham gia phòng họp, hoặc tải lên bản ghi âm, tài liệu và video có sẵn để tóm tắt gọn gàng.',
      feat_5_detail: 'Phù hợp cho cả lớp học trực tiếp lẫn họp từ xa.',
      feat_6_title: 'Lưu trên thiết bị trước, đồng bộ khi bạn cần',
      feat_6_body:
        'Mở ứng dụng là ghi chú ngay, kể cả khi mạng lớp học chập chờn. Mọi ghi chú và bản ghi âm được lưu chắc chắn trên thiết bị trước tiên, và tự động đồng bộ qua các máy khác ngay khi bạn đăng nhập tài khoản đám mây.',
      feat_6_detail: 'Chủ động chọn chế độ miễn phí cục bộ hoặc đồng bộ xuyên suốt.',
      how_eyebrow: 'Cách hoạt động',
      how_title: 'Ba bước nhẹ nhàng từ lời giảng đến tài liệu ôn tập.',
      how_lead: 'Không cần cấu hình phức tạp hay chuyển qua lại giữa nhiều ứng dụng.',
      step_1_title: 'Ghi âm hoặc kết nối cuộc họp',
      step_1_body:
        'Mở Keyleaf trên trình duyệt hoặc ứng dụng cài sẵn, chọn môn học rồi nhấn Bắt đầu bài giảng. Với cuộc họp trực tuyến, mở bảng cạnh Chrome cho Google Meet.',
      step_2_title: 'Ghi chú tự hình thành theo mạch nói',
      step_2_body:
        'Các ý chính, công thức, sơ đồ và mốc thời gian xuất hiện gọn gàng theo thời gian thực. Bạn cứ tự do ghi thêm chú thích riêng mà không lo bị sửa mất.',
      step_3_title: 'Hỏi lại, xuất tệp và đồng bộ',
      step_3_body:
        'Sau buổi học, hỏi trợ lý về bất kỳ đoạn nào còn thắc mắc, nghe lại đúng câu gốc, xuất bản in gọn gàng hoặc đồng bộ giữa điện thoại và máy tính.',
      privacy_eyebrow: 'Quyền riêng tư và minh bạch',
      privacy_title: 'Biết rõ dữ liệu của bạn nằm ở đâu.',
      privacy_lead:
        'Không dùng lời hứa chung chung. Đây là cách Keyleaf xử lý ghi chú và âm thanh ở hai chế độ sử dụng.',
      priv_1_title: 'Ưu tiên lưu trên máy',
      priv_1_body:
        'Bạn có thể dùng Keyleaf mà không cần tài khoản. Toàn bộ môn học, trang ghi chú và âm thanh ở chế độ cá nhân nằm ngay trên thiết bị của bạn.',
      priv_2_title: 'Khóa riêng hoặc máy chủ Keyleaf',
      priv_2_body:
        'Tự điền khóa truy cập AI cá nhân để gửi trực tiếp tới nhà cung cấp bạn tin cậy, hoặc chọn Cloud Pro nếu muốn mở lên là dùng ngay.',
      priv_3_title: 'Không bán dữ liệu, không quảng cáo',
      priv_3_body:
        'Ghi chú và bản ghi âm riêng tư của bạn không bao giờ bị bán cho bên thứ ba hay dùng để quảng cáo. Bạn có thể xuất hoặc xóa dữ liệu bất cứ lúc nào.',
      privacy_table_aria: 'Bảng đối chiếu nơi lưu trữ dữ liệu',
      tbl_col_item: 'Thành phần',
      tbl_col_local: 'Chế độ Cá nhân (Local & BYOK)',
      tbl_col_cloud: 'Keyleaf Cloud Pro (Tùy chọn)',
      tbl_row1_label: 'Trang ghi chú',
      tbl_row1_local: 'Lưu cục bộ trên trình duyệt hoặc ứng dụng của thiết bị.',
      tbl_row1_cloud: 'Lưu trên thiết bị và đồng bộ tự động qua kết nối mã hóa khi đăng nhập.',
      tbl_row2_label: 'Xử lý AI trực tiếp',
      tbl_row2_local: 'Dùng khóa truy cập cá nhân do bạn tự chọn cấu hình.',
      tbl_row2_cloud: 'Chạy sẵn qua máy chủ Keyleaf, không cần tự tạo hay quản lý khóa riêng.',
      tbl_row3_label: 'Tài khoản đăng nhập',
      tbl_row3_local: 'Không yêu cầu tạo tài khoản hay thẻ thanh toán.',
      tbl_row3_cloud: 'Đăng nhập bằng email mật khẩu hoặc tài khoản liên kết do máy chủ hỗ trợ.',
      tbl_row4_label: 'Xuất và xóa dữ liệu',
      tbl_row4_local: 'Sao chép hoặc lưu tệp ghi chú ngay lập tức, toàn quyền xóa trên máy.',
      tbl_row4_cloud: 'Xuất mọi ghi chú bất kỳ lúc nào, đăng xuất mọi thiết bị hoặc xóa bản đồng bộ.',
      plat_eyebrow: 'Đa nền tảng',
      plat_title: 'Một không gian ghi chú nhất quán trên mọi thiết bị.',
      plat_lead: 'Bắt đầu ngay trên trình duyệt hôm nay, cùng các bản ứng dụng gốc đang được hoàn thiện đồng bộ.',
      plat_web_name: 'Ứng dụng Web',
      plat_web_desc: 'Mở trực tiếp trên Chrome, Safari, Edge. Cài thành ứng dụng độc lập.',
      plat_meet_name: 'Chrome · Google Meet',
      plat_meet_desc: 'Bảng ghi chú gắn cạnh cửa sổ họp, gọn nhẹ và không thêm bot vào phòng.',
      plat_android_name: 'Android',
      plat_android_desc: 'Tối ưu cho máy tính bảng và điện thoại, thu âm ổn định ngay cả khi tắt màn hình.',
      plat_desktop_name: 'Windows & macOS',
      plat_desktop_desc: 'Ứng dụng máy tính gọn nhẹ, hỗ trợ thu âm hệ thống cho họp và bài giảng trực tuyến.',
      plat_ios_name: 'iOS & iPadOS',
      plat_ios_desc: 'Tích hợp màn hình khóa, tiện ích chia sẻ nhanh và lưu trữ an toàn trên thiết bị Apple.',
      plat_status_ready: 'Sẵn sàng ngay',
      plat_status_beta: 'Bản thử nghiệm',
      pricing_eyebrow: 'Bảng giá rõ ràng',
      pricing_title: 'Miễn phí trên thiết bị. Chỉ trả phí cho phần đám mây.',
      pricing_lead:
        'Bắt đầu ngay mà không cần thẻ thanh toán. Nâng cấp khi bạn muốn đồng bộ nhiều máy hoặc dùng AI dựng sẵn không cần thiết lập.',
      tier1_name: 'Cá nhân · Local & BYOK',
      tier1_period: 'Mãi mãi trên thiết bị của bạn',
      tier1_desc: 'Đầy đủ trải nghiệm ghi chú lõi cho sinh viên và người muốn kiểm soát hoàn toàn dữ liệu tại chỗ.',
      tier1_f1: 'Lưu hoàn toàn trên thiết bị, không giới hạn số buổi ghi chú',
      tier1_f2: 'Tự dùng khóa dịch vụ AI cá nhân (BYOK) không bị giới hạn nhân tạo',
      tier1_f3: 'Đầy đủ công thức toán, sơ đồ, mốc âm thanh và khối tự khóa',
      tier1_f4: 'Xuất tài liệu gọn gàng bất cứ lúc nào',
      tier1_cta: 'Mở ứng dụng miễn phí',
      tier2_name: 'Cloud Pro',
      tier2_badge: 'Early Access Beta',
      tier2_price: 'Miễn phí Beta',
      tier2_period: 'Dự kiến $9 / tháng sau giai đoạn Beta',
      tier2_desc: 'Mở lên là dùng ngay trên mọi thiết bị mà không cần tự cấu hình khóa dịch vụ.',
      tier2_f1: 'Mọi tính năng của gói Cá nhân, cộng thêm đồng bộ đa thiết bị',
      tier2_f2: 'Keyleaf Server AI sẵn sàng ngay khi đăng nhập, không cần cấu hình',
      tier2_f3: 'Sao lưu đám mây an toàn và giữ nguyên mọi đoạn bạn đã khóa',
      tier2_f4: 'Hỗ trợ đồng thời chế độ máy chủ và khóa cá nhân khi cần',
      tier2_cta: 'Dùng thử Cloud Pro',
      tier3_name: 'Nhóm & Trường học',
      tier3_price: 'Liên hệ',
      tier3_period: 'Ưu đãi cho lớp học và nhóm nghiên cứu',
      tier3_desc: 'Dành cho phòng nghiên cứu, câu lạc bộ học thuật hoặc nhóm nhỏ muốn triển khai thống nhất.',
      tier3_f1: 'Mức phí ưu đãi cho sinh viên, giảng viên và nhóm nghiên cứu',
      tier3_f2: 'Hỗ trợ thiết lập máy chủ riêng hoặc hạn mức dùng chung theo nhóm',
      tier3_f3: 'Trao đổi trực tiếp cùng nhóm phát triển về lộ trình tính năng',
      tier3_cta: 'Liên hệ nhóm phát triển',
      guarantee_title: 'Cam kết không khóa dữ liệu',
      guarantee_body:
        'Ghi chú luôn thuộc về bạn. Bạn có thể xuất tài liệu bất cứ lúc nào, và nếu ngừng dùng Cloud Pro, Keyleaf vẫn tiếp tục chạy hoàn toàn miễn phí trên thiết bị của bạn.',
      about_eyebrow: 'Giới thiệu Keyleaf',
      about_title: 'Được xây dựng bởi nhóm bốn kỹ sư muốn việc ghi chú bớt vội vã.',
      about_p1:
        'Chúng mình bắt đầu Keyleaf từ một vấn đề rất quen thuộc trên giảng đường và trong các buổi thảo luận kỹ thuật: mỗi khi cố chép kịp một công thức hay sơ đồ, ta lại bỏ lỡ mạch giải thích của người nói. Các công cụ chép lời tự động thường trả về một đoạn văn dài rời rạc, và tệ hơn là mỗi lần bạn tự sửa, chúng lại ghi đè mất.',
      about_p2:
        'Keyleaf hiện đang ở giai đoạn đầu và phát triển công khai cùng cộng đồng người dùng sớm. Chúng mình chọn không treo biểu trưng doanh nghiệp giả hay những con số thổi phồng: thay vào đó, bạn có thể mở thẳng ứng dụng web để kiểm chứng từng tính năng chỉ trong vài phút.',
      about_pr1_title: 'Tĩnh lặng và rõ ràng',
      about_pr1_body: 'Ít thanh công cụ thừa, giữ trang giấy ghi chú làm tâm điểm duy nhất.',
      about_pr2_title: 'Tôn trọng quyền chủ động',
      about_pr2_body: 'Mọi dòng bạn tự viết đều được bảo vệ. Dữ liệu luôn xuất được dễ dàng.',
      about_pr3_title: 'Minh bạch từng bước',
      about_pr3_body: 'Cải thiện đều đặn từ phản hồi thật của sinh viên, kỹ sư và nhóm nhỏ.',
      about_github: 'Xem mã nguồn trên GitHub',
      about_try: 'Trải nghiệm ngay trên Web',
      faq_eyebrow: 'Câu hỏi thường gặp',
      faq_title: 'Những điều bạn cần biết trước khi bắt đầu.',
      faq_1_q: 'Có cần tạo tài khoản trước khi dùng thử Keyleaf không?',
      faq_1_a:
        'Không bắt buộc. Bạn có thể mở ứng dụng web, chọn tiếp tục không cần tài khoản để ghi chú cục bộ trên máy và kết nối khóa AI cá nhân của riêng mình. Chỉ cần tạo tài khoản khi bạn muốn dùng Keyleaf Server AI hoặc đồng bộ nhiều thiết bị.',
      faq_2_q: 'Dùng khóa AI cá nhân (BYOK) khác gì với Cloud Pro?',
      faq_2_a:
        'Với gói Cá nhân, ứng dụng miễn phí hoàn toàn và bạn tự nhập khóa truy cập từ nhà cung cấp AI của mình. Với Cloud Pro, Keyleaf chuẩn bị sẵn máy chủ AI để bạn mở lên là dùng ngay, kèm đồng bộ đa thiết bị và sao lưu đám mây.',
      faq_3_q: 'Khi mình sửa ghi chú giữa buổi học, AI có ghi đè mất không?',
      faq_3_a:
        'Không. Ngay khi bạn chỉnh sửa một khối nội dung, Keyleaf đánh dấu khối đó là do bạn khóa bảo vệ. Những câu nói mới đến sau sẽ được sắp xếp xung quanh mà không bao giờ thay đổi phần chữ bạn đã viết.',
      faq_4_q: 'Keyleaf có hỗ trợ lớp học nói xen kẽ tiếng Việt và tiếng Anh không?',
      faq_4_a:
        'Có. Keyleaf được thiết kế riêng cho bối cảnh giảng đường và cuộc họp song ngữ Việt và Anh, giữ chính xác thuật ngữ chuyên ngành, công thức toán và đoạn mã nguồn mà không dịch gượng.',
      faq_5_q: 'Điều gì xảy ra nếu mình mất mạng hoặc ngừng dùng gói đám mây?',
      faq_5_a:
        'Ghi chú và bản ghi âm đã lưu trên thiết bị vẫn mở, đọc và xuất bình thường khi ngoại tuyến. Nếu bạn dừng Cloud Pro, bạn không bao giờ bị khóa mất dữ liệu và vẫn dùng tiếp chế độ cục bộ miễn phí trọn đời.',
      faq_6_q: 'Keyleaf có thể tóm tắt tệp bài giảng hoặc video ghi sẵn không?',
      faq_6_a:
        'Có. Ngoài thu âm trực tiếp và Google Meet, bạn có thể tải lên tệp ghi âm, tài liệu hoặc video bài giảng có sẵn để Keyleaf tổng hợp thành trang ghi chú cùng định dạng ngay trong môn học.',
      final_title: 'Sẵn sàng cho bài giảng hoặc cuộc họp tiếp theo?',
      final_lead: 'Mở Keyleaf ngay trên trình duyệt. Ghi chú rõ ràng ngay từ phút đầu tiên.',
      final_secondary: 'Xem bảng giá',
      footer_tagline: 'Sổ tay ghi chú sống song ngữ cho bài giảng và cuộc họp. Lưu cục bộ trước, đồng bộ khi bạn cần.',
      footer_product: 'Sản phẩm',
      footer_resources: 'Tài nguyên',
      footer_faq: 'Câu hỏi thường gặp',
      footer_copy: '© 2026 Keyleaf. Xây dựng với sự tôn trọng quyền riêng tư của người học.',
      footer_lang_note: 'Hỗ trợ tiếng Việt và tiếng Anh',
    },
    en: {
      page_title: 'Keyleaf · Living notes for lectures and meetings',
      page_desc:
        'Keyleaf turns live lectures and meetings into structured bilingual notes with math equations, visual diagrams, audio jump timestamps, and protected manual edits.',
      skip_link: 'Skip to main content',
      nav_primary_aria: 'Primary navigation',
      nav_features: 'Features',
      nav_how: 'How It Works',
      nav_privacy: 'Privacy',
      nav_pricing: 'Pricing',
      nav_about: 'About',
      nav_signin: 'Sign In',
      nav_launch: 'Launch App',
      lang_toggle_aria: 'Switch language between Vietnamese and English',
      mobile_menu_aria: 'Toggle navigation menu',
      hero_eyebrow: 'Real-Time Living Notebook · Bilingual EN & VI',
      hero_title: 'Listen fully. Leave with structured notes.',
      hero_subhead:
        'Keyleaf turns live lectures and meetings into clear notes with formatted math equations, visual diagrams, code blocks, and one-tap audio jump timestamps. Start free right in your browser.',
      hero_cta_primary: 'Launch Web App',
      hero_cta_secondary: 'Explore Demo',
      hero_platform_note:
        'Available on Web, Windows, macOS, Android, iOS, and the Chrome companion for Google Meet. No account required to try.',
      showcase_aria: 'Interactive Keyleaf living note preview',
      scenario_group_aria: 'Choose a lecture or meeting scenario',
      stage_group_aria: 'Choose a workflow stage',
      scenario_stem: 'STEM Lecture',
      scenario_meeting: 'Team Meeting',
      scenario_bilingual: 'Bilingual Class',
      stage_audio: 'Live Speech',
      stage_notes: 'Living Notes',
      stage_ask: 'Ask Your Notes',
      voice_rail_aria: 'Live spoken audio stream',
      live_status_label: 'Listening',
      rail_caption: 'Recent Speech',
      rail_hint: 'Select any [mm:ss] timestamp on the right to jump back to the exact spoken line.',
      features_eyebrow: 'Core Features',
      features_title: 'Built for dense lectures and technical meetings.',
      features_lead:
        'Every detail on the page stays quiet so you can follow the speaker while your notes stay structured and editable.',
      feat_1_title: 'Living Canvas in Real Time',
      feat_1_body:
        'Instead of dumping an unreadable wall of words, Keyleaf organizes headings, definitions, formatted math equations, visual diagrams, and code snippets in real time across English and Vietnamese.',
      feat_1_detail: 'Supports math formulas, clean diagrams, tables, and readable code blocks.',
      feat_2_title: 'Protected Edits Never Overwritten',
      feat_2_body:
        'Click into any paragraph mid-session to add your own insight or fix a term. Keyleaf locks your edit automatically so live AI updates flow cleanly around your words, never over them.',
      feat_2_detail: 'AI handles organization. You always keep final authorship.',
      feat_3_title: 'Audio Jump Timestamps',
      feat_3_body:
        'Every note block carries an always-visible [mm:ss] margin button. During exam review or project follow-ups, tap once to replay the exact spoken moment without scrubbing through an hour-long recording.',
      feat_3_detail: 'Always visible in the margin, with zero hover-only controls.',
      feat_4_title: 'Instant Grounded Q&A',
      feat_4_body:
        'Need a clearer formula walkthrough, a decision recap, or practice questions? Ask Your Notes answers strictly from your session and cites the exact timestamps so every claim is easy to verify.',
      feat_4_detail: 'Grounded directly in your session with clickable timestamp citations.',
      feat_5_title: 'Classroom, Google Meet, and Files',
      feat_5_body:
        'Capture live from your device microphone, follow Google Meet in the quiet Chrome side panel with no meeting bot joining the call, or upload recorded audio, documents, and videos to summarize cleanly.',
      feat_5_detail: 'Works seamlessly for in-person classes, remote calls, and recorded media.',
      feat_6_title: 'Offline-First with Optional Cloud Sync',
      feat_6_body:
        'Open Keyleaf and start writing even on spotty lecture-hall Wi-Fi. Notes and recordings save directly on your device first, then sync smoothly across devices whenever you sign into Cloud Pro.',
      feat_6_detail: 'Choose free local-only storage or automatic cross-device sync.',
      how_eyebrow: 'How It Works',
      how_title: 'Three calm steps from live speech to study guide.',
      how_lead: 'No heavy setup, no juggling three apps during class or meetings.',
      step_1_title: 'Capture Live or Join Meet',
      step_1_body:
        'Open Keyleaf on the web or native app, pick a course or workspace, and tap Start Lecture. For remote meetings, open the Chrome side panel beside Google Meet.',
      step_2_title: 'Watch Living Notes Form',
      step_2_body:
        'Headings, math equations, visual diagrams, and timestamps settle into place as people speak. Edit any line freely whenever a thought strikes.',
      step_3_title: 'Ask, Export, and Sync',
      step_3_body:
        'Review with grounded Q&A, jump straight to any audio moment, export clean printable or plain-text files, or sign in to keep every device in sync.',
      privacy_eyebrow: 'Privacy & Transparency',
      privacy_title: 'Clear about where your data goes.',
      privacy_lead:
        'No vague promises. Here is exactly how Keyleaf handles notes and audio in both modes.',
      priv_1_title: 'Local Storage by Default',
      priv_1_body:
        'Use Keyleaf without creating an account. Courses, notes, and recordings in Personal mode live right on your device.',
      priv_2_title: 'Your Access Key or Keyleaf Server',
      priv_2_body:
        'Connect your own personal AI access key directly to your preferred provider, or choose Cloud Pro for zero-setup hosted synthesis.',
      priv_3_title: 'No Ads, No Data Selling',
      priv_3_body:
        'We never sell your private notes or recordings and never show ads. Export or delete your synced data whenever you choose.',
      privacy_table_aria: 'Where your data goes comparison table',
      tbl_col_item: 'Area',
      tbl_col_local: 'Personal Mode (Local & BYOK)',
      tbl_col_cloud: 'Keyleaf Cloud Pro (Optional)',
      tbl_row1_label: 'Your Notes',
      tbl_row1_local: 'Stored locally inside your browser or device app.',
      tbl_row1_cloud: 'Stored on-device and synced automatically over encrypted connections.',
      tbl_row2_label: 'Live AI Notes',
      tbl_row2_local: 'Uses your own personal AI access key directly.',
      tbl_row2_cloud: 'Ready out of the box via Keyleaf Server AI with zero setup.',
      tbl_row3_label: 'Account Sign-In',
      tbl_row3_local: 'No account or payment card required.',
      tbl_row3_cloud: 'Sign in with email and password or enabled social providers.',
      tbl_row4_label: 'Export & Control',
      tbl_row4_local: 'Copy notes or save portable files anytime; clear local data in one tap.',
      tbl_row4_cloud: 'Export anytime, sign out across all devices, or delete synced records.',
      plat_eyebrow: 'Cross-Platform',
      plat_title: 'One calm workspace on every screen.',
      plat_lead: 'Start instantly on the web today while our native companions roll out alongside it.',
      plat_web_name: 'Web App',
      plat_web_desc: 'Runs right in Chrome, Safari, and Edge. Installable as a standalone app.',
      plat_meet_name: 'Chrome · Google Meet',
      plat_meet_desc: 'Side-panel companion that captures live meetings with no bot joining the call.',
      plat_android_name: 'Android',
      plat_android_desc: 'Tuned for tablets and phones with dependable background lecture recording.',
      plat_desktop_name: 'Windows & macOS',
      plat_desktop_desc: 'Lightweight desktop shell with system audio capture for calls and lectures.',
      plat_ios_name: 'iOS & iPadOS',
      plat_ios_desc: 'Built for Apple devices with quick share extensions and secure on-device storage.',
      plat_status_ready: 'Ready Now',
      plat_status_beta: 'Early Preview',
      pricing_eyebrow: 'Transparent Pricing',
      pricing_title: 'Free on your device. Pay only for hosted cloud.',
      pricing_lead:
        'Start right away with no credit card. Upgrade only when you want cross-device sync and zero-setup hosted AI.',
      tier1_name: 'Personal · Local & BYOK',
      tier1_period: 'Forever on your device',
      tier1_desc: 'The full core notebook for students and builders who want full local ownership.',
      tier1_f1: 'Stored entirely on your device with unlimited local sessions',
      tier1_f2: 'Bring your own personal AI access key with zero artificial caps',
      tier1_f3: 'Full math equations, diagrams, audio jump timestamps, and protected edits',
      tier1_f4: 'Export clean notes and printable study sheets anytime',
      tier1_cta: 'Launch Free Web App',
      tier2_name: 'Cloud Pro',
      tier2_badge: 'Early Access Beta',
      tier2_price: 'Free in Beta',
      tier2_period: 'Planned $9 / month after Beta',
      tier2_desc: 'Sign in and start capturing on every device with zero access-key setup.',
      tier2_f1: 'Everything in Personal, plus automatic cross-device sync',
      tier2_f2: 'Keyleaf Server AI ready out of the box on every device',
      tier2_f3: 'Encrypted cloud backup while preserving every edit you locked',
      tier2_f4: 'Supports hybrid server plus personal access key mode whenever you want',
      tier2_cta: 'Try Cloud Pro Free',
      tier3_name: 'Teams & Schools',
      tier3_price: 'Contact',
      tier3_period: 'Custom plans for classes and research groups',
      tier3_desc: 'For labs, study groups, and small teams looking for shared rollout and support.',
      tier3_f1: 'Discounted seats for students, educators, and academic labs',
      tier3_f2: 'Optional dedicated server setup and shared group allowances',
      tier3_f3: 'Direct roadmap conversation with the engineers building Keyleaf',
      tier3_cta: 'Contact Our Team',
      guarantee_title: 'No Lock-In Guarantee',
      guarantee_body:
        'Your notes always belong to you. Export your library anytime, and if you ever stop using Cloud Pro, Keyleaf keeps working locally on your device for free.',
      about_eyebrow: 'About Keyleaf',
      about_title: 'Built by four engineers who wanted calmer notes.',
      about_p1:
        'We started building Keyleaf from a problem we ran into every week in university lectures and engineering reviews: the moment you scramble to copy a formula or diagram, you lose the thread of what the speaker is explaining. Standard transcript tools dump long walls of text, and worse, overwrite your own notes when they refresh.',
      about_p2:
        'Keyleaf is an early-stage independent project built openly alongside our first users. Instead of putting up fake company logos or inflated testimonials, we prefer letting you open the web app and judge the notebook yourself in two minutes.',
      about_pr1_title: 'Calm over noisy',
      about_pr1_body: 'Quiet rails and crisp typography keep the note sheet in focus.',
      about_pr2_title: 'User authorship first',
      about_pr2_body: 'Every block you edit stays protected, and every note exports cleanly.',
      about_pr3_title: 'Honest from day one',
      about_pr3_body: 'Shaped directly by real student, researcher, and small-team feedback.',
      about_github: 'View on GitHub',
      about_try: 'Try the Web App',
      faq_eyebrow: 'Frequently Asked Questions',
      faq_title: 'Straight answers before you start.',
      faq_1_q: 'Do I need an account to try Keyleaf?',
      faq_1_a:
        'No. Open the web app and choose to continue without an account to capture locally on your device with your own AI access key. You only need an account if you want Keyleaf Server AI or multi-device cloud sync.',
      faq_2_q: 'How is Personal BYOK different from Cloud Pro?',
      faq_2_a:
        'In Personal mode, Keyleaf is free forever and connects using your own personal AI access key. In Cloud Pro, Keyleaf handles hosted AI synthesis out of the box alongside automatic cross-device sync and cloud backup.',
      faq_3_q: 'Will live AI updates overwrite edits I type myself?',
      faq_3_a:
        'Never. As soon as you edit a block, Keyleaf marks it as protected by you. Incoming live speech organizes cleanly around your edits and leaves your wording untouched.',
      faq_4_q: 'Does Keyleaf handle mixed Vietnamese and English sessions?',
      faq_4_a:
        'Yes. Keyleaf was built from the ground up for bilingual classrooms and technical discussions, keeping technical terminology, math formulas, and code accurate without awkward translations.',
      faq_5_q: 'What happens if I go offline or cancel Cloud Pro?',
      faq_5_a:
        'Notes and recordings saved on your device remain readable, editable, and exportable offline. If you cancel Cloud Pro, you never lose access to your notes and can keep using Personal local mode for free forever.',
      faq_6_q: 'Can Keyleaf summarize pre-recorded files or videos?',
      faq_6_a:
        'Yes. Beyond live mic capture and Google Meet, you can upload existing audio, documents, or lecture videos to generate matching structured notes inside any course.',
      final_title: 'Ready for your next lecture or meeting?',
      final_lead: 'Open Keyleaf right in your browser and leave with notes you will actually review.',
      final_secondary: 'View Pricing',
      footer_tagline: 'Bilingual living notebook for lectures and meetings. Local-first, synced when you want it.',
      footer_product: 'Product',
      footer_resources: 'Resources',
      footer_faq: 'FAQ',
      footer_copy: '© 2026 Keyleaf. Built with respect for your focus and privacy.',
      footer_lang_note: 'Available in Vietnamese and English',
    },
  };

  const SCENARIOS = {
    stem: {
      timer: '04:12',
      vi: {
        course: 'CS204 · Cấu trúc dữ liệu & Giải thuật',
        title: 'Phân tích độ phức tạp bằng Định lý Thợ',
        badge: 'Ghi chú trực tiếp',
        utterances: [
          {
            ts: '03:54',
            speaker: 'Giảng viên',
            text: 'Mỗi bước Merge Sort chia mảng thành hai nửa đều nhau rồi trộn lại theo thời gian tuyến tính.',
          },
          {
            ts: '04:12',
            speaker: 'Giảng viên',
            text: 'Hệ thức truy hồi là T(n) bằng 2 lần T(n/2) cộng O(n), rơi đúng vào Trường hợp 2 của Định lý Thợ.',
          },
          {
            ts: '04:48',
            speaker: 'Giảng viên',
            text: 'Các bạn lưu ý so sánh kết quả này với trường hợp xấu nhất của Quick Sort khi chọn trục lệch.',
          },
        ],
        audioStageTitle: 'Đang nghe và tách ý theo nhịp giảng',
        audioStageBody:
          'Keyleaf ghi nhận lời giảng song ngữ cùng mốc thời gian từng câu. Ngay khi xuất hiện điểm ngắt tự nhiên, các ý rời rạc sẽ được tổ chức thành tiêu đề, công thức toán và sơ đồ mà không làm gián đoạn việc nghe.',
        audioStagePill: 'Đang lưu âm thanh cục bộ',
        heading: 'Hệ thức truy hồi của Merge Sort',
        prose:
          'Mỗi lần đệ quy chia bài toán kích thước n thành 2 bài toán con kích thước n/2 và cần chi phí trộn tuyến tính O(n) ở mỗi tầng.',
        mainTs: '04:12',
        formula: 'T(n) = 2T(n/2) + O(n)   =>   T(n) = O(n log n)',
        formulaNote: 'Với a = 2, b = 2 nên n^(log_2 2) = n khớp với chi phí trộn f(n) = O(n) (Trường hợp 2).',
        diagramLabel: 'Sơ đồ cây đệ quy chia đôi của Merge Sort với độ sâu log n',
        diagramNodes: ['T(n)', 'T(n/2)', 'T(n/2)', 'O(n)', 'O(n)'],
        protectedLabel: 'Bạn đã khóa',
        protectedCopy:
          'Ghi chú riêng: Ôn kỹ Trường hợp 2 và phân biệt với trường hợp xấu nhất O(n^2) của Quick Sort cho bài giữa kỳ.',
        protectedSub: 'Mọi cập nhật trực tiếp sẽ xếp gọn xung quanh và không bao giờ ghi đè phần bạn đã sửa.',
        protectedTs: '04:48',
        askTitle: 'Trợ lý bám sát bài giảng',
        askQuestion: 'Vì sao Merge Sort luôn giữ O(n log n) còn Quick Sort thì có thể chậm xuống O(n^2)?',
        askAnswer:
          'Merge Sort luôn chia đều mảng thành hai nửa kích thước n/2 ở mọi dữ liệu đầu vào nên độ sâu cây luôn là log n. Trong khi đó Quick Sort phụ thuộc vào điểm chọn trục; nếu trục bị lệch liên tiếp, phân hoạch trở nên mất cân bằng.',
        askCiteLabel: 'Dẫn nguồn từ buổi học:',
        askCitations: ['03:54', '04:12', '04:48'],
      },
      en: {
        course: 'CS204 · Data Structures & Algorithms',
        title: 'Analyzing Recurrences with the Master Theorem',
        badge: 'Living Note',
        utterances: [
          {
            ts: '03:54',
            speaker: 'Instructor',
            text: 'Each step of Merge Sort splits the array into two equal halves and merges them in linear time.',
          },
          {
            ts: '04:12',
            speaker: 'Instructor',
            text: 'That gives T(n) equals 2T(n/2) plus O(n), which lands right in Case 2 of the Master Theorem.',
          },
          {
            ts: '04:48',
            speaker: 'Instructor',
            text: 'Make sure to contrast this bound with worst-case Quick Sort when pivot selection is skewed.',
          },
        ],
        audioStageTitle: 'Listening and organizing along natural pauses',
        audioStageBody:
          'Keyleaf captures live speech with exact per-phrase timestamps. At natural pauses, spoken ideas fold into clean headings, math equations, and diagrams while you keep your eyes on the board.',
        audioStagePill: 'Audio saved locally',
        heading: 'Merge Sort Recurrence Relation',
        prose:
          'Every recursive step splits an input of size n into 2 subproblems of size n/2, with O(n) linear merge work across each level.',
        mainTs: '04:12',
        formula: 'T(n) = 2T(n/2) + O(n)   =>   T(n) = O(n log n)',
        formulaNote: 'Here a = 2, b = 2 so n^(log_2 2) = n matches f(n) = O(n) (Case 2).',
        diagramLabel: 'Divide and conquer recursion tree for Merge Sort with depth log n',
        diagramNodes: ['T(n)', 'T(n/2)', 'T(n/2)', 'O(n)', 'O(n)'],
        protectedLabel: 'Protected by you',
        protectedCopy:
          'My note: Review Case 2 and contrast against O(n^2) worst-case Quick Sort before the midterm.',
        protectedSub: 'Live updates organize around this block and never overwrite your wording.',
        protectedTs: '04:48',
        askTitle: 'Grounded Session Assistant',
        askQuestion: 'Why does Merge Sort stay O(n log n) while Quick Sort can degrade to O(n^2)?',
        askAnswer:
          'Merge Sort always splits the array into two equal n/2 halves regardless of input order, keeping tree depth at log n. Quick Sort depends on pivot balance, so skewed pivots produce unbalanced partitions.',
        askCiteLabel: 'Cited moments:',
        askCitations: ['03:54', '04:12', '04:48'],
      },
    },
    meeting: {
      timer: '18:24',
      vi: {
        course: 'Sản phẩm · Rà soát bản phát hành Q2',
        title: 'Đồng bộ đa thiết bị và danh mục trước khi ra mắt',
        badge: 'Biên bản sống',
        utterances: [
          {
            ts: '17:40',
            speaker: 'Lan · Sản phẩm',
            text: 'Bản web đã chạy ổn chế độ lưu trên máy, giờ ưu tiên hoàn thiện đăng nhập và đồng bộ đám mây.',
          },
          {
            ts: '18:05',
            speaker: 'Minh · Kỹ thuật',
            text: 'Thứ Năm sẽ chốt kiểm thử luồng đăng nhập email và đăng nhập mạng xã hội trên máy chủ thử nghiệm.',
          },
          {
            ts: '18:24',
            speaker: 'Lan · Sản phẩm',
            text: 'Mình thống nhất giữ gói Cá nhân miễn phí trọn đời, chỉ tính phí phần đồng bộ và máy chủ AI sau Beta.',
          },
        ],
        audioStageTitle: 'Theo dõi cuộc họp Google Meet không cần bot',
        audioStageBody:
          'Bảng cạnh Chrome ghi nhận lời trao đổi trực tiếp, tách rõ quyết định, người phụ trách và mốc thời gian mà không chen vào danh sách người tham gia phòng họp.',
        audioStagePill: 'Bảng cạnh Google Meet',
        heading: 'Đầu việc chốt cho tuần phát hành',
        prose:
          'Hoàn thiện luồng đăng nhập và đồng bộ ghi chú giữa trình duyệt và máy tính trước thứ Sáu; giữ trải nghiệm mở lên dùng ngay không cần tài khoản cho người mới.',
        mainTs: '18:05',
        formula: 'Thứ Năm: Kiểm thử đăng nhập   ->   Thứ Sáu: Mở bản Early Access Beta',
        formulaNote: 'Phụ trách chính: Minh (đồng bộ và đăng nhập) · Lan (hướng dẫn người dùng mới).',
        diagramLabel: 'Luồng phát hành gồm ba bước: Lưu trên máy, Đồng bộ đám mây và Mở Beta',
        diagramNodes: ['Mở Web App', 'Lưu cục bộ', 'Đồng bộ Cloud', 'Sẵn sàng', 'Tùy chọn'],
        protectedLabel: 'Bạn đã khóa',
        protectedCopy:
          'Quyết định chốt: Giữ gói Cá nhân miễn phí mãi mãi. Cam kết xuất toàn bộ ghi chú một chạm không khóa dữ liệu.',
        protectedSub: 'Đoạn quyết định bạn tự chốt được khóa cố định xuyên suốt buổi họp.',
        protectedTs: '18:24',
        askTitle: 'Hỏi lại biên bản họp',
        askQuestion: 'Các mốc thời gian và người phụ trách chính trước thứ Sáu là gì?',
        askAnswer:
          'Minh phụ trách chốt kiểm thử đăng nhập email và đăng nhập liên kết vào thứ Năm. Nhóm thống nhất giữ miễn phí trọn đời cho gói Cá nhân trước khi mở Early Access Beta vào thứ Sáu.',
        askCiteLabel: 'Dẫn nguồn cuộc họp:',
        askCitations: ['17:40', '18:05', '18:24'],
      },
      en: {
        course: 'Product · Q2 Launch Review',
        title: 'Cross-Device Sync and Pre-Launch Checklist',
        badge: 'Living Brief',
        utterances: [
          {
            ts: '17:40',
            speaker: 'Lan · Product',
            text: 'Local mode on the web app is solid now; next priority is finishing sign-in and cloud sync.',
          },
          {
            ts: '18:05',
            speaker: 'Minh · Engineering',
            text: 'By Thursday we will finish verifying email and social sign-in flows on the staging server.',
          },
          {
            ts: '18:24',
            speaker: 'Lan · Product',
            text: 'Agreed: keep Personal local mode free forever, and charge only for hosted AI and sync after Beta.',
          },
        ],
        audioStageTitle: 'Quiet Google Meet capture with no meeting bot',
        audioStageBody:
          'The Chrome side panel listens alongside your call, separating clear decisions, owners, and timestamps without joining the participant list.',
        audioStagePill: 'Google Meet Side Panel',
        heading: 'Agreed Milestones Before Launch',
        prose:
          'Finish verifying sign-in and cross-device sync before Friday while keeping instant guest entry open for visitors trying Keyleaf locally.',
        mainTs: '18:05',
        formula: 'Thu: Verify Sign-In & Sync   ->   Fri: Open Early Access Beta',
        formulaNote: 'Owners: Minh (sign-in and sync) · Lan (onboarding and docs).',
        diagramLabel: 'Three-step release flow from local capture to optional cloud sync',
        diagramNodes: ['Web App', 'Local First', 'Cloud Sync', 'Default', 'Optional'],
        protectedLabel: 'Protected by you',
        protectedCopy:
          'Final decision: Keep Personal local mode free forever, with one-tap export and zero lock-in.',
        protectedSub: 'Locked by you during the call so later wrap-up notes never alter this wording.',
        protectedTs: '18:24',
        askTitle: 'Ask Your Meeting Notes',
        askQuestion: 'Who owns verification before Friday and what pricing rule did we agree on?',
        askAnswer:
          'Minh owns email and social sign-in verification by Thursday. The team agreed to keep Personal local mode free forever and only charge for hosted cloud sync and AI after Beta.',
        askCiteLabel: 'Cited moments:',
        askCitations: ['17:40', '18:05', '18:24'],
      },
    },
    bilingual: {
      timer: '11:06',
      vi: {
        course: 'AI301 · Học máy ứng dụng (VI / EN)',
        title: 'Regularization và cân bằng Bias / Variance',
        badge: 'Song ngữ VI · EN',
        utterances: [
          {
            ts: '10:42',
            speaker: 'Giảng viên',
            text: 'Khi model đạt độ chính xác rất cao trên training set nhưng tụt mạnh ở validation set, đó là dấu hiệu overfitting.',
          },
          {
            ts: '11:06',
            speaker: 'Giảng viên',
            text: 'Ta cộng thêm thành phần phạt L2 regularization với hệ số lambda nhân tổng bình phương trọng số vào hàm mất mát.',
          },
          {
            ts: '11:32',
            speaker: 'Giảng viên',
            text: 'Chú ý chọn lambda bằng cross-validation vì đặt quá lớn sẽ kéo trọng số về gần 0 và gây underfitting.',
          },
        ],
        audioStageTitle: 'Giữ nguyên thuật ngữ song ngữ tự nhiên',
        audioStageBody:
          'Keyleaf hiểu mạch giảng đan xen tiếng Việt và tiếng Anh như trên lớp thật, giữ đúng từ chuyên ngành như overfitting, regularization hay cross-validation thay vì dịch máy cứng nhắc.',
        audioStagePill: 'Nhận diện song ngữ',
        heading: 'Chống overfitting bằng L2 Regularization',
        prose:
          'Thêm thành phần phạt bình phương trọng số giúp mô hình tránh gán hệ số quá lớn cho nhiễu trong tập huấn luyện, cải thiện khả năng tổng quát hóa trên dữ liệu mới.',
        mainTs: '11:06',
        formula: 'L_reg(w) = L(w) + lambda * sum(w_i^2)',
        formulaNote: 'Hệ số lambda kiểm soát mức phạt: tăng lambda giảm variance nhưng có thể tăng bias.',
        diagramLabel: 'So sánh cân bằng giữa tăng lambda, giảm variance và nguy cơ underfitting',
        diagramNodes: ['lambda', 'Giảm Variance', 'Tăng Bias', 'Ổn định hơn', 'Tránh quá lớn'],
        protectedLabel: 'Bạn đã khóa',
        protectedCopy:
          'Mẹo nhớ nhanh: Thử dải lambda theo bậc 10 (0.001, 0.01, 0.1) trên tập validation trước khi chốt mô hình.',
        protectedSub: 'Ghi chú thực hành của bạn được bảo vệ nguyên vẹn giữa bài giảng song ngữ.',
        protectedTs: '11:32',
        askTitle: 'Hỏi bài giảng song ngữ',
        askQuestion: 'Nếu tăng hệ số lambda lên quá cao thì mô hình sẽ bị hiện tượng gì?',
        askAnswer:
          'Đặt lambda quá cao sẽ ép các trọng số w_i tiến sát về 0, khiến mô hình quá đơn giản và rơi vào underfitting (bias cao) dù đã giảm variance. Nên chọn lambda qua cross-validation.',
        askCiteLabel: 'Dẫn nguồn bài giảng:',
        askCitations: ['10:42', '11:06', '11:32'],
      },
      en: {
        course: 'AI301 · Applied Machine Learning (EN / VI)',
        title: 'Regularization and the Bias / Variance Tradeoff',
        badge: 'Bilingual EN · VI',
        utterances: [
          {
            ts: '10:42',
            speaker: 'Instructor',
            text: 'High accuracy on the training set with a sharp drop on validation signals overfitting.',
          },
          {
            ts: '11:06',
            speaker: 'Instructor',
            text: 'Add an L2 regularization penalty of lambda times the sum of squared weights to the loss.',
          },
          {
            ts: '11:32',
            speaker: 'Instructor',
            text: 'Tune lambda with cross-validation because setting it too high shrinks weights toward zero and underfits.',
          },
        ],
        audioStageTitle: 'Natural bilingual terminology preserved cleanly',
        audioStageBody:
          'Keyleaf follows mixed Vietnamese and English classrooms seamlessly, keeping domain terms like overfitting, regularization, and cross-validation accurate.',
        audioStagePill: 'Bilingual Recognition',
        heading: 'Preventing Overfitting with L2 Regularization',
        prose:
          'Penalizing squared weights discourages the model from fitting training noise, improving generalization on unseen validation examples.',
        mainTs: '11:06',
        formula: 'L_reg(w) = L(w) + lambda * sum(w_i^2)',
        formulaNote: 'Higher lambda lowers variance, while setting it too high increases bias.',
        diagramLabel: 'Relationship between lambda penalty, lower variance, and higher bias',
        diagramNodes: ['lambda', 'Lower Variance', 'Higher Bias', 'Smoother fit', 'Watch underfit'],
        protectedLabel: 'Protected by you',
        protectedCopy:
          'Lab reminder: Sweep lambda on a log scale (0.001, 0.01, 0.1) using validation loss before final training.',
        protectedSub: 'Your personal lab note remains locked untouched during live updates.',
        protectedTs: '11:32',
        askTitle: 'Ask Your Bilingual Lecture',
        askQuestion: 'What happens if lambda is set too high in L2 regularization?',
        askAnswer:
          'A very large lambda pushes weights w_i close to zero, making the model overly simple and causing underfitting (high bias). Pick lambda using cross-validation.',
        askCiteLabel: 'Cited moments:',
        askCitations: ['10:42', '11:06', '11:32'],
      },
    },
  };

  let currentLang = 'vi';
  let currentScenario = 'stem';
  let currentStage = 'notes';
  let highlightedTs = '04:12';

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function svgEl(tag, attrs, text) {
    const node = document.createElementNS(SVG_NS, tag);
    if (attrs) {
      for (const [k, v] of Object.entries(attrs)) {
        node.setAttribute(k, String(v));
      }
    }
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function buildLockIcon() {
    const svg = svgEl('svg', {
      width: 14,
      height: 14,
      viewBox: '0 0 24 24',
      fill: 'none',
      stroke: 'currentColor',
      'stroke-width': 2,
      'stroke-linecap': 'round',
      'stroke-linejoin': 'round',
      'aria-hidden': 'true',
    });
    svg.appendChild(svgEl('rect', { x: 4, y: 11, width: 16, height: 10, rx: 2 }));
    svg.appendChild(svgEl('path', { d: 'M8 11V7a4 4 0 0 1 8 0v4' }));
    return svg;
  }

  function buildDiagramSvg(label, nodes) {
    const [top, left, right, noteTop, noteBottom] = nodes;
    const svg = svgEl('svg', {
      class: 'diagram-svg',
      viewBox: '0 0 520 116',
      role: 'img',
      'aria-label': label,
    });
    svg.appendChild(
      svgEl('rect', {
        x: 196,
        y: 8,
        width: 128,
        height: 30,
        rx: 8,
        fill: 'var(--bg-cell)',
        stroke: 'var(--accent)',
        'stroke-width': 1.5,
      }),
    );
    svg.appendChild(
      svgEl(
        'text',
        {
          x: 260,
          y: 28,
          'text-anchor': 'middle',
          fill: 'var(--label)',
          'font-family': 'ui-monospace, monospace',
          'font-size': 13,
          'font-weight': 600,
        },
        top,
      ),
    );
    svg.appendChild(
      svgEl('line', {
        x1: 236,
        y1: 38,
        x2: 148,
        y2: 72,
        stroke: 'var(--border-control)',
        'stroke-width': 1.5,
      }),
    );
    svg.appendChild(
      svgEl('line', {
        x1: 284,
        y1: 38,
        x2: 372,
        y2: 72,
        stroke: 'var(--border-control)',
        'stroke-width': 1.5,
      }),
    );
    svg.appendChild(
      svgEl('rect', {
        x: 84,
        y: 72,
        width: 128,
        height: 30,
        rx: 8,
        fill: 'var(--bg-cell)',
        stroke: 'var(--separator)',
        'stroke-width': 1.5,
      }),
    );
    svg.appendChild(
      svgEl(
        'text',
        {
          x: 148,
          y: 92,
          'text-anchor': 'middle',
          fill: 'var(--label)',
          'font-family': 'ui-monospace, monospace',
          'font-size': 12.5,
        },
        left,
      ),
    );
    svg.appendChild(
      svgEl('rect', {
        x: 308,
        y: 72,
        width: 128,
        height: 30,
        rx: 8,
        fill: 'var(--bg-cell)',
        stroke: 'var(--separator)',
        'stroke-width': 1.5,
      }),
    );
    svg.appendChild(
      svgEl(
        'text',
        {
          x: 372,
          y: 92,
          'text-anchor': 'middle',
          fill: 'var(--label)',
          'font-family': 'ui-monospace, monospace',
          'font-size': 12.5,
        },
        right,
      ),
    );
    svg.appendChild(
      svgEl(
        'text',
        {
          x: 452,
          y: 28,
          fill: 'var(--label-3)',
          'font-family': 'ui-monospace, monospace',
          'font-size': 11.5,
        },
        noteTop,
      ),
    );
    svg.appendChild(
      svgEl(
        'text',
        {
          x: 452,
          y: 92,
          fill: 'var(--label-3)',
          'font-family': 'ui-monospace, monospace',
          'font-size': 11.5,
        },
        noteBottom,
      ),
    );
    return svg;
  }

  function makeTimestampButton(ts) {
    const btn = el('button', 'ts-chip', `[${ts}]`);
    btn.type = 'button';
    btn.setAttribute('data-jump-ts', ts);
    btn.setAttribute('aria-pressed', String(highlightedTs === ts));
    btn.setAttribute(
      'aria-label',
      currentLang === 'vi' ? `Nhảy tới mốc âm thanh ${ts}` : `Jump to audio timestamp ${ts}`,
    );
    btn.addEventListener('click', () => {
      highlightedTs = ts;
      updateHighlightedUtterance();
      syncTimestampButtons();
    });
    return btn;
  }

  function updateHighlightedUtterance() {
    const list = document.getElementById('showcase-utterances');
    if (!list) return;
    const items = list.querySelectorAll('.utterance-item');
    items.forEach((item) => {
      const match = item.getAttribute('data-ts') === highlightedTs;
      item.setAttribute('data-highlighted', String(match));
    });
  }

  function syncTimestampButtons() {
    const paper = document.getElementById('showcase-paper');
    if (!paper) return;
    paper.querySelectorAll('.ts-chip').forEach((btn) => {
      const match = btn.getAttribute('data-jump-ts') === highlightedTs;
      btn.setAttribute('aria-pressed', String(match));
    });
  }

  function renderShowcase() {
    const scenarioPack = SCENARIOS[currentScenario];
    if (!scenarioPack) return;
    const data = scenarioPack[currentLang];
    if (!data) return;

    const timerEl = document.getElementById('showcase-timer');
    if (timerEl) timerEl.textContent = scenarioPack.timer;

    const validTs = data.utterances.some((u) => u.ts === highlightedTs);
    if (!validTs) {
      highlightedTs = data.mainTs;
    }

    // 1. Render left spoken utterances
    const listEl = document.getElementById('showcase-utterances');
    if (listEl) {
      listEl.replaceChildren();
      for (const item of data.utterances) {
        const li = el('li', 'utterance-item');
        li.setAttribute('data-ts', item.ts);
        li.setAttribute('data-highlighted', String(item.ts === highlightedTs));

        const meta = el('div', 'utterance-meta');
        meta.appendChild(el('span', '', item.speaker));
        meta.appendChild(el('span', 'mono-num', `[${item.ts}]`));

        li.appendChild(meta);
        li.appendChild(el('p', 'utterance-text', item.text));
        listEl.appendChild(li);
      }
    }

    // 2. Render right paper sheet according to active stage
    const paper = document.getElementById('showcase-paper');
    if (!paper) return;
    paper.replaceChildren();

    const top = el('div', 'sheet-top');
    const titleWrap = el('div');
    titleWrap.appendChild(el('p', 'sheet-course', data.course));
    titleWrap.appendChild(el('h2', 'sheet-title', data.title));
    top.appendChild(titleWrap);
    top.appendChild(el('span', 'sheet-badge', data.badge));
    paper.appendChild(top);

    if (currentStage === 'audio') {
      const box = el('div', 'audio-stage-box');
      const pillRow = el('div', 'live-status-row');
      pillRow.appendChild(el('span', 'sheet-badge', data.audioStagePill));
      pillRow.appendChild(makeTimestampButton(data.utterances[0].ts));
      box.appendChild(pillRow);
      box.appendChild(el('h3', 'note-heading', data.audioStageTitle));
      box.appendChild(el('p', 'note-prose', data.audioStageBody));
      paper.appendChild(box);

      const previewBlock = el('div', 'note-block');
      const previewCopy = el('div');
      previewCopy.appendChild(el('h3', 'note-heading', data.heading));
      previewCopy.appendChild(el('p', 'note-prose', data.prose));
      previewBlock.appendChild(previewCopy);
      previewBlock.appendChild(makeTimestampButton(data.mainTs));
      paper.appendChild(previewBlock);
      return;
    }

    if (currentStage === 'ask') {
      const askCard = el('div', 'ask-card');
      askCard.appendChild(el('p', 'eyebrow', data.askTitle));
      askCard.appendChild(el('h3', 'ask-question', data.askQuestion));
      askCard.appendChild(el('p', 'ask-answer', data.askAnswer));

      const cites = el('div', 'ask-citations');
      cites.appendChild(el('span', 'ask-cite-label', data.askCiteLabel));
      for (const ts of data.askCitations) {
        cites.appendChild(makeTimestampButton(ts));
      }
      askCard.appendChild(cites);
      paper.appendChild(askCard);

      const formula = el('div', 'formula-card');
      formula.appendChild(el('p', 'formula-math', data.formula));
      formula.appendChild(el('p', 'formula-note', data.formulaNote));
      paper.appendChild(formula);
      return;
    }

    // Default Stage: Living Notes
    const block = el('div', 'note-block');
    const blockCopy = el('div');
    blockCopy.appendChild(el('h3', 'note-heading', data.heading));
    blockCopy.appendChild(el('p', 'note-prose', data.prose));
    block.appendChild(blockCopy);
    block.appendChild(makeTimestampButton(data.mainTs));
    paper.appendChild(block);

    const formula = el('div', 'formula-card');
    formula.appendChild(el('p', 'formula-math', data.formula));
    formula.appendChild(el('p', 'formula-note', data.formulaNote));
    paper.appendChild(formula);

    const diagram = el('div', 'diagram-card');
    diagram.appendChild(buildDiagramSvg(data.diagramLabel, data.diagramNodes));
    paper.appendChild(diagram);

    const locked = el('div', 'protected-block');
    const lockedCopyWrap = el('div');
    const pill = el('span', 'protected-pill');
    pill.appendChild(buildLockIcon());
    pill.appendChild(el('span', '', data.protectedLabel));
    lockedCopyWrap.appendChild(pill);
    lockedCopyWrap.appendChild(el('p', 'protected-copy', data.protectedCopy));
    lockedCopyWrap.appendChild(el('p', 'protected-sub', data.protectedSub));
    locked.appendChild(lockedCopyWrap);
    locked.appendChild(makeTimestampButton(data.protectedTs));
    paper.appendChild(locked);
  }

  function applyLanguage(lang, persist) {
    const nextLang = lang === 'en' ? 'en' : 'vi';
    currentLang = nextLang;
    const strings = DICT[nextLang];

    document.documentElement.lang = nextLang;
    document.title = strings.page_title;

    const descMeta = document.querySelector('meta[name="description"]');
    if (descMeta) descMeta.setAttribute('content', strings.page_desc);

    const ogTitle = document.querySelector('meta[property="og:title"]');
    if (ogTitle) ogTitle.setAttribute('content', strings.page_title);

    const ogDesc = document.querySelector('meta[property="og:description"]');
    if (ogDesc) ogDesc.setAttribute('content', strings.page_desc);

    document.querySelectorAll('[data-i18n]').forEach((node) => {
      const key = node.getAttribute('data-i18n');
      if (key && Object.prototype.hasOwnProperty.call(strings, key)) {
        node.textContent = strings[key];
      }
    });

    document.querySelectorAll('[data-i18n-aria]').forEach((node) => {
      const key = node.getAttribute('data-i18n-aria');
      if (key && Object.prototype.hasOwnProperty.call(strings, key)) {
        node.setAttribute('aria-label', strings[key]);
      }
    });

    document.querySelectorAll('[data-lang-pill]').forEach((pill) => {
      const isMatch = pill.getAttribute('data-lang-pill') === nextLang;
      pill.setAttribute('data-active', String(isMatch));
    });

    if (persist) {
      try {
        window.localStorage.setItem(STORAGE_KEY, nextLang);
      } catch {
        // Ignore storage restrictions in private browsing
      }
    }

    renderShowcase();
  }

  function bindControls() {
    // Language switcher
    const langBtn = document.getElementById('lang-toggle');
    if (langBtn) {
      langBtn.addEventListener('click', () => {
        applyLanguage(currentLang === 'vi' ? 'en' : 'vi', true);
      });
    }

    // Scenario segmented buttons
    const scenarioBtns = document.querySelectorAll('[data-scenario]');
    scenarioBtns.forEach((btn) => {
      btn.addEventListener('click', () => {
        const next = btn.getAttribute('data-scenario');
        if (!next || !SCENARIOS[next]) return;
        currentScenario = next;
        highlightedTs = SCENARIOS[next][currentLang].mainTs;
        scenarioBtns.forEach((b) => b.setAttribute('aria-pressed', String(b === btn)));
        renderShowcase();
      });
    });

    // Stage buttons
    const stageBtns = document.querySelectorAll('[data-stage]');
    stageBtns.forEach((btn) => {
      btn.addEventListener('click', () => {
        const next = btn.getAttribute('data-stage');
        if (!next) return;
        currentStage = next;
        stageBtns.forEach((b) => b.setAttribute('aria-pressed', String(b === btn)));
        renderShowcase();
      });
    });

    // Mobile navigation disclosure
    const menuBtn = document.getElementById('mobile-menu-btn');
    const mobilePanel = document.getElementById('mobile-nav-panel');
    if (menuBtn && mobilePanel) {
      const setOpen = (open) => {
        menuBtn.setAttribute('aria-expanded', String(open));
        mobilePanel.hidden = !open;
      };
      menuBtn.addEventListener('click', () => {
        setOpen(mobilePanel.hidden);
      });
      mobilePanel.querySelectorAll('[data-mobile-link]').forEach((link) => {
        link.addEventListener('click', () => setOpen(false));
      });
      document.addEventListener('keydown', (event) => {
        if (event.key === 'Escape' && !mobilePanel.hidden) {
          setOpen(false);
          menuBtn.focus();
        }
      });
    }
  }

  function init() {
    let savedLang = 'vi';
    try {
      const stored = window.localStorage.getItem(STORAGE_KEY);
      if (stored === 'en' || stored === 'vi') {
        savedLang = stored;
      }
    } catch {
      savedLang = 'vi';
    }

    bindControls();
    applyLanguage(savedLang, false);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
