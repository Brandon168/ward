import UIKit

struct Choice {
    let name: String
    let detail: String
    // Set on a login saved for another site, which the row then names first.
    var sites: [String]? = nil
    // Saved sites on matching rows, searchable without changing the row text.
    var search: [String] = []
    let run: () throws -> Void

    // The site shown is the one a search found, else the first.
    fileprivate func site(_ words: [String]) -> String? {
        guard let sites else { return nil }
        let found = sites.first { site in words.contains(where:Finder.fold(site).contains) }
        return found ?? sites.first ?? "No saved site"
    }
    fileprivate func line(_ words: [String]) -> String {
        guard let site = site(words) else { return detail }
        // The end of a long host says whose it is.
        let host = site.count > 34 ? "…"+site.suffix(33) : site
        return detail.isEmpty ? host : host+" · "+detail
    }
}

// AutoFill's one list: a title, rows like Ward's own, Cancel. It replaces the
// locked screen in place, so no alert has to leave before a credential does.
// With a note it can also search: matches first, then every other login.
final class Picker: UIView, UITableViewDataSource, UITableViewDelegate, UITextFieldDelegate {
    // PALETTE in popup.js (project.py checks it).
    private static let palette: [UInt32] = [0x2f6fec,0xe2553f,0x16a34a,0x9333ea,0xea8a0c,0x0891b2,0xdb2777,0x4b5563]
    private final class RowCell: UITableViewCell {
        private let card = UIView()
        private let badge = UIImageView()
        private let titleLabel = UILabel()
        private let detailLabel = UILabel()
        private let chevron = UIImageView(image:UIImage(systemName:"chevron.right",withConfiguration:UIImage.SymbolConfiguration(pointSize:12,weight:.semibold)))

        override init(style: UITableViewCell.CellStyle, reuseIdentifier: String?) {
            super.init(style:style,reuseIdentifier:reuseIdentifier)
            backgroundColor = .clear
            contentView.backgroundColor = .clear
            selectionStyle = .none

            card.backgroundColor = .clear
            card.layer.cornerRadius = 10
            card.layer.cornerCurve = .continuous
            card.translatesAutoresizingMaskIntoConstraints = false
            contentView.addSubview(card)

            badge.contentMode = .scaleAspectFit
            badge.translatesAutoresizingMaskIntoConstraints = false
            badge.setContentHuggingPriority(.required,for:.horizontal)
            badge.setContentCompressionResistancePriority(.required,for:.horizontal)

            titleLabel.font = Picker.font(16,.semibold)
            titleLabel.adjustsFontForContentSizeCategory = true
            titleLabel.textColor = Gate.fg

            detailLabel.font = Picker.font(13.5)
            detailLabel.adjustsFontForContentSizeCategory = true
            detailLabel.textColor = Gate.muted

            let textStack = UIStackView(arrangedSubviews:[titleLabel,detailLabel])
            textStack.axis = .vertical
            textStack.spacing = 2
            textStack.translatesAutoresizingMaskIntoConstraints = false

            chevron.tintColor = Gate.muted.withAlphaComponent(0.55)
            chevron.contentMode = .scaleAspectFit
            chevron.setContentHuggingPriority(.required,for:.horizontal)
            chevron.setContentCompressionResistancePriority(.required,for:.horizontal)

            let row = UIStackView(arrangedSubviews:[badge,textStack,chevron])
            row.axis = .horizontal
            row.alignment = .center
            row.spacing = 12
            row.translatesAutoresizingMaskIntoConstraints = false
            card.addSubview(row)

            let minHeight = card.heightAnchor.constraint(greaterThanOrEqualToConstant:60)
            minHeight.priority = .defaultHigh
            NSLayoutConstraint.activate([
                card.topAnchor.constraint(equalTo:contentView.topAnchor,constant:2),
                card.bottomAnchor.constraint(equalTo:contentView.bottomAnchor,constant:-2),
                card.leadingAnchor.constraint(equalTo:contentView.leadingAnchor,constant:12),
                card.trailingAnchor.constraint(equalTo:contentView.trailingAnchor,constant:-12),
                minHeight,
                badge.widthAnchor.constraint(equalToConstant:32),
                badge.heightAnchor.constraint(equalToConstant:32),
                row.topAnchor.constraint(equalTo:card.topAnchor,constant:11),
                row.bottomAnchor.constraint(equalTo:card.bottomAnchor,constant:-11),
                row.leadingAnchor.constraint(equalTo:card.leadingAnchor,constant:12),
                row.trailingAnchor.constraint(equalTo:card.trailingAnchor,constant:-12)
            ])
        }
        required init?(coder: NSCoder) { nil }

