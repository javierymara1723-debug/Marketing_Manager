# SSD clip intake

Marva Clip Prep is a Mac utility that reads verified SSD video archives, cuts selected intervals locally, and uploads reviewed clips into Marva Roofing's roof-system folders. Studio receives the clips as **Needs visual review**. A signed-in person watches them at `/clip-prep/review`, identifies the visible roof system, and makes them available for manual post creation. Uploading never publishes a post or changes a schedule. Automatic picking requires a separate, initially unchecked choice during that review.

The live Studio address is `https://studio-staging.marvaroofing.com` (see `docs/DEPLOY.md` and the watchdog workflow). The current build marker is `2026-12-27 Clip Prep persistent pairing`. The feature deploys through the ordinary pull request / Tests workflow. No renderer changes or new Google OAuth client are required.

## Google Drive access

Direct uploads reuse the existing **human** Google refresh token in `drive_backup_token`, with its existing `drive.file` scope. The read-only service account never owns or writes uploads. `/clip-prep/config` checks that the human connection can add children to the existing Marva Roofing root and each known roof folder. A `drive.file` connection may not have access to these pre-existing folders; it must not be silently expanded to full Drive access.

When direct access is unavailable but Studio can read the root, the native app offers the user's existing Google Drive for desktop Marva Roofing folder. It copies to the exact returned relative path and shows **Waiting for Drive sync**. Only Studio's remote verification changes that state to confirmed. If Studio's service account cannot read the root, both methods remain unavailable until that folder is shared with the existing service account.

The fixed root is `1V7NfQ7PxOH1-SsSdVNrAsor-3tW9Lec4`. Existing roof IDs are in `CLIP_SYSTEMS`; unknown client-supplied folder IDs are never accepted. Known folder ancestry is checked before use. Missing roof and month folders are created only by human OAuth or Drive Desktop. Existing duplicate or conflicting folder names stop the operation. The exact existing `Modified Self-Adhered ` name has a trailing space and must be preserved.

The layout is `<roof system>/<YYYY-MM Month>/<MCP_… .mp4>`. Capture month uses America/Chicago. Missing dates use `Undated`. There is no folder per video.

## Native protocol v1

All JSON responses use `Cache-Control: no-store`. TLS is required by the native client; resumable upload URLs must use HTTPS and a googleapis.com host. The Studio origin is retained with the native job history. Tokens are never passed in query strings.

| Endpoint | Authorization and result |
| --- | --- |
| `POST /clip-prep/pair` | `{deviceName}` → `{pairingId,deviceCode,userCode,verificationUrl,expiresAt}`; limited to six attempts/minute/IP |
| `GET /clip-prep/pair/:pairingId` | `Bearer deviceCode`; pending, or `{status:"approved",accessToken,expiresAt}` |
| `GET /clip-prep/config` | `Bearer accessToken`; version, fixed root, roof mappings, direct/desktop availability, actionable issue |
| `DELETE /clip-prep/connection` | Revokes the current native token |
| `POST /clip-prep/clips` | Registers a manifest and returns the durable upload receipt |
| `GET /clip-prep/clips/:clipId` | Reads the receipt for this Studio account |
| `POST /clip-prep/clips/:clipId/resume` | Empty JSON; reconciles an uncertain completed direct upload, otherwise renews the session using the same Drive ID |
| `POST /clip-prep/clips/:clipId/verify` | `{driveFileId?}`; independently verifies the remote file and registers its held Studio item |

Pairing expires after ten minutes. Approval requires the existing Studio browser session, existing CSRF header, and the code displayed on the Mac. The native access token expires after 90 days, is stored hashed on the server, and belongs in the Mac Keychain. The short-lived pairing record seals its token so a lost polling response can be retried. Record keys are the full 64-character SHA-256 of a namespaced identity, fitting the existing `ss2_settings.k VARCHAR(64)` column without truncation. No schema migration is needed. Unapproved requests created by the initial overlength-key build must be restarted; their orphan rows are harmless and are not migrated. Google credentials stay on the server; the native app receives only a per-file resumable upload capability. That capability is sealed in server storage and removed after verification.

Manifest fields:

