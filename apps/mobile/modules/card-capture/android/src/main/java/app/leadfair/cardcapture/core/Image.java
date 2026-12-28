package app.leadfair.cardcapture.core;

/** Small image operations on grey float buffers (values 0..255). Pure Java. */
public final class Image {
  private Image() {}

  /** Area-average downscale of an 8-bit grey buffer to w x h. */
  public static float[] downscale(byte[] src, int sw, int sh, int stride, int pixelStride, int w, int h) {
    return downscale(src, 0, sw, sh, stride, pixelStride, w, h);
  }

  public static float[] downscale(byte[] src, int offset, int sw, int sh, int stride, int pixelStride, int w, int h) {
    float[] out = new float[w * h];
    double fx = (double) sw / w, fy = (double) sh / h;
    for (int y = 0; y < h; y++) {
      int y0 = (int) (y * fy), y1 = Math.max(y0 + 1, Math.min(sh, (int) ((y + 1) * fy)));
      for (int x = 0; x < w; x++) {
        int x0 = (int) (x * fx), x1 = Math.max(x0 + 1, Math.min(sw, (int) ((x + 1) * fx)));
        // sample at most a 4x4 grid inside the cell (fast enough for 1080p frames)
        int sx = Math.max(1, (x1 - x0) / 4), sy = Math.max(1, (y1 - y0) / 4);
        int sum = 0, n = 0;
        for (int yy = y0; yy < y1; yy += sy) {
          int row = offset + yy * stride;
          for (int xx = x0; xx < x1; xx += sx) {
            sum += src[row + xx * pixelStride] & 0xff;
            n++;
          }
        }
        out[y * w + x] = (float) sum / n;
      }
    }
    return out;
  }

  public static float[] gaussian5(float[] in, int w, int h) {
    final float[] k = {1, 4, 6, 4, 1};
    float[] tmp = new float[w * h], out = new float[w * h];
    for (int y = 0; y < h; y++) {
      for (int x = 0; x < w; x++) {
        float s = 0;
        for (int i = -2; i <= 2; i++) s += k[i + 2] * in[y * w + clamp(x + i, w)];
        tmp[y * w + x] = s / 16f;
      }
    }
    for (int y = 0; y < h; y++) {
      for (int x = 0; x < w; x++) {
        float s = 0;
        for (int i = -2; i <= 2; i++) s += k[i + 2] * tmp[clamp(y + i, h) * w + x];
        out[y * w + x] = s / 16f;
      }
    }
    return out;
  }

  public static void sobel(float[] b, int w, int h, float[] gx, float[] gy, float[] mag) {
    for (int y = 1; y < h - 1; y++) {
      for (int x = 1; x < w - 1; x++) {
        int i = y * w + x;
        float a = b[i - w - 1], c = b[i - w + 1], d = b[i - 1], f = b[i + 1], g = b[i + w - 1], k = b[i + w + 1];
        float vx = (c + 2 * f + k) - (a + 2 * d + g);
        float vy = (g + 2 * b[i + w] + k) - (a + 2 * b[i - w] + c);
        gx[i] = vx;
        gy[i] = vy;
        mag[i] = (float) Math.sqrt(vx * vx + vy * vy);
      }
    }
  }

  /** Thin edges: non-maximum suppression + hysteresis with thresholds from the magnitude histogram. */
  public static boolean[] canny(float[] gx, float[] gy, float[] mag, int w, int h) {
    float[] nms = new float[w * h];
    for (int y = 1; y < h - 1; y++) {
      for (int x = 1; x < w - 1; x++) {
        int i = y * w + x;
        float m = mag[i];
        if (m < 4) continue;
        double a = Math.atan2(gy[i], gx[i]);
        if (a < 0) a += Math.PI;
        int o1, o2;
        if (a < Math.PI / 8 || a >= 7 * Math.PI / 8) { o1 = i - 1; o2 = i + 1; }
        else if (a < 3 * Math.PI / 8) { o1 = i - w - 1; o2 = i + w + 1; }
        else if (a < 5 * Math.PI / 8) { o1 = i - w; o2 = i + w; }
        else { o1 = i - w + 1; o2 = i + w - 1; }
        if (m >= mag[o1] && m >= mag[o2]) nms[i] = m;
      }
    }
    float high = percentile(nms, 0.80f, 24f);
    float low = high * 0.45f;
    boolean[] edge = new boolean[w * h];
    int[] stack = new int[w * h];
    int sp = 0;
    for (int i = 0; i < nms.length; i++) {
      if (nms[i] >= high && !edge[i]) {
        edge[i] = true;
        stack[sp++] = i;
        while (sp > 0) {
          int j = stack[--sp];
          int jx = j % w, jy = j / w;
          for (int dy = -1; dy <= 1; dy++) {
            for (int dx = -1; dx <= 1; dx++) {
              int xx = jx + dx, yy = jy + dy;
              if (xx < 0 || yy < 0 || xx >= w || yy >= h) continue;
              int k = yy * w + xx;
              if (!edge[k] && nms[k] >= low) {
                edge[k] = true;
                stack[sp++] = k;
              }
            }
          }
        }
      }
    }
    return edge;
  }

  /** Percentile of the non-zero values, at least {@code floor}. */
  static float percentile(float[] v, float p, float floor) {
    int[] hist = new int[1024];
    int n = 0;
    for (float x : v) {
      if (x <= 0) continue;
      hist[Math.min(1023, (int) (x / 2))]++;
      n++;
    }
    if (n == 0) return floor;
    int target = (int) (n * p), acc = 0;
    for (int i = 0; i < hist.length; i++) {
      acc += hist[i];
      if (acc >= target) return Math.max(floor, i * 2f);
    }
    return floor;
  }

  /** Sharpness of a frame: variance of the Laplacian on a 640 px grey version (the analyser and the replay harness). */
  public static double frameSharpness(Planes p) {
    double s = Math.min(1.0, 640.0 / Math.max(p.width, p.height));
    int w = Math.max(8, (int) Math.round(p.width * s));
    int h = Math.max(8, (int) Math.round(p.height * s));
    return sharpness(downscale(p.y, p.width, p.height, p.stride, 1, w, h), w, h);
  }

  /** Variance of the Laplacian on the downscaled grey image: the sharpness measure for auto-capture. */
  public static double sharpness(float[] img, int w, int h) {
    double sum = 0, sq = 0;
    int n = 0;
    for (int y = 1; y < h - 1; y++) {
      for (int x = 1; x < w - 1; x++) {
        int i = y * w + x;
        double l = img[i - 1] + img[i + 1] + img[i - w] + img[i + w] - 4 * img[i];
        sum += l;
        sq += l * l;
        n++;
      }
    }
    if (n == 0) return 0;
    double m = sum / n;
    return sq / n - m * m;
  }

  private static int clamp(int v, int n) {
    return v < 0 ? 0 : v >= n ? n - 1 : v;
  }
}
