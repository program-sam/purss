package app.purss.playback

import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.PowerManager
import android.os.SystemClock
import android.util.Log
import androidx.annotation.OptIn
import androidx.media3.common.AudioAttributes
import androidx.media3.common.C
import androidx.media3.common.ForwardingSimpleBasePlayer
import androidx.media3.common.MediaItem
import androidx.media3.common.MediaMetadata
import androidx.media3.common.PlaybackException
import androidx.media3.common.Player
import androidx.media3.common.util.UnstableApi
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.session.CommandButton
import androidx.media3.session.LibraryResult
import androidx.media3.session.MediaButtonReceiver
import androidx.media3.session.MediaConstants
import androidx.media3.session.MediaLibraryService
import androidx.media3.session.MediaSession
import androidx.media3.session.SessionError
import app.purss.R
import app.purss.device.Panels
import app.purss.device.Refused
import app.purss.device.WidgetData
import com.google.common.collect.ImmutableList
import com.google.common.util.concurrent.Futures
import com.google.common.util.concurrent.ListenableFuture
import com.google.common.util.concurrent.SettableFuture
import java.util.UUID
import java.util.concurrent.Callable
import java.util.concurrent.Executors

/**
 * The app's audio player: a Media3 library service with the lock screen's, headsets' and the car's controls, and the lists a
 * car shows (Android Auto). It keeps its own place, whether or not the page is there: where playback starts, positions, the
 * moves to In progress and Finished, and what plays next. The page drives it through PurssPlayerPlugin; a car through the session.
 */
@OptIn(UnstableApi::class)
class PlaybackService : MediaLibraryService() {
    companion object {
        private const val TAG = "PurssPlayer"
        private const val SKIP_BACK_MS = 15_000L
        private const val SKIP_FORWARD_MS = 30_000L
        private const val TICK_MS = 1000L
        private const val FIND_NEXT_MS = 120_000L
        /** How much of a search is read for the car. */
        private const val SEARCH_KEPT = 50

        /** Whether the last episode could play again from what is kept here. */
        fun canGoOn(ctx: Context): Boolean = kept(ctx) != null

        /**
         * What plays from what is kept here, without the network: the last episode (its download, or the publisher's file) where it
         * was left, or after one that ended the next downloaded one of its list. The last episode's state isn't known (`listenAgain`).
         */
        private fun kept(ctx: Context): Loaded? {
            val since = WidgetData.generation
            val last = PlaybackStore.last(ctx) ?: return null
            val account = Account.current(ctx)?.takeIf { it.accountId == last.accountId } ?: return null
            val episodes = Episodes(ctx, account)
            fun at(id: String, seconds: Double?, duration: Double?, at: String?): Pair<Double?, Double?> {
                val mine = PlaybackStore.newest(ctx, account.accountId, id)
                return if (mine != null && (at == null || mine.recordedAt > at)) mine.seconds to (mine.duration ?: duration) else seconds to duration
            }
            val (position, duration) = at(last.id, last.position, last.duration, last.at)
            if (!PlaybackLogic.ended(position, duration)) {
                val file = episodes.downloaded(last.id)
                val url = file?.let { Uri.fromFile(it).toString() } ?: last.url ?: return null
                val episode = PlaybackLogic.Episode(last.id, last.title, last.sourceTitle, null, last.imageUrl, last.url, "unknown", 0, 0, position, duration, null)
                return Loaded(account.accountId, episode, file != null, url, last.queue, PlaybackLogic.resumePoint(position, duration), since)
            }
            for ((i, id) in last.queue.withIndex()) {
                val file = episodes.downloaded(id) ?: continue
                val e = episodes.saved(id)?.takeIf { it.workflow != "finished" && it.workflow != "ignored" } ?: continue
                val (seconds, length) = at(id, e.position, e.duration, e.positionAt)
                val episode = e.copy(position = seconds, duration = length, workflow = "unknown")
                return Loaded(account.accountId, episode, true, Uri.fromFile(file).toString(), last.queue.drop(i + 1), PlaybackLogic.resumePoint(seconds, length), since)
            }
            return null
        }

        /** The running service; used on the main thread only. */
        var instance: PlaybackService? = null
            private set

        /** Asked from any thread, for what only shows it. */
        @Volatile var running = false
            private set

        private val main = Handler(Looper.getMainLooper())

        /** The page, while it is there. Called on the main thread. */
        var onState: (() -> Unit)? = null
        var onPosition: ((PlaybackStore.Position) -> Unit)? = null

        /** The app connected or disconnected: a car that shows its lists reads them again. */
        fun listsChanged() { main.post { instance?.session?.let { s -> (PlaybackLogic.LISTS + PlaybackLogic.ROOT).forEach { s.notifyChildrenChanged(it, 0, null) } } } }

        /** Disconnected, or the token was refused: the sound stops and nothing of the account stays (`keepPositions`: the unsent positions do). */
        fun forget(ctx: Context, keepPositions: Boolean) {
            val app = ctx.applicationContext
            PlaybackSync.cancel(app)
            PlaybackStore.wipe(app, keepPositions)
            Artwork.wipe(app)
            main.post {
                instance?.let { it.drop(); it.stopSelf() }
                // Anything written while it stopped goes too.
                PlaybackStore.wipe(app, keepPositions)
            }
        }
    }

