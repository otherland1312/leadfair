// @relation(US-202, US-212, scope=file)
package app.leadfair.cardcapture

import android.content.Context
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Canvas
import android.graphics.Matrix
import android.graphics.Paint
import android.net.Uri
import androidx.exifinterface.media.ExifInterface
import app.leadfair.cardcapture.core.CaptureTracker
import app.leadfair.cardcapture.core.Image
import app.leadfair.cardcapture.core.Planes
import app.leadfair.cardcapture.core.QuadDetector
import com.google.android.gms.tasks.Tasks
import com.google.mlkit.vision.barcode.BarcodeScanner
import com.google.mlkit.vision.barcode.BarcodeScannerOptions
import com.google.mlkit.vision.barcode.BarcodeScanning
import com.google.mlkit.vision.barcode.common.Barcode
import com.google.mlkit.vision.common.InputImage
import com.google.mlkit.vision.text.TextRecognition
import com.google.mlkit.vision.text.latin.TextRecognizerOptions
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.FileOutputStream
import java.util.concurrent.TimeUnit
import kotlin.math.hypot
import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToInt

/** Result of a capture or an import: the straightened card, stored encrypted (CardStore), never base64 on the capture path. */
class CardImage(
  val id: String,
  /** in-memory crop for OCR (not stored in plaintext anywhere) */
  var bitmap: Bitmap,
  val width: Int,
  val height: Int,
  val bytes: Long,
  val cropped: Boolean,
  /** card corners in the upright source frame, tl, tr, br, bl, as x0,y0,..; empty when not cropped */
  val corners: DoubleArray,
  val sourceWidth: Int,
  val sourceHeight: Int,
  val warpMs: Long,
  val encodeMs: Long,
) {
  val ref get() = CardStore.ref(id)
}

data class OcrLine(val text: String, val x: Int, val y: Int, val w: Int, val h: Int, val confidence: Float)

/** OCR in reading orientation; `rotation` = degrees the stored card was turned to read it (0, 90, 180, 270). */
data class OcrResult(val text: String, val lines: List<OcrLine>, val ms: Long, val rotation: Int = 0)

/**
 * Card image operations shared by the live camera, the fixture source and the gallery import.
 * Everything runs on background threads; nothing here touches the JS thread.
 */
object CardPipeline {
  const val MAX_BYTES = 300 * 1024
  const val OUT_LONG = 1024
  const val OUT_SHORT = 640 // aspect 1.6

  /** Live analysis drives auto-capture; capture re-detects at a higher resolution. */
  val liveDetector: QuadDetector = QuadDetector.live()
  val stillDetector: QuadDetector = QuadDetector.still()

  private val textRecognizer by lazy { TextRecognition.getClient(TextRecognizerOptions.DEFAULT_OPTIONS) }
  val barcodeScanner: BarcodeScanner by lazy {
    BarcodeScanning.getClient(
      BarcodeScannerOptions.Builder()
        .setBarcodeFormats(Barcode.FORMAT_QR_CODE, Barcode.FORMAT_PDF417, Barcode.FORMAT_AZTEC, Barcode.FORMAT_DATA_MATRIX, Barcode.FORMAT_CODE_128, Barcode.FORMAT_CODE_39)
        .build()
    )
  }

  /** Rotate a point given in sensor coordinates into upright coordinates. */
  fun rotatePoint(x: Double, y: Double, w: Int, h: Int, rotation: Int): DoubleArray = when ((rotation % 360 + 360) % 360) {
    90 -> doubleArrayOf(h - 1 - y, x)
    180 -> doubleArrayOf(w - 1 - x, h - 1 - y)
    270 -> doubleArrayOf(y, w - 1 - x)
    else -> doubleArrayOf(x, y)
  }

