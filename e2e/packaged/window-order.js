// Where the test app's window sits among the on-screen windows (front to back), read from the window server with
// no activation: osascript -l JavaScript e2e/packaged/window-order.js <app pid>
ObjC.import('CoreGraphics')
function run(argv) {
  const pid = Number(argv[0])
  const all = ObjC.deepUnwrap(ObjC.castRefToObject($.CGWindowListCopyWindowInfo($.kCGWindowListOptionOnScreenOnly, 0)))
  const normal = all.filter((w) => w.kCGWindowLayer === 0)
  const index = normal.findIndex((w) => w.kCGWindowOwnerPID === pid)
  if (index < 0) return JSON.stringify({ onScreen: false })
  const mine = normal[index].kCGWindowBounds
  const overlaps = (b) => b.X < mine.X + mine.Width && mine.X < b.X + b.Width && b.Y < mine.Y + mine.Height && mine.Y < b.Y + b.Height
  const inFront = normal.slice(0, index).filter((w) => overlaps(w.kCGWindowBounds)).map((w) => w.kCGWindowOwnerName)
  return JSON.stringify({ onScreen: true, index, normalWindows: normal.length, bounds: mine, overlappingInFront: inFront })
}
