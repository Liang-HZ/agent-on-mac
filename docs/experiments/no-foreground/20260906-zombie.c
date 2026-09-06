#include <libproc.h>
#include <sys/proc_info.h>
#include <stdio.h>
#include <unistd.h>
#include <signal.h>
#include <sys/wait.h>
#include <errno.h>
int main(){
  pid_t p = fork();
  if(p==0) _exit(0);
  usleep(200000);
  struct proc_bsdshortinfo si; 
  int n = proc_pidinfo(p, PROC_PIDT_SHORTBSDINFO, 0, &si, sizeof si);
  printf("n=%d (want %zu) errno=%d status=%u flags=0x%x kill0=%d\n", n, sizeof si, errno, n>0?si.pbsi_status:0, n>0?si.pbsi_flags:0, kill(p,0));
  struct proc_bsdinfo bi;
  int m = proc_pidinfo(p, PROC_PIDTBSDINFO, 0, &bi, sizeof bi);
  printf("bsdinfo m=%d status=%u flags=0x%x\n", m, m>0?bi.pbi_status:0, m>0?bi.pbi_flags:0);
  int st; waitpid(p,&st,0);
  return 0;
}
