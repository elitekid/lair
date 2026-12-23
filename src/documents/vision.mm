// macOS OCR helper spawned by the document worker (src/documents/ocr.ts).
// Socket fd 3 carries one [4-byte little-endian length][image bytes] request at a time and one JSON line per reply.
// Redirect standard I/O to /dev/null because Node closes stdin when the launcher exits.
// The parent stops the process on cancellation, timeout or idle to return Vision's memory to the OS.
// A dedicated reader exits immediately on channel closure, even during recognition or when the worker or parent exits.
// The launcher respawns itself with --run and exits immediately, making launchd the helper's parent.
// This prevents zombies even if the document worker terminates before it can reap children.
// The Pruv static library (native/vision) determines image format (compressed or raw LRAW), orientation and Vision settings.
// This file only applies those decisions through OS calls and handles channel I/O.
#import <Foundation/Foundation.h>
#import <ImageIO/ImageIO.h>
#import <Vision/Vision.h>

#include <crt_externs.h>
#include <fcntl.h>
#include <mach-o/dyld.h>
#include <spawn.h>
#include <cerrno>
#include <condition_variable>
#include <csignal>
#include <cstdint>
#include <deque>
#include <mutex>
#include <string>
#include <thread>
#include <unistd.h>

#include "vision.h"