    /** What is loaded: the episode, what comes after it, and its listening session. Carried as the media item's tag. */
    class Loaded(val accountId: String, val episode: PlaybackLogic.Episode, val fromDevice: Boolean, val url: String, val queue: List<String>, startAt: Double, val since: Long) {
        var saved: PlaybackLogic.Saved? = episode.position?.let { PlaybackLogic.Saved(System.currentTimeMillis(), startAt) }
        /** Once known. */
        var duration: Double? = episode.duration
        val startMs = (startAt * 1000).toLong()
        /** Nothing of it is kept, and it isn't played, once the account it was loaded for is gone. */
        val current get() = since == WidgetData.generation
        var session: Listening? = if (PlaybackLogic.canMove(episode.workflow)) Listening(accountId, episode, since) else null
    }

    /** The moves to In progress and Finished of one listening (the page's WorkflowSession). Each is sent when reached; a refusal ends it. */
    class Listening(val accountId: String, episode: PlaybackLogic.Episode, val since: Long) {
        val itemId = episode.id
        private val sessionId = UUID.randomUUID().toString()
        private val started = episode.workflowRevision
        private var expected = episode.workflowRevision
        private var workflow = episode.workflow
        val tally = PlaybackTally()
        var over = false
        private var busy = false

        /** The move due now, or null. */
        fun due(ended: Boolean): PlaybackStore.Move? {
            if (over || busy) return null
            val to = when {
                tally.playedToTheEnd(ended) -> "finished"
                PlaybackLogic.canStart(workflow) && tally.played >= PlaybackLogic.IN_PROGRESS_AFTER_SECONDS -> "inprogress"
                else -> return null
            }
            busy = true
            return PlaybackStore.Move(accountId, itemId, to, sessionId, expected, started)
        }

        /** `outcome` null: it waits for a connection, and counts as made. */
        fun answered(move: PlaybackStore.Move, outcome: PlaybackSync.Outcome?) {
            busy = false
            if ((outcome != null && outcome.revision == null) || move.to == "finished") { over = true; return }
            workflow = move.to
            expected = outcome?.revision ?: (move.expected + 1)
        }
    }

    private lateinit var exo: ExoPlayer
    private var session: MediaLibrarySession? = null
    private val io = Executors.newSingleThreadExecutor()
    /** Bumped by what must stop the next episode from starting: another one loaded, a pause, the sleep timer. */
    private var advance = 0
    /** The episode whose next one is being looked up. */
    private var advancing: Loaded? = null
    private var sleepAt: Long? = null
    private val sleep = Runnable { sleepNow() }
    private var ticking = false
    private val tick = object : Runnable {
        override fun run() {
            if (!exo.isPlaying) { ticking = false; return }
            report(force = false)
            main.postDelayed(this, TICK_MS)
        }
    }
    /** The car's lists as last read, for what plays after an episode chosen from one. On the io thread. */
    private val lists = HashMap<String, List<String>>()
    private var icons: Map<String, String>? = null

    // ---- the service

