#import <Foundation/Foundation.h>
#import <CoreGraphics/CoreGraphics.h>
#import <objc/runtime.h>
// Probe private CGVirtualDisplay classes
int main(){ @autoreleasepool{
  for (NSString *n in @[@"CGVirtualDisplayDescriptor",@"CGVirtualDisplaySettings",@"CGVirtualDisplayMode",@"CGVirtualDisplay"]) {
    Class c = NSClassFromString(n); printf("%s: %s\n", n.UTF8String, c?"present":"MISSING");
    if(c){ unsigned int cnt; Method *m=class_copyMethodList(c,&cnt); for(unsigned i=0;i<cnt;i++) printf("   %s\n", sel_getName(method_getName(m[i]))); free(m);}
  }
  uint32_t n=0; CGGetActiveDisplayList(0,NULL,&n); printf("active displays now: %u\n", n);
}}
