#import <Foundation/Foundation.h>
#import <dlfcn.h>
int main(int argc,char**argv){ @autoreleasepool{
 void*h=dlopen("/System/Library/PrivateFrameworks/SkyLight.framework/SkyLight",RTLD_NOW);
 int (*mainc)(void)=dlsym(h,"SLSMainConnectionID"); int cid=mainc();
 CFArrayRef (*displays)(int)=dlsym(h,"SLSCopyManagedDisplaySpaces");
 uint64_t (*active)(int)=dlsym(h,"SLSGetActiveSpace");
 CFArrayRef (*forwins)(int,int,CFArrayRef)=dlsym(h,"SLSCopySpacesForWindows");
 NSArray*d=CFBridgingRelease(displays(cid)); for(NSDictionary*x in d){ NSMutableArray*ids=[NSMutableArray new]; for(NSDictionary*s in x[@"Spaces"]) [ids addObject:[NSString stringWithFormat:@"%@(type %@)",s[@"id64"],s[@"type"]]]; printf("display %s spaces: %s current=%s\n",[x[@"Display Identifier"] UTF8String],[[ids componentsJoinedByString:@" "] UTF8String],[[x[@"Current Space"][@"id64"] description] UTF8String]); }
 printf("active space %llu\n", active(cid));
 for(int i=1;i<argc;i++){ NSArray*r=CFBridgingRelease(forwins(cid,0x7,(__bridge CFArrayRef)@[@(atoi(argv[i]))])); printf("window %s -> spaces %s\n",argv[i],[[r description] UTF8String]); }
}}