        func configure(name: String, detail: String, avatar: UIImage, lines: Int, accessibilityLabel: String) {
            titleLabel.text = name
            titleLabel.numberOfLines = lines
            detailLabel.text = detail
            detailLabel.numberOfLines = lines
            detailLabel.isHidden = detail.isEmpty
            badge.image = avatar
            accessibilityTraits = .button
            self.accessibilityLabel = accessibilityLabel
        }

        override func prepareForReuse() {
            super.prepareForReuse()
            card.layer.removeAllAnimations()
            card.transform = .identity
            card.backgroundColor = .clear
        }

        override func setHighlighted(_ highlighted: Bool, animated: Bool) {
            super.setHighlighted(highlighted,animated:animated)
            let targetBg = highlighted ? Gate.raised : .clear
            if UIAccessibility.isReduceMotionEnabled {
                card.layer.removeAllAnimations()
                card.transform = .identity
                card.backgroundColor = targetBg
                return
            }
            if highlighted {
                UIView.animate(withDuration:0.09,delay:0,options:[.curveEaseOut,.allowUserInteraction,.beginFromCurrentState]) {
                    self.card.backgroundColor = targetBg
                    self.card.transform = CGAffineTransform(scaleX:0.98,y:0.98)
                }
            } else {
                UIView.animate(withDuration:0.22,delay:0,usingSpringWithDamping:0.72,initialSpringVelocity:0.4,
                               options:[.allowUserInteraction,.beginFromCurrentState]) {
                    self.card.backgroundColor = targetBg
                    self.card.transform = .identity
                }
            }
        }
    }

    private let choices: [Choice]
    private let pick: (Choice) -> Void
    private let note: String?
    private let finder: Finder
    private let search = UITextField()
    private let table = UITableView(frame:.zero,style:.grouped)
    private var words: [String] = []
    private var rows: [[Choice]] = [[],[]] // Matches, others.

