package com.legalannotator.app.updater

import kotlinx.coroutines.test.runTest
import okhttp3.Interceptor
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Protocol
import okhttp3.Response
import okhttp3.ResponseBody.Companion.toResponseBody
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.ByteArrayOutputStream
import java.io.IOException
import java.security.MessageDigest
import java.util.zip.ZipEntry
import java.util.zip.ZipOutputStream

class AppUpdateCheckerTest {

    @get:Rule
    val tempFolder = TemporaryFolder()

    @Test
    fun checkForUpdate_driveWinsOverGithubWhenValid() = runTest {
        val requestedUrls = mutableListOf<String>()
        val client = fakeClient { url ->
            requestedUrls.add(url)
            when {
                url.contains("drive.usercontent.google.com") -> jsonResponse(
                    url,
                    200,
                    """
                    {
                      "version": "1.40.0",
                      "build": 118,
                      "releaseNotes": "Drive release notes",
                      "apkAssetName": "Legal-Annotator-arm64-v8a.apk",
                      "apkSizeBytes": 123456,
                      "sha256": "ABCDEF0123456789",
                      "driveApkFileId": "1Wy1kQgvdCF4Xm2lQ2DJ0xwoUHaMoyei3"
                    }
                    """.trimIndent(),
                )
                else -> jsonResponse(
                    url,
                    200,
                    """{"version":"1.39.5","build":118,"notes":"GitHub notes"}""",
                )
            }
        }

        val checker = AppUpdateChecker(httpClient = client)
        val result = checker.checkForUpdate("1.39.0", 117L).getOrThrow()

        assertTrue(result is UpdateCheckResult.UpdateAvailable)
        val release = (result as UpdateCheckResult.UpdateAvailable).release
        assertEquals(RemoteReleaseInfo.SOURCE_GDRIVE, release.source)
        assertEquals("1.40.0", release.version)
        assertEquals(118L, release.build)
        assertEquals("Drive release notes", release.releaseNotes)
        assertEquals(
            "https://drive.usercontent.google.com/download?id=1Wy1kQgvdCF4Xm2lQ2DJ0xwoUHaMoyei3&export=download&confirm=t",
            release.apkDownloadUrl,
        )
        assertEquals(
            "https://github.com/larxe1/Legal-Annotator-App/releases/download/v1.40.0/Legal-Annotator-arm64-v8a.apk",
            release.fallbackDownloadUrl,
        )
        assertEquals("abcdef0123456789", release.sha256)
        assertEquals(1, requestedUrls.size)
        assertTrue(requestedUrls.first().contains("id=${AppUpdateChecker.DEFAULT_DRIVE_VERSION_JSON_FILE_ID}"))
    }

    @Test
    fun checkForUpdate_fallsBackToGithubWhenDriveReturnsHtml() = runTest {
        val requestedUrls = mutableListOf<String>()
        val client = fakeClient { url ->
            requestedUrls.add(url)
            when {
                url.contains("drive.usercontent.google.com") -> htmlResponse(
                    url,
                    200,
                    "<!DOCTYPE html><html><body>Virus scan warning</body></html>",
                )
                url.contains("github.com/larxe1/Legal-Annotator-App/releases/latest/download/version.json") -> jsonResponse(
                    url,
                    200,
                    """
                    {
                      "version": "1.41.0",
                      "build": 119,
                      "notes": "Fallback notes from GitHub",
                      "apkAssetName": "Legal-Annotator-arm64-v8a.apk",
                      "driveApkFileId": "customDriveId_123"
                    }
                    """.trimIndent(),
                )
                else -> jsonResponse(url, 404, "{}")
            }
        }

        val checker = AppUpdateChecker(httpClient = client)
        val result = checker.checkForUpdate("1.39.0", 117L).getOrThrow()

        assertTrue(result is UpdateCheckResult.UpdateAvailable)
        val release = (result as UpdateCheckResult.UpdateAvailable).release
        assertEquals(RemoteReleaseInfo.SOURCE_GITHUB, release.source)
        assertEquals("1.41.0", release.version)
        assertEquals(119L, release.build)
        assertEquals("Fallback notes from GitHub", release.releaseNotes)
        assertEquals(
            "https://github.com/larxe1/Legal-Annotator-App/releases/download/v1.41.0/Legal-Annotator-arm64-v8a.apk",
            release.apkDownloadUrl,
        )
        assertEquals(
            "https://drive.usercontent.google.com/download?id=customDriveId_123&export=download&confirm=t",
            release.fallbackDownloadUrl,
        )
        assertEquals(2, requestedUrls.size)
    }

