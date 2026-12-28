package app.leadfair.cardcapture.core;

import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;

/**
 * Card edge detection on a grey image (US-202). Pure Java, no Android types, so the same code
 * runs in the camera analyser, in the gallery import and in the host fixture test (IoU on the
 * labelled set, {@code QuadFixtureCheck}).
 *
 * <p>Pipeline: downscale to a long side of {@code size} px, 5x5 Gaussian, Sobel, non-maximum
 * suppression, hysteresis; Hough transform voting only near each pixel's gradient direction; line
 * peaks; quads from two near-parallel line pairs about 90 degrees apart; each quad scored by edge
 * support with consistent polarity along its four sides, plus a card-aspect prior. Clutter (papers,
 * text blocks, a thumb over one edge) loses on polarity, support or aspect.
 */
public final class QuadDetector {
  /** Result in the coordinates of the input image: tl, tr, br, bl (clockwise from top-left). */
  public static final class Quad {
    public final double[] x = new double[4];
    public final double[] y = new double[4];
    public double score;
    public double support;

    public double area() {
      double a = 0;
      for (int i = 0; i < 4; i++) {
        int j = (i + 1) % 4;
        a += x[i] * y[j] - x[j] * y[i];
      }
      return Math.abs(a) / 2;
    }

    /** Long side / short side, averaged over opposite sides. */
    public double aspect() {
      double top = dist(0, 1), right = dist(1, 2), bottom = dist(2, 3), left = dist(3, 0);
      double h = (top + bottom) / 2, v = (left + right) / 2;
      return Math.max(h, v) / Math.max(1e-6, Math.min(h, v));
    }

    public double dist(int i, int j) {
      return Math.hypot(x[i] - x[j], y[i] - y[j]);
    }

    /** Largest corner displacement to another quad, in px. */
    public double maxCornerShift(Quad o) {
      double m = 0;
      for (int i = 0; i < 4; i++) m = Math.max(m, Math.hypot(x[i] - o.x[i], y[i] - o.y[i]));
      return m;
    }

    public Quad scaled(double s) {
      Quad q = new Quad();
      for (int i = 0; i < 4; i++) {
        q.x[i] = x[i] * s;
        q.y[i] = y[i] * s;
      }
      q.score = score;
      q.support = support;
      return q;
    }
  }

  private final int size;
  private final double minAreaFrac;

  /** The analyser's detector (drives auto-capture) and the capture re-detect: one place for both settings. */
  public static QuadDetector live() {
    return new QuadDetector(320, 0.025);
  }

  public static QuadDetector still() {
    return new QuadDetector(480, 0.025);
  }

  public QuadDetector() {
    this(320, 0.06);
  }

  public QuadDetector(int size, double minAreaFrac) {
    this.size = size;
    this.minAreaFrac = minAreaFrac;
  }

  /** Grey image, row-major, {@code stride} bytes per row. Returns null when no card-like quad is found. */
  public Quad detect(byte[] grey, int width, int height, int stride) {
    return detect(new Planes(grey, width, height, stride));
  }

  /** Y plane plus optional chroma (a dark card on a shadowed table often differs in colour only). */
  public Quad detect(Planes p) {
    Grad g = gradients(p);
    Quad q = detectSmall(g);
    if (q == null) return null;
    return q.scaled((double) p.width / g.w);
  }

  /** Support of a given quad (input coordinates): fixture diagnostics only. */
  public double supportOf(Planes p, double[] c) {
    Grad g = gradients(p);
    Quad q = new Quad();
    double k = (double) g.w / p.width;
    for (int i = 0; i < 4; i++) { q.x[i] = c[2 * i] * k; q.y[i] = c[2 * i + 1] * k; }
    return support(q, g, true);
  }

  static final class Grad {
    int w, h;
    /** blurred channels (luma, then chroma) with their gains, for the step test across a side */
    final java.util.List<float[]> chans = new java.util.ArrayList<>();
    final java.util.List<Float> gains = new java.util.ArrayList<>();
    float[] gx, gy, mag;
    boolean[] edge;
  }

