package app.purss.playback

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** The native player's rules, which equal the page's (apps/web/src/player/logic.ts, tally.ts). */
class PlaybackLogicTest {
    @Test fun whereAnEpisodeStartsAndItsEndBegins() {
        assertEquals(0.0, PlaybackLogic.resumePoint(null, null), 0.0)
        assertEquals(98.0, PlaybackLogic.resumePoint(100.0, 600.0), 0.0)
        assertEquals(0.0, PlaybackLogic.resumePoint(4.0, 600.0), 0.0)
        assertEquals(0.0, PlaybackLogic.resumePoint(590.0, 600.0), 0.0)
        assertEquals(98.0, PlaybackLogic.resumePoint(100.0, null), 0.0)
        assertTrue(PlaybackLogic.ended(590.0, 600.0))
        assertFalse(PlaybackLogic.ended(580.0, 600.0) || PlaybackLogic.ended(590.0, null) || PlaybackLogic.ended(null, 600.0))
        assertEquals(480.0, PlaybackLogic.finishPoint(600.0)!!, 0.0)
        assertEquals(3420.0, PlaybackLogic.finishPoint(3600.0)!!, 1e-9)
        assertEquals(60.0, PlaybackLogic.finishPoint(120.0)!!, 0.0)
        assertNull(PlaybackLogic.finishPoint(null))
    }

    @Test fun positionsAreSavedNowAndThen() {
        val last = PlaybackLogic.Saved(0, 100.0)
        assertFalse(PlaybackLogic.shouldSave(null, 0.5, 0, false))
        assertTrue(PlaybackLogic.shouldSave(null, 2.0, 0, false))
        assertFalse(PlaybackLogic.shouldSave(last, 101.0, 60_000, true))
        assertFalse(PlaybackLogic.shouldSave(last, 110.0, 14_000, false))
        assertTrue(PlaybackLogic.shouldSave(last, 110.0, 14_000, true))
        assertTrue(PlaybackLogic.shouldSave(last, 110.0, 15_000, false))
        assertTrue(PlaybackLogic.worthRetrying(null) && PlaybackLogic.worthRetrying(503) && PlaybackLogic.worthRetrying(403))
        assertFalse(PlaybackLogic.worthRetrying(404) || PlaybackLogic.worthRetrying(507))
    }

    private fun listen(t: PlaybackTally, from: Double, seconds: Int, duration: Double?, rate: Float = 1f, start: Long = 0): Long {
        for (i in 0..seconds) t.report(from + i * rate, duration, true, start + i * 1000L, rate)
        return start + seconds * 1000L
    }

    @Test fun onlyRealPlayingCounts() {
        val t = PlaybackTally()
        listen(t, 0.0, 31, 600.0)
        assertEquals(31.0, t.played, 1e-9)
        // A seek to the end adds nothing.
        t.report(595.0, 600.0, true, 32_000, 1f)
        assertFalse(t.playedToTheEnd(false))
        t.report(600.0, 600.0, false, 32_100, 1f)
        assertTrue("it then played a tenth of a second there and ended", t.playedInFinish < 0.2)
        val fast = PlaybackTally()
        listen(fast, 0.0, 10, 600.0, 2f)
        assertEquals(10.0, fast.played, 1e-9)
    }

    @Test fun theEndIsReachedByPlayingInIt() {
        val t = PlaybackTally()
        listen(t, 478.0, 4, 600.0)
        assertFalse(t.playedToTheEnd(false))
        listen(t, 482.0, 1, 600.0, start = 4000)
        assertTrue(t.playedToTheEnd(false))
        val unknown = PlaybackTally()
        val at = listen(unknown, 0.0, 5, null)
        unknown.report(5.2, null, false, at + 200, 1f)
        assertTrue("ran into the end of a file of unknown length", unknown.playedToTheEnd(true))
        val sought = PlaybackTally()
        listen(sought, 0.0, 5, null)
        sought.report(300.0, null, false, 5100, 1f)
        assertFalse(sought.playedToTheEnd(true))
    }

    @Test fun episodesAreAudioWithAPlainIdAndAnHttpsFile() {
        val page = """{"items":[
          {"id":"itm_1","title":" A ","sourceTitle":"S","sourceId":"src_1","imageUrl":null,"workflow":"toread","workflowRevision":4,"revision":9,"media":{"url":"https://x/a.mp3","kind":"audio"}},
          {"id":"itm_2","title":"V","media":{"url":"https://x/v.mp4","kind":"video"}},
          {"id":"itm_3","title":"none","media":null},
          {"id":"../x","title":"bad","media":{"url":"https://x/b.mp3","kind":"audio"}},
          {"id":"itm_4","title":"","media":{"url":"http://x/c.mp3","kind":"audio"}}]}"""
        val found = PlaybackLogic.parsePage(page)
        assertEquals(listOf("itm_1", "itm_4"), found.map { it.id })
        assertEquals("A", found[0].title)
        assertNull(found[0].position)
        assertNull("only over https", found[1].url)
        assertFalse(found[1].playsNext)
        val d = PlaybackLogic.parseDetail("""{"id":"itm_1","title":"A","media":{"url":"https://x/a.mp3","kind":"audio"},"playback":{"positionSeconds":100.5,"durationSeconds":null,"updatedAt":"2026-11-30T10:00:00.000Z"},"workflow":"finished"}""")!!
        assertEquals(100.5, d.position!!, 0.0)
        assertNull(d.duration)
        assertFalse(d.playsNext)
        assertNull(PlaybackLogic.parseDetail("{"))
    }

    @Test fun whatComesAfterIsTheRestOfTheList() {
        assertEquals(listOf("c", "d"), PlaybackLogic.after("b", listOf("a", "b", "c", "d", "c")))
        assertEquals(emptyList<String>(), PlaybackLogic.after("x", listOf("a")))
        assertEquals("tolisten", PlaybackLogic.listOf("tolisten/itm_1"))
        assertEquals("itm_1", PlaybackLogic.itemOf("tolisten/itm_1"))
        assertNull(PlaybackLogic.itemOf("tolisten/../x/.."))
    }

    @Test fun picturesAreHttpsOrTheShowsIcons() {
        assertTrue(PlaybackLogic.isPicture("https://x/a.jpg"))
        assertTrue(PlaybackLogic.isPicture("/api/sources/src_1/icon?v=ab12"))
        assertFalse(PlaybackLogic.isPicture("http://x/a.jpg"))
        assertFalse(PlaybackLogic.isPicture("/api/session"))
        assertEquals(mapOf("src_1" to "/api/sources/src_1/icon?v=ab"), PlaybackLogic.parseIcons("""{"sources":[{"id":"src_1","iconUrl":"/api/sources/src_1/icon?v=ab"},{"id":"src_2","iconUrl":"https://evil/"},{"id":"src_3","iconUrl":null}]}"""))
    }

    @Test fun aShowIsFoundByItsName() {
        val answer = """{"items":[],"sources":[{"id":"src_1","title":"Café Society Extra"},{"id":"src_2","title":"Cafe  society!"},{"id":"src_3","title":"Other"}]}"""
        assertEquals(listOf("src_2", "src_1"), PlaybackLogic.matchingSources(answer, "café society"))
        assertEquals(emptyList<String>(), PlaybackLogic.matchingSources(answer, " "))
    }
}