    init(_ title: String, _ choices: [Choice], note: String? = nil, cancel: @escaping () -> Void, pick: @escaping (Choice) -> Void) {
        self.choices = choices
        self.pick = pick
        self.note = note
        finder = Finder(note == nil ? [] : choices.map { [$0.name,$0.detail] + ($0.sites ?? $0.search) })
        super.init(frame:.zero)
        backgroundColor = Gate.bg
        let heading = UILabel()
        heading.text = title
        heading.font = Self.font(17,.semibold)
        heading.adjustsFontForContentSizeCategory = true
        heading.textColor = Gate.fg
        heading.numberOfLines = 2
        heading.accessibilityTraits = .header
        let close = UIButton(type:.system,primaryAction:UIAction(title:"Cancel") { _ in cancel() })
        close.tintColor = Gate.accent
        close.setContentHuggingPriority(.required,for:.horizontal)
        close.setContentCompressionResistancePriority(.required,for:.horizontal)
        let bar = UIStackView(arrangedSubviews:[heading,close])
        bar.spacing = 12
        let head = UIStackView(arrangedSubviews:[bar])
        head.axis = .vertical
        head.spacing = 8
        if note != nil, !choices.isEmpty { head.addArrangedSubview(field()) }
        table.backgroundColor = .clear
        table.separatorStyle = .none
        table.rowHeight = UITableView.automaticDimension
        table.estimatedRowHeight = 64
        table.sectionHeaderHeight = UITableView.automaticDimension
        table.estimatedSectionHeaderHeight = 30
        table.sectionFooterHeight = 0
        table.sectionHeaderTopPadding = 0
        table.keyboardDismissMode = .onDrag
        table.register(RowCell.self,forCellReuseIdentifier:"row")
        table.dataSource = self
        table.delegate = self
        for part in [head,table] as [UIView] {
            part.translatesAutoresizingMaskIntoConstraints = false
            addSubview(part)
        }
        let safe = safeAreaLayoutGuide
        keyboardLayoutGuide.usesBottomSafeArea = false
        NSLayoutConstraint.activate([head.topAnchor.constraint(equalTo:safe.topAnchor,constant:12),
            bar.heightAnchor.constraint(greaterThanOrEqualToConstant:44),
            head.leadingAnchor.constraint(equalTo:safe.leadingAnchor,constant:16),
            head.trailingAnchor.constraint(equalTo:safe.trailingAnchor,constant:-16),
            table.topAnchor.constraint(equalTo:head.bottomAnchor,constant:6),table.bottomAnchor.constraint(equalTo:keyboardLayoutGuide.topAnchor),
            table.leadingAnchor.constraint(equalTo:safe.leadingAnchor),table.trailingAnchor.constraint(equalTo:safe.trailingAnchor)])
        show(choices)
    }
    required init?(coder: NSCoder) { nil }

    // With a match one tap fills, so the keyboard only opens without one.
    func focus() {
        if search.superview != nil, !choices.contains(where:{ $0.sites == nil }) { search.becomeFirstResponder() }
    }
    private func field() -> UITextField {
        search.attributedPlaceholder = NSAttributedString(string:"Search Ward",attributes:[.foregroundColor:Gate.muted])
        search.accessibilityLabel = "Search Ward"
        search.accessibilityHint = choices.contains(where:{ $0.sites == nil }) ? "Search by name, username or site." : note
        search.font = Self.font(15)
        search.adjustsFontForContentSizeCategory = true
        search.textColor = Gate.fg
        search.tintColor = Gate.accent
        search.backgroundColor = Gate.panel
        search.layer.cornerRadius = 10
        search.layer.borderWidth = 1
        search.autocorrectionType = .no
        search.autocapitalizationType = .none
        search.spellCheckingType = .no
        search.inlinePredictionType = .no
        search.returnKeyType = .search
        search.clearButtonMode = .whileEditing
        let glass = UIImageView(image:UIImage(systemName:"magnifyingglass",withConfiguration:UIImage.SymbolConfiguration(pointSize:14)))
        glass.tintColor = Gate.muted
        glass.contentMode = .center
        // A bare image view would shrink to its symbol.
        let inset = UIView(frame:CGRect(x:0,y:0,width:36,height:20))
        glass.frame = inset.bounds
        inset.addSubview(glass)
        search.leftView = inset
        search.leftViewMode = .always
        search.delegate = self
        search.addAction(UIAction { [weak self] _ in self?.find() },for:.editingChanged)
        search.heightAnchor.constraint(greaterThanOrEqualToConstant:44).isActive = true
        registerForTraitChanges([UITraitUserInterfaceStyle.self]) { (view: Picker, _: UITraitCollection) in view.border() }
        border()
        return search
    }
    private func border() { search.layer.borderColor = Gate.line.resolvedColor(with:traitCollection).cgColor }
    private static func font(_ size: CGFloat, _ weight: UIFont.Weight = .regular) -> UIFont {
        UIFontMetrics.default.scaledFont(for:.systemFont(ofSize:size,weight:weight),maximumPointSize:size*2)
    }
    func textFieldShouldReturn(_ field: UITextField) -> Bool { field.resignFirstResponder(); return false }

