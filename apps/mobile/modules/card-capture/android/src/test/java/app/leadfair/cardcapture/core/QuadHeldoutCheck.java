package app.leadfair.cardcapture.core;

import java.io.File;
import java.nio.file.Files;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * Held-out detector report: per category, recall (a detection with IoU >= 0.9 to
 * one of the labelled cards), wrong detections (a quad that matches no card) and, for card-free
 * scenes, false detections. Three detectors: "still" (480 px, the capture re-detect), "live" (320 px,
 * what the analyser sees) and "fire" (live quad that also passes the card gate = what auto-capture
 * would capture). The set is never used for tuning. Prints a Markdown table and a JSON line.
 */
public final class QuadHeldoutCheck {
  public static void main(String[] args) throws Exception {
    File dir = new File(args.length > 0 ? args[0] : "fixtures/heldout");
    String json = new String(Files.readAllBytes(new File(dir, "heldout.json").toPath()), "UTF-8");
    QuadDetector still = QuadDetector.still(), live = QuadDetector.live();
    Map<String, int[]> stats = new LinkedHashMap<>(); // n, stillHit, stillWrong, liveHit, liveWrong, fireHit, fireWrong
    Matcher m = Pattern.compile("\"file\": \"([^\"]+)\",\\s*\"category\": \"([^\"]+)\",\\s*\"cards\": \\[(.*?)\\]\\s*\\}", Pattern.DOTALL).matcher(json);
    while (m.find()) {
      String file = m.group(1), cat = m.group(2);
      List<double[]> cards = new ArrayList<>();
      Matcher q = Pattern.compile("\\[\\s*\\[[^\\[\\]]*\\],\\s*\\[[^\\[\\]]*\\],\\s*\\[[^\\[\\]]*\\],\\s*\\[[^\\[\\]]*\\]\\s*\\]").matcher(m.group(3));
      while (q.find()) cards.add(QuadFixtureCheck.numbers(q.group()));
      Planes p = QuadFixtureCheck.planes(new File(dir, file));
      int[] s = stats.computeIfAbsent(cat, k -> new int[7]);
      s[0]++;
      QuadDetector.Quad a = still.detect(p), b = live.detect(p);
      score(s, 1, a, cards);
      score(s, 3, b, cards);
      // "auto-capture" exactly as on the phone: the frame in sensor orientation (rotation 90), the live
      // detector, the card gate; the quad is mapped back to upright coordinates for the IoU
      Planes sp = sensor(new File(dir, file));
      QuadDetector.Quad c = live.detect(sp);
      QuadDetector.Quad fired = null;
      if (c != null && CardGate.passes(sp, c)) {
        fired = new QuadDetector.Quad();
        for (int k = 0; k < 4; k++) { fired.x[k] = sp.height - 1 - c.y[k]; fired.y[k] = c.x[k]; }
      }
      score(s, 5, fired, cards);
    }
    StringBuilder md = new StringBuilder("| category | n | still recall | still wrong | live recall | live wrong | auto-capture recall (sensor frame + gate) | auto-capture wrong |\n|---|---|---|---|---|---|---|---|\n");
    StringBuilder js = new StringBuilder("{");
    for (Map.Entry<String, int[]> e : stats.entrySet()) {
      int[] s = e.getValue();
      boolean free = e.getKey().startsWith("free-");
      md.append(String.format("| %s | %d | %s | %d | %s | %d | %s | %d |%n", e.getKey(), s[0], free ? "-" : s[1] + "/" + s[0], s[2], free ? "-" : s[3] + "/" + s[0], s[4], free ? "-" : s[5] + "/" + s[0], s[6]));
      js.append(String.format("\"%s\":{\"n\":%d,\"stillHit\":%d,\"stillWrong\":%d,\"liveHit\":%d,\"liveWrong\":%d,\"fireHit\":%d,\"fireWrong\":%d},", e.getKey(), s[0], s[1], s[2], s[3], s[4], s[5], s[6]));
    }
    System.out.print(md);
    System.out.println(js.substring(0, js.length() - 1) + "}");
  }

  /** The image turned 90° counter-clockwise: what a portrait phone's sensor delivers (rotationDegrees 90). */
  static Planes sensor(File f) throws Exception {
    java.awt.image.BufferedImage im = javax.imageio.ImageIO.read(f);
    int w = im.getWidth(), h = im.getHeight();
    int[] px = im.getRGB(0, 0, w, h, null, 0, w);
    int[] r = new int[w * h];
    for (int y = 0; y < h; y++) for (int x = 0; x < w; x++) r[(w - 1 - x) * h + y] = px[y * w + x];
    return Planes.fromArgb(r, h, w);
  }

  static void score(int[] s, int at, QuadDetector.Quad q, List<double[]> cards) {
    if (q == null) return;
    double best = 0;
    for (double[] c : cards) best = Math.max(best, Iou.iou(new double[] {q.x[0], q.y[0], q.x[1], q.y[1], q.x[2], q.y[2], q.x[3], q.y[3]}, c));
    if (best >= 0.9) s[at]++;
    else s[at + 1]++;
  }
}
