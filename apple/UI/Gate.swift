import UIKit

enum Haptic {
    @MainActor static func fire(_ style: String) {
        switch style {
        case "light":
            let generator = UIImpactFeedbackGenerator(style: .light)
            generator.prepare()
            generator.impactOccurred()
        case "success":
            let generator = UINotificationFeedbackGenerator()
            generator.prepare()
            generator.notificationOccurred(.success)
        case "error":
            let generator = UINotificationFeedbackGenerator()
            generator.prepare()
            generator.notificationOccurred(.error)
        default:
            break
        }
    }
    @MainActor static func light() { fire("light") }
    @MainActor static func success() { fire("success") }
    @MainActor static func error() { fire("error") }
}

// The locked screen, drawn natively so a cold start never waits for WebKit.
// In the app it covers the shared page while that loads and leaves once the
// vault shows. AutoFill uses it when the master password is needed.
// Colours are popup.css tokens (project.py checks them), the layout is .gate.
final class Gate: UIView, UITextFieldDelegate {
    private enum UnlockPhase { case idle, popping, popped, fading }

    static func token(_ dark: UInt32, _ light: UInt32) -> UIColor {
        UIColor { traits in
            let v = traits.userInterfaceStyle == .light ? light : dark
            return UIColor(red:CGFloat(v >> 16 & 255)/255,green:CGFloat(v >> 8 & 255)/255,blue:CGFloat(v & 255)/255,alpha:1)
        }
    }
    static let bg = token(0x14171c,0xffffff)
    static let panel = token(0x1b1f26,0xf6f7f9)
    static let raised = token(0x232831,0xeef0f3)
    static let fg = token(0xe8ebf0,0x14171c)
    static let muted = token(0x8b93a1,0x6b7280)
    static let line = token(0x2a303a,0xe3e6ea)
    static let accent = token(0x4f8cff,0x2f6fec)
    static let ok = token(0x34c759,0x16a34a)
    static let err = token(0xff6b6b,0xc62828)

    private let unlock: (String?) -> Void
    private let biometricName: String
    private let mark = UIImageView(image:UIImage(systemName:"lock.shield",withConfiguration:UIImage.SymbolConfiguration(pointSize:20)))
    private let password = UITextField()
    private let noteLabel = UILabel()
    private let status = UILabel()
    private var buttons: [UIButton] = []
    private var stackMaxWidth: NSLayoutConstraint?
    private var scrollTop: NSLayoutConstraint?
    private var hasPasswordError = false
    private var lastSubmitWasPassword = false
    private var unlockPhase: UnlockPhase = .idle
    private var onPopFinished: (() -> Void)?
    var onPasswordActivity: (() -> Void)?
    // The app sets these; AutoFill never offers a PIN (its memory is too small to derive one safely).
    var onPIN: ((String) -> Void)?
    private var usingPIN = false
    private let caption = UILabel()
    private var pinSwitch: UIButton?
    private var accountButton: UIButton?
    private weak var stackView: UIStackView?
    var isPasswordActive: Bool { password.isFirstResponder || !(password.text?.isEmpty ?? true) }

