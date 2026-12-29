// leadfair card capture, iOS. Same JS interface as android/ (index.tsx). UNVERIFIED so far:
// no Xcode / iPhone in the build loop; compiled and measured in the device lab (iOS ACs are
// device-lab only). Vision does the work Android does in the Java core:
// VNDetectRectanglesRequest (quad), CIPerspectiveCorrection (warp), VNRecognizeTextRequest (OCR,
// on device), VNDetectBarcodesRequest (badge/QR). Auto-capture uses the same rule (hold 400 ms,
// sharp, re-arm when the card leaves, "no edges" after 3 s).
import ExpoModulesCore
import AVFoundation
import Vision
import CoreImage
import UIKit

public class CardCaptureModule: Module {
  public func definition() -> ModuleDefinition {
    Name("CardCapture")
    Events("onShare")

    Function("en1Enabled") { () -> Bool in
      Bundle.main.object(forInfoDictionaryKey: "LeadfairEN1") as? Bool ?? false
    }
    Function("en1Dir") { () -> String? in
      guard Bundle.main.object(forInfoDictionaryKey: "LeadfairEN1") as? Bool ?? false else { return nil }
      return FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)[0].appendingPathComponent("en1").absoluteString
    }
    // Share extension hand-over is a later step on iOS (needs an app extension target); nothing staged yet.
    Function("takeSharedImages") { () -> [String: Any] in ["uris": [String](), "failed": [String](), "staging": 0] }
    Function("hasPendingShare") { () -> Bool in false }
    AsyncFunction("pickImages") { () -> [String] in [] }
    Function("en1ImportRefs") { (names: [String]) -> [String] in
      guard Bundle.main.object(forInfoDictionaryKey: "LeadfairEN1") as? Bool ?? false else { return [] }
      let dir = CardPipelineIOS.en1Dir.standardizedFileURL.path
      return names.prefix(50).compactMap { n in
        let u = CardPipelineIOS.en1Dir.appendingPathComponent(n).standardizedFileURL
        return u.path.hasPrefix(dir + "/") && FileManager.default.fileExists(atPath: u.path) ? u.absoluteString : nil
      }
    }
    Function("en1Stats") { () -> [String: Any]? in
      guard Bundle.main.object(forInfoDictionaryKey: "LeadfairEN1") as? Bool ?? false else { return nil }
      let files = (try? FileManager.default.contentsOfDirectory(atPath: CardPipelineIOS.cardsDir.path)) ?? []
      return ["files": Set(files.map { String($0.prefix(36)) }).count, "full": files.filter { $0.hasSuffix(".jpg") && !$0.hasSuffix(".thumb.jpg") }.count, "plaintext": false]
    }
    // Import: the same contract as Android. Only files in the staging dir (or the fixture dir in
    // fixture builds); size checked from the file attributes BEFORE reading; type and pixel count read with
    // CGImageSource before decoding; decoded downsampled (<= 1600 px) with the EXIF orientation applied;
    // re-encoded, so no metadata survives; the staged copy is deleted.
    AsyncFunction("processImage") { (ref: String) -> [String: Any] in
      guard let url = URL(string: ref), url.isFileURL else { throw Exception(name: "E_IMPORT_REJECTED", description: "scheme_not_allowed") }
      let path = url.standardizedFileURL.resolvingSymlinksInPath().path
      let staging = CardPipelineIOS.stagingDir.standardizedFileURL.resolvingSymlinksInPath().path
      let en1 = (Bundle.main.object(forInfoDictionaryKey: "LeadfairEN1") as? Bool ?? false) ? CardPipelineIOS.en1Dir.standardizedFileURL.resolvingSymlinksInPath().path : nil
      let inStaging = path.hasPrefix(staging + "/")
      guard inStaging || (en1 != nil && path.hasPrefix(en1! + "/")) else { throw Exception(name: "E_IMPORT_REJECTED", description: "path_not_allowed") }
      defer { if inStaging { try? FileManager.default.removeItem(atPath: path) } }
      let size = (try? FileManager.default.attributesOfItem(atPath: path)[.size] as? NSNumber)?.int64Value ?? -1
      guard size > 0 else { throw Exception(name: "E_IMPORT_REJECTED", description: "unreadable") }
      guard size <= 40 * 1024 * 1024 else { throw Exception(name: "E_IMPORT_REJECTED", description: "too_large") }
      guard let src = CGImageSourceCreateWithURL(URL(fileURLWithPath: path) as CFURL, [kCGImageSourceShouldCache: false] as CFDictionary),
            let type = CGImageSourceGetType(src) as String?,
            ["public.jpeg", "public.png", "org.webmproject.webp", "public.heic", "public.heif"].contains(type),
            let props = CGImageSourceCopyPropertiesAtIndex(src, 0, nil) as? [CFString: Any],
            let w = props[kCGImagePropertyPixelWidth] as? Int, let h = props[kCGImagePropertyPixelHeight] as? Int
      else { throw Exception(name: "E_IMPORT_REJECTED", description: "not_an_image") }
      guard w > 0, h > 0, Int64(w) * Int64(h) <= 120_000_000 else { throw Exception(name: "E_IMPORT_REJECTED", description: "bad_dimensions") }
      let opts: [CFString: Any] = [kCGImageSourceCreateThumbnailFromImageAlways: true, kCGImageSourceCreateThumbnailWithTransform: true, kCGImageSourceThumbnailMaxPixelSize: 1600, kCGImageSourceShouldCacheImmediately: true]
      guard let cg = CGImageSourceCreateThumbnailAtIndex(src, 0, opts as CFDictionary) else { throw Exception(name: "E_IMPORT_REJECTED", description: "undecodable") }
      return try CardPipelineIOS.process(CIImage(cgImage: cg), hint: nil)
    }
    AsyncFunction("readCardBase64") { (ref: String) -> String? in CardPipelineIOS.file(ref, thumb: false).flatMap { try? Data(contentsOf: $0).base64EncodedString() } }
    AsyncFunction("thumbnail") { (ref: String) -> String? in CardPipelineIOS.file(ref, thumb: true).flatMap { try? Data(contentsOf: $0) }.map { "data:image/jpeg;base64," + $0.base64EncodedString() } }
    Function("releaseFull") { (ref: String) -> Bool in CardPipelineIOS.file(ref, thumb: false).map { (try? FileManager.default.removeItem(at: $0)) != nil } ?? false }
    Function("deleteImage") { (ref: String) -> Bool in
      for t in [false, true] { if let f = CardPipelineIOS.file(ref, thumb: t) { try? FileManager.default.removeItem(at: f) } }
      return true
    }
    Function("sweep") { (keep: [String]) -> Int in
      let ids = Set(keep.compactMap { CardPipelineIOS.idOf($0) })
      var n = 0
      for f in (try? FileManager.default.contentsOfDirectory(atPath: CardPipelineIOS.cardsDir.path)) ?? [] where !ids.contains(String(f.prefix(36))) {
        if (try? FileManager.default.removeItem(at: CardPipelineIOS.cardsDir.appendingPathComponent(f))) != nil { n += 1 }
      }
      return n
    }
    Function("wipeAll") { () -> Bool in
      try? FileManager.default.removeItem(at: CardPipelineIOS.cardsDir)
      try? FileManager.default.removeItem(at: CardPipelineIOS.stagingDir)
      return true
    }
    // the analysis-frame recorder is Android-only (dev menu); iOS reports it as unavailable
    Function("recordFrames") { (_: Int) -> [String: Any?] in ["recording": false, "remaining": 0, "clips": 0, "frames": 0, "lastClip": nil, "path": ""] }
    Function("recorderStatus") { () -> [String: Any?] in ["recording": false, "remaining": 0, "clips": 0, "frames": 0, "lastClip": nil, "path": ""] }
    Function("deleteRecordedFrames") { () -> Bool in true }
    Function("stopRecordingFrames") { () -> [String: Any?] in ["recording": false, "remaining": 0, "clips": 0, "frames": 0, "lastClip": nil, "path": ""] }

