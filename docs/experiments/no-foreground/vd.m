#import <Foundation/Foundation.h>
#import <CoreGraphics/CoreGraphics.h>
#import <ApplicationServices/ApplicationServices.h>
@interface CGVirtualDisplayDescriptor : NSObject
@property(nonatomic,copy) NSString *name; @property(nonatomic) uint32_t vendorID, productID, serialNum, maxPixelsWide, maxPixelsHigh;
@property(nonatomic) CGSize sizeInMillimeters; @property(nonatomic) CGPoint redPrimary, greenPrimary, bluePrimary, whitePoint;
@property(nonatomic,strong) dispatch_queue_t queue; @property(nonatomic,copy) void (^terminationHandler)(id, id);
@end
@interface CGVirtualDisplayMode : NSObject
- (instancetype)initWithWidth:(uint32_t)w height:(uint32_t)h refreshRate:(double)r;
@end
@interface CGVirtualDisplaySettings : NSObject
@property(nonatomic) BOOL hiDPI; @property(nonatomic,copy) NSArray *modes;
@end
@interface CGVirtualDisplay : NSObject
- (instancetype)initWithDescriptor:(CGVirtualDisplayDescriptor *)d; - (BOOL)applySettings:(CGVirtualDisplaySettings *)s; @property(readonly) CGDirectDisplayID displayID;
@end
static void listDisplays(const char *tag){ uint32_t n=0; CGDirectDisplayID ids[8]; CGGetActiveDisplayList(8,ids,&n); printf("[%s] active displays=%u:", tag, n); for(uint32_t i=0;i<n;i++){CGRect b=CGDisplayBounds(ids[i]); printf(" %u@(%.0f,%.0f %.0fx%.0f)%s", ids[i], b.origin.x,b.origin.y,b.size.width,b.size.height, CGDisplayIsMain(ids[i])?"main":"");} printf("\n"); }
int main(int argc,char**argv){ @autoreleasepool{
  int hold = argc>1?atoi(argv[1]):8; pid_t movePid = argc>2?atoi(argv[2]):0;
  listDisplays("before");
  CGVirtualDisplayDescriptor *d=[CGVirtualDisplayDescriptor new]; d.name=@"agent-on-mac stage"; d.vendorID=0x1234; d.productID=0x5678; d.serialNum=1;
  d.maxPixelsWide=1920; d.maxPixelsHigh=1080; d.sizeInMillimeters=CGSizeMake(500,281); d.queue=dispatch_get_main_queue();
  d.redPrimary=CGPointMake(0.64,0.33); d.greenPrimary=CGPointMake(0.30,0.60); d.bluePrimary=CGPointMake(0.15,0.06); d.whitePoint=CGPointMake(0.3127,0.3290);
  d.terminationHandler=^(id a,id b){ printf("terminated\n"); };
  CGVirtualDisplay *vd=[[CGVirtualDisplay alloc] initWithDescriptor:d];
  CGVirtualDisplaySettings *s=[CGVirtualDisplaySettings new]; s.hiDPI=NO; s.modes=@[[[CGVirtualDisplayMode alloc] initWithWidth:1920 height:1080 refreshRate:60]];
  BOOL ok=[vd applySettings:s]; printf("applySettings=%d displayID=%u\n", ok, vd.displayID);
  [[NSRunLoop mainRunLoop] runUntilDate:[NSDate dateWithTimeIntervalSinceNow:2]];
  listDisplays("after");
  CGRect vb = CGDisplayBounds(vd.displayID); printf("virtual bounds (%.0f,%.0f %.0fx%.0f)\n", vb.origin.x,vb.origin.y,vb.size.width,vb.size.height);
  if(movePid){ AXUIElementRef app=AXUIElementCreateApplication(movePid); CFArrayRef wins=NULL; AXUIElementCopyAttributeValue(app,kAXWindowsAttribute,(CFTypeRef*)&wins);
    printf("AX windows of %d: %ld\n", movePid, wins?CFArrayGetCount(wins):-1);
    if(wins&&CFArrayGetCount(wins)){ AXUIElementRef w=(AXUIElementRef)CFArrayGetValueAtIndex(wins,0); CGPoint p=CGPointMake(vb.origin.x+50,vb.origin.y+50); AXValueRef pv=AXValueCreate(kAXValueTypeCGPoint,&p);
      AXError e=AXUIElementSetAttributeValue(w,kAXPositionAttribute,pv); printf("AX move -> %d\n",e);
      [[NSRunLoop mainRunLoop] runUntilDate:[NSDate dateWithTimeIntervalSinceNow:1]];
      CFTypeRef np=NULL; AXUIElementCopyAttributeValue(w,kAXPositionAttribute,&np); CGPoint q; AXValueGetValue((AXValueRef)np,kAXValueTypeCGPoint,&q); printf("now at (%.0f,%.0f)\n",q.x,q.y);
      CGImageRef img = CGDisplayCreateImage(vd.displayID); printf("capture virtual display: %s %zux%zu\n", img?"ok":"nil", img?CGImageGetWidth(img):0, img?CGImageGetHeight(img):0);
      // move back
      CGPoint back=CGPointMake(488,112); AXValueRef bv=AXValueCreate(kAXValueTypeCGPoint,&back); AXUIElementSetAttributeValue(w,kAXPositionAttribute,bv);
    }}
  [[NSRunLoop mainRunLoop] runUntilDate:[NSDate dateWithTimeIntervalSinceNow:hold]];
  vd=nil; [[NSRunLoop mainRunLoop] runUntilDate:[NSDate dateWithTimeIntervalSinceNow:1]]; listDisplays("released");
}}