    override fun onCreate() {
        super.onCreate()
        exo = ExoPlayer.Builder(this)
            .setAudioAttributes(AudioAttributes.Builder().setUsage(C.USAGE_MEDIA).setContentType(C.AUDIO_CONTENT_TYPE_SPEECH).build(), true)
            .setWakeMode(C.WAKE_MODE_NETWORK)
            .setHandleAudioBecomingNoisy(true)
            .setSeekBackIncrementMs(SKIP_BACK_MS)
            .setSeekForwardIncrementMs(SKIP_FORWARD_MS)
            .build()
        exo.setPlaybackSpeed(PlaybackStore.rate(this))
        exo.addListener(listener)
        val open = packageManager.getLaunchIntentForPackage(packageName)
        session = MediaLibrarySession.Builder(this, SkipWithinEpisode(exo), callback)
            .setMediaButtonPreferences(ImmutableList.of(
                button(CommandButton.ICON_SKIP_BACK_15, Player.COMMAND_SEEK_BACK, R.string.car_skip_back, CommandButton.SLOT_BACK),
                button(CommandButton.ICON_SKIP_FORWARD_30, Player.COMMAND_SEEK_FORWARD, R.string.car_skip_forward, CommandButton.SLOT_FORWARD),
            ))
            .setSessionActivity(PendingIntent.getActivity(this, 0, open, PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT))
            .build()
        instance = this
        running = true
    }

    private fun button(icon: Int, command: Int, name: Int, slot: Int): CommandButton =
        CommandButton.Builder(icon).setPlayerCommand(command).setDisplayName(getString(name)).setSlots(slot).build()

    override fun onGetSession(controllerInfo: MediaSession.ControllerInfo): MediaLibrarySession? = session

    override fun onDestroy() {
        report(force = true)
        instance = null
        running = false
        main.removeCallbacks(sleep)
        main.removeCallbacks(tick)
        exo.removeListener(listener)
        session?.run { player.release(); release() }
        session = null
        io.shutdown()
        onState?.invoke()
        super.onDestroy()
    }

    // ---- what the page asks for (main thread)

    val current: Loaded? get() = exo.currentMediaItem?.localConfiguration?.tag as? Loaded

    fun load(loaded: Loaded, rate: Float, autoplay: Boolean) {
        advance++
        PlaybackStore.setRate(this, rate)
        exo.setPlaybackSpeed(rate)
        exo.setMediaItem(mediaItem(loaded), loaded.startMs)
        exo.playWhenReady = autoplay
        exo.prepare()
    }

    fun play() {
        if (exo.playbackState == Player.STATE_IDLE) exo.prepare()
        if (exo.playbackState == Player.STATE_ENDED) exo.seekTo(0)
        exo.play()
    }

    fun pause() { advance++; exo.pause() }
    fun seek(ms: Long) = exo.seekTo(ms)

    fun setRate(rate: Float) {
        PlaybackStore.setRate(this, rate)
        exo.setPlaybackSpeed(rate)
    }

    fun setSleepAt(at: Long?) {
        main.removeCallbacks(sleep)
        sleepAt = at
        if (at != null) main.postDelayed(sleep, maxOf(0L, at - System.currentTimeMillis()))
    }

    private fun sleepNow() {
        sleepAt = null
        pause()
    }

    /** A state was chosen by hand: this listening changes nothing more. */
    fun workflowChosen(itemId: String) { current?.session?.takeIf { it.itemId == itemId }?.over = true }

    /** Stop, keep the place, and empty the player. */
    fun close() {
        advance++
        setSleepAt(null)
        report(force = true)
        exo.stop()
        exo.clearMediaItems()
        onState?.invoke()
    }

    /** Empty the player and keep nothing. */
    private fun drop() {
        advance++
        setSleepAt(null)
        current?.session?.over = true
        dropping = true
        exo.stop()
        exo.clearMediaItems()
        dropping = false
        listsChanged()
        io.execute { lists.clear(); icons = null }
        onState?.invoke()
    }

    private var dropping = false

    class State(val loaded: Loaded, val position: Double, val duration: Double?, val playing: Boolean, val buffering: Boolean, val ended: Boolean, val failed: Boolean, val sleepAt: Long?)

    fun state(): State? = current?.let {
        State(it, position(), duration(), exo.isPlaying, exo.playbackState == Player.STATE_BUFFERING && exo.playWhenReady, exo.playbackState == Player.STATE_ENDED, exo.playerError != null, sleepAt)
    }

    private fun duration(): Double? = exo.duration.takeIf { it != C.TIME_UNSET && it > 0 }?.let { it / 1000.0 }
    private fun position(): Double = if (exo.playbackState == Player.STATE_ENDED) duration() ?: (exo.currentPosition / 1000.0) else exo.currentPosition / 1000.0

    // ---- keeping the place

