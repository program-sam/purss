package app.purss.playback

import android.content.ContentProvider
import android.content.ContentValues
import android.content.Context
import android.net.Uri
import android.os.ParcelFileDescriptor
import app.purss.device.StoredConnection
import java.io.File
import java.io.FileNotFoundException
import java.net.HttpURLConnection
import java.net.URL
import java.security.MessageDigest

/**
 * Episodes' pictures for the car, the notification and the lock screen, which take pictures only from the app itself
 * (`content://`). An address is handed out as a key made with a secret of this installation, so nobody can ask for a picture
 * they weren't given. Fetched when asked for and kept in the cache: a publisher's over https, a show's icon from the connected PURSS.
 */
class Artwork : ContentProvider() {
    companion object {
        private const val MAX_BYTES = 5 * 1024 * 1024
        private const val MAX_FILES = 400
        private const val SALT = "salt"

        private fun dir(ctx: Context) = File(ctx.cacheDir, "artwork").apply { mkdirs() }

        private fun key(ctx: Context, address: String): String {
            val prefs = ctx.getSharedPreferences("purss.artwork", Context.MODE_PRIVATE)
            val salt = synchronized(this) { prefs.getString(SALT, null) ?: java.util.UUID.randomUUID().toString().also { prefs.edit().putString(SALT, it).commit() } }
            return MessageDigest.getInstance("SHA-256").digest("$salt $address".toByteArray()).joinToString("") { "%02x".format(it) }.take(40)
        }

        fun uri(ctx: Context, address: String?): Uri? {
            if (address == null || !PlaybackLogic.isPicture(address)) return null
            val k = key(ctx, address)
            try {
                val f = File(dir(ctx), "$k.url")
                if (!f.exists()) f.writeText(address)
            } catch (e: java.io.IOException) { return null }
            return Uri.parse("content://${ctx.packageName}.artwork/$k")
        }

        fun wipe(ctx: Context) { dir(ctx).deleteRecursively() }
    }

    override fun onCreate() = true

    override fun openFile(uri: Uri, mode: String): ParcelFileDescriptor {
        val ctx = context ?: throw FileNotFoundException()
        val key = uri.lastPathSegment?.takeIf { mode == "r" && Regex("^[0-9a-f]{40}$").matches(it) } ?: throw FileNotFoundException()
        val image = File(dir(ctx), "$key.img")
        if (!image.exists()) {
            val address = try { File(dir(ctx), "$key.url").readText() } catch (e: java.io.IOException) { throw FileNotFoundException() }
            try { fetch(ctx, address, image) } catch (e: java.io.IOException) { throw FileNotFoundException() }
        }
        return ParcelFileDescriptor.open(image, ParcelFileDescriptor.MODE_READ_ONLY)
    }

    private fun fetch(ctx: Context, address: String, into: File) {
        val conn = if (PlaybackLogic.isIcon(address)) {
            val c = StoredConnection.read(ctx) ?: throw FileNotFoundException()
            (URL(c.origin + address).openConnection() as HttpURLConnection).apply { setRequestProperty("Authorization", "Bearer ${c.token}"); instanceFollowRedirects = false }
        } else URL(address).openConnection() as HttpURLConnection
        try {
            conn.connectTimeout = 10_000
            conn.readTimeout = 15_000
            if (conn.responseCode != 200 || conn.contentType?.startsWith("image/", ignoreCase = true) != true) throw FileNotFoundException()
            val part = File.createTempFile("art", ".part", dir(ctx))
            try {
                conn.inputStream.use { input ->
                    part.outputStream().use { output ->
                        val buffer = ByteArray(16 * 1024)
                        var total = 0
                        while (true) {
                            val n = input.read(buffer)
                            if (n < 0) break
                            total += n
                            if (total > MAX_BYTES) throw FileNotFoundException()
                            output.write(buffer, 0, n)
                        }
                    }
                }
                if (!part.renameTo(into)) throw FileNotFoundException()
            } finally { part.delete() }
        } finally { conn.disconnect() }
        prune(ctx)
    }

    private fun prune(ctx: Context) {
        val images = dir(ctx).listFiles { f -> f.name.endsWith(".img") } ?: return
        if (images.size > MAX_FILES) images.sortedBy { it.lastModified() }.take(images.size - MAX_FILES).forEach { it.delete() }
    }

    override fun getType(uri: Uri) = "image/*"
    override fun query(uri: Uri, p: Array<out String>?, s: String?, a: Array<out String>?, o: String?) = null
    override fun insert(uri: Uri, values: ContentValues?) = null
    override fun delete(uri: Uri, s: String?, a: Array<out String>?) = 0
    override fun update(uri: Uri, v: ContentValues?, s: String?, a: Array<out String>?) = 0
}
