import org.jetbrains.kotlin.gradle.dsl.JvmTarget

plugins {
    alias(libs.plugins.android.library)
    alias(libs.plugins.kotlin.android)
}

android {
    namespace = "com.keyleaf.audiocapture"
    compileSdk = 36
    buildToolsVersion = "36.0.0"
    ndkVersion = "27.0.12077973"

    defaultConfig {
        minSdk = 29
        ndk {
            abiFilters += providers.gradleProperty("keyleafAndroidAbi").orElse("arm64-v8a").get()
        }
        externalNativeBuild {
            cmake {
                val opusSourceDir = System.getenv("OPUS_SOURCE_DIR")
                    ?.trim()
                    ?.takeIf { it.isNotEmpty() }
                    ?.replace('\\', '/')
                if (opusSourceDir != null) {
                    arguments += "-DOPUS_SOURCE_DIR=$opusSourceDir"
                }
                arguments += listOf(
                    "-DANDROID_STL=c++_static",
                    "-DANDROID_SUPPORT_FLEXIBLE_PAGE_SIZES=ON",
                )
                cFlags += listOf("-O2")
                cppFlags += listOf(
                    "-std=c++17",
                    "-O2",
                    "-fno-exceptions",
                    "-fno-rtti",
                    "-fvisibility=hidden",
                )
            }
        }
    }

    externalNativeBuild {
        cmake {
            path = file("src/main/cpp/CMakeLists.txt")
            version = "3.22.1"
        }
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
}

dependencies {
    implementation(project(":core-model"))
    implementation(libs.onnxruntime.android)
    implementation(libs.kotlinx.coroutines.android)

    testImplementation(libs.junit)
    testImplementation(libs.kotlin.test.junit)
    testImplementation(libs.kotlinx.coroutines.test)
    testImplementation(libs.kotlinx.serialization.json)
    testImplementation(libs.onnxruntime.jvm)
}
