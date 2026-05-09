// React Native bridge file for OpenWakeWordModule (Swift implementation).
//
// Uses RCT_EXTERN_REMAP_MODULE so the JS-facing module name stays
// "WakeWordModule" — matching Android, the existing JS service, and the
// previously published API surface.

#import <React/RCTBridgeModule.h>
#import <React/RCTEventEmitter.h>

@interface RCT_EXTERN_REMAP_MODULE(WakeWordModule, OpenWakeWordModule, RCTEventEmitter)

RCT_EXTERN_METHOD(start:(nonnull NSNumber *)threshold
                  resolver:(RCTPromiseResolveBlock)resolve
                  rejecter:(RCTPromiseRejectBlock)reject)

RCT_EXTERN_METHOD(stop:(RCTPromiseResolveBlock)resolve
                  rejecter:(RCTPromiseRejectBlock)reject)

RCT_EXTERN_METHOD(isRunning:(RCTPromiseResolveBlock)resolve
                  rejecter:(RCTPromiseRejectBlock)reject)

+ (BOOL)requiresMainQueueSetup
{
  return NO;
}

@end
