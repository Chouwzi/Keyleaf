import org.jetbrains.kotlin.gradle.dsl.JvmTarget

plugins {
    alias(libs.plugins.android.library)
    alias(libs.plugins.kotlin.android)
    alias(libs.plugins.kotlin.serialization)
    alias(libs.plugins.ksp)
}

val sqliteJvm by configurations.creating {
    isTransitive = false
}

val osName = System.getProperty("os.name").lowercase()
val osArch = System.getProperty("os.arch").lowercase()
val nativeEntryPath = when {
    osName.contains("win") -> "natives/windows_x64/sqliteJni.dll"
    osName.contains("mac") && (osArch.contains("aarch64") || osArch.contains("arm64")) ->
        "natives/osx_arm64/libsqliteJni.dylib"
    osName.contains("mac") -> "natives/osx_x64/libsqliteJni.dylib"
    osArch.contains("aarch64") || osArch.contains("arm64") ->
        "natives/linux_arm64/libsqliteJni.so"
    else -> "natives/linux_x64/libsqliteJni.so"
}
val nativeFileName = nativeEntryPath.substringAfterLast('/')

val sqliteNativeDir = layout.buildDirectory.dir("tmp/sqlite-native")
val extractSqliteNative by tasks.registering(Sync::class) {
    from(sqliteJvm.elements.map { files -> files.map { zipTree(it) } }) {
        include(nativeEntryPath)
        eachFile { path = name }
        includeEmptyDirs = false
    }
    into(sqliteNativeDir)
}

android {
    namespace = "com.voicenote.store"
    compileSdk = 36
    buildToolsVersion = "36.0.0"

    defaultConfig {
        minSdk = 29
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
            all { test ->
                test.dependsOn(extractSqliteNative)
                test.systemProperty(
                    "androidx.sqlite.driver.bundled.path",
                    sqliteNativeDir.get().asFile.absolutePath,
                )
                test.systemProperty("androidx.sqlite.driver.bundled.name", nativeFileName)
            }
        }
    }
}

ksp {
    arg("room.schemaLocation", "$projectDir/schemas")
}

dependencies {
    implementation(project(":core-model"))
    implementation(libs.androidx.room.runtime)
    implementation(libs.androidx.room.ktx)
    ksp(libs.androidx.room.compiler)
    implementation(libs.androidx.sqlite.bundled)
    implementation(libs.androidx.datastore)
    implementation(libs.androidx.datastore.tink)
    implementation(libs.tink.android)
    implementation(libs.androidx.security.crypto)
    implementation(libs.kotlinx.coroutines.android)
    implementation(libs.kotlinx.serialization.json)

    sqliteJvm("androidx.sqlite:sqlite-bundled-jvm:${libs.versions.sqliteBundled.get()}")

    testImplementation(libs.junit)
    testImplementation(libs.kotlinx.coroutines.test)
    testImplementation(libs.kotlin.test.junit)
    testImplementation(libs.androidx.room.testing)
}
