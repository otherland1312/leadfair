package app.leadfair.cardcapture.core;

import java.util.Random;

/**
 * Host check of the capture state machine (CaptureTracker): the auto-capture rule of US-202 AC1/AC2
 * (fires once after a 400 ms still and sharp hold, not while the card moves, drifts or is blurred,
 * re-arms when the card leaves, "no edges" once after 3 s) plus the overlay behaviour that fixes the S1
 * flicker (One-Euro smoothing, show-after-k / keep-for-m hysteresis, IoU track continuity, corner
 * order alignment, confidence fade, lock with the card gate, unlock hysteresis). Also checks that the
 * fixture cards are sharper than the floor. Exit 1 on the first failed expectation.
 */
public final class CaptureTrackerCheck {
  static int fails = 0;

  static void expect(boolean ok, String what) {
    System.out.println((ok ? "ok   " : "FAIL ") + what);
    if (!ok) fails++;
  }

  static QuadDetector.Quad quad(double dx) {
    return quad(dx, 0, 0);
  }

  static QuadDetector.Quad quad(double dx, double dy, double noise) {
    return quad(dx, dy, noise, null);
  }

  static QuadDetector.Quad quad(double dx, double dy, double noise, Random r) {
    QuadDetector.Quad q = new QuadDetector.Quad();
    double[] xs = {100, 500, 500, 100}, ys = {100, 100, 350, 350};
    for (int i = 0; i < 4; i++) {
      q.x[i] = xs[i] + dx + (r == null ? 0 : r.nextGaussian() * noise);
      q.y[i] = ys[i] + dy + (r == null ? 0 : r.nextGaussian() * noise);
    }
    return q;
  }

  static QuadDetector.Quad rotateStart(QuadDetector.Quad q, int s) {
    QuadDetector.Quad o = new QuadDetector.Quad();
    for (int i = 0; i < 4; i++) {
      o.x[i] = q.x[(i + s) % 4];
      o.y[i] = q.y[(i + s) % 4];
    }
    return o;
  }

