# Keep WebView @JavascriptInterface bridge methods
-keepclassmembers class * {
    @android.webkit.JavascriptInterface <methods>;
}
-keepattributes *Annotation*

# Keep updater components referenced in AndroidManifest.xml
-keep class com.legalannotator.app.LegalAnnotatorApplication { *; }
-keep class com.legalannotator.app.MainActivity { *; }
-keep class com.legalannotator.app.updater.ApkUpdaterFileProvider { *; }
-keep class com.legalannotator.app.updater.ApkUpdateStatusReceiver { *; }
-keep class com.legalannotator.app.updater.AndroidUpdaterBridge { *; }

# Suppress optional JVM platform warnings from OkHttp 5
-dontwarn org.conscrypt.**
-dontwarn org.bouncycastle.**
-dontwarn org.openjsse.**
-dontwarn javax.annotation.**
