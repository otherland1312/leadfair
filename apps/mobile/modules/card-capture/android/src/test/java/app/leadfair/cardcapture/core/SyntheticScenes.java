package app.leadfair.cardcapture.core;

import java.awt.image.BufferedImage;
import java.io.File;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.Random;
import java.util.concurrent.ConcurrentHashMap;
import javax.imageio.ImageIO;

/**
 * Synthetic camera sequences for the replay harness (tuning / regression set; the held-out set is
 * never used here). A virtual hand-held camera looks at a desk: either a card fixture scene as
 * it is (clutter, thumb) or a card cut out of a fixture along its labelled corners and laid on a
 * card-free desk scene. Per frame: camera pose (hand tremor, jerks), card pose (entering the frame),
 * motion blur from the pose change during the exposure, glare, low light (gain + noise + defocus) and
 * sensor noise. The labelled corners go through the same transforms, so every frame has exact ground
 * truth. Frames are 960 x 720 (the detector works at 320 px either way; the phone's 1600 x 1200 frame
 * maps to the same detector pixels). Deterministic for a seed.
 */
public final class SyntheticScenes {
  public static final int W = 960, H = 720;

  /** One frame of a sequence. */
  public static final class Frame {
    public Planes planes;
    public long tMs;
    /** card corners in frame coordinates (tl, tr, br, bl) or null for a card-free scene */
    public double[] truth;
    /** the whole card is inside the frame (2 % margin) */
    public boolean inView;
    /** some of the card is inside the frame */
    public boolean partlyInView;
    /** no deliberate motion of card or camera on this frame (hand tremor and noise only) */
    public boolean still;
    /** every labelled card in frame coordinates (held-out scenes with two cards), else null */
    public List<double[]> allTruth;
  }

  public interface Seq {
    String name();
    String scenario();
    /** false: a card-free scene (false-lock check) */
    boolean hasCard();
    int frames();
    Frame frame(int i);
    /** share of frames whose detection the harness drops (detector misses as seen on a real phone) */
    default double dropout() { return 0; }
  }

  static final class Img {
    final int[] px;
    final int w, h;

    Img(int[] px, int w, int h) {
      this.px = px;
      this.w = w;
      this.h = h;
    }
  }

  private static final Map<String, Img> CACHE = new ConcurrentHashMap<>();

  static Img load(File f) {
    return CACHE.computeIfAbsent(f.getAbsolutePath(), k -> {
      try {
        BufferedImage im = ImageIO.read(f);
        int w = im.getWidth(), h = im.getHeight();
        return new Img(im.getRGB(0, 0, w, h, null, 0, w), w, h);
      } catch (Exception e) {
        throw new RuntimeException(f.toString(), e);
      }
    });
  }

  /** What a scenario does over time. */
  static final class Spec {
    String name, scenario;
    Img bg; // desk (world) image
    Img card; // fixture holding the card, null = card-free or card already in bg
    double[] cardCorners; // card corners in the card fixture (or in bg when card == null and hasCard)
    boolean hasCard;
    double fps = 15, durationMs = 2500;
    // card placement in the world: centre, rotation (rad), scale
    double cardCx, cardCy, cardRot, cardScale = 1;
    // entering: card starts offset by (enterDx, enterDy) world px and slides in over enterMs
    double enterDx, enterDy, enterMs;
    double tremorPx = 2, tremorDeg = 0.1;
    // jerks: every jerkEveryMs a jerkMs long jerk of jerkPx (camera), with motion blur
    double jerkEveryMs, jerkMs = 100, jerkPx;
    double gain = 1, noise = 2.5, glare;
    boolean defocus;
    double focusHuntMs;
    double dropout;
    long seed;
    List<double[]> extraTruth; // all labelled cards in bg coordinates (held-out)
  }

  // ---------- rendering ----------

  static final class Pose {
    double cx, cy, rot, zoom; // camera: world point at the frame centre, rotation, world px per frame px
    double kx, ky, krot, kscale; // card: world centre, rotation, scale
  }

