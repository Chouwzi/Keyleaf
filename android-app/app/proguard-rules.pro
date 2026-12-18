# Keyleaf Android R8 / ProGuard keep rules

# Preserve Kotlin metadata and serialization reflection hooks
-keepattributes *Annotation*, InnerClasses, Signature, EnclosingMethod
-keep,includedescriptorclasses class kotlin.Metadata { *; }

# kotlinx.serialization generated serializers and Companion.serializer()
-keepclassmembers class kotlinx.serialization.json.** {
    *** Companion;
}
-keepclasseswithmembers class * {
    public static kotlinx.serialization.KSerializer serializer(...);
}
-keep,includedescriptorclasses class **$$serializer {
    *;
}
-keepclassmembers class * {
    @kotlinx.serialization.Serializable <fields>;
    @kotlinx.serialization.Serializable <methods>;
}
-keep @kotlinx.serialization.Serializable class * {
    *;
}
-keepclassmembers class * {
    *** Companion;
}
-keepclassmembers class *$Companion {
    public kotlinx.serialization.KSerializer serializer(...);
}

# Core wire-contract models shared with WebView bridge
-keep class com.keyleaf.core.model.** { *; }

# WebView @JavascriptInterface bridge entrypoints
-keepclassmembers class com.keyleaf.app.bridge.** {
    @android.webkit.JavascriptInterface <methods>;
}

# ONNX Runtime Android JNI classes and native bindings
-keep class ai.onnxruntime.** { *; }

# JNI libopus encoder bridge and native methods
-keep class com.keyleaf.audiocapture.opus.JniOpusFrameEncoder {
    native <methods>;
    *;
}
-keep class com.keyleaf.audiocapture.opus.OpusNativeBridge {
    native <methods>;
    *;
}

# Room KSP-generated database implementations, DAOs, entities, and bundled SQLite driver
-keep class androidx.room.** { *; }
-keep class androidx.sqlite.** { *; }
-keep class com.keyleaf.store.db.** { *; }

# Media3 ExoPlayer & MediaSessionService reflection factories
-keep class androidx.media3.** { *; }
-keep class com.keyleaf.audioplayback.KeyleafPlaybackService { *; }

# Cloud backbone sync/synthesis DTOs (Kotlinx Serialization)
-keep class com.keyleaf.aipipeline.Cloud* { *; }
-keep class com.keyleaf.aipipeline.Hosted* { *; }

# OkHttp and optional TLS providers not bundled on Android
-keep class okhttp3.** { *; }
-dontwarn okhttp3.**
-dontwarn okio.**
-dontwarn org.conscrypt.**
-dontwarn org.bouncycastle.**
-dontwarn org.openjsse.**
-dontwarn javax.annotation.**
