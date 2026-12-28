package app.leadfair.cardcapture.en1

import android.app.Activity
import android.app.Application
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.graphics.PixelFormat
import android.graphics.Rect
import android.graphics.drawable.Drawable
import android.graphics.drawable.LayerDrawable
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.text.Layout
import android.text.Spanned
import android.text.StaticLayout
import android.text.TextPaint
import android.text.style.MetricAffectingSpan
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.widget.EditText
import android.widget.ImageView
import android.widget.TextView
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.lang.ref.WeakReference

/**
 * Layout probe (fixture builds only: source set `src/en1`, so store builds do not contain it).
 *
 * `adb shell am broadcast -a app.leadfair.LAYOUT_PROBE -p app.leadfair.capture` walks the resumed activity's
 * view tree (and the windows of open React Native modals) on the UI thread and writes one JSON file,
 * `<external files dir>/layout-probe.json`; the broadcast's result data is the path. Per view: class, testID
 * (the React Native view tag), layout intent (nativeID `lc-layout:…`), on-screen bounds, visible rect,
 * effective alpha, interactivity, hit slop; per TextView the laid-out text facts the host checker needs:
 * lines, ellipsis, layout height vs. box height (clipping), widest line vs. box width, the first line's
 * baseline (for an empty EditText: the hint's own layout), x-height / cap height and the glyph ink of the
 * first line with the span's real typeface and size. Read by tools/layout (host side); nothing is sent anywhere.
 */
object LayoutProbe {
  const val ACTION = "app.leadfair.LAYOUT_PROBE"
  @Volatile private var installed = false
  @Volatile private var top: WeakReference<Activity>? = null

  @JvmStatic
  fun install(context: Context, current: Activity?) {
    if (installed) return
    installed = true
    val app = context.applicationContext as Application
    current?.let { top = WeakReference(it) }
    app.registerActivityLifecycleCallbacks(object : Application.ActivityLifecycleCallbacks {
      override fun onActivityResumed(a: Activity) { top = WeakReference(a) }
      override fun onActivityCreated(a: Activity, b: Bundle?) {}
      override fun onActivityStarted(a: Activity) {}
      override fun onActivityPaused(a: Activity) {}
      override fun onActivityStopped(a: Activity) {}
      override fun onActivitySaveInstanceState(a: Activity, b: Bundle) {}
      override fun onActivityDestroyed(a: Activity) {}
    })
    val receiver = object : BroadcastReceiver() {
      override fun onReceive(c: Context, intent: Intent) {
        val pending = goAsync()
        Handler(Looper.getMainLooper()).post {
          try {
            val out = File(c.getExternalFilesDir(null), "layout-probe.json")
            out.writeText(dump(c))
            pending.resultCode = 1
            pending.resultData = out.absolutePath
          } catch (e: Throwable) {
            pending.resultCode = 2
            pending.resultData = "error: $e"
          } finally {
            pending.finish()
          }
        }
      }
    }
    val filter = IntentFilter(ACTION)
    if (Build.VERSION.SDK_INT >= 33) app.registerReceiver(receiver, filter, Context.RECEIVER_EXPORTED) else @Suppress("UnspecifiedRegisterReceiverFlag") app.registerReceiver(receiver, filter)
  }

  private class Ctx(val nativeIdTag: Int, val nodes: JSONArray, var windows: Int = 0)

  private fun dump(c: Context): String {
    val a = top?.get() ?: return JSONObject().put("error", "no resumed activity").toString()
    val dm = a.resources.displayMetrics
    val ctx = Ctx(c.resources.getIdentifier("view_tag_native_id", "id", c.packageName), JSONArray())
    walk(ctx, a.window.decorView, -1, 0, 0, 1f, false)
    return JSONObject()
      .put("density", dm.density.toDouble())
      .put("screen", JSONArray(listOf(dm.widthPixels, dm.heightPixels)))
      .put("windows", ctx.windows + 1)
      .put("activity", a.javaClass.name)
      .put("nodes", ctx.nodes)
      .toString()
  }