namespace {

constexpr int CHANNEL = 3;

bool readAll(void *buffer, size_t size) {
  auto *at = static_cast<uint8_t *>(buffer);
  while (size) {
    const ssize_t got = read(CHANNEL, at, size);
    if (got > 0) {
      at += got;
      size -= static_cast<size_t>(got);
    } else if (got < 0 && errno == EINTR) {
      continue;
    } else {
      return false;
    }
  }
  return true;
}

bool writeAll(const void *buffer, size_t size) {
  const auto *at = static_cast<const uint8_t *>(buffer);
  while (size) {
    const ssize_t put = write(CHANNEL, at, size);
    if (put > 0) {
      at += put;
      size -= static_cast<size_t>(put);
    } else if (put < 0 && errno == EINTR) {
      continue;
    } else {
      return false;
    }
  }
  return true;
}

VNImageRequestHandler *imageHandler(NSData *data) {
  CGImageSourceRef source = CGImageSourceCreateWithData((__bridge CFDataRef)data, nullptr);
  if (!source) return nil;
  @try {
    // Read only orientation and let Vision decode the original compressed image.
    NSDictionary *metadata = @{(__bridge NSString *)kCGImageSourceShouldCache: @NO};
    NSDictionary *properties = CFBridgingRelease(CGImageSourceCopyPropertiesAtIndex(
        source, 0, (__bridge CFDictionaryRef)metadata));
    const int64_t orientation = vision__pruv_abi_image_orientation(
        [properties[(__bridge NSString *)kCGImagePropertyOrientation] longLongValue]);
    return [[VNImageRequestHandler alloc] initWithData:data
        orientation:static_cast<CGImagePropertyOrientation>(orientation) options:@{}];
  } @finally {
    CFRelease(source);
  }
}

// Layout field order in vision.pruv. The struct returns in eight-byte slots.
enum { KIND, WIDTH, HEIGHT, GRAY, BITS, STRIDE, OFFSET, SIZE, LAYOUT_WORDS };

// Wrap raw pixels in a CGImage without copying. The pixel storage retains input for the image's lifetime.
VNImageRequestHandler *pixelHandler(NSData *input, const int64_t *layout) {
  const auto *bytes = static_cast<const uint8_t *>(input.bytes);
  CGDataProviderRef provider = CGDataProviderCreateWithData(
      (__bridge_retained void *)input, bytes + layout[OFFSET], static_cast<size_t>(layout[SIZE]),
      [](void *info, const void *, size_t) { CFRelease(info); });
  // Allocation failed. Since input may already have been released, exit to reclaim image memory.
  if (!provider) _exit(1);
  CGColorSpaceRef space = layout[GRAY] ? CGColorSpaceCreateDeviceGray() : CGColorSpaceCreateDeviceRGB();
  CGImageRef image = CGImageCreate(layout[WIDTH], layout[HEIGHT], 8, layout[BITS], layout[STRIDE], space,
      static_cast<CGBitmapInfo>(kCGImageAlphaNone), provider, nullptr, false, kCGRenderingIntentDefault);
  CGColorSpaceRelease(space);
  CGDataProviderRelease(provider);
  if (!image) return nil;
  VNImageRequestHandler *handler = [[VNImageRequestHandler alloc] initWithCGImage:image options:@{}];
  CGImageRelease(image);
  return handler;
}

// A str from vision.pruv stores bytes in the first slot and length in the second.
struct PruvText {
  const char *data;
  int64_t len;
};

NSString *text(PruvText value) {
  return [[NSString alloc] initWithBytes:value.data length:static_cast<NSUInteger>(value.len)
                                encoding:NSUTF8StringEncoding];
}

// Setup field order in vision.pruv.
enum { REVISION, ACCURATE, CORRECTION, DETECT, LANGUAGES, SETUP_WORDS };

// Return rows of [text, confidence, x, y, width, height] or an error message on failure.
NSString *readImage(NSData *input, NSMutableArray *rows, bool &checked) {
  VNImageRequestHandler *handler;
  @autoreleasepool {
    int64_t layout[LAYOUT_WORDS];
    vision__pruv_abi_image_layout(input.bytes,
                                  static_cast<int64_t>(input.length), layout);
    handler = layout[KIND] == 0 ? imageHandler(input) : layout[KIND] == 1 ? pixelHandler(input, layout) : nil;
  }
  if (!handler) return @"Cannot decode image";
  int64_t setup[SETUP_WORDS];
  vision__pruv_abi_vision_setup(setup);
  const auto revision = static_cast<NSUInteger>(setup[REVISION]);
  if (!checked && ![[VNRecognizeTextRequest supportedRevisions] containsIndex:revision])
    return [NSString stringWithFormat:@"Vision text recognition revision %lu unavailable",
                                      static_cast<unsigned long>(revision)];
  VNRecognizeTextRequest *request = [[VNRecognizeTextRequest alloc] init];
  request.revision = revision;
  request.recognitionLevel = setup[ACCURATE] ? VNRequestTextRecognitionLevelAccurate
                                             : VNRequestTextRecognitionLevelFast;
  request.usesLanguageCorrection = setup[CORRECTION] != 0;
  request.automaticallyDetectsLanguage = setup[DETECT] != 0;
  NSError *error = nil;
  // Build the fixed language list from Pruv strings only once.
  static NSArray<NSString *> *const languages = [count = setup[LANGUAGES]] {
    NSMutableArray<NSString *> *list = [NSMutableArray arrayWithCapacity:count];
    for (int64_t i = 0; i < count; ++i) {
      PruvText language;
      vision__pruv_abi_vision_language(i, &language);
      [list addObject:text(language)];
    }
    return [list copy];
  }();
  if (!checked) {
    NSArray<NSString *> *supported = [request supportedRecognitionLanguagesAndReturnError:&error];
    if (!supported || error) return error.localizedDescription ?: @"Cannot query Vision languages";
    NSData *joined = [[supported componentsJoinedByString:@"\n"] dataUsingEncoding:NSUTF8StringEncoding];
    const int64_t missing = vision__pruv_abi_vision_missing(
        joined.bytes, static_cast<int64_t>(joined.length));
    if (missing >= 0) return [NSString stringWithFormat:@"Unsupported Vision language: %@", languages[missing]];
    checked = true;
  }
  request.recognitionLanguages = languages;
  if (![handler performRequests:@[request] error:&error] || error)
    return error.localizedDescription ?: @"Vision recognition failed";
  NSArray<VNRecognizedTextObservation *> *observations = request.results;
  if (!observations) return @"Missing Vision results";
  for (VNRecognizedTextObservation *observation in observations) {
    @autoreleasepool {
      VNRecognizedText *first = [observation topCandidates:1].firstObject;
      if (!first) continue;
      const CGRect box = observation.boundingBox;
      [rows addObject:@[first.string, @(first.confidence), @(box.origin.x), @(box.origin.y),
                        @(box.size.width), @(box.size.height)]];
    }
  }
  return nil;
}

// Request from the reader thread. A nonzero size without input indicates allocation failure.
struct Request {
  uint32_t size;
  NSMutableData *input;
};
std::mutex requestLock;
std::condition_variable requestReady;
std::deque<Request> requests;

void push(Request request) {
  {
    std::lock_guard<std::mutex> hold(requestLock);
    requests.push_back(request);
  }
  requestReady.notify_one();
}

// On EOF, exit immediately to release memory without waiting for recognition.
void readRequests() {
  for (;;) {
    @autoreleasepool {
      uint32_t size = 0;
      if (!readAll(&size, sizeof size)) _exit(0);
      size = CFSwapInt32LittleToHost(size);
      NSMutableData *input = size ? [NSMutableData dataWithLength:size] : nil;
      if (input && !readAll(input.mutableBytes, size)) _exit(0);
      push({size, input});
      // Stop parsing on allocation failure. The main thread exits after sending the error.
      if (size && !input) return;
    }
  }
}

}  // namespace