  /** Downscale, blur and Sobel per channel; per pixel the channel with the strongest gradient wins. */
  Grad gradients(Planes p) {
    double s = Math.min(1.0, (double) size / Math.max(p.width, p.height));
    Grad g = new Grad();
    int w = g.w = Math.max(8, (int) Math.round(p.width * s));
    int h = g.h = Math.max(8, (int) Math.round(p.height * s));
    g.gx = new float[w * h];
    g.gy = new float[w * h];
    g.mag = new float[w * h];
    float[] luma = Image.gaussian5(Image.downscale(p.y, p.width, p.height, p.stride, 1, w, h), w, h);
    Image.sobel(luma, w, h, g.gx, g.gy, g.mag);
    g.chans.add(luma);
    g.gains.add(1f);
    if (p.u != null && p.v != null) {
      float[] cx = new float[w * h], cy = new float[w * h], cm = new float[w * h];
      for (int pi = 0; pi < 2; pi++) {
        byte[] plane = pi == 0 ? p.u : p.v;
        int off = pi == 0 ? p.uOffset : p.vOffset;
        float[] ch = Image.gaussian5(Image.downscale(plane, off, p.cWidth, p.cHeight, p.cStride, p.cPixelStride, w, h), w, h);
        Image.sobel(ch, w, h, cx, cy, cm);
        g.chans.add(ch);
        g.gains.add(CHROMA_GAIN);
        for (int i = 0; i < w * h; i++) {
          float m = cm[i] * CHROMA_GAIN;
          if (m > g.mag[i]) {
            g.mag[i] = m;
            g.gx[i] = cx[i] * CHROMA_GAIN;
            g.gy[i] = cy[i] * CHROMA_GAIN;
          }
        }
      }
    }
    g.edge = Image.canny(g.gx, g.gy, g.mag, w, h);
    return g;
  }

  /** Chroma has about half the dynamic range of luma in YUV. */
  static final float CHROMA_GAIN = 2.0f;

