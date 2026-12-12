import org.jetbrains.kotlin.gradle.dsl.JvmTarget

plugins {
    alias(libs.plugins.android.application)
    alias(libs.plugins.kotlin.android)
    alias(libs.plugins.kotlin.serialization)
}

android {
    namespace = "com.keyleaf.app"
    compileSdk = 36
    buildToolsVersion = "36.0.0"

    defaultConfig {
        applicationId = "com.keyleaf.app"
        minSdk = 29
        targetSdk = 36
        versionCode = 6
        versionName = "1.5.0"

        ndk {
            abiFilters += providers.gradleProperty("keyleafAndroidAbi").orElse("arm64-v8a").get()
        }
    }

    val releaseKeystorePath = (
        System.getenv("KEYLEAF_KEYSTORE_PATH")?.trim()?.takeIf { it.isNotEmpty() }
            ?: System.getenv("VOICENOTE_KEYSTORE_PATH")?.trim()
        ).orEmpty()

    signingConfigs {
        create("release") {
            if (releaseKeystorePath.isNotEmpty()) {
                storeFile = file(releaseKeystorePath)
                storePassword = System.getenv("KEYLEAF_KEYSTORE_PASSWORD")?.takeIf { it.isNotEmpty() }
                    ?: System.getenv("VOICENOTE_KEYSTORE_PASSWORD").orEmpty()
                keyAlias = System.getenv("KEYLEAF_KEY_ALIAS")?.takeIf { it.isNotEmpty() }
                    ?: System.getenv("VOICENOTE_KEY_ALIAS").orEmpty()
                keyPassword = System.getenv("KEYLEAF_KEY_PASSWORD")?.takeIf { it.isNotEmpty() }
                    ?: System.getenv("VOICENOTE_KEY_PASSWORD").orEmpty()
            }
        }
    }

    val androidPreview = providers.gradleProperty("keyleafAndroidPreview").orNull == "true"
    buildTypes {
        debug {
            val preview = when {
                providers.gradleProperty("keyleafA13Media").orNull == "true" -> ".a13.media" to "Keyleaf A13 Media"
                providers.gradleProperty("keyleafA13Layout").orNull == "true" -> ".a13.layout" to "Keyleaf A13 UI"
                providers.gradleProperty("keyleafA13").orNull == "true" -> ".a13" to "Keyleaf A13"
                else -> null
            }
            if (preview != null) {
                applicationIdSuffix = preview.first
                resValue("string", "app_name", preview.second)
            }
        }
        release {
            isMinifyEnabled = true
            isShrinkResources = true
            proguardFiles(
                getDefaultProguardFile("proguard-android-optimize.txt"),
                "proguard-rules.pro",
            )
            if (androidPreview) {
                applicationIdSuffix = ".preview.playback"
                resValue("string", "app_name", "Keyleaf Playback")
                signingConfig = signingConfigs.getByName("debug")
            } else if (releaseKeystorePath.isNotEmpty()) {
                signingConfig = signingConfigs.getByName("release")
            }
        }
    }

    buildFeatures {
        buildConfig = true
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_21
        targetCompatibility = JavaVersion.VERSION_21
    }

    kotlin {
        compilerOptions {
            jvmTarget.set(JvmTarget.JVM_21)
        }
    }

    testOptions {
        unitTests {
            isReturnDefaultValues = true
        }
    }
}

dependencies {
    implementation(project(":core-model"))
    implementation(project(":notebook-store"))
    implementation(project(":audio-capture"))
    implementation(project(":ai-pipeline"))
    implementation(project(":audio-playback"))

    implementation(libs.kotlinx.coroutines.android)
    implementation(libs.androidx.core.ktx)
    implementation(libs.androidx.appcompat)
    implementation(libs.androidx.activity.ktx)
    implementation(libs.androidx.lifecycle.runtime.ktx)
    implementation(libs.androidx.lifecycle.service)
    implementation(libs.androidx.webkit)
    implementation(libs.androidx.browser)
    implementation(libs.androidx.work.runtime.ktx)
    implementation(libs.androidx.media3.session)
    implementation(libs.kotlinx.serialization.json)
    implementation(libs.okhttp)

    testImplementation(testFixtures(project(":core-model")))
    testImplementation(libs.junit)
    testImplementation(libs.kotlin.test.junit)
    testImplementation(libs.kotlinx.coroutines.test)
}
