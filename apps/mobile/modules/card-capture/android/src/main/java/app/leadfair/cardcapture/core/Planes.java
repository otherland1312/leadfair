package app.leadfair.cardcapture.core;

/** A camera frame or decoded image as YUV planes (chroma optional). Pure Java. */
public final class Planes {
  public final byte[] y;
  public final int width, height, stride;
  public byte[] u, v;
  public int cWidth, cHeight, cStride, cPixelStride = 1, uOffset, vOffset;

  public Planes(byte[] y, int width, int height, int stride) {
    this.y = y;
    this.width = width;
    this.height = height;
    this.stride = stride;
  }

  public Planes withChroma(byte[] u, byte[] v, int cWidth, int cHeight, int cStride, int cPixelStride) {
    this.u = u;
    this.v = v;
    this.cWidth = cWidth;
    this.cHeight = cHeight;
    this.cStride = cStride;
    this.cPixelStride = cPixelStride;
    return this;
  }

  /** Interleaved chroma in one array (NV21: V at vOffset, U at uOffset, pixel stride 2). */
  public Planes withInterleavedChroma(byte[] uv, int uOffset, int vOffset, int cWidth, int cHeight, int cStride) {
    withChroma(uv, uv, cWidth, cHeight, cStride, 2);
    this.uOffset = uOffset;
    this.vOffset = vOffset;
    return this;
  }

  /** From packed ARGB pixels (decoded JPEG, gallery import): BT.601 Y, U, V at full resolution. */
  public static Planes fromArgb(int[] argb, int width, int height) {
    byte[] y = new byte[width * height], u = new byte[width * height], v = new byte[width * height];
    for (int i = 0; i < argb.length; i++) {
      int c = argb[i];
      int r = (c >> 16) & 0xff, g = (c >> 8) & 0xff, b = c & 0xff;
      y[i] = (byte) ((77 * r + 150 * g + 29 * b) >> 8);
      u[i] = (byte) clamp(((-43 * r - 85 * g + 128 * b) >> 8) + 128);
      v[i] = (byte) clamp(((128 * r - 107 * g - 21 * b) >> 8) + 128);
    }
    return new Planes(y, width, height, width).withChroma(u, v, width, height, width, 1);
  }

  private static int clamp(int x) {
    return x < 0 ? 0 : Math.min(255, x);
  }
}
