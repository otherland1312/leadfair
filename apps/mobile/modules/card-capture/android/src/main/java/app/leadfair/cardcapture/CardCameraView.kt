// @relation(US-201, US-202, US-212, US-214, scope=file)
package app.leadfair.cardcapture

import android.annotation.SuppressLint
import android.content.Context
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.graphics.Path
import android.os.Handler
import android.os.Looper
import android.media.MediaActionSound
import android.util.Log
import android.view.HapticFeedbackConstants
import android.view.View
import android.view.ViewGroup
import android.widget.ImageView
import androidx.camera.view.PreviewView
import androidx.lifecycle.LifecycleOwner
import app.leadfair.cardcapture.core.CaptureTracker
import app.leadfair.cardcapture.core.CardGate
import app.leadfair.cardcapture.core.Image
import app.leadfair.cardcapture.core.QuadDetector
import com.google.android.gms.tasks.Tasks
import expo.modules.kotlin.AppContext
import expo.modules.kotlin.records.Field
import expo.modules.kotlin.records.Record
import expo.modules.kotlin.viewevent.EventDispatcher
import expo.modules.kotlin.views.ExpoView
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import kotlin.math.abs
import kotlin.math.max

class FrameSourceSpec : Record {
  @Field val files: List<String> = emptyList()
  @Field val intervalMs: Int = 400
  @Field val loop: Boolean = false
}

/**
 * Live card outline over the preview. Analysis frames arrive at ~15-20 fps; the
 * outline is animated at the display rate towards the latest smoothed quad, its opacity follows the
 * tracker's confidence (it dims and fades, never blinks), and the lock is shown as a short settle onto
 * the card's edges plus the accent colour and a faint fill. With reduced motion every change is immediate.
 * Colours are token roles from JS (on-camera, accent).
 */
class QuadOverlay(context: Context) : View(context) {
  private val path = Path()
  private val stroke = Paint(Paint.ANTI_ALIAS_FLAG).apply { style = Paint.Style.STROKE; strokeJoin = Paint.Join.ROUND; strokeCap = Paint.Cap.ROUND }
  private val fill = Paint(Paint.ANTI_ALIAS_FLAG).apply { style = Paint.Style.FILL }
  private val density = context.resources.displayMetrics.density
  var color = Color.WHITE
  var readyColor = Color.GREEN
  var reducedMotion = false
  /** settle animation (motion.duration.base) and colour cross-fade (motion.duration.fast), from tokens */
  var settleMs = 200L
  var fadeMs = 120L
  private var target: FloatArray? = null
  private var cur: FloatArray? = null
  private var targetAlpha = 0f
  private var alpha = 0f
  private var locked = false
  private var lockMix = 0f
  private var settleStart = 0L
  private var lastFrame = 0L

  /** Main thread. `points` null = nothing to show (fades out). */
  fun update(points: FloatArray?, a: Float, isLocked: Boolean, lockedNow: Boolean) {
    if (points != null) {
      if (cur == null || alpha <= 0.01f) cur = points.copyOf() // appears where the card is, no fly-in
      target = points
    }
    targetAlpha = if (points == null) 0f else a
    if (lockedNow) settleStart = System.nanoTime()
    locked = isLocked
    if (reducedMotion) {
      cur = target?.copyOf()
      alpha = targetAlpha
      lockMix = if (locked) 1f else 0f
    }
    postInvalidateOnAnimation()
  }

  fun clear() {
    target = null
    cur = null
    targetAlpha = 0f
    alpha = 0f
    locked = false
    lockMix = 0f
    invalidate()
  }

