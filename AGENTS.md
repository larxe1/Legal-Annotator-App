# Project Instructions (`legal-annotator-desktop`)

Dual-platform wrapper for Legal Annotator producing both the Windows desktop executable (`Legal-Annotator.exe` via `src-tauri/`) and the Android APK (`Legal-Annotator-arm64-v8a.apk` via `android/`, package ID `com.legalannotator.app`) in version and build lockstep.

## Repository Parity & Protected Files

- **Web source of truth for UI:** `D:\Code\legal-annotator` (`src/`)
- **Desktop + Android repo:** `D:\Code\legal-annotator-desktop` (GitHub: `larxe1/Legal-Annotator-App`)
- Mirror UI changes from web `src/` to `ui/src/` via PowerShell `Copy-Item` and verify with `Get-FileHash`.
- **Never overwrite `ui/src/desktop-bridge.js`** during web-to-desktop mirroring.
- Android WebView bundles app assets inside `android/`; keep `android/` assets synchronized with `ui/src/` when releasing APK builds.
- Load the `legal-annotator-dev` skill before planning, coding, reviewing, or verifying changes.

## Persistent Google Drive Mirror (Primary Update Source)

Folder: `"Legal Annotator Releases"` (`anyoneWithLink=reader`)
- Folder ID: `17OED0x8a5nmOBfgkW7gQklIR8xoZno6J` (`https://drive.google.com/drive/folders/17OED0x8a5nmOBfgkW7gQklIR8xoZno6J`)
- `Legal-Annotator-version.json`: `1BE7ORkKD7RwbSp6u95JtR5HYNhpV5HU8`
- `Legal-Annotator.exe`: `1IKtthfdq_s2-I3-6PR60msAre1oVko70`
- `Legal-Annotator-arm64-v8a.apk`: `1Wy1kQgvdCF4Xm2lQ2DJ0xwoUHaMoyei3`
- Direct download URL: `https://drive.usercontent.google.com/download?id=<FILE_ID>&export=download&confirm=t` (append `&t=<epoch_ms>` on manifest checks; validate every file ID against `^[A-Za-z0-9_-]+$`).

## Update Architecture (Drive First -> GitHub Releases Fallback)

Both Windows EXE and Android APK in-app updaters follow the same priority and verification gates:

1. **Primary (Google Drive):** Fetch `Legal-Annotator-version.json` via direct download URL with `&t=<epoch_ms>`.
2. **Fallback 1 (GitHub CDN):** `https://github.com/larxe1/Legal-Annotator-App/releases/latest/download/version.json?t=<epoch_ms>`.
3. **Fallback 2 (GitHub API):** `https://api.github.com/repos/larxe1/Legal-Annotator-App/releases/latest`.
4. **Cross-source download fallback:** If metadata comes from Google Drive, try the Drive direct binary URL first and fall back to the tag-pinned GitHub release asset (`releases/download/v<version>/<asset>`). Reverse when metadata comes from GitHub.
5. **Verification gates on both sources:** HTTPS only (including final redirect), reject HTML responses starting with `<`, verify magic bytes (`MZ` for EXE, `PK\x03\x04` for APK), verify exact byte size, verify lowercase SHA-256 hash, and verify matching non-debug signing certificate on Android.

## Unified `version.json` Schema (UTF-8, No BOM)

`version.json` is the single source of truth for both `src-tauri/` and `android/` (`versionName` / `versionCode`):

```
version, build, updatedAt, notes, releaseNotes, downloadUrl,
driveVersionJsonFileId,
windowsAssetName, windowsSizeBytes, windowsSha256, driveWindowsFileId,
apkAssetName, apkSizeBytes, sha256, driveApkFileId
```

Save all JSON manifests as UTF-8 without BOM (no `EF BB BF` header).

## Android Signing Keystore

- Persistent local keystore path: `D:\DevTools\keystores\legal-annotator-release.jks`
- Backup location: `D:\DevTools\keystores\backup\`
- Strictly outside git. Never commit `.jks`, `.keystore`, base64 blobs, or passwords in the repository or docs.
- Never fall back to debug signing (`CN=Android Debug`) in release builds or CI.

## Release Steps

1. Bump `version` and `build` in `version.json` (UTF-8, no BOM), match `versionName`/`versionCode` in `android/app/build.gradle.kts`, set `updatedAt`, and write plain-English `notes` and `releaseNotes`.
2. Run Git Secret Shield checks to confirm no `.env`, credentials, keystores, or compiled binaries are tracked or staged.
3. Build and verify both artifacts:
   - Windows EXE: `cargo build --release --manifest-path src-tauri\Cargo.toml`; verify `MZ` header and embedded build. Copy locally to gitignored `Legal Annotator.exe` (stop running app first).
   - Android APK: run clean Gradle unit tests (`testDebugUnitTest --no-daemon`) and release build (`assembleRelease --no-daemon`); verify with `apksigner verify --verbose --print-certs` and reject `CN=Android Debug`.
4. Compute exact byte sizes and lowercase SHA-256 hashes for both verified binaries.
5. Update Google Drive in place (**binaries FIRST, manifest LAST**):
   - `gdrive mutate update 1IKtthfdq_s2-I3-6PR60msAre1oVko70 <exe-path>`
   - `gdrive mutate update 1Wy1kQgvdCF4Xm2lQ2DJ0xwoUHaMoyei3 <apk-path>`
   - Write enriched `Legal-Annotator-version.json` (UTF-8, no BOM) and run `gdrive mutate update 1BE7ORkKD7RwbSp6u95JtR5HYNhpV5HU8 <manifest-path>`.
6. Verify live unauthenticated `curl.exe --ssl-no-revoke` download of `Legal-Annotator-version.json` returns valid JSON (not HTML) and matches the computed sizes/hashes.
7. Commit source changes and `version.json` (never `.exe`, `.apk`, or keystores), push `main`, and push tag `v<version>` to `larxe1/Legal-Annotator-App` as the GitHub Releases fallback (hold the `v<version>` tag until first-time GitHub Actions Android signing secrets are configured).
