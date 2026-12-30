import Foundation

// Full-screen iPhone Duo layout metrics computed from window bounds, safe area
// insets, and iOS 27.1+ occlusion cutouts (clock and camera). Pure Foundation
// so every device shape can be unit-tested on macOS as well as iOS.
struct DuoLayout: Equatable, Sendable {
    struct Box: Equatable, Sendable {
        let minX, minY, maxX, maxY: Double
        init(minX: Double, minY: Double, maxX: Double, maxY: Double) {
            self.minX = minX
            self.minY = minY
            self.maxX = maxX
            self.maxY = maxY
        }
    }

    static let barHeight = 46.0
    static let minRail = 64.0

    let width: Double
    let height: Double
    let top: Double
    let right: Double
    let bottom: Double
    let left: Double
    let railSide: String
    let railWidth: Double
    let railTop: Double
    let railBottom: Double
    let bandLift: Double
    let bandTrailing: Double

    init(width: Double, height: Double, top: Double, right: Double, bottom: Double, left: Double, occlusions: [Box] = []) {
        let w = max(0, width)
        let h = max(0, height)
        let t = max(0, top)
        let r = max(0, right)
        let b = max(0, bottom)
        let l = max(0, left)
        self.width = w
        self.height = h
        self.top = t
        self.right = r
        self.bottom = b
        self.left = l

        let rightRail = r >= 60 && l < 20
        let leftRail = l >= 60 && r < 20
        if rightRail || leftRail {
            railSide = rightRail ? "right" : "left"
            let sideInset = rightRail ? r : l
            railWidth = max(Self.minRail, sideInset)

            let gutterBoxes = occlusions.filter { box in
                if rightRail {
                    let gutterX = w - r
                    return box.maxX > gutterX && box.minX >= gutterX - 1
                }
                return box.minX < l && box.maxX <= l + 1
            }

            if !gutterBoxes.isEmpty {
                let footBoxes = gutterBoxes.filter { $0.minY > 200 }
                let topBoxes = gutterBoxes.filter { $0.minY <= 200 }
                if !footBoxes.isEmpty && topBoxes.isEmpty {
                    // Closed landscape: clock sits at the foot of the side gutter (e.g. y 384..466).
                    let minY = footBoxes.map(\.minY).min() ?? h
                    railTop = max(t, 8)
                    railBottom = max(b, max(0, h - minY) + 4)
                } else {
                    // Closed portrait (y 0..174) or open landscape (y 0..124): clock sits at the top.
                    let maxY = (topBoxes.isEmpty ? gutterBoxes : topBoxes).map(\.maxY).max() ?? 0
                    railTop = max(t, maxY + 16)
                    if !footBoxes.isEmpty {
                        let minY = footBoxes.map(\.minY).min() ?? h
                        railBottom = max(b, max(0, h - minY) + 4)
                    } else {
                        railBottom = max(b, 16)
                    }
                }
            } else {
                // Fallback on iOS < 27.1 or before the first occlusion probe update.
                if h > w {
                    // Closed portrait (466x678, clock 0..174)
                    railTop = max(t, 190)
                    railBottom = max(b, 16)
                } else if h < 520 {
                    // Closed landscape (678x466, clock at foot 384..466)
                    railTop = max(t, 8)
                    railBottom = max(b, 86)
                } else {
                    // Open landscape (951x669, clock 0..124)
                    railTop = max(t, 140)
                    railBottom = max(b, 16)
                }
            }
            bandLift = 0
            bandTrailing = 0
        } else {
            railSide = ""
            railWidth = 0
            railTop = 0
            railBottom = 0

            // Open portrait: top >= 60 with no side gutter and clock/camera in the top-right corner.
            if t >= 60 {
                let topClock = occlusions
                    .filter { $0.minY < t && $0.maxY <= t + 1 && $0.minX > w * 0.6 }
                    .min(by: { $0.minX < $1.minX })
                if let clock = topClock {
                    bandLift = min(t, Self.barHeight + 8)
                    bandTrailing = max(0, w - clock.minX)
                } else if occlusions.isEmpty && t >= 70 && w >= 600 {
                    // Fallback on iOS < 27.1 for open portrait (669x951, top 82, 144pt corner clock).
                    bandLift = min(t, Self.barHeight + 8)
                    bandTrailing = 144
                } else {
                    bandLift = 0
                    bandTrailing = 0
                }
            } else {
                bandLift = 0
                bandTrailing = 0
            }
        }
    }

    var payload: Object {
        [
            "width": width,
            "height": height,
            "top": top,
            "right": right,
            "bottom": bottom,
            "left": left,
            "railSide": railSide,
            "railWidth": railWidth,
            "railTop": railTop,
            "railBottom": railBottom,
            "bandLift": bandLift,
            "bandTrailing": bandTrailing
        ]
    }
}
