#include <ApplicationServices/ApplicationServices.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
int main(int argc,char**argv){
  ProcessSerialNumber psn; OSStatus e=GetProcessForPID(atoi(argv[1]),&psn);
  printf("GetProcessForPID=%d\n",(int)e);
  ProcessApplicationTransformState t = !strcmp(argv[2],"bg")?kProcessTransformToBackgroundApplication: !strcmp(argv[2],"ui")?kProcessTransformToUIElementApplication:kProcessTransformToForegroundApplication;
  e=TransformProcessType(&psn,t); printf("TransformProcessType(%s)=%d\n",argv[2],(int)e); return 0;}