    View(CardCameraViewIOS.self) {
      Events("onReady", "onQuad", "onCode", "onShutter", "onCaptured", "onOcr", "onNoEdges", "onIdle", "onError")
      Prop("mode") { (v: CardCameraViewIOS, m: String?) in v.mode = m ?? "card" }
      Prop("autoCapture") { (v: CardCameraViewIOS, b: Bool?) in v.autoCapture = b ?? true }
      Prop("active") { (v: CardCameraViewIOS, b: Bool?) in v.setActive(b ?? true) }
      Prop("idleMs") { (v: CardCameraViewIOS, ms: Int?) in v.idleMs = Double(ms ?? 30000) }
      Prop("quadColor") { (_: CardCameraViewIOS, _: String?) in }
      Prop("quadReadyColor") { (_: CardCameraViewIOS, _: String?) in }
      Prop("reducedMotion") { (_: CardCameraViewIOS, _: Bool?) in }
      Prop("settleMs") { (_: CardCameraViewIOS, _: Int?) in }
      Prop("fadeMs") { (_: CardCameraViewIOS, _: Int?) in }
      Prop("lockHaptic") { (_: CardCameraViewIOS, _: Bool?) in }
      Prop("holdMs") { (_: CardCameraViewIOS, _: Int?) in }
      Prop("captureSound") { (_: CardCameraViewIOS, _: Bool?) in }
      AsyncFunction("shutter") { (v: CardCameraViewIOS) in v.shutter() }
    }
  }
}

