package ai.nodemode.formwav

import android.Manifest
import android.annotation.SuppressLint
import android.content.ActivityNotFoundException
import android.content.Intent
import android.content.pm.PackageManager
import android.content.res.Configuration
import android.graphics.Color
import android.net.Uri
import android.os.Bundle
import android.util.Base64
import android.view.InputDevice
import android.view.View
import android.view.ViewGroup
import android.webkit.CookieManager
import android.webkit.JavascriptInterface
import android.webkit.PermissionRequest
import android.webkit.RenderProcessGoneDetail
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import android.widget.TextView
import android.widget.Toast
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.ContextCompat
import androidx.core.content.FileProvider
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import org.json.JSONObject
import java.io.File
import java.util.concurrent.Executors

class MainActivity : AppCompatActivity() {
    private lateinit var root: FrameLayout
    private var web: WebView? = null
    private var origin: String? = null
    private var shown = false
    private val io = Executors.newSingleThreadExecutor()
    private var choosing: ValueCallback<Array<Uri>>? = null
    private var saving: File? = null
    private var asking: PermissionRequest? = null

    private val chooser = registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
        val callback = choosing ?: return@registerForActivityResult
        choosing = null
        val data = result.data
        val clips = data?.clipData
        val picked = when {
            result.resultCode != RESULT_OK -> null
            clips != null -> Array(clips.itemCount) { clips.getItemAt(it).uri }
            data?.data != null -> arrayOf(data.data!!)
            else -> null
        }
        callback.onReceiveValue(picked)
    }

    private val saver = registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
        val file = saving ?: return@registerForActivityResult
        saving = null
        val uri = result.data?.data
        if (result.resultCode != RESULT_OK || uri == null) {
            file.delete()
            return@registerForActivityResult
        }
        io.execute {
            val ok = Files.copyOut(this, file, uri)
            file.delete()
            if (!ok) runOnUiThread { Toast.makeText(this, R.string.save_failed, Toast.LENGTH_LONG).show() }
        }
    }

    private val microphone = registerForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
        val request = asking ?: return@registerForActivityResult
        asking = null
        if (granted) request.grant(arrayOf(PermissionRequest.RESOURCE_AUDIO_CAPTURE)) else request.deny()
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        root = FrameLayout(this).apply { setBackgroundColor(Color.rgb(17, 17, 17)) }
        setContentView(root)
        ViewCompat.setOnApplyWindowInsetsListener(root) { view, insets ->
            val bars = insets.getInsets(WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout() or WindowInsetsCompat.Type.ime())
            view.setPadding(bars.left, bars.top, bars.right, bars.bottom)
            WindowInsetsCompat.CONSUMED
        }
        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                val view = web
                if (view != null && view.canGoBack()) view.goBack() else moveTaskToBack(true)
            }
        })
        if (!WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)) {
            say(getString(R.string.webview_old))
            return
        }
        (application as FormwavApp).engine.whenReady { result ->
            result.onSuccess { open(it) }.onFailure { say(getString(R.string.engine_failed, it.message ?: it.javaClass.simpleName)) }
        }
    }

    override fun onConfigurationChanged(newConfig: Configuration) {
        super.onConfigurationChanged(newConfig)
        web?.evaluateJavascript("window.__FORM_PLATFORM__ = ${platform()}; window.dispatchEvent(new Event('form-platform'));", null)
    }

    override fun onDestroy() {
        web?.let {
            root.removeView(it)
            it.destroy()
        }
        web = null
        super.onDestroy()
    }

    private fun say(text: String) {
        root.removeAllViews()
        root.addView(TextView(this).apply {
            setTextColor(Color.rgb(237, 237, 237))
            textSize = 16f
            setPadding(48, 48, 48, 48)
            this.text = text
        })
    }

    /** The layout the window asks for (contract C5): desktop on a window at least 1024dp wide with a mouse or touchpad,
     *  tablet at least 600dp wide, phone otherwise; and whether a physical keyboard is there, for the menu bar row. */
    private fun platform(): String {
        val config = resources.configuration
        val pointer = InputDevice.getDeviceIds().any { id ->
            val device = InputDevice.getDevice(id)
            device != null && (device.supportsSource(InputDevice.SOURCE_MOUSE) || device.supportsSource(InputDevice.SOURCE_TOUCHPAD))
        }
        val keyboard = config.keyboard == Configuration.KEYBOARD_QWERTY && config.hardKeyboardHidden == Configuration.HARDKEYBOARDHIDDEN_NO
        val form = when {
            config.screenWidthDp >= 1024 && pointer -> "desktop"
            config.screenWidthDp >= 600 -> "tablet"
            else -> "phone"
        }
        return JSONObject().put("os", "android").put("form", form).put("keyboard", keyboard).put("pointer", pointer).toString()
    }

    @SuppressLint("SetJavaScriptEnabled")
    private fun open(address: Engine.Address) {
        origin = address.origin
        val view = WebView(this)
        web = view
        view.setBackgroundColor(Color.rgb(17, 17, 17))
        view.visibility = View.INVISIBLE
        view.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            allowFileAccess = false
            allowContentAccess = true
            setSupportMultipleWindows(false)
            setSupportZoom(false)
            builtInZoomControls = false
            displayZoomControls = false
            textZoom = 100
            mediaPlaybackRequiresUserGesture = false
            userAgentString = "$userAgentString FormWav-Android/${BuildConfig.VERSION_NAME}"
        }
        val start = "window.__FORMWAV_WINDOW_KEY = ${JSONObject.quote(address.key)};" +
            "window.__FORM_PLATFORM__ = JSON.parse(FormwavAndroid.platform());" +
            SAVE_SCRIPT
        WebViewCompat.addDocumentStartJavaScript(view, start, setOf(address.origin))
        view.addJavascriptInterface(Bridge(), "FormwavAndroid")
        view.webViewClient = object : WebViewClient() {
            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
                if (ours(request.url)) return false
                runCatching { startActivity(Intent(Intent.ACTION_VIEW, request.url).addCategory(Intent.CATEGORY_BROWSABLE)) }
                return true
            }

            override fun onPageFinished(view: WebView, url: String?) {
                if (!ours(Uri.parse(url ?: "")) || shown) return
                shown = true
                view.visibility = View.VISIBLE
            }

            override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
                root.removeView(view)
                view.destroy()
                web = null
                shown = false
                recreate()
                return true
            }
        }
        view.webChromeClient = object : WebChromeClient() {
            override fun onShowFileChooser(view: WebView, callback: ValueCallback<Array<Uri>>, params: FileChooserParams): Boolean {
                choosing?.onReceiveValue(null)
                choosing = callback
                val types = params.acceptTypes.flatMap { it.split(',') }.map { it.trim() }.filter { it.contains('/') }
                val pick = Intent(Intent.ACTION_OPEN_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE).apply {
                    type = types.singleOrNull() ?: "*/*"
                    if (types.size > 1) putExtra(Intent.EXTRA_MIME_TYPES, types.toTypedArray())
                    putExtra(Intent.EXTRA_ALLOW_MULTIPLE, params.mode == FileChooserParams.MODE_OPEN_MULTIPLE)
                }
                return try {
                    chooser.launch(pick)
                    true
                } catch (_: ActivityNotFoundException) {
                    choosing = null
                    false
                }
            }

            override fun onPermissionRequest(request: PermissionRequest) {
                runOnUiThread {
                    if (!ours(request.origin) || !request.resources.contains(PermissionRequest.RESOURCE_AUDIO_CAPTURE)) {
                        request.deny()
                    } else if (ContextCompat.checkSelfPermission(this@MainActivity, Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED) {
                        request.grant(arrayOf(PermissionRequest.RESOURCE_AUDIO_CAPTURE))
                    } else {
                        asking?.deny()
                        asking = request
                        microphone.launch(Manifest.permission.RECORD_AUDIO)
                    }
                }
            }
        }
        root.addView(view, FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
        CookieManager.getInstance().setCookie(address.origin, "formwav-window=${address.key}; HttpOnly; SameSite=Strict; Path=/") {
            if (web === view) view.loadUrl(Uri.parse(address.origin).buildUpon().path("/").build().toString())
        }
    }

    private fun ours(uri: Uri): Boolean {
        val here = origin?.let { Uri.parse(it) } ?: return false
        return uri.scheme == "http" && uri.host == here.host && uri.port == here.port
    }

    inner class Bridge {
        @JavascriptInterface
        fun platform(): String = this@MainActivity.platform()

        /** Which command line agents Termux has (contract C5's Termux bridge), answered to window.__formwavTermux. */
        @JavascriptInterface
        fun termux() {
            Termux.probe(this@MainActivity) { state ->
                web?.evaluateJavascript("window.__formwavTermux && window.__formwavTermux(${state.json()})", null)
            }
        }

        @JavascriptInterface
        fun termuxStart(id: String): Boolean = Termux.start(this@MainActivity, id)

        /** A file the window would download (an export, a saved layout): kept in the cache, then Android's save sheet. */
        @JavascriptInterface
        fun save(name: String, mime: String, base64: String) {
            io.execute {
                val file = runCatching {
                    File(Files.outgoing(this@MainActivity), Files.safeName(name, "formwav-file")).apply { writeBytes(Base64.decode(base64, Base64.DEFAULT)) }
                }.getOrNull()
                runOnUiThread {
                    if (file == null || web == null || !ours(Uri.parse(web?.url ?: ""))) {
                        Toast.makeText(this@MainActivity, R.string.save_failed, Toast.LENGTH_LONG).show()
                        return@runOnUiThread
                    }
                    saving?.delete()
                    saving = file
                    val ask = Intent(Intent.ACTION_CREATE_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE)
                        .setType(mime.ifBlank { "application/octet-stream" })
                        .putExtra(Intent.EXTRA_TITLE, file.name)
                    try {
                        saver.launch(ask)
                    } catch (_: ActivityNotFoundException) {
                        saving = null
                        share(file, mime)
                    }
                }
            }
        }
    }

    private fun share(file: File, mime: String) {
        val uri = FileProvider.getUriForFile(this, "$packageName.files", file)
        val send = Intent(Intent.ACTION_SEND).setType(mime.ifBlank { "application/octet-stream" })
            .putExtra(Intent.EXTRA_STREAM, uri)
            .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        runCatching { startActivity(Intent.createChooser(send, getString(R.string.share_title))) }
    }

    companion object {
        /** The window saves files as a browser does, through a link with a download name; in a WebView that does
         *  nothing, so such a link's data goes to the app instead (read as the page's own blob or data URL). */
        private const val SAVE_SCRIPT = """
(function () {
  var send = function (a) {
    if (!a.download || !/^(blob:|data:)/.test(a.href) || !window.FormwavAndroid) return false;
    var name = a.download;
    fetch(a.href).then(function (r) { return r.blob(); }).then(function (b) {
      var reader = new FileReader();
      reader.onload = function () { var s = String(reader.result); FormwavAndroid.save(name, b.type || '', s.slice(s.indexOf(',') + 1)); };
      reader.readAsDataURL(b);
    });
    return true;
  };
  var click = HTMLAnchorElement.prototype.click;
  HTMLAnchorElement.prototype.click = function () { if (!send(this)) click.call(this); };
  document.addEventListener('click', function (e) {
    var a = e.target && e.target.closest ? e.target.closest('a[download]') : null;
    if (a && send(a)) e.preventDefault();
  }, true);
})();
"""
    }
}
