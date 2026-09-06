#import <Foundation/Foundation.h>
#import <AppKit/AppKit.h>
#include <dlfcn.h>
#include <signal.h>
// 20260905-permfront.m — LaunchServices 的「允许上前台的应用名单」（permittedFrontASNs）
//
// 来路：WindowServer 侧 SkyLight`isProcessEligibleForSetFront 会调
//   isProcessInPermittedFrontApplications(CPSProcessRec*)
//     -> _LSCopyMetaApplicationInformationItem(session, kLSPermittedFrontASNsArrayKey)
//     -> 数组非空且不含本进程的 ASN  => 拒绝这次 SetFrontProcess
// 拒绝时 WindowServer 打：
//   "CPS: Denying <app> the right to be in front because it is not in the list of permittedFrontASNs"
// 数组为空或该 item 不存在 => 不限制（反汇编里 CFArrayGetCount==0 直接返回 permitted）。
//
// 签名（lldb 反汇编 LaunchServices，2026-09-05）：
//   OSStatus _LSSetMetaApplicationInformationItem(LSSessionID session, CFStringRef key, CFTypeRef value)
//   CFTypeRef _LSCopyMetaApplicationInformationItem(LSSessionID session, CFStringRef key)
//   LSASNRef _LSASNCreateWithPid(CFAllocatorRef, pid_t)
//   LSSessionID: -2 = kLSDefaultSessionID（当前会话）
//
// 用法：
//   permfront list                       读当前名单
//   permfront clear                      写空数组（= 解除限制）
//   permfront has <pid>                  这个 pid 此刻在不在名单里（count=-1 表示名单不存在）
//   permfront allow <pid...> <seconds>   名单 = 这些 pid，持续 seconds 秒后自动清空
//   permfront block <targetPid> <seconds>  名单 = 当前所有 regular 应用 + 自己 − targetPid
//
// 安全：seconds 上限 20；SIGINT/SIGTERM/SIGHUP/atexit 都会清空；父进程消失（getppid()==1）
// 也清空退出。名单是**会话级**的，写坏了用户会切不了应用，所以这几道都必须在。
typedef const void *LSASNRef;
static OSStatus (*setItem)(int, CFStringRef, CFTypeRef);
static CFTypeRef (*copyItem)(int, CFStringRef);
static LSASNRef (*asnForPid)(CFAllocatorRef, pid_t);
static CFStringRef kPermitted, kAdd, kRemove;
static const int kSession = -2;

static void restore(void) {
  if (setItem && kPermitted) {
    OSStatus e = setItem(kSession, kPermitted, (__bridge CFArrayRef)@[]);
    fprintf(stderr, "[permfront] restore -> %d\n", (int)e);
  }
}
static void onsig(int s) { restore(); _exit(128 + s); }