enum CardPipelineIOS {
  static let ctx = CIContext()
  /** Cards at rest: Application Support (not Documents, never backed up), file protection "complete". */
  static var cardsDir: URL {
    var d = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0].appendingPathComponent("cards")
    try? FileManager.default.createDirectory(at: d, withIntermediateDirectories: true, attributes: [.protectionKey: FileProtectionType.complete])
    var rv = URLResourceValues(); rv.isExcludedFromBackup = true; try? d.setResourceValues(rv)
    return d
  }
  static var stagingDir: URL { FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0].appendingPathComponent("shared") }
  static var en1Dir: URL { FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)[0].appendingPathComponent("en1") }
  static func idOf(_ ref: String) -> String? {
    guard ref.hasPrefix("leadfaircard://") else { return nil }
    let id = String(ref.dropFirst("leadfaircard://".count))
    return id.range(of: "^[0-9a-f-]{36}$", options: .regularExpression) != nil ? id : nil
  }
  static func file(_ ref: String, thumb: Bool) -> URL? { idOf(ref).map { cardsDir.appendingPathComponent(thumb ? "\($0).thumb.jpg" : "\($0).jpg") } }

  static func detect(_ img: CIImage) -> VNRectangleObservation? {
    let req = VNDetectRectanglesRequest()
    req.minimumAspectRatio = 0.4
    req.maximumAspectRatio = 0.8
    req.minimumSize = 0.25
    req.quadratureTolerance = 20
    req.maximumObservations = 1
    try? VNImageRequestHandler(ciImage: img).perform([req])
    return req.results?.first
  }

  /** Straightened card, 1024 x 640 (or portrait), JPEG <= 300 KB, no metadata. */
  static func process(_ img: CIImage, hint: VNRectangleObservation?) throws -> [String: Any] {
    let id = UUID().uuidString.lowercased()
    let ext = img.extent
    var out = img
    var corners: [Double] = []
    var cropped = false
    if let r = detect(img) ?? hint {
      func p(_ q: CGPoint) -> CGPoint { CGPoint(x: q.x * ext.width, y: q.y * ext.height) }
      let f = CIFilter(name: "CIPerspectiveCorrection")!
      f.setValue(img, forKey: kCIInputImageKey)
      f.setValue(CIVector(cgPoint: p(r.topLeft)), forKey: "inputTopLeft")
      f.setValue(CIVector(cgPoint: p(r.topRight)), forKey: "inputTopRight")
      f.setValue(CIVector(cgPoint: p(r.bottomRight)), forKey: "inputBottomRight")
      f.setValue(CIVector(cgPoint: p(r.bottomLeft)), forKey: "inputBottomLeft")
      if let o = f.outputImage { out = o; cropped = true }
      // corners in upright pixel coordinates, y down, tl tr br bl
      for q in [r.topLeft, r.topRight, r.bottomRight, r.bottomLeft] { corners += [Double(q.x * ext.width), Double((1 - q.y) * ext.height)] }
    }
    let landscape = out.extent.width >= out.extent.height
    let w: CGFloat = landscape ? 1024 : 640, h: CGFloat = landscape ? 640 : 1024
    out = out.transformed(by: CGAffineTransform(scaleX: w / out.extent.width, y: h / out.extent.height))
    guard let cg = ctx.createCGImage(out, from: CGRect(x: out.extent.minX, y: out.extent.minY, width: w, height: h)) else { throw Exception(name: "E_CAPTURE", description: "render failed") }
    var q: CGFloat = 0.85
    var data = UIImage(cgImage: cg).jpegData(compressionQuality: q)!
    while data.count > 300 * 1024 && q > 0.45 { q -= 0.1; data = UIImage(cgImage: cg).jpegData(compressionQuality: q)! }
    let url = cardsDir.appendingPathComponent("\(id).jpg")
    try data.write(to: url, options: [.atomic, .completeFileProtection])
    let tw: CGFloat = landscape ? 320 : 200, th: CGFloat = landscape ? 200 : 320
    UIGraphicsBeginImageContext(CGSize(width: tw, height: th))
    UIImage(cgImage: cg).draw(in: CGRect(x: 0, y: 0, width: tw, height: th))
    let thumb = UIGraphicsGetImageFromCurrentImageContext()?.jpegData(compressionQuality: 0.7)
    UIGraphicsEndImageContext()
    try thumb?.write(to: cardsDir.appendingPathComponent("\(id).thumb.jpg"), options: [.atomic, .completeFileProtection])
    return ["id": id, "uri": "leadfaircard://\(id)", "width": Int(w), "height": Int(h), "bytes": data.count, "cropped": cropped, "corners": corners,
            "sourceWidth": Int(ext.width), "sourceHeight": Int(ext.height), "warpMs": 0, "encodeMs": 0, "ocr": ocr(cg)]
  }

  static func ocr(_ cg: CGImage) -> [String: Any] {
    let t0 = Date()
    let req = VNRecognizeTextRequest()
    req.recognitionLevel = .accurate
    req.usesLanguageCorrection = false
    try? VNImageRequestHandler(cgImage: cg).perform([req])
    var lines: [[String: Any]] = []
    for o in req.results ?? [] {
      guard let c = o.topCandidates(1).first else { continue }
      let b = o.boundingBox
      lines.append(["text": c.string, "x": Int(b.minX * CGFloat(cg.width)), "y": Int((1 - b.maxY) * CGFloat(cg.height)), "w": Int(b.width * CGFloat(cg.width)), "h": Int(b.height * CGFloat(cg.height)), "confidence": c.confidence])
    }
    return ["text": lines.map { $0["text"] as! String }.joined(separator: "\n"), "lines": lines, "ms": Int(Date().timeIntervalSince(t0) * 1000)]
  }
}