    private val listener = object : Player.Listener {
        override fun onEvents(player: Player, events: Player.Events) {
            if (events.containsAny(Player.EVENT_IS_PLAYING_CHANGED, Player.EVENT_PLAYBACK_STATE_CHANGED, Player.EVENT_MEDIA_ITEM_TRANSITION, Player.EVENT_PLAYER_ERROR, Player.EVENT_POSITION_DISCONTINUITY)) {
                // Chosen before the account went and ready only now.
                if (current?.current == false) { drop(); return }
                // Stopping saves straight away; while playing, now and then.
                report(force = events.contains(Player.EVENT_IS_PLAYING_CHANGED) && !exo.isPlaying)
                if (events.containsAny(Player.EVENT_IS_PLAYING_CHANGED, Player.EVENT_MEDIA_ITEM_TRANSITION)) Panels.redrawAll(this@PlaybackService)
                if (exo.isPlaying && !ticking) { ticking = true; main.postDelayed(tick, TICK_MS) }
            }
            if (events.contains(Player.EVENT_PLAYBACK_STATE_CHANGED) && exo.playbackState == Player.STATE_ENDED && exo.playWhenReady) playNext()
        }

        override fun onPlayWhenReadyChanged(playWhenReady: Boolean, reason: Int) { if (!playWhenReady) advance++ }

        /** The episode before was replaced: its last position is the one it had then. */
        override fun onPositionDiscontinuity(old: Player.PositionInfo, new: Player.PositionInfo, reason: Int) {
            val before = old.mediaItem?.localConfiguration?.tag as? Loaded ?: return
            if (before === new.mediaItem?.localConfiguration?.tag || dropping) return
            save(before, old.positionMs / 1000.0, before.duration, force = true, playing = false)
            if (current == null) PlaybackStore.last(this@PlaybackService)?.let { PlaybackStore.setLast(this@PlaybackService, it.copy(playing = false)) }
        }

        override fun onPlayerError(error: PlaybackException) { Log.i(TAG, "Can't play: ${error.errorCodeName}") }
    }

    /** Everything that happens passes through here: the tally, the moves, the position, the page. */
    private fun report(force: Boolean) {
        val loaded = current
        if (loaded != null && !dropping) {
            val ended = exo.playbackState == Player.STATE_ENDED
            duration()?.let { loaded.duration = it }
            loaded.session?.let { s ->
                s.tally.report(position(), duration(), exo.isPlaying, SystemClock.elapsedRealtime(), exo.playbackParameters.speed)
                move(s, ended)
            }
            if (exo.isPlaying || force) save(loaded, position(), duration(), force, exo.isPlaying)
        }
        onState?.invoke()
    }

    private fun move(s: Listening, ended: Boolean) {
        // The account it was listened to for is gone, whatever is loaded now.
        if (s.since != WidgetData.generation) return
        val due = s.due(ended) ?: return
        PlaybackStore.add(this, due)
        io.execute {
            val outcome = PlaybackSync.send(applicationContext)[due]
            main.post {
                s.answered(due, outcome)
                if (instance === this) move(s, ended)
            }
        }
    }

    private fun save(loaded: Loaded, position: Double, duration: Double?, force: Boolean, playing: Boolean) {
        if (!loaded.current) return
        val now = System.currentTimeMillis()
        val last = PlaybackStore.last(this)
        if (force || last == null || last.id != loaded.episode.id || now - lastShown >= PlaybackLogic.SAVE_EVERY_MS) {
            lastShown = now
            val e = loaded.episode
            PlaybackStore.setLast(this, PlaybackStore.Last(loaded.accountId, e.id, e.title, e.sourceTitle, picture(e), e.url?.takeIf { it.startsWith("https:", ignoreCase = true) }, loaded.queue, position, duration, playing, PlaybackSync.now()))
        }
        if (!PlaybackLogic.shouldSave(loaded.saved, position, now, force)) return
        loaded.saved = PlaybackLogic.Saved(now, position)
        // Kept on the device first, so it survives a failed request or the app being stopped.
        val p = PlaybackStore.Position(loaded.accountId, loaded.episode.id, position, duration, PlaybackSync.now())
        PlaybackStore.put(this, p)
        onPosition?.invoke(p)
        if (!io.isShutdown) io.execute { PlaybackSync.send(applicationContext) }
    }

    private var lastShown = 0L

    // ---- what plays next

