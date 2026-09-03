// minimal CDP client (node 22 has WebSocket)
const list = await (await fetch('http://127.0.0.1:9555/json')).json();
const page = list.find(t => t.type === 'page');
const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise(r => ws.onopen = r);
let id = 0; const pend = {};
ws.onmessage = e => { const m = JSON.parse(e.data); if (m.id && pend[m.id]) { pend[m.id](m); delete pend[m.id]; } };
const send = (method, params={}) => new Promise(r => { const i = ++id; pend[i] = r; ws.send(JSON.stringify({id:i, method, params})); });
const ev = async (expr) => (await send('Runtime.evaluate', {expression: expr, returnByValue: true, awaitPromise: true})).result?.result?.value;
console.log('vault files:', await ev('app.vault.getFiles().length'));
console.log('active file:', await ev('app.workspace.getActiveFile()?.path'));
// open command palette via DOM click on ribbon icon, then close
console.log('ribbon buttons:', await ev('[...document.querySelectorAll(".side-dock-ribbon-action")].map(e=>e.getAttribute("aria-label")).join(" | ")'));
await ev('document.querySelector(".side-dock-ribbon-action[aria-label*=\'命令\'], .side-dock-ribbon-action[aria-label*=\'command\' i]")?.click()');
await new Promise(r=>setTimeout(r,300));
console.log('modal open:', await ev('!!document.querySelector(".prompt")'));
// type into the palette via CDP Input
for (const ch of 'daily') await send('Input.dispatchKeyEvent', {type:'char', text: ch});
await new Promise(r=>setTimeout(r,300));
console.log('first suggestion:', await ev('document.querySelector(".suggestion-item")?.innerText'));
await send('Input.dispatchKeyEvent', {type:'keyDown', key:'Escape', code:'Escape', windowsVirtualKeyCode:27});
await send('Input.dispatchKeyEvent', {type:'keyUp', key:'Escape', code:'Escape', windowsVirtualKeyCode:27});
console.log('modal after esc:', await ev('!!document.querySelector(".prompt")'));
// screenshot of the page without screen recording
const shot = await send('Page.captureScreenshot', {format:'png'});
console.log('screenshot bytes:', Buffer.from(shot.result.data,'base64').length);
ws.close();
