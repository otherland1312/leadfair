package app.leadfair.cardcapture.core;

import java.awt.image.BufferedImage;
import java.io.File;
import java.nio.file.Files;
import java.util.ArrayList;
import java.util.List;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import javax.imageio.ImageIO;

/**
 * Host check of the card detector on the fixture set (US-202/AC3: IoU >= 0.9 with the labelled
 * corners). Runs on any JDK without Gradle or Android:
 *
 * <pre>
 *   javac -d out core/*.java QuadFixtureCheck.java && java -cp out app.leadfair.cardcapture.core.QuadFixtureCheck fixtures/
 * </pre>
 *
 * Prints one line per fixture ("card fx-01.jpg iou=0.97 ms=12") and a JSON summary on the last
 * line; exit code 1 when a card fixture is below 0.9 or an empty scene yields a quad.
 */
public final class QuadFixtureCheck {
  public static void main(String[] args) throws Exception {
    File dir = new File(args.length > 0 ? args[0] : "fixtures");
    String json = new String(Files.readAllBytes(new File(dir, "labels.json").toPath()), "UTF-8");
    QuadDetector det = QuadDetector.still();
    List<Double> ious = new ArrayList<>();
    int fails = 0, emptyFalse = 0;
    long totalMs = 0, maxMs = 0;
    int minGlyphs = Integer.MAX_VALUE;
    Matcher m = Pattern.compile("\"file\": \"(cards/[^\"]+)\",\\s*\"corners\": \\[([^\\]]*\\][^\\]]*\\][^\\]]*\\][^\\]]*\\])\\s*\\]").matcher(json);
    while (m.find()) {
      String file = m.group(1);
      double[] c = numbers(m.group(2));
      Planes pl = planes(new File(dir, file));
      long t0 = System.nanoTime();
      QuadDetector.Quad q = det.detect(pl);
      long ms = (System.nanoTime() - t0) / 1_000_000;
      totalMs += ms;
      maxMs = Math.max(maxMs, ms);
      double iou = q == null ? 0 : Iou.iou(new double[] {q.x[0], q.y[0], q.x[1], q.y[1], q.x[2], q.y[2], q.x[3], q.y[3]}, c);
      ious.add(iou);
      if (iou < 0.9) fails++;
      int glyphs = q == null ? -1 : CardGate.glyphs(pl, q);
      minGlyphs = Math.min(minGlyphs, glyphs);
      System.out.printf("card %s iou=%.3f ms=%d support=%.2f glyphs=%d%s%n", file, iou, ms, q == null ? 0 : q.support, glyphs, q == null ? " truth=" + det.supportOf(pl, c) :  iou >= 0.9 ? "" : String.format(" quad=[%.0f,%.0f %.0f,%.0f %.0f,%.0f %.0f,%.0f] support=%.2f score=%.1f truth=%.2f", q.x[0], q.y[0], q.x[1], q.y[1], q.x[2], q.y[2], q.x[3], q.y[3], q.support, q.score, det.supportOf(pl, c)));
    }
    Matcher e = Pattern.compile("\"(empty/[^\"]+)\"").matcher(json);
    int empties = 0;
    while (e.find()) {
      QuadDetector.Quad q = det.detect(planes(new File(dir, e.group(1))));
      empties++;
      if (q != null) emptyFalse++;
      System.out.printf("empty %s quad=%s%n", e.group(1), q == null ? "none" : String.format("score=%.1f support=%.2f", q.score, q.support));
    }
    double min = ious.stream().mapToDouble(d -> d).min().orElse(0);
    double mean = ious.stream().mapToDouble(d -> d).average().orElse(0);
    System.out.printf("{\"minGlyphs\":%d,\"cards\":%d,\"below\":%d,\"minIou\":%.4f,\"meanIou\":%.4f,\"empties\":%d,\"emptyFalse\":%d,\"meanMs\":%d,\"maxMs\":%d}%n",
        minGlyphs, ious.size(), fails, min, mean, empties, emptyFalse, ious.isEmpty() ? 0 : totalMs / ious.size(), maxMs);
    System.exit(fails == 0 && emptyFalse == 0 && !ious.isEmpty() ? 0 : 1);
  }

  static double[] numbers(String s) {
    Matcher m = Pattern.compile("-?\\d+(\\.\\d+)?").matcher(s);
    double[] out = new double[8];
    int i = 0;
    while (m.find() && i < 8) out[i++] = Double.parseDouble(m.group());
    return out;
  }

  static Planes planes(File f) throws Exception {
    BufferedImage im = ImageIO.read(f);
    int w = im.getWidth(), h = im.getHeight();
    int[] argb = im.getRGB(0, 0, w, h, null, 0, w);
    return Planes.fromArgb(argb, w, h);
  }
}
