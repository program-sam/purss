package app.purss.playback

import android.content.Context
import app.purss.device.DeviceStore
import app.purss.device.PurssApi
import app.purss.playback.PlaybackLogic.Episode
import java.io.File
import java.io.IOException

/** Reads episodes and lists from the PURSS, and from the downloads on this device. Blocking: never on the main thread. */
class Episodes(private val ctx: Context, private val account: Account) {
    private val api = PurssApi(account.conn)

    /** An episode with the file it plays from (null: the publisher's). */
    class Playable(val episode: Episode, val file: File?)

    class Unavailable : IOException("The PURSS didn't answer")

    /** As it is now; without a connection, a downloaded one as it was saved. Null when there is nothing to play. */
    fun load(itemId: String): Playable? {
        val file = downloaded(itemId)
        val fresh = try {
            val a = api.get("/api/items/${PurssApi.enc(itemId)}")
            if (a.status == 404) return null
            if (a.status == 200) PlaybackLogic.parseDetail(a.text) ?: return null else null
        } catch (e: IOException) { null }
        val episode = fresh ?: file?.let { saved(itemId) } ?: throw Unavailable()
        if (file == null && episode.url == null) return null
        // A position recorded here that the PURSS doesn't have yet is the newer one.
        val mine = PlaybackStore.positions(ctx, account.accountId).firstOrNull { it.itemId == itemId }
        val newer = mine != null && (episode.positionAt == null || mine.recordedAt > episode.positionAt)
        return Playable(if (newer) episode.copy(position = mine!!.seconds, duration = mine.duration ?: episode.duration, positionAt = mine.recordedAt) else episode, file)
    }

    fun list(name: String): List<Episode> {
        if (name == PlaybackLogic.DOWNLOADS) return downloads()
        return page(PlaybackLogic.path(name) ?: return emptyList())
    }

    /** What was asked for by voice or in the car's search: the episodes of a podcast of that name, then the episodes it is found in. */
    fun search(query: String): List<Episode> {
        val a = get("/api/search?limit=30&q=${PurssApi.enc(query.take(200))}")
        val shows = PlaybackLogic.matchingSources(a, query).take(2).flatMap { page(PlaybackLogic.sourcePath(it)) }
        return (shows + PlaybackLogic.parsePage(a)).distinctBy { it.id }
    }

    fun icons(): Map<String, String> = PlaybackLogic.parseIcons(get("/api/bootstrap"))

    private fun page(path: String): List<Episode> = PlaybackLogic.parsePage(get(path))

    private fun get(path: String): String {
        val a = api.get(path)
        if (a.status != 200) throw Unavailable()
        return a.text
    }

    private fun root() = File(DeviceStore.downloadsRoot(ctx), account.accountId)

    /** The whole downloaded audio file: it takes its real name only once it is complete. */
    private fun downloaded(itemId: String): File? =
        File(root(), itemId).listFiles()?.firstOrNull { it.isFile && Regex("^media(\\.[a-z0-9]{2,4})?$").matches(it.name) }

    private fun saved(itemId: String): Episode? = try { PlaybackLogic.parseDetail(File(root(), "$itemId/item.json").readText()) } catch (e: IOException) { null }

    private fun downloads(): List<Episode> = (root().listFiles() ?: emptyArray())
        .filter { it.isDirectory && downloaded(it.name) != null }
        .sortedByDescending { it.lastModified() }
        .mapNotNull { saved(it.name) }
}
