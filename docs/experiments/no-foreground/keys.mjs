const op=process.argv[2];
const l=await (await fetch("http://127.0.0.1:9555/json")).json();const p=l.find(t=>t.type==="page");const ws=new WebSocket(p.webSocketDebuggerUrl);await new Promise(r=>ws.onopen=r);let id=0,pend={};ws.onmessage=e=>{const m=JSON.parse(e.data);if(m.id&&pend[m.id]){pend[m.id](m);delete pend[m.id]}};
const send=(method,params={})=>new Promise(r=>{const i=++id;pend[i]=r;ws.send(JSON.stringify({id:i,method,params}))});
const ev=async x=>JSON.stringify((await send("Runtime.evaluate",{expression:x,returnByValue:true})).result?.result?.value);
if(op==="arm") console.log("armed:",await ev("(window.__keys=[],document.addEventListener('keydown',e=>__keys.push(e.key),true),1)"));
else console.log("keys seen by Obsidian:",await ev("JSON.stringify(window.__keys)"));
ws.close();process.exit(0)
