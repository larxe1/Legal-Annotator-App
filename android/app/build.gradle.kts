import org.gradle.api.DefaultTask
import org.gradle.api.file.DirectoryProperty
import org.gradle.api.file.RegularFileProperty
import org.gradle.api.tasks.InputDirectory
import org.gradle.api.tasks.InputFile
import org.gradle.api.tasks.OutputDirectory
import org.gradle.api.tasks.PathSensitive
import org.gradle.api.tasks.PathSensitivity
import org.gradle.api.tasks.TaskAction
import org.jetbrains.kotlin.gradle.dsl.JvmTarget
import java.io.File
import java.io.FileInputStream
import java.util.Properties

plugins {
    alias(libs.plugins.android.application)
}

val appVersionCode = (project.findProperty("testVersionCodeOverride") as String?)?.toIntOrNull() ?: 117
val appVersionName = (project.findProperty("testVersionNameOverride") as String?)?.takeIf { it.isNotBlank() } ?: "1.39.0"

val keystorePropertiesFile = rootProject.file("keystore.properties")
val envKeystorePath = System.getenv("ANDROID_KEYSTORE_PATH")?.trim().orEmpty()
val envKeystorePassword = System.getenv("ANDROID_KEYSTORE_PASSWORD")?.trim().orEmpty()
val envKeyAlias = System.getenv("ANDROID_KEY_ALIAS")?.trim().orEmpty()
val envKeyPassword = System.getenv("ANDROID_KEY_PASSWORD")?.trim().orEmpty()

val hasEnvReleaseSigning = envKeystorePath.isNotEmpty() &&
    envKeystorePassword.isNotEmpty() &&
    envKeyAlias.isNotEmpty() &&
    envKeyPassword.isNotEmpty()

val localKeystoreProps = Properties().apply {
    if (keystorePropertiesFile.isFile) {
        FileInputStream(keystorePropertiesFile).use { load(it) }
    }
}
val localStoreFilePath = localKeystoreProps.getProperty("storeFile")?.trim().orEmpty()
val localStorePassword = localKeystoreProps.getProperty("storePassword")?.trim().orEmpty()
val localKeyAlias = localKeystoreProps.getProperty("keyAlias")?.trim().orEmpty()
val localKeyPassword = localKeystoreProps.getProperty("keyPassword")?.trim().orEmpty()

val hasLocalReleaseSigning = localStoreFilePath.isNotEmpty() &&
    localStorePassword.isNotEmpty() &&
    localKeyAlias.isNotEmpty() &&
    localKeyPassword.isNotEmpty()

abstract class GenerateAndroidWebAssetsTask : DefaultTask() {
    @get:InputDirectory
    @get:PathSensitive(PathSensitivity.RELATIVE)
    abstract val uiSourceDir: DirectoryProperty

    @get:InputFile
    @get:PathSensitive(PathSensitivity.RELATIVE)
    abstract val bridgeJsFile: RegularFileProperty

    @get:OutputDirectory
    abstract val outputDir: DirectoryProperty

