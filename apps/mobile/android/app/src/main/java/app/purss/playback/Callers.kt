package app.purss.playback

import android.content.Context
import android.content.pm.PackageManager
import android.os.Build
import android.os.Process
import androidx.media3.session.MediaSession
import java.security.MessageDigest

/**
 * Who may read the account's lists through the player service, which every app on the phone can reach: PURSS itself, the
 * system and what it trusts with media, and the car apps by the certificates they are signed with (Google's published list,
 * android/uamp `allowed_media_browser_callers.xml`). Anyone else gets nothing. The caller's uid decides, not the name it gives.
 */
object Callers {
    private val CAR_APPS = mapOf(
        "com.google.android.projection.gearhead" to setOf(
            "fdb00c43dbde8b51cb312aa81d3b5fa17713adb94b28f598d77f8eb89daceedf",
            "1ca8dcc0bed3cbd872d2cb791200c0292ca9975768a82d676b8b424fb65b5295",
        ),
        "com.google.android.googlequicksearchbox" to setOf("f0fd6c5b410f25cb25c3b53346c8972fae30f8ee7411df910480ad6b2d60db83"),
        "com.google.android.carassistant" to setOf("74b6fbf710e8d90d44d340125889b42306a62c4379d0e5a66220e3a68abf90e2"),
    )

    fun mayBrowse(ctx: Context, controller: MediaSession.ControllerInfo): Boolean {
        val uid = controller.uid
        if (uid == Process.myUid() || uid == Process.SYSTEM_UID || controller.isTrusted) return true
        val pm = ctx.packageManager
        val packages = pm.getPackagesForUid(uid) ?: return false
        return packages.any { name ->
            pm.checkSignatures("android", name) == PackageManager.SIGNATURE_MATCH || CAR_APPS[name]?.let { known -> digests(pm, name).any { it in known } } == true
        }
    }

    private fun digests(pm: PackageManager, name: String): List<String> = try {
        val signatures = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            pm.getPackageInfo(name, PackageManager.GET_SIGNING_CERTIFICATES).signingInfo?.apkContentsSigners
        } else {
            @Suppress("DEPRECATION") pm.getPackageInfo(name, PackageManager.GET_SIGNATURES).signatures
        }
        // An app signed by several is none of these.
        signatures?.takeIf { it.size == 1 }?.map { s -> MessageDigest.getInstance("SHA-256").digest(s.toByteArray()).joinToString("") { "%02x".format(it) } } ?: emptyList()
    } catch (e: PackageManager.NameNotFoundException) {
        emptyList()
    }
}
