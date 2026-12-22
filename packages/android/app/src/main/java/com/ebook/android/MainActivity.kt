package com.ebook.android

import android.annotation.SuppressLint
import android.app.Activity
import android.os.Bundle
import android.view.View
import android.view.WindowInsetsController
import android.webkit.WebView
import android.webkit.WebViewClient
import java.io.File

class MainActivity : Activity() {
    private var webView: WebView? = null
    private lateinit var server: LocalServer
    private lateinit var db: EBookDb
    private lateinit var policyStore: PolicyStore
    private lateinit var httpClient: HttpClient
    private lateinit var registry: SourceRegistry
    private lateinit var downloader: Downloader
    private lateinit var backupManager: BackupManager
    private lateinit var updateManager: UpdateManager

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        WebView.setWebContentsDebuggingEnabled(true)
        val filesDir = filesDir
        filesDir.mkdirs()
        policyStore = PolicyStore(File(filesDir, "policy.json"))
        httpClient = HttpClient(filesDir, policyStore)
        db = EBookDb(this, filesDir)
        registry = SourceRegistry(assets, filesDir, httpClient, policyStore, db, OnlineReader(httpClient))
        downloader = Downloader(db, filesDir, registry, httpClient, policyStore)
        backupManager = BackupManager(filesDir, db, registry, policyStore)
        updateManager = UpdateManager(this, httpClient)
        server = LocalServer(this, assets, filesDir, registry, db, policyStore, downloader, backupManager, updateManager)
        server.start()

        val view = WebView(this)
        webView = view
        setContentView(view)
        configureWebView(view)
        view.loadUrl(server.baseUrl + "/")
    }

    private fun configureWebView(view: WebView) {
        view.settings.javaScriptEnabled = true
        view.settings.domStorageEnabled = true
        view.settings.allowFileAccess = false
        view.settings.allowContentAccess = false
        view.settings.loadWithOverviewMode = true
        view.settings.useWideViewPort = true
        view.settings.builtInZoomControls = false
        view.settings.cacheMode = android.webkit.WebSettings.LOAD_DEFAULT
        view.isHorizontalScrollBarEnabled = false
        view.isVerticalScrollBarEnabled = false
        view.setBackgroundColor(0xFFFFFFFF.toInt())
        view.webViewClient = object : WebViewClient() {
            override fun shouldOverrideUrlLoading(view: WebView?, request: android.webkit.WebResourceRequest?): Boolean {
                val url = request?.url ?: return false
                if (url.host == "127.0.0.1" && url.port == server.port) return false
                if (url.scheme == "http" || url.scheme == "https") {
                    runCatching { startActivity(android.content.Intent(android.content.Intent.ACTION_VIEW, url).addFlags(android.content.Intent.FLAG_ACTIVITY_NEW_TASK)) }
                    return true
                }
                return true
            }

            override fun onPageFinished(view: WebView?, url: String?) {
                applyFullscreenChrome()
            }
        }
    }

    private fun applyFullscreenChrome() {
        if (android.os.Build.VERSION.SDK_INT >= android.os.Build.VERSION_CODES.R) {
            window.insetsController?.systemBarsBehavior = WindowInsetsController.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
            window.setDecorFitsSystemWindows(true)
        } else {
            window.decorView.systemUiVisibility = View.SYSTEM_UI_FLAG_LAYOUT_STABLE
        }
    }

    override fun onResume() {
        super.onResume()
        webView?.onResume()
    }

    override fun onPause() {
        webView?.pauseTimers()
        super.onPause()
    }

    override fun onBackPressed() {
        val view = webView
        if (view != null && view.canGoBack()) {
            view.goBack()
        } else {
            @Suppress("DEPRECATION")
            super.onBackPressed()
        }
    }

    override fun onDestroy() {
        webView?.let {
            it.stopLoading()
            (it.parent as? android.view.ViewGroup)?.removeView(it)
            it.destroy()
        }
        webView = null
        runCatching { downloader.shutdown() }
        runCatching { registry.close() }
        runCatching { httpClient.close() }
        runCatching { server.stop() }
        runCatching { db.close() }
        super.onDestroy()
    }
}
