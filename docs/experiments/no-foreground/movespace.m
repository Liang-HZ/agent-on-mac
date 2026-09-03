#import <Foundation/Foundation.h>
#import <dlfcn.h>
// movespace <wid> <spaceId>   — try SLSMoveWindowsToManagedSpace cross-process
int main(int argc,char**argv){ @autoreleasepool{
 void*h=dlopen("/System/Library/PrivateFrameworks/SkyLight.framework/SkyLight",RTLD_NOW);
 int (*mainc)(void)=dlsym(h,"SLSMainConnectionID"); int cid=mainc();
 void (*mv)(int,CFArrayRef,uint64_t)=dlsym(h,"SLSMoveWindowsToManagedSpace");
 CFArrayRef (*forwins)(int,int,CFArrayRef)=dlsym(h,"SLSCopySpacesForWindows");
 CFArrayRef (*displays)(int)=dlsym(h,"SLSCopyManagedDisplaySpaces");
 NSArray*d=CFBridgingRelease(displays(cid)); for(NSDictionary*x in d) printf("display %s current space %s\n",[x[@"Display Identifier"] UTF8String],[[x[@"Current Space"][@"id64"] description] UTF8String]);
 if(argc<3) return 0;
 int wid=atoi(argv[1]); uint64_t sp=strtoull(argv[2],0,10);
 NSArray*before=CFBridgingRelease(forwins(cid,0x7,(__bridge CFArrayRef)@[@(wid)]));
 mv(cid,(__bridge CFArrayRef)@[@(wid)],sp);
 usleep(300000);
 NSArray*after=CFBridgingRelease(forwins(cid,0x7,(__bridge CFArrayRef)@[@(wid)]));
 printf("window %d spaces before %s after %s\n",wid,[[before componentsJoinedByString:@","] UTF8String],[[after componentsJoinedByString:@","] UTF8String]);
}}
