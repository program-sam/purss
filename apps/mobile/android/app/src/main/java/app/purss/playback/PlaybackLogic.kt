package app.purss.playback

import app.purss.device.Paths
import java.text.Normalizer
import org.json.JSONArray
import org.json.JSONObject

/**
 * What the native player decides, apart from Android so it is unit-tested on the JVM: the same rules as the page's player
 * (apps/web/src/player/logic.ts and tally.ts, whose constants these equal), and reading the PURSS's answers.
 */
object PlaybackLogic {
    const val SAVE_EVERY_MS = 15_000L
    const val FINISHED_WITHIN_SECONDS = 15.0
    const val IN_PROGRESS_AFTER_SECONDS = 30.0
    const val FINISHED_AFTER_PLAYED_SECONDS = 3.0
    val RATES = listOf(0.8f, 1f, 1.2f, 1.5f, 1.75f, 2f)

    private val FORWARD_FROM = setOf("undecided", "toread", "inprogress")
    fun canStart(workflow: String) = workflow == "undecided" || workflow == "toread"
    fun canMove(workflow: String) = workflow in FORWARD_FROM

    /** 95% of the length or its last two minutes, whichever comes first, never before halfway; null while the length is unknown. */
    fun finishPoint(duration: Double?): Double? =
        if (duration == null || duration.isNaN() || duration.isInfinite() || duration <= 0) null
        else maxOf(duration * 0.5, minOf(duration * 0.95, duration - 120))

    /** The saved position, two seconds back for context, or the beginning when it was finished. */
    fun resumePoint(position: Double?, duration: Double?): Double = when {
        position == null -> 0.0
        ended(position, duration) -> 0.0
        position > 5 -> position - 2
        else -> 0.0
    }

    /** Played to its end, as far as where it was left says. */
    fun ended(position: Double?, duration: Double?): Boolean = position != null && duration != null && position >= duration - FINISHED_WITHIN_SECONDS

    data class Saved(val at: Long, val position: Double)

    fun shouldSave(last: Saved?, position: Double, now: Long, force: Boolean): Boolean = when {
        last == null -> position > 1 || force
        Math.abs(position - last.position) < 2 -> false
        else -> force || now - last.at >= SAVE_EVERY_MS
    }

    /** An episode as the PURSS gives it: what plays, and what keeping its place needs. */
    data class Episode(
        val id: String,
        val title: String,
        val sourceTitle: String,
        val sourceId: String?,
        val imageUrl: String?,
        val url: String?,
        val workflow: String,
        val revision: Int,
        val workflowRevision: Int,
        val position: Double?,
        val duration: Double?,
        /** When the position was recorded (ISO), or null. */
        val positionAt: String?,
    ) {
        /** Plays by itself after another: not one the person is done with. */
        val playsNext get() = url != null && workflow != "finished" && workflow != "ignored"
    }

    /** An item of a list or its details; null when it has no plain id or no audio file. A publisher's file only over https. */
    fun parseEpisode(o: JSONObject): Episode? {
        val id = o.optString("id")
        val media = o.optJSONObject("media") ?: return null
        if (!Paths.isId(id) || media.optString("kind") != "audio") return null
        val url = media.optString("url")
        val playback = o.optJSONObject("playback")
        return Episode(
            id = id,
            title = o.optString("title").trim().ifEmpty { "Untitled" }.take(300),
            sourceTitle = o.optString("sourceTitle").take(200),
            sourceId = o.str("sourceId"),
            imageUrl = o.str("imageUrl"),
            url = url.takeIf { it.startsWith("https://", ignoreCase = true) },
            workflow = o.optString("workflow", "undecided"),
            revision = o.optInt("revision"),
            workflowRevision = o.optInt("workflowRevision"),
            position = playback?.num("positionSeconds"),
            duration = playback?.num("durationSeconds"),
            positionAt = playback?.str("updatedAt"),
        )
    }

    fun parseDetail(text: String): Episode? = try { parseEpisode(JSONObject(text)) } catch (e: Exception) { null }

    /** The audio episodes of a list's answer, in its order. */
    fun parsePage(text: String): List<Episode> {
        val items = JSONObject(text).optJSONArray("items") ?: JSONArray()
        return (0 until items.length()).mapNotNull { parseEpisode(items.getJSONObject(it)) }
    }

    /** The sources' pictures, from `/api/bootstrap`: an episode without its own shows its show's, as in the app. */
    fun parseIcons(text: String): Map<String, String> {
        val sources = JSONObject(text).optJSONArray("sources") ?: JSONArray()
        return (0 until sources.length()).mapNotNull { i ->
            val s = sources.getJSONObject(i)
            val icon = s.str("iconUrl")
            if (icon != null && ICON.matches(icon)) s.optString("id") to icon else null
        }.toMap()
    }

    /** A source's icon as the PURSS serves it (the page's SOURCE_ICON). */
    private val ICON = Regex("^/api/sources/[\\w%-]+/icon\\?v=\\w+$")