  static Pose pose(Spec s, double t) {
    Pose p = new Pose();
    Random r = new Random(s.seed);
    double f1 = 1.5 + r.nextDouble() * 2, f2 = 4 + r.nextDouble() * 4, f3 = 0.3 + r.nextDouble() * 0.5;
    double p1 = r.nextDouble() * 6.3, p2 = r.nextDouble() * 6.3, p3 = r.nextDouble() * 6.3;
    double ts = t / 1000.0;
    double tx = s.tremorPx * (Math.sin(2 * Math.PI * f1 * ts + p1) + 0.5 * Math.sin(2 * Math.PI * f2 * ts + p2));
    double ty = s.tremorPx * (Math.cos(2 * Math.PI * f1 * 1.13 * ts + p2) + 0.5 * Math.sin(2 * Math.PI * f2 * 0.87 * ts + p1));
    double tr = Math.toRadians(s.tremorDeg) * Math.sin(2 * Math.PI * f3 * ts + p3);
    double jx = 0, jy = 0;
    if (s.jerkEveryMs > 0) {
      double ph = t % s.jerkEveryMs, k = Math.floor(t / s.jerkEveryMs);
      double dir = (k % 2 == 0) ? 1 : -1;
      // a jerk moves the camera by jerkPx and back (smooth bump)
      if (ph < s.jerkMs && t >= s.jerkEveryMs * 0.5) {
        double u = ph / s.jerkMs;
        jx = dir * s.jerkPx * Math.sin(Math.PI * u);
        jy = 0.4 * s.jerkPx * Math.sin(Math.PI * u);
      }
    }
    p.zoom = (double) s.bg.w / W;
    p.cx = s.bg.w / 2.0 + (tx + jx) * p.zoom;
    p.cy = s.bg.h / 2.0 + (ty + jy) * p.zoom;
    p.rot = tr;
    double e = 0;
    if (s.enterMs > 0 && t < s.enterMs) {
      double u = 1 - t / s.enterMs;
      e = u * u * u; // ease-out
    }
    p.kx = s.cardCx + s.enterDx * e;
    p.ky = s.cardCy + s.enterDy * e;
    p.krot = s.cardRot + 0.25 * e;
    p.kscale = s.cardScale;
    return p;
  }

  static boolean restsInView(Spec s) {
    Pose p = pose(s, 1e9); // after any entering motion; tremor is small
    double[] t = truth(s, p);
    double m = 0.05;
    for (int k = 0; k < 4; k++) if (t[2 * k] < m * W || t[2 * k + 1] < m * H || t[2 * k] > (1 - m) * W || t[2 * k + 1] > (1 - m) * H) return false;
    return true;
  }

  static boolean stillAt(Spec s, double t) {
    if (s.enterMs > 0 && t < s.enterMs) return false;
    if (s.jerkEveryMs > 0 && t >= s.jerkEveryMs * 0.5 && (t % s.jerkEveryMs) < s.jerkMs + 60) return false;
    return true;
  }

  /** Frame point -> world point. */
  static double[] toWorld(Pose p, double ox, double oy) {
    double dx = (ox - W / 2.0) * p.zoom, dy = (oy - H / 2.0) * p.zoom;
    double c = Math.cos(p.rot), sn = Math.sin(p.rot);
    return new double[] {p.cx + c * dx - sn * dy, p.cy + sn * dx + c * dy};
  }

  static double[] toFrame(Pose p, double wx, double wy) {
    double dx = wx - p.cx, dy = wy - p.cy;
    double c = Math.cos(-p.rot), sn = Math.sin(-p.rot);
    return new double[] {(c * dx - sn * dy) / p.zoom + W / 2.0, (sn * dx + c * dy) / p.zoom + H / 2.0};
  }

  /** card fixture point -> world (cut-out card) */
  static double[] cardToWorld(Spec s, Pose p, double x, double y) {
    double ccx = 0, ccy = 0;
    for (int i = 0; i < 4; i++) {
      ccx += s.cardCorners[2 * i] / 4;
      ccy += s.cardCorners[2 * i + 1] / 4;
    }
    double dx = (x - ccx) * p.kscale, dy = (y - ccy) * p.kscale;
    double c = Math.cos(p.krot), sn = Math.sin(p.krot);
    return new double[] {p.kx + c * dx - sn * dy, p.ky + sn * dx + c * dy};
  }

  static double[] truth(Spec s, Pose p) {
    if (!s.hasCard) return null;
    double[] out = new double[8];
    for (int i = 0; i < 4; i++) {
      double[] w = s.card != null ? cardToWorld(s, p, s.cardCorners[2 * i], s.cardCorners[2 * i + 1]) : new double[] {s.cardCorners[2 * i], s.cardCorners[2 * i + 1]};
      double[] f = toFrame(p, w[0], w[1]);
      out[2 * i] = f[0];
      out[2 * i + 1] = f[1];
    }
    return out;
  }