  override fun onDraw(canvas: Canvas) {
    val now = System.nanoTime()
    val dt = if (lastFrame == 0L) 16f else ((now - lastFrame) / 1e6f).coerceIn(1f, 50f)
    lastFrame = now
    var animating = false
    val t = target
    val c = cur
    if (!reducedMotion) {
      // exponential approach: ~60 ms to the new analysis quad, ~fadeMs for opacity and colour
      val kp = 1f - Math.exp(-dt / 45.0).toFloat()
      val ka = 1f - Math.exp(-dt / fadeMs.coerceAtLeast(1).toDouble()).toFloat()
      if (t != null && c != null) for (i in 0 until 8) {
        val d = t[i] - c[i]
        c[i] += d * kp
        if (Math.abs(d) > 0.3f) animating = true
      }
      alpha += (targetAlpha - alpha) * ka
      if (Math.abs(targetAlpha - alpha) > 0.01f) animating = true else alpha = targetAlpha
      val lt = if (locked) 1f else 0f
      lockMix += (lt - lockMix) * ka
      if (Math.abs(lt - lockMix) > 0.01f) animating = true else lockMix = lt
    }
    if (c == null || alpha <= 0.01f) {
      if (targetAlpha <= 0f && !animating) { cur = null; lastFrame = 0L }
      if (animating) postInvalidateOnAnimation()
      return
    }
    // settle: the outline starts 4 % wider and eases onto the card edges (motion easing "standard"-like)
    var scale = 1f
    if (!reducedMotion && settleStart != 0L) {
      val u = ((now - settleStart) / 1e6f / settleMs.coerceAtLeast(1)).coerceIn(0f, 1f)
      val e = 1f - (1f - u) * (1f - u) * (1f - u)
      scale = 1f + 0.04f * (1f - e)
      if (u < 1f) animating = true else settleStart = 0L
    }
    var cx = 0f
    var cy = 0f
    for (i in 0 until 4) { cx += c[2 * i] / 4; cy += c[2 * i + 1] / 4 }
    path.reset()
    for (i in 0 until 4) {
      val x = cx + (c[2 * i] - cx) * scale
      val y = cy + (c[2 * i + 1] - cy) * scale
      if (i == 0) path.moveTo(x, y) else path.lineTo(x, y)
    }
    path.close()
    val col = blend(color, readyColor, lockMix)
    if (lockMix > 0.01f) {
      fill.color = col
      fill.alpha = (lockMix * alpha * 0.14f * 255).toInt()
      canvas.drawPath(path, fill)
    }
    stroke.color = col
    stroke.alpha = (alpha * 255).toInt().coerceIn(0, 255)
    stroke.strokeWidth = density * (3f + 1f * lockMix)
    canvas.drawPath(path, stroke)
    if (animating) postInvalidateOnAnimation()
  }

  private fun blend(a: Int, b: Int, t: Float): Int {
    val u = t.coerceIn(0f, 1f)
    fun ch(sh: Int) = (((a shr sh) and 0xff) * (1 - u) + ((b shr sh) and 0xff) * u).toInt()
    return (0xff shl 24) or (ch(16) shl 16) or (ch(8) shl 8) or ch(0)
  }
}

/**
 * The capture camera (desk mode): back camera or fixture frames,
 * quad tracking + auto-capture in card modes, code reading, idle detection. All analysis state is
 * confined to the frame source's thread (shutter and mode changes are posted there);
 * image work runs on background executors; JS only receives small events.
 */
@SuppressLint("ViewConstructor")
class CardCameraView(context: Context, appContext: AppContext) : ExpoView(context, appContext) {
  private val onReady by EventDispatcher()
  private val onQuad by EventDispatcher()
  private val onCode by EventDispatcher()
  private val onShutter by EventDispatcher()
  private val onCaptured by EventDispatcher()
  private val onOcr by EventDispatcher()
  private val onNoEdges by EventDispatcher()
  private val onIdle by EventDispatcher()
  private val onError by EventDispatcher()

