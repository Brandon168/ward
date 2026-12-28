import UIKit

// The locked screen, drawn natively so a cold start never waits for WebKit.
// In the app it covers the shared page while that loads and leaves once the
// vault shows. AutoFill uses it when the master password is needed.
// Colours are popup.css tokens (project.py checks them), the layout is .gate.
final class Gate: UIView, UITextFieldDelegate {
    static func token(_ dark: UInt32, _ light: UInt32) -> UIColor {
        UIColor { traits in
            let v = traits.userInterfaceStyle == .light ? light : dark
            return UIColor(red:CGFloat(v >> 16 & 255)/255,green:CGFloat(v >> 8 & 255)/255,blue:CGFloat(v & 255)/255,alpha:1)
        }
    }
    static let bg = token(0x14171c,0xffffff)
    static let panel = token(0x1b1f26,0xf6f7f9)
    private static let raised = token(0x232831,0xeef0f3)
    static let fg = token(0xe8ebf0,0x14171c)
    static let muted = token(0x8b93a1,0x6b7280)
    private static let line = token(0x2a303a,0xe3e6ea)
    static let accent = token(0x4f8cff,0x2f6fec)
    private static let err = token(0xff6b6b,0xc62828)

    private let unlock: (String?) -> Void
    private let biometricName: String
    private let password = UITextField()
    private let noteLabel = UILabel()
    private let status = UILabel()
    private var buttons: [UIButton] = []
    var onPasswordActivity: (() -> Void)?
    var isPasswordActive: Bool { password.isFirstResponder || !(password.text?.isEmpty ?? true) }

    init(biometrics: Bool = true, biometricName: String = "Face ID or Touch ID", note: String? = nil, cancel: (() -> Void)? = nil, _ unlock: @escaping (String?) -> Void) {
        self.unlock = unlock
        self.biometricName = biometricName
        super.init(frame:.zero)
        backgroundColor = Self.bg
        let mark = UIImageView(image:UIImage(systemName:"lock.shield",withConfiguration:UIImage.SymbolConfiguration(pointSize:20)))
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
        let caption = label("Master password",.systemFont(ofSize:11.5),Self.muted)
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
        password.addAction(UIAction { [weak self] _ in self?.onPasswordActivity?() }, for: .editingChanged)
        status.font = .systemFont(ofSize:13)
        status.textColor = Self.err
        status.numberOfLines = 0
        buttons = [button("Unlock with \(biometricName)",Self.accent,.white) { [weak self] in self?.submit(nil) },
                   button("Unlock",biometrics ? Self.raised : Self.accent,biometrics ? Self.fg : .white) { [weak self] in self?.submit(self?.password.text) }]
        buttons[0].isHidden = !biometrics
        let rows: [UIView] = [mark,title,noteLabel,buttons[0],caption,password,buttons[1],status]
        let stack = UIStackView(arrangedSubviews:rows)
        if let cancel { stack.addArrangedSubview(button("Cancel",Self.raised,Self.fg,cancel)) }
        stack.axis = .vertical
        stack.spacing = 10
        stack.setCustomSpacing(14,after:mark)
        stack.setCustomSpacing(4,after:caption)
        stack.translatesAutoresizingMaskIntoConstraints = false
        addSubview(stack)
        title.textAlignment = .center
        let center = stack.centerYAnchor.constraint(equalTo:safeAreaLayoutGuide.centerYAnchor)
        center.priority = .defaultHigh
        let width = stack.widthAnchor.constraint(equalTo:safeAreaLayoutGuide.widthAnchor,constant:-24)
        width.priority = .defaultHigh
        NSLayoutConstraint.activate([center,width,stack.widthAnchor.constraint(lessThanOrEqualToConstant:320),
            stack.centerXAnchor.constraint(equalTo:safeAreaLayoutGuide.centerXAnchor),
            stack.bottomAnchor.constraint(lessThanOrEqualTo:keyboardLayoutGuide.topAnchor,constant:-12),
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
    private func border() { password.layer.borderColor = Self.line.resolvedColor(with:traitCollection).cgColor }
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
        status.text = nil
        for button in buttons { button.isEnabled = false }
        buttons[0].setTitle("Waiting for \(biometricName)…", for: .normal)
        return true
    }
    func clearStatus() { status.text = nil }
    func resetControls() {
        for button in buttons { button.isEnabled = true }
        buttons[0].setTitle("Unlock with \(biometricName)", for: .normal)
    }
    private func submit(_ value: String?) {
        guard buttons[1].isEnabled, value?.isEmpty != true else { return }
        status.text = nil
        for button in buttons { button.isEnabled = false }
        if value == nil { buttons[0].setTitle("Waiting for \(biometricName)…", for: .normal) }
        else { password.text = nil }
        unlock(value)
    }
    func fail(_ message: String, muted: Bool = false) {
        resetControls()
        status.textColor = muted ? Self.muted : Self.err
        status.text = message
        UIAccessibility.post(notification:.announcement,argument:message)
    }
}