  /** Detect on precomputed gradients. Coordinates in the small image. */
  Quad detectSmall(Grad g) {
    final int w = g.w, h = g.h;
    final float[] gx = g.gx, gy = g.gy, mag = g.mag;
    final boolean[] edge = g.edge;

    // ---- Hough ----
    final int nTheta = 180;
    double diag = Math.hypot(w, h);
    int nRho = (int) Math.ceil(diag * 2) + 1;
    int[] acc = new int[nTheta * nRho];
    double[] cos = new double[nTheta], sin = new double[nTheta];
    for (int t = 0; t < nTheta; t++) {
      cos[t] = Math.cos(Math.PI * t / nTheta);
      sin[t] = Math.sin(Math.PI * t / nTheta);
    }
    for (int y = 1; y < h - 1; y++) {
      for (int x = 1; x < w - 1; x++) {
        int i = y * w + x;
        if (!edge[i]) continue;
        // normal direction of the edge = gradient direction, folded into [0, 180)
        double a = Math.toDegrees(Math.atan2(gy[i], gx[i]));
        if (a < 0) a += 180;
        int t0 = (int) Math.round(a);
        // weight by contrast (capped): faint table texture and stripes vote less than card edges
        int wgt = (int) Math.min(3, 1 + mag[i] / 48);
        for (int dt = -12; dt <= 12; dt++) {
          int t = ((t0 + dt) % nTheta + nTheta) % nTheta;
          double rho = x * cos[t] + y * sin[t];
          int r = (int) Math.round(rho + diag);
          acc[t * nRho + r] += wgt;
        }
      }
    }

    // ---- peaks (non-maximum suppression in theta x rho, theta wraps with rho mirrored) ----
    List<double[]> lines = new ArrayList<>(); // {theta(rad), rho, votes}
    int minVotes = (int) Math.max(24, 0.20 * Math.min(w, h));
    int[] order = sortedIndexDesc(acc, minVotes);
    boolean[] taken = new boolean[acc.length];
    for (int idx : order) {
      if (lines.size() >= 60) break;
      if (taken[idx]) continue;
      int t = idx / nRho, r = idx % nRho;
      double th = Math.PI * t / nTheta, rh = r - diag;
      // lines along the image border (vignette, frame edge) are never card edges
      boolean border = (Math.abs(Math.sin(th)) < 0.03 && (Math.abs(rh) < 4 || Math.abs(Math.abs(rh) - (w - 1)) < 4))
          || (Math.abs(Math.cos(th)) < 0.03 && (Math.abs(rh) < 4 || Math.abs(Math.abs(rh) - (h - 1)) < 4));
      if (!border) lines.add(new double[] {th, rh, acc[idx]});
      for (int dt = -3; dt <= 3; dt++) {
        int tt = t + dt;
        int rr0 = r;
        if (tt < 0 || tt >= nTheta) {
          tt = (tt + nTheta) % nTheta;
          rr0 = (int) Math.round(-(r - diag) + diag); // wrap: (theta+pi, -rho)
        }
        for (int dr = -4; dr <= 4; dr++) {
          int rr = rr0 + dr;
          if (rr >= 0 && rr < nRho) taken[tt * nRho + rr] = true;
        }
      }
    }
    if (lines.size() < 4) return null;

    // ---- pairs of near-parallel lines ----
    List<int[]> pairs = new ArrayList<>();
    double minSep = 0.12 * Math.min(w, h);
    for (int i = 0; i < lines.size(); i++) {
      for (int j = i + 1; j < lines.size(); j++) {
        double[] a = lines.get(i), c = lines.get(j);
        double d = angleDiff(a[0], c[0]);
        if (d > Math.toRadians(22)) continue;
        // separation measured at the image centre
        double cx = w / 2.0, cy = h / 2.0;
        double sa = cx * Math.cos(a[0]) + cy * Math.sin(a[0]) - a[1];
        double sc = cx * Math.cos(c[0]) + cy * Math.sin(c[0]) - c[1];
        if (Math.abs(a[0] - c[0]) > Math.PI / 2) sc = -sc; // c is the wrapped twin
        if (Math.abs(sa - sc) < minSep) continue;
        pairs.add(new int[] {i, j});
      }
    }

    Quad best = null;
    double minArea = minAreaFrac * w * h;
    for (int p = 0; p < pairs.size(); p++) {
      for (int q = p + 1; q < pairs.size(); q++) {
        int[] P = pairs.get(p), Q = pairs.get(q);
        double ta = meanAngle(lines.get(P[0])[0], lines.get(P[1])[0]);
        double tb = meanAngle(lines.get(Q[0])[0], lines.get(Q[1])[0]);
        double between = angleDiff(ta, tb);
        if (between < Math.toRadians(58)) continue;
        double[][] pts = new double[4][];
        pts[0] = intersect(lines.get(P[0]), lines.get(Q[0]));
        pts[1] = intersect(lines.get(P[0]), lines.get(Q[1]));
        pts[2] = intersect(lines.get(P[1]), lines.get(Q[1]));
        pts[3] = intersect(lines.get(P[1]), lines.get(Q[0]));
        boolean ok = true;
        double margin = 0.04 * Math.max(w, h);
        for (double[] pt : pts) {
          if (pt == null || pt[0] < -margin || pt[1] < -margin || pt[0] > w - 1 + margin || pt[1] > h - 1 + margin) {
            ok = false;
            break;
          }
        }
        if (!ok) continue;
        Quad cand = order(pts);
        if (cand == null) continue;
        double area = cand.area();
        if (area < minArea || area > 0.97 * w * h) continue;
        double aspect = cand.aspect();
        if (aspect < 1.35 || aspect > 2.3) continue;
        if (alongBorder(cand, w, h)) continue;
        double support = support(cand, g, false);
        if (support < 0) continue;
        // aspect prior: business cards 1.55..1.75, badges up to 2.0
        double ap = aspect < 1.45 ? 0.75 : aspect > 1.95 ? 0.8 : 1.0;
        cand.support = support;
        cand.score = support * Math.sqrt(area) * ap;
        if (best == null || cand.score > best.score) best = cand;
      }
    }
    if (best == null || best.support < 0.55) return null;
    refine(best, gx, gy, mag, edge, w, h);
    return best;
  }