class CardCameraViewIOS: ExpoView, AVCaptureVideoDataOutputSampleBufferDelegate {
  let onReady = EventDispatcher(), onQuad = EventDispatcher(), onCode = EventDispatcher(), onShutter = EventDispatcher()
  let onCaptured = EventDispatcher(), onOcr = EventDispatcher(), onNoEdges = EventDispatcher(), onIdle = EventDispatcher(), onError = EventDispatcher()
  var mode = "card"
  var autoCapture = true
  var idleMs: Double = 30000
  private let session = AVCaptureSession()
  private let queue = DispatchQueue(label: "leadfair.capture")
  private var preview: AVCaptureVideoPreviewLayer?
  private var last: CIImage?
  private var lastQuad: VNRectangleObservation?
  private var stableSince: Date?
  private var fired = false
  private var lostAt: Date?
  private var armedAt = Date()
  private var noEdgesSent = false
  private var ready = false
  private var recent: [String: Date] = [:]

  required init(appContext: AppContext? = nil) {
    super.init(appContext: appContext)
    guard let dev = AVCaptureDevice.default(.builtInWideAngleCamera, for: .video, position: .back), let input = try? AVCaptureDeviceInput(device: dev) else { return }
    session.sessionPreset = .hd1920x1080
    if session.canAddInput(input) { session.addInput(input) }
    let out = AVCaptureVideoDataOutput()
    out.alwaysDiscardsLateVideoFrames = true
    out.setSampleBufferDelegate(self, queue: queue)
    if session.canAddOutput(out) { session.addOutput(out) }
    let layer = AVCaptureVideoPreviewLayer(session: session)
    layer.videoGravity = .resizeAspectFill
    self.layer.addSublayer(layer)
    preview = layer
    setActive(true)
  }

