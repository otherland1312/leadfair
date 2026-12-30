// @relation(REQ-F-103, scope=file)
package app.leadfair.cardcapture

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import java.io.File
import java.security.KeyStore
import java.security.SecureRandom
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/**
 * Card images at rest: every stored card (full crop and list thumbnail) is
 * AES-256-GCM encrypted with a non-exportable Android Keystore key; files are named by a random id,
 * never by anything from the card. JS sees opaque `leadfaircard://<id>` references, never a path.
 *
 * Lifecycle: the full image is deleted as soon as it has been attached to the lead (it then lives only
 * in the SQLCipher database until the upload is acknowledged and the next sync replaces the row,
 * which carries no image); the thumbnail lives as long as the lead is on the phone (sweep) and at
 * most THUMB_MAX_AGE_MS; `wipeAll` (sign-out, remote wipe) deletes every file AND the key, so any file
 * left behind by a crash is unreadable (crypto-shredding).
 */
object CardStore {
  private const val ALIAS = "leadfair.cards.v1"
  const val SCHEME = "leadfaircard://"
  const val THUMB_MAX_AGE_MS = 90L * 24 * 3600 * 1000 // default card-image retention
  private val random = SecureRandom()

  fun dir(context: Context): File = File(context.filesDir, "cards").apply { mkdirs() }

  private fun key(create: Boolean): SecretKey? {
    val ks = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
    (ks.getKey(ALIAS, null) as? SecretKey)?.let { return it }
    if (!create) return null
    val gen = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore")
    gen.init(
      KeyGenParameterSpec.Builder(ALIAS, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
        .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
        .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
        .setKeySize(256)
        .build()
    )
    return gen.generateKey()
  }

  private fun file(context: Context, id: String, thumb: Boolean): File {
    require(Regex("^[0-9a-f-]{36}$").matches(id)) { "bad id" }
    return File(dir(context), if (thumb) "$id.thumb.enc" else "$id.enc")
  }

  fun idOf(ref: String): String? = if (ref.startsWith(SCHEME)) ref.removePrefix(SCHEME).takeIf { Regex("^[0-9a-f-]{36}$").matches(it) } else null

  fun ref(id: String) = "$SCHEME$id"

  fun write(context: Context, id: String, jpeg: ByteArray, thumb: Boolean = false) {
    val c = Cipher.getInstance("AES/GCM/NoPadding")
    c.init(Cipher.ENCRYPT_MODE, key(true))
    val out = c.iv + c.doFinal(jpeg)
    val f = file(context, id, thumb)
    val tmp = File(f.parentFile, f.name + ".tmp")
    tmp.writeBytes(out)
    tmp.renameTo(f)
  }

  fun read(context: Context, id: String, thumb: Boolean = false): ByteArray? {
    val f = file(context, id, thumb)
    if (!f.isFile) return null
    val k = key(false) ?: return null
    val all = f.readBytes()
    if (all.size < 28) return null
    val c = Cipher.getInstance("AES/GCM/NoPadding")
    c.init(Cipher.DECRYPT_MODE, k, GCMParameterSpec(128, all, 0, 12))
    return c.doFinal(all, 12, all.size - 12)
  }

  fun readBase64(context: Context, id: String, thumb: Boolean = false): String? = read(context, id, thumb)?.let { Base64.encodeToString(it, Base64.NO_WRAP) }

  /** Delete the full image (after it was attached to the lead); the thumbnail stays. */
  fun deleteFull(context: Context, id: String) = file(context, id, false).delete()

  fun delete(context: Context, id: String) {
    file(context, id, false).delete()
    file(context, id, true).delete()
  }

  /** Ids with any file on disk. */
  fun ids(context: Context): Set<String> = dir(context).listFiles()?.mapNotNull { Regex("^([0-9a-f-]{36})(\\.thumb)?\\.enc$").find(it.name)?.groupValues?.get(1) }?.toSet() ?: emptySet()

  fun fullCount(context: Context): Int = dir(context).listFiles()?.count { it.name.endsWith(".enc") && !it.name.endsWith(".thumb.enc") } ?: 0

  /** Delete files of leads that are gone (undo, erasure, retention, wipe on the server) and old thumbnails. */
  fun sweep(context: Context, keep: Set<String>, now: Long = System.currentTimeMillis()): Int {
    var n = 0
    for (f in dir(context).listFiles() ?: emptyArray()) {
      val id = Regex("^([0-9a-f-]{36})(\\.thumb)?\\.enc(\\.tmp)?$").find(f.name)?.groupValues?.get(1)
      val tooOld = f.name.endsWith(".thumb.enc") && now - f.lastModified() > THUMB_MAX_AGE_MS
      if (id == null || id !in keep || tooOld || f.name.endsWith(".tmp")) {
        if (f.delete()) n++
      }
    }
    return n
  }

  /** Sign-out / remote wipe: every file and the key (crypto-shred). Also the share/import staging dir. */
  fun wipeAll(context: Context) {
    dir(context).deleteRecursively()
    File(context.cacheDir, "shared").deleteRecursively()
    runCatching { KeyStore.getInstance("AndroidKeyStore").apply { load(null) }.deleteEntry(ALIAS) }
  }

  /** Fixture-build probe: true when any stored file starts with the JPEG magic (= stored in plaintext). */
  fun anyPlaintext(context: Context): Boolean = dir(context).listFiles()?.any { f ->
    f.isFile && f.inputStream().use { s -> val b = ByteArray(2); s.read(b) == 2 && b[0] == 0xFF.toByte() && b[1] == 0xD8.toByte() }
  } ?: false

  fun newId(): String {
    val b = ByteArray(16).also { random.nextBytes(it) }
    b[6] = (b[6].toInt() and 0x0f or 0x40).toByte()
    b[8] = (b[8].toInt() and 0x3f or 0x80).toByte()
    val h = b.joinToString("") { "%02x".format(it) }
    return "${h.substring(0, 8)}-${h.substring(8, 12)}-${h.substring(12, 16)}-${h.substring(16, 20)}-${h.substring(20)}"
  }
}