  private val main = Handler(Looper.getMainLooper())
  // COMPATIBLE (TextureView): a SurfaceView inside a React Native view tree never got its surface on the
  // Pixel 9a (CameraX "Failed to get Surfaces", black preview, seen on the phone).
  private val previewView = PreviewView(context).apply {
    scaleType = PreviewView.ScaleType.FILL_CENTER
    implementationMode = PreviewView.ImplementationMode.COMPATIBLE
  }
  private val fixtureView = ImageView(context).apply { scaleType = ImageView.ScaleType.FIT_CENTER; visibility = GONE }
  private val overlay = QuadOverlay(context)
  private var captureExec: ExecutorService = Executors.newSingleThreadExecutor()
  private var ocrExec: ExecutorService = Executors.newSingleThreadExecutor()

  @Volatile var mode = "card"
    set(v) {
      val m = if (v == "badge" || v == "qr") "code" else v
      if (field != m) {
        field = m
        source?.post { tracker.arm(System.currentTimeMillis()) }
        main.post { overlay.clear() }
      }
    }
  @Volatile var autoCapture = true
  var active = true
    set(v) {
      if (field != v) {
        field = v
        restart()
      }
    }
  var frameSource: FrameSourceSpec? = null
    set(v) {
      field = v
      restart()
    }
  @Volatile var idleMs = 30_000L
  /** light haptic tick when the card locks (on by default) */
  @Volatile var lockHaptic = true
  /** soft tick on capture (tokens.feedback.sound-capture; off by default, settings toggle) */
  @Volatile var captureSound = false
  private var sound: MediaActionSound? = null

  @Volatile private var source: FrameSource? = null
  // ---- analysis-thread state (only touched from the frame source's thread) ----
  private val tracker = CaptureTracker()
  private var firstSeenAt = -1L
  // analysis cost (ms per frame) and analysed frames per second, logged every 5 s and sent with onQuad
  private var perfFrames = 0
  private var perfMs = 0L
  private var perfSince = 0L
  private var perfFps = 0.0
  private var perfAvgMs = 0.0
  private var firstFrameSent = false
  private var startedAt = 0L
  private var lastQuadEventAt = 0L
  private var lastQuadEventState = ""
  private var shutterRequested = false
  private val codeLastSeen = HashMap<String, Long>()
  private var idleRef: FloatArray? = null
  private var idleSince = 0L
  private var idleSent = false
  private var frameNo = 0
  // ----
  private val capturing = AtomicBoolean(false)

