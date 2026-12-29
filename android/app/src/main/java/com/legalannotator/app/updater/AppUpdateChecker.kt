package com.legalannotator.app.updater

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.longOrNull
import okhttp3.CacheControl
import okhttp3.OkHttpClient
import okhttp3.Request
import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.security.MessageDigest
import java.util.Locale
import java.util.concurrent.TimeUnit
import kotlin.coroutines.coroutineContext

class AppUpdateChecker(
    private val owner: String = DEFAULT_OWNER,
    private val repo: String = DEFAULT_REPO,
    private val defaultAssetName: String = DEFAULT_ASSET_NAME,
    private val httpClient: OkHttpClient = defaultHttpClient(),
    private val allowDebugCleartext: Boolean = false,
    private val driveVersionJsonFileId: String = DEFAULT_DRIVE_VERSION_JSON_FILE_ID,
    private val driveApkFileId: String = DEFAULT_DRIVE_APK_FILE_ID,
) {
    suspend fun checkForUpdate(
        currentVersion: String,
        currentBuild: Long,
        versionJsonUrlOverride: String? = null,
    ): Result<UpdateCheckResult> = withContext(Dispatchers.IO) {
        try {
            val outcome = if (!versionJsonUrlOverride.isNullOrBlank()) {
                val allowedOverride = versionJsonUrlOverride.startsWith("https://", ignoreCase = true) ||
                    (allowDebugCleartext && isAllowedLocalDebugUrl(versionJsonUrlOverride))
                if (!allowedOverride) {
                    return@withContext Result.failure(
                        SecurityException("Refused insecure update manifest URL."),
                    )
                }
                when (
                    val overrideOutcome = fetchVersionJson(
                        url = versionJsonUrlOverride,
                        allowCleartextDownloadUrl = allowDebugCleartext,
                        isDriveMirror = false,
                        sourceLabel = "update manifest",
                    )
                ) {
                    FetchOutcome.NotFound -> FetchOutcome.HttpError(404, "update manifest")
                    else -> overrideOutcome
                }
            } else {
                checkDriveFirstWithGithubFallback()
            }

            when (outcome) {
                is FetchOutcome.Found -> {
                    val isNewer = isNewerRelease(outcome.release, currentVersion, currentBuild)
                    Result.success(
                        if (isNewer) {
                            UpdateCheckResult.UpdateAvailable(outcome.release)
                        } else {
                            UpdateCheckResult.UpToDate(outcome.release.source)
                        },
                    )
                }
                FetchOutcome.NotFound -> Result.success(UpdateCheckResult.NoPublishedRelease)
                is FetchOutcome.HttpError -> Result.failure(httpErrorException(outcome.code, outcome.source))
                is FetchOutcome.InvalidPayload -> Result.failure(
                    IllegalStateException("Invalid release metadata from ${outcome.source}."),
                )
                is FetchOutcome.NetworkError -> Result.failure(outcome.cause)
            }
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            Result.failure(e)
        }
    }

    private fun checkDriveFirstWithGithubFallback(): FetchOutcome {
        // 1. Google Drive FIRST (fast, unthrottled direct mirror)
        val driveOutcome = if (isValidDriveFileId(driveVersionJsonFileId)) {
            fetchVersionJson(
                url = driveDirectDownloadUrl(driveVersionJsonFileId, cacheBust = true),
                allowCleartextDownloadUrl = false,
                isDriveMirror = true,
                sourceLabel = "Google Drive version.json",
            )
        } else {
            null
        }

        if (driveOutcome is FetchOutcome.Found) {
            val release = driveOutcome.release
            val githubFallbackUrl = release.fallbackDownloadUrl
                ?: githubTagDownloadUrl(owner, repo, release.version, release.apkAssetName)
            return FetchOutcome.Found(
                release.copy(
                    source = RemoteReleaseInfo.SOURCE_GDRIVE,
                    fallbackDownloadUrl = githubFallbackUrl,
                ),
            )
        }

        // 2. GitHub Releases CDN Fallback #1
        val cdnUrl =
            "https://github.com/$owner/$repo/releases/latest/download/version.json?t=" +
                System.currentTimeMillis()
        val cdnOutcome = fetchVersionJson(
            url = cdnUrl,
            allowCleartextDownloadUrl = false,
            isDriveMirror = false,
            sourceLabel = "GitHub version.json",
        )

        // 3. GitHub API Fallback #2
        val githubOutcome = if (cdnOutcome is FetchOutcome.Found) {
            cdnOutcome
        } else {
            val apiOutcome = fetchLatestReleaseApi()
            if (apiOutcome is FetchOutcome.Found) {
                apiOutcome
            } else if (cdnOutcome == FetchOutcome.NotFound) {
                apiOutcome
            } else {
                cdnOutcome
            }
        }

        if (githubOutcome is FetchOutcome.Found) {
            val release = githubOutcome.release
            val driveFallbackUrl = release.fallbackDownloadUrl
                ?: driveApkFileId.takeIf { isValidDriveFileId(it) }?.let { driveDirectDownloadUrl(it) }
            return FetchOutcome.Found(
                release.copy(
                    source = RemoteReleaseInfo.SOURCE_GITHUB,
                    fallbackDownloadUrl = driveFallbackUrl,
                ),
            )
        }

        return if (
            githubOutcome == FetchOutcome.NotFound &&
            driveOutcome != null &&
            driveOutcome != FetchOutcome.NotFound
        ) {
            driveOutcome
        } else {
            githubOutcome
        }
    }

    private fun httpErrorException(code: Int, source: String): IllegalStateException {
        val message = when (code) {
            403 -> if (source.contains("Drive", ignoreCase = true)) {
                "Google Drive access denied (HTTP 403)."
            } else {
                "GitHub rate limit exceeded (HTTP 403)."
            }
            404 -> "Could not find $source (HTTP 404)."
            in 500..599 -> "Server error checking updates (HTTP $code)."
            else -> "Update check failed (HTTP $code)."
        }
        return IllegalStateException(message)
    }

    private fun fetchVersionJson(
        url: String,
        allowCleartextDownloadUrl: Boolean,
        isDriveMirror: Boolean,
        sourceLabel: String,
    ): FetchOutcome {
        val request = Request.Builder()
            .url(url)
            .cacheControl(CacheControl.FORCE_NETWORK)
            .header("Cache-Control", "no-cache")
            .header("Pragma", "no-cache")
            .build()

        return try {
            httpClient.newCall(request).execute().use { response ->
                if (response.code == 404) {
                    return FetchOutcome.NotFound
                }
                if (response.code != 200) {
                    return FetchOutcome.HttpError(response.code, sourceLabel)
                }
                val finalUrl = response.request.url
                val schemeAllowed = finalUrl.scheme.equals("https", ignoreCase = true) ||
                    (allowCleartextDownloadUrl && isAllowedLocalDebugHost(finalUrl.host))
                if (!schemeAllowed) {
                    return FetchOutcome.NetworkError(
                        SecurityException("Refused non-HTTPS redirect (${finalUrl.scheme})."),
                    )
                }
                val body = response.body?.string().orEmpty()
                val parsed = parseVersionJson(
                    body = body,
                    owner = owner,
                    repo = repo,
                    defaultAssetName = defaultAssetName,
                    allowCleartextDownloadUrl = allowCleartextDownloadUrl,
                    isDriveMirror = isDriveMirror,
                    defaultDriveApkFileId = driveApkFileId,
                )
                if (parsed != null) {
                    FetchOutcome.Found(parsed)
                } else {
                    FetchOutcome.InvalidPayload(sourceLabel)
                }
            }
        } catch (e: CancellationException) {
            throw e
        } catch (_: IllegalArgumentException) {
            FetchOutcome.InvalidPayload(sourceLabel)
        } catch (e: IOException) {
            FetchOutcome.NetworkError(e)
        }
    }

    private fun fetchLatestReleaseApi(): FetchOutcome {
        val url = "https://api.github.com/repos/$owner/$repo/releases/latest"
        val request = Request.Builder()
            .url(url)
            .header("Accept", "application/vnd.github+json")
            .cacheControl(CacheControl.FORCE_NETWORK)
            .build()

        return try {
            httpClient.newCall(request).execute().use { response ->
                if (response.code == 404) {
                    return FetchOutcome.NotFound
                }
                if (response.code != 200) {
                    return FetchOutcome.HttpError(response.code, "GitHub API")
                }
                val body = response.body?.string().orEmpty()
                val parsed = parseLatestReleaseApi(
                    body = body,
                    owner = owner,
                    repo = repo,
                    defaultAssetName = defaultAssetName,
                    defaultDriveApkFileId = driveApkFileId,
                )
                if (parsed != null) {
                    FetchOutcome.Found(parsed)
                } else {
                    FetchOutcome.InvalidPayload("GitHub API")
                }
            }
        } catch (e: CancellationException) {
            throw e
        } catch (_: IllegalArgumentException) {
            FetchOutcome.InvalidPayload("GitHub API")
        } catch (e: IOException) {
            FetchOutcome.NetworkError(e)
        }
    }

    private sealed interface FetchOutcome {
        data class Found(val release: RemoteReleaseInfo) : FetchOutcome
        data object NotFound : FetchOutcome
        data class HttpError(val code: Int, val source: String) : FetchOutcome
        data class InvalidPayload(val source: String) : FetchOutcome
        data class NetworkError(val cause: Exception) : FetchOutcome
    }

    suspend fun downloadAndVerifyApk(
        release: RemoteReleaseInfo,
        targetDir: File,
        onProgress: (downloaded: Long, total: Long) -> Unit,
    ): Result<File> = withContext(Dispatchers.IO) {
        val candidateUrls = buildList {
            add(release.apkDownloadUrl)
            val fallback = release.fallbackDownloadUrl?.trim()?.ifBlank { null }
            if (fallback != null && fallback != release.apkDownloadUrl) {
                add(fallback)
            }
        }

        targetDir.mkdirs()
        var lastError: Throwable = IllegalStateException("No download URL available.")

        for (candidateUrl in candidateUrls) {
            val attempt = downloadAndVerifyFromUrl(
                downloadUrl = candidateUrl,
                release = release,
                targetDir = targetDir,
                onProgress = onProgress,
            )
            if (attempt.isSuccess) {
                return@withContext attempt
            }
            lastError = attempt.exceptionOrNull() ?: lastError
        }

        Result.failure(lastError)
    }

    private suspend fun downloadAndVerifyFromUrl(
        downloadUrl: String,
        release: RemoteReleaseInfo,
        targetDir: File,
        onProgress: (downloaded: Long, total: Long) -> Unit,
    ): Result<File> {
        val urlAllowed = downloadUrl.startsWith("https://", ignoreCase = true) ||
            (allowDebugCleartext && isAllowedLocalDebugUrl(downloadUrl))
        if (!urlAllowed) {
            return Result.failure(
                SecurityException("Only HTTPS downloads are allowed."),
            )
        }

        val partFile = File(targetDir, "update.apk.part")
        val finalFile = File(targetDir, "update-${release.version}.apk")
        if (partFile.exists()) partFile.delete()

        val request = Request.Builder()
            .url(downloadUrl)
            .header("Cache-Control", "no-cache")
            .build()

        return try {
            httpClient.newCall(request).execute().use { response ->
                if (response.code != 200) {
                    return Result.failure(
                        IllegalStateException("Download failed with HTTP ${response.code}."),
                    )
                }
                val finalUrl = response.request.url
                val schemeAllowed = finalUrl.scheme.equals("https", ignoreCase = true) ||
                    (allowDebugCleartext && isAllowedLocalDebugHost(finalUrl.host))
                if (!schemeAllowed) {
                    return Result.failure(
                        SecurityException("Refused non-HTTPS redirect (${finalUrl.scheme})."),
                    )
                }

                val body = response.body ?: return Result.failure(
                    IllegalStateException("Empty download response."),
                )
                val contentLength = body.contentLength()
                val expectedSize = release.apkSizeBytes ?: contentLength.takeIf { it > 0L } ?: -1L
                val digest = MessageDigest.getInstance("SHA-256")
                val buffer = ByteArray(16 * 1024)
                var totalRead = 0L

                body.byteStream().use { input ->
                    FileOutputStream(partFile).use { output ->
                        while (true) {
                            coroutineContext.ensureActive()
                            val read = input.read(buffer)
                            if (read == -1) break
                            output.write(buffer, 0, read)
                            digest.update(buffer, 0, read)
                            totalRead += read
                            onProgress(totalRead, expectedSize)
                        }
                        output.fd.sync()
                    }
                }

                if (totalRead <= 0L) {
                    partFile.delete()
                    return Result.failure(IllegalStateException("Downloaded APK is empty."))
                }
                if (contentLength > 0L && totalRead != contentLength) {
                    partFile.delete()
                    return Result.failure(
                        IllegalStateException("Incomplete download ($totalRead of $contentLength bytes)."),
                    )
                }
                if (release.apkSizeBytes != null && totalRead != release.apkSizeBytes) {
                    partFile.delete()
                    return Result.failure(
                        IllegalStateException("APK size mismatch ($totalRead vs ${release.apkSizeBytes})."),
                    )
                }
                if (!hasZipMagic(partFile)) {
                    partFile.delete()
                    return Result.failure(
                        IllegalStateException(
                            "Downloaded file is not a valid APK archive (possible captive portal or HTML error page).",
                        ),
                    )
                }

                val computedSha = digest.digest().joinToString("") { "%02x".format(it) }
                if (!release.sha256.isNullOrBlank() && computedSha != release.sha256.lowercase(Locale.US)) {
                    partFile.delete()
                    return Result.failure(
                        SecurityException("APK SHA-256 verification failed."),
                    )
                }

                targetDir.listFiles()?.forEach { file ->
                    if (file != partFile && file.name.endsWith(".apk")) file.delete()
                }
                if (finalFile.exists()) finalFile.delete()
                if (!partFile.renameTo(finalFile)) {
                    partFile.copyTo(finalFile, overwrite = true)
                    partFile.delete()
                }
                Result.success(finalFile)
            }
        } catch (e: CancellationException) {
            partFile.delete()
            throw e
        } catch (e: Exception) {
            partFile.delete()
            Result.failure(e)
        }
    }

    companion object {
        const val DEFAULT_OWNER = "larxe1"
        const val DEFAULT_REPO = "Legal-Annotator-App"
        const val DEFAULT_ASSET_NAME = "Legal-Annotator-arm64-v8a.apk"
        const val DEFAULT_DRIVE_FOLDER_ID = "17OED0x8a5nmOBfgkW7gQklIR8xoZno6J"
        const val DEFAULT_DRIVE_VERSION_JSON_FILE_ID = "1BE7ORkKD7RwbSp6u95JtR5HYNhpV5HU8"
        const val DEFAULT_DRIVE_APK_FILE_ID = "1Wy1kQgvdCF4Xm2lQ2DJ0xwoUHaMoyei3"

        private val DRIVE_FILE_ID_REGEX = Regex("^[A-Za-z0-9_-]+$")
        private val json = Json { ignoreUnknownKeys = true }

        fun isValidDriveFileId(fileId: String): Boolean =
            fileId.isNotBlank() && DRIVE_FILE_ID_REGEX.matches(fileId)

        fun resolveDriveApkFileId(
            candidate: String?,
            defaultId: String = DEFAULT_DRIVE_APK_FILE_ID,
        ): String {
            val trimmed = candidate?.trim().orEmpty()
            return if (isValidDriveFileId(trimmed)) trimmed else defaultId
        }

        fun driveDirectDownloadUrl(fileId: String, cacheBust: Boolean = false): String {
            require(isValidDriveFileId(fileId)) { "Invalid Google Drive file ID." }
            val base = "https://drive.usercontent.google.com/download?id=$fileId&export=download&confirm=t"
            return if (cacheBust) "$base&t=${System.currentTimeMillis()}" else base
        }

        fun githubTagDownloadUrl(
            owner: String = DEFAULT_OWNER,
            repo: String = DEFAULT_REPO,
            version: String,
            assetName: String = DEFAULT_ASSET_NAME,
        ): String {
            val normalizedVersion = version.removePrefix("v").trim()
            return "https://github.com/$owner/$repo/releases/download/v$normalizedVersion/$assetName"
        }

        fun isAllowedLocalDebugHost(host: String): Boolean =
            host == "10.0.2.2" || host == "127.0.0.1" || host.equals("localhost", ignoreCase = true)

        fun isAllowedLocalDebugUrl(url: String): Boolean =
            url.startsWith("http://10.0.2.2:", ignoreCase = true) ||
                url.startsWith("http://10.0.2.2/", ignoreCase = true) ||
                url.startsWith("http://127.0.0.1:", ignoreCase = true) ||
                url.startsWith("http://127.0.0.1/", ignoreCase = true) ||
                url.startsWith("http://localhost:", ignoreCase = true) ||
                url.startsWith("http://localhost/", ignoreCase = true)

        fun compareSemver(a: String, b: String): Int {
            val pa = a.removePrefix("v").split("-", "+").first().split(".").map { it.toIntOrNull() ?: 0 }
            val pb = b.removePrefix("v").split("-", "+").first().split(".").map { it.toIntOrNull() ?: 0 }
            val maxLen = maxOf(pa.size, pb.size)
            for (i in 0 until maxLen) {
                val va = pa.getOrElse(i) { 0 }
                val vb = pb.getOrElse(i) { 0 }
                if (va != vb) return va.compareTo(vb)
            }
            return 0
        }

        fun isNewerRelease(remote: RemoteReleaseInfo, currentVersion: String, currentBuild: Long): Boolean =
            remote.build > currentBuild ||
                (remote.build == currentBuild && compareSemver(remote.version, currentVersion) > 0) ||
                (remote.build <= 0L && compareSemver(remote.version, currentVersion) > 0)

        fun parseVersionJson(
            body: String,
            owner: String = DEFAULT_OWNER,
            repo: String = DEFAULT_REPO,
            defaultAssetName: String = DEFAULT_ASSET_NAME,
            allowCleartextDownloadUrl: Boolean = false,
            isDriveMirror: Boolean = false,
            defaultDriveApkFileId: String = DEFAULT_DRIVE_APK_FILE_ID,
        ): RemoteReleaseInfo? {
            val cleaned = body.removePrefix("\uFEFF").trim()
            if (cleaned.isEmpty() || cleaned.startsWith("<")) return null

            val root = runCatching { json.parseToJsonElement(cleaned).jsonObject }.getOrNull() ?: return null
            val rawVersion = root.stringValue("version") ?: return null
            val version = rawVersion.removePrefix("v").trim()
            if (version.isEmpty()) return null

            val build = root.longValue("build") ?: root.longValue("versionCode") ?: 0L
            val releaseNotes = root.stringValue("releaseNotes")
                ?.trim()
                ?.ifBlank { null }
                ?: root.stringValue("notes")?.trim().orEmpty()

            val assetName = root.stringValue("apkAssetName")
                ?.trim()
                ?.ifBlank { null }
                ?: root.stringValue("apkAsset")?.trim()?.ifBlank { null }
                ?: defaultAssetName

            require(!assetName.contains(' ')) { "APK asset filename must not contain spaces: $assetName" }

            val sizeBytes = root.longValue("apkSizeBytes")?.takeIf { it > 0L }
            val sha256 = root.stringValue("sha256")
                ?.trim()
                ?.lowercase(Locale.US)
                ?.ifBlank { null }

            val resolvedDriveId = resolveDriveApkFileId(
                candidate = root.stringValue("driveApkFileId"),
                defaultId = defaultDriveApkFileId,
            )

            val overrideDownloadUrl = if (allowCleartextDownloadUrl) {
                root.stringValue("apkDownloadUrl")?.trim()?.ifBlank { null }
            } else {
                null
            }

            val githubApkUrl = githubTagDownloadUrl(owner, repo, version, assetName)
            val driveApkUrl = resolvedDriveId.takeIf { isValidDriveFileId(it) }
                ?.let { driveDirectDownloadUrl(it) }

            val downloadUrl: String
            val fallbackDownloadUrl: String?
            val source: String

            if (overrideDownloadUrl != null) {
                downloadUrl = overrideDownloadUrl
                fallbackDownloadUrl = null
                source = if (isDriveMirror) RemoteReleaseInfo.SOURCE_GDRIVE else RemoteReleaseInfo.SOURCE_GITHUB
            } else if (isDriveMirror) {
                if (driveApkUrl == null) return null
                downloadUrl = driveApkUrl
                fallbackDownloadUrl = githubApkUrl
                source = RemoteReleaseInfo.SOURCE_GDRIVE
            } else {
                downloadUrl = githubApkUrl
                fallbackDownloadUrl = driveApkUrl
                source = RemoteReleaseInfo.SOURCE_GITHUB
            }

            return RemoteReleaseInfo(
                version = version,
                build = build,
                releaseNotes = releaseNotes,
                apkAssetName = assetName,
                apkDownloadUrl = downloadUrl,
                fallbackDownloadUrl = fallbackDownloadUrl,
                apkSizeBytes = sizeBytes,
                sha256 = sha256,
                source = source,
            )
        }

        fun parseLatestReleaseApi(
            body: String,
            owner: String = DEFAULT_OWNER,
            repo: String = DEFAULT_REPO,
            defaultAssetName: String = DEFAULT_ASSET_NAME,
            defaultDriveApkFileId: String = DEFAULT_DRIVE_APK_FILE_ID,
        ): RemoteReleaseInfo? {
            val cleaned = body.removePrefix("\uFEFF").trim()
            if (cleaned.isEmpty() || cleaned.startsWith("<")) return null

            val root = runCatching { json.parseToJsonElement(cleaned).jsonObject }.getOrNull() ?: return null
            val tag = root.stringValue("tag_name")?.trim()?.ifBlank { null } ?: return null
            val version = tag.removePrefix("v").trim()
            if (version.isEmpty()) return null

            val notes = root.stringValue("body")?.trim().orEmpty()
            val assets = runCatching { root["assets"]?.jsonArray }.getOrNull() ?: return null

            val candidateAssets = assets.mapNotNull { element ->
                val obj = element as? JsonObject ?: return@mapNotNull null
                val name = obj.stringValue("name") ?: return@mapNotNull null
                if (!name.endsWith(".apk", ignoreCase = true) || name.contains(' ')) return@mapNotNull null
                name to obj.longValue("size")?.takeIf { it > 0L }
            }
            if (candidateAssets.isEmpty()) return null

            val chosen = candidateAssets.firstOrNull { it.first.equals(defaultAssetName, ignoreCase = true) }
                ?: candidateAssets.first()

            val driveFallbackUrl = defaultDriveApkFileId.takeIf { isValidDriveFileId(it) }
                ?.let { driveDirectDownloadUrl(it) }

            return RemoteReleaseInfo(
                version = version,
                build = 0L,
                releaseNotes = notes,
                apkAssetName = chosen.first,
                apkDownloadUrl = "https://github.com/$owner/$repo/releases/download/$tag/${chosen.first}",
                fallbackDownloadUrl = driveFallbackUrl,
                apkSizeBytes = chosen.second,
                sha256 = null,
                source = RemoteReleaseInfo.SOURCE_GITHUB,
            )
        }

        fun hasZipMagic(file: File): Boolean {
            if (!file.isFile || file.length() < 4) return false
            file.inputStream().use { input ->
                val header = ByteArray(4)
                if (input.read(header) != 4) return false
                return header[0] == 0x50.toByte() &&
                    header[1] == 0x4B.toByte() &&
                    header[2] == 0x03.toByte() &&
                    header[3] == 0x04.toByte()
            }
        }

        fun computeSha256(file: File): String {
            val digest = MessageDigest.getInstance("SHA-256")
            val buffer = ByteArray(16 * 1024)
            file.inputStream().use { input ->
                while (true) {
                    val read = input.read(buffer)
                    if (read == -1) break
                    digest.update(buffer, 0, read)
                }
            }
            return digest.digest().joinToString("") { "%02x".format(it) }
        }

        fun verifySha256(file: File, expectedSha256: String?): Boolean {
            val normalized = expectedSha256?.trim()?.lowercase(Locale.US)
            if (normalized.isNullOrEmpty()) return true
            return computeSha256(file) == normalized
        }

        fun defaultHttpClient(): OkHttpClient = OkHttpClient.Builder()
            .connectTimeout(15, TimeUnit.SECONDS)
            .readTimeout(60, TimeUnit.SECONDS)
            .followRedirects(true)
            .followSslRedirects(true)
            .build()

        private fun JsonObject.stringValue(key: String): String? =
            this[key]?.jsonPrimitive?.contentOrNull

        private fun JsonObject.longValue(key: String): Long? =
            this[key]?.jsonPrimitive?.longOrNull
    }
}
