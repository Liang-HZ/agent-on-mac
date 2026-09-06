#import <Foundation/Foundation.h>
#import <AppKit/AppKit.h>
#include <dlfcn.h>
// 20260905-actinfo.m — 试 macOS 14 「合作式激活」那一族私有调用
//
//   actinfo whoami                                  列出解析到的符号
//   actinfo prevent <pid> <seconds> [opts]          SLSSetFrontProcessWithInfo(psn(pid),0,opts,
//                                                     {firstActivationPreventionDuration: seconds})
//   actinfo preventbid <pid> <bundleid> <seconds>   同上，再带 targetBundleID
//   actinfo donate <pid> <opts>                     SLSDonateActivationToken(psn(pid), opts, nil)
//   actinfo levels <pid> <a> <b>                    SLSSetWindowLevelsForActivation(cid, a, b)…探签名
//
// 签名来自 lldb 反汇编 SkyLight（2026-09-05）：
//   SLSSetFrontProcessWithInfo(ProcessSerialNumber*, uint32_t wid, uint32_t options, CFDictionaryRef info)
//     info==NULL 时尾调 _SLPSSetFrontProcessWithOptions；非空走 CGSPropertyListPerformWithSerializedBytes RPC
//   SLSDonateActivationToken(ProcessSerialNumber*, uint32_t options, CFDictionaryRef info)
//   options 位（从 os_log 格式串反推）：0x100 allWindows / 0x200 causedByUser / 0x400 noWindows / 0x800 dontUnhide
typedef struct { uint32_t hi, lo; } PSN;
static void *sky, *selfh;
static OSStatus (*pidToPsn)(pid_t, PSN*);
static OSStatus (*setFrontInfo)(PSN*, uint32_t, uint32_t, CFDictionaryRef);
static OSStatus (*donate)(PSN*, uint32_t, CFDictionaryRef);
static int (*mainConn)(void);

static NSString *K(const char *n){ void *p = dlsym(sky, n); return p ? (__bridge NSString *)(*(CFStringRef*)p) : nil; }

int main(int argc, char **argv){ @autoreleasepool {
  sky = dlopen("/System/Library/PrivateFrameworks/SkyLight.framework/SkyLight", RTLD_NOW);
  selfh = dlopen(NULL, RTLD_NOW);
  pidToPsn = dlsym(selfh, "GetProcessForPID");
  setFrontInfo = dlsym(sky, "SLSSetFrontProcessWithInfo");
  donate = dlsym(sky, "SLSDonateActivationToken");
  mainConn = dlsym(sky, "SLSMainConnectionID");
  const char *cmd = argc > 1 ? argv[1] : "whoami";

  if (!strcmp(cmd, "whoami")) {
    printf("SLSSetFrontProcessWithInfo=%p SLSDonateActivationToken=%p SLSSetWindowLevelsForActivation=%p\n",
      (void*)setFrontInfo, (void*)donate, dlsym(sky,"SLSSetWindowLevelsForActivation"));
    const char *keys[] = {"kSLSSetFrontProcessFirstActivationPreventionDuration","kSLSSetFrontProcessActivationTokenTargetBundleID",
      "kSLSSetFrontProcessIgnoringOtherApps","kSLSSetFrontProcessRequestorPidKey","kSLSSetFrontProcessValidatedKey",
      "kSLSSetFrontProcessActivationCountKey","kSLSSetFrontProcessApplicationHasVisibleWindows",
      "kSLSSetFrontProcessLatestActivationTimestampKey","kSLSSetFrontProcessRequestTimestampKey","kSLSSetFrontProcessEventSeedKey", NULL};
    for (int i = 0; keys[i]; i++) printf("  %-55s = %s\n", keys[i], K(keys[i]).UTF8String ?: "MISSING");
    return 0;
  }
  if (!strcmp(cmd, "prevent") || !strcmp(cmd, "preventbid")) {
    pid_t pid = atoi(argv[2]);
    int a = 3; NSString *bid = nil;
    if (!strcmp(cmd, "preventbid")) { bid = @(argv[3]); a = 4; }
    double secs = atof(argv[a]);
    uint32_t opts = (argc > a+1) ? (uint32_t)strtoul(argv[a+1], 0, 0) : 0x200;
    PSN psn = {0,0}; OSStatus e0 = pidToPsn(pid, &psn);
    NSMutableDictionary *info = [NSMutableDictionary new];
    info[K("kSLSSetFrontProcessFirstActivationPreventionDuration")] = @(secs);
    if (bid) info[K("kSLSSetFrontProcessActivationTokenTargetBundleID")] = bid;
    OSStatus e = setFrontInfo(&psn, 0, opts, (__bridge CFDictionaryRef)info);
    printf("GetProcessForPID(%d)=%d psn=%u-%u  SLSSetFrontProcessWithInfo(opts=0x%x, %s)=%d\n",
      pid, (int)e0, psn.hi, psn.lo, opts, info.description.UTF8String, (int)e);
    return 0;
  }
  if (!strcmp(cmd, "donate")) {
    pid_t pid = atoi(argv[2]);
    uint32_t opts = (argc > 3) ? (uint32_t)strtoul(argv[3], 0, 0) : 0;
    PSN psn = {0,0}; pidToPsn(pid, &psn);
    OSStatus e = donate(&psn, opts, NULL);
    printf("SLSDonateActivationToken(psn=%u-%u,opts=0x%x,nil)=%d\n", psn.hi, psn.lo, opts, (int)e);
    return 0;
  }
  if (!strcmp(cmd, "levels")) {
    OSStatus (*lv)(int, int, int) = dlsym(sky, "SLSSetWindowLevelsForActivation");
    int a = atoi(argv[2]), b = atoi(argv[3]);
    printf("SLSSetWindowLevelsForActivation(cid=%d,%d,%d)=%d\n", mainConn(), a, b, (int)lv(mainConn(), a, b));
    return 0;
  }
  printf("unknown %s\n", cmd); return 2;
}}
