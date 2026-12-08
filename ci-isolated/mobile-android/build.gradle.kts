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
        versionCode = 2
        versionName = "1.1.0"
        testInstrumentationRunner = "androidx.test.runner.AndroidJUnitRunner"
    }

    buildFeatures {
        buildConfig = true
    }

    buildTypes {
        getByName("debug") {
            buildConfigField("boolean", "ALLOW_LOCAL_TEST_ORIGIN", "true")
            buildConfigField("String", "DEFAULT_HOME_URL", "\"https://3855285335-gif.github.io/index.html/\"")
        }
        getByName("release") {
            buildConfigField("boolean", "ALLOW_LOCAL_TEST_ORIGIN", "false")
            buildConfigField("String", "DEFAULT_HOME_URL", "\"https://3855285335-gif.github.io/index.html/\"")
            // Keep identical source trees reproducible across commits and build machines.
            vcsInfo.include = false
        }
    }

    dependenciesInfo.includeInApk = false

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    kotlinOptions { jvmTarget = "17" }
}

dependencies {
    implementation("androidx.webkit:webkit:1.12.1")
    testImplementation("junit:junit:4.13.2")
    androidTestImplementation("androidx.test.ext:junit:1.2.1")
    androidTestImplementation("androidx.test:runner:1.6.2")
    androidTestImplementation("androidx.test:rules:1.6.1")
    androidTestImplementation("androidx.test.uiautomator:uiautomator:2.3.0")
}
