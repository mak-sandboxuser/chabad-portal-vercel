import UIKit
import WebKit
import Capacitor

/// App's main screen: Capacitor's web view plus the app's own native plugins.
/// Main.storyboard points at this class.
class MainViewController: CAPBridgeViewController {
    /// Solid bar behind the status bar (clock, battery), so page content scrolling
    /// underneath does not show through. The page sets its colour (see native-bridge.js).
    private let statusBarBackground = UIView()

    override open func capacitorDidLoad() {
        bridge?.registerPluginInstance(PortalLinksPlugin())
        addStatusBarBackground()
    }

    private func addStatusBarBackground() {
        statusBarBackground.translatesAutoresizingMaskIntoConstraints = false
        statusBarBackground.isUserInteractionEnabled = false
        statusBarBackground.backgroundColor = webView?.underPageBackgroundColor ?? .systemBackground
        view.addSubview(statusBarBackground)
        NSLayoutConstraint.activate([
            statusBarBackground.topAnchor.constraint(equalTo: view.topAnchor),
            statusBarBackground.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            statusBarBackground.trailingAnchor.constraint(equalTo: view.trailingAnchor),
            statusBarBackground.bottomAnchor.constraint(equalTo: view.safeAreaLayoutGuide.topAnchor),
        ])
    }

    /// Matches the bar to the page, with dark clock text on light pages and light text on dark ones.
    func setPageBackground(_ color: UIColor) {
        statusBarBackground.backgroundColor = color
        var white: CGFloat = 1
        color.getWhite(&white, alpha: nil)
        setStatusBarStyle(white > 0.5 ? .darkContent : .lightContent)
    }
}

/// Keeps the portal inside the app when a page outside it sends the member back, and lets
/// the page set the status bar colour.
///
/// Stripe Checkout opens inside the app (capacitor.config.json → server.allowNavigation),
/// then redirects to the web portal, e.g. https://<portal>/payment-success?payment=success&session_id=…
/// Without this, iOS would open that page in Safari, where the member is not signed in and the
/// payment would not be confirmed. Instead the same path and query load in the app.
@objc(PortalLinksPlugin)
public class PortalLinksPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "PortalLinksPlugin"
    public let jsName = "PortalLinks"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "setPageBackground", returnType: CAPPluginReturnPromise),
    ]

    /// Portal pages that external sites send members back to.
    private static let returnPaths: Set<String> = ["/payment-success", "/verify-login"]
    /// Values of ?payment= the backend uses on Stripe's success and cancel URLs.
    private static let paymentResults: Set<String> = ["success", "cancel"]

    /// PortalLinks.setPageBackground({ red, green, blue }) with 0–255 values.
    @objc func setPageBackground(_ call: CAPPluginCall) {
        guard let red = call.getDouble("red"), let green = call.getDouble("green"), let blue = call.getDouble("blue") else {
            call.reject("red, green and blue are required")
            return
        }
        let color = UIColor(red: red / 255, green: green / 255, blue: blue / 255, alpha: 1)
        DispatchQueue.main.async { [weak self] in
            (self?.bridge?.viewController as? MainViewController)?.setPageBackground(color)
            call.resolve()
        }
    }

    override public func shouldOverrideLoad(_ navigationAction: WKNavigationAction) -> NSNumber? {
        let isTopLevel = navigationAction.targetFrame == nil || navigationAction.targetFrame?.isMainFrame == true
        guard isTopLevel,
              let url = navigationAction.request.url,
              let scheme = url.scheme?.lowercased(), scheme == "http" || scheme == "https",
              let host = url.host?.lowercased(),
              host != "stripe.com", !host.hasSuffix(".stripe.com"),
              let appURL = bridge?.config.serverURL else {
            return nil
        }

        let components = URLComponents(url: url, resolvingAgainstBaseURL: false)
        let payment = components?.queryItems?.first(where: { $0.name == "payment" })?.value ?? ""
        guard Self.returnPaths.contains(url.path) || Self.paymentResults.contains(payment) else {
            return nil
        }

        var target = URLComponents(url: appURL, resolvingAgainstBaseURL: false)
        target?.path = url.path.isEmpty ? "/" : url.path
        target?.percentEncodedQuery = components?.percentEncodedQuery
        guard let inApp = target?.url else { return nil }

        DispatchQueue.main.async { [weak self] in
            _ = self?.bridge?.webView?.load(URLRequest(url: inApp))
        }
        return true
    }
}
