package app.leadfair.cardcapture.core;

import java.util.ArrayList;
import java.util.List;

/** Intersection over union of two convex quads (x0,y0,..,x3,y3), by Sutherland-Hodgman clipping. */
public final class Iou {
  private Iou() {}

  public static double iou(double[] a, double[] b) {
    List<double[]> pa = poly(a), pb = poly(b);
    if (signedArea(pa) < 0) java.util.Collections.reverse(pa);
    if (signedArea(pb) < 0) java.util.Collections.reverse(pb);
    List<double[]> inter = clip(pa, pb);
    double ai = Math.abs(signedArea(inter)), aa = Math.abs(signedArea(pa)), ab = Math.abs(signedArea(pb));
    double u = aa + ab - ai;
    return u <= 0 ? 0 : ai / u;
  }

  private static List<double[]> poly(double[] p) {
    List<double[]> out = new ArrayList<>();
    for (int i = 0; i < p.length; i += 2) out.add(new double[] {p[i], p[i + 1]});
    return out;
  }

  static double signedArea(List<double[]> p) {
    double s = 0;
    for (int i = 0; i < p.size(); i++) {
      double[] a = p.get(i), b = p.get((i + 1) % p.size());
      s += a[0] * b[1] - b[0] * a[1];
    }
    return s / 2;
  }

  private static List<double[]> clip(List<double[]> subject, List<double[]> clipper) {
    List<double[]> out = subject;
    for (int i = 0; i < clipper.size() && !out.isEmpty(); i++) {
      double[] c0 = clipper.get(i), c1 = clipper.get((i + 1) % clipper.size());
      List<double[]> in = out;
      out = new ArrayList<>();
      for (int j = 0; j < in.size(); j++) {
        double[] p = in.get(j), q = in.get((j + 1) % in.size());
        boolean pi = side(c0, c1, p) >= 0, qi = side(c0, c1, q) >= 0;
        if (pi) out.add(p);
        if (pi != qi) out.add(cross(c0, c1, p, q));
      }
    }
    return out;
  }

  private static double side(double[] a, double[] b, double[] p) {
    return (b[0] - a[0]) * (p[1] - a[1]) - (b[1] - a[1]) * (p[0] - a[0]);
  }

  private static double[] cross(double[] a, double[] b, double[] p, double[] q) {
    double a1 = b[1] - a[1], b1 = a[0] - b[0], c1 = a1 * a[0] + b1 * a[1];
    double a2 = q[1] - p[1], b2 = p[0] - q[0], c2 = a2 * p[0] + b2 * p[1];
    double det = a1 * b2 - a2 * b1;
    if (Math.abs(det) < 1e-12) return p;
    return new double[] {(b2 * c1 - b1 * c2) / det, (a1 * c2 - a2 * c1) / det};
  }
}