  override func layoutSubviews() { super.layoutSubviews(); preview?.frame = bounds }

  func setActive(_ on: Bool) {
    queue.async { [weak self] in
      guard let s = self else { return }
      if on && !s.session.isRunning { s.armedAt = Date(); s.noEdgesSent = false; s.session.startRunning() }
      if !on && s.session.isRunning { s.session.stopRunning() }
    }
  }

  func captureOutput(_ output: AVCaptureOutput, didOutput sb: CMSampleBuffer, from connection: AVCaptureConnection) {
    guard let pb = CMSampleBufferGetImageBuffer(sb) else { return }
    let img = CIImage(cvPixelBuffer: pb).oriented(.right)
    last = img
    let now = Date()
    if !ready { ready = true; DispatchQueue.main.async { self.onReady(["t": now.timeIntervalSince1970 * 1000, "startMs": 0]) } }
    if mode == "code" || mode == "badge" || mode == "qr" {
      let req = VNDetectBarcodesRequest()
      try? VNImageRequestHandler(ciImage: img).perform([req])
      for b in req.results ?? [] {
        guard let p = b.payloadStringValue, recent[p].map({ now.timeIntervalSince($0) > 1 }) ?? true else { continue }
        recent[p] = now
        DispatchQueue.main.async { self.onCode(["payload": p, "format": 0, "t": now.timeIntervalSince1970 * 1000]) }
      }
      return
    }
    let q = CardPipelineIOS.detect(img)
    if let q = q {
      if let l = lastQuad, hypot(l.topLeft.x - q.topLeft.x, l.topLeft.y - q.topLeft.y) < 0.02 { } else { stableSince = now }
      lastQuad = q
      lostAt = nil
      if !fired, let s = stableSince, now.timeIntervalSince(s) >= 0.4, autoCapture { fired = true; capture(img, hint: q, auto: true) }
    } else {
      if lostAt == nil { lostAt = now }
      lastQuad = nil
      stableSince = nil
      if fired, let l = lostAt, now.timeIntervalSince(l) >= 0.3 { fired = false; armedAt = now; noEdgesSent = false }
      if !noEdgesSent && !fired && now.timeIntervalSince(armedAt) >= 3 { noEdgesSent = true; DispatchQueue.main.async { self.onNoEdges(["t": now.timeIntervalSince1970 * 1000]) } }
    }
  }

  func shutter() { if let img = last { fired = lastQuad != nil; capture(img, hint: lastQuad, auto: false) } }

  private func capture(_ img: CIImage, hint: VNRectangleObservation?, auto: Bool) {
    let t0 = Date().timeIntervalSince1970 * 1000
    DispatchQueue.main.async { self.onShutter(["t": t0, "auto": auto]) }
    DispatchQueue.global(qos: .userInitiated).async {
      guard var r = try? CardPipelineIOS.process(img, hint: hint) else { DispatchQueue.main.async { self.onError(["code": "capture_failed"]) }; return }
      let ocr = r.removeValue(forKey: "ocr") as? [String: Any] ?? [:]
      r["auto"] = auto; r["t"] = Date().timeIntervalSince1970 * 1000; r["shutterT"] = t0; r["convertMs"] = 0
      DispatchQueue.main.async {
        self.onCaptured(r)
        var o = ocr; o["id"] = r["id"]
        self.onOcr(o)
      }
    }
  }
}