    /** What a picture may be fetched from: a publisher over https, or the PURSS's own source icons. */
    fun isPicture(address: String): Boolean = address.startsWith("https://", ignoreCase = true) || ICON.matches(address)
    fun isIcon(address: String): Boolean = ICON.matches(address)

    // ---- the car's lists

    const val ROOT = "root"
    const val CONTINUE = "continue"
    const val TO_LISTEN = "tolisten"
    const val NEW = "new"
    const val DOWNLOADS = "downloads"
    const val SEARCH = "search"
    val LISTS = listOf(CONTINUE, TO_LISTEN, NEW, DOWNLOADS)
    private const val LIMIT = 50

    /** The request behind a list; null for the ones that need none. */
    fun path(list: String): String? = when (list) {
        CONTINUE -> "/api/items?scope=all&filter=inprogress&sort=newest&type=podcasts&limit=$LIMIT"
        TO_LISTEN -> "/api/items?scope=toread&filter=all&sort=oldest&type=podcasts&limit=$LIMIT"
        NEW -> "/api/items?scope=all&filter=new&sort=newest&type=podcasts&limit=$LIMIT"
        else -> null
    }

    fun sourcePath(sourceId: String): String = "/api/items?scope=source%3A$sourceId&filter=all&sort=newest&type=podcasts&limit=$LIMIT"

    /** An episode's id within a list, so what plays next is the rest of that list: `tolisten/itm_…`. */
    fun mediaId(list: String, itemId: String) = "$list/$itemId"
    fun listOf(mediaId: String): String = mediaId.substringBefore('/', "")
    fun itemOf(mediaId: String): String? = mediaId.substringAfterLast('/').takeIf { Paths.isId(it) }

    /** The items below one in its list. */
    fun after(itemId: String, list: List<String>): List<String> {
        val at = list.indexOf(itemId)
        return if (at < 0) emptyList() else list.drop(at + 1).distinct().filter { it != itemId }
    }

    /** The sources of a search's answer whose name is what was said: the whole of it first, then ones that contain it. */
    fun matchingSources(text: String, query: String): List<String> {
        val q = fold(query)
        if (q.isEmpty()) return emptyList()
        val sources = JSONObject(text).optJSONArray("sources") ?: JSONArray()
        return (0 until sources.length()).map { sources.getJSONObject(it) }
            .filter { Regex("^[a-z0-9_]{1,64}$").matches(it.optString("id")) && fold(it.optString("title")).contains(q) }
            .sortedBy { if (fold(it.optString("title")) == q) 0 else 1 }
            .map { it.optString("id") }
    }

    private fun fold(s: String) = Normalizer.normalize(s, Normalizer.Form.NFKD).replace(Regex("\\p{M}+"), "").lowercase().replace(Regex("[^\\p{L}\\p{N}]+"), " ").trim()

    /** Whether a save the PURSS didn't take is worth sending again: no connection, or busy (the page's worthRetrying). */
    fun worthRetrying(status: Int?): Boolean = status == null || status == 401 || status == 403 || status == 408 || status == 429 || (status >= 500 && status != 507)

    fun JSONObject.str(k: String): String? = if (!has(k) || isNull(k)) null else optString(k).ifEmpty { null }
    fun JSONObject.num(k: String): Double? = if (!has(k) || isNull(k)) null else optDouble(k).takeIf { !it.isNaN() }
}

/**
 * What a listening session has really played, apart from where its playhead is (the page's PlaybackTally): a report counts only
 * when the playhead moved forward about as fast as the clock allows, from a report that was already playing.
 */
class PlaybackTally(var played: Double = 0.0, var playedInFinish: Double = 0.0) {
    private var lastAt: Long? = null
    private var lastPosition = 0.0
    private var advanced = false
    private var position: Double? = null

    /** `at`: a monotonic clock in milliseconds; `playing`: the sound is really going on. */
    fun report(now: Double, duration: Double?, playing: Boolean, at: Long, rate: Float) {
        val moved = position != null && now != position
        position = now
        var advancedNow = false
        val last = lastAt
        if (last != null) {
            val clock = maxOf(0L, at - last) / 1000.0
            val media = now - lastPosition
            if (media > 0 && media <= clock * rate + 1) {
                val playedMedia = minOf(media, clock * rate)
                played += playedMedia / rate
                advancedNow = playedMedia > 0
                PlaybackLogic.finishPoint(duration)?.let { playedInFinish += minOf(playedMedia, maxOf(0.0, now - maxOf(lastPosition, it))) }
            }
        }
        if (advancedNow) advanced = true else if (moved) advanced = false
        if (playing) { lastAt = at; lastPosition = now } else lastAt = null
    }

    fun playedToTheEnd(ended: Boolean) =
        playedInFinish >= PlaybackLogic.FINISHED_AFTER_PLAYED_SECONDS || (ended && (playedInFinish > 0 || advanced))
}
