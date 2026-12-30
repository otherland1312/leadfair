// @relation(US-212, scope=file)
package app.leadfair.cardcapture

import android.app.Activity
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Color
import android.net.Uri
import android.os.Build
import android.util.Log
import expo.modules.kotlin.Promise
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.io.File
import java.util.concurrent.Executors

/**
 * leadfair card capture: the camera view, gallery/share-sheet import, encrypted card store,
 * fixture-build switches. JS interface: apps/mobile/modules/card-capture/index.tsx (iOS implements the same names).
 *
 * Import security: JS never hands URIs in. Shared (SEND/SEND_MULTIPLE) and picked images
 * are copied into the private staging dir by this module at once, while the grant is valid, and JS
 * only gets the staged copies (`takeSharedImages`, `pickImages`). A deep link cannot start an import.
 */
class CardCaptureModule : Module() {
  private val importExec = Executors.newSingleThreadExecutor()
  @Volatile private var pickPromise: Promise? = null
  private val staged = ArrayList<String>()
  private val stageFailures = ArrayList<String>()
  @Volatile private var staging = 0

  companion object {
    const val PICK_REQUEST = 41_207
    const val MAX_PICK = 50
    private const val TAG = "LeadfairCapture"

    /** The fixture mode is compiled in only for fixture builds (manifest flag from LEADFAIR_EN1=1 at prebuild, src/en1 source set). */
    fun en1Enabled(context: Context): Boolean = try {
      val ai = context.packageManager.getApplicationInfo(context.packageName, PackageManager.GET_META_DATA)
      ai.metaData?.getBoolean("app.leadfair.en1", false) == true
    } catch (e: Exception) {
      false
    }

    fun en1Dir(context: Context): File = File(context.getExternalFilesDir(null), "en1")
  }

  private val context: Context get() = appContext.reactContext ?: throw IllegalStateException("no context")

  /** Fixture builds only: the layout probe lives in the `src/en1` source set; store builds lack the class. */
  private fun installLayoutProbe() {
    try {
      Class.forName("app.leadfair.cardcapture.en1.LayoutProbe").getMethod("install", Context::class.java, Activity::class.java)
        .invoke(null, context, appContext.currentActivity)
    } catch (e: ClassNotFoundException) {
      // not a fixture build
    } catch (e: Exception) {
      Log.w(TAG, "layout probe not installed: $e")
    }
  }

  private fun stageAll(uris: List<Uri>, done: (() -> Unit)? = null) {
    if (uris.isEmpty()) return
    synchronized(staged) { staging += uris.size }
    importExec.execute {
      for (u in uris.take(MAX_PICK)) {
        try {
          val f = CardPipeline.stage(context, u)
          synchronized(staged) { staged.add("file://${f.absolutePath}") }
        } catch (e: CardPipeline.ImportRejected) {
          synchronized(staged) { stageFailures.add(e.reason) }
          Log.i(TAG, "import staging rejected: ${e.reason}") // reason only, never the URI
        } finally {
          synchronized(staged) { staging-- }
        }
      }
      done?.invoke()
    }
  }

  private fun collectShare(intent: Intent?): Boolean {
    if (intent == null) return false
    val uris = ArrayList<Uri>()
    when (intent.action) {
      Intent.ACTION_SEND -> intentStream(intent)?.let { uris.add(it) }
      Intent.ACTION_SEND_MULTIPLE -> intentStreams(intent)?.let { uris.addAll(it) }
      else -> return false
    }
    intent.action = null // consumed: a later resume does not import twice
    if (uris.isEmpty()) return false
    stageAll(uris) { sendEvent("onShare", mapOf("count" to pendingCount())) }
    return true
  }

  private fun pendingCount(): Int = synchronized(staged) { staged.size + staging + stageFailures.size }

  @Suppress("DEPRECATION")
  private fun intentStream(i: Intent): Uri? =
    if (Build.VERSION.SDK_INT >= 33) i.getParcelableExtra(Intent.EXTRA_STREAM, Uri::class.java) else i.getParcelableExtra(Intent.EXTRA_STREAM)

  @Suppress("DEPRECATION")
  private fun intentStreams(i: Intent): List<Uri>? =
    if (Build.VERSION.SDK_INT >= 33) i.getParcelableArrayListExtra(Intent.EXTRA_STREAM, Uri::class.java) else i.getParcelableArrayListExtra(Intent.EXTRA_STREAM)