  private static void sample(Img im, double x, double y, double[] rgb) {
    if (x < 0) x = 0;
    if (y < 0) y = 0;
    if (x > im.w - 1.001) x = im.w - 1.001;
    if (y > im.h - 1.001) y = im.h - 1.001;
    int ix = (int) x, iy = (int) y;
    double fx = x - ix, fy = y - iy;
    int a = im.px[iy * im.w + ix], b = im.px[iy * im.w + ix + 1], c = im.px[(iy + 1) * im.w + ix], d = im.px[(iy + 1) * im.w + ix + 1];
    for (int ch = 0; ch < 3; ch++) {
      int sh = 16 - 8 * ch;
      double va = (a >> sh) & 0xff, vb = (b >> sh) & 0xff, vc = (c >> sh) & 0xff, vd = (d >> sh) & 0xff;
      rgb[ch] = va * (1 - fx) * (1 - fy) + vb * fx * (1 - fy) + vc * (1 - fx) * fy + vd * fx * fy;
    }
  }

  /** Render one exposure (no noise) into rgb[3*W*H], accumulated with weight wgt. */
  static void render(Spec s, Pose p, float[] acc, float wgt) {
    double[] rgb = new double[3], crgb = new double[3];
    double c = Math.cos(p.rot), sn = Math.sin(p.rot);
    // card: world -> card fixture (inverse of cardToWorld) and the quad's edge lines in fixture coords
    double ccx = 0, ccy = 0;
    double[] cc = s.cardCorners;
    if (s.card != null) for (int i = 0; i < 4; i++) {
      ccx += cc[2 * i] / 4;
      ccy += cc[2 * i + 1] / 4;
    }
    double kc = Math.cos(-p.krot), ks = Math.sin(-p.krot);
    double[][] lines = new double[4][];
    if (s.card != null) {
      // orientation of the labelled polygon decides the inside sign
      double area = 0;
      for (int i = 0; i < 4; i++) {
        int j = (i + 1) % 4;
        area += cc[2 * i] * cc[2 * j + 1] - cc[2 * j] * cc[2 * i + 1];
      }
      double sg = area > 0 ? 1 : -1;
      for (int i = 0; i < 4; i++) {
        int j = (i + 1) % 4;
        double ex = cc[2 * j] - cc[2 * i], ey = cc[2 * j + 1] - cc[2 * i + 1], len = Math.hypot(ex, ey);
        // inside distance = sg * cross(e, p - a) / len
        lines[i] = new double[] {cc[2 * i], cc[2 * i + 1], sg * ex / len, sg * ey / len};
      }
    }
    // coverage edge width in fixture px: one frame pixel
    double edge = p.zoom / p.kscale;
    for (int oy = 0; oy < H; oy++) {
      for (int ox = 0; ox < W; ox++) {
        double dx = (ox + 0.5 - W / 2.0) * p.zoom, dy = (oy + 0.5 - H / 2.0) * p.zoom;
        double wx = p.cx + c * dx - sn * dy, wy = p.cy + sn * dx + c * dy;
        sample(s.bg, wx, wy, rgb);
        if (s.card != null) {
          double ux = (wx - p.kx) / p.kscale, uy = (wy - p.ky) / p.kscale;
          double fx = ccx + kc * ux - ks * uy, fy = ccy + ks * ux + kc * uy;
          double dmin = Double.MAX_VALUE;
          for (double[] l : lines) {
            double d = l[2] * (fy - l[1]) - l[3] * (fx - l[0]);
            if (d < dmin) dmin = d;
          }
          double cov = Math.max(0, Math.min(1, dmin / edge + 0.5));
          if (cov > 0) {
            sample(s.card, fx, fy, crgb);
            for (int ch = 0; ch < 3; ch++) rgb[ch] = rgb[ch] * (1 - cov) + crgb[ch] * cov;
          }
        }
        int i = 3 * (oy * W + ox);
        acc[i] += wgt * rgb[0];
        acc[i + 1] += wgt * rgb[1];
        acc[i + 2] += wgt * rgb[2];
      }
    }
  }