    @Test
    fun checkForUpdate_fallsBackToGithubApiWhenDriveAndCdnFail() = runTest {
        val client = fakeClient { url ->
            when {
                url.contains("drive.usercontent.google.com") -> throw IOException("Drive offline")
                url.contains("/releases/latest/download/version.json") -> jsonResponse(url, 404, "")
                url.contains("api.github.com/repos/larxe1/Legal-Annotator-App/releases/latest") -> jsonResponse(
                    url,
                    200,
                    """
                    {
                      "tag_name": "v1.42.0",
                      "body": "API release notes",
                      "assets": [
                        { "name": "Legal-Annotator.exe", "size": 30000000 },
                        { "name": "Legal-Annotator-arm64-v8a.apk", "size": 4500000 }
                      ]
                    }
                    """.trimIndent(),
                )
                else -> jsonResponse(url, 404, "")
            }
        }

        val checker = AppUpdateChecker(httpClient = client)
        val result = checker.checkForUpdate("1.39.0", 117L).getOrThrow()

        assertTrue(result is UpdateCheckResult.UpdateAvailable)
        val release = (result as UpdateCheckResult.UpdateAvailable).release
        assertEquals(RemoteReleaseInfo.SOURCE_GITHUB, release.source)
        assertEquals("1.42.0", release.version)
        assertEquals("API release notes", release.releaseNotes)
        assertEquals("Legal-Annotator-arm64-v8a.apk", release.apkAssetName)
        assertEquals(4500000L, release.apkSizeBytes)
        assertEquals(
            "https://github.com/larxe1/Legal-Annotator-App/releases/download/v1.42.0/Legal-Annotator-arm64-v8a.apk",
            release.apkDownloadUrl,
        )
        assertEquals(
            "https://drive.usercontent.google.com/download?id=${AppUpdateChecker.DEFAULT_DRIVE_APK_FILE_ID}&export=download&confirm=t",
            release.fallbackDownloadUrl,
        )
    }

    @Test
    fun parseVersionJson_handlesBomNotesReleaseNotesAndDriveIdValidation() {
        // BOM + notes fallback + invalid driveApkFileId falls back to default ID
        val bomPayload = "\uFEFF" + """
            {
              "version": "v1.40.0",
              "versionCode": 118,
              "notes": "Plain notes field",
              "driveApkFileId": "../evil?id=1"
            }
        """.trimIndent()
        val parsedInvalidId = AppUpdateChecker.parseVersionJson(
            body = bomPayload,
            isDriveMirror = true,
        )
        assertNotNull(parsedInvalidId)
        assertEquals("1.40.0", parsedInvalidId!!.version)
        assertEquals(118L, parsedInvalidId.build)
        assertEquals("Plain notes field", parsedInvalidId.releaseNotes)
        assertEquals(AppUpdateChecker.DEFAULT_ASSET_NAME, parsedInvalidId.apkAssetName)
        assertEquals(
            "https://drive.usercontent.google.com/download?id=${AppUpdateChecker.DEFAULT_DRIVE_APK_FILE_ID}&export=download&confirm=t",
            parsedInvalidId.apkDownloadUrl,
        )
        assertEquals(
            "https://github.com/larxe1/Legal-Annotator-App/releases/download/v1.40.0/Legal-Annotator-arm64-v8a.apk",
            parsedInvalidId.fallbackDownloadUrl,
        )

        // releaseNotes takes precedence over notes, and valid driveApkFileId is accepted
        val validPayload = """
            {
              "version": "1.40.1",
              "build": 119,
              "releaseNotes": "Preferred release notes",
              "notes": "Ignored fallback notes",
              "driveApkFileId": "Valid_Drive-Id_99"
            }
        """.trimIndent()
        val parsedValid = AppUpdateChecker.parseVersionJson(
            body = validPayload,
            isDriveMirror = false,
        )
        assertNotNull(parsedValid)
        assertEquals("Preferred release notes", parsedValid!!.releaseNotes)
        assertEquals(
            "https://github.com/larxe1/Legal-Annotator-App/releases/download/v1.40.1/Legal-Annotator-arm64-v8a.apk",
            parsedValid.apkDownloadUrl,
        )
        assertEquals(
            "https://drive.usercontent.google.com/download?id=Valid_Drive-Id_99&export=download&confirm=t",
            parsedValid.fallbackDownloadUrl,
        )

        // HTML rejected
        assertNull(AppUpdateChecker.parseVersionJson("<!DOCTYPE html><html></html>"))
        assertNull(AppUpdateChecker.parseVersionJson("   "))

        // Drive ID validator
        assertTrue(AppUpdateChecker.isValidDriveFileId("1Wy1kQgvdCF4Xm2lQ2DJ0xwoUHaMoyei3"))
        assertFalse(AppUpdateChecker.isValidDriveFileId(""))
        assertFalse(AppUpdateChecker.isValidDriveFileId("bad id"))
        assertFalse(AppUpdateChecker.isValidDriveFileId("../traversal"))
        assertFalse(AppUpdateChecker.isValidDriveFileId("abc&confirm=t"))
    }

