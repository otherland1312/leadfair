package app.leadfair.cardcapture.core;

/**
 * Card tracking, overlay state and auto-capture in one state machine (US-202;
 * seen on a phone: "the border flickers some time before catching the card"). The live detector
 * runs on every analysed frame and is noisy: it misses single frames, its corners jump by a detector
 * pixel (5 px on a 1600 px frame), and now and then it finds another rectangle. This class turns that
 * into a calm overlay and a reliable trigger:
 *
 * <ul>
 *   <li><b>Track continuity.</b> A detection belongs to the current track when its IoU with the track's
 *       last detection is high (corner order aligned first). Anything else is a candidate; a new track
 *       starts only after {@code confirmFrames} consistent candidate frames, so a one-frame outlier is
 *       never drawn.
 *   <li><b>Hysteresis.</b> The track is shown after {@code confirmFrames} frames and kept for
 *       {@code coastMs} after the last detection (dimming, not blinking); a glare frame or a passing
 *       thumb does not hide it.
 *   <li><b>Smoothing.</b> Corners go through a One-Euro filter: still card = no jitter, moving card =
 *       little lag.
 *   <li><b>Confidence.</b> {@code alpha} follows the hit rate (exponential, floor while the track
 *       lives): the overlay fades instead of switching on and off.
 *   <li><b>Lock.</b> LOCKED once the detections held still for {@code lockMs}, the frame is sharp and the
 *       card gate passed (printed text inside; best of three frames, decided once per track: a phone
 *       or notepad never locks).
 *       It stays locked until the card moves by {@code unlockFrac} of the frame or the track is lost.
 *   <li><b>Auto-capture.</b> Fires once per card on a locked track after {@code holdMs} still and sharp
 *       (timing.autocapture-hold), always on a frame with its own detection. Re-arms when
 *       the card has been gone for {@code rearmLostMs} or moved by {@code newCardFrac} of the frame
 *       Reports "no edges" once after {@code noEdgesMs} without any detection.
 * </ul>
 *
 * Stability is measured on the detections against the quad where the hold started (cumulative, a
 * slowly drifting card never holds); the filter only feeds the display. Pure Java; all
 * calls on one thread (the frame source's).
 */
public final class CaptureTracker {
  /** The card gate (CardGate.passes on this frame), asked at most once per track. */
  public interface Gate {
    boolean passes(QuadDetector.Quad q);
  }

  public enum Phase { NONE, TRACKING, LOCKED }

  public static final class Params {
    public int confirmFrames = 2;
    /** candidate frames further apart than this do not confirm each other */
    public long confirmGapMs = 250;
    public double matchIou = 0.55;
    public long coastMs = 400;
    public long lockMs = 250;
    public long holdMs = 400;
    public double stillFrac = 0.015;
    public double unlockFrac = 0.035;
    public long noEdgesMs = 3000;
    public long rearmLostMs = 1000;
    public double newCardFrac = 0.30;
    /** One-Euro on corner coordinates in per-mille of the frame's long side */
    public double minCutoff = 1.5, beta = 0.1, dCutoff = 1.0;
    /** confidence time constant and its floor while the track lives */
    public long confTauMs = 140;
    public double confFloor = 0.35;
    /** sharpness: absolute floor (Laplacian variance, 640 px) and the share of the recent peak */
    public double sharpFloor = 12, sharpRel = 0.7;
  }

  public static final class Out {
    public Phase phase = Phase.NONE;
    /** smoothed quad in frame coordinates; null when nothing is shown */
    public QuadDetector.Quad display;
    /** 0..1: overlay opacity (confidence) */
    public double alpha;
    /** the track entered LOCKED on this frame (haptic tick, snap animation) */
    public boolean lockedNow;
    public boolean fire;
    /** this frame's detection when {@code fire} (the capture hint) */
    public QuadDetector.Quad captureQuad;
    public boolean noEdges;
    /** the card gate rejected this track on this frame (phone, notepad, empty holder) */
    public boolean notCard;
    /** the current track was rejected by the gate */
    public boolean gateFailed;
    /** a detection matched the track on this frame */
    public boolean detected;
    public long holdMs;
    public double sharpness;
  }

  private static final int HIST = 5;
  private static final int GATE_UNKNOWN = 0, GATE_PASS = 1, GATE_FAIL = 2;

  private static final class Track {
    final OneEuro[] f = new OneEuro[8];
    QuadDetector.Quad lastRaw;
    /** the outlier-robust version of the last detection (filter input, hold, lock) */
    QuadDetector.Quad lastUse;
    QuadDetector.Quad anchor;
    QuadDetector.Quad lockQuad;
    long lastSeen, lastUpdate, stableSince, createdAt;
    double conf = 1;
    long confAt;
    int gate = GATE_UNKNOWN, gatePass, gateFail;
    boolean locked;
    // the last five matched detections (newest last): temporal median against outliers
    final QuadDetector.Quad[] hist = new QuadDetector.Quad[HIST];
    final long[] histAt = new long[HIST];
    int histN;

