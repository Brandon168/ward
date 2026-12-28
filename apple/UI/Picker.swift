import UIKit

struct Choice {
    let name: String
    let detail: String
    let run: () throws -> Void
}

// AutoFill's one list: a title, rows like Ward's own, Cancel. It replaces the
// locked screen in place, so no alert has to leave before a credential does.
final class Picker: UIView, UITableViewDataSource, UITableViewDelegate {
    // PALETTE in popup.js (project.py checks it).
    private static let palette: [UInt32] = [0x2f6fec,0xe2553f,0x16a34a,0x9333ea,0xea8a0c,0x0891b2,0xdb2777,0x4b5563]
    private let choices: [Choice]
    private let pick: (Choice) -> Void

    init(_ title: String, _ choices: [Choice], cancel: @escaping () -> Void, pick: @escaping (Choice) -> Void) {
        self.choices = choices
        self.pick = pick
        super.init(frame:.zero)
        backgroundColor = Gate.bg
        let heading = UILabel()
        heading.text = title
        heading.font = .systemFont(ofSize:17,weight:.semibold)
        heading.textColor = Gate.fg
        heading.numberOfLines = 2
        heading.accessibilityTraits = .header
        let close = UIButton(type:.system,primaryAction:UIAction(title:"Cancel") { _ in cancel() })
        close.tintColor = Gate.accent
        close.setContentHuggingPriority(.required,for:.horizontal)
        close.setContentCompressionResistancePriority(.required,for:.horizontal)
        let bar = UIStackView(arrangedSubviews:[heading,close])
        bar.spacing = 12
        let table = UITableView(frame:.zero,style:.plain)
        table.backgroundColor = .clear
        table.separatorStyle = .none
        table.rowHeight = 56
        table.dataSource = self
        table.delegate = self
        if choices.isEmpty {
            let empty = UILabel()
            empty.text = "No matching logins in Ward."
            empty.font = .systemFont(ofSize:13)
            empty.textColor = Gate.muted
            empty.textAlignment = .center
            table.backgroundView = empty
        }
        for part in [bar,table] as [UIView] {
            part.translatesAutoresizingMaskIntoConstraints = false
            addSubview(part)
        }
        let safe = safeAreaLayoutGuide
        NSLayoutConstraint.activate([bar.topAnchor.constraint(equalTo:safe.topAnchor,constant:12),
            bar.heightAnchor.constraint(greaterThanOrEqualToConstant:44),
            bar.leadingAnchor.constraint(equalTo:safe.leadingAnchor,constant:16),
            bar.trailingAnchor.constraint(equalTo:safe.trailingAnchor,constant:-16),
            table.topAnchor.constraint(equalTo:bar.bottomAnchor,constant:4),table.bottomAnchor.constraint(equalTo:bottomAnchor),
            table.leadingAnchor.constraint(equalTo:safe.leadingAnchor),table.trailingAnchor.constraint(equalTo:safe.trailingAnchor)])
    }
    required init?(coder: NSCoder) { nil }

    func tableView(_ table: UITableView, numberOfRowsInSection section: Int) -> Int { choices.count }
    func tableView(_ table: UITableView, cellForRowAt path: IndexPath) -> UITableViewCell {
        let cell = table.dequeueReusableCell(withIdentifier:"row") ?? UITableViewCell(style:.subtitle,reuseIdentifier:"row")
        let choice = choices[path.row]
        var content = cell.defaultContentConfiguration()
        content.text = choice.name
        content.textProperties.font = .systemFont(ofSize:15,weight:.semibold)
        content.textProperties.color = Gate.fg
        content.textProperties.numberOfLines = 1
        content.secondaryText = choice.detail
        content.secondaryTextProperties.font = .systemFont(ofSize:13)
        content.secondaryTextProperties.color = Gate.muted
        content.secondaryTextProperties.numberOfLines = 1
        content.image = Self.avatar(choice.name)
        cell.contentConfiguration = content
        cell.backgroundColor = .clear
        cell.accessibilityTraits = .button
        let pressed = UIView()
        pressed.backgroundColor = Gate.panel
        cell.selectedBackgroundView = pressed
        return cell
    }
    func tableView(_ table: UITableView, didSelectRowAt path: IndexPath) {
        table.isUserInteractionEnabled = false
        pick(choices[path.row])
    }
    // The letter tile from popup.js: same colour and initial for the same name.
    private static func avatar(_ name: String) -> UIImage {
        let name = name.isEmpty ? "?" : name
        let value = palette[name.unicodeScalars.reduce(0) { $0 + Int(String($1).utf16.first ?? 0) } % palette.count]
        let box = CGRect(x:0,y:0,width:28,height:28)
        return UIGraphicsImageRenderer(size:box.size).image { _ in
            Gate.token(value,value).setFill()
            UIBezierPath(roundedRect:box,cornerRadius:7).fill()
            let text = NSAttributedString(string:name.prefix(1).uppercased(),
                                          attributes:[.font:UIFont.systemFont(ofSize:13,weight:.semibold),.foregroundColor:UIColor.white])
            let size = text.size()
            text.draw(at:CGPoint(x:(28-size.width)/2,y:(28-size.height)/2))
        }
    }
}
