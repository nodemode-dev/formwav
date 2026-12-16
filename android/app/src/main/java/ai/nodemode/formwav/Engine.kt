package ai.nodemode.formwav

import android.content.Context
import android.os.Handler
import android.os.Looper
import com.chaquo.python.Python
import com.chaquo.python.android.AndroidPlatform
import java.util.concurrent.Executors

class Engine(private val context: Context) {
    data class Address(val origin: String, val key: String)

    private val worker = Executors.newSingleThreadExecutor { task -> Thread(task, "formwav-python").apply { isDaemon = true } }
    private val main = Handler(Looper.getMainLooper())
    private val waiting = mutableListOf<(Result<Address>) -> Unit>()
    private var outcome: Result<Address>? = null
    private var starting = false

    fun whenReady(done: (Result<Address>) -> Unit) {
        outcome?.let { done(it); return }
        waiting.add(done)
        if (starting) return
        starting = true
        worker.execute {
            val result = runCatching {
                if (!Python.isStarted()) Python.start(AndroidPlatform(context))
                val said = Python.getInstance().getModule("formwav_android")
                    .callAttr("start", context.filesDir.absolutePath, context.applicationInfo.nativeLibraryDir, "", "").toString()
                val parts = said.split("\n", limit = 2)
                require(parts.size == 2 && parts[0].startsWith("http://127.0.0.1:")) { "the engine gave no address" }
                Address(parts[0], parts[1]).also { EngineProvider.publish(it.origin, it.key, "/mcp") }
            }
            if (result.isSuccess) watch() else EngineProvider.clear()
            main.post {
                outcome = result
                starting = false
                val calls = waiting.toList()
                waiting.clear()
                calls.forEach { it(result) }
            }
        }
    }

    /** The provider answers only for a live engine: an engine that stopped or ended unexpectedly clears it. */
    private fun watch() {
        main.postDelayed({
            worker.execute {
                val alive = runCatching { Python.getInstance().getModule("formwav_android").callAttr("alive").toBoolean() }.getOrDefault(false)
                if (alive) watch() else EngineProvider.clear()
            }
        }, WATCH_MS)
    }

    private companion object {
        const val WATCH_MS = 30_000L
    }
}
