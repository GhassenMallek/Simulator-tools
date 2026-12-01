// Draws the Simulator Tools icon and writes an .iconset folder plus a PNG.
//   xcrun swift macos/make-icon.swift <out.iconset> <preview.png>
//   iconutil -c icns <out.iconset> -o macos/AppIcon.icns

import AppKit

func drawIcon(_ ctx: CGContext, size: CGFloat) {
  ctx.saveGState()
  ctx.scaleBy(x: size / 1024, y: size / 1024)
  let white = CGColor(srgbRed: 1, green: 1, blue: 1, alpha: 1)

  // macOS icon grid: an 824 pt rounded square centered on the 1024 canvas.
  let body = CGRect(x: 100, y: 100, width: 824, height: 824)
  let bodyPath = CGPath(roundedRect: body, cornerWidth: 186, cornerHeight: 186, transform: nil)
  ctx.saveGState()
  ctx.setShadow(offset: CGSize(width: 0, height: -10), blur: 24, color: CGColor(gray: 0, alpha: 0.3))
  ctx.addPath(bodyPath)
  ctx.setFillColor(CGColor(srgbRed: 0.08, green: 0.3, blue: 0.75, alpha: 1))
  ctx.fillPath()
  ctx.restoreGState()

  ctx.saveGState()
  ctx.addPath(bodyPath)
  ctx.clip()
  let gradient = CGGradient(
    colorsSpace: CGColorSpace(name: CGColorSpace.sRGB),
    colors: [
      CGColor(srgbRed: 0.27, green: 0.56, blue: 1.0, alpha: 1),
      CGColor(srgbRed: 0.05, green: 0.25, blue: 0.62, alpha: 1),
    ] as CFArray,
    locations: [0, 1])!
  ctx.drawLinearGradient(
    gradient, start: CGPoint(x: 300, y: 924), end: CGPoint(x: 724, y: 100),
    options: [.drawsBeforeStartLocation, .drawsAfterEndLocation])
  ctx.restoreGState()

  // Phone outline with its sensor pill.
  let phone = CGRect(x: 342, y: 212, width: 340, height: 600)
  ctx.addPath(CGPath(roundedRect: phone, cornerWidth: 70, cornerHeight: 70, transform: nil))
  ctx.setStrokeColor(white)
  ctx.setLineWidth(34)
  ctx.strokePath()
  ctx.addPath(CGPath(roundedRect: CGRect(x: 462, y: 724, width: 100, height: 30), cornerWidth: 15, cornerHeight: 15, transform: nil))
  ctx.setFillColor(white)
  ctx.fillPath()

  // Wi-Fi arcs.
  let wifiCenter = CGPoint(x: 512, y: 560)
  ctx.setLineCap(.round)
  ctx.setLineWidth(26)
  for radius in [56.0, 104.0] {
    ctx.addArc(center: wifiCenter, radius: radius, startAngle: .pi / 4, endAngle: 3 * .pi / 4, clockwise: false)
    ctx.strokePath()
  }
  ctx.fillEllipse(in: CGRect(x: wifiCenter.x - 17, y: wifiCenter.y - 17, width: 34, height: 34))

  // Location pin: a circle joined to a tip by its two tangent lines.
  let pinCenter = CGPoint(x: 512, y: 410)
  let r: CGFloat = 72
  let tip = CGPoint(x: 512, y: 280)
  let d = pinCenter.y - tip.y
  let tx = r * sqrt(1 - (r / d) * (r / d))
  let ty = pinCenter.y - r * (r / d)
  ctx.move(to: tip)
  ctx.addLine(to: CGPoint(x: pinCenter.x - tx, y: ty))
  ctx.addLine(to: CGPoint(x: pinCenter.x + tx, y: ty))
  ctx.closePath()
  ctx.fillPath()
  ctx.fillEllipse(in: CGRect(x: pinCenter.x - r, y: pinCenter.y - r, width: 2 * r, height: 2 * r))
  ctx.setFillColor(CGColor(srgbRed: 0.13, green: 0.38, blue: 0.82, alpha: 1))
  ctx.fillEllipse(in: CGRect(x: pinCenter.x - 30, y: pinCenter.y - 30, width: 60, height: 60))

  ctx.restoreGState()
}

func png(size: Int) -> Data {
  let rep = NSBitmapImageRep(
    bitmapDataPlanes: nil, pixelsWide: size, pixelsHigh: size, bitsPerSample: 8, samplesPerPixel: 4,
    hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)!
  let context = NSGraphicsContext(bitmapImageRep: rep)!
  drawIcon(context.cgContext, size: CGFloat(size))
  context.flushGraphics()
  return rep.representation(using: .png, properties: [:])!
}

let args = CommandLine.arguments
guard args.count == 3 else {
  print("usage: make-icon.swift <out.iconset> <preview.png>")
  exit(1)
}
let iconset = URL(fileURLWithPath: args[1])
try FileManager.default.createDirectory(at: iconset, withIntermediateDirectories: true)
for base in [16, 32, 128, 256, 512] {
  try png(size: base).write(to: iconset.appendingPathComponent("icon_\(base)x\(base).png"))
  try png(size: base * 2).write(to: iconset.appendingPathComponent("icon_\(base)x\(base)@2x.png"))
}
try png(size: 512).write(to: URL(fileURLWithPath: args[2]))
print("icon written")