    /** At the end of an episode, the first one after it in its list that can play and that the person isn't done with. */
    private fun playNext() {
        val done = current ?: return
        if (advancing === done || done.queue.isEmpty()) return
        advancing = done
        val wanted = advance
        val wake = getSystemService(PowerManager::class.java).newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "purss:next")
        wake.setReferenceCounted(false)
        // The player lets go of its own lock at the end; this one holds until the next episode plays.
        wake.acquire(FIND_NEXT_MS)
        io.execute {
            val next = try { signedIn { findNext(done.queue) { advance != wanted } } } catch (e: Exception) { null }
            main.post {
                if (advancing === done) advancing = null
                if (next != null && instance === this && advance == wanted && current === done && next.current && exo.playbackState == Player.STATE_ENDED) {
                    exo.setMediaItem(mediaItem(next), next.startMs)
                    exo.prepare()
                    exo.play()
                }
                wake.release()
            }
        }
    }

    private fun findNext(queue: List<String>, stopped: () -> Boolean): Loaded? {
        val since = WidgetData.generation
        val account = Account.current(this) ?: return null
        val episodes = Episodes(this, account)
        val until = SystemClock.elapsedRealtime() + FIND_NEXT_MS
        for ((i, id) in queue.withIndex()) {
            if (stopped() || SystemClock.elapsedRealtime() > until) return null
            val p = try { episodes.load(id) } catch (e: Episodes.Unavailable) { null } ?: continue
            if (p.file == null && !p.episode.playsNext || p.episode.workflow == "finished" || p.episode.workflow == "ignored") continue
            return loaded(account, p, queue.drop(i + 1), since)
        }
        return null
    }

    // ---- media items

    private fun loaded(account: Account, p: Episodes.Playable, queue: List<String>, since: Long): Loaded {
        val e = p.episode
        return Loaded(account.accountId, withPicture(e), p.file != null, p.file?.let { Uri.fromFile(it).toString() } ?: e.url!!, queue, PlaybackLogic.resumePoint(e.position, e.duration), since)
    }

    /** An episode without a picture of its own has its show's. On the io thread. */
    private fun withPicture(e: PlaybackLogic.Episode): PlaybackLogic.Episode =
        if (e.imageUrl?.let { PlaybackLogic.isPicture(it) } == true) e else e.copy(imageUrl = icons?.get(e.sourceId))

    private fun picture(e: PlaybackLogic.Episode) = e.imageUrl?.takeIf { PlaybackLogic.isPicture(it) }

    private fun metadata(e: PlaybackLogic.Episode): MediaMetadata.Builder = MediaMetadata.Builder()
        .setTitle(e.title).setArtist(e.sourceTitle).setSubtitle(e.sourceTitle)
        .setArtworkUri(Artwork.uri(this, picture(e)))
        .setMediaType(MediaMetadata.MEDIA_TYPE_PODCAST_EPISODE)
        .setIsBrowsable(false).setIsPlayable(true)

    private fun mediaItem(l: Loaded): MediaItem = MediaItem.Builder()
        .setMediaId(PlaybackLogic.mediaId("episode", l.episode.id)).setUri(l.url).setTag(l).setMediaMetadata(metadata(l.episode).build()).build()

    private fun row(list: String, e: PlaybackLogic.Episode): MediaItem {
        val extras = Bundle()
        val status = when {
            e.workflow == "finished" -> MediaConstants.EXTRAS_VALUE_COMPLETION_STATUS_FULLY_PLAYED
            e.workflow == "inprogress" -> MediaConstants.EXTRAS_VALUE_COMPLETION_STATUS_PARTIALLY_PLAYED
            else -> MediaConstants.EXTRAS_VALUE_COMPLETION_STATUS_NOT_PLAYED
        }
        extras.putInt(MediaConstants.EXTRAS_KEY_COMPLETION_STATUS, status)
        return MediaItem.Builder().setMediaId(PlaybackLogic.mediaId(list, e.id)).setMediaMetadata(metadata(withPicture(e)).setExtras(extras).build()).build()
    }

    private fun folder(id: String, name: Int): MediaItem = MediaItem.Builder().setMediaId(id).setMediaMetadata(
        MediaMetadata.Builder().setTitle(getString(name)).setIsBrowsable(true).setIsPlayable(false).setMediaType(MediaMetadata.MEDIA_TYPE_FOLDER_PODCASTS)
            .setArtworkUri(Uri.parse("android.resource://$packageName/drawable/${icon(id)}")).build(),
    ).build()

    /** By name: car apps crash on a numeric resource address. */
    private fun icon(list: String) = when (list) {
        PlaybackLogic.CONTINUE -> "ic_car_continue"
        PlaybackLogic.TO_LISTEN -> "ic_car_to_listen"
        PlaybackLogic.NEW -> "ic_car_new"
        else -> "ic_car_downloads"
    }

    // ---- the car

    private class NotConnected : Exception()

    private fun <T> onIo(work: Callable<T>): ListenableFuture<T> {
        val future = SettableFuture.create<T>()
        try {
            io.execute { try { future.set(work.call()) } catch (e: Throwable) { future.setException(e) } }
        } catch (e: java.util.concurrent.RejectedExecutionException) { future.setException(e) }
        return future
    }

    private fun account() = Account.current(this) ?: throw NotConnected()

    /** The PURSS refusing the token here is what it is anywhere else: nothing of the account stays. */
    private fun <T> signedIn(work: () -> T): T {
        val since = WidgetData.generation
        return try { work() } catch (e: Refused) {
            WidgetData.lost(applicationContext, since)
            throw NotConnected()
        }
    }

    private fun error(e: Throwable): SessionError = when (e) {
        is NotConnected -> SessionError(SessionError.ERROR_SESSION_AUTHENTICATION_EXPIRED, getString(R.string.car_not_connected))
        else -> SessionError(SessionError.ERROR_IO, getString(R.string.car_unreachable))
    }

    /** A library answer, with the reason when there is none. */
    private fun <T : Any> answer(controller: MediaSession.ControllerInfo, work: () -> LibraryResult<T>): ListenableFuture<LibraryResult<T>> {
        if (!Callers.mayBrowse(this, controller)) return Futures.immediateFuture(LibraryResult.ofError(SessionError.ERROR_PERMISSION_DENIED))
        return onIo { try { signedIn(work) } catch (e: Exception) { LibraryResult.ofError(error(e)) } }
    }

    private fun list(name: String): List<PlaybackLogic.Episode> {
        val episodes = Episodes(this, account())
        if (icons == null && name != PlaybackLogic.DOWNLOADS) icons = try { episodes.icons() } catch (e: java.io.IOException) { null }
        val found = episodes.list(name)
        lists[name] = found.map { it.id }
        return found
    }

    private fun search(query: String): List<PlaybackLogic.Episode> {
        val episodes = Episodes(this, account())
        if (icons == null) icons = try { episodes.icons() } catch (e: java.io.IOException) { null }
        val found = episodes.search(query).take(SEARCH_KEPT)
        lists[PlaybackLogic.SEARCH] = found.map { it.id }
        return found
    }

    private fun page(items: List<MediaItem>, page: Int, size: Int): ImmutableList<MediaItem> {
        val from = minOf(items.size.toLong(), page.toLong() * size).toInt()
        return ImmutableList.copyOf(items.subList(from, minOf(items.size.toLong(), from.toLong() + size).toInt()))
    }

    private fun chosen(mediaId: String): Loaded {
        val id = PlaybackLogic.itemOf(mediaId) ?: throw Episodes.Unavailable()
        val since = WidgetData.generation
        val account = account()
        val name = PlaybackLogic.listOf(mediaId)
        // The car may show a list read before the service was last started.
        if (name in PlaybackLogic.LISTS && name !in lists) try { list(name) } catch (e: java.io.IOException) { /* it plays without what comes after */ }
        val p = Episodes(this, account).load(id) ?: throw Episodes.Unavailable()
        return loaded(account, p, PlaybackLogic.after(id, lists[name] ?: emptyList()), since)
    }

    /** "Play … on PURSS": the first episode found and the rest of what was found after it. Nothing named: go on where it was left. */
    private fun spoken(query: String): Loaded {
        if (query.isBlank()) return goOn()
        val found = search(query).filter { it.workflow != "ignored" }
        val first = found.firstOrNull { it.workflow != "finished" } ?: found.firstOrNull() ?: throw Episodes.Unavailable()
        return chosen(PlaybackLogic.mediaId(PlaybackLogic.SEARCH, first.id))
    }

    private fun goOn(): Loaded {
        val since = WidgetData.generation
        val account = account()
        val last = PlaybackStore.last(this)?.takeIf { it.accountId == account.accountId }
        if (last != null) {
            val p = try { Episodes(this, account).load(last.id) } catch (e: Episodes.Unavailable) { null }
            if (p != null && p.episode.workflow != "finished") return loaded(account, p, last.queue, since)
            findNext(last.queue) { false }?.let { return it }
        }
        for (name in listOf(PlaybackLogic.CONTINUE, PlaybackLogic.TO_LISTEN, PlaybackLogic.NEW, PlaybackLogic.DOWNLOADS)) {
            val found = try { list(name) } catch (e: java.io.IOException) { continue }
            found.firstOrNull { it.workflow != "finished" && it.workflow != "ignored" }?.let { return chosen(PlaybackLogic.mediaId(name, it.id)) }
        }
        throw Episodes.Unavailable()
    }

    /** Reads the state of an episode that plays from what was kept here, so that listening to it moves it as ever. */
    private fun listenAgain(l: Loaded) {
        io.execute {
            val fresh = try { signedIn { Account.current(this)?.let { Episodes(this, it).load(l.episode.id) } } } catch (e: Exception) { null } ?: return@execute
            main.post { if (l.session == null && l.current && PlaybackLogic.canMove(fresh.episode.workflow)) l.session = Listening(l.accountId, fresh.episode, l.since) }
        }
    }

    private fun start(controller: MediaSession.ControllerInfo, work: () -> Loaded): ListenableFuture<MediaSession.MediaItemsWithStartPosition> {
        if (!Callers.mayBrowse(this, controller)) return Futures.immediateFailedFuture(UnsupportedOperationException())
        return onIo {
            try {
                val l = signedIn(work)
                MediaSession.MediaItemsWithStartPosition(listOf(mediaItem(l)), 0, l.startMs)
            } catch (e: Exception) {
                val shown = error(e)
                main.post { session?.sendError(controller, shown) }
                throw e
            }
        }
    }

    private val callback = object : MediaLibrarySession.Callback {
        /** Media3 lets any app connect, see what plays and control it. */
        override fun onConnect(session: MediaSession, controller: MediaSession.ControllerInfo): MediaSession.ConnectionResult =
            if (Callers.mayConnect(this@PlaybackService, controller)) super.onConnect(session, controller)
            else MediaSession.ConnectionResult.reject()

        override fun onGetLibraryRoot(session: MediaLibrarySession, browser: MediaSession.ControllerInfo, params: LibraryParams?): ListenableFuture<LibraryResult<MediaItem>> {
            if (!Callers.mayBrowse(this@PlaybackService, browser)) return Futures.immediateFuture(LibraryResult.ofError(SessionError.ERROR_PERMISSION_DENIED))
            val extras = Bundle()
            extras.putInt(MediaConstants.EXTRAS_KEY_CONTENT_STYLE_PLAYABLE, MediaConstants.EXTRAS_VALUE_CONTENT_STYLE_LIST_ITEM)
            val root = MediaItem.Builder().setMediaId(PlaybackLogic.ROOT).setMediaMetadata(MediaMetadata.Builder().setTitle(getString(R.string.app_name)).setIsBrowsable(true).setIsPlayable(false).build()).build()
            return Futures.immediateFuture(LibraryResult.ofItem(root, LibraryParams.Builder().setExtras(extras).build()))
        }

        override fun onGetChildren(session: MediaLibrarySession, browser: MediaSession.ControllerInfo, parentId: String, page: Int, pageSize: Int, params: LibraryParams?): ListenableFuture<LibraryResult<ImmutableList<MediaItem>>> =
            answer(browser) {
                when (parentId) {
                    PlaybackLogic.ROOT -> {
                        account()
                        LibraryResult.ofItemList(listOf(
                            folder(PlaybackLogic.CONTINUE, R.string.car_continue_listening), folder(PlaybackLogic.TO_LISTEN, R.string.car_to_listen),
                            folder(PlaybackLogic.NEW, R.string.car_new_episodes), folder(PlaybackLogic.DOWNLOADS, R.string.car_downloads),
                        ), params)
                    }
                    in PlaybackLogic.LISTS -> LibraryResult.ofItemList(page(list(parentId).map { row(parentId, it) }, page, pageSize), params)
                    else -> LibraryResult.ofError(SessionError.ERROR_BAD_VALUE)
                }
            }

        override fun onGetItem(session: MediaLibrarySession, browser: MediaSession.ControllerInfo, mediaId: String): ListenableFuture<LibraryResult<MediaItem>> =
            answer(browser) {
                val id = PlaybackLogic.itemOf(mediaId)?.takeIf { mediaId.contains('/') }
                val p = id?.let { Episodes(this@PlaybackService, account()).load(it) }
                if (p == null) LibraryResult.ofError(SessionError.ERROR_BAD_VALUE) else LibraryResult.ofItem(row(PlaybackLogic.listOf(mediaId), p.episode), null)
            }

        override fun onSearch(session: MediaLibrarySession, browser: MediaSession.ControllerInfo, query: String, params: LibraryParams?): ListenableFuture<LibraryResult<Void>> =
            answer(browser) {
                val n = search(query).size
                main.post { if (instance === this@PlaybackService) session.notifySearchResultChanged(browser, query, n, params) }
                LibraryResult.ofVoid(params)
            }

        override fun onGetSearchResult(session: MediaLibrarySession, browser: MediaSession.ControllerInfo, query: String, page: Int, pageSize: Int, params: LibraryParams?): ListenableFuture<LibraryResult<ImmutableList<MediaItem>>> =
            answer(browser) { LibraryResult.ofItemList(page(search(query).map { row(PlaybackLogic.SEARCH, it) }, page, pageSize), params) }

        override fun onSetMediaItems(mediaSession: MediaSession, controller: MediaSession.ControllerInfo, mediaItems: MutableList<MediaItem>, startIndex: Int, startPositionMs: Long): ListenableFuture<MediaSession.MediaItemsWithStartPosition> {
            val item = mediaItems.firstOrNull() ?: return Futures.immediateFailedFuture(UnsupportedOperationException())
            advance++
            val query = item.requestMetadata.searchQuery
            return start(controller) { if (query != null) spoken(query) else chosen(item.mediaId) }
        }

        override fun onAddMediaItems(mediaSession: MediaSession, controller: MediaSession.ControllerInfo, mediaItems: MutableList<MediaItem>): ListenableFuture<MutableList<MediaItem>> =
            Futures.immediateFailedFuture(UnsupportedOperationException())

        /** The play button of a headset, a car or the system while nothing is loaded: go on where it was left. */
        override fun onPlaybackResumption(mediaSession: MediaSession, controller: MediaSession.ControllerInfo, isForPlayback: Boolean): ListenableFuture<MediaSession.MediaItemsWithStartPosition> {
            // From what is kept here, without waiting for the network: the system gives a started service only seconds to play.
            val last = PlaybackStore.last(this@PlaybackService) ?: return Futures.immediateFailedFuture(UnsupportedOperationException())
            if (isForPlayback) {
                val l = kept(this@PlaybackService) ?: return Futures.immediateFailedFuture(UnsupportedOperationException())
                listenAgain(l)
                return Futures.immediateFuture(MediaSession.MediaItemsWithStartPosition(listOf(mediaItem(l)), 0, l.startMs))
            }
            val shown = MediaItem.Builder().setMediaId(PlaybackLogic.mediaId("episode", last.id)).setMediaMetadata(
                MediaMetadata.Builder().setTitle(last.title).setArtist(last.sourceTitle).setArtworkUri(Artwork.uri(this@PlaybackService, last.imageUrl)).setIsPlayable(true).setIsBrowsable(false).build(),
            ).build()
            return Futures.immediateFuture(MediaSession.MediaItemsWithStartPosition(listOf(shown), 0, (last.position * 1000).toLong()))
        }
    }

    /** "Next" and "previous" (a headset's double press, a car's buttons) skip within the episode, as in the app. */
    private class SkipWithinEpisode(player: Player) : ForwardingSimpleBasePlayer(player) {
        override fun getState(): State {
            val state = super.getState()
            return state.buildUpon().setAvailableCommands(
                state.availableCommands.buildUpon().addAll(
                    Player.COMMAND_SEEK_TO_NEXT, Player.COMMAND_SEEK_TO_NEXT_MEDIA_ITEM, Player.COMMAND_SEEK_TO_PREVIOUS, Player.COMMAND_SEEK_TO_PREVIOUS_MEDIA_ITEM,
                ).build(),
            ).build()
        }

        override fun handleSeek(mediaItemIndex: Int, positionMs: Long, seekCommand: Int): ListenableFuture<*> = when (seekCommand) {
            Player.COMMAND_SEEK_TO_NEXT, Player.COMMAND_SEEK_TO_NEXT_MEDIA_ITEM -> { player.seekForward(); Futures.immediateVoidFuture() }
            Player.COMMAND_SEEK_TO_PREVIOUS, Player.COMMAND_SEEK_TO_PREVIOUS_MEDIA_ITEM -> { player.seekBack(); Futures.immediateVoidFuture() }
            else -> super.handleSeek(mediaItemIndex, positionMs, seekCommand)
        }
    }
}

/** A headset's or car's play button while the app isn't running: the service is started only for something it can play. */
@OptIn(UnstableApi::class)
class PlayButton : MediaButtonReceiver() {
    override fun shouldStartForegroundService(context: Context, intent: Intent): Boolean = PlaybackService.canGoOn(context)
}
