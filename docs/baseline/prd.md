# 📋 02 · PRD — Mini E-commerce & Analytics Platform

[Notion source](https://app.notion.com/p/424eca0ebecb81159a05c735e55addc1) · Baseline 1.1 · 2026-11-26

<callout icon="🔗" color="gray_bg">
<b>Bộ tài liệu:</b> <mention url="https://app.notion.com/p/424eca0ebecb817392e2e158c9e7daec">01 · Vision — Mini E-commerce & Analytics Platform</mention> · <b>PRD</b> · <mention url="https://app.notion.com/p/424eca0ebecb812a9a77d42c36509dbc">03 · Roadmap — Mini E-commerce & Analytics Platform</mention>
</callout>

<b>Dự án:</b> Mini E-commerce & Analytics Platform — tên làm việc.

<b>Phiên bản tài liệu:</b> 1.1 · <b>Trạng thái:</b> Revised product baseline — CR-001 owner-directed Online Payment Only; chưa nghiệm thu implementation · <b>Cập nhật:</b> <date start="2026-11-26" />.

<b>Mục đích:</b> xác định sản phẩm phải làm gì, cho ai và khi nào được xem là đạt. Các ngưỡng V1 đã được chấp nhận để nghiệm thu, chưa phải kết quả đã đo. Phân kỳ sau V1 là định hướng có điều kiện.

<callout icon="📌" color="blue_bg">
Baseline v1.1: FR-01–14/NFR-01–10 vẫn là P0; CR-001 loại COD, bắt buộc ONLINE\_MOCK trả trước toàn bộ tổng tiền >0. O-17–19 thay O-03/O-15; các quyết định O/F còn lại giữ nguyên. <mention url="https://app.notion.com/p/424eca0ebecb81749822f36036737397">S07 · Decision Register & Specification Governance</mention> · <mention url="https://app.notion.com/p/424eca0ebecb81eca009e825e8108e16">S08 · Mock Payment Gateway Specification</mention>. V1 engineering demo synthetic data, local reproducibility; giữ stack, Drizzle, mock module nhúng API.
</callout>

<table-of-contents />

## 1. Mục tiêu và kết quả cần tạo ra

Xây dựng một ứng dụng bán hàng có luồng giao dịch hoàn chỉnh và một luồng dữ liệu phân tích xuất phát từ chính hoạt động đó. Người mua tìm hàng và đặt hàng; người vận hành quản lý danh mục, tồn kho, đơn, thanh toán và giao hàng; người quản lý theo dõi kết quả kinh doanh trên số liệu có định nghĩa, độ mới và khả năng đối soát.

V1 phải chứng minh được một vòng khép kín: <b>tạo sản phẩm → nhập tồn → mua hàng → xử lý đơn → ghi nhận giao hàng/thu tiền → đồng bộ dữ liệu → xem báo cáo khớp nguồn</b>. Một trang dashboard với số liệu mẫu độc lập không đáp ứng mục tiêu này.

| Mã mục tiêu | Kết quả mong muốn | Bằng chứng nghiệm thu |
| --- | --- | --- |
| OBJ-01 | Người mua hoàn tất việc mua và theo dõi đơn | Kịch bản đầu cuối với dữ liệu tạo qua ứng dụng |
| OBJ-02 | Người vận hành xử lý được luồng thường và ngoại lệ | Đơn, tiền và tồn nhất quán; có lịch sử thao tác |
| OBJ-03 | BI phản ánh đúng hoạt động bán hàng | Đối soát cùng mốc dữ liệu; công thức KPI công khai |
| OBJ-04 | Phát triển tiếp V2+ có căn cứ | Yêu cầu có mã, tiêu chí chấp nhận và lịch sử thay đổi |

## 2. Căn cứ và mức độ chắc chắn

| Nội dung | Trạng thái | Cách áp dụng |
| --- | --- | --- |
| Vision/PRD/Roadmap/Specification trước Architecture/Scaffolding và implement; Drizzle thay Prisma | Chủ dự án xác nhận | Ràng buộc bắt buộc |
| Mini E-commerce & Analytics Platform; Storefront, Admin, Analytics/BI | Khôi phục từ đề xuất trước | Giữ làm mô hình sản phẩm |
| Stack nền và batch ELT mỗi 15 phút | Khôi phục từ đề xuất trước | Giữ làm baseline kỹ thuật và định hướng dữ liệu |
| Chi tiết chức năng, chính sách, KPI và NFR V1 | O-01–19 (O-03/15 superseded), F-01–10; CR-001 | Baseline bắt buộc; future versions có điều kiện |
| Năng lực phục vụ, số người dùng, tốc độ, uptime | Chưa có số đo thực tế | Không trình bày như khả năng đã được chứng minh |

Các mô hình dữ liệu phân tích về trả hàng, vận chuyển, mua hàng và nhà cung cấp từng được nêu làm ví dụ chưa đủ để kết luận rằng toàn bộ các module đó thuộc V1. Phần 11 giữ các hướng mở rộng này trong kế hoạch có điều kiện.

## 3. Đối tượng sử dụng và quyền nghiệp vụ

| Vai trò V1 | Nhu cầu | Quyền trong V1 |
| --- | --- | --- |
| Khách chưa đăng nhập | Xem và chọn hàng | Xem danh mục, tìm kiếm, chi tiết; tạo giỏ tạm |
| Customer | Mua và theo dõi hàng của mình | Hồ sơ, địa chỉ, giỏ, checkout, xem và yêu cầu hủy đơn hợp lệ của mình |
| Operator | Vận hành bán hàng và kho | Xem thông tin khách cần cho xử lý đơn; quản lý sản phẩm, tồn, xác nhận/đóng gói/giao đơn; không cấp quyền hay tự duyệt hoàn tiền |
| Admin | Quản lý cửa hàng và xử lý ngoại lệ | Quản lý vai trò; đối soát bằng chứng provider, duyệt hủy/hoàn sandbox; cấu hình vận hành; xem audit/báo cáo; không xác nhận tiền thủ công |
| Analyst | Đọc kết quả kinh doanh | Xem dashboard và xuất số liệu tổng hợp được cho phép; không sửa giao dịch hoặc đọc tùy ý dữ liệu định danh |
| Người phụ trách dữ liệu | Theo dõi chất lượng và khôi phục đồng bộ | Theo dõi/rerun/backfill qua công cụ vận hành có kiểm soát; chưa phải một portal riêng |

Một người có thể đảm nhiệm nhiều vai trò trong dự án nhỏ. Quyền được thực thi khi truy cập dữ liệu hoặc thao tác, không chỉ bằng việc ẩn nút trên giao diện. AI agent không phải một vai trò người dùng của sản phẩm.

## 4. Baseline nghiệp vụ đã chốt

| Mã | Mặc định đã chốt cho V1 | Hệ quả về phạm vi |
| --- | --- | --- |
| A-01 | Một doanh nghiệp bán trực tiếp cho khách lẻ; một cửa hàng | Không có seller onboarding, hoa hồng hay quyết toán marketplace |
| A-02 | Hàng vật lý, một kho; sản phẩm có thể có nhiều biến thể/SKU | Không chia tồn đa kho, không chia một đơn thành nhiều shipment |
| A-03 | Tiếng Việt; VND; ngày kinh doanh theo Asia/Ho\_Chi\_Minh | Chưa có đa tiền tệ hay đa ngôn ngữ |
| A-04 | Phải đăng nhập trước khi đặt hàng | Có giỏ khách nhưng chưa có guest checkout |
| A-05 | Giá niêm yết là giá tiền hàng cuối cùng trong pilot; phí giao hàng cấu hình cố định | Không xây công cụ tính thuế, hóa đơn điện tử hay cước hãng vận chuyển ở V1 |
| A-06 | Chỉ ONLINE\_MOCK trả trước toàn bộ đơn, tổng >0 VND | Hosted checkout, signed webhook, authenticated lookup, full refund/fault scenarios; mock module nhúng Merchant API, không tiền thật hoặc COD |
| A-07 | Một đơn có một địa chỉ giao và một luồng giao hàng | Theo dõi giao hàng được cập nhật thủ công |
| A-08 | Giữ tồn khi tạo đơn thành công; giỏ không giữ tồn | Mọi đơn được giữ tối đa 15 phút khi chưa tất toán; tại/sau deadline hết hạn, giải phóng một lần; receipt muộn xử lý riêng |
| A-09 | Mọi đơn đã thanh toán giữ tồn tới bàn giao hoặc hủy; xác nhận không giải phóng giữ | Đơn đã thanh toán chờ xử lý quá 24 giờ được đánh dấu; không tự hủy |
| A-10 | Batch ELT mỗi 15 phút; BI chấp nhận cập nhật trễ có hiển thị | Mục tiêu dữ liệu phản ánh thay đổi trong tối đa 30 phút khi hệ thống hoạt động bình thường |
| A-11 | V1 engineering demo, dữ liệu tổng hợp, local reproducibility bắt buộc; invited testers tùy nhu cầu | Không yêu cầu public deployment, paid account hoặc thanh toán thật; hosted tùy chọn qua gate bảo mật/ngân sách |
| A-12 | Tên dự án hiện là tên mô tả | Chưa quyết định thương hiệu, domain hoặc mô hình thu phí |

Các giá trị 15 phút, 24 giờ và 30 phút là baseline đã chốt (S02/S05/S07). Demo seed: phí giao 20.000 VND, ngưỡng tồn thấp 5, khu vực phục vụ TP.HCM; cấu hình được, không hard-code. Thay đổi ngữ nghĩa cần CR và cập nhật test tiền/tồn/đơn/BI.

## 5. Phạm vi V1 và danh mục yêu cầu

<b>P0 / Must:</b> bắt buộc để phát hành V1. <b>P1 / Should:</b> ưu tiên sau V1 khi lõi đã ổn định. <b>P2 / Could:</b> hướng mở rộng theo bằng chứng. Ưu tiên V1 đã chốt: toàn bộ FR-01–14 và NFR-01–10 là P0; các EXT là hướng có điều kiện.

| Mã | Nhóm chức năng | Ưu tiên | Phiên bản | Mục tiêu liên quan |
| --- | --- | --- | --- | --- |
| FR-01 | Đăng ký, đăng nhập và phân quyền | P0 | V1 | OBJ-01, OBJ-02 |
| FR-02 | Hồ sơ, địa chỉ và khách hàng | P0 | V1 | OBJ-01, OBJ-02 |
| FR-03 | Danh mục, sản phẩm, biến thể và ảnh | P0 | V1 | OBJ-01, OBJ-02 |
| FR-04 | Tìm kiếm, lọc, sắp xếp và trang chi tiết | P0 | V1 | OBJ-01 |
| FR-05 | Giỏ hàng | P0 | V1 | OBJ-01 |
| FR-06 | Checkout và tính tiền | P0 | V1 | OBJ-01, OBJ-02 |
| FR-07 | Tồn kho, giữ hàng và lịch sử biến động | P0 | V1 | OBJ-02 |
| FR-08 | Đơn hàng, lịch sử và hủy đơn | P0 | V1 | OBJ-01, OBJ-02 |
| FR-09 | Online prepayment, mock payment gateway, hoàn tiền và đối soát | P0 | V1 | OBJ-02, OBJ-03 |
| FR-10 | Đóng gói, giao hàng và ngoại lệ vận chuyển | P0 | V1 | OBJ-01, OBJ-02 |
| FR-11 | Admin Portal và cấu hình cửa hàng | P0 | V1 | OBJ-02 |
| FR-12 | Thông báo giao dịch và audit | P0 | V1 | OBJ-01, OBJ-02 |
| FR-13 | Batch ELT, chất lượng và vận hành dữ liệu | P0 | V1 | OBJ-03 |
| FR-14 | Analytics/BI và dashboard nghiệp vụ | P0 | V1 | OBJ-03, OBJ-04 |

### FR-01. Đăng ký, đăng nhập và phân quyền

<b>Kết quả:</b> khách tạo tài khoản và đăng nhập được; người vận hành chỉ thực hiện hành vi nằm trong quyền được cấp.

<b>Phạm vi:</b> đăng ký email/mật khẩu; đăng nhập/đăng xuất; duy trì phiên; quên/đặt lại mật khẩu; trạng thái tài khoản hoạt động/bị khóa; các vai trò tại phần 3. Kênh email xác thực/khôi phục là local test mailbox, không gửi bên ngoài; công cụ chọn tại G2. Chính sách mật khẩu, token, thu hồi phiên và last active Admin theo O-07/O-16.

<b>Tiêu chí chấp nhận:</b>

- FR-01.A: không tạo hai tài khoản trùng email theo quy ước chuẩn hóa đã công bố; tài khoản bị khóa không bắt đầu phiên mới hoặc tiếp tục thao tác cần quyền.
- FR-01.B: đăng xuất, hết hạn và đặt lại mật khẩu tạo ra hành vi kết thúc/thu hồi phiên nhất quán; đường dẫn khôi phục có hạn dùng và không dùng lại được.
- FR-01.C: Customer truy cập trực tiếp đơn, địa chỉ hoặc giỏ của người khác đều bị từ chối mà không lộ nội dung.
- FR-01.D: Operator không thể nâng quyền, đọc cấu hình bí mật hay tự phê duyệt hoàn tiền; thay đổi quyền có audit.
- FR-01.E: thông báo lỗi xác thực dễ hiểu và không vô tình xác nhận sự tồn tại của tài khoản trong luồng khôi phục.

### FR-02. Hồ sơ, địa chỉ và khách hàng

<b>Kết quả:</b> khách quản lý thông tin giao hàng; người vận hành tìm được dữ liệu cần thiết để phục vụ đơn.

<b>Phạm vi:</b> tên hiển thị, thông tin liên hệ, danh sách địa chỉ, địa chỉ mặc định; admin tìm khách và xem lịch sử đơn của khách theo quyền.

<b>Tiêu chí chấp nhận:</b>

- FR-02.A: khách thêm/sửa/xóa địa chỉ của mình; địa chỉ có người nhận, điện thoại và thông tin địa điểm đủ để giao trong phạm vi phục vụ.
- FR-02.B: chỉnh hồ sơ hoặc địa chỉ không thay đổi ảnh chụp thông tin người nhận trên đơn đã đặt.
- FR-02.C: khi chọn địa chỉ mặc định hoặc xóa địa chỉ đang mặc định, hệ thống thể hiện kết quả rõ ràng; checkout không sử dụng địa chỉ bị xóa.
- FR-02.D: lịch sử giao dịch vẫn tồn tại khi sản phẩm hoặc tài khoản bị vô hiệu hóa theo chính sách; dữ liệu định danh chỉ hiển thị cho người có nhu cầu nghiệp vụ.

### FR-03. Danh mục, sản phẩm, biến thể và ảnh

<b>Kết quả:</b> người vận hành đưa một mặt hàng từ bản nháp đến trạng thái có thể mua, và quản lý biến thể một cách nhất quán.

<b>Phạm vi:</b> danh mục; tên, mô tả, ảnh, giá; SKU/biến thể với các thuộc tính như màu/kích thước; trạng thái nháp/đang bán/ngừng bán; ảnh đại diện và thứ tự ảnh. Phân cấp danh mục nhiều tầng chưa bắt buộc ở V1.

<b>Tiêu chí chấp nhận:</b>

- FR-03.A: mỗi SKU có định danh duy nhất; tổ hợp biến thể trùng trong cùng sản phẩm bị từ chối.
- FR-03.B: chỉ sản phẩm/biến thể đủ thông tin và đang bán mới có thể được đặt; sản phẩm nháp không xuất hiện ở storefront công khai.
- FR-03.C: giá không âm, ảnh thuộc định dạng và giới hạn cho phép; lỗi tải ảnh không làm mất phần nội dung đã lưu hợp lệ.
- FR-03.D: sửa giá/tên/ảnh hoặc ngừng bán không làm thay đổi đơn lịch sử; không xóa dữ liệu cần để đối soát giao dịch.
- FR-03.E: sản phẩm có nhiều SKU cho phép quản lý giá và số lượng khả dụng theo từng SKU.

### FR-04. Khám phá sản phẩm

<b>Kết quả:</b> khách tìm được mặt hàng phù hợp và hiểu đầy đủ giá, biến thể, tình trạng mua được trước khi thêm vào giỏ.

<b>Phạm vi:</b> tìm theo tên/từ khóa; lọc danh mục, khoảng giá và còn hàng; sắp xếp theo giá và mới nhất; phân trang; trang chi tiết có ảnh, mô tả, biến thể và tình trạng hàng.

<b>Tiêu chí chấp nhận:</b>

- FR-04.A: kết hợp tìm kiếm, lọc và sắp xếp cho kết quả phù hợp cùng tổng số/phân trang nhất quán; trang rỗng có hướng dẫn điều chỉnh điều kiện.
- FR-04.B: chọn biến thể cập nhật đúng giá và trạng thái; biến thể không mua được không thể thêm hợp lệ vào checkout.
- FR-04.C: liên kết trực tiếp đến sản phẩm ngừng bán cho biết tình trạng; không làm lộ bản nháp.
- FR-04.D: giao diện hiển thị đang tải, không có kết quả và lỗi có thể thử lại; không sử dụng số liệu “còn hàng” trên giao diện như cam kết giữ chỗ.

### FR-05. Giỏ hàng

<b>Kết quả:</b> khách giữ được các lựa chọn mua, thay đổi số lượng và biết những dòng cần xử lý trước khi đặt.

<b>Phạm vi:</b> thêm/xóa SKU, đổi số lượng, tổng tiền tạm tính; giỏ khách tạm; giỏ tài khoản được lưu; hợp nhất giỏ khi đăng nhập theo SKU.

<b>Tiêu chí chấp nhận:</b>

- FR-05.A: cùng SKU được hợp nhất thành một dòng; số lượng phải là số nguyên dương, có giới hạn 99 đơn vị/SKU và 50 dòng/giỏ; không cắt dòng âm thầm; xóa dòng cuối tạo trạng thái giỏ rỗng.
- FR-05.B: tải lại hoặc quay lại sau khi đăng nhập không làm mất giỏ đã lưu; hợp nhất giỏ không tự tạo đơn hay giữ tồn.
- FR-05.C: SKU ngừng bán, hết hàng hoặc đổi giá được đánh dấu và yêu cầu khách chấp nhận dữ liệu hiện tại trước checkout.
- FR-05.D: giá và tồn được kiểm tra lại khi đặt, kể cả khi giỏ từng được hiển thị hợp lệ.

### FR-06. Checkout và tính tiền

<b>Kết quả:</b> khách biết mình mua gì, giao ở đâu, trả bao nhiêu và bằng cách nào trước khi xác nhận.

<b>Phạm vi:</b> người nhận/địa chỉ, ghi chú ngắn, chỉ ONLINE\_MOCK, phí giao cố định cấu hình được, tổng tiền >0 và xác nhận đơn. V1 không giảm giá, thuế riêng hay thanh toán một phần.

<b>Tiêu chí chấp nhận:</b>

- FR-06.A: tổng tiền được hệ thống tính lại từ SKU, giá hiện hành và phí giao; chỉnh tổng tiền trên giao diện không thay đổi số tiền phải trả.
- FR-06.B: thay đổi giá, phí giao hoặc tồn từ lúc khách xem trang được thông báo trước khi chấp nhận đơn mới; không tự áp khoản tiền tăng mà không có xác nhận.
- FR-06.C: khi tạo đơn, lưu cố định nội dung hàng, giá, số lượng, người nhận, phương thức và phí của đơn; trạng thái tạo thành công có mã đơn rõ ràng.
- FR-06.D: nhấn xác nhận nhiều lần hoặc thử lại cùng yêu cầu sau timeout chỉ tạo một đơn, một lần giữ hàng và các nghĩa vụ tiền tương ứng.
- FR-06.E: không đủ tồn thì từ chối rõ SKU cần sửa; không tạo đơn thiếu dòng hàng mà khách không biết.
- FR-06.F: khách có thể tìm lại kết quả đặt đơn sau lỗi kết nối; không ép đặt một đơn mới khi kết quả cũ chưa rõ. Idempotency theo O-05: actor/action/key + payload fingerprint, replay tối thiểu 24h và durable operation identity suốt vòng đời dataset.
- FR-06.G: tổng tiền phải >0 VND; zero-total và phương thức không hỗ trợ bị từ chối trước tạo đơn, giữ tồn, provider attempt/receipt; O-17/18, PG-27. SKU giá 0 vẫn hợp lệ nếu tổng đơn dương.

### FR-07. Tồn kho và giữ hàng

<b>Kết quả:</b> người vận hành biết hàng có thật, hàng đang giữ và lượng có thể bán; hệ thống không bán vượt tồn trong các tình huống đã cam kết.

<b>Phạm vi:</b> nhập tồn ban đầu, điều chỉnh tăng/giảm có lý do, ngưỡng sắp hết; lịch sử biến động; giữ hàng, giải phóng giữ và xuất hàng; một kho.

<b>Quy tắc:</b> khả dụng = vật lý − đang giữ. Tạo đơn giữ hàng một lần. Xác nhận không giải phóng giữ. Bàn giao giảm tồn vật lý và kết thúc giữ. Hủy trước bàn giao/hết hạn giải phóng giữ; giỏ không giữ tồn.

<b>Tiêu chí chấp nhận:</b>

- FR-07.A: hai hay nhiều khách cùng mua SKU chỉ còn một đơn vị thì tối đa một đơn được chấp nhận giữ đơn vị đó; không có số khả dụng âm.
- FR-07.B: giữ, giải phóng, xuất hoặc nhập lại cùng sự kiện bị gửi lặp không tạo biến động lần hai.
- FR-07.C: điều chỉnh thủ công không thể làm tồn vật lý thấp hơn tồn đang giữ mà không xử lý các ràng buộc liên quan; thao tác có người thực hiện và lý do.
- FR-07.D: khi đơn chờ sandbox hết 15 phút chưa được xác nhận trả tiền, đơn hết hạn và giữ hàng được giải phóng; thanh toán đến muộn đi theo FR-09.
- FR-07.E: trả lại hàng từ một chuyến giao thất bại chỉ tăng tồn sau khi nhân sự xác nhận nhận lại và hàng đủ điều kiện; báo giao thất bại đơn thuần không cộng tồn. Hàng không đủ điều kiện bán lại được ghi nhận ngoại lệ, không tăng tồn khả dụng.
- FR-07.F: lịch sử cho phép giải thích số dư hiện tại từ số đầu kỳ và biến động; có danh sách SKU dưới ngưỡng cảnh báo.

### FR-08. Quản lý đơn hàng

<b>Kết quả:</b> khách theo dõi được tiến trình; người vận hành biết đơn nào cần xử lý và vì sao đơn bị hủy hoặc dừng.

<b>Phạm vi:</b> danh sách/lọc đơn; chi tiết các dòng hàng và trạng thái riêng của đơn, tiền, giao hàng; lịch sử; xác nhận và xử lý; hủy theo điều kiện. V1 không sửa dòng hàng, giá hoặc số lượng của đơn đã xác nhận mua; sai nội dung được xử lý bằng hủy hợp lệ và tạo đơn mới.

<b>Tiêu chí chấp nhận:</b>

- FR-08.A: Customer chỉ xem đơn của mình; danh sách admin lọc được theo ngày, trạng thái và mã đơn.
- FR-08.B: Customer hủy trực tiếp khi đơn chưa được cửa hàng xác nhận và chưa bàn giao. Sau xác nhận nhưng trước bàn giao, Customer gửi yêu cầu; Admin quyết định và có lý do. Yêu cầu pending chặn bàn giao nhưng không giải phóng tồn; hành động hợp lệ commit trước thắng (O-02).
- FR-08.C: sau bàn giao, không áp luồng hủy thường; đi theo xử lý ngoại lệ vận chuyển. Đơn đã giao thành công không được đổi thành hủy thường.
- FR-08.D: chỉ đơn đã tất toán bằng receipt online hợp lệ mới được xác nhận/bàn giao; giao thành công atomically chuyển COMPLETED; không có trạng thái giao thành công chờ thu.
- FR-08.E: mọi thay đổi quan trọng lưu tác nhân, thời điểm, lý do và trạng thái trước/sau; không bỏ qua bước bắt buộc để đạt trạng thái cuối.
- FR-08.F: hủy đơn sandbox đã trả tiền tạo nghĩa vụ hoàn đầy đủ; UI không báo “đã hoàn tiền” trước kết quả hoàn xác nhận.

### FR-09. Thanh toán online toàn bộ và đối soát

<b>Kết quả:</b> hệ thống phân biệt rõ nghĩa vụ phải thu, tiền đã thu và tiền đã hoàn; mỗi biến động tiền được ghi nhận đúng một lần.

<b>Phạm vi:</b> bắt buộc online toàn bộ tổng tiền qua Mock Payment Gateway tự xây dựng: hosted checkout, signed webhook, authenticated lookup, retry, full refund/fault scenarios. Hủy hợp lệ, đóng ngoại lệ giao thất bại, tiền về muộn/thừa/lệch VND đã xác minh → nghĩa vụ hoàn toàn bộ từng receipt; đối soát kết quả chưa rõ. Không thu thủ công, partial payment/refund, đổi trả sau giao thành công.

<b>Tiêu chí chấp nhận:</b>

- FR-09.A: mọi đơn hợp lệ bắt đầu AWAITING\_PAYMENT với nghĩa vụ >0 VND; chỉ receipt online chính xác, đủ tiền được merchant xác minh bền vững trước deadline mới tất toán; không COD, manual collection, mark-paid hoặc cộng nhiều khoản thu thiếu; O-17–19.
- FR-09.B: sandbox chỉ được coi thành công sau bằng chứng xác nhận hợp lệ, đúng đơn, đúng tiền và đúng tiền tệ; trang chuyển hướng thành công trên trình duyệt không tự xác nhận đã trả.
- FR-09.C: thông báo trùng hoặc đến sai thứ tự không ghi thu hai lần, không chuyển payment đã thành công về thất bại vì một thông báo cũ.
- FR-09.D: timeout hoặc kết quả chưa rõ hiển thị đang kiểm tra. Trong khi attempt trước chưa rõ kết quả, không tạo thêm attempt; chỉ retry sau FAILED/CANCELLED xác định không có receipt, trước deadline ban đầu. Không yêu cầu trả lại nghĩa vụ đã tất toán.
- FR-09.E: chỉ receipt hợp lệ được merchant chấp nhận bền vững trước created\_at + 15 phút mới đủ điều kiện tất toán; tại/sau deadline hoặc sau hủy không tự khôi phục đơn hay chiếm lại tồn. Provider timestamp chỉ là bằng chứng (O-01). Ghi ngoại lệ, tạo yêu cầu hoàn toàn bộ có kiểm soát và theo dõi đến khi xác nhận hoàn hoặc cần xử lý.
- FR-09.F: tổng số tiền hoàn không vượt tổng tiền đã thu của nghĩa vụ hoặc khoản thu tương ứng; lặp lại thao tác hoàn không tạo hoàn lần hai.
- FR-09.G: payment đã thu được hoàn toàn bộ khi hủy hợp lệ trước bàn giao hoặc đóng ngoại lệ giao thất bại chưa từng giao thành công theo FR-10. V1 không hỗ trợ partial refund hoặc trả hàng sau giao thành công.
- FR-09.H: queue đối soát gồm tiền muộn/thừa/lệch, bằng chứng không hợp lệ, attempt unknown, refund pending/failed; Admin tra cứu provider, duyệt hoàn và đóng ngoại lệ có bằng chứng, không sửa ledger; sandbox được gắn nhãn.
- FR-09.I: một đơn chỉ có một nghĩa vụ phải thu được công nhận hoàn tất một lần. Nếu hai attempt khác nhau cùng được xác nhận thành công, sổ ghi nhận tiền phải phản ánh đầy đủ cả hai khoản; khoản vượt nghĩa vụ đi vào ngoại lệ và được hoàn toàn bộ có kiểm soát. Không tạo thêm đơn, giữ/xuất hàng hoặc doanh số; không bỏ bản ghi tiền để làm tổng khớp giả tạo. Thông báo lặp của cùng một attempt vẫn được xử lý như FR-09.C.

### FR-10. Đóng gói và giao hàng

<b>Kết quả:</b> người vận hành bàn giao đúng hàng và khách thấy tiến trình có ý nghĩa.

<b>Phạm vi:</b> chuẩn bị/đóng gói, bàn giao, mã tham chiếu vận chuyển tùy chọn, cập nhật giao thành công hoặc thất bại; chưa tích hợp API hãng giao; một shipment cho mỗi đơn.

<b>Tiêu chí chấp nhận:</b>

- FR-10.A: không bàn giao đơn hủy/hết hạn, có yêu cầu hủy pending, chưa tất toán bằng receipt online chính xác, chưa xác nhận/đóng gói hoặc reservation không hợp lệ.
- FR-10.B: bàn giao thành công cập nhật nghĩa vụ tồn đúng một lần; việc gửi lại thao tác không xuất hàng lại.
- FR-10.C: giao thành công ghi timestamp bất biến và chuyển COMPLETED trong cùng giao dịch; không phát sinh nghĩa vụ thu tiền sau giao.
- FR-10.D: giao thất bại thể hiện là ngoại lệ. Khi hàng chưa về kho, có thể tiếp tục giao trong cùng shipment và không nhập lại tồn. Khi hàng đã về kho và được kiểm nhận, Admin đóng ngoại lệ/hủy đơn, xử lý tồn theo tình trạng hàng và đối soát tiền. Nếu khách muốn mua tiếp sau khi hàng đã về kho, tạo đơn mới; V1 không giao lại từ kho bằng chính đơn đã đóng.
- FR-10.E: với đóng đơn thất bại khi chưa từng giao thành công, đã trả sandbox thì tạo nghĩa vụ hoàn toàn bộ và theo dõi tới kết quả xác nhận. Hàng chưa về không được tự cộng tồn; hàng không đủ điều kiện bán lại không tăng tồn khả dụng. Đây là ngoại lệ giao không thành, không mở rộng thành module đổi trả sau mua.

### FR-11. Admin Portal và cấu hình

<b>Kết quả:</b> công việc vận hành hằng ngày có thể thực hiện qua giao diện, không phụ thuộc vào sửa dữ liệu thủ công.

<b>Phạm vi:</b> màn hình quản lý các module V1; tìm/lọc/phân trang; thông tin khách phù hợp quyền; cấu hình phí giao, ngưỡng tồn, nội dung liên hệ và phạm vi phục vụ; thống kê vận hành tức thời ở mức cần thiết.

<b>Tiêu chí chấp nhận:</b>

- FR-11.A: người vận hành tạo sản phẩm, thêm ảnh, nhập tồn, xử lý đơn và xem kết quả mà không cần chỉnh trực tiếp dữ liệu nền.
- FR-11.B: thao tác khóa tài khoản, điều chỉnh tồn, duyệt hủy/hoàn hoặc đối soát có kiểm tra quyền, xác nhận mục tiêu và hậu quả.
- FR-11.C: dashboard live hiển thị đơn chờ payment/confirm, đơn paid quá 24h chưa xử lý, ngoại lệ payment/refund và tồn thấp; BI hiển thị cutoff riêng.
- FR-11.D: chỉnh phí hoặc cấu hình bán hàng chỉ tác động giao dịch mới, không sửa đơn đã tạo.

### FR-12. Thông báo giao dịch và audit

<b>Kết quả:</b> khách nhận được phản hồi về giao dịch; người vận hành có thể tìm lại tác nhân của sự thay đổi.

<b>Phạm vi:</b> xác nhận đặt/hủy, thay đổi giao hàng quan trọng, kết quả thanh toán/hoàn; thông báo trên trang đơn là bắt buộc; email giao dịch qua local test mailbox, không có người nhận bên ngoài (O-07). Không có chiến dịch marketing, SMS hay push ở V1.

<b>Tiêu chí chấp nhận:</b>

- FR-12.A: gửi thông báo thất bại không làm mất đơn hoặc đảo kết quả payment; có trạng thái lỗi và khả năng gửi lại.
- FR-12.B: retry thông báo hoặc nhận lặp sự kiện không gửi nhiều thông báo mang nội dung mâu thuẫn cho cùng sự kiện.
- FR-12.C: audit bao phủ thay đổi quyền, khóa tài khoản, giá, tồn, đơn và tiền; Operator không được sửa/xóa lịch sử audit qua giao diện.
- FR-12.D: log/email không chứa mật khẩu, bí mật thanh toán hoặc PII vượt nhu cầu; reset email được phép có link token một lần 30 phút chỉ tới mailbox dự kiến; token tuyệt đối không vào log/audit/analytics.

### FR-13. Batch ELT và chất lượng dữ liệu

<b>Kết quả:</b> từ dữ liệu giao dịch đã phát sinh, tạo được dữ liệu phân tích đầy đủ, chạy lại được và biết khi nào kết quả không còn mới.

<b>Phạm vi:</b> lấy dữ liệu nguồn ban đầu và phần thay đổi, chạy theo lịch 15 phút; kiểm tra, làm sạch, chuẩn hóa và tổng hợp; theo dõi lần chạy; retry, chạy lại khoảng thời gian và nạp lại lịch sử có kiểm soát. Hình thức baseline là ELT: trích xuất/nạp trước rồi biến đổi cho báo cáo; cơ chế triển khai nằm ở tài liệu sau.

<b>Tiêu chí chấp nhận:</b>

- FR-13.A: đơn, chi tiết đơn, sản phẩm/SKU, khách hàng cần cho phân tích, thanh toán, hoàn trong phạm vi V1, trạng thái giao và biến động tồn đều có phạm vi dữ liệu được xác định.
- FR-13.B: lần chạy sau bắt được bản ghi sửa muộn, hủy hoặc thay đổi trạng thái của đơn cũ; không chỉ đồng bộ bản ghi mới tạo.
- FR-13.C: chạy lại cùng kỳ không tăng số đơn, số tiền hay số lượng hàng; bản ghi cập nhật muộn sửa đúng các kỳ báo cáo bị ảnh hưởng.
- FR-13.D: lỗi giữa chừng không công bố tập số liệu mới như thể đã hoàn chỉnh. Dashboard giữ mốc dữ liệu thành công gần nhất và hiển thị cảnh báo.
- FR-13.E: mỗi lần chạy có trạng thái, khoảng dữ liệu, số bản ghi xử lý/từ chối, lỗi và mốc dữ liệu được bao phủ. Không dùng riêng thời gian kết thúc job để suy ra độ mới của nguồn.
- FR-13.F: kiểm tra trùng định danh, thiếu khóa bắt buộc, mối liên hệ bị thiếu và các số tiền/số lượng không hợp lệ; bản ghi lỗi được giải thích và theo dõi xử lý.
- FR-13.G: người có quyền chạy lại một kỳ hoặc backfill mà không phá dữ liệu đang dùng; chạy chồng lấn không tạo kết quả trùng.
- FR-13.H: lỗi pipeline hay BI không chặn việc xem hàng, đặt đơn hoặc xử lý giao dịch. Có giới hạn tải lên nguồn cần được xác định ở Architecture.
- FR-13.I: sau một lần chạy thành công, đối soát tiền và số lượng theo cùng phạm vi/mốc dữ liệu có sai lệch bằng 0 trên bộ dữ liệu nghiệm thu; không nới sai số tiền để che lỗi.

### FR-14. Analytics và Business Intelligence

<b>Kết quả:</b> người quản lý trả lời được bán được bao nhiêu, đơn đang ở đâu, tiền đã về bao nhiêu, hàng nào đang bán/chưa đủ tồn và dữ liệu mới đến thời điểm nào.

<b>Phạm vi V1:</b> dashboard tổng quan; doanh số hàng giao theo thời gian/sản phẩm/danh mục; đơn theo trạng thái; thu và hoàn; khách mới và khách mua lặp cơ bản; tồn và SKU sắp hết; trạng thái đồng bộ. Có bộ lọc thời gian và nội dung giải thích KPI; xuất dữ liệu tổng hợp trong quyền được cấp.

<b>Tiêu chí chấp nhận:</b>

- FR-14.A: mỗi KPI có công thức, đơn vị, tập đơn được tính và mốc thời gian theo phần 8. Cùng bộ lọc cho cùng định nghĩa giữa các màn hình.
- FR-14.B: mỗi màn hình BI thể hiện thời điểm dữ liệu được bao phủ, lần cập nhật thành công và trạng thái cũ/lỗi khi cần.
- FR-14.C: sản phẩm ngừng bán hoặc khách vô hiệu hóa không làm biến mất số liệu lịch sử; không nhân bản doanh số do ghép các tập dữ liệu khác mức chi tiết.
- FR-14.D: lọc ngày dùng ngày kinh doanh Việt Nam; đơn tạo một ngày, giao hoặc nhận tiền ngày khác được đưa vào đúng báo cáo tương ứng.
- FR-14.E: phân tích tồn dùng snapshot được ghi nhận theo kỳ hoặc số dư cùng mốc nguồn; không gán số tồn hiện tại cho một ngày quá khứ.
- FR-14.F: BI dùng customer key giả danh, không chứa PII, mật khẩu/token; xuất báo cáo có cùng kiểm soát quyền và cutoff. SKU/category filter chỉ áp dụng merchandise measures, không phân bổ cash/phí giao theo SKU (O-11/O-12).
- FR-14.G: phần trăm có mẫu số bằng 0 hiển thị không có dữ liệu, không tạo con số gây hiểu nhầm. Số liệu thử nghiệm được gắn nhãn.

## 6. Hành trình nghiệp vụ trọng tâm

| Hành trình | Diễn biến | Kết quả chấp nhận |
| --- | --- | --- |
| J-01. Mua online xuyên suốt | Tạo hàng/nhập tồn → tìm/chọn SKU → giỏ → đăng nhập → địa chỉ → xác nhận → hosted payment → receipt verified → cửa hàng duyệt/đóng gói/bàn giao → giao thành công → BI | Một đơn, một settlement; tồn đúng, hoàn tất ngay khi giao; báo cáo khớp theo ngày |
| J-02. Mua sandbox | Checkout → chờ xác nhận → trả thành công → cửa hàng xử lý → giao | Tiền được xác nhận từ bằng chứng hợp lệ; một nghĩa vụ thu; không bàn giao khi chưa trả |
| J-03. Hết hàng/đặt lặp | Nhiều khách mua hàng cuối hoặc một khách thử lại sau timeout | Không vượt tồn, không thêm đơn/tiền/giữ hàng do lặp |
| J-04. Hủy/hết hạn | Hủy hợp lệ hoặc chờ sandbox quá hạn → giải phóng giữ → hoàn sandbox nếu đã thu | Mỗi tác động xảy ra một lần; tiền đến muộn không hồi sinh đơn |
| J-05. Giao thất bại | Bàn giao → thất bại → tiếp tục cùng shipment khi hàng chưa về; hoặc kiểm nhận hàng về → đóng ngoại lệ/hủy | Không tự cộng tồn; nếu đã thu sandbox thì hoàn toàn bộ được theo dõi; mua tiếp sau khi hàng về cần đơn mới |
| J-06. Đồng bộ và sửa số liệu | Giao dịch mới/sửa muộn → kỳ đồng bộ → kiểm tra → công bố → xem BI | Chạy lại cho cùng kết quả; mốc dữ liệu rõ; lỗi không chặn bán hàng |

## 7. Quy tắc xuyên suốt và trạng thái nghiệp vụ

### 7.1. Ba chiều trạng thái

Các tên sau mô tả ý nghĩa nghiệp vụ; không phải thiết kế enum, API hay schema.

| Chiều | Trạng thái cần phân biệt | Điều kiện quan trọng |
| --- | --- | --- |
| Đơn | Chờ thanh toán/chờ xác nhận; đã xác nhận; đang xử lý; hoàn tất; hủy/hết hạn; cần xử lý ngoại lệ | Hoàn tất cần giao thành công và thu đủ; hủy thường có giới hạn thời điểm |
| Tiền | Obligation UNPAID/SETTLED; attempt và refund lifecycle độc lập | Chỉ verified receipt đầy đủ mới tất toán; không downgrade hoặc mark-paid thủ công, không gộp trạng thái hoàn tiền với settlement |
| Giao hàng | Chưa chuẩn bị; đang chuẩn bị; đã bàn giao; đã giao; thất bại/chờ xử lý hàng quay về | Đã bàn giao thì tồn đã xuất; giao thất bại chưa đồng nghĩa hàng đã về kho |

### 7.2. Các bất biến bắt buộc

- Một lần mua được chấp nhận tạo một đơn có nội dung cố định; thay đổi catalog không sửa giao dịch cũ.
- Tổng tiền đơn V1 = tổng của từng dòng (số lượng × đơn giá chốt) + phí giao chốt. VND không có phần lẻ; không làm tròn theo các cách khác nhau giữa checkout, payment và BI.
- Hàng trong giỏ không được giữ; tồn đang giữ không bán lại; xác nhận đơn đã trả tiền vẫn giữ hàng tới bàn giao/hủy; xuất và giải phóng giữ phân biệt.
- Mọi lần thử gửi lại một thao tác chỉ được tạo một tác động kinh doanh tương ứng. Tiêu chí này áp dụng cho đặt hàng, payment, hoàn, giữ/xuất/nhập hàng và đồng bộ.
- Nếu nhiều khoản thu khác nhau thực sự được xác nhận cho cùng một nghĩa vụ, ghi nhận đủ các khoản thu và xử lý hoàn khoản thừa; không đồng nhất khoản thu khác nhau với notification trùng.
- Không sửa hoặc xóa lịch sử để làm số tiền khớp. Sai lệch đi vào ngoại lệ có người xử lý và dấu vết.
- Dashboard đọc số liệu theo thời gian của chính nghiệp vụ: tạo đơn, giao hàng, thu, hoàn và snapshot tồn có thể khác ngày.
- Một kỳ báo cáo chỉ được so với nguồn có cùng phạm vi dữ liệu đã được đồng bộ. Thay đổi ở nguồn sau mốc đó chưa phải lỗi đối soát.
- Giá vốn, lợi nhuận và thuế kế toán chưa có đủ nghiệp vụ nguồn ở V1; không suy diễn từ doanh số để hiển thị các chỉ tiêu này.

## 8. Từ điển KPI và cách kiểm chứng

Đây là định nghĩa KPI V1 đã chốt theo S05/S07, không phải báo cáo tài chính theo chuẩn kế toán. V1 không gọi mọi giá trị đơn là “doanh thu”. Khi bổ sung giảm giá/trả hàng, phải nâng phiên bản định nghĩa và đối chiếu lịch sử trước khi thay dashboard.

| KPI | Định nghĩa V1 | Mốc thời gian và loại trừ |
| --- | --- | --- |
| Đơn tạo mới | Đếm mã đơn hợp lệ đã tạo, kể cả sau đó hủy/hết hạn; phân nhóm trạng thái | Ngày tạo; loại dữ liệu kỹ thuật và các lần retry trùng |
| Đơn đã giao | Đếm đơn có xác nhận giao thành công | Ngày giao; không tính thất bại/chưa giao |
| Đơn hoàn tất | Đếm đơn COMPLETED, tức giao thành công sau full prepayment | Ngày giao/completion; giữ KPI độc lập để mở rộng có CR trong tương lai |
| Giá trị đơn đã đặt | Tổng tiền hàng chốt của các đơn tạo trong kỳ | Ngày tạo; hiển thị phần đã hủy/hết hạn riêng; không cộng phí giao |
| Doanh số hàng giao | Tổng tiền hàng chốt của các đơn giao thành công trong kỳ | Ngày giao; không cộng phí giao; không tính đơn hủy/hết hạn/chưa giao |
| Tiền đã thu | Tổng receipt online xác nhận, gồm phí giao, khoản thừa/muộn/lệch VND đã xác minh | Ngày merchant durable confirmation; không tính attempt thất bại, trùng callback hay bằng chứng không hợp lệ |
| Tiền đã hoàn | Tổng khoản hoàn đã xác nhận | Ngày xác nhận hoàn; yêu cầu chờ hoàn chưa tính |
| Thu tiền ròng | Tiền đã thu − tiền đã hoàn trong kỳ | Theo ngày dòng tiền; không gọi là doanh số hoặc lợi nhuận |
| AOV hàng giao | Doanh số hàng giao / số đơn đã giao | Cùng kỳ giao; mẫu số 0 hiển thị không có dữ liệu |
| Top SKU | Xếp theo số lượng đã giao hoặc doanh số hàng giao | Ngày giao; công bố rõ tiêu chí sắp xếp |
| Khách đăng ký mới | Số tài khoản Customer tạo hợp lệ trong kỳ | Ngày đăng ký; loại tài khoản vận hành và dữ liệu thử ngoài phạm vi |
| Khách mua lặp | Khách có ít nhất một đơn đã giao trong kỳ và có đơn đã giao trước lần mua đó | Theo lịch sử giao hàng được bao phủ; nhãn cơ bản, chưa phải RFM/LTV |
| Tỷ lệ hủy theo cohort đơn | Số đơn đã hủy hoặc hết hạn trong tập đơn tạo ở kỳ / tổng đơn tạo ở kỳ, tại mốc đồng bộ | Dùng cùng cohort ngày tạo; có thể đổi khi đơn cũ bị hủy/hết hạn muộn; không đếm hai lần một đơn |
| Tồn và SKU sắp hết | Tồn vật lý, đang giữ, khả dụng tại snapshot; so với ngưỡng từng SKU | Theo thời điểm snapshot, không theo thời điểm người xem mở trang |
| Độ mới dữ liệu | Thời gian hiện tại trừ mốc nguồn được bao phủ thành công | Không thay bằng thời gian job vừa kết thúc nếu nguồn bị trễ |

Khoản thu thừa được phản ánh trong dòng tiền và ngoại lệ đối soát, không làm tăng đơn đã giao hoặc doanh số hàng giao. Khi khoản đó được hoàn, báo cáo phản ánh lần hoàn ở ngày xác nhận thực tế; không sửa ngược lịch sử thu để che sự cố.

### Ví dụ kiểm chứng định nghĩa

Ngày D: A có 2 × 100.000 + phí 20.000, receipt 220.000, giao D+1. B có tiền hàng 150.000 + phí 20.000, receipt 170.000, hủy trước bàn giao và hoàn xác nhận 170.000 trong D. Hai đơn tạo ngày D, cùng cutoff.

- D: tạo 2, giao 0, hoàn tất 0, hủy 1.
- D: giá trị hàng đặt 350.000 VND, doanh số hàng giao 0, AOV N/A.
- D: thu 390.000, hoàn 170.000, net cash 220.000 VND.
- Tỷ lệ hủy/hết hạn của cohort hai đơn: 1/2 = 50% tại mốc đang xét.
- D+1: giao và hoàn tất 1, doanh số hàng giao 200.000 VND, AOV 200.000, thu/hoàn 0 nếu không có thêm ngoại lệ. Chi tiết excess/late/mismatch ở S05/S12.

Đây là dữ liệu kiểm thử tổng hợp; các con số không mô tả hoạt động kinh doanh thực tế.

## 9. Yêu cầu phi chức năng

Toàn bộ ngưỡng sau là <b>mục tiêu đã chấp nhận</b> theo O-13/O-14. Cấu hình phần cứng, workload, công cụ và phương án đo chốt tại G2/G3; bằng chứng tại M1–M6. Workload mix 60% catalog reads, 20% admin/order reads, 10% cart writes, 10% checkout; dữ liệu fixture hợp lệ.

| Mã | Yêu cầu | Điều kiện chấp nhận |
| --- | --- | --- |
| NFR-01 | Bảo mật và riêng tư | Kiểm tra quyền ở mọi chức năng nhạy cảm; không lộ bí mật/PII ngoài phạm vi; không còn lỗi cho phép truy cập dữ liệu người khác hoặc giả mạo kết quả tiền trong tập kiểm thử |
| NFR-02 | Tính đúng giao dịch | 0 sai lệch tiền/tồn, 0 đơn/thu/hoàn trùng trong các kịch bản cạnh tranh, retry, hủy và payment muộn bắt buộc; khoản thu thừa được ghi nhận và xử lý đúng |
| NFR-03 | Hiệu năng | Baseline thử: 10.000 SKU, 10.000 khách, 100.000 đơn, 30 người dùng đồng thời trong 15 phút; p95 thao tác đọc lõi ≤ 500 ms, tạo đơn ≤ 1,5 giây, không tính độ trễ nhà cung cấp ngoài; lỗi nội bộ \< 1% và không có lỗi đúng/sai dữ liệu |
| NFR-04 | Phục hồi và độ tin cậy | Có bằng chứng khôi phục bản sao dữ liệu; mục tiêu pilot RPO ≤ 24 giờ, RTO ≤ 4 giờ; job bị gián đoạn chạy lại được; triển khai thất bại có đường quay về đã kiểm chứng |
| NFR-05 | Dễ dùng và khả năng tiếp cận | Luồng mua sử dụng được ở màn hình 360 px trở lên và desktop; thao tác chính dùng bàn phím được; trường có nhãn, lỗi gắn với trường; trạng thái không chỉ được phân biệt bằng màu |
| NFR-06 | Quan sát và chẩn đoán | Theo dõi được một lần đặt hàng qua các bước xử lý, job và lỗi liên quan; có chỉ báo đơn lỗi, payment ngoại lệ, tồn sai, pipeline thất bại/trễ; log không chứa bí mật |
| NFR-07 | Chất lượng và độ mới BI | Chu kỳ 15 phút, mục tiêu freshness ≤ 30 phút khi bình thường; thất bại hiển thị mốc cũ; đối soát chuẩn bằng 0 tại cùng cutoff; kiểm tra cập nhật muộn và chạy lại |
| NFR-08 | Khả năng kiểm chứng | Có bằng chứng cho mọi tiêu chí P0; kiểm tra tự động các bất biến tiền/tồn/quyền và pipeline; kiểm thử đầu cuối các hành trình J-01 đến J-06; không dùng một tỷ lệ coverage duy nhất thay cho bằng chứng |
| NFR-09 | Tái lập môi trường | Từ máy có đủ prerequisite đã ghi nhận, thiết lập và chạy bộ ứng dụng theo hướng dẫn; seed dữ liệu tổng hợp; người mới thực hiện smoke flow trong mục tiêu ≤ 30 phút, không tính tải/cài prerequisite lần đầu |
| NFR-10 | Quản lý vòng đời dữ liệu và thay đổi | Thực thi chính sách lưu/xóa/ẩn thông tin theo O-11 và kiểm chứng trước pilot; thay đổi schema và định nghĩa KPI có phiên bản, dữ liệu lịch sử được bảo toàn và có bằng chứng chuyển đổi |

Chưa có cam kết uptime công khai hay SLA thương mại. Các ngưỡng thử ở trên không chứng minh hệ thống tự đáp ứng tải lớn hơn hoặc dữ liệu thực tế khác baseline.

## 10. Ràng buộc stack và những quyết định dành cho tài liệu sau

| Phần | Baseline kế thừa cho dự án |
| --- | --- |
| Storefront | Next.js |
| Admin | React + Vite + Ant Design |
| Backend nghiệp vụ | NestJS; REST; JWT + RBAC |
| Truy cập dữ liệu giao dịch | <b>Drizzle ORM + Drizzle Kit thay cho Prisma</b> |
| Dữ liệu | PostgreSQL cho OLTP và dữ liệu phân tích; cách bố trí sẽ chốt sau |
| Cache và tác vụ nền | Redis + BullMQ |
| Lưu trữ đối tượng | MinIO |
| Trích xuất/xử lý dữ liệu | Python + Polars |
| Điều phối dữ liệu và biến đổi | Dagster + dbt Core |
| BI | Metabase |
| Phát triển local và quan sát | Aspire + OpenTelemetry |
| Kiểm thử | Vitest + Playwright + pytest |
| Đóng gói/môi trường | Docker |

Drizzle được dùng trong baseline truy cập dữ liệu nghiệp vụ; dbt Core vẫn đảm nhiệm phần biến đổi/phân tích theo định hướng đã có. Chuyển ORM không đồng nghĩa thay toàn bộ công cụ của luồng dữ liệu. Drizzle có hỗ trợ PostgreSQL và Drizzle Kit cung cấp quy trình quản lý migration SQL; cách cấu hình cụ thể sẽ được thiết kế sau. [Tài liệu Drizzle/PostgreSQL](https://orm.drizzle.team/docs/get-started-postgresql) · [Drizzle Kit](https://orm.drizzle.team/docs/kit-overview).

Định hướng từng đề xuất là modular monolith cùng luồng dữ liệu độc lập. PRD ghi nhận định hướng đó nhưng chưa quyết định ranh giới module kỹ thuật, topology, ngôn ngữ AppHost, hợp đồng API, schema, deployment target hoặc cấu trúc repository. Vai trò điều phối local của AppHost và tích hợp Dagster/dbt được tham chiếu tại [Aspire AppHost](https://aspire.dev/get-started/app-host/) và [Dagster + dbt](https://dagster.io/docs/integrations/libraries/dbt).

## 11. Phạm vi sau V1 và nội dung loại trừ

Những mục dưới đây là <b>định hướng phân kỳ có điều kiện</b>, không phải cam kết triển khai; chọn theo giá trị học tập, nhu cầu và kết quả V1 (F-08). Giữ ba phân hệ sản phẩm xuyên suốt mỗi phiên bản và bổ sung dữ liệu phân tích tương ứng khi mở nghiệp vụ mới.

| Mã | Nhóm chức năng đề xuất | Phiên bản dự kiến | Điều kiện để đưa vào |
| --- | --- | --- | --- |
| EXT-01 | Wishlist và đánh giá sản phẩm có kiểm duyệt/xác minh mua | V1.1, P1 | Lõi mua ổn định; xác định quyền và hành vi chống lạm dụng |
| EXT-02 | Khuyến mại, mã giảm giá và giới hạn sử dụng | V1.1, P1 | Chốt cộng dồn, phân bổ giảm giá, hạn dùng và tác động hoàn tiền/BI |
| EXT-03 | Yêu cầu trả/đổi sau giao, hoàn một phần và nhập lại hàng | V1.1, P1 | Chốt chính sách và trách nhiệm đối soát; hoàn sandbox trước, tiền thật chỉ sau gate V2 |
| EXT-04 | Payment gateway thật và đối soát nhà cung cấp | V2+ tùy chọn | Chỉ khi có nhu cầu; nhà cung cấp/tài khoản, môi trường, bảo mật và tiêu chí tiền thật được duyệt |
| EXT-05 | API vận chuyển, báo giá và đồng bộ tracking | V2+ tùy chọn | Chỉ khi có nhu cầu; chọn hãng/phạm vi, kiểm chứng gửi lặp, callback trễ và giao thất bại |
| EXT-06 | Nhà cung cấp, đơn mua hàng, nhận hàng và nhiều kho | V2, P1 | Có nhu cầu vận hành; chốt phân bổ tồn, chuyển kho và dữ liệu giá vốn trước báo cáo lợi nhuận |
| EXT-07 | Phân nhóm khách/RFM, cohort và hiệu quả khuyến mại | V2, P1 | Đủ lịch sử có chất lượng; metric và quyền dữ liệu được chốt |
| EXT-08 | CDC/streaming, nhiều kênh bán, dự báo hoặc đề xuất sản phẩm | V3+, P2 | Có bằng chứng độ trễ batch không đủ hoặc giá trị kinh doanh rõ; đánh giá chi phí vận hành |

<b>Ngoài phạm vi V1:</b> marketplace đa người bán, SaaS đa tenant, thanh toán thật trực tuyến, chia shipment/đa kho, RMA đầy đủ, thuế/hóa đơn điện tử, subscription, loyalty, quảng cáo/marketing automation, recommendation, chatbot, ứng dụng mobile native, CDC/streaming và hệ microservices bắt buộc. SSO/MFA và các cơ chế nâng cao sẽ được ưu tiên lại theo yêu cầu vận hành; hiện chưa có cam kết phiên bản.

## 12. Ma trận nghiệm thu trọng yếu

| Mã | Kịch bản | Kết quả bắt buộc | Yêu cầu liên quan |
| --- | --- | --- | --- |
| AT-01 | Tạo hàng/nhập tồn, mua online full prepayment, xác nhận receipt, xử lý giao, xem BI | Một chu trình UI xuyên suốt; không fulfillment khi chưa paid; số tiền/tồn/BI khớp | FR-01–14 |
| AT-02 | Mua sandbox thành công; thông báo cùng attempt gửi lặp; hai attempt khác nhau cùng thành công | Notification trùng không ghi thu thêm; hai khoản thu thực sự phải được ghi đủ, chỉ tất toán một nghĩa vụ và hoàn toàn bộ khoản thừa; không tăng đơn/tồn/doanh số | FR-06–09 |
| AT-03 | Nhiều người mua SKU còn một đơn vị | Tối đa một đơn giữ được hàng; các khách còn lại có phản hồi rõ | FR-06–07 |
| AT-04 | Nhấn đặt lặp, mất kết nối và thử lại | Trả lại kết quả cũ hợp lệ, không tạo đơn mới ngoài ý muốn | FR-06, FR-08 |
| AT-05 | Hết hạn chờ trả; tiền thành công tới sau | Không hồi sinh đơn; tồn vẫn đúng; hoàn/ngoại lệ có theo dõi | FR-07–09 |
| AT-06 | Hủy trước bàn giao khi đã thu sandbox | Giải phóng giữ một lần; hoàn toàn bộ một lần khi xác nhận | FR-07–09 |
| AT-07 | Giao thất bại, hàng chưa về rồi được nhận lại | Không tự cộng tồn khi chưa về; kiểm nhận xác định tồn có thể bán; đóng đơn chưa từng giao thành công tạo nghĩa vụ hoàn toàn bộ sandbox nếu đã thu, theo dõi tới kết quả; mua tiếp sau hàng về cần đơn mới | FR-07, FR-09–10 |
| AT-08 | Customer đổi ID để đọc đơn khác; Operator gọi chức năng Admin | Từ chối, không lộ nội dung hoặc thực hiện thao tác | FR-01–02, FR-11–12 |
| AT-09 | Thay giá/SKU/địa chỉ sau khi đặt | Đơn lịch sử giữ nội dung và số tiền cũ | FR-02–03, FR-06 |
| AT-10 | Đơn được giao và thu vào hai ngày; gần mốc nửa đêm Việt Nam | KPI theo đúng ngày từng sự kiện; không nhân đôi số liệu; cohort hủy/hết hạn cập nhật đúng mốc | FR-13–14 |
| AT-11 | ELT lỗi giữa chừng rồi chạy lại; cập nhật muộn một đơn cũ | Không trùng/mất dữ liệu; kỳ ảnh hưởng được cập nhật; freshness trung thực | FR-13–14 |
| AT-12 | BI hoặc gửi thông báo tạm thời lỗi | Checkout và nghiệp vụ chính vẫn hoạt động; lỗi quan sát và phục hồi được | FR-12–14, NFR-04, NFR-06 |
| AT-13 | Khôi phục bản sao dữ liệu và chạy lại quy trình | Giao dịch và khả năng đối soát được bảo toàn trong mục tiêu phục hồi | NFR-04, NFR-08–10 |
| AT-14 | Người mới chạy môi trường, dùng mobile/bàn phím và thực hiện smoke flow | Theo được hướng dẫn; không có bước chính bị chặn bởi UI hoặc thiếu cấu hình | NFR-05, NFR-09 |

## 13. Điều kiện phát hành V1

- Tất cả FR-01 đến FR-14 cùng các tiêu chí P0 đã có bằng chứng nghiệm thu; không bỏ nhánh dữ liệu/BI để gọi phần storefront là V1 hoàn chỉnh.
- AT-01–14, E01–06, active PG-01–20/23–32 (PG-26 tại M5), T/AX/NFR và FR suffix theo <mention url="https://app.notion.com/p/424eca0ebecb81778aa1f659763af5ac">S06 · Acceptance Tests, NFR & Traceability</mention> và <mention url="https://app.notion.com/p/424eca0ebecb81959866c679147b4086">S12 · Detailed Acceptance Scenarios & Traceability</mention>. T18/PG-21/22 retired; không báo pass nếu chưa chạy.
- Không còn lỗi gây sai tiền/tồn, mất/nhân bản đơn, lộ dữ liệu hoặc làm thất bại hành trình mua cốt lõi. Lỗi nhỏ còn lại có người quyết định chấp nhận và ghi rõ tác động.
- Mục tiêu phi chức năng được đánh giá trên cấu hình đã chốt; chênh lệch so với baseline được giải quyết hoặc ghi quyết định điều chỉnh trước phát hành, không âm thầm coi là đạt.
- Có dữ liệu tổng hợp để demo; nhãn sandbox/pilot rõ; quy trình xử lý ngoại lệ tiền/tồn và khôi phục được kiểm chứng.
- Chủ dự án chấp nhận bản phát hành theo phạm vi đã chốt. Không tự xem việc agent hoàn thành code, tạo PR hoặc một màn demo thành bằng chứng phát hành.

## 14. Decision closure và handoff G2/G3

| Mã | Quyết định | Kết quả chốt | Trạng thái / gate |
| --- | --- | --- | --- |
| D-01 | Phạm vi và ưu tiên | FR/NFR hiện có; không truy lại mục 3 (O-14/F-03) | Closed |
| D-02 | Mô hình cửa hàng và phục vụ | A-01–05, S07 O-04/O-09 | Closed |
| D-03 | Quyền, hủy, giữ hàng và full online payment | O-01/02/04/05/08/16–19; O-03/15 superseded | Closed — CR-001 |
| D-04 | Payment/email/ngoại lệ | O-06/O-07/O-08 và S08 | Closed; kỹ thuật G2 |
| D-05 | Môi trường, hiệu năng, ngân sách, phục hồi | O-13/F-06: local demo, không yêu cầu paid/hosted; NFR giữ nguyên | Product closed; benchmark/backup/topology G2/G3 |
| D-06 | Privacy, retention và BI | O-10–12/O-16, S05; synthetic data, không PII trong BI | Closed; enforcement G2/G3 |
| D-07 | Dependency, ownership, technical contracts | Stack giữ nguyên, Drizzle; cơ chế cụ thể chưa chốt | Deferred to G2/G3 by design |
| D-08 | Thời lượng, future versions | F-07/F-08; milestone-driven, estimate có điều kiện | Closed for V1; re-estimate G3, review each release |

Không còn quyết định cấp sản phẩm chặn G2. G2/G3 phải cụ thể hóa thiết kế, test cases, môi trường, chi phí tùy chọn và cấu hình; không tự thay đổi baseline. Retention theo O-11: business history giữ suốt demo dataset, operational logs/raw webhook diagnostics 30 ngày, backup daily giữ 7 ngày; kiểm soát privacy/reset, không dùng dữ liệu khách thật. Nếu không đáp ứng được mục tiêu, ghi CR/ADR và xin duyệt thay đổi có tính breaking.

## 15. Quản lý thay đổi

Mỗi thay đổi phạm vi cần ghi ngày, lý do, mã FR/NFR/EXT bị ảnh hưởng, tiêu chí nghiệm thu và milestone liên quan. Không tái sử dụng mã đã bỏ cho một ý nghĩa khác. Vision định hướng mục tiêu; PRD giữ yêu cầu và metric; Roadmap giữ thứ tự và cổng quyết định. Khi quyết định khác baseline, cập nhật cả ba tài liệu bị ảnh hưởng trước khi giao việc cho agent.

<b>Lịch sử:</b> v0.1/v0.2/v1.0 — product baseline ban đầu. v1.1 (<date start="2026-11-26" />) CR-001 owner-directed bỏ COD, chọn ONLINE\_MOCK trả trước; positive total mặc định được chốt, FR/AT liên quan và KPI fixture cập nhật. Không triển khai/test/benchmark.

## Architecture alignment — 26/11/2026

<mention url="https://app.notion.com/p/424eca0ebecb81df9819cf764ead1ee1">05 · Architecture — Mini E-commerce & Analytics Platform</mention> v1.2 đồng bộ CR-001, ADR-16, S09–S12; A07 giữ AX-01–10/NFR thresholds và cập nhật active test IDs. G3-E exact pins, feasibility, contracts/harness chưa thực thi.

## G3 Scaffolding alignment — 26/11/2026

<mention url="https://app.notion.com/p/424eca0ebecb8120a431f31f7ba89323">06 · Scaffolding — Mini E-commerce & Analytics Platform</mention> v1.1: contracts, fixtures, traceability và G3-E theo CR-001. NFR thresholds không đổi; G3-E chưa thực hiện.
