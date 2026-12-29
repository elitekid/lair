// Prints whether macOS lets Lair read the screen and use accessibility. macOS answers for Lair, which starts this program.
// A running app can keep an old answer about the screen, so a new process asks each time.
import ApplicationServices
print("{\"screen\":\(CGPreflightScreenCaptureAccess()),\"input\":\(AXIsProcessTrusted())}")