  static final float[] GAUSS = new float[1 << 16];

  static {
    Random r = new Random(1);
    for (int i = 0; i < GAUSS.length; i++) GAUSS[i] = (float) r.nextGaussian();
  }

  static Frame make(Spec s, int i) {
    double t = i * 1000.0 / s.fps;
    Pose p = pose(s, t);
    float[] acc = new float[3 * W * H];
    // motion blur: exposure of 1/60 s sampled where the pose moves more than ~1.5 px in that time
    double expMs = 1000.0 / 60;
    double[] a = truthOrCentre(s, pose(s, t - expMs / 2)), b = truthOrCentre(s, pose(s, t + expMs / 2));
    double move = 0;
    for (int k = 0; k < a.length / 2; k++) move = Math.max(move, Math.hypot(a[2 * k] - b[2 * k], a[2 * k + 1] - b[2 * k + 1]));
    int n = (int) Math.min(9, Math.max(1, Math.ceil(move / 1.5)));
    for (int k = 0; k < n; k++) {
      double tt = n == 1 ? t : t - expMs / 2 + expMs * k / (n - 1);
      render(s, pose(s, tt), acc, 1f / n);
    }
    // glare: a specular blob drifting over the card's upper edge
    if (s.glare > 0 && s.hasCard) {
      double[] tq = truth(s, p);
      double gx = (tq[0] + tq[2]) / 2 + 80 * Math.sin(t / 700.0), gy = (tq[1] + tq[3]) / 2 + 10;
      double sig = 55;
      for (int oy = 0; oy < H; oy++) for (int ox = 0; ox < W; ox++) {
        double d2 = (ox - gx) * (ox - gx) + (oy - gy) * (oy - gy);
        if (d2 > 9 * sig * sig) continue;
        float add = (float) (s.glare * Math.exp(-d2 / (2 * sig * sig)));
        int j = 3 * (oy * W + ox);
        acc[j] += add;
        acc[j + 1] += add;
        acc[j + 2] += add;
      }
    }
    if (s.defocus) acc = box3(acc);
    // autofocus hunting: strong, varying defocus that settles after focusHuntMs (CameraX continuous AF)
    if (s.focusHuntMs > 0 && t < s.focusHuntMs) {
      int passes = (int) Math.round(1 + 3 * (1 - t / s.focusHuntMs) * (0.6 + 0.4 * Math.abs(Math.sin(t / 90.0))));
      for (int k = 0; k < passes; k++) acc = box3(acc);
    }
    // gain + sensor noise (luma-correlated, a little chroma), clamp
    int[] argb = new int[W * H];
    long st = s.seed * 1_000_003L + i * 7919L;
    int idx = (int) (st & 0xffff);
    for (int k = 0; k < W * H; k++) {
      idx = (idx * 1103515245 + 12345) & 0x7fffffff;
      float nl = GAUSS[idx & 0xffff] * (float) s.noise;
      float nc = GAUSS[(idx >> 8) & 0xffff] * (float) s.noise * 0.4f;
      int r = clamp(acc[3 * k] * s.gain + nl + nc), g = clamp(acc[3 * k + 1] * s.gain + nl), bl = clamp(acc[3 * k + 2] * s.gain + nl - nc);
      argb[k] = 0xff000000 | (r << 16) | (g << 8) | bl;
    }
    Frame f = new Frame();
    f.planes = Planes.fromArgb(argb, W, H);
    f.tMs = Math.round(t);
    f.truth = truth(s, p);
    f.still = stillAt(s, t);
    if (s.extraTruth != null) {
      f.allTruth = new ArrayList<>();
      for (double[] c : s.extraTruth) {
        double[] o = new double[8];
        for (int k = 0; k < 4; k++) {
          double[] fr = toFrame(p, c[2 * k], c[2 * k + 1]);
          o[2 * k] = fr[0];
          o[2 * k + 1] = fr[1];
        }
        f.allTruth.add(o);
      }
    }
    if (f.truth != null) {
      boolean all = true, any = false;
      double m = 0.02 * W;
      for (int k = 0; k < 4; k++) {
        double x = f.truth[2 * k], y = f.truth[2 * k + 1];
        boolean in = x >= m && y >= m && x <= W - 1 - m && y <= H - 1 - m;
        all &= in;
        any |= x >= 0 && y >= 0 && x < W && y < H;
      }
      f.inView = all;
      f.partlyInView = any;
    }
    return f;
  }

