package com.legalannotator.app.updater

import android.webkit.JavascriptInterface
import android.webkit.WebView
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.launch
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.longOrNull
import kotlinx.serialization.json.put

class AndroidUpdaterBridge(
    private val webView: WebView,
    private val manager: AppUpdateManager,
) {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private val json = Json { ignoreUnknownKeys = true }
    private var lastProgressEmitTimeMs = 0L
    private var lastProgressPercent = -1

    init {
        scope.launch {
            manager.state.collectLatest { state ->
                if (state is AppUpdateState.Downloading) {
                    val now = System.currentTimeMillis()
                    val pct = computeProgress(state.bytesDownloaded, state.totalBytes)
                    val isFinal = state.totalBytes > 0L && state.bytesDownloaded >= state.totalBytes
                    if (!isFinal && pct == lastProgressPercent && (now - lastProgressEmitTimeMs) < 150L) {
                        return@collectLatest
                    }
                    lastProgressEmitTimeMs = now
                    lastProgressPercent = pct
                } else {
                    lastProgressEmitTimeMs = 0L
                    lastProgressPercent = -1
                }
                emitState(state)
            }
        }
    }

    fun emitCurrentState() {
        emitState(manager.state.value)
    }

    fun destroy() {
        scope.cancel()
    }

    private fun emitState(state: AppUpdateState) {
        val payload = encodeState(state)
        webView.post {
            webView.evaluateJavascript(
                "window.dispatchEvent(new CustomEvent('android-update-state', { detail: $payload }));",
                null,
            )
        }
    }

    @JavascriptInterface
    fun getCurrentVersion(): String {
        val (version, build) = manager.getCurrentVersionInfo()
        return buildJsonObject {
            put("version", version)
            put("build", build)
        }.toString()
    }

    @JavascriptInterface
    fun checkForUpdate() {
        scope.launch { manager.checkForUpdate() }
    }

    @JavascriptInterface
    fun startUpdate(releaseJson: String) {
        val release = runCatching { decodeRelease(releaseJson) }.getOrNull() ?: return
        scope.launch { manager.startUpdate(release) }
    }

    @JavascriptInterface
    fun cancelDownload() {
        scope.launch { manager.cancelDownload() }
    }

    @JavascriptInterface
    fun retryCachedInstall() {
        scope.launch { manager.retryCachedInstall() }
    }

    @JavascriptInterface
    fun confirmPendingInstall() {
        scope.launch { manager.confirmPendingInstall() }
    }

    @JavascriptInterface
    fun openFallbackInstaller() {
        scope.launch { manager.openFileProviderFallback() }
    }

    private fun computeProgress(downloaded: Long, total: Long): Int {
        if (total <= 0L) return -1
        return ((downloaded * 100L) / total).toInt().coerceIn(0, 100)
    }

    private fun encodeState(state: AppUpdateState): String = buildJsonObject {
        when (state) {
            is AppUpdateState.Idle -> {
                put("status", "idle")
            }
            is AppUpdateState.Checking -> {
                put("status", "checking")
            }
            is AppUpdateState.UpToDate -> {
                put("status", "up_to_date")
                put("version", state.currentVersion)
                put("build", state.currentBuild)
                state.source?.let { put("source", it) }
            }
            is AppUpdateState.Available -> {
                put("status", "available")
                putReleaseFields(state.release)
            }
            is AppUpdateState.Downloading -> {
                put("status", "downloading")
                putReleaseFields(state.release)
                put("bytesDownloaded", state.bytesDownloaded)
                put("totalBytes", state.totalBytes)
                val pct = computeProgress(state.bytesDownloaded, state.totalBytes)
                if (pct >= 0) put("progress", pct)
            }
            is AppUpdateState.Verifying -> {
                put("status", "verifying")
                putReleaseFields(state.release)
            }
            is AppUpdateState.PermissionRequired -> {
                put("status", "permission_required")
                putReleaseFields(state.release)
            }
            is AppUpdateState.Installing -> {
                put("status", "installing")
                putReleaseFields(state.release)
            }
            is AppUpdateState.UserConfirmationRequired -> {
                put("status", "confirm_required")
                putReleaseFields(state.release)
            }
            is AppUpdateState.Error -> {
                put("status", "error")
                put("message", state.message)
                put("retryable", state.retryable)
                put("uninstallRequired", state.uninstallRequired)
                state.release?.let { putReleaseFields(it) }
            }
        }
    }.toString()

    private fun kotlinx.serialization.json.JsonObjectBuilder.putReleaseFields(release: RemoteReleaseInfo) {
        put("source", release.source)
        put("version", release.version)
        put("build", release.build)
        put("notes", release.releaseNotes)
        put("releaseJson", encodeRelease(release))
    }

    private fun encodeRelease(release: RemoteReleaseInfo): String = buildJsonObject {
        put("version", release.version)
        put("build", release.build)
        put("releaseNotes", release.releaseNotes)
        put("apkAssetName", release.apkAssetName)
        put("apkDownloadUrl", release.apkDownloadUrl)
        release.fallbackDownloadUrl?.let { put("fallbackDownloadUrl", it) }
        release.apkSizeBytes?.let { put("apkSizeBytes", it) }
        release.sha256?.let { put("sha256", it) }
        put("source", release.source)
    }.toString()

    private fun decodeRelease(releaseJson: String): RemoteReleaseInfo {
        val obj: JsonObject = json.parseToJsonElement(releaseJson).jsonObject
        return RemoteReleaseInfo(
            version = obj["version"]?.jsonPrimitive?.contentOrNull?.trim().orEmpty(),
            build = obj["build"]?.jsonPrimitive?.longOrNull ?: 0L,
            releaseNotes = obj["releaseNotes"]?.jsonPrimitive?.contentOrNull
                ?: obj["notes"]?.jsonPrimitive?.contentOrNull
                ?: "",
            apkAssetName = obj["apkAssetName"]?.jsonPrimitive?.contentOrNull
                ?: AppUpdateChecker.DEFAULT_ASSET_NAME,
            apkDownloadUrl = obj["apkDownloadUrl"]?.jsonPrimitive?.contentOrNull.orEmpty(),
            fallbackDownloadUrl = obj["fallbackDownloadUrl"]?.jsonPrimitive?.contentOrNull?.ifBlank { null },
            apkSizeBytes = obj["apkSizeBytes"]?.jsonPrimitive?.longOrNull?.takeIf { it > 0L },
            sha256 = obj["sha256"]?.jsonPrimitive?.contentOrNull?.ifBlank { null },
            source = obj["source"]?.jsonPrimitive?.contentOrNull?.ifBlank { null }
                ?: RemoteReleaseInfo.SOURCE_GDRIVE,
        )
    }
}