    void push(QuadDetector.Quad q, long t) {
      if (histN == HIST) {
        System.arraycopy(hist, 1, hist, 0, HIST - 1);
        System.arraycopy(histAt, 1, histAt, 0, HIST - 1);
        histN = HIST - 1;
      }
      hist[histN] = q;
      histAt[histN++] = t;
    }
  }

  public final Params p;
  private Track track;
  // candidate for a new track: consecutive consistent detections
  private QuadDetector.Quad cand, candFirst;
  private long candAt, candFirstAt;
  private int candHits;
  private boolean candStill;
  // auto-capture arming (detections, not the track)
  private long armedAt = -1, lastRawAt = -1;
  private boolean noEdgesSent, fired;
  private QuadDetector.Quad firedQuad, gateFailedQuad;
  private double peakSharp;
  private long peakAt;

  public CaptureTracker() {
    this(new Params());
  }

  public CaptureTracker(Params p) {
    this.p = p;
  }

  /** Start (or restart) a card-mode session: no track, the no-edges clock starts now. */
  public void arm(long tMs) {
    armedAt = tMs;
    noEdgesSent = false;
    fired = false;
    firedQuad = null;
    gateFailedQuad = null;
    track = null;
    cand = null;
    candHits = 0;
    lastRawAt = -1;
    peakSharp = 0;
  }

  /** The fire could not be served (a capture is still running): try again on a later frame. */
  public void unfire() {
    fired = false;
    firedQuad = null;
  }

  /** A manual shutter (or a badge read in card mode) counts as a capture of the current card. */
  public void markCaptured(QuadDetector.Quad q) {
    fired = true;
    firedQuad = q;
  }

  public Phase phase() {
    return track == null ? Phase.NONE : track.locked ? Phase.LOCKED : Phase.TRACKING;
  }

  /** When the current track started (first candidate frame), -1 without a track. */
  public long trackStartedAt() {
    return track == null ? -1 : track.createdAt;
  }