  /**
   * Fraction of side samples with an edge of consistent polarity, the minimum over sides blended
   * with the mean (one side may be partly covered by a thumb). -1 when a side is clearly unsupported.
   */
  static double support(Quad q, Grad g) {
    return support(q, g, false);
  }

  /** trace: print each side's run statistics to stderr (fixture diagnostics only) */
  static double support(Quad q, Grad g, boolean trace) {
    final float[] gx = g.gx, gy = g.gy, mag = g.mag;
    final boolean[] edge = g.edge;
    final int w = g.w, h = g.h;
    double sum = 0, min = 1;
    for (int s = 0; s < 4; s++) {
      int a = s, b = (s + 1) % 4;
      double x0 = q.x[a], y0 = q.y[a], x1 = q.x[b], y1 = q.y[b];
      double len = Math.hypot(x1 - x0, y1 - y0);
      if (len < 8) return -1;
      double nx = -(y1 - y0) / len, ny = (x1 - x0) / len;
      int n = (int) Math.max(12, len / 2);
      int valid = 0, run = 0, runPol = 0, gap = 0, inRuns = 0;
      for (int k = 1; k < n; k++) {
        double t = (double) k / n;
        if (t < 0.06 || t > 0.94) continue; // corners are often rounded
        double px = x0 + (x1 - x0) * t, py = y0 + (y1 - y0) * t;
        int ix = (int) Math.round(px), iy = (int) Math.round(py);
        if (ix < 1 || iy < 1 || ix >= w - 1 || iy >= h - 1) continue;
        valid++;
        int hit = 0;
        for (int d = -2; d <= 2 && hit == 0; d++) {
          int xx = (int) Math.round(px + nx * d), yy = (int) Math.round(py + ny * d);
          if (xx < 0 || yy < 0 || xx >= w || yy >= h) continue;
          int i = yy * w + xx;
          if (!edge[i]) continue;
          double dot = (gx[i] * nx + gy[i] * ny) / Math.max(1e-6, mag[i]);
          if (dot > 0.80) hit = 1;
          else if (dot < -0.80) hit = -1;
        }
        // a real card edge is a step: the two sides differ along the whole side; a text baseline
        // or a ruled line on paper has the same colour on both sides
        if (hit != 0 && !step(g, px, py, nx, ny)) hit = 0;
        // Runs of one polarity (gaps of up to 2 samples bridged). The polarity of a card edge may
        // change where the background under it changes, but it holds for long runs; text strokes
        // and ruled lines give short, alternating runs, which do not count.
        if (hit != 0 && hit == runPol && gap <= 2) {
          run++;
          gap = 0;
        } else if (hit != 0) {
          if (run >= RUN_MIN) inRuns += run;
          run = 1;
          runPol = hit;
          gap = 0;
        } else if (++gap > 2) {
          if (run >= RUN_MIN) inRuns += run;
          run = 0;
          runPol = 0;
        }
      }
      if (run >= RUN_MIN) inRuns += run;
      if (trace) System.err.printf("  side %d valid=%d inRuns=%d%n", s, valid, inRuns);
      if (valid < 6) return -1;
      double sup = (double) inRuns / valid;
      if (sup < 0.30) return -1; // early exit: this side is not an edge
      sum += sup;
      min = Math.min(min, sup);
    }
    if (min < 0.30) return -1;
    return 0.5 * (sum / 4) + 0.5 * min;
  }

