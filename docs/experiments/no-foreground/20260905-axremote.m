// 20260905-axremote.m —— 私有 AX 符号 _AXObserverAddNotificationAndCheckRemote 能不能用
//
// 由来：cua 的博客说这个私有入口能让「被遮挡的 Electron 窗口」不再短路 AX 更新
// （见 docs/PRIOR-ART-VENDORS.md）。docs/TODO.md 第 3 条要的就是先量它在不在、能不能调，
// 再谈值不值得用。纯实验代码，不进产品。
//
//   clang -framework ApplicationServices -o /tmp/axremote docs/experiments/no-foreground/20260905-axremote.m
//   /tmp/axremote
//
// 本机（macOS 14.5，arm64）跑出来的结论写在 docs/TODO.md 第 3 条：
//   · 名字在 dyld 共享缓存里**存在**（strings 能捞到 __AXObserverAddNotificationAndCheckRemote
//     和它的 _block_invoke，还有配对的 Remove），
//   · 但它**没有被导出**：把 HIServices / AppKit / libAccessibility / Accessibility /
//     AccessibilityUtilities / AccessibilitySupport / SkyLight / Carbon 逐个 dlopen 之后
//     dlsym 全部返回 NULL，RTLD_DEFAULT 也没有。
//   也就是说这条路在这个系统版本上从普通进程根本调不到，不是「调了没效果」。

#include <ApplicationServices/ApplicationServices.h>
#include <dlfcn.h>
#include <stdio.h>

static const char *kLibs[] = {
    "/System/Library/Frameworks/ApplicationServices.framework/Versions/A/Frameworks/"
    "HIServices.framework/Versions/A/HIServices",
    "/System/Library/Frameworks/AppKit.framework/AppKit",
    "/usr/lib/libAccessibility.dylib",
    "/System/Library/Frameworks/Accessibility.framework/Accessibility",
    "/System/Library/PrivateFrameworks/AccessibilityUtilities.framework/AccessibilityUtilities",
    "/System/Library/PrivateFrameworks/AccessibilitySupport.framework/AccessibilitySupport",
    "/System/Library/PrivateFrameworks/SkyLight.framework/SkyLight",
    "/System/Library/Frameworks/Carbon.framework/Carbon",
    NULL};

// 两种写法都试：C 名字，和带一个下划线的（有些库里就是这么导出的）。
static const char *kNames[] = {"AXObserverAddNotificationAndCheckRemote",
                               "_AXObserverAddNotificationAndCheckRemote",
                               "AXObserverRemoveNotificationAndCheckRemote",
                               "_AXObserverRemoveNotificationAndCheckRemote", NULL};

int main(void) {
  int found = 0;
  for (int i = 0; kLibs[i]; i++) {
    void *h = dlopen(kLibs[i], RTLD_LAZY);
    if (!h) {
      printf("dlopen failed: %s (%s)\n", kLibs[i], dlerror());
      continue;
    }
    for (int j = 0; kNames[j]; j++) {
      void *p = dlsym(h, kNames[j]);
      if (p) {
        printf("FOUND %s in %s -> %p\n", kNames[j], kLibs[i], p);
        found++;
      }
    }
  }
  for (int j = 0; kNames[j]; j++) {
    if (dlsym(RTLD_DEFAULT, kNames[j])) {
      printf("FOUND %s via RTLD_DEFAULT\n", kNames[j]);
      found++;
    }
  }
  // 对照：公开的那两个必须找得到，否则说明这段探测本身写坏了，而不是符号不在。
  printf("control AXObserverAddNotification: %s\n",
         dlsym(RTLD_DEFAULT, "AXObserverAddNotification") ? "FOUND" : "MISSING (probe is broken)");
  printf("control AXUIElementGetPid:         %s\n",
         dlsym(RTLD_DEFAULT, "AXUIElementGetPid") ? "FOUND" : "MISSING (probe is broken)");
  printf("\n%d private entry point(s) reachable by dlsym\n", found);
  if (found == 0) {
    printf("=> the name is in the shared cache (strings finds __AXObserverAddNotificationAndCheckRemote)\n"
           "   but it is a local symbol, not an exported one: there is nothing to call from here.\n");
  }
  return 0;
}
