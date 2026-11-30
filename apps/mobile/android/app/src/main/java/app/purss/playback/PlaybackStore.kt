package app.purss.playback

import android.content.Context
import androidx.work.Constraints
import androidx.work.ExistingWorkPolicy
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.Worker
import androidx.work.WorkerParameters
import app.purss.device.BackgroundLogic
import app.purss.device.DeviceStore
import app.purss.device.PurssApi
import app.purss.device.Refused
import app.purss.device.StoredConnection
import app.purss.device.WidgetData
import app.purss.playback.PlaybackLogic.num
import app.purss.playback.PlaybackLogic.str
import java.io.IOException
import java.util.Date
import org.json.JSONArray
import org.json.JSONObject

/** The connected account: its requests go to `conn`, what it has not sent is kept under `accountId`. */
class Account(val conn: StoredConnection.Connection, val accountId: String) {
    companion object {
        /** Null while the app isn't connected or the page hasn't said which account this is. */
        fun current(ctx: Context): Account? {
            if (DeviceStore.isLost(ctx)) return null
            val conn = StoredConnection.read(ctx) ?: return null
            val state = BackgroundLogic.parseState(DeviceStore.background(ctx)) ?: return null
            return if (state.origin == conn.origin) Account(conn, state.accountId) else null
        }
    }
}

/**
 * What the native player keeps on the device, in the app's private preferences: positions and changes of state the PURSS
 * hasn't taken yet (per account), the last played episode with what comes after it, and the speed. Never the token.
 */
object PlaybackStore {
    private const val PREFS = "purss.playback"
    private const val POSITIONS = "positions"
    private const val RECENT = "recent"
    private const val RECENT_KEPT = 200
    private const val MOVES = "moves"
    private const val LAST = "last"
    private const val RATE = "rate"
    private val lock = Any()

    data class Position(val accountId: String, val itemId: String, val seconds: Double, val duration: Double?, val recordedAt: String)

    /** The player moving an item forward: the fields the PURSS checks it by (stateChangeSchema). */
    data class Move(val accountId: String, val itemId: String, val to: String, val session: String, val expected: Int, val started: Int)

    /** The last played episode (`url`: the publisher's file), for the panel, the system's "continue playing" and the car's play button. */
    data class Last(val accountId: String, val id: String, val title: String, val sourceTitle: String, val imageUrl: String?, val url: String?, val queue: List<String>, val position: Double, val duration: Double?, val playing: Boolean, val ended: Boolean, val at: String)

    private fun prefs(ctx: Context) = ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
    private fun read(ctx: Context, key: String): JSONObject = try { JSONObject(prefs(ctx).getString(key, null) ?: "{}") } catch (e: Exception) { JSONObject() }
    private fun write(ctx: Context, key: String, value: JSONObject?) = prefs(ctx).edit().apply { if (value == null) remove(key) else putString(key, value.toString()) }.commit()

    private fun position(accountId: String, itemId: String, o: JSONObject): Position? {
        return Position(accountId, itemId, o.num("positionSeconds") ?: return null, o.num("durationSeconds"), o.str("recordedAt") ?: return null)
    }

    fun positions(ctx: Context, accountId: String): List<Position> = synchronized(lock) {
        val all = read(ctx, POSITIONS).optJSONObject(accountId) ?: return emptyList()
        all.keys().asSequence().mapNotNull { id -> position(accountId, id, all.getJSONObject(id)) }.sortedBy { it.recordedAt }.toList()
    }

    /** Where an episode was last left here, whether or not the PURSS has it: a download's saved details may be older. */
    fun recent(ctx: Context, accountId: String, itemId: String): Position? = synchronized(lock) {
        read(ctx, RECENT).optJSONObject(accountId)?.optJSONObject(itemId)?.let { position(accountId, itemId, it) }
    }

    /** The newer of that and one not sent yet, which outlasts it. */
    fun newest(ctx: Context, accountId: String, itemId: String): Position? =
        listOfNotNull(recent(ctx, accountId, itemId), positions(ctx, accountId).firstOrNull { it.itemId == itemId }).maxByOrNull { it.recordedAt }

