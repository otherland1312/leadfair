package app.leadfair.cardcapture

import android.content.Context
import android.graphics.ImageFormat
import android.graphics.Rect
import android.graphics.YuvImage
import android.os.Build
import java.io.File
import java.io.FileOutputStream
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicInteger

/**
 * Developer switch "record analysis frames" (hidden dev menu, off by default; for capture tuning).
 * `adb shell screenrecord` records the screen, not the camera's analysis feed, so the replay harness
 * (ReplayHarness `clip`) cannot use it. When armed, the next N analysed frames of card mode are saved as
 * JPEG (quality 92, sensor orientation) into the app-specific external dir `files/frames/clip-<time>/`
 * named `f<index>_<t>ms_r<rotation>.jpg`, plus `clip.json`. Pull with `e2e/capture/tools/pull-frames.sh`.
 * The frames show real cards (personal data): only on the developer's own device, deleted from the dev menu, by
 * `wipeAll` (sign-out / remote wipe) and on uninstall. Never active unless armed by hand.
 */
object FrameRecorder {
  private val remaining = AtomicInteger(0)
  private val pending = AtomicInteger(0)
  private val writer = Executors.newSingleThreadExecutor()
  @Volatile private var dir: File? = null
  @Volatile private var index = 0
  @Volatile private var t0 = 0L
  @Volatile var lastClip: String? = null
    private set

  fun root(context: Context): File = File(context.getExternalFilesDir(null), "frames")

  /** Arm for the next `n` analysed frames (a new clip folder). */
  fun arm(context: Context, n: Int) {
    val d = File(root(context), "clip-" + java.text.SimpleDateFormat("yyyyMMdd-HHmmss", java.util.Locale.ROOT).format(java.util.Date()))
    d.mkdirs()
    dir = d
    index = 0
    t0 = 0
    lastClip = d.name
    remaining.set(n.coerceIn(1, 600))
  }

  fun stop() = remaining.set(0)

  fun status(context: Context): Map<String, Any?> {
    val clips = root(context).listFiles()?.filter { it.isDirectory }?.sortedBy { it.name } ?: emptyList()
    return mapOf(
      "recording" to (remaining.get() > 0 || pending.get() > 0),
      "remaining" to remaining.get(),
      "clips" to clips.size,
      "frames" to clips.sumOf { c -> c.listFiles()?.count { it.name.endsWith(".jpg") } ?: 0 },
      "lastClip" to lastClip,
      "path" to root(context).absolutePath,
    )
  }

  fun deleteAll(context: Context): Boolean {
    remaining.set(0)
    return root(context).deleteRecursively()
  }

  /** Analysis thread: called with every card-mode frame; copies only while armed. */
  fun offer(f: Frame, analysisMs: Long) {
    if (remaining.get() <= 0) return
    if (remaining.decrementAndGet() < 0) return
    val d = dir ?: return
    if (t0 == 0L) t0 = f.tMs
    val i = index++
    val snap = f.snapshot()
    val last = remaining.get() == 0
    pending.incrementAndGet()
    writer.execute {
      try {
        val yuv = YuvImage(snap.nv21, ImageFormat.NV21, snap.width, snap.height, null)
        FileOutputStream(File(d, "f%05d_%dms_r%d.jpg".format(i, snap.tMs - t0, snap.rotation))).use { yuv.compressToJpeg(Rect(0, 0, snap.width, snap.height), 92, it) }
        if (i == 0 || last) {
          File(d, "clip.json").writeText(
            """{"card": true, "device": "${Build.MANUFACTURER} ${Build.MODEL}", "width": ${snap.width}, "height": ${snap.height}, "rotation": ${snap.rotation}, "frames": ${i + 1}, "analysisMsFirst": $analysisMs, "note": "set inViewMs to the time (ms) the card is fully in view and held; card=false for card-free scenes"}"""
          )
        }
      } catch (e: Exception) {
        // a full disk ends the clip; nothing else to do
        remaining.set(0)
      } finally {
        pending.decrementAndGet()
      }
    }
  }
}