  /**
   * One analysed frame. {@code raw} = the live detector's quad or null; {@code sharp} = variance of
   * the Laplacian; {@code frameLong} = long side of the frame in the quad's units; {@code gate} may be
   * null (every quad counts as a card).
   */
  public Out feed(QuadDetector.Quad raw, double sharp, long tMs, int frameLong, Gate gate) {
    if (armedAt < 0) arm(tMs);
    Out o = new Out();
    o.sharpness = sharp;
    double lim = p.stillFrac * frameLong;

    // ---- arming (on detections) ----
    if (raw == null) {
      if (fired && lastRawAt >= 0 && tMs - lastRawAt >= p.rearmLostMs) {
        fired = false;
        firedQuad = null;
        gateFailedQuad = null;
        armedAt = tMs;
        noEdgesSent = false;
      }
      if (!noEdgesSent && !fired && tMs - Math.max(armedAt, lastRawAt) >= p.noEdgesMs) {
        noEdgesSent = true;
        o.noEdges = true;
      }
    } else {
      lastRawAt = tMs;
      if (fired && firedQuad != null && raw.maxCornerShift(firedQuad) > p.newCardFrac * frameLong) {
        fired = false;
        firedQuad = null;
        gateFailedQuad = null;
      }
      if (sharp > peakSharp || tMs - peakAt > 1000) {
        peakSharp = sharp;
        peakAt = tMs;
      }
    }

    // ---- association ----
    QuadDetector.Quad det = null; // this frame's detection, aligned to the track
    if (raw != null) {
      if (track != null) {
        QuadDetector.Quad a = align(raw, track.lastRaw);
        if (iou(a, track.lastRaw) >= p.matchIou) {
          det = a;
          cand = null;
          candHits = 0;
        } else if (candidate(raw, tMs, lim)) {
          track = newTrack(tMs, frameLong, lim);
          det = track.lastRaw;
        }
      } else if (candidate(raw, tMs, lim)) {
        track = newTrack(tMs, frameLong, lim);
        det = track.lastRaw;
      }
    }

    Track tr = track;
    if (tr != null && det != null && det != tr.lastRaw) {
      // update the matched track with the outlier-robust detection
      tr.push(det, tMs);
      QuadDetector.Quad use = robust(tr, lim);
      double dt = Math.max(1, tMs - tr.lastUpdate) / 1000.0;
      double k = 1000.0 / frameLong;
      for (int i = 0; i < 4; i++) {
        tr.f[2 * i].filter(use.x[i] * k, dt);
        tr.f[2 * i + 1].filter(use.y[i] * k, dt);
      }
      tr.lastRaw = det;
      tr.lastUse = use;
      tr.lastUpdate = tMs;
      tr.lastSeen = tMs;
      if (use.maxCornerShift(tr.anchor) > lim) {
        tr.anchor = use;
        tr.stableSince = tMs;
      }
    } else if (tr != null && raw != null && det == null && !tr.locked) {
      // a detection that contradicts the track (another rectangle) before the lock: the scene is
      // ambiguous, the hold restarts (after the lock it counts as a miss: the gate-checked track wins)
      tr.stableSince = tMs;
      tr.anchor = tr.lastRaw;
    }
    if (tr != null && det == null && tMs - tr.lastSeen > p.coastMs) {
      track = tr = null; // lost: the overlay fades out
    }
    if (tr == null) {
      o.phase = Phase.NONE;
      return o;
    }

    // ---- confidence (fade) ----
    double dtc = Math.max(0, tMs - tr.confAt);
    tr.confAt = tMs;
    double target = det != null ? 1 : 0;
    tr.conf += (target - tr.conf) * (1 - Math.exp(-dtc / p.confTauMs));
    o.alpha = Math.max(p.confFloor, tr.conf);
    o.detected = det != null;
    o.holdMs = tMs - tr.stableSince;

    // ---- lock (card gate once per track) ----
    boolean sharpOk = det != null && sharp >= p.sharpFloor && sharp >= p.sharpRel * peakSharp;
    if (!tr.locked) {
      if (det != null && o.holdMs >= p.lockMs && sharpOk && tr.gate != GATE_FAIL) {
        if (tr.gate == GATE_UNKNOWN) {
          // the gate's glyph count varies from frame to frame near its threshold: best of three frames
          if (gate == null || gate.passes(det)) tr.gatePass++;
          else tr.gateFail++;
          if (tr.gatePass >= 2 || gate == null) tr.gate = GATE_PASS;
          else if (tr.gateFail >= 2) tr.gate = GATE_FAIL;
          if (tr.gate == GATE_FAIL) {
            o.notCard = true;
            markCaptured(det); // a gated quad is not captured until it leaves
            gateFailedQuad = det;
          }
        }
        if (tr.gate == GATE_PASS) {
          tr.locked = true;
          tr.lockQuad = tr.lastUse;
          // no second tick for a card that was already captured (re-found after a dropout)
          o.lockedNow = !fired;
        }
      }
    } else if (det != null && tr.lastUse.maxCornerShift(tr.lockQuad) > p.unlockFrac * frameLong) {
      tr.locked = false;
    }
    o.gateFailed = tr.gate == GATE_FAIL;

    // ---- auto-capture ----
    // only on a frame whose own detection agrees with the track (not an outlier the median replaced)
    if (tr.locked && det != null && tr.lastUse == det && sharpOk && o.holdMs >= p.holdMs && !fired) {
      o.fire = true;
      o.captureQuad = det;
      fired = true;
      firedQuad = det;
    }

    o.phase = tr.locked ? Phase.LOCKED : Phase.TRACKING;
    o.display = filtered(tr, frameLong);
    return o;
  }

  /** Feed a detection into the candidate; true when it confirms a new track. */
  private boolean candidate(QuadDetector.Quad raw, long tMs, double lim) {
    if (cand != null && tMs - candAt <= p.confirmGapMs) {
      QuadDetector.Quad a = align(raw, cand);
      if (iou(a, cand) >= p.matchIou) {
        candHits++;
        candStill &= a.maxCornerShift(candFirst) <= lim;
        cand = a;
        candAt = tMs;
        return candHits >= p.confirmFrames;
      }
    }
    cand = raw;
    candFirst = raw;
    candAt = tMs;
    candFirstAt = tMs;
    candHits = 1;
    candStill = true;
    return candHits >= p.confirmFrames;
  }

  private Track newTrack(long tMs, int frameLong, double lim) {
    Track t = new Track();
    double k = 1000.0 / frameLong;
    for (int i = 0; i < 4; i++) {
      t.f[2 * i] = new OneEuro(p.minCutoff, p.beta, p.dCutoff);
      t.f[2 * i + 1] = new OneEuro(p.minCutoff, p.beta, p.dCutoff);
      t.f[2 * i].reset(cand.x[i] * k);
      t.f[2 * i + 1].reset(cand.y[i] * k);
    }
    t.lastRaw = t.lastUse = cand;
    t.push(cand, tMs);
    t.lastSeen = t.lastUpdate = t.confAt = tMs;
    t.createdAt = candFirstAt;
    // the confirmation frames count towards the hold when the card was already still in them
    t.anchor = candStill ? candFirst : cand;
    t.stableSince = candStill ? candFirstAt : tMs;
    // a rejected quad stays rejected when it is found again (no second gate run, no second message)
    if (fired && gateFailedQuad != null && cand.maxCornerShift(gateFailedQuad) <= p.newCardFrac * frameLong) t.gate = GATE_FAIL;
    cand = null;
    candHits = 0;
    return t;
  }

