package app.leadfair.cardcapture.en1

import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Matrix
import android.os.Handler
import android.os.Looper
import android.util.Log
import android.widget.ImageView
import app.leadfair.cardcapture.Frame
import app.leadfair.cardcapture.FrameSource
import java.io.File
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Fixture frame source (compiled only into fixture builds, source set `src/en1`): fixture JPEGs from the
 * app's en1 dir become camera-shaped frames: the upright image is turned 90° counter-clockwise into
 * "sensor" orientation, converted once to NV21 and delivered with rotationDegrees = 90, like a portrait
 * phone's back camera. So YUV conversion, rotation, warp and timings run the real camera code.
 * Each file is shown for `intervalMs` at ~15 fps. Unreadable files are reported, not skipped silently.
 */
class FixtureSource(
  private val dir: File,
  private val files: List<String>,
  private val intervalMs: Long,
  private val loop: Boolean,
  private val view: ImageView,
  private val onError: (String) -> Unit,
) : FrameSource {
  private val running = AtomicBoolean(false)
  private val exec = Executors.newSingleThreadExecutor()
  private val main = Handler(Looper.getMainLooper())

  // the frame loop owns the executor thread: posted tasks run between frames on that same thread
  private val tasks = java.util.concurrent.ConcurrentLinkedQueue<() -> Unit>()

  override fun post(task: () -> Unit) {
    tasks.add(task)
  }

  private fun drain() {
    while (true) (tasks.poll() ?: return)()
  }

  override fun start(onFrame: (Frame) -> Unit) {
    if (!running.compareAndSet(false, true)) return
    exec.execute {
      drain()
      val cache = HashMap<String, Pair<Bitmap, ByteArray>>()
      var i = 0
      while (running.get() && (loop || i < files.size)) {
        val name = files[i % files.size]
        i++
        val f = File(dir, name).canonicalFile
        // no File.canRead() here: on the emulator's app-specific external storage it can report false for a file the
        // app opens fine (the import path reads the same files); an unreadable file fails the decode below instead
        val bad = if (!f.path.startsWith(dir.canonicalPath + "/")) "outside" else if (!f.isFile) "missing" else null
        if (bad != null) {
          report("en1_unreadable", "$bad $name")
          continue
        }
        val (upright, nv21) = cache.getOrPut(name) {
          val b = BitmapFactory.decodeFile(f.absolutePath) ?: run { report("en1_unreadable", "undecodable $name"); continue }
          val sensor = Bitmap.createBitmap(b, 0, 0, b.width, b.height, Matrix().apply { postRotate(-90f) }, true)
          b to toNv21(sensor)
        }
        val w = upright.height
        val h = upright.width // sensor frame is the upright image turned: w x h swapped
        main.post { view.setImageBitmap(upright) }
        val until = System.currentTimeMillis() + intervalMs
        while (running.get() && System.currentTimeMillis() < until) {
          drain()
          val t0 = System.currentTimeMillis()
          onFrame(Frame(nv21, w, h, 90, t0, name, shared = false))
          // a queued shutter / mode change runs between frames, on this thread
          val spent = System.currentTimeMillis() - t0
          val wait = minOf(until - System.currentTimeMillis(), maxOf(0L, 66 - spent))
          if (wait > 0) Thread.sleep(wait)
        }
        if (cache.size > 8) cache.clear()
      }
    }
  }

  private fun report(code: String, detail: String) {
    Log.w("LeadfairCapture", "fixture source: $code $detail")
    main.post { onError(code) }
  }

  override fun stop() {
    running.set(false)
    exec.shutdown()
  }

  companion object {
    /** RGB -> NV21, BT.601 limited range (what the camera's YUV_420_888 holds). */
    fun toNv21(b: Bitmap): ByteArray {
      val w = b.width and 1.inv()
      val h = b.height and 1.inv()
      val px = IntArray(b.width * b.height)
      b.getPixels(px, 0, b.width, 0, 0, b.width, b.height)
      val out = ByteArray(w * h * 3 / 2)
      var uv = w * h
      for (y in 0 until h) {
        for (x in 0 until w) {
          val c = px[y * b.width + x]
          val r = (c shr 16) and 0xff
          val g = (c shr 8) and 0xff
          val bl = c and 0xff
          out[y * w + x] = (((66 * r + 129 * g + 25 * bl + 128) shr 8) + 16).coerceIn(0, 255).toByte()
          if (y % 2 == 0 && x % 2 == 0) {
            out[uv++] = (((112 * r - 94 * g - 18 * bl + 128) shr 8) + 128).coerceIn(0, 255).toByte()
            out[uv++] = (((-38 * r - 74 * g + 112 * bl + 128) shr 8) + 128).coerceIn(0, 255).toByte()
          }
        }
      }
      return out
    }
  }
}
