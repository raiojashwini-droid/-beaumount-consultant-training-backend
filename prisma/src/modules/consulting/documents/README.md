# Documents Module (Developer 3)

Implemented secure document library, folders/subfolders, authenticated uploads/downloads, version history, pluggable private storage (`local` / `s3`), fail-closed antivirus scanning (`clamav` TCP `INSTREAM` / test-only `mock`), upload rate limiting/concurrency caps, and dry-run-by-default retention/purge service.

Key files:
- `document.routes.js`, `document.service.js`, `document.repository.js`, `document.validation.js`
- `upload.middleware.js`, `uploadRateLimit.js`, `retention.service.js`
- `../../config/storage.js`, `../../config/storage/{index,localDriver,s3Driver}.js`
- `../../config/antivirus/{index,clamavScanner,mockScanner}.js`

Organisation logo helpers (reusable for Developer 1):
- `storage.validateLogoUpload(file, opts)` / `storage.getMaxLogoUploadBytes()` / `storage.inspectRasterImage(buffer)`
- `upload.middleware.js`: `parseLogoUpload({ fieldName = 'file' })` (streaming cap via `MAX_LOGO_UPLOAD_BYTES`, default `5 MB`, hard cap `10 MB`)
- `document.service.js`: `uploadLogo(req, organisationId, rawFile, body)` and `prepareLogoPreview(req, documentId, { versionId, disposition })`
- Supported logo raster formats: `png`, `jpg`, `jpeg`, `webp` (max `4096px` / `16 MP`; rejects `svg`, `gif`, `html`, `pdf`, `application/octet-stream`, spoofed MIME/content, corrupt headers)

Documentation:
- `docs/consulting-portal/DEVELOPER_3_LOGO_UPLOAD_HANDOFF.md`
- `docs/consulting-portal/STORAGE_ARCHITECTURE.md`
- `docs/consulting-portal/ANTIVIRUS_SETUP.md`
- `docs/consulting-portal/RETENTION_AND_PURGE.md`
- `docs/consulting-portal/UPLOAD_SECURITY_CHECKLIST.md`
- `docs/consulting-portal/DEVELOPER_3_MP5_STATUS.md`
- `docs/consulting-portal/D3_MP5_SECURITY_STORAGE_FINAL_REPORT.md`

Live ClamAV daemon, live S3 bucket, and live MySQL 8.x migration/integration verification remain pending infrastructure provisioning.