  private fun result(img: CardImage, ocr: OcrResult?): Map<String, Any?> = mapOf(
    "id" to img.id, "uri" to img.ref, "width" to img.width, "height" to img.height, "bytes" to img.bytes,
    "cropped" to img.cropped, "corners" to img.corners.toList(), "sourceWidth" to img.sourceWidth, "sourceHeight" to img.sourceHeight,
    "warpMs" to img.warpMs, "encodeMs" to img.encodeMs,
    "ocr" to ocr?.let { o -> mapOf("text" to o.text, "ms" to o.ms, "rotation" to o.rotation, "lines" to o.lines.map { mapOf("text" to it.text, "x" to it.x, "y" to it.y, "w" to it.w, "h" to it.h, "confidence" to it.confidence) }) },
  )

  override fun definition() = ModuleDefinition {
    Name("CardCapture")
    Events("onShare")

    OnCreate {
      appContext.currentActivity?.let { collectShare(it.intent) }
      if (en1Enabled(context)) installLayoutProbe()
    }

    OnNewIntent { intent -> collectShare(intent) }

    // the picker survives an activity recreation badly: never leave a stale promise
    OnActivityDestroys {
      pickPromise?.resolve(emptyList<String>())
      pickPromise = null
    }

    OnActivityResult { _, payload ->
      if (payload.requestCode != PICK_REQUEST) return@OnActivityResult
      val p = pickPromise ?: return@OnActivityResult
      pickPromise = null
      val data = payload.data
      if (payload.resultCode != Activity.RESULT_OK || data == null) {
        p.resolve(emptyList<String>())
        return@OnActivityResult
      }
      val uris = ArrayList<Uri>()
      val clip = data.clipData
      if (clip != null) for (i in 0 until minOf(clip.itemCount, MAX_PICK)) uris.add(clip.getItemAt(i).uri)
      else data.data?.let { uris.add(it) }
      val before = synchronized(staged) { staged.size }
      stageAll(uris) {
        val out = synchronized(staged) { val o = ArrayList(staged.drop(before)); staged.removeAll(o.toSet()); o }
        p.resolve(out)
      }
      if (uris.isEmpty()) p.resolve(emptyList<String>())
    }

    Function("en1Enabled") { en1Enabled(context) }
    Function("en1Dir") { if (en1Enabled(context)) "file://${en1Dir(context).absolutePath}" else null }

    /** Fixture builds only: fixture files stand in for shared photos (Maestro cannot drive the share sheet). */
    Function("en1ImportRefs") { names: List<String> ->
      if (!en1Enabled(context)) return@Function emptyList<String>()
      val dir = en1Dir(context).canonicalFile
      names.take(MAX_PICK).mapNotNull { n -> File(dir, n).canonicalFile.takeIf { it.path.startsWith(dir.path + "/") && it.isFile }?.let { "file://${it.absolutePath}" } }
    }

    /** Fixture builds only: stored-file counters for the wipe/encryption checks (no content). */
    Function("en1Stats") {
      if (!en1Enabled(context)) return@Function null
      mapOf("files" to CardStore.ids(context).size, "full" to CardStore.fullCount(context), "plaintext" to CardStore.anyPlaintext(context))
    }

    /** True while shared images are being staged or wait for the import screen. */
    Function("hasPendingShare") { pendingCount() > 0 }

    /** Staged copies of images shared to the app, and how many could not be read. Consumed. */
    Function("takeSharedImages") {
      synchronized(staged) {
        val out = mapOf("uris" to ArrayList(staged), "failed" to ArrayList(stageFailures), "staging" to staging)
        staged.clear()
        stageFailures.clear()
        out
      }
    }

    /** System picker, multi-select. Resolves with staged copies (empty when cancelled). */
    AsyncFunction("pickImages") { promise: Promise ->
      val activity = appContext.currentActivity ?: run { promise.reject("E_NO_ACTIVITY", "no activity", null); return@AsyncFunction }
      pickPromise?.resolve(emptyList<String>()) // a stale picker from a recreated activity
      pickPromise = promise
      val intent = Intent(Intent.ACTION_GET_CONTENT).apply {
        type = "image/*"
        addCategory(Intent.CATEGORY_OPENABLE)
        putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true)
      }
      activity.startActivityForResult(Intent.createChooser(intent, null), PICK_REQUEST)
    }

