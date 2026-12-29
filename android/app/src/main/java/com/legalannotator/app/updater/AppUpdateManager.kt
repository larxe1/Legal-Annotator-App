package com.legalannotator.app.updater

import android.app.Activity
import android.app.Application
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageInfo
import android.content.pm.PackageInstaller
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.provider.Settings
import androidx.core.content.FileProvider
import com.legalannotator.app.BuildConfig
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.io.File
import java.io.FileInputStream
import java.lang.ref.WeakReference
import java.security.MessageDigest

class AppUpdateManager private constructor(private val appContext: Context) {

    private val checker = AppUpdateChecker(allowDebugCleartext = BuildConfig.DEBUG)
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private val _state = MutableStateFlow<AppUpdateState>(AppUpdateState.Idle)
    val state: StateFlow<AppUpdateState> = _state.asStateFlow()

    private val updatesDir: File = File(appContext.cacheDir, "apk_updates")
    private var foregroundActivityRef: WeakReference<Activity>? = null
    private var checkJob: Job? = null
    private var downloadJob: Job? = null
    private var pendingRelease: RemoteReleaseInfo? = null
    private var pendingApkFile: File? = null
    private var pendingConfirmIntent: Intent? = null
    private var waitingForUnknownSourcesPermission = false
    private var lifecycleRegistered = false

    fun registerLifecycleCallbacks(application: Application) {
        if (lifecycleRegistered) return
        lifecycleRegistered = true

        application.registerActivityLifecycleCallbacks(object : Application.ActivityLifecycleCallbacks {
            override fun onActivityResumed(activity: Activity) {
                foregroundActivityRef = WeakReference(activity)
                onHostActivityResumed(activity)
            }

            override fun onActivityPaused(activity: Activity) {
                if (foregroundActivityRef?.get() === activity) {
                    foregroundActivityRef = null
                }
            }

            override fun onActivityCreated(activity: Activity, savedInstanceState: Bundle?) {}
            override fun onActivityStarted(activity: Activity) {}
            override fun onActivityStopped(activity: Activity) {}
            override fun onActivitySaveInstanceState(activity: Activity, outState: Bundle) {}
            override fun onActivityDestroyed(activity: Activity) {}
        })
    }

    private fun onHostActivityResumed(activity: Activity) {
        val apkFile = pendingApkFile
        val release = pendingRelease
        if (waitingForUnknownSourcesPermission && apkFile != null && apkFile.exists() && release != null) {
            if (appContext.packageManager.canRequestPackageInstalls()) {
                waitingForUnknownSourcesPermission = false
                startPackageInstallerSession(release, apkFile)
            }
            return
        }

        val confirm = pendingConfirmIntent
        if (confirm != null && _state.value is AppUpdateState.UserConfirmationRequired) {
            pendingConfirmIntent = null
            launchConfirmIntent(activity, confirm)
        }
    }