  private fun walk(ctx: Ctx, v: View, parent: Int, depth: Int, win: Int, alphaIn: Float, inScroll: Boolean) {
    if (v.visibility != View.VISIBLE) return
    val idx = ctx.nodes.length()
    val alpha = alphaIn * v.alpha
    val o = JSONObject()
    val loc = IntArray(2)
    v.getLocationOnScreen(loc)
    o.put("i", idx).put("p", parent).put("d", depth).put("win", win)
    o.put("cls", v.javaClass.name.substringAfterLast('.'))
    (v.tag as? String)?.let { o.put("id", it) }
    if (ctx.nativeIdTag != 0) (v.getTag(ctx.nativeIdTag) as? String)?.let { o.put("nid", it) }
    v.contentDescription?.let { o.put("label", it.toString()) }
    o.put("b", JSONArray(listOf(loc[0], loc[1], loc[0] + v.width, loc[1] + v.height)))
    val r = Rect()
    if (v.getGlobalVisibleRect(r)) o.put("vis", JSONArray(listOf(r.left, r.top, r.right, r.bottom)))
    if (alpha < 0.999f) o.put("alpha", alpha.toDouble())
    if (inScroll) o.put("scroll", true)
    val clickable = v.isClickable || v.isLongClickable || (v is EditText && v.isEnabled)
    if (clickable) o.put("click", true)
    if (v is EditText) o.put("edit", true)
    if (v is ImageView) o.put("image", true)
    v.background?.let { bgd ->
      o.put("bg", true)
      if (opaque(bgd)) o.put("opaque", true)
    }
    hitSlop(v)?.let { o.put("slop", JSONArray(listOf(it.left, it.top, it.right, it.bottom))) }
    if (v is TextView) text(v)?.let { o.put("tv", it) }
    ctx.nodes.put(o)
    if (v is ViewGroup) {
      // a React Native modal host keeps its children in the dialog's window (class names are obfuscated in release)
      val modal = (0 until v.childCount).any { v.getChildAt(it)?.let { c -> c.isAttachedToWindow && c.rootView !== v.rootView } == true }
      val childWin = if (modal) ++ctx.windows else win
      val scroll = inScroll || isScroll(v)
      for (i in 0 until v.childCount) v.getChildAt(i)?.let { walk(ctx, it, idx, depth + 1, childWin, alpha, scroll) }
    }
  }

  private fun isScroll(v: View): Boolean =
    v is android.widget.ScrollView || v is android.widget.HorizontalScrollView || v is android.widget.AbsListView ||
      v.javaClass.name.contains("ScrollView") || v.javaClass.name.contains("RecyclerView")

  /** A background that hides what is under it (React Native composes backgrounds as layers). */
  private fun opaque(d: Drawable): Boolean =
    d.opacity == PixelFormat.OPAQUE || (d is LayerDrawable && (0 until d.numberOfLayers).any { d.getDrawable(it)?.opacity == PixelFormat.OPAQUE })

  /** React Native's ReactHitSlopView.hitSlopRect (px), when set. */
  private fun hitSlop(v: View): Rect? = try {
    v.javaClass.getMethod("getHitSlopRect").invoke(v) as? Rect
  } catch (e: Exception) {
    null
  }