  private static double[] truthOrCentre(Spec s, Pose p) {
    double[] t = truth(s, p);
    if (t != null) return t;
    double[] c = toFrame(p, s.bg.w / 2.0, s.bg.h / 2.0);
    double[] e = toFrame(p, s.bg.w / 2.0 + 300, s.bg.h / 2.0);
    return new double[] {c[0], c[1], e[0], e[1]};
  }

  private static float[] box3(float[] a) {
    float[] o = new float[a.length];
    for (int y = 0; y < H; y++) for (int x = 0; x < W; x++) for (int ch = 0; ch < 3; ch++) {
      float s = 0;
      int n = 0;
      for (int dy = -1; dy <= 1; dy++) for (int dx = -1; dx <= 1; dx++) {
        int xx = x + dx, yy = y + dy;
        if (xx < 0 || yy < 0 || xx >= W || yy >= H) continue;
        s += a[3 * (yy * W + xx) + ch];
        n++;
      }
      o[3 * (y * W + x) + ch] = s / n;
    }
    return o;
  }

  private static int clamp(double v) {
    return v < 0 ? 0 : v > 255 ? 255 : (int) v;
  }

  static Seq seq(Spec s) {
    int n = (int) Math.round(s.durationMs * s.fps / 1000.0);
    return new Seq() {
      public String name() { return s.name; }
      public String scenario() { return s.scenario; }
      public boolean hasCard() { return s.hasCard; }
      public int frames() { return n; }
      public Frame frame(int i) { return make(s, i); }
      public double dropout() { return s.dropout; }
    };
  }

  // ---------- the scenario set ----------

  /** Scenario names in report order. */
  public static final String[] SCENARIOS = {"still", "handheld", "handheld-misses", "shake-strong", "clutter", "enter", "jerks-blur", "glare", "glare-soft", "dim", "autofocus", "lowlight", "empty", "empty-lowlight"};

  /**
   * The synthetic set over the fixtures (cards/, empty/, labels.json): {@code perScenario} card
   * fixtures per card scenario (rotating through all 24), every empty scene for the card-free ones.
   */
  public static List<Seq> standard(File fixtures, int perScenario, double fps) throws Exception {
    String json = new String(java.nio.file.Files.readAllBytes(new File(fixtures, "labels.json").toPath()), "UTF-8");
    List<String> files = new ArrayList<>();
    List<double[]> corners = new ArrayList<>();
    List<Boolean> portrait = new ArrayList<>();
    java.util.regex.Matcher m = java.util.regex.Pattern.compile("\"file\": \"(cards/[^\"]+)\",\\s*\"corners\": \\[([^\\]]*\\][^\\]]*\\][^\\]]*\\][^\\]]*\\])\\s*\\],\\s*\"portrait\": (true|false)").matcher(json);
    while (m.find()) {
      files.add(m.group(1));
      corners.add(QuadFixtureCheck.numbers(m.group(2)));
      portrait.add(Boolean.parseBoolean(m.group(3)));
    }
    File[] empties = new File(fixtures, "empty").listFiles((d, n) -> n.endsWith(".jpg"));
    java.util.Arrays.sort(empties);
    List<Seq> out = new ArrayList<>();
    int ci = 0;
    for (String sc : SCENARIOS) {
      if (sc.startsWith("empty")) {
        for (int e = 0; e < empties.length; e++) {
          Spec s = base(sc + "/" + empties[e].getName(), sc, load(empties[e]), fps, 9000 + e * 31 + sc.length());
          s.hasCard = false;
          s.durationMs = 3500;
          if (sc.equals("empty-lowlight")) lowlight(s);
          out.add(seq(s));
        }
        continue;
      }
      for (int k = 0; k < perScenario; k++, ci++) {
        int fi = (ci * 7) % files.size(); // spread over the set
        File cardFile = new File(fixtures, files.get(fi));
        double[] cc = corners.get(fi);
        Spec s = base(sc + "/" + cardFile.getName(), sc, load(empties[ci % empties.length]), fps, 100 + ci * 17L);
        s.hasCard = true;
        if (sc.equals("clutter")) {
          // the fixture scene itself: hard clutter, thumbs, perspective; the card fills most of the frame
          s.bg = load(cardFile);
          s.cardCorners = cc;
        } else {
          s.card = load(cardFile);
          s.cardCorners = cc;
          Random r = new Random(s.seed);
          double cardW = Math.hypot(cc[2] - cc[0], cc[3] - cc[1]);
          double target = (portrait.get(fi) ? 0.32 : 0.5) * s.bg.w * (0.85 + 0.3 * r.nextDouble());
          s.cardScale = target / cardW;
          s.cardCx = s.bg.w / 2.0 + (r.nextDouble() - 0.5) * 120;
          s.cardCy = s.bg.h / 2.0 + (r.nextDouble() - 0.5) * 90;
          s.cardRot = (r.nextDouble() - 0.5) * 0.5;
          // the card rests fully inside the frame (5 % margin); "enter" slides in from outside
          for (int guard = 0; guard < 20 && !restsInView(s); guard++) {
            s.cardScale *= 0.93;
            s.cardCx += (s.bg.w / 2.0 - s.cardCx) * 0.3;
            s.cardCy += (s.bg.h / 2.0 - s.cardCy) * 0.3;
          }
        }
        switch (sc) {
          case "still": s.tremorPx = 0; s.tremorDeg = 0; break;
          case "handheld": break;
          case "handheld-misses": s.dropout = 0.3; break;
          case "shake-strong": s.tremorPx = 5; s.tremorDeg = 0.3; break;
          case "clutter": break;
          case "enter": s.enterMs = 600; s.enterDx = (ci % 2 == 0 ? -1 : 1) * s.bg.w * 0.75; s.enterDy = s.bg.h * 0.25; s.durationMs = 3000; break;
          case "jerks-blur": s.jerkEveryMs = 900; s.jerkMs = 120; s.jerkPx = 45; s.durationMs = 3500; break;
          case "glare": s.glare = 230; break;
          case "glare-soft": s.glare = 150; break;
          case "dim": s.gain = 0.5; s.noise = 4.5; break;
          case "autofocus": s.focusHuntMs = 900; break;
          case "lowlight": lowlight(s); break;
          default: throw new IllegalStateException(sc);
        }
        out.add(seq(s));
      }
    }
    return out;
  }