int main(int argc, char **argv) { @autoreleasepool {
  void *ls = dlopen("/System/Library/Frameworks/CoreServices.framework/CoreServices", RTLD_NOW);
  setItem   = dlsym(ls, "_LSSetMetaApplicationInformationItem");
  copyItem  = dlsym(ls, "_LSCopyMetaApplicationInformationItem");
  asnForPid = dlsym(ls, "_LSASNCreateWithPid");
  void *kp = dlsym(ls, "_kLSPermittedFrontASNsArrayKey");
  void *ka = dlsym(ls, "_kLSAddToPermittedFrontASNsArrayKey");
  void *kr = dlsym(ls, "_kLSRemoveFromPermittedFrontASNsArrayKey");
  kPermitted = kp ? *(CFStringRef *)kp : NULL;
  kAdd = ka ? *(CFStringRef *)ka : NULL;
  kRemove = kr ? *(CFStringRef *)kr : NULL;
  printf("symbols set=%p copy=%p asn=%p key=%s add=%s remove=%s\n", (void*)setItem, (void*)copyItem,
    (void*)asnForPid, kPermitted ? [(__bridge NSString*)kPermitted UTF8String] : "MISSING",
    kAdd ? [(__bridge NSString*)kAdd UTF8String] : "-", kRemove ? [(__bridge NSString*)kRemove UTF8String] : "-");
  if (!setItem || !copyItem || !asnForPid || !kPermitted) return 2;
  const char *cmd = argc > 1 ? argv[1] : "list";

  if (!strcmp(cmd, "list")) {
    CFTypeRef v = copyItem(kSession, kPermitted);
    printf("permittedFrontASNs = %s\n", v ? [[(__bridge id)v description] UTF8String] : "(absent)");
    if (v) CFRelease(v);
    return 0;
  }
  if (!strcmp(cmd, "clear")) { restore(); return 0; }
  if (!strcmp(cmd, "has")) {
    // has <pid> —— 这个 pid 此刻在不在名单里。给验收套件用：闸门立着的时候
    // 「用户当前前台应用还上得了前台吗」只能这么问，不能真去 activate 他的应用。
    // 打印 count 和 in（1/0）。名单不存在 = 不限制 = 谁都在里面（in=1, count=-1）。
    CFTypeRef v = copyItem(kSession, kPermitted);
    long n = v ? CFArrayGetCount(v) : -1;
    int in = 1;
    if (v && n > 0) {
      LSASNRef a = asnForPid(kCFAllocatorDefault, atoi(argv[2]));
      in = a && CFArrayContainsValue((CFArrayRef)v, CFRangeMake(0, n), a);
      if (a) CFRelease(a);
    }
    printf("count=%ld pid=%s in=%d\n", n, argv[2], in);
    if (v) CFRelease(v);
    return 0;
  }
  if (!strcmp(cmd, "hasmany")) {
    // hasmany <pid...> —— 一次读、多个答案。收敛窗口那种毫秒级的轮询里，一次一个 pid
    // 就得起三个进程（每个 20–30ms），量出来的"收敛用了多久"里一大半是仪器自己。
    CFTypeRef v = copyItem(kSession, kPermitted);
    long n = v ? CFArrayGetCount(v) : -1;
    printf("count=%ld", n);
    for (int i = 2; i < argc; i++) {
      int in = 1;
      if (v && n > 0) {
        LSASNRef a = asnForPid(kCFAllocatorDefault, atoi(argv[i]));
        in = a && CFArrayContainsValue((CFArrayRef)v, CFRangeMake(0, n), a);
        if (a) CFRelease(a);
      }
      printf(" %s=%d", argv[i], in);
    }
    printf("\n");
    if (v) CFRelease(v);
    return 0;
  }
  if (!strcmp(cmd, "add") || !strcmp(cmd, "remove")) {
    // 增量改名单：kLSAddToPermittedFrontASNsArrayKey / kLSRemoveFromPermittedFrontASNsArrayKey
    // （不注册 atexit——这两条是配合另一个进程持有的闸门用的）
    CFStringRef k = !strcmp(cmd, "add") ? kAdd : kRemove;
    if (!k) { printf("key missing\n"); return 2; }
    LSASNRef a = asnForPid(kCFAllocatorDefault, atoi(argv[2]));
    if (!a) { printf("no asn for pid %s\n", argv[2]); return 2; }
    uint64_t t0 = clock_gettime_nsec_np(CLOCK_MONOTONIC);
    OSStatus e = setItem(kSession, k, (__bridge CFArrayRef)@[(__bridge_transfer id)a]);
    uint64_t t1 = clock_gettime_nsec_np(CLOCK_MONOTONIC);
    CFTypeRef back = copyItem(kSession, kPermitted);
    printf("%s pid %s -> %d in %.2f ms; list count now %ld\n", cmd, argv[2], (int)e, (t1-t0)/1e6,
           back ? CFArrayGetCount(back) : -1);
    if (back) CFRelease(back);
    return 0;
  }
  if (!strcmp(cmd, "bench")) {   // 量「立闸 / 撤闸」这一次 LS 调用要多久
    int n = argc > 2 ? atoi(argv[2]) : 10;
    NSMutableArray *list = [NSMutableArray new];
    for (NSRunningApplication *r in NSWorkspace.sharedWorkspace.runningApplications) {
      if (r.activationPolicy == NSApplicationActivationPolicyProhibited) continue;
      LSASNRef a = asnForPid(kCFAllocatorDefault, r.processIdentifier);
      if (a) [list addObject:(__bridge_transfer id)a];
    }
    for (int i = 0; i < n; i++) {
      uint64_t t0 = clock_gettime_nsec_np(CLOCK_MONOTONIC);
      setItem(kSession, kPermitted, (__bridge CFArrayRef)list);
      uint64_t t1 = clock_gettime_nsec_np(CLOCK_MONOTONIC);
      setItem(kSession, kPermitted, (__bridge CFArrayRef)@[]);
      uint64_t t2 = clock_gettime_nsec_np(CLOCK_MONOTONIC);
      printf("  set(%lu asns)=%.2f ms  clear=%.2f ms\n", (unsigned long)list.count, (t1-t0)/1e6, (t2-t1)/1e6);
    }
    return 0;
  }

  NSMutableArray *asns = [NSMutableArray new];
  double secs = 0;
  if (!strcmp(cmd, "allow")) {
    for (int i = 2; i < argc - 1; i++) {
      LSASNRef a = asnForPid(kCFAllocatorDefault, atoi(argv[i]));
      printf("  asn(pid %s) = %p\n", argv[i], (void*)a);
      if (a) [asns addObject:(__bridge_transfer id)a];
    }
    secs = atof(argv[argc-1]);
  } else if (!strcmp(cmd, "block")) {
    pid_t target = atoi(argv[2]); secs = atof(argv[3]);
    for (NSRunningApplication *r in NSWorkspace.sharedWorkspace.runningApplications) {
      if (r.processIdentifier == target) continue;
      if (r.activationPolicy == NSApplicationActivationPolicyProhibited) continue;
      LSASNRef a = asnForPid(kCFAllocatorDefault, r.processIdentifier);
      if (a) [asns addObject:(__bridge_transfer id)a];
    }
    LSASNRef me = asnForPid(kCFAllocatorDefault, getpid());
    if (me) [asns addObject:(__bridge_transfer id)me];
    printf("  blocking pid %d; permitting %lu others\n", target, (unsigned long)asns.count);
  } else { printf("unknown %s\n", cmd); return 2; }

  if (secs > 60) secs = 60;
  atexit(restore);
  signal(SIGINT, onsig); signal(SIGTERM, onsig); signal(SIGHUP, onsig);
  OSStatus e = setItem(kSession, kPermitted, (__bridge CFArrayRef)asns);
  printf("set permittedFrontASNs (%lu entries) -> %d\n", (unsigned long)asns.count, (int)e);
  CFTypeRef back = copyItem(kSession, kPermitted);
  printf("readback count = %ld\n", back ? CFArrayGetCount(back) : -1);
  if (back) CFRelease(back);
  fflush(stdout);
  double t = 0;
  while (t < secs) { usleep(100000); t += 0.1; if (getppid() == 1) { printf("parent gone\n"); break; } }
  return 0;   // atexit -> restore
}}
