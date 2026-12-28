package app.leadfair.cardcapture

import android.content.Context
import android.graphics.Bitmap
import android.util.Size
import android.widget.ImageView
import androidx.camera.core.CameraSelector
import androidx.camera.core.ImageAnalysis
import androidx.camera.core.ImageProxy
import androidx.camera.core.Preview
import androidx.camera.core.resolutionselector.AspectRatioStrategy
import androidx.camera.core.resolutionselector.ResolutionSelector
import androidx.camera.core.resolutionselector.ResolutionStrategy
import androidx.camera.lifecycle.ProcessCameraProvider
import androidx.camera.view.PreviewView
import androidx.core.content.ContextCompat
import androidx.lifecycle.LifecycleOwner
import app.leadfair.cardcapture.core.Planes
import com.google.mlkit.vision.common.InputImage
import java.io.File
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean

/**
 * One analysed frame: NV21 (Y + interleaved VU) in sensor orientation plus the rotation that makes it
 * upright, exactly what CameraX delivers. The camera and the fixture source both produce this
 * form, so conversion, rotation and warp are the same code for both.
 */
class Frame(
  val nv21: ByteArray,
  val width: Int,
  val height: Int,
  val rotation: Int,
  val tMs: Long,
  /** fixture builds: the fixture file this frame came from */
  val fixture: String? = null,
  /** the buffer is reused for the next frame (camera): snapshot() before handing it to another thread */
  private val shared: Boolean = true,
) {
  val planes: Planes = Planes(nv21, width, height, width).withInterleavedChroma(nv21, width * height + 1, width * height, width / 2, height / 2, width)
  val longSide get() = maxOf(width, height)

  fun snapshot(): Frame = if (!shared) this else Frame(nv21.copyOf(), width, height, rotation, tMs, fixture, false)

  fun inputImage(): InputImage = InputImage.fromByteArray(nv21, width, height, rotation, InputImage.IMAGE_FORMAT_NV21)

  /** Full-resolution ARGB bitmap in sensor orientation (BT.601 limited range, like the camera). */
  fun toBitmap(): Bitmap {
    val out = IntArray(width * height)
    for (j in 0 until height) {
      val uvRow = width * height + (j shr 1) * width
      for (i in 0 until width) {
        val yy = (nv21[j * width + i].toInt() and 0xff) - 16
        val v = (nv21[uvRow + (i and 1.inv())].toInt() and 0xff) - 128
        val u = (nv21[uvRow + (i and 1.inv()) + 1].toInt() and 0xff) - 128
        val c = 1192 * maxOf(0, yy)
        val r = (c + 1634 * v).coerceIn(0, 262143)
        val g = (c - 833 * v - 400 * u).coerceIn(0, 262143)
        val b = (c + 2066 * u).coerceIn(0, 262143)
        out[j * width + i] = -0x1000000 or ((r shl 6) and 0xff0000) or ((g shr 2) and 0xff00) or ((b shr 10) and 0xff)
      }
    }
    return Bitmap.createBitmap(out, width, height, Bitmap.Config.ARGB_8888)
  }
}

interface FrameSource {
  /** frames arrive on the source's analysis thread; return when done with the frame */
  fun start(onFrame: (Frame) -> Unit)
  fun stop()
  /** run a task on the analysis thread (shutter, mode change): one thread owns the analysis state */
  fun post(task: () -> Unit)
}

