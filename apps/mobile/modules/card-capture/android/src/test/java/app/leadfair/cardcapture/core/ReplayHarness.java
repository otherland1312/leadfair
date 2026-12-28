package app.leadfair.cardcapture.core;

import java.io.File;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * Replay harness for the capture experience: runs the live detector and the overlay/auto-capture state
 * machine over frame sequences and measures what the user sees (seen on a phone: "the border flickers some time
 * before catching the card"). Two pipelines on identical detections:
 *
 * <ul>
 *   <li>{@code before}: the earlier auto-capture (raw quad drawn per frame, LegacyAutoCapture, card gate at
 *       fire time only),
 *   <li>{@code after}: CaptureTracker (track continuity, hysteresis, One-Euro, gate before lock).
 * </ul>
 *
 * Metrics (per sequence, aggregated per scenario):
 * <ul>
 *   <li>time-to-lock: from the first frame where the card is fully in view and not deliberately moving
 *       to the first frame shown as locked ("ready" colour before, LOCKED after);
 *   <li>time-to-capture: same start, to the auto-capture fire;
 *   <li>flicker: shown/hidden transitions per second after the first show and before the lock (the
 *       first appearance is not a flicker); also colour flips (locked to not locked and back);
 *   <li>corner jitter: RMS of (displayed corners - true corners) minus its mean, on still frames after
 *       the lock (or 300 ms after the first show), in Pixel 9a screen px (2424 px over the frame's long
 *       side, the preview fills the screen);
 *   <li>false locks: card-free sequences with a lock or a capture;
 *   <li>crop IoU: the stored crop (480 px re-detect on the fired frame, else the live quad) against the true corners.
 * </ul>
 *
 * Usage (host JDK, no Android):
 * <pre>
 *   java -cp out app.leadfair.cardcapture.core.ReplayHarness synth fixtures/ [--fps 15] [--per 3] [--set k=v ...]
 *   java -cp out app.leadfair.cardcapture.core.ReplayHarness heldout fixtures/heldout [--fps 15]   (report only)
 *   java -cp out app.leadfair.cardcapture.core.ReplayHarness clip &lt;dir&gt; [&lt;dir&gt; ...]   (recorded analysis frames)
 * </pre>
 * The last stdout line is a JSON summary.
 */
public final class ReplayHarness {
  static final double SCREEN_LONG = 2424; // Pixel 9a, preview fills the screen

  /** What the overlay shows on one frame. */
  static final class Step {
    boolean visible, locked, fire;
    double alpha;
    double[] display; // frame coords
    double[] capture;
  }

  interface Pipeline {
    Step step(QuadDetector.Quad raw, double sharp, Planes p, long t, int frameLong);
  }

  /** The earlier CardCameraView.card() with AutoCapture, verbatim semantics. */
  static final class Before implements Pipeline {
    final LegacyAutoCapture auto = new LegacyAutoCapture();

    public Step step(QuadDetector.Quad q, double sharp, Planes p, long t, int frameLong) {
      LegacyAutoCapture.State s = auto.feed(q, sharp, t, frameLong);
      Step o = new Step();
      if (s.fire && q != null && !CardGate.passes(p, q)) {
        auto.markCaptured(q);
        s.fire = false;
        s.ready = false;
      }
      o.visible = q != null;
      o.alpha = q != null ? 1 : 0;
      o.locked = q != null && s.ready;
      o.fire = s.fire && q != null;
      o.display = q == null ? null : CaptureTracker.corners(q);
      o.capture = o.fire ? CaptureTracker.corners(q) : null;
      return o;
    }
  }

  static final class After implements Pipeline {
    final CaptureTracker tr;
    QuadDetector.Quad lastCaptureQuad;

    After(CaptureTracker.Params prm) {
      tr = new CaptureTracker(prm);
    }

    public Step step(QuadDetector.Quad q, double sharp, Planes p, long t, int frameLong) {
      CaptureTracker.Out s = tr.feed(q, sharp, t, frameLong, c -> CardGate.passes(p, c));
      Step o = new Step();
      o.visible = s.display != null;
      o.alpha = s.alpha;
      o.locked = s.phase == CaptureTracker.Phase.LOCKED;
      o.fire = s.fire;
      o.display = s.display == null ? null : CaptureTracker.corners(s.display);
      o.capture = s.fire ? CaptureTracker.corners(s.captureQuad) : null;
      lastCaptureQuad = s.captureQuad;
      return o;
    }
  }

  /** Per-sequence result. */
  static final class Result {
    String name, scenario;
    boolean hasCard;
    double durS;
    long lockMs = -1, captureMs = -1; // -1 = never
    int flickers, colourFlips;
    double preLockS, flickerRate;
    double jitterPx = Double.NaN;
    boolean falseLock, falseCapture;
    double captureIou = Double.NaN;
    int frames;
    int wrongFrames;
    double detectMs;
  }

  static final class Frame {
    Planes planes;
    long t;
    double[] truth;
    List<double[]> allTruth;
    boolean inView, partly, still;
    int frameLong;
  }

  interface Source {
    String name();
    String scenario();
    boolean hasCard();
    int frames();
    Frame frame(int i);
    /** clips without ground truth: when the card is fully in view and held (ms), or -1 */
    default long inViewMs() { return -1; }
    /** injected detector misses (share of frames) */
    default double dropout() { return 0; }
  }

  static Source of(SyntheticScenes.Seq s) {
    return new Source() {
      public String name() { return s.name(); }
      public String scenario() { return s.scenario(); }
      public boolean hasCard() { return s.hasCard(); }
      public int frames() { return s.frames(); }
      public double dropout() { return s.dropout(); }
      public Frame frame(int i) {
        SyntheticScenes.Frame f = s.frame(i);
        Frame o = new Frame();
        o.planes = f.planes;
        o.t = f.tMs;
        o.truth = f.truth;
        o.allTruth = f.allTruth;
        o.inView = f.inView;
        o.partly = f.partlyInView;
        o.still = f.still;
        return o;
      }
    };
  }

  /** Runs both pipelines over one sequence (one detection per frame, shared). */
  static Result[] run(Source src, CaptureTracker.Params prm) {
    QuadDetector live = QuadDetector.live(), still = QuadDetector.still();
    Pipeline[] pipes = {new Before(), new After(prm)};
    Result[] res = new Result[2];
    List<List<Step>> steps = new ArrayList<>();
    for (int k = 0; k < 2; k++) steps.add(new ArrayList<>());
    List<Frame> meta = new ArrayList<>();
    long detNs = 0;
    java.util.Random drop = new java.util.Random(src.name().hashCode());
    for (int i = 0; i < src.frames(); i++) {
      Frame f = src.frame(i);
      int fl = Math.max(f.planes.width, f.planes.height);
      long t0 = System.nanoTime();
      QuadDetector.Quad q = live.detect(f.planes);
      detNs += System.nanoTime() - t0;
      if (drop.nextDouble() < src.dropout()) q = null;
      double sharp = q != null ? Image.frameSharpness(f.planes) : 0;
      for (int k = 0; k < 2; k++) {
        Step st = pipes[k].step(q, sharp, f.planes, f.t, fl);
        // the stored crop: the capture re-detects at 480 px on the fired frame, the live quad is the fallback
        if (st.fire) {
          QuadDetector.Quad sq = still.detect(f.planes);
          if (k == 0) { if (sq != null) st.capture = CaptureTracker.corners(sq); } // before: re-detect ?: live quad
          else st.capture = CaptureTracker.corners(CaptureTracker.chooseCrop(sq, ((After) pipes[k]).lastCaptureQuad));
        }
        steps.get(k).add(st);
      }
      f.planes = null; // keep memory flat; only metadata is needed afterwards
      f.frameLong = fl;
      meta.add(f);
    }
    for (int k = 0; k < 2; k++) {
      res[k] = measure(src, meta, steps.get(k));
      res[k].detectMs = detNs / 1e6 / Math.max(1, src.frames());
    }
    return res;
  }

  static Result measure(Source src, List<Frame> fr, List<Step> st) {
    Result r = new Result();
    r.name = src.name();
    r.scenario = src.scenario();
    r.hasCard = src.hasCard();
    r.frames = fr.size();
    long tEnd = fr.get(fr.size() - 1).t;
    r.durS = (tEnd - fr.get(0).t) / 1000.0;
    // start of the "card fully in view and held" interval
    long tIn = src.inViewMs();
    if (tIn < 0 && src.hasCard()) for (Frame f : fr) if (f.inView && f.still) { tIn = f.t; break; }
    // a clip without ground truth and without inViewMs: measured from its first frame
    if (tIn < 0 && src.hasCard() && fr.get(0).truth == null) tIn = fr.get(0).t;
    long tPart = -1;
    for (Frame f : fr) if (f.partly || (f.truth == null && src.hasCard() && f.t >= 0)) { tPart = f.t; break; }
    if (!src.hasCard()) tPart = fr.get(0).t;
    long tLock = -1, tFire = -1;
    int fireIdx = -1;
    for (int i = 0; i < st.size(); i++) {
      if (tLock < 0 && st.get(i).locked) tLock = fr.get(i).t;
      if (tFire < 0 && st.get(i).fire) { tFire = fr.get(i).t; fireIdx = i; }
    }
    if (!src.hasCard()) {
      r.falseLock = tLock >= 0 || tFire >= 0;
      r.falseCapture = tFire >= 0;
    } else if (tIn >= 0) {
      r.lockMs = tLock < 0 ? -1 : Math.max(0, tLock - tIn);
      r.captureMs = tFire < 0 ? -1 : Math.max(0, tFire - tIn);
    }
    // flicker before the lock
    long until = tLock >= 0 ? tLock : tEnd;
    boolean shown = false, prev = false;
    long firstShow = -1;
    for (int i = 0; i < st.size(); i++) {
      long t = fr.get(i).t;
      if (t < tPart) continue;
      if (t >= until) break;
      boolean v = st.get(i).visible;
      if (shown && v != prev) r.flickers++;
      if (v && !shown) { shown = true; firstShow = t; }
      prev = v;
    }
    long from = tPart < 0 ? fr.get(0).t : tPart;
    r.preLockS = Math.max(0, (until - from) / 1000.0);
    r.flickerRate = r.preLockS > 0 ? r.flickers / r.preLockS : 0;
    // colour flips after the first lock
    boolean wasLocked = false, everLocked = false;
    for (Step s : st) {
      if (everLocked && s.locked != wasLocked) r.colourFlips++;
      if (s.locked) everLocked = true;
      wasLocked = s.locked;
    }
    // jitter on still frames, displayed vs true corners
    if (src.hasCard()) {
      long jFrom = tLock >= 0 ? tLock : firstShow >= 0 ? firstShow + 300 : Long.MAX_VALUE;
      List<double[]> res = new ArrayList<>();
      double scale = 0;
      for (int i = 0; i < st.size(); i++) {
        Frame f = fr.get(i);
        Step s = st.get(i);
        if (f.t < jFrom || !f.still || !f.inView || s.display == null || f.truth == null) continue;
        // jitter of the card's overlay only; an overlay on another rectangle is counted as "wrong"
        if (Iou.iou(s.display, f.truth) < 0.8) { r.wrongFrames++; continue; }
        double[] tq = alignTo(f.truth, s.display);
        double[] d = new double[8];
        for (int k = 0; k < 8; k++) d[k] = s.display[k] - tq[k];
        res.add(d);
        scale = SCREEN_LONG / f.frameLong;
      }
      if (res.size() >= 5) {
        double[] mean = new double[8];
        for (double[] d : res) for (int k = 0; k < 8; k++) mean[k] += d[k] / res.size();
        double sq = 0;
        for (double[] d : res) for (int k = 0; k < 8; k++) sq += (d[k] - mean[k]) * (d[k] - mean[k]);
        r.jitterPx = Math.sqrt(sq / (res.size() * 4)) * scale;
      } else if (src.inViewMs() >= 0 || fr.get(0).truth == null) {
        r.jitterPx = clipJitter(fr, st, jFrom);
      }
      if (fireIdx >= 0) {
        Frame f = fr.get(fireIdx);
        double[] cap = st.get(fireIdx).capture;
        if (f.allTruth != null) {
          double best = 0;
          for (double[] c : f.allTruth) best = Math.max(best, Iou.iou(cap, c));
          r.captureIou = best;
        } else if (f.truth != null) r.captureIou = Iou.iou(cap, f.truth);
      }
    }
    return r;
  }

  /** Without ground truth (real clips): frame-to-frame display change while locked, / sqrt 2 (upper bound). */
  static double clipJitter(List<Frame> fr, List<Step> st, long from) {
    double sq = 0;
    int n = 0;
    double scale = 0;
    for (int i = 1; i < st.size(); i++) {
      Step a = st.get(i - 1), b = st.get(i);
      if (fr.get(i).t < from || !a.locked || !b.locked || a.display == null || b.display == null) continue;
      for (int k = 0; k < 8; k++) sq += (b.display[k] - a.display[k]) * (b.display[k] - a.display[k]);
      n += 4;
      scale = SCREEN_LONG / fr.get(i).frameLong;
    }
    return n < 8 ? Double.NaN : Math.sqrt(sq / n / 2) * scale;
  }

  static double[] alignTo(double[] q, double[] ref) {
    int best = 0;
    double bd = Double.MAX_VALUE;
    for (int s = 0; s < 4; s++) {
      double d = 0;
      for (int i = 0; i < 4; i++) d += Math.hypot(q[2 * ((i + s) % 4)] - ref[2 * i], q[2 * ((i + s) % 4) + 1] - ref[2 * i + 1]);
      if (d < bd) { bd = d; best = s; }
    }
    double[] o = new double[8];
    for (int i = 0; i < 4; i++) {
      o[2 * i] = q[2 * ((i + best) % 4)];
      o[2 * i + 1] = q[2 * ((i + best) % 4) + 1];
    }
    return o;
  }

  // ---------- recorded clips (dev "record analysis frames" switch, or ffmpeg-extracted video) ----------

  static final Pattern NAME = Pattern.compile("f(\\d+)_(\\d+)ms(?:_r(\\d+))?\\.(jpg|jpeg|png)$");

  /**
   * A folder of frames named {@code f<index>_<t>ms[_r<rotation>].jpg} (the app's recorder; e2e/clip-to-frames.sh
   * names video frames the same way) plus an optional {@code clip.json}: {"card": true|false, "inViewMs": 1200}.
   * Rotation is ignored (the detector is orientation-free; metrics are in frame px).
   */
  static Source clip(File dir) throws Exception {
    File[] fs = dir.listFiles((d, n) -> NAME.matcher(n).find());
    if (fs == null || fs.length == 0) throw new IllegalArgumentException("no frames in " + dir);
    Arrays.sort(fs, (a, b) -> Long.compare(idx(a), idx(b)));
    boolean card = true;
    long inView = -1;
    File cj = new File(dir, "clip.json");
    if (cj.isFile()) {
      String j = new String(java.nio.file.Files.readAllBytes(cj.toPath()), "UTF-8");
      card = !j.matches("(?s).*\"card\"\\s*:\\s*false.*");
      Matcher m = Pattern.compile("\"inViewMs\"\\s*:\\s*(\\d+)").matcher(j);
      if (m.find()) inView = Long.parseLong(m.group(1));
    }
    final boolean hasCard = card;
    final long t0 = time(fs[0]);
    final long inV = inView < 0 ? -1 : inView;
    return new Source() {
      public String name() { return dir.getName(); }
      public String scenario() { return "clip"; }
      public boolean hasCard() { return hasCard; }
      public int frames() { return fs.length; }
      public long inViewMs() { return inV; }
      public Frame frame(int i) {
        Frame f = new Frame();
        try {
          f.planes = QuadFixtureCheck.planes(fs[i]);
        } catch (Exception e) {
          throw new RuntimeException(e);
        }
        f.t = time(fs[i]) - t0;
        f.still = true;
        f.inView = inV >= 0 && f.t >= inV;
        f.partly = true;
        return f;
      }
    };
  }

  static long idx(File f) {
    Matcher m = NAME.matcher(f.getName());
    return m.find() ? Long.parseLong(m.group(1)) : 0;
  }

  static long time(File f) {
    Matcher m = NAME.matcher(f.getName());
    return m.find() ? Long.parseLong(m.group(2)) : 0;
  }

  // ---------- aggregation and report ----------

  static final class Agg {
    int n, locked, captured, falseLocks, flickers, flips;
    double preLockS, lockSum, capSum, jitSum, iouSum, iouMin = 1, detMs;
    int jitN, iouN;
    List<Long> locks = new ArrayList<>();
    List<Long> caps = new ArrayList<>();

    void add(Result r) {
      n++;
      detMs += r.detectMs;
      flickers += r.flickers;
      flips += r.colourFlips;
      preLockS += r.preLockS;
      if (!r.hasCard) {
        if (r.falseLock) falseLocks++;
        return;
      }
      if (r.lockMs >= 0) { locked++; lockSum += r.lockMs; }
      locks.add(r.lockMs < 0 ? Long.MAX_VALUE : r.lockMs);
      if (r.captureMs >= 0) { captured++; capSum += r.captureMs; }
      caps.add(r.captureMs < 0 ? Long.MAX_VALUE : r.captureMs);
      if (!Double.isNaN(r.jitterPx)) { jitSum += r.jitterPx; jitN++; }
      if (!Double.isNaN(r.captureIou)) { iouSum += r.captureIou; iouN++; iouMin = Math.min(iouMin, r.captureIou); }
    }

    double flickerRate() { return preLockS > 0 ? flickers / preLockS : 0; }
    long median(List<Long> v) { return pct(v, 0.5); }
    long p90(List<Long> v) { return pct(v, 0.9); }

    static long pct(List<Long> v, double p) {
      if (v.isEmpty()) return -1;
      List<Long> s = new ArrayList<>(v);
      s.sort(null);
      return s.get(Math.min(s.size() - 1, (int) Math.ceil(p * s.size()) - 1));
    }
  }

  static String ms(long v) { return v == Long.MAX_VALUE ? "miss" : v < 0 ? "-" : String.valueOf(v); }
  static String f2(double v) { return Double.isNaN(v) ? "-" : String.format(Locale.ROOT, "%.2f", v); }

  /** Crop IoU over the sequences that BOTH pipelines captured (same cards, same frames): before, after, n. */
  static double[] iouBoth(List<Result[]> all) {
    double a = 0, b = 0;
    int n = 0;
    for (Result[] rs : all) {
      if (Double.isNaN(rs[0].captureIou) || Double.isNaN(rs[1].captureIou)) continue;
      a += rs[0].captureIou;
      b += rs[1].captureIou;
      n++;
    }
    return new double[] {n == 0 ? Double.NaN : a / n, n == 0 ? Double.NaN : b / n, n};
  }

  static Map<String, Agg[]> aggregate(List<Result[]> all) {
    Map<String, Agg[]> m = new LinkedHashMap<>();
    for (Result[] rs : all) {
      for (String key : new String[] {rs[0].scenario, rs[0].hasCard ? "ALL-cards" : "ALL-empty"}) {
        Agg[] a = m.computeIfAbsent(key, k -> new Agg[] {new Agg(), new Agg()});
        a[0].add(rs[0]);
        a[1].add(rs[1]);
      }
    }
    // the "desk light, card held still" target group
    for (Result[] rs : all) {
      String sc = rs[0].scenario;
      if (sc.equals("still") || sc.equals("handheld") || sc.equals("clutter")) {
        Agg[] a = m.computeIfAbsent("DESK-still", k -> new Agg[] {new Agg(), new Agg()});
        a[0].add(rs[0]);
        a[1].add(rs[1]);
      }
    }
    return m;
  }

  static String report(Map<String, Agg[]> m) {
    StringBuilder sb = new StringBuilder();
    sb.append("| group | n | pipeline | lock median / p90 ms | locked | capture median / p90 ms | flicker /s before lock | colour flips | jitter px RMS | false locks | crop IoU mean (min) | detect ms |\n");
    sb.append("|---|---|---|---|---|---|---|---|---|---|---|---|\n");
    String[] names = {"before", "after"};
    for (Map.Entry<String, Agg[]> e : m.entrySet()) {
      for (int k = 0; k < 2; k++) {
        Agg a = e.getValue()[k];
        boolean card = !a.locks.isEmpty();
        sb.append(String.format(Locale.ROOT, "| %s | %d | %s | %s | %s | %s | %s | %d | %s | %s | %s | %.1f |%n", e.getKey(), a.n, names[k],
            card ? ms(a.median(a.locks)) + " / " + ms(a.p90(a.locks)) : "-", card ? a.locked + "/" + a.n : "-",
            card ? ms(a.median(a.caps)) + " / " + ms(a.p90(a.caps)) : "-", f2(a.flickerRate()), a.flips,
            a.jitN > 0 ? f2(a.jitSum / a.jitN) : "-", card ? "-" : a.falseLocks + "/" + a.n,
            a.iouN > 0 ? String.format(Locale.ROOT, "%.3f (%.3f)", a.iouSum / a.iouN, a.iouMin) : "-", a.detMs / Math.max(1, a.n)));
      }
    }
    return sb.toString();
  }

  static String json(Map<String, Agg[]> m) {
    StringBuilder sb = new StringBuilder("{");
    String[] names = {"before", "after"};
    for (Map.Entry<String, Agg[]> e : m.entrySet()) {
      sb.append('"').append(e.getKey()).append("\":{");
      for (int k = 0; k < 2; k++) {
        Agg a = e.getValue()[k];
        long med = a.median(a.locks), p90 = a.p90(a.locks), cmed = a.median(a.caps), cp90 = a.p90(a.caps);
        sb.append(String.format(Locale.ROOT, "\"%s\":{\"n\":%d,\"locked\":%d,\"captured\":%d,\"lockMedianMs\":%d,\"lockP90Ms\":%d,\"captureMedianMs\":%d,\"captureP90Ms\":%d,\"flickerPerS\":%.3f,\"colourFlips\":%d,\"jitterPx\":%s,\"falseLocks\":%d,\"iouMean\":%s,\"iouMin\":%s}%s",
            names[k], a.n, a.locked, a.captured, med == Long.MAX_VALUE ? -1 : med, p90 == Long.MAX_VALUE ? -1 : p90, cmed == Long.MAX_VALUE ? -1 : cmed, cp90 == Long.MAX_VALUE ? -1 : cp90,
            a.flickerRate(), a.flips, a.jitN > 0 ? String.format(Locale.ROOT, "%.3f", a.jitSum / a.jitN) : "null", a.falseLocks,
            a.iouN > 0 ? String.format(Locale.ROOT, "%.4f", a.iouSum / a.iouN) : "null", a.iouN > 0 ? String.format(Locale.ROOT, "%.4f", a.iouMin) : "null", k == 0 ? "," : ""));
      }
      sb.append("},");
    }
    if (sb.length() > 1) sb.setLength(sb.length() - 1);
    return sb.append("}").toString();
  }

  static List<Result[]> runAll(List<Source> srcs, CaptureTracker.Params prm, boolean verbose) {
    Result[][] out = new Result[srcs.size()][];
    java.util.stream.IntStream.range(0, srcs.size()).parallel().forEach(i -> out[i] = run(srcs.get(i), prm));
    if (verbose) for (Result[] rs : out) {
      for (int k = 0; k < 2; k++) {
        Result r = rs[k];
        System.out.printf(Locale.ROOT, "%-6s %-40s lock=%s cap=%s flick=%d/%.1fs flips=%d jit=%s iou=%s%s%n", k == 0 ? "before" : "after", r.name, ms(r.lockMs), ms(r.captureMs), r.flickers, r.preLockS, r.colourFlips, f2(r.jitterPx), f2(r.captureIou), r.hasCard ? "" : (r.falseLock ? " FALSE-LOCK" : " clean") + (r.falseCapture ? " FALSE-CAPTURE" : ""));
      }
    }
    return Arrays.asList(out);
  }

  static CaptureTracker.Params params(List<String> sets) throws Exception {
    CaptureTracker.Params p = new CaptureTracker.Params();
    for (String s : sets) {
      String[] kv = s.split("=", 2);
      java.lang.reflect.Field f = CaptureTracker.Params.class.getField(kv[0]);
      if (f.getType() == int.class) f.setInt(p, Integer.parseInt(kv[1]));
      else if (f.getType() == long.class) f.setLong(p, Long.parseLong(kv[1]));
      else f.setDouble(p, Double.parseDouble(kv[1]));
    }
    return p;
  }

  public static void main(String[] args) throws Exception {
    if (args.length < 2) {
      System.err.println("usage: ReplayHarness synth <fixtures> | heldout <heldoutDir> | clip <dir>... [--fps 15] [--per 3] [--set k=v] [-v]");
      System.exit(2);
    }
    double fps = 15;
    int per = 3;
    boolean verbose = false;
    List<String> sets = new ArrayList<>();
    List<String> pos = new ArrayList<>();
    for (int i = 1; i < args.length; i++) {
      switch (args[i]) {
        case "--fps": fps = Double.parseDouble(args[++i]); break;
        case "--per": per = Integer.parseInt(args[++i]); break;
        case "--set": sets.add(args[++i]); break;
        case "-v": verbose = true; break;
        default: pos.add(args[i]);
      }
    }
    CaptureTracker.Params prm = params(sets);
    List<Source> srcs = new ArrayList<>();
    switch (args[0]) {
      case "synth":
        for (SyntheticScenes.Seq s : SyntheticScenes.standard(new File(pos.get(0)), per, fps)) srcs.add(of(s));
        break;
      case "heldout":
        for (SyntheticScenes.Seq s : SyntheticScenes.heldout(new File(pos.get(0)), fps)) srcs.add(of(s));
        break;
      case "clip":
        for (String d : pos) srcs.add(clip(new File(d)));
        break;
      default:
        throw new IllegalArgumentException(args[0]);
    }
    long t0 = System.currentTimeMillis();
    List<Result[]> all = runAll(srcs, prm, verbose);
    Map<String, Agg[]> agg = aggregate(all);
    System.out.print(report(agg));
    double[] both = iouBoth(all);
    System.out.printf(Locale.ROOT, "crop IoU on the %d sequences both captured: before %.4f, after %.4f%n", (int) both[2], both[0], both[1]);
    System.out.printf("(%d sequences, %d ms)%n", srcs.size(), System.currentTimeMillis() - t0);
    String js = json(agg);
    System.out.println(js.substring(0, js.length() - 1) + String.format(Locale.ROOT, ",\"iouBoth\":{\"n\":%d,\"before\":%.4f,\"after\":%.4f}}", (int) both[2], both[0], both[1]));
  }
}
