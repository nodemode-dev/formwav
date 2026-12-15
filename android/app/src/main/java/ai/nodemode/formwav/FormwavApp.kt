package ai.nodemode.formwav

import android.app.Application

class FormwavApp : Application() {
    val engine: Engine by lazy { Engine(this) }
}