  /**
   * The newest detection, or the per-coordinate median of the recent ones (up to five within 500 ms)
   * when the newest one jumps away from that median without continuing a steady motion: the detector
   * sometimes picks a neighbouring line (a shadow, a desk edge) for a frame or two, which must neither
   * move the overlay nor restart the hold. A jump to a new place is taken after up to two frames; a
   * steady motion passes straight through (it continues the step between the two detections before).
   */
  static QuadDetector.Quad robust(Track t, double lim) {
    int n = t.histN;
    QuadDetector.Quad d = t.hist[n - 1];
    int from = n - 1;
    while (from > 0 && t.histAt[n - 1] - t.histAt[from - 1] <= 500) from--;
    int k = n - from;
    if (k < 3) return d;
    QuadDetector.Quad m = new QuadDetector.Quad();
    double[] v = new double[k];
    for (int i = 0; i < 4; i++) {
      for (int j = 0; j < k; j++) v[j] = t.hist[from + j].x[i];
      m.x[i] = median(v);
      for (int j = 0; j < k; j++) v[j] = t.hist[from + j].y[i];
      m.y[i] = median(v);
    }
    if (d.maxCornerShift(m) <= lim) return d;
    // steady motion: the newest detection continues the step between the two before it
    QuadDetector.Quad a = t.hist[n - 3], b = t.hist[n - 2];
    double dev = 0, step = 0;
    for (int i = 0; i < 4; i++) {
      dev = Math.max(dev, Math.hypot(d.x[i] - (2 * b.x[i] - a.x[i]), d.y[i] - (2 * b.y[i] - a.y[i])));
      step = Math.max(step, Math.hypot(b.x[i] - a.x[i], b.y[i] - a.y[i]));
    }
    if (step > lim && dev <= 0.75 * step) return d;
    m.score = d.score;
    m.support = d.support;
    return m;
  }

  private static double median(double[] v) {
    double[] s = v.clone();
    java.util.Arrays.sort(s);
    return s.length % 2 == 1 ? s[s.length / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
  }



  private static QuadDetector.Quad filtered(Track t, int frameLong) {
    QuadDetector.Quad q = new QuadDetector.Quad();
    double k = frameLong / 1000.0;
    for (int i = 0; i < 4; i++) {
      q.x[i] = t.f[2 * i].value() * k;
      q.y[i] = t.f[2 * i + 1].value() * k;
    }
    q.score = t.lastRaw.score;
    q.support = t.lastRaw.support;
    return q;
  }

  /** {@code q} with its corners cyclically shifted to best match {@code ref} (a card near 45° may change its "top-left"). */
  static QuadDetector.Quad align(QuadDetector.Quad q, QuadDetector.Quad ref) {
    int best = 0;
    double bestD = Double.MAX_VALUE;
    for (int s = 0; s < 4; s++) {
      double d = 0;
      for (int i = 0; i < 4; i++) d += Math.hypot(q.x[(i + s) % 4] - ref.x[i], q.y[(i + s) % 4] - ref.y[i]);
      if (d < bestD) {
        bestD = d;
        best = s;
      }
    }
    if (best == 0) return q;
    QuadDetector.Quad o = new QuadDetector.Quad();
    for (int i = 0; i < 4; i++) {
      o.x[i] = q.x[(i + best) % 4];
      o.y[i] = q.y[(i + best) % 4];
    }
    o.score = q.score;
    o.support = q.support;
    return o;
  }

  /**
   * The quad to crop with: the capture's high-resolution re-detect when it agrees with the tracked
   * card, else the tracked quad (the re-detect picked another line on this one frame, or found nothing).
   */
  public static QuadDetector.Quad chooseCrop(QuadDetector.Quad still, QuadDetector.Quad tracked) {
    if (still == null) return tracked;
    if (tracked == null) return still;
    return iou(still, tracked) >= 0.85 ? still : tracked;
  }

  static double iou(QuadDetector.Quad a, QuadDetector.Quad b) {
    return Iou.iou(corners(a), corners(b));
  }

  public static double[] corners(QuadDetector.Quad q) {
    return new double[] {q.x[0], q.y[0], q.x[1], q.y[1], q.x[2], q.y[2], q.x[3], q.y[3]};
  }
}