  init {
    addView(previewView, LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
    addView(fixtureView, LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
    addView(overlay, LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
  }

  /** timing.autocapture-hold (token); applied on the analysis thread */
  fun setHold(ms: Long) {
    val src = source
    if (src != null) src.post { tracker.p.holdMs = ms } else tracker.p.holdMs = ms
  }

  fun setMotion(reduced: Boolean?, settleMs: Int?, fadeMs: Int?) {
    reduced?.let { overlay.reducedMotion = it }
    settleMs?.let { overlay.settleMs = it.toLong() }
    fadeMs?.let { overlay.fadeMs = it.toLong() }
  }

  fun setColors(quad: Int?, ready: Int?) {
    quad?.let { overlay.color = it }
    ready?.let { overlay.readyColor = it }
  }

  // React Native swallows requestLayout() of native children, so views that PreviewView adds later (its
  // TextureView/SurfaceView) were never measured or laid out. Measure and lay out ourselves on the next frame.
  // (No property here: requestLayout() already runs inside the ViewGroup constructor, before fields exist.)
  override fun requestLayout() {
    super.requestLayout()
    post {
      measure(MeasureSpec.makeMeasureSpec(width, MeasureSpec.EXACTLY), MeasureSpec.makeMeasureSpec(height, MeasureSpec.EXACTLY))
      layout(left, top, right, bottom)
    }
  }

  override fun onMeasure(widthMeasureSpec: Int, heightMeasureSpec: Int) {
    super.onMeasure(widthMeasureSpec, heightMeasureSpec)
    val w = MeasureSpec.getSize(widthMeasureSpec)
    val h = MeasureSpec.getSize(heightMeasureSpec)
    for (i in 0 until childCount) getChildAt(i).measure(MeasureSpec.makeMeasureSpec(w, MeasureSpec.EXACTLY), MeasureSpec.makeMeasureSpec(h, MeasureSpec.EXACTLY))
  }

  override fun onLayout(changed: Boolean, l: Int, t: Int, r: Int, b: Int) {
    for (i in 0 until childCount) getChildAt(i).layout(0, 0, r - l, b - t)
  }

  override fun onAttachedToWindow() {
    super.onAttachedToWindow()
    if (captureExec.isShutdown) captureExec = Executors.newSingleThreadExecutor()
    if (ocrExec.isShutdown) ocrExec = Executors.newSingleThreadExecutor()
    restart()
  }

  override fun onDetachedFromWindow() {
    super.onDetachedFromWindow()
    sound?.release()
    sound = null
    source?.stop()
    source = null
    captureExec.shutdown()
    ocrExec.shutdown()
  }

  private fun restart() {
    source?.stop()
    source = null
    overlay.clear() // no stale quad from the previous source
    if (!isAttachedToWindow || !active) return
    val now = System.currentTimeMillis()
    val spec = frameSource
    val src: FrameSource = if (spec != null && spec.files.isNotEmpty()) {
      if (!CardCaptureModule.en1Enabled(context)) {
        emitError("en1_disabled")
        return
      }
      val fx = FixtureSources.create(CardCaptureModule.en1Dir(context), spec.files, spec.intervalMs.toLong(), spec.loop, fixtureView) { emitError(it) }
        ?: run { emitError("en1_not_in_build"); return }
      previewView.visibility = GONE
      fixtureView.visibility = VISIBLE
      fx
    } else {
      val owner = appContext.currentActivity as? LifecycleOwner ?: run { emitError("no_activity"); return }
      previewView.visibility = VISIBLE
      fixtureView.visibility = GONE
      CameraSource(context, owner, previewView)
    }
    source = src
    src.post {
      firstFrameSent = false
      startedAt = now
      idleRef = null
      idleSent = false
      codeLastSeen.clear()
      perfSince = now
      perfFrames = 0
      perfMs = 0
      tracker.arm(now)
    }
    src.start { f -> analyse(f) }
  }

  private fun emitError(code: String) {
    Log.w("LeadfairCapture", "camera error: $code")
    main.post { onError(mapOf("code" to code)) }
  }

  // ---------------- analysis thread ----------------

  private fun analyse(f: Frame) {
    val now = System.currentTimeMillis()
    frameNo++
    if (!firstFrameSent) {
      firstFrameSent = true
      val ms = now - startedAt
      main.post { onReady(mapOf("t" to now, "startMs" to ms)) }
      // the "no edges" clock starts with the first frame the person can see, not when the camera was asked to start:
      // a camera that needs > 3 s to deliver (5.8 s on the CI emulator) said "No card edges found" at its first frame
      tracker.arm(now)
    }
    trackIdle(f, now)
    if (mode == "code") codes(f, now) else card(f, now)
    val spent = System.currentTimeMillis() - now
    perfFrames++
    perfMs += spent
    if (now - perfSince >= 5000) {
      perfFps = perfFrames * 1000.0 / (now - perfSince)
      perfAvgMs = perfMs.toDouble() / perfFrames
      Log.i("LeadfairCapture", "analysis fps=%.1f ms/frame=%.1f mode=%s %dx%d".format(perfFps, perfAvgMs, mode, f.width, f.height))
      perfSince = now
      perfFrames = 0
      perfMs = 0
    }
    if (mode != "code") FrameRecorder.offer(f, spent)
  }

  private fun scanCodes(f: Frame) = try {
    Tasks.await(CardPipeline.barcodeScanner.process(f.inputImage()), 2, TimeUnit.SECONDS)
  } catch (e: Exception) {
    emptyList()
  }

  /**
   * Code mode. A code is reported once while it stays in view: it is re-reported only after it has
   * been out of the frame for >= 1.5 s (a badge held after the buzz is not a rescan).
   */
  private fun codes(f: Frame, now: Long) {
    for (b in scanCodes(f)) {
      val raw = b.rawValue ?: continue
      val prev = codeLastSeen[raw]
      codeLastSeen[raw] = now
      if (prev != null && now - prev < 1500) continue
      main.post { onCode(mapOf("payload" to raw, "format" to b.format, "t" to now, "fromCard" to false)) }
    }
    if (frameNo % 30 == 0) codeLastSeen.entries.removeAll { now - it.value > 10_000 }
    if (shutterRequested) shutterRequested = false // the badge shutter is a hint only (JS)
  }

  private fun card(f: Frame, now: Long) {
    val q = CardPipeline.liveDetector.detect(f.planes)
    val sharp = if (q != null) CardPipeline.sharpness(f.planes) else 0.0
    // card gate: only a quad with printed text inside is a business card; a phone, tablet,
    // notepad or empty badge holder never locks and is never auto-captured
    val s = tracker.feed(q, sharp, now, f.longSide) { c -> CardGate.passes(f.planes, c) }
    if (s.phase != CaptureTracker.Phase.NONE && firstSeenAt < 0) firstSeenAt = tracker.trackStartedAt()
    if (s.phase == CaptureTracker.Phase.NONE) firstSeenAt = -1
    if (s.fire) {
      // a badge or a visitor's phone QR held in Card mode is read as a code, not stored as a card
      val code = scanCodes(f).firstOrNull { !it.rawValue.isNullOrBlank() }
      if (code != null) {
        s.fire = false
        main.post { onCode(mapOf("payload" to code.rawValue!!, "format" to code.format, "t" to now, "fromCard" to true)) }
      }
    }
    val pts = s.display?.let { mapToView(it, f) }
    val alpha = s.alpha.toFloat()
    val locked = s.phase == CaptureTracker.Phase.LOCKED
    val tick = s.lockedNow && lockHaptic
    main.post {
      overlay.update(pts, alpha, locked, s.lockedNow)
      if (tick) overlay.performHapticFeedback(HapticFeedbackConstants.CLOCK_TICK)
    }
    val state = if (s.phase == CaptureTracker.Phase.NONE) "none" else if (s.notCard) "not_card" else if (locked) "ready" else "seen"
    if (state != lastQuadEventState || now - lastQuadEventAt > 500) {
      lastQuadEventState = state
      lastQuadEventAt = now
      main.post { onQuad(mapOf("state" to state, "holdMs" to s.holdMs, "sharpness" to s.sharpness, "fps" to perfFps, "analysisMs" to perfAvgMs)) }
    }
    if (s.noEdges) main.post { onNoEdges(mapOf("t" to now)) }
    if (shutterRequested) {
      // manual shutter: this frame and this frame's quad (never a quad of another frame)
      shutterRequested = false
      if (q != null) tracker.markCaptured(q)
      capture(f, q, false, now)
      return
    }
    if (s.fire && autoCapture && !capture(f, s.captureQuad, true, now)) tracker.unfire()
  }

  private fun trackIdle(f: Frame, now: Long) {
    // 32 x 24 thumbnail; mean absolute change below 2 grey levels = nothing moves
    val thumb = Image.downscale(f.planes.y, f.width, f.height, f.width, 1, 32, 24)
    val ref = idleRef
    if (ref == null) {
      idleRef = thumb
      idleSince = now
      return
    }
    var d = 0.0
    for (i in thumb.indices) d += abs(thumb[i] - ref[i])
    d /= thumb.size
    if (d > 2.0) {
      idleRef = thumb
      idleSince = now
      idleSent = false
    } else if (!idleSent && now - idleSince >= idleMs) {
      idleSent = true
      main.post { onIdle(mapOf("t" to now, "idleMs" to now - idleSince)) }
    }
  }

  /** Manual shutter (JS): handled on the analysis thread with the next frame. */
  fun shutter() {
    val src = source ?: run { emitError("no_frame"); return }
    src.post { shutterRequested = true }
  }

  private fun capture(frame: Frame, hint: QuadDetector.Quad?, isAuto: Boolean, now: Long): Boolean {
    if (!capturing.compareAndSet(false, true)) return false
    val t0 = System.currentTimeMillis()
    val seen = if (firstSeenAt > 0 && hint != null) firstSeenAt else t0
    main.post { onShutter(mapOf("t" to t0, "auto" to isAuto)) }
    if (captureSound) try {
      val m = sound ?: MediaActionSound().also { it.load(MediaActionSound.FOCUS_COMPLETE); sound = it }
      m.play(MediaActionSound.FOCUS_COMPLETE)
    } catch (e: Exception) {}
    val f = frame.snapshot()
    captureExec.execute {
      try {
        val bmp = f.toBitmap() // the camera path: YUV -> ARGB, then rotate + warp
        val t1 = System.currentTimeMillis()
        val img = CardPipeline.processStill(context, bmp, f.planes, f.rotation, hint)
        bmp.recycle()
        val t2 = System.currentTimeMillis()
        main.post {
          onCaptured(
            mapOf(
              "id" to img.id, "uri" to img.ref, "width" to img.width, "height" to img.height,
              "bytes" to img.bytes, "cropped" to img.cropped, "corners" to img.corners.toList(),
              "sourceWidth" to img.sourceWidth, "sourceHeight" to img.sourceHeight, "auto" to isAuto,
              "t" to t2, "shutterT" to t0, "firstSeenT" to seen, "convertMs" to (t1 - t0), "warpMs" to img.warpMs, "encodeMs" to img.encodeMs,
              "rotation" to f.rotation, "fixture" to (f.fixture ?: ""),
            )
          )
        }
        if (!ocrExec.isShutdown) ocrExec.execute { runOcr(img) }
      } catch (e: Exception) {
        emitError("capture_failed")
      } finally {
        capturing.set(false)
      }
    }
    return true
  }

  private fun runOcr(img: CardImage) {
    try {
      val r = CardPipeline.ocr(img.bitmap)
      CardPipeline.reorient(context, img, r.rotation)
      main.post { onOcr(mapOf("id" to img.id, "text" to r.text, "ms" to r.ms, "rotation" to r.rotation, "lines" to r.lines.map { mapOf("text" to it.text, "x" to it.x, "y" to it.y, "w" to it.w, "h" to it.h, "confidence" to it.confidence) })) }
    } catch (e: Exception) {
      main.post { onOcr(mapOf("id" to img.id, "text" to "", "ms" to 0, "rotation" to 0, "lines" to emptyList<Any>(), "error" to "ocr_failed")) }
    } finally {
      img.bitmap.recycle()
    }
  }

  /** Frame coordinates -> view coordinates (upright; camera preview fills, fixtures fit). */
  private fun mapToView(q: QuadDetector.Quad, f: Frame): FloatArray {
    val upW = if (f.rotation % 180 == 0) f.width else f.height
    val upH = if (f.rotation % 180 == 0) f.height else f.width
    val vw = width.toFloat()
    val vh = height.toFloat()
    val s = if (f.fixture != null) minOf(vw / upW, vh / upH) else max(vw / upW, vh / upH)
    val ox = (vw - upW * s) / 2
    val oy = (vh - upH * s) / 2
    val out = FloatArray(8)
    for (i in 0 until 4) {
      val p = CardPipeline.rotatePoint(q.x[i], q.y[i], f.width, f.height, f.rotation)
      out[2 * i] = (p[0] * s + ox).toFloat()
      out[2 * i + 1] = (p[1] * s + oy).toFloat()
    }
    return out
  }
}