```typescript
{
  schemaVersion: 1,
  clipId: string,            // 64 lowercase hex; deterministic recipe identifier
  sourceSHA256: string,      // 64 lowercase hex
  sourceAssetId: string,
  representation: "original" | "edited",
  sourceCaptureDate?: string | null, // ISO 8601; absent normalizes to null
  startSeconds: number, endSeconds: number,
  roofSystem: "standing_seam" | "exposed_metal" | "stone_coated" |
    "tpo" | "modified_bitumen" | "shingles" | "tile" | "coatings" | "construction",
  workType: string,
  fileName: string,          // safe basename; native app uses MCP_ prefix
  byteCount: number,         // positive integer, at most 1 GiB
  md5: string, sha256: string,
  width: number, height: number, fps: number,
  duration: number,          // 2.5–120 seconds, must match the source interval
  recipeVersion: string,
  analysisPolicy: "local_only",
  reviewedByUser: true
}
```

A receipt contains `clipId`, `status`, `fileName`, `relativePath`, `uploadMethod` (`direct` or `drive_desktop`), `reviewUrl`, and optional `driveFileId`, `mediaId` (string), `uploadUrl`. Status advances from `awaiting_upload` to `studio_review`, then `available_in_studio` only after explicit browser review. A failed verification is an HTTP error with `{error}`; it is never a successful upload acknowledgment. Drive sync can be retried without recopying the file. The same manifest/clip ID is idempotent. Reusing that ID for different content or settings is a conflict, as is registering the same output SHA-256 twice.

Origin records and destination file IDs are persisted before bytes may appear in Drive. Direct uploads preallocate a Google file ID, so restarting an upload cannot create a second file. A failed session initialization may leave a registered receipt without `uploadUrl`; call `resume`. Verification checks destination ancestry, exact name, MIME type, byte count, MD5, and SHA-256 when Google provides it. Local copies or successful HTTP PUT alone are insufficient.

## Review and pipeline isolation

`/clip-prep/review` and `/api/clip-prep/*` require a Studio browser session; native tokens cannot admit media, schedule posts, or change ordinary Studio settings. Review shows the complete video, source interval, roof system and work stage. It records the reviewer, date, visible subject description, standing-seam evidence and optional automatic-use permission. Standing seam cannot be inferred from a broad metal label; structural metal deck must not be confirmed as standing seam. Construction without an identifiable roof remains held.

Before admission, Studio verifies the remote file again, hashes the actual downloaded bytes against the manifest's SHA-256 and byte count, and only then uploads that exact buffer for the existing objective renderer quality checks. A changed download never reaches the renderer. It does not send video frames to Claude or another vision model. Interrupted admission remains excluded from all pickers until completed. The existing regular-media cloud review pipeline remains unchanged.

Clip Prep origin is recognized by its receipt index, direct-upload Drive property, or the complete native filename shape: `MCP_<YYYY-MM-DD or Undated>_<known roof category>_<numeric interval>_<12 hex ID>.mp4`. A broad `MCP_` prefix is insufficient: existing originals such as `mcp_video-3994_singular_display.mov` and arbitrary `MCP_notes.mp4` stay in the ordinary pipeline. The complete marker protects Drive Desktop exports even following a server database restore. Retry and generic “Use anyway” cannot bypass the dedicated review. Deliberately cut intervals are not discarded merely for resembling their original source; exact output bytes are deduplicated separately. Normal footage matching still prevents mixed roof-system reels and standing-seam claims on other metal footage. Review previews load only when played, and starting one pauses the others.

Version 1 locks the roof category after upload. If visual review finds the category was wrong, the clip must stay in review: this version has no coordinated Drive-folder/receipt reclassification control. Moving only the file or relabeling only the library item would break the verified destination. Broad construction/coatings folders may be assigned a specific visible roof system during review without moving them. Review holds interrupted in either `analyzing` or `failed` status are reconciled safely on verification retry, without cloud analysis.

Records use the existing settings store, with indexes paged at 256 receipts. Mutations are serialized within a process and by a database advisory lock, including overlapping workers during deployment. Lock acquisition failure holds the operation for retry. Interrupted writes retain recoverable receipts and cannot acknowledge an unverified clip. Review preparation follows the renderer's existing bounded Buffer upload interface and processes one clip at a time; no media is deleted from the SSD or Drive by this feature. A specific roof category must match its Drive folder during admission; broad construction/coatings categories require an explicit visible system.

## Validation

`app/test/clipPrep.test.ts` covers pairing proof/expiry/revocation, browser CSRF, native scope separation, exact destination/checksum verification, uncertain upload reconciliation, restart idempotency, duplicate suppression, null dates, trailing-space folder names, local-only holds after registry loss, explicit manual admission, automatic-use isolation and safe failure after interrupted admission. Run the full existing app, browser and renderer checks before merging to the deploy branch. No existing posting-style or voiceover tests are weakened.