    /**
     * Import one staged image: type/size/dimension checks, EXIF orientation applied and stripped,
     * card detection + warp (or the whole image, downscaled, when no edges), encrypted storage, OCR
     * in reading orientation. Off the JS thread.
     */
    AsyncFunction("processImage") { ref: String, promise: Promise ->
      importExec.execute {
        try {
          val bmp = CardPipeline.decodeImport(context, ref)
          val img = CardPipeline.processStill(context, bmp, null, 0, null)
          val ocr = try { CardPipeline.ocr(img.bitmap).also { CardPipeline.reorient(context, img, it.rotation) } } catch (e: Exception) { null }
          promise.resolve(result(img, ocr))
        } catch (e: CardPipeline.ImportRejected) {
          promise.reject("E_IMPORT_REJECTED", e.reason, null)
        } catch (e: Exception) {
          promise.reject("E_IMPORT_FAILED", "unreadable", null)
        }
      }
    }

    /** Decrypted card as base64 for the upload path (never on the capture path). */
    AsyncFunction("readCardBase64") { ref: String, promise: Promise ->
      importExec.execute {
        val id = CardStore.idOf(ref)
        promise.resolve(id?.let { runCatching { CardStore.readBase64(context, it) }.getOrNull() })
      }
    }

    /** Thumbnail as a data URI (320 px, for the toast, stack and list rows). */
    AsyncFunction("thumbnail") { ref: String, promise: Promise ->
      importExec.execute {
        val id = CardStore.idOf(ref)
        val b64 = id?.let { runCatching { CardStore.readBase64(context, it, thumb = true) }.getOrNull() }
        promise.resolve(b64?.let { "data:image/jpeg;base64,$it" })
      }
    }

    /** The full image was attached to the lead: delete it (the thumbnail stays with the lead). */
    Function("releaseFull") { ref: String -> CardStore.idOf(ref)?.let { CardStore.deleteFull(context, it) } ?: false }

    /** Undo / lead gone: delete the full image and the thumbnail. */
    Function("deleteImage") { ref: String -> CardStore.idOf(ref)?.let { CardStore.delete(context, it); true } ?: false }

    /** Delete every stored card whose lead is not in `keep` (erasure, retention, server deletes), and old thumbnails. */
    Function("sweep") { keep: List<String> -> CardStore.sweep(context, keep.mapNotNull { CardStore.idOf(it) }.toSet()) }

    /** Sign-out / remote wipe: every card file, the staging dir and the key. */
    Function("wipeAll") { CardStore.wipeAll(context); FrameRecorder.deleteAll(context); true }

    /** Dev menu: record the next `n` analysed card-mode frames for the replay harness (FrameRecorder). */
    Function("recordFrames") { n: Int -> FrameRecorder.arm(context, n); FrameRecorder.status(context) }
    Function("recorderStatus") { FrameRecorder.status(context) }
    Function("stopRecordingFrames") { FrameRecorder.stop(); FrameRecorder.status(context) }
    Function("deleteRecordedFrames") { FrameRecorder.deleteAll(context) }

    View(CardCameraView::class) {
      Events("onReady", "onQuad", "onCode", "onShutter", "onCaptured", "onOcr", "onNoEdges", "onIdle", "onError")
      Prop("mode") { view: CardCameraView, v: String? -> view.mode = v ?: "card" }
      Prop("autoCapture") { view: CardCameraView, v: Boolean? -> view.autoCapture = v ?: true }
      Prop("active") { view: CardCameraView, v: Boolean? -> view.active = v ?: true }
      Prop("idleMs") { view: CardCameraView, v: Int? -> view.idleMs = (v ?: 30_000).toLong() }
      Prop("frameSource") { view: CardCameraView, v: FrameSourceSpec? -> view.frameSource = v }
      Prop("quadColor") { view: CardCameraView, v: String? -> view.setColors(v?.let { Color.parseColor(it) }, null) }
      Prop("quadReadyColor") { view: CardCameraView, v: String? -> view.setColors(null, v?.let { Color.parseColor(it) }) }
      Prop("reducedMotion") { view: CardCameraView, v: Boolean? -> view.setMotion(v ?: false, null, null) }
      Prop("settleMs") { view: CardCameraView, v: Int? -> view.setMotion(null, v ?: 200, null) }
      Prop("fadeMs") { view: CardCameraView, v: Int? -> view.setMotion(null, null, v ?: 120) }
      Prop("holdMs") { view: CardCameraView, v: Int? -> view.setHold((v ?: 400).toLong()) }
      Prop("lockHaptic") { view: CardCameraView, v: Boolean? -> view.lockHaptic = v ?: true }
      Prop("captureSound") { view: CardCameraView, v: Boolean? -> view.captureSound = v ?: false }
      AsyncFunction("shutter") { view: CardCameraView -> view.shutter() }
    }
  }
}
