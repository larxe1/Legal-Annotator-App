package com.legalannotator.app.updater

import android.content.Intent

data class RemoteReleaseInfo(
    val version: String,
    val build: Long,
    val releaseNotes: String,
    val apkAssetName: String,
    val apkDownloadUrl: String,
    val fallbackDownloadUrl: String? = null,
    val apkSizeBytes: Long? = null,
    val sha256: String? = null,
    val source: String = SOURCE_GDRIVE,
) {
    companion object {
        const val SOURCE_GDRIVE = "gdrive"
        const val SOURCE_GITHUB = "github"
    }
}

sealed interface UpdateCheckResult {
    data class UpdateAvailable(val release: RemoteReleaseInfo) : UpdateCheckResult
    data class UpToDate(val source: String? = null) : UpdateCheckResult
    data object NoPublishedRelease : UpdateCheckResult
}

sealed interface AppUpdateState {
    data object Idle : AppUpdateState
    data object Checking : AppUpdateState
    data class UpToDate(
        val currentVersion: String,
        val currentBuild: Long,
        val source: String? = null,
    ) : AppUpdateState

    data class Available(val release: RemoteReleaseInfo) : AppUpdateState
    data class Downloading(
        val release: RemoteReleaseInfo,
        val bytesDownloaded: Long,
        val totalBytes: Long,
    ) : AppUpdateState

    data class Verifying(val release: RemoteReleaseInfo) : AppUpdateState
    data class PermissionRequired(
        val release: RemoteReleaseInfo,
        val apkPath: String,
    ) : AppUpdateState

    data class Installing(val release: RemoteReleaseInfo) : AppUpdateState
    data class UserConfirmationRequired(
        val release: RemoteReleaseInfo,
        val apkPath: String,
        val confirmIntent: Intent?,
    ) : AppUpdateState

    data class Error(
        val message: String,
        val retryable: Boolean = true,
        val uninstallRequired: Boolean = false,
        val apkPath: String? = null,
        val release: RemoteReleaseInfo? = null,
    ) : AppUpdateState
}