// Relaunch with --run, inheriting the channel, standard streams and process group.
int relaunch() {
  uint32_t size = 0;
  _NSGetExecutablePath(nullptr, &size);
  std::string path(size, '\0');
  if (_NSGetExecutablePath(path.data(), &size) != 0) return 1;
  // FD_CLOEXEC would close the channel on relaunch.
  if (fcntl(CHANNEL, F_SETFD, 0) != 0) return 1;
  char run[] = "--run";
  char *args[] = {path.data(), run, nullptr};
  pid_t pid = 0;
  return posix_spawn(&pid, path.c_str(), nullptr, nullptr, args, *_NSGetEnviron()) == 0 ? 0 : 1;
}

int main(int argc, char **argv) {
  if (argc < 2 || strcmp(argv[1], "--run") != 0) _exit(relaunch());
  // If framework children inherit the channel, the parent cannot detect closure when the helper exits.
  fcntl(CHANNEL, F_SETFD, FD_CLOEXEC);
  // Exit quietly on write failure if the parent exited first. Like the reader thread, use _exit
  // to bypass global lock destructors.
  signal(SIGPIPE, SIG_IGN);
  std::thread(readRequests).detach();
  bool checked = false;
  for (;;) {
    @autoreleasepool {
      Request next;
      {
        std::unique_lock<std::mutex> hold(requestLock);
        requestReady.wait(hold, [] { return !requests.empty(); });
        next = requests.front();
        requests.pop_front();
      }
      NSMutableData *input = next.input;
      next.input = nil;
      NSDictionary *reply;
      if (!input) {
        reply = @{@"error": next.size ? @"Cannot allocate image" : @"Empty image"};
        NSData *json = [NSJSONSerialization dataWithJSONObject:reply options:0 error:nil];
        if (!json || !writeAll(json.bytes, json.length) || !writeAll("\n", 1)) _exit(0);
        if (next.size) _exit(1);
        continue;
      }
      NSMutableArray *rows = [NSMutableArray array];
      NSString *error = nil;
      @try {
        error = readImage(input, rows, checked);
      } @catch (NSException *exception) {
        error = exception.reason ?: exception.name;
      }
      input = nil;
      reply = error ? @{@"error": error} : @{@"lines": rows};
      // Return an error for values such as NaN that JSON cannot encode, avoiding an exception.
      if (![NSJSONSerialization isValidJSONObject:reply]) reply = @{@"error": @"Cannot encode Vision results"};
      NSData *json = [NSJSONSerialization dataWithJSONObject:reply options:0 error:nil];
      if (!json || !writeAll(json.bytes, json.length) || !writeAll("\n", 1)) _exit(0);
    }
  }
}
