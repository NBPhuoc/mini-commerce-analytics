---
status: accepted
date: 2026-11-26
---

# ADR-17 · Dùng RustFS cho object storage local

Đề xuất thay MinIO CE bằng **RustFS 1.0.7** cho mỗi môi trường local/test của G3-E. Thay đổi này cập nhật phần object storage của ADR-13 và yêu cầu nguồn build trong SC02 sau khi chủ dự án duyệt. Giữ luồng upload qua Merchant API, object key trong database, bucket riêng tư và backup theo checksum. [Issue #4](https://github.com/NBPhuoc/mini-commerce-analytics/issues/4) · [ADR-13](../baseline/architecture/a08.md) · [A03](../baseline/architecture/a03.md) · [A06](../baseline/architecture/a06.md) · [SC02](../baseline/scaffolding/sc02.md)

MinIO CE đã được archive. Advisory CVE-2026-39414 liệt kê AIStor là bản vá cho lỗi S3 Select. Repo hiện chưa có media backend hoặc bucket cần chuyển đổi, nên tính tương thích định dạng đĩa MinIO không phải tiêu chí quyết định. RustFS có image một node, IAM theo chính sách bucket và hoạt động với AWS SDK trong thử nghiệm dưới đây. Dòng GA mới từ tháng 9/2026, nên kiểm tra security advisory, quyền thực tế và quy trình phục hồi là điều kiện trước tích hợp. [MinIO advisory](https://github.com/minio/minio/security/advisories/GHSA-h749-fxx7-pwpg) · [RustFS GA](https://rustfs.com/blog/announcing-rustfs-1-0-0-ga/) · [RustFS IAM](https://docs.rustfs.com/en/security-compliance/iam)

Chủ dự án phê duyệt RustFS 1.0.7 theo ADR này ngày 26/11/2026. Bằng chứng chạy và trạng thái SP-06 được ghi tại issue #4.

## Phương án đã xem xét

| Phương án                          | Điểm phù hợp                                                                                                          | Ràng buộc khi áp dụng                                                                                                                                                                                                                                                                                                                                                                           |
| ---------------------------------- | --------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **RustFS 1.0.7** · Apache-2.0      | Một container, image upstream, IAM và S3 SigV4. Bản 1.0.7 phát hành 26/11/2026.                                       | Dòng GA còn mới. App identity, khôi phục sang volume mới và kiểm tra provenance vẫn cần bằng chứng. [Release](https://github.com/rustfs/rustfs/releases/tag/1.0.7) · [Docker](https://docs.rustfs.com/en/installation/container/docker) · [Security advisories](https://github.com/rustfs/rustfs/security/advisories)                                                                           |
| **Garage 2.6.0** · AGPL-3.0        | Một node cho local, SigV4, path-style, presigned URL và quyền theo access key–bucket. Bản 2.6.0 phát hành 24/11/2026. | Bootstrap cần áp dụng layout và cấp quyền theo CLI/API riêng của Garage. Có thể đáp ứng scope media nếu chấp nhận cách quản trị riêng. [Releases](https://garagehq.deuxfleurs.fr/_releases.html) · [Quick start](https://garagehq.deuxfleurs.fr/documentation/quick-start/) · [S3 compatibility](https://garagehq.deuxfleurs.fr/documentation/reference-manual/s3-compatibility/)               |
| **SeaweedFS 4.55** · Apache-2.0    | Có S3 gateway và chế độ local một lệnh. Bản 4.55 phát hành 23/11/2026.                                                | Chế độ `weed mini` chạy thêm các dịch vụ ngoài S3. Một số advisory gần đây chưa ghi rõ bản vá, cần đối chiếu với image được chọn và kiểm soát các listener bổ sung. [Release](https://github.com/seaweedfs/seaweedfs/releases/tag/4.55) · [Quick start](https://github.com/seaweedfs/seaweedfs#quick-start) · [Security advisories](https://github.com/seaweedfs/seaweedfs/security/advisories) |
| **PGSTY Silo 20261112** · AGPL-3.0 | Fork đang được duy trì, có giải pháp tương thích cho hệ có dữ liệu MinIO.                                             | Lợi ích tương thích định dạng dữ liệu ít giá trị ở giai đoạn bootstrap. Cần rà soát nguồn và bản vá theo dòng fork nếu chọn phương án này. [Release](https://github.com/pgsty/silo/releases/tag/RELEASE.2026-11-12T00-00-00Z) · [Compatibility](https://silo.pgsty.com/compatibility/server/)                                                                                                   |

## Thử nghiệm trước khi duyệt

Ngày 26/11/2026, chạy một container RustFS riêng trên Docker Desktop Linux/amd64 với console tắt và cổng S3 chỉ bind loopback. Thử nghiệm dùng Node 24.22.3, AWS SDK v3 `3.1178.0`, path-style, region `us-east-1` và thông tin đăng nhập dùng một lần.

- Image `rustfs/rustfs:1.0.7@sha256:69bd3c4d8d79b74723bfd68c9fbd9085155d4d4b44a5a136d87502f3075cc68c`. Source tag trỏ tới commit `03c8a1733d57a6ffc3095f63f765d396f5d04a3a`. GitHub báo commit có chữ ký hợp lệ và release có SBOM. Việc xác minh attestation hoặc chữ ký cho chính image vẫn là bước nghiệm thu. [Release](https://github.com/rustfs/rustfs/releases/tag/1.0.7) · [Source commit](https://github.com/rustfs/rustfs/commit/03c8a1733d57a6ffc3095f63f765d396f5d04a3a)
- Qua các thao tác CreateBucket, PutObject, HeadObject, GetObject, ListObjectsV2 và DeleteObject với ảnh PNG tổng hợp. So khớp byte và MIME type. GET ẩn danh trả 403, signed GET trả 200 trước hạn và 403 sau hạn.
- Dữ liệu đọc lại đúng sau restart container. Lần thử đầu dùng lại URL cũ và không kết nối được. Lần chạy sau xác nhận Docker cấp lại cổng ngẫu nhiên, sau đó đọc đúng từ endpoint mới. Tích hợp phải lấy endpoint từ resource reference và cấp lại URL ký khi endpoint đổi.
- Thử nghiệm dùng quyền bootstrap để kiểm tra tương thích API. Kiểm thử app identity, backup/restore sang volume mới, provenance image và profile Aspire thuộc SP-06.

## Phạm vi phê duyệt và nghiệm thu

1. Sau khi duyệt, thêm đúng một resource object storage ở `core` và `full`, profile test dùng volume riêng. Aspire cung cấp `S3_ENDPOINT`, `S3_BUCKET`, `S3_ACCESS_KEY` và `S3_SECRET_KEY` cho Merchant API. Bootstrap tạo bucket riêng tư và định danh ứng dụng chỉ có quyền cần thiết trên bucket ấy. Console tắt hoặc chỉ mở nội bộ khi vận hành. Mọi thông tin đăng nhập sinh riêng theo môi trường.
2. Cố định tag, source commit, digest, platform và bằng chứng provenance/scan đã kiểm tra trong `infra/versions.lock.json`. Dùng digest để chạy, rà soát advisory theo phiên bản trước khi đổi pin. Nếu provenance hoặc các kiểm tra bắt buộc không đạt, mang kết quả về issue #4 để duyệt tiếp. [SC02](../baseline/scaffolding/sc02.md)
3. Chạy SP-06 và phần object storage của SC-T05 từ checkout sạch. Kiểm tra boot/stop/restart, round-trip có checksum, từ chối bucket ngoài phạm vi và từ chối thao tác quản trị bằng app identity, signed GET ngắn hạn, backup/restore sang volume mới. Giữ luồng upload xác thực MIME/magic bytes, ảnh tối đa 5 MiB và 8 ảnh/sản phẩm. [SC05](../baseline/scaffolding/sc05.md) · [SC06](../baseline/scaffolding/sc06.md) · [S10](../baseline/spec/s10.md)
4. Nếu cần lùi tích hợp, quay về preview trước S3 và giữ volume để kiểm tra. Gateway thanh toán, PostgreSQL và BI tiếp tục dùng các ranh giới hiện hành. Chỉ đổi trạng thái ADR và cập nhật baseline sau khi chủ dự án duyệt. [A06](../baseline/architecture/a06.md)

## Chấp thuận provenance cho local

Ngày 26/11/2026, chủ dự án chấp thuận provenance hiện có cho môi trường local. Digest, SBOM, provenance BuildKit, commit nguồn đã ký và log phát hành upstream khớp. Chữ ký của chính image chưa được xác minh. Quyết định áp dụng cho digest đã pin, trong phạm vi local. [Issue #4](https://github.com/NBPhuoc/mini-commerce-analytics/issues/4) · [PR #22](https://github.com/NBPhuoc/mini-commerce-analytics/pull/22)