/** The back camera through CameraX: preview + YUV analysis at about 1600 x 1200, latest frame only. */
class CameraSource(
  private val context: Context,
  private val owner: LifecycleOwner,
  private val previewView: PreviewView,
) : FrameSource {
  private val executor: ExecutorService = Executors.newSingleThreadExecutor()
  private var provider: ProcessCameraProvider? = null
  private var analysis: ImageAnalysis? = null
  private val running = AtomicBoolean(false)
  // two buffers: the frame handed out stays intact while the next one is filled
  private val bufs = arrayOf(ByteArray(0), ByteArray(0))
  private var which = 0

  override fun post(task: () -> Unit) {
    if (!executor.isShutdown) executor.execute(task)
  }

  override fun start(onFrame: (Frame) -> Unit) {
    if (!running.compareAndSet(false, true)) return
    val f = ProcessCameraProvider.getInstance(context)
    f.addListener({
      if (!running.get()) return@addListener
      val p = f.get()
      provider = p
      val selector = ResolutionSelector.Builder()
        .setAspectRatioStrategy(AspectRatioStrategy.RATIO_4_3_FALLBACK_AUTO_STRATEGY)
        .setResolutionStrategy(ResolutionStrategy(Size(1600, 1200), ResolutionStrategy.FALLBACK_RULE_CLOSEST_HIGHER_THEN_LOWER))
        .build()
      val preview = Preview.Builder().setResolutionSelector(selector).build().also { it.surfaceProvider = previewView.surfaceProvider }
      val a = ImageAnalysis.Builder().setResolutionSelector(selector).setBackpressureStrategy(ImageAnalysis.STRATEGY_KEEP_ONLY_LATEST).build()
      a.setAnalyzer(executor) { img -> handle(img, onFrame) }
      analysis = a
      p.unbindAll()
      p.bindToLifecycle(owner, CameraSelector.DEFAULT_BACK_CAMERA, preview, a)
    }, ContextCompat.getMainExecutor(context))
  }

  private var lastAt = 0L

  private fun handle(img: ImageProxy, onFrame: (Frame) -> Unit) {
    try {
      // battery (XG-EN-1): at most MAX_FPS analysed frames; lock speed needs ~15, the rest is closed at once
      val now = System.currentTimeMillis()
      if (now - lastAt < MIN_INTERVAL_MS) return
      lastAt = now
      val w = img.width
      val h = img.height
      which = 1 - which
      if (bufs[which].size != w * h * 3 / 2) bufs[which] = ByteArray(w * h * 3 / 2)
      val nv21 = bufs[which]
      copyNv21(img, nv21, w, h)
      onFrame(Frame(nv21, w, h, img.imageInfo.rotationDegrees, now))
    } finally {
      img.close()
    }
  }

  override fun stop() {
    running.set(false)
    analysis?.clearAnalyzer()
    provider?.unbindAll()
    provider = null
    executor.shutdown()
  }
}

/** Analysis frame cap of the camera source (battery, XG-EN-1). */
const val MAX_FPS = 20
const val MIN_INTERVAL_MS = 1000L / MAX_FPS - 5

/**
 * YUV_420_888 -> NV21 with bulk row copies. The chroma of almost every phone (Pixel included) is
 * semi-planar: the V plane's buffer already holds V,U,V,U.. with pixel stride 2, so a chroma row is one
 * copy. Other layouts fall back to the per-pixel loop. (Before: per-pixel ByteBuffer.get for all
 * 960 000 chroma bytes of a 1600 x 1200 frame on every frame.)
 */
fun copyNv21(img: ImageProxy, nv21: ByteArray, w: Int, h: Int) {
  val yp = img.planes[0]
  val ys = yp.buffer
  if (yp.rowStride == w) {
    ys.position(0)
    ys.get(nv21, 0, w * h)
  } else {
    for (row in 0 until h) {
      ys.position(row * yp.rowStride)
      ys.get(nv21, row * w, w)
    }
  }
  val up = img.planes[1]
  val vp = img.planes[2]
  val ub = up.buffer
  val vb = vp.buffer
  val cps = up.pixelStride
  val crs = up.rowStride
  var o = w * h
  val cw = w / 2
  val ch = h / 2
  if (cps == 2 && vp.pixelStride == 2 && vp.rowStride == crs) {
    // V buffer = V U V U ... (its last U is the U buffer's last byte, not inside the V buffer)
    val lim = vb.limit()
    for (row in 0 until ch) {
      val start = row * crs
      val n = minOf(2 * cw, lim - start)
      vb.position(start)
      vb.get(nv21, o, n)
      if (n < 2 * cw) nv21[o + 2 * cw - 1] = ub.get(row * crs + 2 * (cw - 1))
      o += 2 * cw
    }
    return
  }
  for (row in 0 until ch) {
    for (col in 0 until cw) {
      val i = row * crs + col * cps
      nv21[o++] = vb.get(i)
      nv21[o++] = ub.get(i)
    }
  }
}

/**
 * Fixture source factory. The implementation lives in the `src/en1` source set, which is compiled
 * only into fixture builds (`-PleadfairEn1=true`); store builds do not contain the class at all.
 */
object FixtureSources {
  fun create(dir: File, files: List<String>, intervalMs: Long, loop: Boolean, view: ImageView, onError: (String) -> Unit): FrameSource? = try {
    val c = Class.forName("app.leadfair.cardcapture.en1.FixtureSource")
    c.getConstructor(File::class.java, List::class.java, java.lang.Long.TYPE, java.lang.Boolean.TYPE, ImageView::class.java, Function1::class.java)
      .newInstance(dir, files, intervalMs, loop, view, onError) as FrameSource
  } catch (e: ClassNotFoundException) {
    null
  }
}