    init(biometrics: Bool = true, biometricName: String = "Face ID or Touch ID", note: String? = nil, cancel: (() -> Void)? = nil, _ unlock: @escaping (String?) -> Void) {
        self.unlock = unlock
        self.biometricName = biometricName
        super.init(frame:.zero)
        backgroundColor = Self.bg
        mark.contentMode = .center
        mark.tintColor = .white
        mark.backgroundColor = Self.accent
        mark.layer.cornerRadius = 12
        let title = label("Unlock Ward",.systemFont(ofSize:17,weight:.semibold),Self.fg)
        title.accessibilityTraits = .header
        noteLabel.font = .systemFont(ofSize:13)
        noteLabel.textColor = Self.muted
        noteLabel.textAlignment = .center
        noteLabel.numberOfLines = 0
        noteLabel.text = note
        noteLabel.isHidden = note == nil || note?.isEmpty == true
        caption.text = "Master password"
        caption.font = .systemFont(ofSize:11.5)
        caption.textColor = Self.muted
        caption.isAccessibilityElement = false
        password.isSecureTextEntry = true
        password.autocorrectionType = .no
        password.autocapitalizationType = .none
        password.returnKeyType = .go
        password.accessibilityLabel = "Master password"
        password.textColor = Self.fg
        password.backgroundColor = Self.panel
        password.layer.cornerRadius = 8
        password.layer.borderWidth = 1
        password.leftView = UIView(frame:CGRect(x:0,y:0,width:9,height:1))
        password.leftViewMode = .always
        password.delegate = self
        password.addAction(UIAction { [weak self] _ in
            guard let self else { return }
            if self.hasPasswordError {
                self.hasPasswordError = false
                self.border()
            }
            self.onPasswordActivity?()
        }, for: .editingChanged)
        status.font = .systemFont(ofSize:13)
        status.textColor = Self.err
        status.numberOfLines = 0
        buttons = [button("Unlock with \(biometricName)",Self.accent,.white) { [weak self] in self?.submit(nil) },
                   button("Unlock",biometrics ? Self.raised : Self.accent,biometrics ? Self.fg : .white) { [weak self] in self?.submit(self?.password.text) }]
        buttons[0].isHidden = !biometrics
        let rows: [UIView] = [mark,title,noteLabel,buttons[0],caption,password,buttons[1],status]
        let stack = UIStackView(arrangedSubviews:rows)
        if let cancel { stack.addArrangedSubview(button("Cancel",Self.raised,Self.fg,cancel)) }
        stackView = stack
        stack.axis = .vertical
        stack.spacing = 10
        stack.setCustomSpacing(14,after:mark)
        stack.setCustomSpacing(4,after:caption)
        stack.translatesAutoresizingMaskIntoConstraints = false
        let scroll = UIScrollView()
        scroll.backgroundColor = .clear
        scroll.showsVerticalScrollIndicator = false
        scroll.alwaysBounceVertical = false
        scroll.keyboardDismissMode = .interactive
        scroll.contentInsetAdjustmentBehavior = .never
        scroll.translatesAutoresizingMaskIntoConstraints = false
        addSubview(scroll)
        let container = UIView()
        container.backgroundColor = .clear
        container.translatesAutoresizingMaskIntoConstraints = false
        scroll.addSubview(container)
        container.addSubview(stack)
        title.textAlignment = .center
        let topConstraint = scroll.topAnchor.constraint(equalTo:safeAreaLayoutGuide.topAnchor)
        scrollTop = topConstraint
        let minContainerHeight = container.heightAnchor.constraint(greaterThanOrEqualTo:scroll.frameLayoutGuide.heightAnchor)
        let center = stack.centerYAnchor.constraint(equalTo:container.centerYAnchor)
        center.priority = .defaultHigh
        let width = stack.widthAnchor.constraint(equalTo:container.widthAnchor,constant:-24)
        width.priority = .defaultHigh
        let maxWidth = stack.widthAnchor.constraint(lessThanOrEqualToConstant:320)
        stackMaxWidth = maxWidth
        NSLayoutConstraint.activate([
            topConstraint,
            scroll.bottomAnchor.constraint(equalTo:keyboardLayoutGuide.topAnchor),
            scroll.leadingAnchor.constraint(equalTo:safeAreaLayoutGuide.leadingAnchor),
            scroll.trailingAnchor.constraint(equalTo:safeAreaLayoutGuide.trailingAnchor),
            container.topAnchor.constraint(equalTo:scroll.contentLayoutGuide.topAnchor),
            container.bottomAnchor.constraint(equalTo:scroll.contentLayoutGuide.bottomAnchor),
            container.leadingAnchor.constraint(equalTo:scroll.contentLayoutGuide.leadingAnchor),
            container.trailingAnchor.constraint(equalTo:scroll.contentLayoutGuide.trailingAnchor),
            container.widthAnchor.constraint(equalTo:scroll.frameLayoutGuide.widthAnchor),
            minContainerHeight,
            center,width,maxWidth,
            stack.centerXAnchor.constraint(equalTo:container.centerXAnchor),
            stack.topAnchor.constraint(greaterThanOrEqualTo:container.topAnchor,constant:12),
            stack.bottomAnchor.constraint(lessThanOrEqualTo:container.bottomAnchor,constant:-12),
            mark.heightAnchor.constraint(equalToConstant:44),mark.widthAnchor.constraint(equalToConstant:44),
            password.heightAnchor.constraint(equalToConstant:44),buttons[0].heightAnchor.constraint(equalToConstant:44),
            buttons[1].heightAnchor.constraint(equalToConstant:44)])
        if cancel != nil { stack.arrangedSubviews.last?.heightAnchor.constraint(equalToConstant:44).isActive = true }
        // The stack stretches its rows. Keep the mark square and centred.
        stack.alignment = .center
        for row in stack.arrangedSubviews where row != mark {
            row.widthAnchor.constraint(equalTo:stack.widthAnchor).isActive = true
        }
        registerForTraitChanges([UITraitUserInterfaceStyle.self]) { (view: Gate, _: UITraitCollection) in view.border() }
        border()
    }
    required init?(coder: NSCoder) { nil }
    override func layoutSubviews() {
        super.layoutSubviews()
        let contentWidth = safeAreaLayoutGuide.layoutFrame.width
        stackMaxWidth?.constant = contentWidth >= 560 ? 380 : 320
    }
    func applyLayout(_ layout: DuoLayout) {
        let contentWidth = max(0, layout.width - layout.left - layout.right)
        stackMaxWidth?.constant = contentWidth >= 560 ? 380 : 320
        scrollTop?.constant = layout.bandLift > 0 ? -layout.bandLift : 0
    }
    private func border() {
        let color = hasPasswordError ? Self.err : Self.line
        password.layer.borderColor = color.resolvedColor(with:traitCollection).cgColor
    }
    private func shakePasswordField(reduceMotion: Bool = UIAccessibility.isReduceMotionEnabled) {
        guard !reduceMotion else { return }
        let shake = CAKeyframeAnimation(keyPath:"transform.translation.x")
        shake.timingFunction = CAMediaTimingFunction(name:.easeOut)
        shake.duration = 0.25
        shake.values = [0, -8, 8, -5, 5, -2, 0]
        password.layer.add(shake, forKey:"ward.passwordShake")
    }
    private func label(_ text: String, _ font: UIFont, _ color: UIColor) -> UILabel {
        let label = UILabel()
        label.text = text
        label.font = font
        label.textColor = color
        return label
    }
    private func button(_ text: String, _ fill: UIColor, _ color: UIColor, _ act: @escaping () -> Void) -> UIButton {
        let button = UIButton(type:.system,primaryAction:UIAction(title:text) { _ in act() })
        button.backgroundColor = fill
        button.tintColor = color
        button.titleLabel?.font = .systemFont(ofSize:13,weight:.semibold)
        button.layer.cornerRadius = 8
        return button
    }
    func focus() { password.becomeFirstResponder() }
    private func link(_ text: String) -> UIButton {
        let button = UIButton(type:.system)
        button.setTitle(text,for:.normal)
        button.titleLabel?.font = .systemFont(ofSize:13,weight:.medium)
        button.setTitleColor(Self.accent,for:.normal)
        button.heightAnchor.constraint(greaterThanOrEqualToConstant:36).isActive = true
        stackView?.addArrangedSubview(button)
        return button
    }
    // Ask for the PIN first, with the master password one tap away.
    func setPIN(_ ready: Bool) {
        if ready, pinSwitch == nil {
            let button = link("")
            button.addAction(UIAction { [weak self] _ in
                guard let self else { return }
                self.usePIN(!self.usingPIN)
            },for:.touchUpInside)
            pinSwitch = button
        }
        pinSwitch?.isHidden = !ready
        // Already typing the master password: leave it there, with the PIN one tap away.
        if ready && !usingPIN && password.text?.isEmpty == false { pinSwitch?.setTitle("Use PIN",for:.normal) }
        else if ready != usingPIN { usePIN(ready) }
    }
    private func usePIN(_ on: Bool) {
        usingPIN = on
        password.text = nil
        caption.text = on ? "PIN" : "Master password"
        password.accessibilityLabel = caption.text
        pinSwitch?.setTitle(on ? "Use master password" : "Use PIN",for:.normal)
        password.reloadInputViews()
    }
    func setAccountMenu(_ menu: UIMenu) {
        let button = accountButton ?? link("Accounts")
        accountButton = button
        button.menu = menu
        button.showsMenuAsPrimaryAction = true
    }
    func textFieldDidBeginEditing(_ textField: UITextField) { onPasswordActivity?() }
    func textFieldShouldReturn(_ field: UITextField) -> Bool { submit(field.text); return false }
    func setBiometricsAvailable(_ available: Bool, note: String? = nil) {
        buttons[0].isHidden = !available
        buttons[1].backgroundColor = available ? Self.raised : Self.accent
        buttons[1].tintColor = available ? Self.fg : .white
        noteLabel.text = note
        noteLabel.isHidden = note == nil || note?.isEmpty == true
    }
    @discardableResult func beginBiometric() -> Bool {
        guard buttons[0].isEnabled, !buttons[0].isHidden else { return false }
        lastSubmitWasPassword = false
        clearPasswordError()
        status.text = nil
        for button in buttons { button.isEnabled = false }
        buttons[0].setTitle("Waiting for \(biometricName)…", for: .normal)
        return true
    }
    private func clearPasswordError() {
        guard hasPasswordError else { return }
        hasPasswordError = false
        border()
    }
    func clearStatus() {
        status.text = nil
        clearPasswordError()
    }
    func resetControls() {
        for button in buttons { button.isEnabled = true }
        buttons[0].setTitle("Unlock with \(biometricName)", for: .normal)
    }
    private func submit(_ value: String?) {
        guard buttons[1].isEnabled, value?.isEmpty != true else { return }
        lastSubmitWasPassword = value != nil
        clearPasswordError()
        status.text = nil
        for button in buttons { button.isEnabled = false }
        if value == nil { buttons[0].setTitle("Waiting for \(biometricName)…", for: .normal) }
        else { password.text = nil }
        if usingPIN, let value, let onPIN { onPIN(value) } else { unlock(value) }
    }
    func fail(_ message: String, muted: Bool = false) {
        resetControls()
        status.textColor = muted ? Self.muted : Self.err
        status.text = message
        if !muted {
            if lastSubmitWasPassword {
                hasPasswordError = true
                border()
                shakePasswordField()
            }
            Haptic.error()
        }
        UIAccessibility.post(notification:.announcement,argument:message)
    }
    // Subtle shield pop right as unlock succeeds, synchronized with the vault rendering underneath.
    func playUnlockPop(reduceMotion: Bool = UIAccessibility.isReduceMotionEnabled) {
        guard unlockPhase == .idle else { return }
        isUserInteractionEnabled = false
        if reduceMotion {
            unlockPhase = .popped
            return
        }
        unlockPhase = .popping
        UIView.animateKeyframes(withDuration: 0.17, delay: 0, options: [.calculationModeCubic, .allowUserInteraction]) {
            UIView.addKeyframe(withRelativeStartTime: 0, relativeDuration: 0.55) {
                self.mark.transform = CGAffineTransform(scaleX: 1.08, y: 1.08)
            }
            UIView.addKeyframe(withRelativeStartTime: 0.55, relativeDuration: 0.45) {
                self.mark.transform = .identity
            }
        } completion: { [weak self] _ in
            guard let self, self.unlockPhase == .popping else { return }
            self.unlockPhase = .popped
            let pending = self.onPopFinished
            self.onPopFinished = nil
            pending?()
        }
    }
    // Smoothly fade the gate away once the vault list is painted behind it.
    func dismissUnlocked(reduceMotion: Bool = UIAccessibility.isReduceMotionEnabled, completion: @escaping () -> Void) {
        isUserInteractionEnabled = false
        if reduceMotion {
            cancelUnlockAnimation()
            completion()
            return
        }
        if unlockPhase == .idle {
            playUnlockPop(reduceMotion: false)
        }
        if unlockPhase == .popping {
            onPopFinished = { [weak self] in
                self?.fadeOutUnlocked(completion: completion)
            }
            return
        }
        fadeOutUnlocked(completion: completion)
    }
    private func fadeOutUnlocked(completion: @escaping () -> Void) {
        guard unlockPhase != .fading else { return }
        unlockPhase = .fading
        UIView.animate(withDuration: 0.17, delay: 0, options: [.curveEaseOut, .allowUserInteraction]) {
            self.alpha = 0
        } completion: { [weak self] _ in
            guard let self, self.unlockPhase == .fading else { return }
            self.unlockPhase = .idle
            completion()
        }
    }
    // Nothing typed waits on the locked screen for whoever opens the app next.
    func forgetTyped() { password.text = nil }
    // Instant reset used on lock/background so nothing can ever animate or linger on lock.
    func cancelUnlockAnimation() {
        unlockPhase = .idle
        onPopFinished = nil
        layer.removeAllAnimations()
        mark.layer.removeAllAnimations()
        mark.transform = .identity
        alpha = 1
        isUserInteractionEnabled = true
    }
}