    @Test
    fun downloadAndVerifyApk_verifiesZipMagicSha256AndFallsBackOnPrimaryFailure() = runTest {
        val validApkBytes = createMinimalZipBytes("classes.dex" to "legal-annotator-test".toByteArray())
        val validSha = sha256Hex(validApkBytes)
        val htmlBytes = "<!DOCTYPE html><html><body>Quota exceeded</body></html>".toByteArray()

        val requestedUrls = mutableListOf<String>()
        val client = fakeClient { url ->
            requestedUrls.add(url)
            when {
                url.contains("drive.usercontent.google.com") -> binaryResponse(url, 200, htmlBytes)
                url.contains("github.com") -> binaryResponse(url, 200, validApkBytes)
                else -> binaryResponse(url, 404, ByteArray(0))
            }
        }

        val checker = AppUpdateChecker(httpClient = client)
        val release = RemoteReleaseInfo(
            version = "1.40.0",
            build = 118L,
            releaseNotes = "Test",
            apkAssetName = AppUpdateChecker.DEFAULT_ASSET_NAME,
            apkDownloadUrl = AppUpdateChecker.driveDirectDownloadUrl(AppUpdateChecker.DEFAULT_DRIVE_APK_FILE_ID),
            fallbackDownloadUrl = AppUpdateChecker.githubTagDownloadUrl(version = "1.40.0"),
            apkSizeBytes = validApkBytes.size.toLong(),
            sha256 = validSha,
            source = RemoteReleaseInfo.SOURCE_GDRIVE,
        )

        val targetDir = tempFolder.newFolder("apk_updates_ok")
        val downloadResult = checker.downloadAndVerifyApk(release, targetDir) { _, _ -> }
        assertTrue("Expected fallback download to succeed", downloadResult.isSuccess)
        val file = downloadResult.getOrThrow()
        assertTrue(file.isFile)
        assertTrue(AppUpdateChecker.hasZipMagic(file))
        assertTrue(AppUpdateChecker.verifySha256(file, validSha))
        assertEquals(2, requestedUrls.size)

        // Bad SHA-256 must fail and clean up .part
        val badShaRelease = release.copy(
            apkDownloadUrl = AppUpdateChecker.githubTagDownloadUrl(version = "1.40.0"),
            fallbackDownloadUrl = null,
            sha256 = "0".repeat(64),
        )
        val badDir = tempFolder.newFolder("apk_updates_bad_sha")
        val badShaResult = checker.downloadAndVerifyApk(badShaRelease, badDir) { _, _ -> }
        assertTrue(badShaResult.isFailure)
        assertFalse(badDir.resolve("update.apk.part").exists())

        // Non-ZIP bytes must fail ZIP magic check
        val badZipRelease = release.copy(
            apkDownloadUrl = AppUpdateChecker.driveDirectDownloadUrl(AppUpdateChecker.DEFAULT_DRIVE_APK_FILE_ID),
            fallbackDownloadUrl = null,
            apkSizeBytes = htmlBytes.size.toLong(),
            sha256 = sha256Hex(htmlBytes),
        )
        val badZipDir = tempFolder.newFolder("apk_updates_bad_zip")
        val badZipResult = checker.downloadAndVerifyApk(badZipRelease, badZipDir) { _, _ -> }
        assertTrue(badZipResult.isFailure)
        assertFalse(badZipDir.resolve("update.apk.part").exists())
    }

    private fun fakeClient(handler: (url: String) -> Response): OkHttpClient =
        OkHttpClient.Builder()
            .addInterceptor(
                Interceptor { chain ->
                    handler(chain.request().url.toString())
                },
            )
            .build()

    private fun jsonResponse(url: String, code: Int, body: String): Response =
        Response.Builder()
            .request(okhttp3.Request.Builder().url(url).build())
            .protocol(Protocol.HTTP_1_1)
            .code(code)
            .message(if (code == 200) "OK" else "ERR")
            .body(body.toResponseBody("application/json".toMediaType()))
            .build()

    private fun htmlResponse(url: String, code: Int, body: String): Response =
        Response.Builder()
            .request(okhttp3.Request.Builder().url(url).build())
            .protocol(Protocol.HTTP_1_1)
            .code(code)
            .message("OK")
            .body(body.toResponseBody("text/html".toMediaType()))
            .build()

    private fun binaryResponse(url: String, code: Int, bytes: ByteArray): Response =
        Response.Builder()
            .request(okhttp3.Request.Builder().url(url).build())
            .protocol(Protocol.HTTP_1_1)
            .code(code)
            .message(if (code == 200) "OK" else "ERR")
            .body(bytes.toResponseBody("application/vnd.android.package-archive".toMediaType()))
            .build()

    private fun createMinimalZipBytes(vararg entries: Pair<String, ByteArray>): ByteArray {
        val baos = ByteArrayOutputStream()
        ZipOutputStream(baos).use { zos ->
            for ((name, content) in entries) {
                zos.putNextEntry(ZipEntry(name))
                zos.write(content)
                zos.closeEntry()
            }
        }
        return baos.toByteArray()
    }

    private fun sha256Hex(bytes: ByteArray): String =
        MessageDigest.getInstance("SHA-256").digest(bytes)
            .joinToString("") { "%02x".format(it) }
}
