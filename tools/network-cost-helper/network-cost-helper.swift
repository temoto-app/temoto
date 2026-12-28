// Network cost helper for aios (TODO 1535, docs/ARCHITECTURE.md 8.5).
//
// Says whether the current default route is one macOS treats as costly, so automatic updates are not downloaded over it. Electron has no API for this.
//   expensive   ... `NWPath.isExpensive`: cellular, or a Personal Hotspot (over Wi-Fi, USB or Bluetooth alike — the interface kind alone cannot tell).
//   constrained ... `NWPath.isConstrained`: Low Data Mode is on for this network.
//
// Usage: network-cost-helper   (no arguments). Prints the current path once as one JSON line on stdout and exits:
//   {"constrained":false,"expensive":false,"interfaces":["wifi"],"ok":true,"status":"satisfied"}
// `interfaces` and `status` are for checking by hand in a terminal; aios reads only `ok`, `expensive` and `constrained`.
// It sends nothing over the network and needs no permission. If macOS does not answer within 2 seconds: {"error":"timeout","ok":false}, exit code 1.
import Foundation
import Network

func finish(_ obj: [String: Any], code: Int32) -> Never {
  if let data = try? JSONSerialization.data(withJSONObject: obj, options: [.sortedKeys]),
     let line = String(data: data, encoding: .utf8) {
    print(line)
    fflush(stdout)
  }
  exit(code)
}

func name(_ type: NWInterface.InterfaceType) -> String {
  switch type {
  case .wifi: return "wifi"
  case .cellular: return "cellular"
  case .wiredEthernet: return "wired"
  case .loopback: return "loopback"
  case .other: return "other"
  @unknown default: return "unknown"
  }
}

func name(_ status: NWPath.Status) -> String {
  switch status {
  case .satisfied: return "satisfied"
  case .unsatisfied: return "unsatisfied"
  case .requiresConnection: return "requiresConnection"
  @unknown default: return "unknown"
  }
}

// The first update is the current path. Everything runs on the main queue, so exactly one line is printed.
let monitor = NWPathMonitor()
monitor.pathUpdateHandler = { path in
  finish(
    [
      "ok": true,
      "expensive": path.isExpensive,
      "constrained": path.isConstrained,
      "status": name(path.status),
      "interfaces": path.availableInterfaces.map { name($0.type) },
    ],
    code: 0
  )
}
monitor.start(queue: .main)
DispatchQueue.main.asyncAfter(deadline: .now() + 2) { finish(["ok": false, "error": "timeout"], code: 1) }
dispatchMain()