  /**
   * Straighten the card. {@code src} is in sensor orientation, the quad in the same coordinates;
   * {@code rotation} turns both upright. Landscape or portrait output by the card's side lengths;
   * the reading orientation is fixed later from the OCR (reorient()).
   */
  fun warp(src: Bitmap, q: QuadDetector.Quad, rotation: Int): Pair<Bitmap, DoubleArray> {
    val up = Array(4) { rotatePoint(q.x[it], q.y[it], src.width, src.height, rotation) }
    var start = 0
    for (i in 1 until 4) if (up[i][0] + up[i][1] < up[start][0] + up[start][1]) start = i
    val cx = up.sumOf { it[0] } / 4
    val cy = up.sumOf { it[1] } / 4
    val idx = (0 until 4).sortedBy { Math.atan2(up[it][1] - cy, up[it][0] - cx) }
    val s0 = idx.indexOf(start)
    val order = IntArray(4) { idx[(s0 + it) % 4] }
    val top = hypot(up[order[1]][0] - up[order[0]][0], up[order[1]][1] - up[order[0]][1])
    val left = hypot(up[order[3]][0] - up[order[0]][0], up[order[3]][1] - up[order[0]][1])
    val bottom = hypot(up[order[2]][0] - up[order[3]][0], up[order[2]][1] - up[order[3]][1])
    val right = hypot(up[order[2]][0] - up[order[1]][0], up[order[2]][1] - up[order[1]][1])
    val landscape = (top + bottom) >= (left + right)
    val ow = if (landscape) OUT_LONG else OUT_SHORT
    val oh = if (landscape) OUT_SHORT else OUT_LONG
    val srcPts = FloatArray(8)
    for (i in 0 until 4) {
      srcPts[2 * i] = q.x[order[i]].toFloat()
      srcPts[2 * i + 1] = q.y[order[i]].toFloat()
    }
    val dst = floatArrayOf(0f, 0f, ow.toFloat(), 0f, ow.toFloat(), oh.toFloat(), 0f, oh.toFloat())
    val m = Matrix()
    m.setPolyToPoly(srcPts, 0, dst, 0, 4)
    val out = Bitmap.createBitmap(ow, oh, Bitmap.Config.ARGB_8888)
    Canvas(out).drawBitmap(src, m, Paint(Paint.FILTER_BITMAP_FLAG or Paint.ANTI_ALIAS_FLAG))
    val corners = DoubleArray(8)
    for (i in 0 until 4) {
      corners[2 * i] = up[order[i]][0]
      corners[2 * i + 1] = up[order[i]][1]
    }
    return out to corners
  }

  /** Upright, downscaled whole frame (manual shutter without edges, import without a card). */
  fun upright(src: Bitmap, rotation: Int, maxLong: Int): Bitmap {
    val s = min(1.0, maxLong.toDouble() / max(src.width, src.height))
    val m = Matrix()
    m.postScale(s.toFloat(), s.toFloat())
    m.postRotate(rotation.toFloat())
    return Bitmap.createBitmap(src, 0, 0, src.width, src.height, m, true)
  }

  fun rotate(b: Bitmap, deg: Int): Bitmap = if (deg % 360 == 0) b else Bitmap.createBitmap(b, 0, 0, b.width, b.height, Matrix().apply { postRotate(deg.toFloat()) }, true)

  /** JPEG at most MAX_BYTES: quality steps down to 45, then the image is scaled down (never above the limit). */
  fun jpeg(bmp: Bitmap): ByteArray {
    var b = bmp
    while (true) {
      var q = 85
      while (true) {
        val bos = ByteArrayOutputStream(160 * 1024)
        b.compress(Bitmap.CompressFormat.JPEG, q, bos)
        val bytes = bos.toByteArray()
        if (bytes.size <= MAX_BYTES) return bytes
        if (q <= 45) break
        q -= 10
      }
      b = Bitmap.createScaledBitmap(b, (b.width * 0.8).roundToInt(), (b.height * 0.8).roundToInt(), true)
    }
  }

  /** Store a crop (encrypted) plus its list thumbnail. Bitmap.compress writes no EXIF. */
  fun store(context: Context, id: String, bmp: Bitmap): Long {
    val full = jpeg(bmp)
    CardStore.write(context, id, full)
    val s = 320.0 / max(bmp.width, bmp.height)
    val thumb = Bitmap.createScaledBitmap(bmp, (bmp.width * s).roundToInt(), (bmp.height * s).roundToInt(), true)
    val bos = ByteArrayOutputStream(24 * 1024)
    thumb.compress(Bitmap.CompressFormat.JPEG, 70, bos)
    CardStore.write(context, id, bos.toByteArray(), thumb = true)
    return full.size.toLong()
  }

