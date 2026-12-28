package app.leadfair.cardcapture.core;

/**
 * One-Euro filter (Casiez, Roussel, Vogel, CHI 2012): a low-pass whose cutoff rises with the signal's
 * speed. A card held still is smoothed hard (no corner jitter); a moving card is followed with little
 * lag. Time in seconds; the values' unit sets the meaning of {@code beta} (cutoff Hz per unit/s).
 * Pure Java.
 */
public final class OneEuro {
  private final double minCutoff, beta, dCutoff;
  private double x, dx;
  private boolean init;

  public OneEuro(double minCutoff, double beta, double dCutoff) {
    this.minCutoff = minCutoff;
    this.beta = beta;
    this.dCutoff = dCutoff;
  }

  private static double alpha(double cutoff, double dt) {
    double tau = 1.0 / (2 * Math.PI * cutoff);
    return 1.0 / (1.0 + tau / dt);
  }

  public void reset(double value) {
    x = value;
    dx = 0;
    init = true;
  }

  public double value() {
    return x;
  }

  /** Filter one sample taken {@code dt} seconds after the previous one. */
  public double filter(double value, double dt) {
    if (!init || dt <= 0) {
      if (!init) reset(value);
      return x;
    }
    double rawDx = (value - x) / dt;
    dx += alpha(dCutoff, dt) * (rawDx - dx);
    double cutoff = minCutoff + beta * Math.abs(dx);
    x += alpha(cutoff, dt) * (value - x);
    return x;
  }
}