  private static void lowlight(Spec s) {
    s.gain = 0.32;
    s.noise = 6;
    s.defocus = true;
  }

  private static Spec base(String name, String sc, Img bg, double fps, long seed) {
    Spec s = new Spec();
    s.name = name;
    s.scenario = sc;
    s.bg = bg;
    s.fps = fps;
    s.seed = seed;
    return s;
  }

  /**
   * Report-only sequences over the HELD-OUT scenes (never used for tuning): each scene as it is,
   * hand-held (tremor + noise) for 2.5 s. Card categories measure lock rate/time and crop IoU, the
   * card-free ones (phones, tablets, notepads, badge holders) false locks.
   */
  public static List<Seq> heldout(File dir, double fps) throws Exception {
    String json = new String(java.nio.file.Files.readAllBytes(new File(dir, "heldout.json").toPath()), "UTF-8");
    java.util.regex.Matcher m = java.util.regex.Pattern.compile("\"file\": \"([^\"]+)\",\\s*\"category\": \"([^\"]+)\",\\s*\"cards\": \\[(.*?)\\]\\s*\\}", java.util.regex.Pattern.DOTALL).matcher(json);
    List<Seq> out = new ArrayList<>();
    int k = 0;
    while (m.find()) {
      String file = m.group(1), cat = m.group(2);
      List<double[]> cards = new ArrayList<>();
      java.util.regex.Matcher q = java.util.regex.Pattern.compile("\\[\\s*\\[[^\\[\\]]*\\],\\s*\\[[^\\[\\]]*\\],\\s*\\[[^\\[\\]]*\\],\\s*\\[[^\\[\\]]*\\]\\s*\\]").matcher(m.group(3));
      while (q.find()) cards.add(QuadFixtureCheck.numbers(q.group()));
      Spec s = base("heldout/" + file, "heldout-" + cat, load(new File(dir, file)), fps, 50_000 + k++);
      s.hasCard = !cards.isEmpty();
      if (s.hasCard) s.cardCorners = cards.get(0); // two-cards: the first labelled card is the truth
      s.extraTruth = cards;
      out.add(seq(s));
    }
    return out;
  }
}