  private fun text(v: TextView): JSONObject? {
    val l: Layout = v.layout ?: return null
    val t = JSONObject()
    val content = v.text?.toString() ?: ""
    t.put("text", content)
    val empty = content.isEmpty()
    val hint = if (empty) v.hint?.toString() else null
    if (hint != null) t.put("hint", hint)
    t.put("fontPad", v.includeFontPadding)
    t.put("maxLines", v.maxLines)
    val padT = v.extendedPaddingTop
    val padB = v.extendedPaddingBottom
    val padL = v.totalPaddingLeft
    val padR = v.totalPaddingRight
    t.put("pad", JSONArray(listOf(padL, padT, padR, padB)))
    val boxH = v.height - padT - padB
    val boxW = v.width - padL - padR
    t.put("boxH", boxH).put("boxW", boxW)

    // the layout that is drawn: an empty EditText draws its hint with its own layout (same paint, no spans)
    val shown: Layout = if (hint != null && hint.isNotEmpty()) {
      val w = maxOf(1, boxW)
      StaticLayout.Builder.obtain(hint, 0, hint.length, v.paint, w)
        .setIncludePad(v.includeFontPadding)
        .setLineSpacing(v.lineSpacingExtra, v.lineSpacingMultiplier)
        .setMaxLines(if (v.maxLines > 0) v.maxLines else Int.MAX_VALUE)
        .setEllipsize(v.ellipsize)
        .build()
    } else l
    val lines = shown.lineCount
    t.put("lines", lines)
    var ell = 0
    var maxW = 0f
    var left = Float.MAX_VALUE
    var right = -Float.MAX_VALUE
    for (i in 0 until lines) {
      ell += shown.getEllipsisCount(i)
      maxW = maxOf(maxW, shown.getLineWidth(i))
      left = minOf(left, shown.getLineLeft(i))
      right = maxOf(right, shown.getLineRight(i))
    }
    t.put("ellipsized", ell)
    t.put("layoutH", shown.height)
    t.put("lineW", maxW.toDouble())
    if (lines > 0) t.put("lineX", JSONArray(listOf((padL + left).toDouble(), (padL + right).toDouble())))
    // vertical offset of the drawn layout inside the box (TextView.getVerticalOffset)
    val g = v.gravity and Gravity.VERTICAL_GRAVITY_MASK
    val textH = shown.height
    val voff = if (textH < boxH) when (g) { Gravity.BOTTOM -> boxH - textH; Gravity.CENTER_VERTICAL -> (boxH - textH) / 2; else -> 0 } else 0
    t.put("vgrav", when (g) { Gravity.BOTTOM -> "bottom"; Gravity.CENTER_VERTICAL -> "center"; else -> "top" })
    if (lines > 0) {
      val baseline = padT + voff + shown.getLineBaseline(0)
      t.put("baseline", baseline)
      t.put("lineTop", padT + voff + shown.getLineTop(0))
      t.put("lineBottom", padT + voff + shown.getLineBottom(0))
      // real paint of the first line: the spans' typeface and size (React Native styles text with spans)
      val src = shown.text
      val s0 = shown.getLineStart(0)
      val e0 = shown.getLineEnd(0)
      val tp = TextPaint(v.paint)
      if (src is Spanned) for (sp in src.getSpans(s0, maxOf(s0 + 1, e0), MetricAffectingSpan::class.java)) sp.updateMeasureState(tp)
      t.put("size", tp.textSize.toDouble())
      val rb = Rect()
      tp.getTextBounds("x", 0, 1, rb); t.put("xh", -rb.top)
      tp.getTextBounds("H", 0, 1, rb); t.put("caph", -rb.top)
      val line = src.subSequence(s0, e0).toString().trimEnd()
      if (line.isNotEmpty()) {
        tp.getTextBounds(line, 0, line.length, rb)
        t.put("ink", JSONArray(listOf(rb.top, rb.bottom))) // relative to the baseline
      }
      // what the drawn paint needs for the whole text on one line (vs. the box the layout engine measured)
      val whole = src.toString()
      t.put("paintW", tp.measureText(whole).toDouble())
      t.put("ls", tp.letterSpacing.toDouble())
      // drawn layout vs. measured box (see plugins/withTextMeasureParity.js): React Native measures with advances; bounds-for-width must be off
      t.put("desiredW", Layout.getDesiredWidth(l.text, l.paint).toDouble())
      if (Build.VERSION.SDK_INT >= 35) try { t.put("boundsForWidth", TextView::class.java.getMethod("getUseBoundsForWidth").invoke(v) as Boolean) } catch (e: Exception) {}
      if (tp.isFakeBoldText) t.put("fakeBold", true)
      if (Build.VERSION.SDK_INT >= 28) tp.typeface?.let { t.put("tfWeight", it.weight).put("tfItalic", it.isItalic) }
      val fm = tp.fontMetricsInt
      t.put("fm", JSONArray(listOf(fm.top, fm.ascent, fm.descent, fm.bottom)))
    }
    return t
  }
}