  /** Detect + warp + store a still (sensor orientation + rotation). */
  fun processStill(context: Context, src: Bitmap, planes: Planes?, rotation: Int, hint: QuadDetector.Quad?): CardImage {
    val id = CardStore.newId()
    val t0 = System.nanoTime()
    val p = planes ?: planesOf(src)
    // the re-detect wins when it agrees with the tracked card, else the tracked quad (CaptureTracker.chooseCrop)
    val q = CaptureTracker.chooseCrop(stillDetector.detect(p), hint)
    val upW = if (rotation % 180 == 0) src.width else src.height
    val upH = if (rotation % 180 == 0) src.height else src.width
    val (bmp, corners, cropped) = if (q != null) {
      val (b, c) = warp(src, q, rotation)
      Triple(b, c, true)
    } else {
      Triple(upright(src, rotation, 1280), DoubleArray(0), false)
    }
    val t1 = System.nanoTime()
    val size = store(context, id, bmp)
    val t2 = System.nanoTime()
    return CardImage(id, bmp, bmp.width, bmp.height, size, cropped, corners, upW, upH, (t1 - t0) / 1_000_000, (t2 - t1) / 1_000_000)
  }

  fun planesOf(bmp: Bitmap): Planes {
    val px = IntArray(bmp.width * bmp.height)
    bmp.getPixels(px, 0, bmp.width, 0, 0, bmp.width, bmp.height)
    return Planes.fromArgb(px, bmp.width, bmp.height)
  }

  private fun recognise(bmp: Bitmap): Pair<List<OcrLine>, String> {
    val text = Tasks.await(textRecognizer.process(InputImage.fromBitmap(bmp, 0)), 10, TimeUnit.SECONDS)
    val lines = ArrayList<OcrLine>()
    for (b in text.textBlocks) for (l in b.lines) {
      val r = l.boundingBox ?: continue
      lines.add(OcrLine(l.text, r.left, r.top, r.width(), r.height(), l.confidence))
    }
    return lines to text.text
  }

  /** Readable characters weighted by confidence: the orientation score. */
  private fun score(lines: List<OcrLine>): Double = lines.sumOf { l -> l.text.count { it.isLetterOrDigit() } * l.confidence.toDouble().coerceAtLeast(0.05) }

  /**
   * On-device OCR in reading orientation: read at 0°; when that read is weak, try
   * 180° (landscape crop) or 90°/270°/180° (a portrait crop of a sideways card) and keep the best.
   * Blocking, off the main thread. The returned rotation turns the stored card the same way.
   */
  fun ocr(bmp: Bitmap): OcrResult {
    val t0 = System.nanoTime()
    var best = recognise(bmp)
    var bestScore = score(best.first)
    var bestRot = 0
    val tries = if (bmp.width >= bmp.height) listOf(180) else listOf(90, 270, 180)
    if (bestScore < 60) {
      for (deg in tries) {
        val res = recognise(rotate(bmp, deg))
        val sc = score(res.first)
        if (sc > bestScore * 1.3 + 5) {
          best = res
          bestScore = sc
          bestRot = deg
        }
      }
    }
    return OcrResult(best.second, best.first, (System.nanoTime() - t0) / 1_000_000, bestRot)
  }

  /** Turn the stored card (full + thumbnail) into reading orientation after the OCR found it. */
  fun reorient(context: Context, img: CardImage, deg: Int) {
    if (deg % 360 == 0) return
    img.bitmap = rotate(img.bitmap, deg)
    store(context, img.id, img.bitmap)
  }

  /** Sharpness on a 640 px grey version of the frame (variance of the Laplacian; shared with the replay harness). */
  fun sharpness(p: Planes): Double = Image.frameSharpness(p)

  // ---------- import (share sheet, gallery): untrusted files ----------

  const val IMPORT_MAX_BYTES = 40L * 1024 * 1024 // a 50 MP phone photo is ~25 MB
  const val IMPORT_MAX_PIXELS = 120_000_000L
  private val IMPORT_TYPES = setOf("image/jpeg", "image/png", "image/webp", "image/heic", "image/heif")

