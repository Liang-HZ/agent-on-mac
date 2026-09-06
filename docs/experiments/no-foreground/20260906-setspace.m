#import <Foundation/Foundation.h>
#import <dlfcn.h>
// 20260906-setspace.m — setspace <spaceId>：把主显示器的当前 Space 切回去。
//
// 为什么需要它：让一扇窗口**重新进原生全屏**（`desktop_ax {op:"set", attribute:"AXFullScreen",
// value:true}`）会把它那个 Space 变成当前的——量完之后不切回来，用户的屏幕上就停着别人的
// 全屏窗口。反过来也一样：窗口停在一个**非当前**的全屏 Space 上时，`AXFullScreen = false`
// 直接以 -25205（`settable:false`）失败，得先切过去。
//
// 判据用 SkyLight 自己的 `Current Space`（同目录 `spaces.m` 打印），不是窗口的 onscreen 标志
// ——后者在切回去之后仍会有一拍报着 onscreen。
//
// 编译：clang -fobjc-arc -framework Foundation -o /tmp/setspace docs/experiments/no-foreground/20260906-setspace.m
int main(int argc,char**argv){ @autoreleasepool{
 void*h=dlopen("/System/Library/PrivateFrameworks/SkyLight.framework/SkyLight",RTLD_NOW);
 int (*mainc)(void)=dlsym(h,"SLSMainConnectionID"); int cid=mainc();
 CFArrayRef (*displays)(int)=dlsym(h,"SLSCopyManagedDisplaySpaces");
 void (*setcur)(int,CFStringRef,uint64_t)=dlsym(h,"SLSManagedDisplaySetCurrentSpace");
 printf("SLSManagedDisplaySetCurrentSpace=%p\n",(void*)setcur);
 if(argc<2||!setcur) return 1;
 uint64_t sp=strtoull(argv[1],0,10);
 NSArray*d=CFBridgingRelease(displays(cid));
 NSString*uuid=d.firstObject[@"Display Identifier"];
 printf("display %s -> space %llu\n",[uuid UTF8String],sp);
 setcur(cid,(__bridge CFStringRef)uuid,sp);
 usleep(600000);
 d=CFBridgingRelease(displays(cid));
 printf("now current=%s\n",[[d.firstObject[@"Current Space"][@"id64"] description] UTF8String]);
}}
