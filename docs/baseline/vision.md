# 🧭 01 · Vision — Mini E-commerce & Analytics Platform

[Notion source](https://app.notion.com/p/424eca0ebecb817392e2e158c9e7daec) · Baseline 1.1 · 2026-11-26

<callout icon="🔗" color="gray_bg">
<b>Bộ tài liệu:</b> <b>Vision</b> · <mention url="https://app.notion.com/p/424eca0ebecb81159a05c735e55addc1">02 · PRD — Mini E-commerce & Analytics Platform</mention> · <mention url="https://app.notion.com/p/424eca0ebecb812a9a77d42c36509dbc">03 · Roadmap — Mini E-commerce & Analytics Platform</mention>
</callout>

<callout icon="🧭" color="blue_bg">
<b>Mini E-commerce & Analytics Platform — Vision v1.1</b>

Trạng thái: Revised product baseline — CR-001 owner-directed online-only. Chưa triển khai. <date start="2026-11-26" />.
</callout>

<table-of-contents />

## 1. Tầm nhìn sản phẩm

Xây dựng một nền tảng thương mại điện tử quy mô nhỏ giúp khách hàng mua hàng thuận tiện, nhân viên vận hành xử lý trọn vòng đời đơn hàng, và chủ cửa hàng hiểu hoạt động kinh doanh bằng số liệu có thể đối soát đến từng giao dịch.

Sản phẩm kết nối ba trải nghiệm: <b>Storefront – Customer Portal</b>, <b>Admin Portal – Management System</b>, và <b>Analytics & Business Intelligence</b>. Một đơn hàng phải đi được từ lúc khách chọn sản phẩm đến khi giao hàng, ghi nhận tiền, xử lý ngoại lệ và xuất hiện đúng trên báo cáo.

Năng lực dữ liệu là một phần của sản phẩm ngay từ v1. Báo cáo phải cho biết dữ liệu cập nhật đến đâu, số liệu được tính như thế nào và có sai lệch cần xử lý hay không.

## 2. Cơ sở hình thành và mức độ xác nhận

| Cơ sở | Nội dung | Cách sử dụng trong bộ tài liệu |
| --- | --- | --- |
| Mô hình đề xuất đã khôi phục | Hệ thống e-commerce quy mô nhỏ kết hợp xử lý giao dịch và ETL/BI | Là baseline sản phẩm để cụ thể hóa |
| Đề xuất đã tìm lại | Tên làm việc Mini E-commerce & Analytics Platform; ba nhóm Storefront, Admin và Analytics/BI | Giữ nguyên cách tổ chức sản phẩm |
| Trình tự đã xác nhận | Vision, PRD, Roadmap, Specification → Architecture → Scaffolding → Implementation | G0/G1 khóa baseline trước G2/G3 |
| Thay đổi đã xác nhận | Dùng Drizzle thay Prisma trong stack trước đó | Áp dụng thống nhất trong cả ba tài liệu |
| Baseline đã chốt | O-01–19 (O-03/15 superseded), F-01–10, FR-01–14, NFR-01–10 | CR-001: online-only, full prepayment; giữ scope DE và stack |

Phạm vi chức năng chi tiết được cụ thể hóa trong PRD v0.1, sau đó được chấp nhận theo O-14. Không cần truy tìm lại mục 3 cũ. Nguồn quyết định: <mention url="https://app.notion.com/p/424eca0ebecb81749822f36036737397">S07 · Decision Register & Specification Governance</mention>; F-01–10 chốt theo ủy quyền ngày <date start="2026-11-26" />.

### Mục đích và ưu tiên

1. Data Engineering: thực hành OLTP → batch ELT → Data Warehouse/Data Modeling → chất lượng dữ liệu và BI, có dữ liệu giao dịch thật của hệ thống demo.
2. Software Engineering: hoàn thành vòng đời thương mại, tính đúng tiền/tồn/quyền, khả năng kiểm thử và bảo trì.
3. AI-assisted Development: phát triển theo tài liệu có version và traceability, Codex/OMP thực hiện công việc có phạm vi.
4. Technical Portfolio: trình diễn năng lực qua sản phẩm chạy được và bằng chứng kiểm thử.

V1 là engineering/educational demo B2C, không phải sản phẩm thương mại hay công cụ kế toán. Ưu tiên DE không cho phép bỏ luồng nghiệp vụ P0. Không có mục tiêu GMV hay tăng trưởng người dùng thật.

## 3. Vấn đề cần giải quyết

### 3.1. Đối với khách mua hàng

Khách cần biết đang mua đúng sản phẩm/biến thể, còn hàng hay không, tổng tiền phải trả và tình trạng đơn sau khi đặt. Khi mạng chậm hoặc thanh toán chưa rõ kết quả, khách cần tra được đơn thay vì vô tình đặt thêm lần nữa. Khi có vấn đề, khách cần một luồng yêu cầu hủy hoặc trả hàng rõ ràng.

### 3.2. Đối với người vận hành

Nhân viên cần quản lý sản phẩm, tồn kho, khách hàng và đơn; biết việc chờ xử lý và tác nhân điều chỉnh/hoàn. Ngoại lệ thiếu hàng, giao thất bại, receipt muộn/thừa/lệch và refund chưa xác nhận phải được xử lý qua nghiệp vụ có audit, không sửa dữ liệu trực tiếp.

### 3.3. Đối với chủ cửa hàng và người phân tích

Chủ cửa hàng cần phân biệt giá trị đơn đặt, hàng đã giao, tiền đã thu và tiền đã hoàn. Báo cáo phải nhất quán với dữ liệu giao dịch, có thời điểm cập nhật, có thể giải thích chênh lệch và không tăng số liệu chỉ vì pipeline chạy lại.

Đây là các giả thuyết vấn đề phục vụ thiết kế sản phẩm; chưa có khảo sát người dùng hoặc dữ liệu vận hành thực tế để khẳng định mức độ phổ biến.

## 4. Người dùng và công việc cần hoàn thành

| Nhóm | Công việc chính | Kết quả mong muốn |
| --- | --- | --- |
| Khách vãng lai | Tìm kiếm, lọc và xem sản phẩm | Hiểu sản phẩm, giá và khả năng mua |
| Khách có tài khoản | Quản lý địa chỉ, mua hàng, xem đơn, yêu cầu hỗ trợ sau mua | Đặt đúng đơn và biết tiến độ xử lý |
| Nhân viên vận hành | Xử lý danh mục, đơn hàng, giao nhận và khách hàng theo quyền | Hoàn thành công việc hằng ngày từ Admin |
| Nhân viên kho | Theo dõi tồn, xuất hàng, nhận hàng trả và điều chỉnh có lý do | Tồn khả dụng phản ánh hàng có thể bán |
| Chủ cửa hàng/quản trị viên | Cấu hình, phân quyền, duyệt nghiệp vụ nhạy cảm và xem báo cáo | Kiểm soát hoạt động, tiền và dữ liệu |
| Người phân tích/vận hành dữ liệu | Kiểm tra chất lượng, chạy lại dữ liệu và giải thích KPI | Báo cáo đáng tin cậy, xử lý được lỗi pipeline |

Đây là các vai trò nghiệp vụ. Một người có thể đảm nhiệm nhiều vai trò trong cửa hàng nhỏ; quyền vẫn phải được cấp theo công việc.

## 5. Giá trị sản phẩm

### 5.1. Một vòng đời bán hàng đầy đủ

Khách có thể mua; nhân viên có thể tiếp nhận, giao và xử lý ngoại lệ; chủ cửa hàng có thể nhìn thấy kết quả. “Đầy đủ” ở v1 được hiểu là phủ được các bước trọng yếu của vòng đời này, với các biến thể nghiệp vụ được giới hạn để có thể hoàn tất.

### 5.2. Tính đúng của tiền và tồn kho

Tổng tiền phải có nguồn xác nhận; đơn cũ giữ thông tin giao dịch tại thời điểm đặt; giữ hàng, xuất hàng và nhập hàng trả phải có ý nghĩa riêng. Thao tác lặp hoặc sự kiện đến muộn không được làm tăng đơn, trừ tồn hoặc ghi nhận tiền thêm lần nữa.

### 5.3. Báo cáo có thể kiểm chứng

Người sử dụng biết tập đơn/giao dịch nào đóng góp vào chỉ số. Dữ liệu chậm hoặc lỗi được thể hiện rõ. Hệ thống phân tích có thể chạy lại, cập nhật các đơn cũ và đối soát với nguồn nghiệp vụ.

### 5.4. Nền tảng phát triển có thể tiếp tục qua nhiều phiên bản

Yêu cầu, tiêu chí nghiệm thu và quyết định phạm vi có mã để liên kết với các tài liệu kỹ thuật được bổ sung sau. Nhờ đó, các lần phát triển tiếp theo có thể tiếp nối cùng một baseline, kể cả khi sử dụng nhiều AI coding agents.

## 6. Các trụ cột và phạm vi định hướng

| Trụ cột | Nội dung V1 đã chốt | Giá trị được chứng minh |
| --- | --- | --- |
| Storefront – Customer Portal | Tài khoản, địa chỉ, tìm/xem SKU, giỏ hàng, checkout ONLINE\_MOCK trả trước toàn bộ, theo dõi đơn và hủy theo điều kiện | Khách hoàn tất hành trình mua |
| Admin Portal – Management System | Catalog, tồn kho và giữ hàng, đơn hàng, giao nhận thủ công, khách hàng, đối soát tiền, hoàn sandbox giới hạn, cấu hình, phân quyền và audit | Cửa hàng vận hành được mà không sửa database thủ công |
| Analytics & BI | Batch incremental, kiểm tra chất lượng, retry/backfill, đối soát, từ điển KPI và dashboard | Giao dịch tạo ra báo cáo đúng, có độ mới và khả năng giải thích |

### Ranh giới nghiệp vụ V1 đã chốt

- Một đơn vị bán hàng, một kho và hàng vật lý.
- Giao diện tiếng Việt; tiền tệ VND; ngày nghiệp vụ theo Asia/Ho\_Chi\_Minh.
- Khách cần có tài khoản để đặt hàng; khách chưa đăng nhập vẫn duyệt catalog.
- Chỉ online trả trước toàn bộ tổng tiền dương qua Mock Payment Gateway tự xây dựng nhúng Merchant API, hosted checkout/webhook/query/full refund/fault simulation theo S08; không COD hay giao dịch tiền thật. Giao hàng cập nhật thủ công, chỉ sau paid.
- Một đơn có một shipment; V1 chưa có coupon, khuyến mại, wishlist hoặc đánh giá sản phẩm.
- Hoàn toàn bộ sandbox khi hủy hợp lệ trước bàn giao, thanh toán đến muộn, khoản thu thừa hoặc đóng ngoại lệ giao thất bại sau khi xác nhận hàng quay về. V1 chưa có trả hàng sau giao thành công hoặc hoàn một phần.
- Đơn hoàn tất khi đã giao thành công và thu đủ tiền. Doanh số hàng giao được tính theo ngày giao, còn tiền thu/hoàn có ngày ghi nhận riêng.
- V1 dùng dữ liệu tổng hợp (synthetic data), local reproducibility bắt buộc; người dùng thử được mời nếu cần. Không bắt buộc public deployment, tài khoản dịch vụ trả phí, domain, thương hiệu hay mô hình thu phí. Môi trường hosted tùy chọn phải qua đánh giá bảo mật/ngân sách riêng.

Ranh giới chốt theo O-01–19 (O-03/15 superseded) và F-01–10; CR-001 online-only. Chi tiết trong PRD/Specification.

## 7. Mục tiêu và thước đo thành công

Các ngưỡng dưới đây là <b>mục tiêu nghiệm thu đã chấp nhận</b>, chưa phải kết quả đo hoặc cam kết vận hành production.

| Mã | Mục tiêu | Bằng chứng thành công của v1 |
| --- | --- | --- |
| G1 | Mua và xử lý đơn xuyên suốt | Các hành trình bắt buộc trong PRD đi qua Storefront, Admin và BI; có bằng chứng nghiệm thu luồng mua, vận hành và xử lý ngoại lệ |
| G2 | Tiền, đơn và tồn kho đúng | Không có lỗi tạo trùng, bán vượt tồn, ghi tiền/hoàn tiền lặp hoặc chuyển trạng thái sai trong bộ nghiệm thu; không còn lỗi nghiêm trọng chưa xử lý |
| G3 | Analytics có thể tin cậy | Đối soát số đơn và các tổng tiền chuẩn chênh lệch 0 trên bộ dữ liệu nghiệm thu; retry/backfill không làm thay đổi kết quả ngoài thay đổi nguồn hợp lệ |
| G4 | Dữ liệu đủ mới và có thể vận hành | Batch theo chu kỳ 15 phút; mục tiêu dữ liệu hợp lệ lên BI trong tối đa 30 phút ở điều kiện bình thường; mốc nguồn được bao phủ, dữ liệu chậm và lỗi pipeline được hiển thị |
| G5 | Có nền tảng để tiếp tục phát triển | Khởi tạo môi trường, migration, dữ liệu demo, kiểm tra và khôi phục được thực hiện theo tài liệu; mọi yêu cầu v1 truy được đến bằng chứng nghiệm thu |

Không đặt mục tiêu doanh thu, GMV, tỷ lệ chuyển đổi hay số khách trả tiền cho engineering demo. KPI nghiệp vụ dùng để chứng minh tính đúng dữ liệu, không đánh giá thành công thương mại.

## 8. Nguyên tắc ra quyết định

1. Ưu tiên một luồng sử dụng hoàn chỉnh và tính đúng của giao dịch.
2. Giới hạn số biến thể nghiệp vụ trong v1, nhưng không bỏ các đường xử lý lỗi cơ bản.
3. Phân biệt trạng thái đơn, giao hàng và thanh toán; khi có ngoại lệ, tách việc hàng quay về với việc hoàn tiền.
4. Xây dữ liệu phân tích từ giao dịch thật của hệ thống; dùng dữ liệu mẫu có kết quả kỳ vọng để nghiệm thu.
5. Cho phép pipeline phân tích thất bại mà luồng bán hàng vẫn hoạt động.
6. Chỉ thêm công nghệ hoặc mở rộng phạm vi khi nó giải quyết một yêu cầu hoặc giới hạn đã được chỉ ra.
7. Mỗi thay đổi v1 phải được phản ánh trong PRD, Roadmap và tiêu chí nghiệm thu liên quan.
8. Codex và OMP hỗ trợ xây dựng, kiểm tra và rà soát; con người quyết định phạm vi, chấp nhận rủi ro còn lại và duyệt bản phát hành. AI agent không thay thế bằng chứng nghiệm thu.

## 9. Ràng buộc công nghệ đã kế thừa

Giữ stack đã đề xuất: Next.js cho Storefront; React + Vite + Ant Design cho Admin; NestJS cho nghiệp vụ; PostgreSQL và <b>Drizzle</b> cho dữ liệu giao dịch; JWT + RBAC; Redis + BullMQ; MinIO; Python + Polars, Dagster, PostgreSQL Analytics, dbt Core và Metabase cho dữ liệu; Aspire, OpenTelemetry và Docker cho môi trường/quan sát; Vitest, Playwright và pytest cho kiểm tra.

Danh sách này là đầu vào cho thiết kế tiếp theo. Phiên bản, cách tích hợp, cấu trúc module, cơ chế lưu trữ và triển khai sẽ được quyết định tại G2 Architecture và G3 Scaffolding. Tài liệu hiện tại chưa xác nhận stack đã được tích hợp hoặc chạy thử.

## 10. Phân kỳ sản phẩm

| Phiên bản | Định hướng | Điều kiện để ưu tiên |
| --- | --- | --- |
| v1 | Engineering demo hoàn chỉnh của luồng thương mại và batch analytics | Đạt các gate trong PRD/Roadmap |
| v1.1 | Khuyến mại, wishlist, đánh giá và đổi trả/hoàn sau giao | Ưu tiên theo phản hồi pilot; chốt quy tắc tiền/tồn/BI; tiếp tục sandbox nếu chưa qua gate thanh toán thật |
| v2 | Nhà cung cấp/mua hàng/đa kho và phân tích khách hàng; payment thật và API vận chuyển tùy chọn | Chọn theo giá trị học tập và nhu cầu; tích hợp thật chỉ khi có nhu cầu, đối tác và gate riêng |
| v3+ | Dữ liệu hoặc kênh bán nâng cao | Có bằng chứng cần CDC/streaming, đa kênh, dự báo hoặc recommendation |

Marketplace nhiều người bán, SaaS nhiều tenant, native mobile, loyalty phức tạp và phân tách microservices chưa thuộc phạm vi v1. Các ý tưởng này không tự động trở thành cam kết của phiên bản sau.

## 11. Rủi ro và điều kiện thành công

| Rủi ro | Hướng xử lý sản phẩm |
| --- | --- |
| Phạm vi quá lớn cho nguồn lực hiện có | Giữ một kho, một shipment mỗi đơn, một sandbox và phạm vi hoàn giới hạn; đưa khuyến mại và hậu mãi đầy đủ sang phiên bản sau |
| UI hoạt động nhưng nghiệp vụ tiền/tồn sai | Nghiệm thu cả thao tác đồng thời, lặp, lỗi và sự kiện đến muộn |
| Báo cáo đẹp nhưng không khớp giao dịch | Chốt từ điển KPI và dữ liệu kỳ vọng trước khi hoàn thiện dashboard |
| Quá nhiều tooling làm chậm tiến độ | Giữ vai trò rõ của các công cụ; kiểm tra khả năng chạy trên môi trường tham chiếu ở giai đoạn chuẩn bị |
| Yêu cầu giữa các phiên bản hoặc agents bị lệch | Dùng mã yêu cầu, baseline tài liệu và quyết định thay đổi có liên kết |
| Nhầm pilot với khả năng mở bán thật | Có gate riêng cho public production, payment thật và quy trình vận hành |

## 12. Định nghĩa v1 thành công

V1 thành công khi một khách thử có thể mua hàng, một nhân viên có thể xử lý cả đơn bình thường lẫn ngoại lệ đã hỗ trợ, và chủ cửa hàng có thể đối soát kết quả trên BI. Các lỗi trọng yếu về tiền, tồn, quyền và số liệu phải được kiểm tra; hệ thống có thể khởi động lại, chạy lại pipeline và phục hồi theo hướng dẫn.

Vision v1.1 là baseline tài liệu hiện hành; G3-E bootstrap/validation trước M1, không có implementation đã nghiệm thu.

Lịch sử: v0.1 đề xuất; v1.0 chốt phạm vi/stack; v1.1 (<date start="2026-11-26" />) CR-001 bỏ COD, full online prepayment, giữ mục tiêu DE/engineering demo. Chưa có implementation/test.

## Architecture alignment — 26/11/2026

<mention url="https://app.notion.com/p/424eca0ebecb81df9819cf764ead1ee1">05 · Architecture — Mini E-commerce & Analytics Platform</mention> v1.2: giữ modular monolith, gateway nhúng Merchant API và data platform, đồng bộ CR-001; chưa runtime/benchmark.

## G3 Scaffolding alignment — 26/11/2026

<mention url="https://app.notion.com/p/424eca0ebecb8120a431f31f7ba89323">06 · Scaffolding — Mini E-commerce & Analytics Platform</mention> v1.1: giữ Node/pnpm/uv và stack; G3-D design revised, G3-E pending.
