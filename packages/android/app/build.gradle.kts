plugins {
    id("com.android.application")
}

android {
    namespace = "com.ebook.android"
    compileSdk = 36

    defaultConfig {
        applicationId = "com.ebook.android"
        minSdk = 26
        targetSdk = 36
        versionCode = 3
        versionName = "0.1.4"
    }

    buildFeatures {
        buildConfig = true
    }

    buildTypes {
        debug {
            applicationIdSuffix = ".debug"
        }
        release {
            isMinifyEnabled = false
            signingConfig = signingConfigs.getByName("debug")
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    lint {
        abortOnError = false
    }

    packaging {
        resources {
            excludes += setOf(
                "META-INF/DEPENDENCIES",
                "META-INF/LICENSE",
                "META-INF/LICENSE.txt",
                "META-INF/NOTICE.txt",
                "META-INF/*.version",
                "META-INF/*.kotlin_module",
                "META-INF/*.proto",
                "/kotlin/**",
            )
        }
    }
}

dependencies {
    implementation("com.google.code.gson:gson:2.14.0")
    implementation("org.jsoup:jsoup:1.19.1")
    implementation("com.jayway.jsonpath:json-path:2.9.0")
    runtimeOnly("org.slf4j:slf4j-nop:2.0.17")
}

val androidAssets = layout.buildDirectory.dir("generated/androidAssets")

val syncAndroidAssets by tasks.registering(Sync::class) {
    into(androidAssets)

    val webDist = rootProject.layout.projectDirectory.dir("../web/dist")
    from(webDist) {
        into("web")
        include("**/*")
    }

    val dataDir = rootProject.layout.projectDirectory.dir("../../data")
    from(dataDir.dir("rules")) {
        into("rules")
        include("*.json")
    }
    from(dataDir.dir("portals")) {
        into("portals")
        include("*.json")
    }
    from(dataDir.dir("plugins")) {
        into("plugins")
        include("**/*")
    }

    onlyIf { webDist.dir("index.html").asFile.exists() }
}

tasks.matching { it.name.startsWith("preBuild") }.configureEach {
    dependsOn(syncAndroidAssets)
}

android.sourceSets.getByName("main").assets.srcDirs(androidAssets)
