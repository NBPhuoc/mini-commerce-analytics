# 🗺️ 03 · Roadmap — Mini E-commerce & Analytics Platform

[Notion source](https://app.notion.com/p/424eca0ebecb812a9a77d42c36509dbc) · Baseline 1.1 · 2026-11-26

<callout icon="🔗" color="gray_bg">
<b>Bộ tài liệu:</b> <mention url="https://app.notion.com/p/424eca0ebecb817392e2e158c9e7daec">01 · Vision — Mini E-commerce & Analytics Platform</mention> · <mention url="https://app.notion.com/p/424eca0ebecb81159a05c735e55addc1">02 · PRD — Mini E-commerce & Analytics Platform</mention> · <b>Roadmap</b>
</callout>

<b>Phiên bản:</b> 1.1 · <b>Trạng thái:</b> Revised milestone baseline — CR-001 · <b>Ngày:</b> <date start="2026-11-26" />

<b>Sản phẩm:</b> Mini E-commerce & Analytics Platform — tên làm việc.

<table-of-contents />

## 1. Mục tiêu và cơ sở lập lộ trình

Lộ trình đưa sản phẩm từ bộ tài liệu định hướng đến một V1 có thể trình diễn và nghiệm thu trọn luồng: khách mua hàng, nhân sự xử lý đơn, hệ thống ghi nhận tồn kho và thanh toán, dữ liệu được đồng bộ để phân tích kinh doanh.

Ba phân hệ <b>Storefront – Customer Portal</b>, <b>Admin Portal – Management System</b>, <b>Analytics & Business Intelligence</b> và FR/NFR V1 đã được chốt theo O-14/F-03. Milestone V1 và gate được khóa theo F-07/F-09; ước lượng không phải deadline, các phiên bản sau có điều kiện. Nguồn: <mention url="https://app.notion.com/p/424eca0ebecb81749822f36036737397">S07 · Decision Register & Specification Governance</mention>.

Thay đổi stack được người dùng yêu cầu: <b>Drizzle thay Prisma</b>. Roadmap giữ các công cụ còn lại trong baseline, không lựa chọn thêm nền tảng hoặc ấn định phiên bản phần mềm.

<b>Trạng thái hiện tại:</b> G0/G1 v1.1, G2 v1.2, G3-D v1.1 revised theo CR-001 online-only; G3-E bootstrap/validation pending, M0 chưa đóng, feature implementation chưa bắt đầu.

## 2. Phạm vi các phiên bản

| Phiên bản | Kết quả mong muốn | Ranh giới phiên bản |
| --- | --- | --- |
| V1 | Vòng mua hàng, vận hành và analytics | Một cửa hàng/kho; đăng nhập checkout; VND/Vietnam business date; ONLINE\_MOCK full prepayment qua gateway nhúng API; giao thủ công; batch analytics; synthetic/local demo |
| V1.1 | Hoàn thiện trải nghiệm mua lại và sau bán | Khuyến mại, wishlist, đánh giá sản phẩm, đổi trả và hoàn tiền sau giao; ưu tiên theo phản hồi V1 |
| V2 | Mở rộng nghiệp vụ và dữ liệu | Nhà cung cấp, mua hàng, đa kho và phân tích khách hàng sâu hơn; thanh toán thật/API vận chuyển tùy chọn nếu có nhu cầu |
| V3+ | Giải quyết nhu cầu được chứng minh bằng dữ liệu | CDC, streaming, AI hoặc đa kênh khi có bài toán và tiêu chí hiệu quả rõ ràng |

V1 có hoàn tiền sandbox toàn phần cho hủy hợp lệ trước bàn giao, thanh toán đến muộn, khoản thu thừa và đóng ngoại lệ giao thất bại sau khi xác nhận hàng quay về theo PRD; chưa bao gồm trả hàng sau giao thành công hoặc hoàn một phần. ELT và BI thuộc điều kiện hoàn thành V1, không chuyển toàn bộ sang V2 để rút ngắn thời gian.

## 3. Các điều kiện phải đạt trước implementation

| Gate | Tài liệu cần hoàn tất | Điều kiện đi tiếp |
| --- | --- | --- |
| G0 — Baseline sản phẩm | Vision, PRD, Roadmap v1.1 | CR-001 owner-approved online-only; FR/NFR IDs giữ; semantics liên quan revised |
| G1 — Specification | Specification v1.1, S01–S12 | Revised design: invariant/validation/events/FR suffix, active PG-01–20/23–32; test planned |
| G2 — Architecture | v1.2 revised design | Giữ stack/embedded gateway; online-only contract, invariants và traceability đồng bộ |
| G3 — Scaffolding | G3-D v1.1 revised; G3-E pending | SC01–06/SD-01–12; G3-01–08, SC-T01–08, SP-01–06, exact pins và actual evidence trước M0 exit |

<b>Thứ tự:</b> G0 → G1 → G2 → G3 → implementation. Có thể nghiên cứu để hỗ trợ tài liệu kế tiếp, nhưng khởi tạo repository, app shells, harness và feasibility spikes không phải feature work thuộc G3-E; phát triển tính năng bắt đầu ở M1 sau khi M0 đóng. G0/G1/G2 hoàn tất ở mức tài liệu; M0 đang mở cho đến khi G3 cũng được duyệt, bao gồm compatibility và feasibility spikes. Chưa có mã nguồn hoặc test run.

## 4. Milestone phát triển V1

### M0 — Chốt tài liệu và phạm vi

<b>Mục tiêu:</b> tạo baseline đủ rõ cho người phát triển và agent cùng thực hiện.

<b>Kết quả:</b> G0–G3 được duyệt; mỗi nhóm yêu cầu PRD có phiên bản đích và tiêu chí kiểm tra; các giả định ảnh hưởng trực tiếp tới đặt hàng, dữ liệu hoặc bảo mật được giải quyết.

<b>Phụ thuộc:</b> bộ tài liệu hiện tại và các quyết định của chủ dự án.

<b>Nghiệm thu:</b> không còn quyết định chặn việc bắt đầu V1; có phiên bản tài liệu được duyệt và lịch sử thay đổi. Bằng chứng là tài liệu cùng ghi nhận quyết định, không phải trạng thái “đã implement”.

### M1 — Nền tảng ứng dụng và quyền truy cập

<b>Mục tiêu:</b> có môi trường phát triển có thể tái tạo và luồng truy cập đúng quyền.

<b>Kết quả:</b> nền tảng theo tài liệu Scaffolding; xác thực, vai trò, tài khoản và địa chỉ; cơ sở quan sát lỗi, lịch sử thao tác và kiểm tra tự động. Drizzle là ORM của backend và Drizzle Kit thuộc quy trình migration đã được Architecture chốt.

<b>Phạm vi:</b> FR-01, FR-02; nền tảng FR-11, FR-12 và các NFR liên quan.

<b>Phụ thuộc:</b> M0 hoàn tất.

<b>Nghiệm thu và bằng chứng:</b> chạy được trên môi trường sạch theo hướng dẫn; khách chỉ truy cập dữ liệu của mình; quyền admin được kiểm tra ở phía hệ thống; có kết quả kiểm tra và nhật ký lỗi có thể tra cứu.

### M2 — Danh mục và tồn kho

<b>Mục tiêu:</b> nhân sự quản lý được hàng bán; khách tìm được sản phẩm có thông tin nhất quán.

<b>Kết quả:</b> danh mục, sản phẩm, biến thể, ảnh, trạng thái bán, tìm kiếm và bộ lọc; tồn kho, lịch sử điều chỉnh và quy tắc giữ hàng đã mô tả trong PRD.

<b>Phạm vi:</b> FR-03, FR-04, FR-07; phần danh mục và tồn kho của FR-11.

<b>Phụ thuộc:</b> M1.

<b>Nghiệm thu và bằng chứng:</b> sản phẩm không được phép bán không xuất hiện như sản phẩm có thể mua; điều chỉnh tồn có lý do và dấu vết; phép kiểm tra quy tắc cạnh tranh đơn vị cuối cùng không cho tồn khả dụng âm. Kiểm tra tích hợp checkout với quy tắc tồn được hoàn tất tại M3. Dữ liệu mẫu và kết quả kỳ vọng được dùng chung cho các milestone sau.

### M3 — Giỏ hàng và tạo đơn

<b>Mục tiêu:</b> hoàn thành luồng chọn hàng đến tạo đơn có thể xử lý.

<b>Kết quả:</b> giỏ hàng lưu lại, địa chỉ giao hàng, tính tổng, checkout, lịch sử đơn; xử lý giá thay đổi, hết hàng, gửi yêu cầu lặp và hủy đơn theo quyền.

<b>Phạm vi:</b> FR-05, FR-06, FR-08; tích hợp FR-07, FR-11, FR-12.

<b>Phụ thuộc:</b> M2 và hành vi tài khoản từ M1.

<b>Nghiệm thu và bằng chứng:</b> hệ thống tính lại tổng tiền; đơn giữ nguyên thông tin mua tại thời điểm xác nhận; gửi lại cùng thao tác không sinh thêm đơn; hủy chỉ giải phóng tồn một lần. Có kiểm tra luồng khách hàng và thao tác quản trị tương ứng.

### M4 — Thanh toán và xử lý giao hàng

<b>Mục tiêu:</b> kết thúc được vòng đời đơn và xử lý ngoại lệ quan trọng.

<b>Kết quả:</b> MockPaymentGatewayModule nhúng NestJS Merchant API, hosted checkout/provider state/signed webhook/authenticated lookup, full online prepayment, refund/reconciliation, deterministic faults. Mọi order tổng >0 bắt đầu AWAITING\_PAYMENT; chỉ paid mới fulfill. Hủy/giao thất bại/late/excess/mismatch theo S02/S08/S09; không COD/mark-paid/real payment.

<b>Phạm vi:</b> FR-09, FR-10; hoàn thiện FR-08, FR-11, FR-12.

<b>Phụ thuộc:</b> M3.

<b>Nghiệm thu và bằng chứng:</b> verified prepayment trước fulfillment, delivery directly COMPLETED, no duplicate receipt/refund/stock; expiry/cancel không hồi sinh. Active PG-01–20/23–25/27–32, E01/E02/E04/E05 và T47–62 liên quan tại M4/M6; PG-26 M5/M6. T18/PG-21/22 retired; evidence thật.

### M5 — Dữ liệu và Analytics/BI

<b>Mục tiêu:</b> trả lời câu hỏi kinh doanh bằng dữ liệu khớp với vận hành.

<b>Kết quả:</b> batch ELT theo chu kỳ đã chốt 15 phút; xử lý bản ghi mới và cập nhật muộn; chạy lại, phục hồi, kiểm tra dữ liệu; dashboard đơn hàng, doanh số, tiền đã thu, sản phẩm, khách hàng và tồn kho.

<b>Phạm vi:</b> FR-13, FR-14; phần phân tích của FR-11 và NFR về dữ liệu, vận hành.

<b>Phụ thuộc:</b> ngữ nghĩa dữ liệu M2–M4. Có thể chuẩn bị bộ dữ liệu chuẩn, công thức chỉ số và khung kiểm tra từ M2/M3; chỉ nghiệm thu kết quả cuối sau khi vòng đời đơn và tiền ở M4 ổn định.

<b>Nghiệm thu và bằng chứng:</b> chạy lại không nhân đôi dữ liệu; trạng thái thay đổi muộn xuất hiện đúng; tổng tiền và số lượng khớp nguồn tại cùng mốc đồng bộ. Dashboard phân biệt doanh số ghi nhận khi giao thành công với tiền thực thu, hiển thị thời điểm dữ liệu và tình trạng lỗi. Độ mới mục tiêu không quá 30 phút trong điều kiện bình thường; PG-26 và golden fixture S05/S06 chứng minh receipt/refund/excess không làm fanout hoặc trùng dữ liệu. Đây là tiêu chí cần đo, chưa phải kết quả đạt.

### M6 — Nghiệm thu và phát hành V1

<b>Mục tiêu:</b> chứng minh sản phẩm đáp ứng PRD và có thể vận hành trong môi trường đã chọn.

<b>Kết quả:</b> nghiệm thu xuyên ba phân hệ; xử lý lỗi chặn phát hành; kiểm tra quyền, hiệu năng theo NFR, phục hồi dữ liệu và quy trình phát hành; hướng dẫn sử dụng, vận hành và giới hạn V1.

<b>Phạm vi:</b> toàn bộ FR-01–FR-14 và NFR-01–NFR-10.

<b>Phụ thuộc:</b> M1–M5 đạt điều kiện nghiệm thu.

<b>Nghiệm thu và bằng chứng:</b> chủ dự án xem được một hành trình từ tạo sản phẩm đến dashboard sau đồng bộ; có kết quả kiểm tra yêu cầu, đối soát, phục hồi và danh sách lỗi còn lại. Chỉ công bố V1 hoàn tất sau khi đạt Definition of Done bên dưới.

## 5. Bao phủ yêu cầu và cách tổ chức công việc

| Nhóm PRD | Milestone chịu trách nhiệm chính |
| --- | --- |
| FR-01 Identity/RBAC; FR-02 Accounts | M1 |
| FR-03 Catalog; FR-04 Discovery; FR-07 Inventory | M2; xác nhận tích hợp tồn ở M3/M4 |
| FR-05 Cart; FR-06 Checkout; FR-08 Order | M3; hoàn thiện vòng đời ở M4 |
| FR-09 Payment; FR-10 Shipping | M4 |
| FR-11 Admin | M1–M5 theo từng nghiệp vụ; nghiệm thu tổng ở M6 |
| FR-12 Notifications/Audit | Nền tảng M1, tích hợp M3/M4, nghiệm thu M6 |
| FR-13 ETL; FR-14 BI | M5 |
| NFR-01–NFR-10 | Đưa vào công việc liên quan từ đầu; nghiệm thu tổng ở M6 |

Codex và OMP có thể thực hiện các phần độc lập sau khi ranh giới công việc rõ. Mỗi phần cần đầu vào từ yêu cầu đã duyệt, phạm vi thay đổi, bằng chứng kiểm tra và người rà soát. Các thay đổi tới tiền, tồn kho, quyền truy cập hoặc công thức chỉ số cần được rà soát trước khi tích hợp. Quy tắc triển khai cụ thể thuộc tài liệu chuẩn bị sau này.

### Khung thời lượng dự trù — milestone-driven

Đây là <b>ước lượng sơ bộ, độ tin cậy thấp</b>, dùng để hình dung công sức; chưa phải deadline. Giả định một lập trình viên full-stack sử dụng Codex/OMP, một ngày công khoảng 8 giờ tập trung, đã quen phần lớn stack. Thời gian gồm xây dựng, tích hợp, kiểm tra và sửa lỗi trong milestone; chưa tính chờ quyết định, thiết lập tài khoản đối tác hoặc học công nghệ mới.

| Milestone | Công sức đề xuất | Mức chắc chắn hiện tại |
| --- | --- | --- |
| M0 — Chốt tài liệu và quyết định | 4–7 ngày công | Ước lượng gốc gồm G0–G3; G0/G1 đã chốt, phần còn lại đánh giá sau G2/G3 |
| M1 — Nền tảng và quyền | 5–8 ngày công | Hiệu chỉnh sau khi đã chốt Scaffolding |
| M2 — Catalog và tồn | 6–10 ngày công | Phụ thuộc biến thể và quy tắc tồn được duyệt |
| M3 — Giỏ và đơn | 6–10 ngày công | Phụ thuộc hành vi cạnh tranh/retry và trải nghiệm checkout |
| M4 — Tiền và giao hàng | 7–12 ngày công | Ước lượng gốc; cần tái ước lượng sau thiết kế S08/mock gateway tại G2/G3 |
| M5 — Dữ liệu và BI | 8–13 ngày công | Phụ thuộc ngữ nghĩa nguồn và mức đối soát |
| M6 — Nghiệm thu và phát hành | 5–8 ngày công | Phụ thuộc lỗi tích hợp và mục tiêu phi chức năng |
| Tổng baseline | 41–68 ngày công | Tổng tuần tự, không phải lịch cam kết |

Nếu dành thêm khoảng 20% dự phòng cho rủi ro chưa biết, khung dự trù là khoảng <b>50–82 ngày công</b>. Không mặc định nhiều agent làm giảm tương ứng tổng công sức. Sau M0, ước lượng lại theo công việc đã rõ; sau M1/M2, thay khoảng dự trù bằng dữ liệu thực tế. F-07: không cam kết deadline cứng; tái ước lượng M0/M4 và tổng sau G3, cập nhật theo dữ liệu thực ở M1/M2. Chỉ lập lịch calendar khi cần và biết quỹ thời gian.

## 6. Definition of Done cho V1

- FR-01–14 và từng suffix, NFR-01–10, AT-01–14, E01–06, active PG-01–20/23–32 và T/AX theo S06/S12 có bằng chứng; không lỗi tiền/tồn/quyền hoặc duplicate.
- Luồng mua, quản trị, online full prepayment, giao thủ công và BI chạy xuyên suốt; kiểm chứng lỗi/ngoại lệ.
- Analytics đối soát đúng với nguồn tại cùng mốc dữ liệu; chạy lại pipeline và cập nhật muộn không làm sai kết quả; dữ liệu cũ có cảnh báo rõ.
- Đã thực hiện thử phục hồi dữ liệu và xác nhận hệ thống tiếp tục xử lý được; lỗi analytics không chặn mua hàng.
- Môi trường, dữ liệu mẫu, cách kiểm tra, hướng dẫn vận hành và giới hạn sandbox được ghi lại; lỗi còn lại có mức độ và quyết định xử lý.
- Chủ dự án xác nhận đạt phạm vi V1. Việc mở thanh toán thật hoặc phục vụ khách thương mại là quyết định riêng của phiên bản phù hợp.

## 7. Điều kiện mở V1.1, V2 và V3+

<b>V1.1:</b> bắt đầu sau khi V1 ổn định và đã thu thập phản hồi. Chọn ưu tiên giữa khuyến mại, wishlist, đánh giá và đổi trả dựa trên nhu cầu; mỗi phần phải bổ sung PRD, quy tắc nghiệp vụ và kiểm tra tác động tới tiền, tồn và analytics trước khi làm.

<b>V2:</b> mở khi có mục tiêu học tập/vận hành cụ thể. Payment thật và vận chuyển API chỉ là candidate tùy nhu cầu và gate đối tác/bảo mật/chi phí, không bắt buộc; nếu chọn phải chốt đối soát, hoàn tiền và ngoại lệ. Đa kho và mua hàng cần quy tắc phân bổ, luân chuyển, nhập hàng và quyền thao tác. Phân tích khách hàng chỉ mở rộng khi dữ liệu đầu vào đủ tin cậy. Không mặc định triển khai tất cả cùng một lần.

<b>V3+:</b> chỉ đưa CDC/streaming vào khi batch không đáp ứng nhu cầu độ mới; AI khi có dữ liệu và tiêu chí đánh giá; đa kênh khi có nguồn bán bổ sung. Việc đổi kiến trúc hoặc tách microservices cần bằng chứng về nhu cầu, không phụ thuộc tên phiên bản.

## 8. Rủi ro, thay đổi và tiếp tục ở phiên bản sau

| Rủi ro | Cách xử lý trong lộ trình |
| --- | --- |
| Phạm vi nghiệp vụ cũ không được khôi phục đầy đủ | Đã xử lý bằng O-14: FR/NFR hiện hành được chấp nhận; phát sinh mới qua CR |
| Phạm vi tăng trong khi làm | Đánh giá tác động tới ba tài liệu; chuyển phần chưa cần cho V1 sang phiên bản sau bằng quyết định rõ ràng |
| Sửa vòng đời đơn làm sai BI | Cập nhật công thức, bộ dữ liệu chuẩn và nghiệm thu đối soát trong cùng thay đổi |
| Tích hợp hoặc môi trường khó hơn dự kiến | Xác minh trong M0/M1; điều chỉnh kế hoạch dựa trên bằng chứng, không bỏ các gate về tiền, tồn và dữ liệu |
| Nhiều agent tạo các giả định khác nhau | Dùng cùng phiên bản tài liệu đã duyệt; chốt các quyết định chung trước khi chia việc |

Khi bắt đầu V2 hoặc một đợt làm việc mới, cập nhật <b>Vision</b> nếu mục tiêu thay đổi, <b>PRD</b> nếu hành vi hoặc phạm vi thay đổi, và <b>Roadmap</b> để ghi milestone đã đạt, bằng chứng, vấn đề còn mở và bước kế tiếp. Bàn giao cho agent bằng phiên bản hiện hành của các tài liệu, quyết định liên quan và trạng thái công việc; không chỉ dựa vào lịch sử trò chuyện.

<b>Lịch sử:</b> v1.0 baseline, G2 v1.1 embedded gateway, G3-D v1.0. v1.1 (<date start="2026-11-26" />) CR-001 online-only, harden S01–S12; Architecture v1.2/Scaffolding v1.1 aligned. M0/G3-E còn mở, chưa feature/test. Estimate cũ chỉ indicative, re-estimate G3-E/M4; không tự giảm tiêu chí.