  public static void main(String[] args) throws Exception {
    // ---------- auto-capture rule (unchanged expectations of the earlier rule) ----------
    CaptureTracker a = new CaptureTracker();
    a.arm(0);
    int fires = 0;
    long firstFire = -1, firstLock = -1;
    int lockTicks = 0;
    for (long t = 0; t <= 1000; t += 66) {
      CaptureTracker.Out s = a.feed(quad(0), 100, t, 1280, null);
      if (s.lockedNow) lockTicks++;
      if (s.phase == CaptureTracker.Phase.LOCKED && firstLock < 0) firstLock = t;
      if (s.fire) {
        fires++;
        if (firstFire < 0) firstFire = t;
      }
    }
    expect(firstFire >= 400 && firstFire < 500, "fires after the 400 ms hold (t=" + firstFire + ")");
    expect(fires == 1, "one card held still is captured once (" + fires + ")");
    expect(firstLock >= 250 && firstLock < 400 && firstLock <= firstFire, "locks after 250 ms, before the capture (t=" + firstLock + ")");
    expect(lockTicks == 1, "one lock tick per card (" + lockTicks + ")");

    CaptureTracker m = new CaptureTracker();
    m.arm(0);
    int moving = 0, movingLocks = 0;
    for (long t = 0; t <= 2000; t += 66) {
      CaptureTracker.Out s = m.feed(quad(t / 2.0), 100, t, 1280, null);
      if (s.fire) moving++;
      if (s.phase == CaptureTracker.Phase.LOCKED) movingLocks++;
    }
    expect(moving == 0 && movingLocks == 0, "a moving card is neither locked nor captured");

    CaptureTracker b = new CaptureTracker();
    b.arm(0);
    int blurred = 0;
    for (long t = 0; t <= 2000; t += 66) if (b.feed(quad(0), 3, t, 1280, null).fire) blurred++;
    expect(blurred == 0, "a blurred frame is not captured");

    CaptureTracker r = new CaptureTracker();
    r.arm(0);
    int n = 0;
    long t = 0;
    for (int card = 0; card < 20; card++) {
      for (int k = 0; k < 12; k++, t += 66) if (r.feed(quad(card % 2 * 300), 100, t, 1280, null).fire) n++;
      for (int k = 0; k < 17; k++, t += 66) r.feed(null, 0, t, 1280, null); // card taken away for ~1.1 s
    }
    expect(n == 20, "20 cards laid down one after the other: 20 captures (" + n + ")");

    for (int px : new int[] {10, 15, 25}) {
      CaptureTracker d = new CaptureTracker();
      d.arm(0);
      int f = 0;
      for (long u = 0; u <= 2000; u += 66) if (d.feed(quad(u / 66.0 * px), 100, u, 1600, null).fire) f++;
      expect(f == 0, "M-1 a card drifting " + px + " px/frame is not captured (" + f + ")");
    }
    CaptureTracker g = new CaptureTracker();
    g.arm(0);
    int gf = 0;
    for (long u = 0; u <= 3000; u += 66) {
      boolean drop = u >= 1000 && u < 1330;
      if (g.feed(drop ? null : quad(0), 100, u, 1280, null).fire) gf++;
    }
    expect(gf == 1, "M-1 a 330 ms dropout on a held card: one capture (" + gf + ")");

    CaptureTracker e = new CaptureTracker();
    e.arm(0);
    int noEdges = 0;
    long firstAt = -1;
    for (long u = 0; u <= 7000; u += 66) {
      if (e.feed(null, 0, u, 1280, null).noEdges) {
        noEdges++;
        if (firstAt < 0) firstAt = u;
      }
    }
    expect(noEdges == 1 && firstAt >= 3000 && firstAt < 3100, "no edges reported once after 3 s (" + noEdges + " at " + firstAt + ")");

    // ---------- hysteresis and track continuity ----------
    CaptureTracker o1 = new CaptureTracker();
    o1.arm(0);
    boolean shown = false;
    for (long u = 0; u <= 1000; u += 66) if (o1.feed(u == 198 ? quad(0) : null, 100, u, 1280, null).display != null) shown = true;
    expect(!shown, "a single-frame detection is never drawn (show after 2 consistent frames)");

    // 1 in 3 frames missed (glare, thumb): the overlay stays up from the first show to the end
    CaptureTracker h = new CaptureTracker();
    h.arm(0);
    int transitions = 0;
    boolean vis = false, everShown = false;
    double minAlpha = 1;
    for (long u = 0; u <= 3000; u += 66) {
      boolean miss = (u / 66) % 3 == 2;
      CaptureTracker.Out s = h.feed(miss ? null : quad(0), 100, u, 1280, null);
      boolean v = s.display != null;
      if (everShown && v != vis) transitions++;
      if (v) everShown = true;
      if (v) minAlpha = Math.min(minAlpha, s.alpha);
      vis = v;
    }
    expect(everShown && transitions == 0, "every third frame missed: no hide/show after the first show (" + transitions + ")");
    expect(minAlpha >= 0.35 && minAlpha < 1, "a missed frame dims the overlay instead of hiding it (min alpha " + String.format("%.2f", minAlpha) + ")");

    CaptureTracker lost = new CaptureTracker();
    lost.arm(0);
    long hiddenAt = -1;
    for (long u = 0; u <= 2000; u += 66) {
      CaptureTracker.Out s = lost.feed(u < 600 ? quad(0) : null, 100, u, 1280, null);
      if (u >= 600 && s.display == null && hiddenAt < 0) hiddenAt = u;
    }
    expect(hiddenAt >= 900 && hiddenAt <= 1100, "a card taken away is hidden after the 400 ms coast (" + hiddenAt + ")");

    // one outlier frame (another rectangle) does not move the overlay; a persistent one replaces the track
    CaptureTracker out = new CaptureTracker();
    out.arm(0);
    double maxJump = 0;
    QuadDetector.Quad prev = null;
    for (long u = 0; u <= 1500; u += 66) {
      QuadDetector.Quad in = u == 660 ? quad(400, 300, 0) : quad(0);
      CaptureTracker.Out s = out.feed(in, 100, u, 1280, null);
      if (prev != null && s.display != null) maxJump = Math.max(maxJump, s.display.maxCornerShift(prev));
      if (s.display != null) prev = s.display;
    }
    expect(maxJump < 1, "a one-frame outlier does not move the overlay (max jump " + String.format("%.1f", maxJump) + " px)");
    CaptureTracker sw = new CaptureTracker();
    sw.arm(0);
    CaptureTracker.Out last = null;
    for (long u = 0; u <= 1500; u += 66) last = sw.feed(u < 700 ? quad(0) : quad(400, 300, 0), 100, u, 1280, null);
    expect(last.display != null && Math.abs(last.display.x[0] - 500) < 2, "a different card that stays replaces the track");

    // corner order rotated by the detector (card near 45°): same track, display unchanged
    CaptureTracker ro = new CaptureTracker();
    ro.arm(0);
    double maxRo = 0;
    prev = null;
    for (long u = 0; u <= 1500; u += 66) {
      QuadDetector.Quad in = (u / 66) % 2 == 0 ? quad(0) : rotateStart(quad(0), 1);
      CaptureTracker.Out s = ro.feed(in, 100, u, 1280, null);
      if (prev != null && s.display != null) maxRo = Math.max(maxRo, s.display.maxCornerShift(prev));
      if (s.display != null) prev = s.display;
    }
    expect(maxRo < 0.5, "alternating corner order is aligned: no overlay jump (" + String.format("%.2f", maxRo) + " px)");

    // ---------- One-Euro smoothing ----------
    CaptureTracker j = new CaptureTracker();
    j.arm(0);
    Random rnd = new Random(7);
    double rawSq = 0, dispSq = 0;
    int cnt = 0;
    for (long u = 0; u <= 3000; u += 33) {
      QuadDetector.Quad in = quad(0, 0, 2, rnd);
      CaptureTracker.Out s = j.feed(in, 100, u, 1600, null);
      if (u >= 500 && s.display != null) {
        QuadDetector.Quad ref = quad(0);
        for (int i = 0; i < 4; i++) {
          dispSq += Math.pow(s.display.x[i] - ref.x[i], 2) + Math.pow(s.display.y[i] - ref.y[i], 2);
          rawSq += Math.pow(in.x[i] - ref.x[i], 2) + Math.pow(in.y[i] - ref.y[i], 2);
          cnt++;
        }
      }
    }
    double rawRms = Math.sqrt(rawSq / cnt), dispRms = Math.sqrt(dispSq / cnt);
    expect(dispRms < rawRms / 2, String.format("still card with 2 px detector noise: display jitter %.2f px RMS (raw %.2f)", dispRms, rawRms));

    CaptureTracker st = new CaptureTracker();
    st.arm(0);
    long caught = -1;
    for (long u = 0; u <= 2000; u += 33) {
      // a card moving at ~1000 px/s for 200 ms, then still: the overlay is on it within 150 ms of the stop
      double x = u < 1000 ? 0 : u < 1200 ? (u - 1000) : 200;
      CaptureTracker.Out s = st.feed(quad(x), 100, u, 1600, null);
      if (u >= 1200 && caught < 0 && s.display != null && Math.abs(s.display.x[0] - 300) < 4) caught = u;
    }
    expect(caught >= 1200 && caught <= 1350, "after a fast move the overlay catches the card within 150 ms (" + (caught - 1200) + " ms)");

    // ---------- lock: gate, hysteresis ----------
    CaptureTracker gt = new CaptureTracker();
    gt.arm(0);
    int asked = 0, notCard = 0, gtFires = 0, gtLocks = 0;
    final int[] calls = {0};
    CaptureTracker.Gate never = q -> { calls[0]++; return false; };
    for (long u = 0; u <= 3000; u += 66) {
      boolean drop = u >= 1500 && u < 1950; // track lost and found again
      CaptureTracker.Out s = gt.feed(drop ? null : quad(0), 100, u, 1280, never);
      if (s.notCard) notCard++;
      if (s.fire) gtFires++;
      if (s.phase == CaptureTracker.Phase.LOCKED) gtLocks++;
    }
    asked = calls[0];
    expect(gtLocks == 0 && gtFires == 0, "a quad without printed text (phone, notepad) never locks or fires");
    expect(asked == 2 && notCard == 1, "the gate is decided once per object (best of three), also across a lost track (" + asked + " runs, " + notCard + " messages)");

    CaptureTracker hy = new CaptureTracker();
    hy.arm(0);
    boolean lockedAt1 = false, lockedAfterSmall = false, lockedAfterBig = true;
    for (long u = 0; u <= 2400; u += 66) {
      double dx = u < 1000 ? 0 : u < 1700 ? 0.02 * 1600 : 0.06 * 1600;
      CaptureTracker.Out s = hy.feed(quad(dx), 100, u, 1600, null);
      if (u == 990) lockedAt1 = s.phase == CaptureTracker.Phase.LOCKED;
      if (u == 1056) lockedAfterSmall = s.phase == CaptureTracker.Phase.LOCKED;
      if (u == 1914) lockedAfterBig = s.phase == CaptureTracker.Phase.LOCKED;
    }
    expect(lockedAt1 && lockedAfterSmall && !lockedAfterBig, "lock holds through a 2 % nudge, releases within 3 frames of a 6 % move");

    // ---------- fixture sharpness above the floor ----------
    if (args.length > 0) {
      java.io.File dir = new java.io.File(args[0], "cards");
      double min = Double.MAX_VALUE;
      for (java.io.File f : dir.listFiles()) {
        Planes p = QuadFixtureCheck.planes(f);
        int w = 640, hh = (int) Math.round(640.0 * p.height / p.width);
        min = Math.min(min, Image.sharpness(Image.downscale(p.y, p.width, p.height, p.stride, 1, w, hh), w, hh));
      }
      double floor = new CaptureTracker.Params().sharpFloor;
      expect(min > floor, "fixture sharpness min " + Math.round(min) + " > floor " + floor);
    }
    System.exit(fails == 0 ? 0 : 1);
  }
}