  class ImportRejected(val reason: String) : Exception(reason)

  fun stagingDir(context: Context): File = File(context.cacheDir, "shared").apply { mkdirs() }

  /**
   * Copy a shared or picked image into the private staging dir RIGHT AWAY, while the URI grant is
   * valid (a Google Photos share is readable only during the hand-over). Only content:// URIs
   * of other apps' providers are accepted, never the app's own providers (confused deputy).
   */
  fun stage(context: Context, uri: Uri): File {
    if (uri.scheme != "content") throw ImportRejected("scheme_not_allowed")
    val auth = uri.authority ?: throw ImportRejected("bad_uri")
    if (auth == context.packageName || auth.startsWith(context.packageName + ".")) throw ImportRejected("own_provider")
    val out = File(stagingDir(context), CardStore.newId())
    try {
      val input = context.contentResolver.openInputStream(uri) ?: throw ImportRejected("unreadable")
      input.use { ins ->
        FileOutputStream(out).use { o ->
          val buf = ByteArray(64 * 1024)
          var total = 0L
          while (true) {
            val n = ins.read(buf)
            if (n < 0) break
            total += n
            if (total > IMPORT_MAX_BYTES) throw ImportRejected("too_large")
            o.write(buf, 0, n)
          }
        }
      }
      return out
    } catch (e: ImportRejected) {
      out.delete()
      throw e
    } catch (e: SecurityException) {
      out.delete()
      throw ImportRejected("unreadable")
    } catch (e: java.io.IOException) {
      out.delete()
      throw ImportRejected("unreadable")
    }
  }

  /**
   * Decode a staged image (only files inside the staging dir, or the fixture dir in fixture builds):
   * type and dimensions are checked before decoding (decompression bombs), it is decoded downscaled
   * to a long side <= 1600 px, the EXIF orientation is applied and all metadata dropped (re-encoded).
   * The staged copy is deleted afterwards.
   */
  fun decodeImport(context: Context, ref: String): Bitmap {
    val uri = Uri.parse(ref)
    if (uri.scheme != "file") throw ImportRejected("scheme_not_allowed")
    val f = File(uri.path ?: throw ImportRejected("bad_uri")).canonicalFile
    val staging = stagingDir(context).canonicalPath
    val en1 = if (CardCaptureModule.en1Enabled(context)) CardCaptureModule.en1Dir(context).canonicalPath else null
    val inStaging = f.path.startsWith("$staging/")
    if (!inStaging && (en1 == null || !f.path.startsWith("$en1/"))) throw ImportRejected("path_not_allowed")
    try {
      if (!f.isFile) throw ImportRejected("unreadable")
      if (f.length() > IMPORT_MAX_BYTES) throw ImportRejected("too_large")
      val o = BitmapFactory.Options().apply { inJustDecodeBounds = true }
      BitmapFactory.decodeFile(f.absolutePath, o)
      if (o.outMimeType !in IMPORT_TYPES) throw ImportRejected("not_an_image")
      if (o.outWidth <= 0 || o.outHeight <= 0 || o.outWidth.toLong() * o.outHeight > IMPORT_MAX_PIXELS) throw ImportRejected("bad_dimensions")
      var sample = 1
      while (max(o.outWidth, o.outHeight) / sample > 1600) sample *= 2
      val bmp = BitmapFactory.decodeFile(f.absolutePath, BitmapFactory.Options().apply { inSampleSize = sample }) ?: throw ImportRejected("undecodable")
      val rot = when (ExifInterface(f.absolutePath).getAttributeInt(ExifInterface.TAG_ORIENTATION, ExifInterface.ORIENTATION_NORMAL)) {
        ExifInterface.ORIENTATION_ROTATE_90 -> 90
        ExifInterface.ORIENTATION_ROTATE_180 -> 180
        ExifInterface.ORIENTATION_ROTATE_270 -> 270
        else -> 0
      }
      if (rot == 0) return bmp
      val r = rotate(bmp, rot)
      bmp.recycle()
      return r
    } finally {
      if (inStaging) f.delete()
    }
  }
}
