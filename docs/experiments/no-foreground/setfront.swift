import AppKit
typealias PSN = ProcessSerialNumber
let sky = dlopen("/System/Library/PrivateFrameworks/SkyLight.framework/SkyLight", RTLD_NOW)!
let setFront = unsafeBitCast(dlsym(sky, "SLPSSetFrontProcessWithOptions"), to: (@convention(c) (UnsafeMutablePointer<PSN>, UInt32, UInt32) -> OSStatus).self)
let psnForPid = unsafeBitCast(dlsym(dlopen(nil, RTLD_NOW), "GetProcessForPID"), to: (@convention(c) (pid_t, UnsafeMutablePointer<PSN>) -> OSStatus).self)
let name = CommandLine.arguments[1]
let app = NSWorkspace.shared.runningApplications.first { $0.localizedName == name }!
var psn = PSN(); _ = psnForPid(app.processIdentifier, &psn)
print("setfront", name, setFront(&psn, 0, 0x200))