  static final int RUN_MIN = 4;

  static boolean step(Grad g, double px, double py, double nx, double ny) {
    for (int c = 0; c < g.chans.size(); c++) {
      float[] im = g.chans.get(c);
      double a = 0, b = 0;
      int na = 0, nb = 0;
      for (int d = 3; d <= 6; d++) {
        int xa = (int) Math.round(px + nx * d), ya = (int) Math.round(py + ny * d);
        int xb = (int) Math.round(px - nx * d), yb = (int) Math.round(py - ny * d);
        if (xa >= 0 && ya >= 0 && xa < g.w && ya < g.h) { a += im[ya * g.w + xa]; na++; }
        if (xb >= 0 && yb >= 0 && xb < g.w && yb < g.h) { b += im[yb * g.w + xb]; nb++; }
      }
      if (na == 0 || nb == 0) continue;
      if (Math.abs(a / na - b / nb) * g.gains.get(c) >= 9) return true;
    }
    return false;
  }

  /** Least-squares refit of each side to the edge pixels near it, then corners from the new lines. */
  static void refine(Quad q, float[] gx, float[] gy, float[] mag, boolean[] edge, int w, int h) {
    double[][] lines = new double[4][];
    for (int s = 0; s < 4; s++) {
      int a = s, b = (s + 1) % 4;
      double x0 = q.x[a], y0 = q.y[a], x1 = q.x[b], y1 = q.y[b];
      double len = Math.hypot(x1 - x0, y1 - y0);
      double nx = -(y1 - y0) / len, ny = (x1 - x0) / len;
      int n = (int) (len);
      double sx = 0, sy = 0, sxx = 0, syy = 0, sxy = 0;
      int cnt = 0;
      for (int k = 0; k < n; k++) {
        double t = (double) k / n;
        if (t < 0.08 || t > 0.92) continue;
        double px = x0 + (x1 - x0) * t, py = y0 + (y1 - y0) * t;
        double bestM = 0;
        double bx = 0, by = 0;
        for (double d = -2.5; d <= 2.5; d += 0.5) {
          int xx = (int) Math.round(px + nx * d), yy = (int) Math.round(py + ny * d);
          if (xx < 0 || yy < 0 || xx >= w || yy >= h) continue;
          int i = yy * w + xx;
          if (!edge[i]) continue;
          double dot = Math.abs(gx[i] * nx + gy[i] * ny) / Math.max(1e-6, mag[i]);
          if (dot < 0.85) continue;
          if (mag[i] > bestM) {
            bestM = mag[i];
            bx = xx;
            by = yy;
          }
        }
        if (bestM > 0) {
          sx += bx;
          sy += by;
          sxx += bx * bx;
          syy += by * by;
          sxy += bx * by;
          cnt++;
        }
      }
      if (cnt < 10) return; // keep the Hough corners
      double mx = sx / cnt, my = sy / cnt;
      double cxx = sxx / cnt - mx * mx, cyy = syy / cnt - my * my, cxy = sxy / cnt - mx * my;
      // principal direction of the scatter = line direction; normal = the other eigenvector
      double theta = 0.5 * Math.atan2(2 * cxy, cxx - cyy);
      double dx = Math.cos(theta), dy = Math.sin(theta);
      double ntheta = Math.atan2(dx, -dy); // normal angle
      double rho = mx * Math.cos(ntheta) + my * Math.sin(ntheta);
      lines[s] = new double[] {ntheta, rho};
    }
    double[] nx = new double[4], ny = new double[4];
    for (int c = 0; c < 4; c++) {
      // corner c lies between side c-1 and side c
      double[] p = intersect(lines[(c + 3) % 4], lines[c]);
      if (p == null) return;
      nx[c] = p[0];
      ny[c] = p[1];
    }
    // accept only a small correction (guards against a refit that jumped to another edge)
    double lim = 0.04 * Math.max(w, h);
    for (int c = 0; c < 4; c++) if (Math.hypot(nx[c] - q.x[c], ny[c] - q.y[c]) > lim) return;
    for (int c = 0; c < 4; c++) {
      q.x[c] = nx[c];
      q.y[c] = ny[c];
    }
  }

