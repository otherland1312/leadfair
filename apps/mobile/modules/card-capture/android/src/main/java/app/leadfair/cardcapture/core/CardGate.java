package app.leadfair.cardcapture.core;

/**
 * Card gate before auto-capture: a quad is only a business card if its inside
 * carries printed text. The quad is rectified to 512 x 320 (or 320 x 512), edges are found, and
 * dense, text-high edge blobs (words, lines) are counted inside a margin; long strokes (ruled
 * lines, handwriting, frames) and big shapes (a phone's clock, icons) do not count. Phones, tablets
 * showing pictures, notepads and empty badge holders have few such components; a printed card has
 * dozens. Pure Java; the same code runs on the host (held-out report) and in the analyser.
 */
public final class CardGate {
  private CardGate() {}

  /** Minimum number of glyph-like components; set from the tuning fixtures, never from the held-out set. */
  public static float[] lastImg; public static boolean[] lastEdges; public static int lastW, lastH; // host diagnostics

  public static int MIN_GLYPHS = 5;

  public static boolean passes(Planes p, QuadDetector.Quad q) {
    return glyphs(p, q) >= MIN_GLYPHS;
  }

  /** Number of text-like edge blobs (words or lines) inside the rectified quad. */
  public static int glyphs(Planes p, QuadDetector.Quad q) {
    double top = q.dist(0, 1), left = q.dist(3, 0);
    boolean landscape = top >= left;
    int w = landscape ? 512 : 320, h = landscape ? 320 : 512;
    double[] hm = homography(w, h, q);
    float[] img = new float[w * h];
    for (int y = 0; y < h; y++) {
      for (int x = 0; x < w; x++) {
        double d = hm[6] * x + hm[7] * y + 1;
        double sx = (hm[0] * x + hm[1] * y + hm[2]) / d, sy = (hm[3] * x + hm[4] * y + hm[5]) / d;
        img[y * w + x] = sample(p, sx, sy);
      }
    }
    float[] gx = new float[w * h], gy = new float[w * h], mag = new float[w * h];
    Image.sobel(img, w, h, gx, gy, mag);
    float thr = Math.max(30f, Image.percentile(mag, 0.80f, 30f));
    boolean[] on = new boolean[w * h];
    int mx = (int) (w * 0.07), my = (int) (h * 0.07);
    for (int y = my; y < h - my; y++) for (int x = mx; x < w - mx; x++) on[y * w + x] = mag[y * w + x] >= thr;
    lastImg = img; lastEdges = on.clone(); lastW = w; lastH = h;
    int[] stack = new int[w * h];
    int count = 0;
    for (int i = 0; i < on.length; i++) {
      if (!on[i]) continue;
      int sp = 0, minx = w, maxx = 0, miny = h, maxy = 0, n = 0;
      stack[sp++] = i;
      on[i] = false;
      while (sp > 0) {
        int j = stack[--sp], x = j % w, y = j / w;
        n++;
        minx = Math.min(minx, x); maxx = Math.max(maxx, x); miny = Math.min(miny, y); maxy = Math.max(maxy, y);
        for (int dy = -1; dy <= 1; dy++) for (int dx = -1; dx <= 1; dx++) {
          int xx = x + dx, yy = y + dy;
          if (xx < 0 || yy < 0 || xx >= w || yy >= h) continue;
          int k = yy * w + xx;
          if (on[k]) { on[k] = false; stack[sp++] = k; }
        }
      }
      int bw = maxx - minx + 1, bh = maxy - miny + 1;
      // printed text at this scale: a word or a line of words 5..36 px high, wider than high, densely
      // filled with edges; ruled lines (2-3 px), handwriting strokes (thin, sparse), a phone's big clock
      // and frames do not qualify
      double density = (double) n / (bw * bh);
      // either orientation: on a sensor frame (rotation 90) or a sideways card the lines run vertically
      int thick = Math.min(bw, bh);
      if (thick >= 5 && thick <= 36 && density >= 0.30) count++;
    }
    return count;
  }

  private static float sample(Planes p, double x, double y) {
    int ix = (int) Math.floor(x), iy = (int) Math.floor(y);
    if (ix < 0 || iy < 0 || ix >= p.width - 1 || iy >= p.height - 1) return 0;
    double fx = x - ix, fy = y - iy;
    int s = p.stride;
    double a = p.y[iy * s + ix] & 0xff, b = p.y[iy * s + ix + 1] & 0xff, c = p.y[(iy + 1) * s + ix] & 0xff, d = p.y[(iy + 1) * s + ix + 1] & 0xff;
    return (float) (a * (1 - fx) * (1 - fy) + b * fx * (1 - fy) + c * (1 - fx) * fy + d * fx * fy);
  }

  /** Projective map from the w x h rectangle onto the quad (tl, tr, br, bl). */
  static double[] homography(int w, int h, QuadDetector.Quad q) {
    double x0 = q.x[0], y0 = q.y[0], x1 = q.x[1], y1 = q.y[1], x2 = q.x[2], y2 = q.y[2], x3 = q.x[3], y3 = q.y[3];
    double dx1 = x1 - x2, dx2 = x3 - x2, dy1 = y1 - y2, dy2 = y3 - y2, sx = x0 - x1 + x2 - x3, sy = y0 - y1 + y2 - y3;
    double den = dx1 * dy2 - dx2 * dy1, g = (sx * dy2 - dx2 * sy) / den, hh = (dx1 * sy - sx * dy1) / den;
    return new double[] {(x1 - x0 + g * x1) / w, (x3 - x0 + hh * x3) / h, x0, (y1 - y0 + g * y1) / w, (y3 - y0 + hh * y3) / h, y0, g / w, hh / h};
  }
}