    private func find() {
        let query = search.text ?? "", had = !rows[0].isEmpty || !rows[1].isEmpty
        words = Finder.words(query)
        show(words.isEmpty ? choices : finder.find(query).map { choices[$0] })
        table.setContentOffset(.zero,animated:false)
        if had, rows[0].isEmpty, rows[1].isEmpty { UIAccessibility.post(notification:.announcement,argument:header(0)) }
    }
    private func show(_ found: [Choice]) {
        rows = [found.filter { $0.sites == nil },found.filter { $0.sites != nil }]
        table.reloadData()
    }
    private func header(_ section: Int) -> String? {
        guard let note else { return nil }
        if section == 1 { return rows[1].isEmpty || (rows[0].isEmpty && !choices.contains { $0.sites == nil }) ? nil : "Other logins" }
        if rows[0].isEmpty, rows[1].isEmpty, !choices.isEmpty {
            return "No logins found for “"+(search.text ?? "").trimmingCharacters(in:.whitespaces)+"”. Try a name, username or site."
        }
        return choices.contains { $0.sites == nil } ? nil : note
    }
    func numberOfSections(in table: UITableView) -> Int { 2 }
    func tableView(_ table: UITableView, numberOfRowsInSection section: Int) -> Int { rows[section].count }
    func tableView(_ table: UITableView, heightForHeaderInSection section: Int) -> CGFloat {
        header(section) == nil ? .leastNonzeroMagnitude : UITableView.automaticDimension
    }
    func tableView(_ table: UITableView, viewForHeaderInSection section: Int) -> UIView? {
        guard let text = header(section) else { return nil }
        let view = UITableViewHeaderFooterView()
        var content = UIListContentConfiguration.header()
        content.text = section == 1 ? text.uppercased() : text
        content.textProperties.font = section == 1 ? Self.font(11,.semibold) : Self.font(13)
        content.textProperties.color = Gate.muted
        content.textProperties.numberOfLines = 0
        content.directionalLayoutMargins = NSDirectionalEdgeInsets(top:10,leading:16,bottom:6,trailing:16)
        view.contentConfiguration = content
        view.backgroundConfiguration = .clear()
        return view
    }
    func tableView(_ table: UITableView, cellForRowAt path: IndexPath) -> UITableViewCell {
        let cell = (table.dequeueReusableCell(withIdentifier:"row",for:path) as? RowCell) ?? RowCell(style:.default,reuseIdentifier:"row")
        let choice = rows[path.section][path.row]
        let lines = traitCollection.preferredContentSizeCategory.isAccessibilityCategory ? 2 : 1
        let a11y = [choice.name,choice.detail,choice.site(words).map { choice.sites!.isEmpty ? $0 : "saved for "+$0 } ?? ""]
            .filter { !$0.isEmpty }.joined(separator:", ")
        cell.configure(name:choice.name,detail:choice.line(words),avatar:Self.avatar(choice.name),lines:lines,accessibilityLabel:a11y)
        return cell
    }
    func tableView(_ table: UITableView, didSelectRowAt path: IndexPath) {
        isUserInteractionEnabled = false
        Haptic.light()
        pick(rows[path.section][path.row])
    }
    // The letter tile from popup.js: same colour and initial for the same name.
    private static func avatar(_ name: String) -> UIImage {
        let name = name.isEmpty ? "?" : name
        let value = palette[name.unicodeScalars.reduce(0) { $0 + Int(String($1).utf16.first ?? 0) } % palette.count]
        let box = CGRect(x:0,y:0,width:32,height:32)
        return UIGraphicsImageRenderer(size:box.size).image { _ in
            Gate.token(value,value).setFill()
            UIBezierPath(roundedRect:box,cornerRadius:8).fill()
            let text = NSAttributedString(string:name.prefix(1).uppercased(),
                                          attributes:[.font:UIFont.systemFont(ofSize:14,weight:.semibold),.foregroundColor:UIColor.white])
            let size = text.size()
            text.draw(at:CGPoint(x:(32-size.width)/2,y:(32-size.height)/2))
        }
    }
}