    @TaskAction
    fun generate() {
        val outRoot = outputDir.get().asFile
        val wwwDir = File(outRoot, "www")
        if (wwwDir.exists()) {
            wwwDir.deleteRecursively()
        }
        wwwDir.mkdirs()

        val uiRoot = uiSourceDir.get().asFile
        uiRoot.walkTopDown()
            .onEnter { dir ->
                dir.name != ".git"
            }
            .forEach { src ->
                if (src == uiRoot) return@forEach
                val rel = src.relativeTo(uiRoot).invariantSeparatorsPath
                if (rel == "src/desktop-bridge.js" || rel.endsWith(".bak") || rel.startsWith(".git/")) {
                    return@forEach
                }
                val dst = File(wwwDir, rel)
                if (src.isDirectory) {
                    dst.mkdirs()
                } else {
                    dst.parentFile?.mkdirs()
                    src.copyTo(dst, overwrite = true)
                }
            }

        val targetBridge = File(wwwDir, "android-bridge.js")
        bridgeJsFile.get().asFile.copyTo(targetBridge, overwrite = true)

        val indexFile = File(wwwDir, "index.html")
        if (!indexFile.isFile) {
            throw IllegalStateException("Expected index.html in ${uiRoot.absolutePath}")
        }

        var html = indexFile.readText(Charsets.UTF_8)

        // Disable and unregister PWA service worker inside Android WebView
        val swRegex = Regex(
            """if\s*\(\s*'serviceWorker'\s+in\s+navigator\s*\)\s*\{[\s\S]*?navigator\.serviceWorker\.register\([^)]*\)[\s\S]*?\}\s*\)\s*;\s*\}""",
            setOf(RegexOption.MULTILINE),
        )
        val swReplacement = """if ('serviceWorker' in navigator) {
    navigator.serviceWorker.getRegistrations().then(regs => regs.forEach(r => r.unregister())).catch(() => {});
  }"""
        html = if (swRegex.containsMatchIn(html)) {
            swRegex.replace(html, Regex.escapeReplacement(swReplacement))
        } else {
            html.replace(
                "navigator.serviceWorker.register('./sw.js')",
                "Promise.resolve({ scope: 'disabled-android' })",
            )
        }

        // Point PDF.js workerSrc to bundled local vendor worker if present
        val localPdfWorker = File(wwwDir, "vendor/pdf.worker.min.js")
        if (localPdfWorker.isFile) {
            val workerRegex = Regex("""pdfjsLib\.GlobalWorkerOptions\.workerSrc\s*=\s*['"][^'"]+['"]\s*;""")
            html = workerRegex.replace(
                html,
                Regex.escapeReplacement("pdfjsLib.GlobalWorkerOptions.workerSrc = './vendor/pdf.worker.min.js';"),
            )
        }

        // Inject android-bridge.js before </body>
        if (!html.contains("./android-bridge.js")) {
            val bridgeTag = "\n<script src=\"./android-bridge.js\"></script>\n</body>"
            html = html.replace("</body>", bridgeTag)
        }

        indexFile.writeText(html, Charsets.UTF_8)
    }
}

val generatedWebAssetsDir = layout.buildDirectory.dir("generated/webAssets")

val generateAndroidWebAssets = tasks.register<GenerateAndroidWebAssetsTask>("generateAndroidWebAssets") {
    uiSourceDir.set(rootProject.layout.projectDirectory.dir("../ui"))
    bridgeJsFile.set(layout.projectDirectory.file("src/main/web/android-bridge.js"))
    outputDir.set(generatedWebAssetsDir)
}

android {
    namespace = "com.legalannotator.app"
    compileSdk = 35

    defaultConfig {
        applicationId = "com.legalannotator.app"
        minSdk = 26
        targetSdk = 35
        versionCode = appVersionCode
        versionName = appVersionName
    }

    signingConfigs {
        if (hasEnvReleaseSigning) {
            create("release") {
                storeFile = file(envKeystorePath)
                storePassword = envKeystorePassword
                keyAlias = envKeyAlias
                keyPassword = envKeyPassword
            }
        } else if (hasLocalReleaseSigning) {
            create("release") {
                storeFile = file(localStoreFilePath)
                storePassword = localStorePassword
                keyAlias = localKeyAlias
                keyPassword = localKeyPassword
            }
        }
    }

    buildTypes {
        getByName("debug") {
            isMinifyEnabled = false
        }
        getByName("release") {
            isMinifyEnabled = false
            isShrinkResources = false
            signingConfig = signingConfigs.findByName("release")
            proguardFiles(
                getDefaultProguardFile("proguard-android-optimize.txt"),
                "proguard-rules.pro",
            )
        }
    }

    sourceSets {
        getByName("main") {
            assets.directories.add(generatedWebAssetsDir.get().asFile.absolutePath)
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    buildFeatures {
        buildConfig = true
    }

    testOptions {
        unitTests.isReturnDefaultValues = true
    }

    lint {
        abortOnError = false
    }
}

kotlin {
    compilerOptions {
        jvmTarget.set(JvmTarget.JVM_17)
    }
}

androidComponents {
    onVariants { variant ->
        val capName = variant.name.replaceFirstChar { it.uppercase() }
        tasks.matching {
            it.name == "pre${capName}Build" || it.name == "merge${capName}Assets"
        }.configureEach {
            dependsOn(generateAndroidWebAssets)
        }
    }
}

tasks.named("preBuild") {
    dependsOn(generateAndroidWebAssets)
}

dependencies {
    implementation(libs.androidx.core.ktx)
    implementation(libs.androidx.appcompat)
    implementation(libs.androidx.webkit)
    implementation(libs.okhttp)
    implementation(libs.kotlinx.coroutines.android)
    implementation(libs.kotlinx.serialization.json)

    testImplementation(libs.junit)
    testImplementation(libs.kotlinx.coroutines.test)
}
