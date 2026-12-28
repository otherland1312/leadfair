package app.leadfair.cardcapture.core;

/**
 * BASELINE REFERENCE ONLY (test source set): the auto-capture rule as it shipped before CaptureTracker,
 * kept verbatim so the replay harness can report "before" numbers. The app uses CaptureTracker.
 *
 * Original description:
 * Auto-capture rule (US-202): fire once when a card quad has held still for
 * {@code holdMs} (timing.autocapture-hold, 400 ms) and the frame is sharp; then wait until the card
 * has been out of the frame for >= 1 s (or moved > 30 % away) before arming again, so one card held in
 * front of the camera is captured once. Stability is measured against the quad where the hold started
 * (1 % of the frame's long side), so a slowly drifting card never fires. Reports "no edges" once when card mode has seen no quad for
 * {@code noEdgesMs} (3 s: the shutter pulses and "Adjust crop" is offered). Pure Java.
 */
public final class LegacyAutoCapture {
  public static final class State {
    public boolean hasQuad;
    /** quad held still long enough and sharp: corners turn to the accent colour */
    public boolean ready;
    /** capture now (at most once per card) */
    public boolean fire;
    /** emitted once per arming when no quad was seen for noEdgesMs */
    public boolean noEdges;
    public long holdMs;
    public double sharpness;
  }

  private final long holdMs;
  private final long noEdgesMs;
  private final double maxShiftFrac;
  private final long rearmLostMs;

  private QuadDetector.Quad last;
  /** quad where the current hold started: the whole hold is measured against it (no slow drift) */
  private QuadDetector.Quad anchor;
  private long stableSince = -1;
  private long lastQuadAt = -1;
  private long armedAt = -1;
  private boolean noEdgesSent;
  private boolean fired;
  private QuadDetector.Quad firedQuad;
  private double peakSharp;
  private long peakAt;

  public LegacyAutoCapture() {
    this(400, 3000, 0.01, 1000);
  }

  public LegacyAutoCapture(long holdMs, long noEdgesMs, double maxShiftFrac, long rearmLostMs) {
    this.holdMs = holdMs;
    this.noEdgesMs = noEdgesMs;
    this.maxShiftFrac = maxShiftFrac;
    this.rearmLostMs = rearmLostMs;
  }

  /** Start (or restart) a card-mode session: the 3 s no-edges clock starts now. */
  public void arm(long tMs) {
    armedAt = tMs;
    noEdgesSent = false;
    fired = false;
    firedQuad = null;
    last = null;
    anchor = null;
    stableSince = -1;
    lastQuadAt = -1;
    peakSharp = 0;
  }

  /** The fire could not be served (a capture is still running): try again on a later frame. */
  public void unfire() {
    fired = false;
    firedQuad = null;
  }

  /** A manual shutter counts as a capture of the current card. */
  public void markCaptured(QuadDetector.Quad q) {
    fired = true;
    firedQuad = q;
  }

  /**
   * One analysed frame. {@code frameLong} = long side of the frame in the quad's units;
   * {@code sharp} = variance of the Laplacian (any monotone sharpness measure).
   */
  public State feed(QuadDetector.Quad q, double sharp, long tMs, int frameLong) {
    if (armedAt < 0) arm(tMs);
    State s = new State();
    s.sharpness = sharp;
    if (q == null) {
      last = null;
      anchor = null;
      stableSince = -1;
      // re-arm only after the captured card has been gone for >= 1 s: a glare flicker or a hand passing
      // (a few hundred ms without a quad) does not capture the same card twice
      if (fired && lastQuadAt >= 0 && tMs - lastQuadAt >= rearmLostMs) {
        fired = false;
        firedQuad = null;
        armedAt = tMs;
        noEdgesSent = false;
      }
      if (!noEdgesSent && !fired && tMs - Math.max(armedAt, lastQuadAt) >= noEdgesMs) {
        noEdgesSent = true;
        s.noEdges = true;
      }
      return s;
    }
    s.hasQuad = true;
    lastQuadAt = tMs;
    double lim = maxShiftFrac * frameLong;
    // stability against the anchor of the hold (cumulative), not frame to frame: a card drifting a few
    // px per frame never "holds"
    if (anchor == null || q.maxCornerShift(anchor) > lim) {
      anchor = q;
      stableSince = tMs;
      peakSharp = sharp;
      peakAt = tMs;
    }
    last = q;
    if (sharp > peakSharp || tMs - peakAt > 1000) {
      peakSharp = sharp;
      peakAt = tMs;
    }
    // a card moved far from where it was captured is a new card
    if (fired && firedQuad != null && q.maxCornerShift(firedQuad) > 0.30 * frameLong) {
      fired = false;
      firedQuad = null;
    }
    s.holdMs = tMs - stableSince;
    boolean sharpEnough = sharp >= SHARP_FLOOR && sharp >= 0.7 * peakSharp;
    s.ready = s.holdMs >= holdMs && sharpEnough;
    if (s.ready && !fired) {
      s.fire = true;
      fired = true;
      firedQuad = q;
    }
    return s;
  }

  /** Below this the frame is motion-blurred or out of focus (Laplacian variance on a 640 px image). */
  public static double SHARP_FLOOR = 12;
}
