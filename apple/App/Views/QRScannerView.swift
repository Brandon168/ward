import Foundation

// What a scan or a paste may put in a login's one-time code field.
enum OTPSetup {
    // An otpauth://totp link or a bare base32 key that really produces a code. nil for anything else,
    // including counter-based (hotp) links and other QR codes.
    static func accept(_ text: String) -> String? {
        let value = text.trimmingCharacters(in: .whitespacesAndNewlines)
        if value.lowercased().hasPrefix("otpauth:") {
            guard value.lowercased().hasPrefix("otpauth://totp/") else { return nil }
        } else if value.contains("://") {
            return nil
        }
        return (try? otpDetails(value)) == nil ? nil : value
    }
}

#if canImport(UIKit) && os(iOS)
import AVFoundation
import SwiftUI
import UIKit

struct QRScannerView: View {
    private enum Camera { case asking, on, denied, unavailable }
    let found: (String) -> Void
    @State private var camera = Camera.asking
    @State private var pasted = ""
    @State private var problem: String?
    @State private var done = false
    @Environment(\.dismiss) private var dismiss
    @Environment(\.openURL) private var openURL

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    preview
                        .frame(maxWidth: .infinity)
                        .frame(height: 280)
                        .listRowInsets(EdgeInsets())
                        .wardRow()
                } footer: {
                    Text("Point the camera at the site's two-step setup QR code.")
                }
                Section("Or paste the setup key") {
                    TextField("Key or otpauth:// link", text: $pasted)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .privacySensitive()
                        .wardRow()
                    Button("Use this key") { take(pasted) }
                        .disabled(pasted.isEmpty)
                        .wardRow()
                }
                if let problem {
                    Section { Text(problem).foregroundStyle(WardPalette.err).wardRow() }
                }
            }
            .wardGrouped()
            .navigationTitle("Scan one-time code")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
            }
            // Again on return from Settings, where access may have been turned on.
            .task { await request() }
            .onReceive(NotificationCenter.default.publisher(for: UIApplication.didBecomeActiveNotification)) { _ in
                Task { await request() }
            }
        }
    }

    @ViewBuilder private var preview: some View {
        switch camera {
        case .asking:
            ProgressView()
        case .on:
            CameraPreview(found: take, failed: { camera = .unavailable })
                .accessibilityLabel("Camera looking for a QR code")
        case .denied:
            ContentUnavailableView {
                Label("Camera is off for Ward", systemImage: "camera")
            } actions: {
                Button("Open Settings") {
                    if let url = URL(string: UIApplication.openSettingsURLString) { openURL(url) }
                }
                .buttonStyle(.bordered)
            }
        case .unavailable:
            ContentUnavailableView("No camera here", systemImage: "camera", description: Text("Paste the key below."))
        }
    }

    private func request() async {
        // Without a usage description iOS ends the app on first camera use.
        guard Bundle.main.object(forInfoDictionaryKey: "NSCameraUsageDescription") != nil,
              AVCaptureDevice.default(for: .video) != nil else {
            camera = .unavailable
            return
        }
        switch AVCaptureDevice.authorizationStatus(for: .video) {
        case .authorized: camera = .on
        case .notDetermined: camera = await AVCaptureDevice.requestAccess(for: .video) ? .on : .denied
        default: camera = .denied
        }
    }

    private func take(_ text: String) {
        guard !done else { return }
        guard let value = OTPSetup.accept(text) else {
            problem = "That isn't a one-time code setup key."
            return
        }
        done = true
        Haptic.success()
        found(value)
        dismiss()
    }
}

private struct CameraPreview: UIViewControllerRepresentable {
    let found: (String) -> Void
    let failed: () -> Void

    func makeUIViewController(context: Context) -> ScannerController { ScannerController(found: found, failed: failed) }
    func updateUIViewController(_ controller: ScannerController, context: Context) {}
}

private final class ScannerController: UIViewController, AVCaptureMetadataOutputObjectsDelegate {
    private let found: (String) -> Void
    private let failed: () -> Void
    private let session = AVCaptureSession()
    // Starting and stopping a capture session blocks, so it happens off the main thread.
    private let queue = DispatchQueue(label: "ward.scanner")
    private var layer: AVCaptureVideoPreviewLayer?
    private var last = ""

    init(found: @escaping (String) -> Void, failed: @escaping () -> Void) {
        self.found = found
        self.failed = failed
        super.init(nibName: nil, bundle: nil)
    }
    required init?(coder: NSCoder) { nil }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .black
        let output = AVCaptureMetadataOutput()
        guard let device = AVCaptureDevice.default(for: .video), let input = try? AVCaptureDeviceInput(device: device),
              session.canAddInput(input), session.canAddOutput(output) else {
            DispatchQueue.main.async { [failed] in failed() }
            return
        }
        session.addInput(input)
        session.addOutput(output)
        output.setMetadataObjectsDelegate(self, queue: .main)
        guard output.availableMetadataObjectTypes.contains(.qr) else {
            DispatchQueue.main.async { [failed] in failed() }
            return
        }
        output.metadataObjectTypes = [.qr]
        let preview = AVCaptureVideoPreviewLayer(session: session)
        preview.videoGravity = .resizeAspectFill
        view.layer.addSublayer(preview)
        layer = preview
    }
    override func viewDidLayoutSubviews() {
        super.viewDidLayoutSubviews()
        layer?.frame = view.bounds
        // Keep the picture upright as the phone turns or unfolds.
        guard let connection = layer?.connection, let orientation = view.window?.windowScene?.effectiveGeometry.interfaceOrientation
        else { return }
        let angle: CGFloat
        switch orientation {
        case .landscapeRight: angle = 0
        case .landscapeLeft: angle = 180
        case .portraitUpsideDown: angle = 270
        default: angle = 90
        }
        if connection.isVideoRotationAngleSupported(angle) { connection.videoRotationAngle = angle }
    }
    override func viewWillAppear(_ animated: Bool) {
        super.viewWillAppear(animated)
        queue.async { [session] in if !session.isRunning && !session.inputs.isEmpty { session.startRunning() } }
    }
    override func viewWillDisappear(_ animated: Bool) {
        super.viewWillDisappear(animated)
        queue.async { [session] in if session.isRunning { session.stopRunning() } }
    }
    func metadataOutput(_ output: AVCaptureMetadataOutput, didOutput objects: [AVMetadataObject], from connection: AVCaptureConnection) {
        // The same code arrives many times a second: report each one once.
        guard let text = (objects.first as? AVMetadataMachineReadableCodeObject)?.stringValue, text != last else { return }
        last = text
        found(text)
    }
}
#endif