    private fun keepRecent(ctx: Context, accountId: String, itemId: String, value: JSONObject) {
        val mine = read(ctx, RECENT).optJSONObject(accountId) ?: JSONObject()
        mine.put(itemId, value)
        val extra = mine.length() - RECENT_KEPT
        if (extra > 0) mine.keys().asSequence().sortedBy { mine.getJSONObject(it).optString("recordedAt") }.take(extra).toList().forEach { mine.remove(it) }
        write(ctx, RECENT, JSONObject().put(accountId, mine))
    }

    fun allPositions(ctx: Context): List<Position> = synchronized(lock) {
        read(ctx, POSITIONS).keys().asSequence().toList().flatMap { positions(ctx, it) }
    }

    fun put(ctx: Context, p: Position) = synchronized(lock) {
        val all = read(ctx, POSITIONS)
        val mine = all.optJSONObject(p.accountId) ?: JSONObject()
        val value = JSONObject().put("positionSeconds", p.seconds).put("durationSeconds", p.duration ?: JSONObject.NULL).put("recordedAt", p.recordedAt)
        mine.put(p.itemId, value)
        write(ctx, POSITIONS, all.put(p.accountId, mine))
        keepRecent(ctx, p.accountId, p.itemId, value)
    }

    /** Remove a position only if it is still this one. */
    fun remove(ctx: Context, p: Position) = synchronized(lock) {
        val all = read(ctx, POSITIONS)
        val mine = all.optJSONObject(p.accountId) ?: return@synchronized
        if (mine.optJSONObject(p.itemId)?.optString("recordedAt") != p.recordedAt) return@synchronized
        mine.remove(p.itemId)
        if (mine.length() == 0) all.remove(p.accountId)
        write(ctx, POSITIONS, if (all.length() == 0) null else all)
    }

    fun moves(ctx: Context, accountId: String): List<Move> = synchronized(lock) {
        val all = read(ctx, MOVES).optJSONArray("list") ?: JSONArray()
        (0 until all.length()).map { all.getJSONObject(it) }.map {
            Move(it.optString("accountId"), it.optString("itemId"), it.optString("to"), it.optString("session"), it.optInt("expected"), it.optInt("started"))
        }.filter { it.accountId == accountId }
    }

    private fun setMoves(ctx: Context, moves: List<Move>) {
        val list = JSONArray()
        for (m in moves) list.put(JSONObject().put("accountId", m.accountId).put("itemId", m.itemId).put("to", m.to).put("session", m.session).put("expected", m.expected).put("started", m.started))
        write(ctx, MOVES, if (moves.isEmpty()) null else JSONObject().put("list", list))
    }

    fun add(ctx: Context, m: Move) = synchronized(lock) { setMoves(ctx, moves(ctx, m.accountId) + m) }
    fun remove(ctx: Context, m: Move) = synchronized(lock) { setMoves(ctx, moves(ctx, m.accountId) - m) }
    fun dropMoves(ctx: Context, accountId: String, itemId: String) = synchronized(lock) { setMoves(ctx, moves(ctx, accountId).filter { it.itemId != itemId }) }

    fun last(ctx: Context): Last? = synchronized(lock) {
        val o = read(ctx, LAST)
        val id = o.str("id") ?: return null
        val queue = o.optJSONArray("queue") ?: JSONArray()
        Last(o.optString("accountId"), id, o.optString("title"), o.optString("sourceTitle"), o.str("imageUrl"), o.str("url"),
            (0 until queue.length()).map { queue.getString(it) }, o.num("position") ?: 0.0, o.num("duration"), o.optBoolean("playing"), o.optBoolean("ended"), o.optString("at"))
    }

    fun setLast(ctx: Context, l: Last?) = synchronized(lock) {
        write(ctx, LAST, l?.let {
            JSONObject().put("accountId", it.accountId).put("id", it.id).put("title", it.title).put("sourceTitle", it.sourceTitle)
                .put("imageUrl", it.imageUrl ?: JSONObject.NULL).put("url", it.url ?: JSONObject.NULL).put("queue", JSONArray(it.queue)).put("position", it.position)
                .put("duration", it.duration ?: JSONObject.NULL).put("playing", it.playing).put("ended", it.ended).put("at", it.at)
        })
    }

