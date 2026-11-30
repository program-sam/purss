package app.purss.playback

import android.content.ComponentName
import android.net.Uri
import android.os.Handler
import android.os.Looper
import androidx.core.content.ContextCompat
import androidx.media3.session.MediaController
import androidx.media3.session.SessionToken
import app.purss.device.DeviceStore
import app.purss.device.Paths
import app.purss.device.WidgetData
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import com.google.common.util.concurrent.ListenableFuture
import java.io.File
import org.json.JSONArray

/**
 * The page's side of the native player (apps/web/src/platform/native/player-plugin.ts): what to play, the controls, and
 * reports of what plays, whoever started it. The player keeps its place by itself; the page only shows it.
 */
@CapacitorPlugin(name = "PurssPlayer")
class PurssPlayerPlugin : Plugin() {
    private val main = Handler(Looper.getMainLooper())
    private var controller: ListenableFuture<MediaController>? = null

    override fun load() {
        PlaybackService.onState = { notifyListeners("state", state()) }
        PlaybackService.onPosition = { notifyListeners("position", position(it)) }
        PlaybackSync.onSent = { p -> main.post { notifyListeners("sent", position(p)) } }
    }

    override fun handleOnDestroy() {
        PlaybackService.onState = null
        PlaybackService.onPosition = null
        PlaybackSync.onSent = null
        controller?.let { MediaController.releaseFuture(it) }
        controller = null
    }

    /** The service, started if it isn't running. */
    private fun withService(call: PluginCall, work: (PlaybackService) -> Unit) {
        main.post {
            val running = PlaybackService.instance
            if (running != null && controller != null) { finish(call, running, work); return@post }
            val future = hold()
            future.addListener({
                val service = PlaybackService.instance
                if (service == null) call.reject("The player couldn't start.") else finish(call, service, work)
            }, ContextCompat.getMainExecutor(context))
        }
    }

    private fun hold(): ListenableFuture<MediaController> {
        controller?.let { MediaController.releaseFuture(it) }
        return MediaController.Builder(context, SessionToken(context, ComponentName(context, PlaybackService::class.java))).buildAsync().also { controller = it }
    }

    private fun finish(call: PluginCall, service: PlaybackService, work: (PlaybackService) -> Unit) {
        try { work(service); call.resolve(state()) } catch (e: Exception) { call.reject("The player couldn't do that.") }
    }

    /** Acts on a running player; nothing to do when there is none. */
    private fun withRunning(call: PluginCall, work: (PlaybackService) -> Unit) {
        main.post { PlaybackService.instance?.let { work(it) }; call.resolve() }
    }

    @PluginMethod
    fun load(call: PluginCall) {
        val id = call.getString("itemId")
        val url = call.getString("url")
        val since = WidgetData.generation
        val account = Account.current(context)
        // The plugin's own rules, whatever the page asks: a publisher's file over https, or a download of this app.
        val local = url?.let { Uri.parse(it) }?.takeIf { it.scheme == "file" }?.path?.let { File(it).canonicalFile }
        val allowed = if (local != null) local.path.startsWith(DeviceStore.downloadsRoot(context).canonicalPath + File.separator) else url?.startsWith("https://", ignoreCase = true) == true
        if (id == null || !Paths.isId(id) || url == null || !allowed) { call.reject("An episode needs an id and a file that may be played."); return }
        if (account == null) { call.reject("The app isn't connected."); return }
        val queue = call.getArray("queue") ?: JSONArray()
        val startAt = call.getDouble("startAt") ?: 0.0
        val episode = PlaybackLogic.Episode(
            id = id, title = call.getString("title").orEmpty().trim().ifEmpty { "Untitled" }.take(300), sourceTitle = call.getString("sourceTitle").orEmpty().take(200), sourceId = null,
            imageUrl = call.getString("imageUrl")?.takeIf { PlaybackLogic.isPicture(it) }, url = url,
            workflow = call.getString("workflow") ?: "undecided", revision = 0, workflowRevision = call.getInt("workflowRevision") ?: 0,
            position = if (call.getBoolean("known", false) == true) startAt else null, duration = call.getDouble("duration"), positionAt = null,
        )
        val loaded = PlaybackService.Loaded(account.accountId, episode, local != null, url, (0 until queue.length()).map { queue.optString(it) }.filter { Paths.isId(it) }.take(500), startAt, since)
        val rate = call.getFloat("rate") ?: 1f
        withService(call) { if (loaded.current) it.load(loaded, rate, call.getBoolean("autoplay", true) == true) }
    }

    @PluginMethod fun play(call: PluginCall) = withRunning(call) { it.play() }
    @PluginMethod fun pause(call: PluginCall) = withRunning(call) { it.pause() }
    @PluginMethod fun seek(call: PluginCall) = withRunning(call) { s -> call.getDouble("seconds")?.let { s.seek((it * 1000).toLong()) } }
    @PluginMethod fun close(call: PluginCall) = withRunning(call) { it.close() }

    @PluginMethod
    fun setRate(call: PluginCall) {
        val rate = call.getFloat("rate") ?: 1f
        PlaybackStore.setRate(context, rate)
        withRunning(call) { it.setRate(rate) }
    }

    /** When the sleep timer pauses playback (ms since the epoch), or null: it runs out without the page too. */
    @PluginMethod
    fun setSleep(call: PluginCall) = withRunning(call) { s -> s.setSleepAt(if (call.data.isNull("at")) null else call.data.optLong("at")) }

    /** The person chose an item's state by hand: what is played of it changes nothing more. */
    @PluginMethod
    fun workflowChosen(call: PluginCall) {
        val id = call.getString("itemId")
        if (id != null) Account.current(context)?.let { PlaybackStore.dropMoves(context, it.accountId, id) }
        withRunning(call) { s -> id?.let { s.workflowChosen(it) } }
    }

    /** What plays now, whoever started it, and the positions, of any account, the PURSS doesn't have yet. */
    @PluginMethod
    fun now(call: PluginCall) {
        main.post {
            val waiting = JSONArray()
            PlaybackStore.allPositions(context).forEach { waiting.put(position(it)) }
            call.resolve(state().put("waiting", waiting))
            // Held while the page shows it, so it doesn't end under it.
            if (PlaybackService.instance?.current != null && controller == null) hold()
        }
    }

    private fun position(p: PlaybackStore.Position): JSObject = JSObject()
        .put("accountId", p.accountId).put("itemId", p.itemId).put("positionSeconds", p.seconds).put("durationSeconds", p.duration ?: JSONObjectNull).put("recordedAt", p.recordedAt)

    private fun state(): JSObject {
        val s = PlaybackService.instance?.state() ?: return JSObject().put("item", JSONObjectNull)
        val e = s.loaded.episode
        val item = JSObject().put("itemId", e.id).put("title", e.title).put("sourceTitle", e.sourceTitle).put("imageUrl", e.imageUrl ?: JSONObjectNull).put("from", if (s.loaded.fromDevice) "device" else "publisher")
        return JSObject().put("item", item).put("position", s.position).put("duration", s.duration ?: JSONObjectNull).put("playing", s.playing)
            .put("buffering", s.buffering).put("ended", s.ended).put("failed", s.failed).put("rate", PlaybackStore.rate(context).toString().toDouble()).put("sleepAt", s.sleepAt ?: JSONObjectNull)
    }

    private val JSONObjectNull: Any get() = org.json.JSONObject.NULL
}
