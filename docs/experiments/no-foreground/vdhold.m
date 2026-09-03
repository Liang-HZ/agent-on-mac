#import <Foundation/Foundation.h>
#import <CoreGraphics/CoreGraphics.h>
#import <ImageIO/ImageIO.h>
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
int main(int argc,char**argv){ @autoreleasepool{
  int hold = atoi(argv[1]);
  CGVirtualDisplayDescriptor *d=[CGVirtualDisplayDescriptor new]; d.name=@"agent-on-mac stage"; d.vendorID=0x1234; d.productID=0x5678; d.serialNum=1;
  d.maxPixelsWide=1920; d.maxPixelsHigh=1080; d.sizeInMillimeters=CGSizeMake(500,281); d.queue=dispatch_get_main_queue();
  d.redPrimary=CGPointMake(0.64,0.33); d.greenPrimary=CGPointMake(0.30,0.60); d.bluePrimary=CGPointMake(0.15,0.06); d.whitePoint=CGPointMake(0.3127,0.3290);
  CGVirtualDisplay *vd=[[CGVirtualDisplay alloc] initWithDescriptor:d];
  CGVirtualDisplaySettings *s=[CGVirtualDisplaySettings new]; s.hiDPI=NO; s.modes=@[[[CGVirtualDisplayMode alloc] initWithWidth:1920 height:1080 refreshRate:60]];
  [vd applySettings:s]; [[NSRunLoop mainRunLoop] runUntilDate:[NSDate dateWithTimeIntervalSinceNow:1.5]];
  CGRect b=CGDisplayBounds(vd.displayID); printf("display %u bounds %.0f,%.0f %.0fx%.0f\n", vd.displayID, b.origin.x,b.origin.y,b.size.width,b.size.height); fflush(stdout);
  NSDate *end=[NSDate dateWithTimeIntervalSinceNow:hold];
  while ([end timeIntervalSinceNow] > 0) { [[NSRunLoop mainRunLoop] runUntilDate:[NSDate dateWithTimeIntervalSinceNow:1]];
    CGImageRef img=CGDisplayCreateImage(vd.displayID); if(img){ CFURLRef u=(__bridge CFURLRef)[NSURL fileURLWithPath:@"stage.png"]; CGImageDestinationRef dst=CGImageDestinationCreateWithURL(u,(__bridge CFStringRef)@"public.png",1,NULL); CGImageDestinationAddImage(dst,img,NULL); CGImageDestinationFinalize(dst); CFRelease(dst); CGImageRelease(img);} }
}}