    fun rate(ctx: Context): Float = prefs(ctx).getFloat(RATE, 1f).takeIf { it in PlaybackLogic.RATES } ?: 1f
    fun setRate(ctx: Context, rate: Float) { prefs(ctx).edit().putFloat(RATE, rate).apply() }

    /**
     * Disconnected, or the token was refused. Positions not sent yet stay for the account when `keepPositions` (the page takes
     * them when it next starts and keeps them by its own rule); everything else goes.
     */
    fun wipe(ctx: Context, keepPositions: Boolean) = synchronized(lock) {
        prefs(ctx).edit().apply { remove(MOVES); remove(LAST); remove(RECENT); if (!keepPositions) remove(POSITIONS) }.commit()
    }
}

/** Sends what the PURSS hasn't taken, oldest first, and again when a connection is back. */
object PlaybackSync {
    private const val WORK = "purss-playback-sync"
    private val sending = Any()

    /** What became of a move: the workflow revision it was applied at, or null when it was refused. */
    class Outcome(val revision: Int?)

    /** The PURSS took a position, or will never: told so the page knows it is not waiting any more. */
    @Volatile var onSent: ((PlaybackStore.Position) -> Unit)? = null

    /** Blocking. The outcomes of the moves that were answered; one that isn't there waits for a connection. */
    fun send(ctx: Context): Map<PlaybackStore.Move, Outcome> = synchronized(sending) {
        val out = mutableMapOf<PlaybackStore.Move, Outcome>()
        val since = WidgetData.generation
        val account = Account.current(ctx) ?: return out
        val api = PurssApi(account.conn)
        var waiting = false
        try {
            for (p in PlaybackStore.positions(ctx, account.accountId)) {
                val body = JSONObject().put("positionSeconds", p.seconds).put("durationSeconds", p.duration ?: JSONObject.NULL).put("recordedAt", p.recordedAt)
                val a = api.put("/api/items/${PurssApi.enc(p.itemId)}/playback", body.toString())
                if (a.status != 200 && PlaybackLogic.worthRetrying(a.status)) { waiting = true; break }
                PlaybackStore.remove(ctx, p)
                onSent?.invoke(p)
            }
            for (m in if (waiting) emptyList() else PlaybackStore.moves(ctx, account.accountId)) {
                val body = JSONObject().put("workflow", m.to).put("expectedRevision", 0).put("expectedWorkflowRevision", m.expected)
                    .put("playbackSessionId", m.session).put("playbackStartedWorkflowRevision", m.started)
                val a = api.patch("/api/items/${PurssApi.enc(m.itemId)}/state", body.toString())
                if (a.status != 200 && a.status != 409 && PlaybackLogic.worthRetrying(a.status)) { waiting = true; break }
                PlaybackStore.remove(ctx, m)
                out[m] = Outcome(if (a.status == 200) JSONObject(a.text).optJSONObject("item")?.optInt("workflowRevision", m.expected + 1) ?: (m.expected + 1) else null)
            }
        } catch (e: Refused) {
            WidgetData.lost(ctx, since)
            return out
        } catch (e: IOException) {
            waiting = true
        }
        if (waiting) schedule(ctx)
        out
    }

    private fun schedule(ctx: Context) {
        val connected = Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build()
        WorkManager.getInstance(ctx).enqueueUniqueWork(WORK, ExistingWorkPolicy.KEEP, OneTimeWorkRequestBuilder<PlaybackSyncWorker>().setConstraints(connected).build())
    }

    fun cancel(ctx: Context) { WorkManager.getInstance(ctx).cancelUniqueWork(WORK) }

    fun now(): String = BackgroundLogic.iso(Date())
}

class PlaybackSyncWorker(context: Context, params: WorkerParameters) : Worker(context, params) {
    override fun doWork(): Result {
        PlaybackSync.send(applicationContext)
        val account = Account.current(applicationContext) ?: return Result.success()
        val left = PlaybackStore.positions(applicationContext, account.accountId).isNotEmpty() || PlaybackStore.moves(applicationContext, account.accountId).isNotEmpty()
        return if (left) Result.retry() else Result.success()
    }
}