    fun getCurrentVersionInfo(): Pair<String, Long> {
        val info = getPackageInfoCompat(appContext.packageName, 0)
        val versionName = info.versionName ?: BuildConfig.VERSION_NAME
        val versionCode = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            info.longVersionCode
        } else {
            @Suppress("DEPRECATION")
            info.versionCode.toLong()
        }
        return versionName to versionCode
    }

    fun checkForUpdate(autoStartDownload: Boolean = false) {
        if (downloadJob?.isActive == true) return
        checkJob?.cancel()

        val (currentVersion, currentBuild) = getCurrentVersionInfo()
        val debugManifestUrlOverride = if (BuildConfig.DEBUG) {
            runCatching {
                File(appContext.cacheDir, DEBUG_MANIFEST_OVERRIDE_FILE)
                    .takeIf { it.isFile }
                    ?.readText(Charsets.UTF_8)
                    ?.trim()
                    ?.takeIf { it.isNotEmpty() }
            }.getOrNull()
        } else {
            null
        }

        _state.value = AppUpdateState.Checking
        checkJob = scope.launch {
            checker.checkForUpdate(
                currentVersion = currentVersion,
                currentBuild = currentBuild,
                versionJsonUrlOverride = debugManifestUrlOverride,
            )
                .onSuccess { checkResult ->
                    when (checkResult) {
                        is UpdateCheckResult.UpdateAvailable -> {
                            pendingRelease = checkResult.release
                            _state.value = AppUpdateState.Available(checkResult.release)
                            if (autoStartDownload && BuildConfig.DEBUG) {
                                startUpdate(checkResult.release)
                            }
                        }
                        is UpdateCheckResult.UpToDate -> {
                            _state.value = AppUpdateState.UpToDate(
                                currentVersion = currentVersion,
                                currentBuild = currentBuild,
                                source = checkResult.source,
                            )
                        }
                        UpdateCheckResult.NoPublishedRelease -> {
                            _state.value = AppUpdateState.UpToDate(
                                currentVersion = currentVersion,
                                currentBuild = currentBuild,
                                source = null,
                            )
                        }
                    }
                }
                .onFailure { err ->
                    _state.value = AppUpdateState.Error(
                        message = err.message ?: "Update check failed.",
                        retryable = true,
                    )
                }
        }
    }

    fun startUpdate(release: RemoteReleaseInfo) {
        downloadJob?.cancel()
        pendingRelease = release
        pendingConfirmIntent = null
        waitingForUnknownSourcesPermission = false
        _state.value = AppUpdateState.Downloading(release, 0L, release.apkSizeBytes ?: -1L)

        downloadJob = scope.launch {
            val result = checker.downloadAndVerifyApk(release, updatesDir) { done, total ->
                _state.value = AppUpdateState.Downloading(release, done, total)
            }
            val apkFile = result.getOrElse { err ->
                _state.value = AppUpdateState.Error(
                    message = err.message ?: "Download failed.",
                    retryable = true,
                    release = release,
                )
                return@launch
            }

            _state.value = AppUpdateState.Verifying(release)
            val validationError = withContext(Dispatchers.IO) { validateArchive(apkFile, release) }
            if (validationError != null) {
                if (!validationError.uninstallRequired) apkFile.delete()
                _state.value = validationError
                return@launch
            }

            pendingApkFile = apkFile
            beginInstallOrRequestPermission(release, apkFile)
        }
    }

    fun cancelDownload() {
        downloadJob?.cancel()
        downloadJob = null
        waitingForUnknownSourcesPermission = false
        val release = pendingRelease
        _state.value = if (release != null) {
            AppUpdateState.Available(release)
        } else {
            AppUpdateState.Idle
        }
    }

    fun retryCachedInstall() {
        val release = pendingRelease ?: return
        val apkFile = pendingApkFile
        if (apkFile == null || !apkFile.exists()) {
            startUpdate(release)
            return
        }
        beginInstallOrRequestPermission(release, apkFile)
    }

    fun confirmPendingInstall() {
        val confirm = pendingConfirmIntent
        val activity = foregroundActivityRef?.get()
        if (confirm != null && activity != null && !activity.isFinishing && !activity.isDestroyed) {
            pendingConfirmIntent = null
            launchConfirmIntent(activity, confirm)
            return
        }
        val apkFile = pendingApkFile ?: return
        if (apkFile.exists()) openFileProviderFallback(apkFile)
    }

    fun openFileProviderFallback(apkFile: File? = pendingApkFile) {
        val target = apkFile ?: return
        if (!target.exists()) return
        val authority = "${appContext.packageName}.apkupdater.fileprovider"
        val apkUri = FileProvider.getUriForFile(appContext, authority, target)
        val intent = Intent(Intent.ACTION_VIEW).apply {
            setDataAndType(apkUri, "application/vnd.android.package-archive")
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
            if (foregroundActivityRef?.get() == null) {
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            }
        }
        val host = foregroundActivityRef?.get()
        if (host != null && !host.isFinishing && !host.isDestroyed) {
            host.startActivity(intent)
        } else {
            appContext.startActivity(intent)
        }
    }

    private fun beginInstallOrRequestPermission(release: RemoteReleaseInfo, apkFile: File) {
        if (!appContext.packageManager.canRequestPackageInstalls()) {
            waitingForUnknownSourcesPermission = true
            _state.value = AppUpdateState.PermissionRequired(release, apkFile.absolutePath)
            val intent = Intent(
                Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                Uri.parse("package:${appContext.packageName}"),
            )
            val host = foregroundActivityRef?.get()
            if (host != null && !host.isFinishing && !host.isDestroyed) {
                host.startActivity(intent)
            } else {
                intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                appContext.startActivity(intent)
            }
            return
        }
        startPackageInstallerSession(release, apkFile)
    }

    private fun startPackageInstallerSession(release: RemoteReleaseInfo, apkFile: File) {
        _state.value = AppUpdateState.Installing(release)
        scope.launch(Dispatchers.IO) {
            val installer = appContext.packageManager.packageInstaller
            if (installer.mySessions.size > 3) {
                installer.mySessions.forEach { info ->
                    runCatching { installer.abandonSession(info.sessionId) }
                }
            }

            var sessionId = -1
            try {
                val params = PackageInstaller.SessionParams(PackageInstaller.SessionParams.MODE_FULL_INSTALL).apply {
                    setAppPackageName(appContext.packageName)
                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                        setRequireUserAction(PackageInstaller.SessionParams.USER_ACTION_NOT_REQUIRED)
                    }
                }
                sessionId = installer.createSession(params)
                installer.openSession(sessionId).use { session ->
                    session.openWrite("base.apk", 0, apkFile.length()).use { out ->
                        FileInputStream(apkFile).use { input ->
                            input.copyTo(out, bufferSize = 16 * 1024)
                        }
                        session.fsync(out)
                    }

                    val statusIntent = Intent(appContext, ApkUpdateStatusReceiver::class.java).apply {
                        action = actionInstallStatus(appContext)
                        setPackage(appContext.packageName)
                    }
                    val flags = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                        PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_MUTABLE
                    } else {
                        PendingIntent.FLAG_UPDATE_CURRENT
                    }
                    val pendingIntent = PendingIntent.getBroadcast(
                        appContext,
                        sessionId,
                        statusIntent,
                        flags,
                    )
                    session.commit(pendingIntent.intentSender)
                }
            } catch (e: Exception) {
                if (sessionId != -1) runCatching { installer.abandonSession(sessionId) }
                _state.value = AppUpdateState.Error(
                    message = e.message ?: "Failed to start installer session.",
                    retryable = true,
                    apkPath = apkFile.absolutePath,
                    release = release,
                )
            }
        }
    }

    internal fun handleInstallStatus(
        status: Int,
        statusMessage: String?,
        confirmIntent: Intent?,
    ) {
        val release = pendingRelease
        val apkFile = pendingApkFile

        when (status) {
            PackageInstaller.STATUS_PENDING_USER_ACTION -> {
                if (release == null || apkFile == null) return
                val host = foregroundActivityRef?.get()
                if (confirmIntent != null && host != null && !host.isFinishing && !host.isDestroyed) {
                    launchConfirmIntent(host, confirmIntent)
                } else {
                    pendingConfirmIntent = confirmIntent
                    _state.value = AppUpdateState.UserConfirmationRequired(
                        release = release,
                        apkPath = apkFile.absolutePath,
                        confirmIntent = confirmIntent,
                    )
                }
            }
            PackageInstaller.STATUS_SUCCESS -> {
                pendingConfirmIntent = null
                pendingApkFile?.delete()
                pendingApkFile = null
                val (v, b) = getCurrentVersionInfo()
                _state.value = AppUpdateState.UpToDate(v, b, release?.source)
            }
            PackageInstaller.STATUS_FAILURE_ABORTED -> {
                _state.value = AppUpdateState.Error(
                    message = "Install canceled. Tap Retry to resume using the downloaded APK.",
                    retryable = true,
                    apkPath = apkFile?.absolutePath,
                    release = release,
                )
            }
            PackageInstaller.STATUS_FAILURE_CONFLICT -> {
                _state.value = AppUpdateState.Error(
                    message = "Signing certificate mismatch. Uninstall this app once, then install the latest release APK so future updates work in-place.",
                    retryable = false,
                    uninstallRequired = true,
                    apkPath = apkFile?.absolutePath,
                    release = release,
                )
            }
            else -> {
                _state.value = AppUpdateState.Error(
                    message = statusMessage?.ifBlank { null } ?: "Install failed (code $status).",
                    retryable = true,
                    apkPath = apkFile?.absolutePath,
                    release = release,
                )
            }
        }
    }

    private fun launchConfirmIntent(activity: Activity, confirmIntent: Intent) {
        runCatching {
            activity.startActivity(confirmIntent)
        }.onFailure {
            val release = pendingRelease ?: return
            val apkFile = pendingApkFile ?: return
            pendingConfirmIntent = confirmIntent
            _state.value = AppUpdateState.UserConfirmationRequired(release, apkFile.absolutePath, confirmIntent)
        }
    }

    private fun validateArchive(apkFile: File, release: RemoteReleaseInfo): AppUpdateState.Error? {
        val archiveInfo = getArchiveInfoCompat(apkFile.absolutePath)
            ?: return AppUpdateState.Error("Could not parse downloaded APK.", release = release)
        if (archiveInfo.packageName != appContext.packageName) {
            return AppUpdateState.Error("Package mismatch (${archiveInfo.packageName}).", release = release)
        }

        val (_, currentBuild) = getCurrentVersionInfo()
        val archiveBuild = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            archiveInfo.longVersionCode
        } else {
            @Suppress("DEPRECATION")
            archiveInfo.versionCode.toLong()
        }
        if (archiveBuild < currentBuild) {
            return AppUpdateState.Error(
                "Downloaded APK (build $archiveBuild) is older than installed (build $currentBuild).",
                release = release,
            )
        }

        val installedCerts = getSigningCertSha256Set(getPackageInfoCompat(appContext.packageName, certFlags()))
        val archiveCerts = getSigningCertSha256Set(archiveInfo)
        if (installedCerts.isNotEmpty() && archiveCerts.isNotEmpty() && installedCerts != archiveCerts) {
            return AppUpdateState.Error(
                message = "Signing certificate mismatch. Uninstall this app once, then install the new release APK.",
                retryable = false,
                uninstallRequired = true,
                apkPath = apkFile.absolutePath,
                release = release,
            )
        }
        return null
    }

    private fun certFlags(): Int = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
        PackageManager.GET_SIGNING_CERTIFICATES
    } else {
        @Suppress("DEPRECATION")
        PackageManager.GET_SIGNATURES
    }

    private fun getPackageInfoCompat(pkg: String, flags: Int): PackageInfo =
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            appContext.packageManager.getPackageInfo(pkg, PackageManager.PackageInfoFlags.of(flags.toLong()))
        } else {
            @Suppress("DEPRECATION")
            appContext.packageManager.getPackageInfo(pkg, flags)
        }

    private fun getArchiveInfoCompat(path: String): PackageInfo? =
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            appContext.packageManager.getPackageArchiveInfo(
                path,
                PackageManager.PackageInfoFlags.of(certFlags().toLong()),
            )
        } else {
            @Suppress("DEPRECATION")
            appContext.packageManager.getPackageArchiveInfo(path, certFlags())
        }

    private fun getSigningCertSha256Set(info: PackageInfo): Set<String> {
        val signatures = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            val signingInfo = info.signingInfo ?: return emptySet()
            if (signingInfo.hasMultipleSigners()) {
                signingInfo.apkContentsSigners
            } else {
                signingInfo.signingCertificateHistory
            }
        } else {
            @Suppress("DEPRECATION")
            info.signatures
        } ?: return emptySet()

        return signatures.map { sig ->
            MessageDigest.getInstance("SHA-256").digest(sig.toByteArray())
                .joinToString("") { "%02x".format(it) }
        }.toSet()
    }

    companion object {
        const val DEBUG_MANIFEST_OVERRIDE_FILE = "debug_update_manifest_url.txt"

        @Volatile
        private var instance: AppUpdateManager? = null

        fun actionInstallStatus(context: Context): String =
            "${context.packageName}.action.APK_INSTALL_STATUS"

        fun getInstance(context: Context): AppUpdateManager =
            instance ?: synchronized(this) {
                instance ?: AppUpdateManager(context.applicationContext).also { instance = it }
            }
    }
}
