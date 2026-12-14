# Production R8 / ProGuard rules for AlOsta (الأسطة)

# Keep all @JavascriptInterface methods exposed to the bundled WebView
-keepclassmembers class com.example.AndroidAppBridge {
    @android.webkit.JavascriptInterface <methods>;
}
-keepattributes *Annotation*

# Keep Android Manifest components (Activity, Services, BroadcastReceiver)
-keep class com.example.MainActivity { *; }
-keep class com.example.WorkerShiftMonitorService { *; }
-keep class com.example.AlOstaBackgroundNotifierService { *; }
-keep class com.example.AlOstaBootReceiver { *; }
-keep class com.example.BuildConfig { *; }

# Keep AndroidX & WebView reflection targets
-keep class android.webkit.JavascriptInterface { *; }
-dontwarn org.conscrypt.**
-dontwarn org.openjsse.**
-dontwarn org.bouncycastle.**

# Preserve stack trace line numbers while obfuscating class/member names
-keepattributes SourceFile,LineNumberTable
-renamesourcefileattribute SourceFile