  /** A side that runs along the image border is the frame edge (vignette, crop), not a card edge. */
  static boolean alongBorder(Quad q, int w, int h) {
    double m = 0.02 * Math.max(w, h);
    for (int s = 0; s < 4; s++) {
      int a = s, b = (s + 1) % 4;
      boolean left = q.x[a] < m && q.x[b] < m, right = q.x[a] > w - 1 - m && q.x[b] > w - 1 - m;
      boolean top = q.y[a] < m && q.y[b] < m, bottom = q.y[a] > h - 1 - m && q.y[b] > h - 1 - m;
      if (left || right || top || bottom) return true;
    }
    return false;
  }

  // ---- geometry helpers ----

  static double angleDiff(double a, double b) {
    double d = Math.abs(a - b) % Math.PI;
    return Math.min(d, Math.PI - d);
  }

  static double meanAngle(double a, double b) {
    if (Math.abs(a - b) > Math.PI / 2) {
      if (a < b) a += Math.PI;
      else b += Math.PI;
    }
    return ((a + b) / 2) % Math.PI;
  }

  static double[] intersect(double[] l1, double[] l2) {
    double c1 = Math.cos(l1[0]), s1 = Math.sin(l1[0]), c2 = Math.cos(l2[0]), s2 = Math.sin(l2[0]);
    double det = c1 * s2 - s1 * c2;
    if (Math.abs(det) < 1e-6) return null;
    return new double[] {(l1[1] * s2 - s1 * l2[1]) / det, (c1 * l2[1] - l1[1] * c2) / det};
  }

  /** Orders 4 points clockwise starting at the top-left; null when not a convex quad. */
  static Quad order(double[][] pts) {
    double cx = 0, cy = 0;
    for (double[] p : pts) {
      cx += p[0] / 4;
      cy += p[1] / 4;
    }
    final double fcx = cx, fcy = cy;
    double[][] s = pts.clone();
    Arrays.sort(s, (a, b) -> Double.compare(Math.atan2(a[1] - fcy, a[0] - fcx), Math.atan2(b[1] - fcy, b[0] - fcx)));
    // atan2 order with y down = clockwise on screen; start at the point with the smallest x+y
    int start = 0;
    for (int i = 1; i < 4; i++) if (s[i][0] + s[i][1] < s[start][0] + s[start][1]) start = i;
    Quad q = new Quad();
    for (int i = 0; i < 4; i++) {
      q.x[i] = s[(start + i) % 4][0];
      q.y[i] = s[(start + i) % 4][1];
    }
    // convexity: all cross products of consecutive edges have the same sign
    int sign = 0;
    for (int i = 0; i < 4; i++) {
      int j = (i + 1) % 4, k = (i + 2) % 4;
      double cr = (q.x[j] - q.x[i]) * (q.y[k] - q.y[j]) - (q.y[j] - q.y[i]) * (q.x[k] - q.x[j]);
      int sg = cr > 0 ? 1 : -1;
      if (sign == 0) sign = sg;
      else if (sg != sign) return null;
    }
    return q;
  }

  private static int[] sortedIndexDesc(int[] acc, int min) {
    int n = 0;
    for (int v : acc) if (v >= min) n++;
    long[] packed = new long[n];
    int k = 0;
    for (int i = 0; i < acc.length; i++) if (acc[i] >= min) packed[k++] = ((long) acc[i] << 32) | i;
    Arrays.sort(packed);
    int[] out = new int[n];
    for (int i = 0; i < n; i++) out[i] = (int) (packed[n - 1 - i] & 0xffffffffL);
    return out;
  }
}
