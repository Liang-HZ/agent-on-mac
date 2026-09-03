#include <ApplicationServices/ApplicationServices.h>
#include <dlfcn.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
typedef int CGSConnectionID;
int main(int argc,char**argv){
  int pid=atoi(argv[1]); const char*fn=argv[2]; int flag=atoi(argv[3]);
  void*h=dlopen("/System/Library/PrivateFrameworks/SkyLight.framework/SkyLight",RTLD_NOW);
  CGSConnectionID (*mainc)(void)=dlsym(h,"SLSMainConnectionID");
  CGSConnectionID cid=mainc(); printf("cid=%d\n",cid);
  CGError (*fnp)(CGSConnectionID,uint32_t,int)=dlsym(h,fn);
  if(!fnp){printf("no symbol %s\n",fn);return 1;}
  CFArrayRef list=CGWindowListCopyWindowInfo(kCGWindowListOptionAll,kCGNullWindowID);
  for(CFIndex i=0;i<CFArrayGetCount(list);i++){
    CFDictionaryRef d=CFArrayGetValueAtIndex(list,i); int p=0,w=0,layer=0;
    CFNumberGetValue(CFDictionaryGetValue(d,kCGWindowOwnerPID),kCFNumberIntType,&p);
    if(p!=pid)continue;
    CFNumberGetValue(CFDictionaryGetValue(d,kCGWindowNumber),kCFNumberIntType,&w);
    CFNumberGetValue(CFDictionaryGetValue(d,kCGWindowLayer),kCFNumberIntType,&layer);
    if(layer!=0)continue;
    CGError e=fnp(cid,(uint32_t)w,flag); printf("%s(wid=%d,%d)=%d\n",fn,w,flag,(int)e);
  }
  return 0;}
