plugins {
    id("com.android.application") version "8.7.3"
    id("org.jetbrains.kotlin.android") version "2.0.21"
}

android {
    namespace = "io.github.chatter.shell"
    compileSdk = 35

    defaultConfig {
        applicationId = "io.github.chatter.shell"
        minSdk = 24
        targetSdk = 35
        versionCode = 1
        versionName = "1.0.0"
    }
    // Keep identical source trees reproducible across commits and build machines.
    buildTypes.getByName("release").vcsInfo.include = false
    dependenciesInfo.includeInApk = false
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    kotlinOptions { jvmTarget = "17" }
}

dependencies {
    testImplementation("junit:junit:4.13.2")
}
