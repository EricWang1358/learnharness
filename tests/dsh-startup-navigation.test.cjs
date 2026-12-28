"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const { EventEmitter } = require("node:events");
const { createHash } = require("node:crypto");
const nativePath = require("node:path");
const path = nativePath.win32;
const test = require("node:test");

const mainSource = fs.readFileSync(nativePath.join(__dirname, "..", "electron", "main.cjs"), "utf8");
const startupSource = fs.readFileSync(nativePath.join(__dirname, "..", "electron", "dsh-startup.cjs"), "utf8");
const denied=where=>()=>{throw Error("Not permitted in this synthetic startup replay: "+where);};
const nop=()=>{};
const resources="Q:\\fixture-only\\resources";
const profileRoot="Q:\\fixture-only\\profiles";
const serverRoot=path.join(resources,"server");
const fakeURL="http://127.0.0.1:49152";
const fakePage=fakeURL+"/chat/new";

async function run(mode, { lock = { held: false }, name = "learnharness-dsh", notes, hasData=false, argv=[], env={} } = {}) {
 const trace = [], lines = [], windows = [];
 const handlers = new Map(), claims=[];
 const simulateUpdater = mode === "aborted-replacement" || mode === "quick-veto";
 const quickUpdater = {offer:denied("release lookup"),prepare:denied("update download")};
 let navigationObservers = 0, fakeCreateCount = 0, pendingLoad, applicationMenu;
 const app=Object.assign(new EventEmitter(),{
  isPackaged:true, setAppUserModelId:nop,setName:nop,setPath:nop,
  getPath:key=>{assert.ok(["userData","appData","desktop"].includes(key),key);return profileRoot;},
  getVersion:()=>"0.0.0-fixture",whenReady:async()=>{},
  requestSingleInstanceLock(){if (lock.held) return false;lock.held=true;trace.push("lock");return true;},
  releaseSingleInstanceLock(){lock.held=false;trace.push("unlock");},
  quit(){trace.push("quit");app.emit("before-quit");},exit(n){trace.push("exit "+n);},
 });
 const child=Object.assign(new EventEmitter(),{
  exitCode:null,signalCode:null,connected:false,stdout:new EventEmitter(),stderr:new EventEmitter(),
  kill(){trace.push("child-cleanup");if(mode==="quit-with-cleanup-error")throw Error("synthetic child already closed");},
 });
 class FakeWindow extends EventEmitter{
  constructor(options){
   super();
   assert.equal(options.show,false);
   this.webContents=Object.assign(new EventEmitter(),{setWindowOpenHandler:nop,send:nop,getZoomFactor:()=>1});
   this.splash=options.webPreferences.javascript===false;
   if(this.splash){
    assert.equal(options.webPreferences.sandbox,true);
    assert.equal(options.webPreferences.contextIsolation,true);
    assert.equal(options.webPreferences.nodeIntegration,false);
    assert.equal(options.webPreferences.preload,undefined);
    trace.push("splash created");
    return;
   }
   if(options.webPreferences.additionalArguments?.includes("--lh-dsh-main-tray"))trace.push("tray bridge");
   windows.push(this);
   trace.push("window constructed hidden");
  }
  isDestroyed(){return Boolean(this.destroyed);}
  isMinimized(){return false;}
  focus(){trace.push(this.splash?"focus splash":"focus existing window");}
  show(){trace.push(this.splash?"show splash":"show successful paint");}
  setBackgroundColor(){}
  setTitleBarOverlay(){}
  destroy(){this.destroyed=true;trace.push("destroy splash");this.emit("closed");}
  loadURL(url){
   if(this.splash){
    assert.match(url,/^data:text\/html/);
    queueMicrotask(()=>{
     this.emit("ready-to-show");
     app.emit("second-instance");
     if(mode==="cancel-splash")this.destroy();
    });
    return Promise.resolve();
   }
   assert.equal(url,name!=="learnharness"?fakePage:fakeURL,"only the ordinary owned page");
   trace.push("initial navigation attempted");
   if(mode==="quit-during-load"||mode==="quit-with-cleanup-error"||mode==="close-during-load"||mode==="aborted-replacement") {
    pendingLoad=Promise.withResolvers();
    void pendingLoad.promise.catch(nop);
    return pendingLoad.promise;
   }
   if(mode==="load-failure"||mode==="aborted"){
    const error=Object.assign(Error("synthetic first-page navigation"),{code:mode==="aborted"?"ERR_ABORTED":"ERR_CONNECTION_REFUSED"});
    const promise=Promise.reject(error);
    // The documented Electron loadURL promise already has a no-op rejection handler.
    void promise.catch(()=>{});
    const then=promise.then.bind(promise);
    promise.then=(...callbacks)=>{navigationObservers++;return then(...callbacks);};
    queueMicrotask(()=>{trace.push("main-frame navigation rejected");this.webContents.emit("did-fail-load",{},mode==="aborted"?-3:-102,error.code,url,true);});
    return promise;
   }
   queueMicrotask(()=>{
    this.webContents.emit("did-finish-load");
    if(mode!=="mounted-first")this.emit("ready-to-show");
    electron.ipcMain.emit("lh:appearance",{sender:this.webContents,trusted:false},{});
    trace.push("React mount");
    electron.ipcMain.emit("lh:appearance",{sender:this.webContents,trusted:true},{});
    if(mode==="mounted-first")this.emit("ready-to-show");
   });
   return Promise.resolve();
  }
 }
 const electron={
  // Replay navigation without wall-clock delays; dsh-splash.test.cjs covers the motion clock.
  systemPreferences:{getAnimationSettings:()=>({prefersReducedMotion:true})},
  app,BrowserWindow:Object.assign(FakeWindow,{fromWebContents:sender=>windows.find(w=>w.webContents===sender)}),nativeTheme:{themeSource:"system"}, screen:{},
  dialog:{showErrorBox:(title,message)=>trace.push({dialog:title,message}),
   async showMessageBox(win,options){
    assert.equal(win,windows[0]);assert.equal(options.defaultId,options.cancelId);assert.equal(options.cancelId,1);
    assert.match(options.detail,/托盘暂不可用.*中断/);
    trace.push("fallback exit warning");
    return {response:trace.filter(step=>step==="fallback exit warning").length===1 ? 1 : 0};
   }},
  shell:{openExternal:denied("browser shell"),openPath:denied("external path")},
  ipcMain:Object.assign(new EventEmitter(),{handle:(key,fn)=>handlers.set(key,fn)}),
  Menu:{buildFromTemplate:template=>template,setApplicationMenu:menu=>{applicationMenu=menu;}},
  session:{defaultSession:{webRequest:{onBeforeSendHeaders:nop},setPermissionRequestHandler:nop,setPermissionCheckHandler:nop}},
 };
 const buildID=Buffer.from("realistic-synthetic-ready-build");
 const marker=createHash("sha256").update(buildID).digest("hex");
 const knownMembers=new Set(["standalone/server.js","standalone/.next/BUILD_ID","dsh/worker.ts","dsh/node.exe",".lh-ready"].map(f=>path.join(serverRoot,f)));
 const startupModule={exports:{}};
 vm.runInNewContext(startupSource,{module:startupModule,AbortController,require(id){
  if(id==="node:path")return path;
  if(id==="node:crypto")return {createHash};
  if(id==="node:fs")return {
   lstatSync(p){assert.ok(knownMembers.has(p));return {isFile:()=>true,size:100};},
   readFileSync(p){assert.ok([path.join(serverRoot,"standalone/.next/BUILD_ID"),path.join(serverRoot,".lh-ready")].includes(p));return p.endsWith("BUILD_ID")?buildID:marker;},
  };
  if(id==="./dev-server-readiness.cjs")return {waitForDevServer:async(url,options)=>{
   assert.equal(url,fakeURL);assert.equal(options.requireSuccess,true);assert.ok(!options.signal.aborted);
   if(mode==="server-failure"){trace.push("server readiness failed");throw Error("synthetic service never responds");}
   trace.push("server readiness passed");
  }};
  throw Error("Unexpected startup import "+id);
 }});
 const fakeFS={
  mkdirSync(p){assert.ok(p.startsWith(profileRoot));},
  appendFileSync(p,text){assert.ok(p.startsWith(profileRoot)&&p.endsWith("main.log")&&typeof text==="string");},
  existsSync(p){assert.ok(p.startsWith(profileRoot)||p.startsWith(resources));return hasData && p===path.join(profileRoot,"data");},
  readFileSync:denied("settings, credentials or file content"),
  promises:{lstat:denied("real path metadata")},
 };
 const parts={
  "./windows-private-beta.cjs":{classifyBuild:()=>"stable",allowStableStart:()=>true,runPrivateBetaMain:denied("other binary")},
  "./window-expansion.cjs":{expandAppWindow:denied("window user action")},
  "./attachment-picker.cjs":{pickAttachmentPath:denied("attachment selection")},
  "./context-menu.cjs":{attachContextMenu:nop},
  "./chatgpt.cjs":{fileStore:()=>({}),createChatGPT:()=>({close:nop,resume:nop,pause:nop})},
  "./chatgpt-ipc.cjs":{attachChatGPTChild:()=>({dispose:nop}),trustedSender:event=>event?.trusted===true,chatGPTControl:denied("account action")},
  "./subscriptions.cjs":{createSubscriptions:()=>({ready:Promise.resolve(),close:nop,resume:nop,pause:nop}),loadSubscriptionSDK:denied("real subscriptions")},
  "./subscription-ipc.cjs":{attachSubscriptionChild:()=>({dispose:nop}),subscriptionControl:denied("subscription action")},
  "./desktop-api.cjs":{desktopAPIHeaders:denied("actual request headers")},
  "./desktop-entry.cjs":{repointDesktopEntries:denied("desktop file")},
  "./ui-preferences.cjs":{registerUIPreferences:nop},
  "./window-close-checks.cjs":require("../electron/window-close-checks.cjs"),
  "./web-subscription-browser.cjs":{openWebSubscriptionBrowser:denied("browser account")},
  "./appearance-chrome.cjs":{normalizeAppearance:()=>({mode:"system"}),themeSourceFor:()=>"system",serverDataDir:()=>profileRoot,readAppearance:()=>({mode:"system"}),chromeColors:()=>({color:"#333"})},
  "./dsh-runtime.cjs":{bundledDsh:()=>({})},
  "./dsh-window.cjs":{createDshWindow:()=>({dispose:nop})},
  "./dsh-workspace.cjs":{registerWorkspace:nop},
  "./dsh-startup.cjs":startupModule.exports,
  "./dsh-main-tray.cjs":{installMainTray({win,origin,isQuitting}){
   assert.equal(win,windows[0]);assert.equal(origin,fakeURL);assert.equal(isQuitting(),false);
   if(mode==="tray-unavailable")throw Error("synthetic tray initialization failure");
   trace.push("tray installed");
   return {restore(){trace.push("tray restore");return true;},requestExit(){trace.push("tray exit warning");},dispose(){trace.push("tray disposed");}};
  }},
  "./dsh-splash.cjs":require("../electron/dsh-splash.cjs"),
  "./dsh-windows-updates.cjs":{createUpdater:()=>new EventEmitter(),cleanInstalledCopy:async()=>0},
  "./dsh-quick-update.cjs":{createQuickUpdater(options){
   assert.equal(options.exe,"fixture-only.exe");
   assert.equal(typeof options.idle,"function");
   quickUpdater.quit=options.quit;
   return quickUpdater;
  }},
  "./dsh-update-flow.cjs":{createDshUpdateFlow(_updater,_report,_log,_install,quick,_request,prepareClose){
   assert.equal(quick,quickUpdater);
   quickUpdater.prepareClose=prepareClose;
   return {check:()=>trace.push("mock startup check")};
  }},
  "./dsh-highlights.cjs":{
   readHighlights:require("../electron/dsh-highlights.cjs").readHighlights,
   takeHighlights(profile,copy,upgraded) {
    assert.equal(profile,profileRoot);
    claims.push(upgraded);
    return upgraded ? copy : null;
   },
  },
  "../package.json":{name,version:"1.0.7",dshHighlights:notes},
  "../dsh-windows.json":{appId:"fixture.test"},
  "electron":electron,
  "node:crypto":{randomBytes:n=>Buffer.alloc(n)},
  "node:fs":fakeFS,
  "node:child_process":{spawn(exe,args){
   assert.equal(exe,"fixture-only.exe");assert.equal(args[0],path.join(serverRoot,"standalone","server.js"));trace.push("mock child created");fakeCreateCount++;return child;
  }},
  "node:net":{createServer:()=>Object.assign(new EventEmitter(),{
   listen(port,host,next){assert.equal(port,0);assert.equal(host,"127.0.0.1");next();},
   address:()=>({port:49152}),close:next=>next(),
  })},
  "node:http":{get(url,ready){assert.equal(name,"learnharness");assert.equal(url,fakeURL);ready({resume:nop,statusCode:200});return new EventEmitter();},request:denied("real network")},
  "./startup-messages.cjs":{dismissalStore:()=>({}),startMessages:()=>({})},
  "node:path":path,
 };
 const sandbox=vm.createContext({
  require:id=>{
   if((id==="./dsh-windows-updates.cjs"&&!simulateUpdater)||id==="electron-updater"||id==="./main-updater.cjs")throw Error("fixture updater disabled");
   if(!Object.hasOwn(parts,id))throw Error("Unexpected mocked import "+id);
   return parts[id];
  },
  process:Object.assign(new EventEmitter(),{platform:"win32",arch:"x64",execPath:"fixture-only.exe",resourcesPath:resources,env:{...env},argv}),
  __dirname:"Q:\\fixture-only\\electron",URL,AbortController,Buffer,
  setTimeout:()=>({unref:nop}),
  setInterval:simulateUpdater ? ()=>trace.push("mock scheduled check") : denied("updater interval"),
  console:{log:line=>lines.push(String(line)),error:line=>lines.push(String(line))},
 });
 vm.runInContext("(function(){\n"+mainSource+"\nglobalThis.inspectFixture=()=>trustedAppWindows.size;\n})();",sandbox,{filename:"fixture/electron/main.cjs"});
 await new Promise(setImmediate);
 if (mode==="quick-veto") {
  const win=windows[0], sender=win.webContents, senderFrame=sender.mainFrame={url:fakePage};
  win.isVisible=()=>true;
  const event={sender,senderFrame};
  let ready=true;
  sender.send=(channel,ticket)=>{
   if(channel!=="lh:close:prepare")return;
   trace.push("draft check");
   electron.ipcMain.emit("lh:close:result",event,ticket,ready);
  };
  electron.ipcMain.emit("lh:close:watch",event,true);
  const approval=await quickUpdater.prepareClose();
  assert.ok(approval.current());
  quickUpdater.quit();
  approval.release();
  sender.emit("will-prevent-unload");
  const quit=async()=>{
   app.emit("before-quit",{preventDefault(){trace.push("pause");}});
   await new Promise(setImmediate);
  };
  ready=false;
  await quit();
  ready=true;
  await quit();
  assert.equal(trace.includes("child-cleanup"),false);
  app.emit("will-quit");
 }
 if (mode==="tray-unavailable") {
  windows[0].emit("close",{preventDefault(){trace.push("close prevented");}});
  const exit=applicationMenu[0].submenu.at(-1);
  exit.click(); // simultaneous menu action must not open a second prompt
  await new Promise(setImmediate);
  assert.equal(trace.includes("quit"),false);
  exit.click();
  await new Promise(setImmediate);
 }
 if (mode==="menu-exit") {
  const exit=applicationMenu[0].submenu.at(-1);
  if(name==="learnharness-dsh-main") {
   assert.equal(exit.label,"彻底退出");
   exit.click();
  } else assert.equal(exit.role,"quit");
 }
 if (mode==="ready") {
  app.emit("second-instance",{},[]);
  await new Promise(setImmediate);
 }
 if (mode==="quit-during-load"||mode==="quit-with-cleanup-error"||mode==="close-during-load") {
  assert.ok(pendingLoad);
  if (mode==="quit-during-load"||mode==="quit-with-cleanup-error") {
   try { app.emit("before-quit"); }
   catch (error) { if (mode!=="quit-with-cleanup-error") throw error; }
  }
  else {
   const win=windows[0];win.destroyed=true;win.emit("closed");app.emit("window-all-closed");
  }
  pendingLoad.reject(Object.assign(Error("synthetic late rejection"),{code:"ERR_CONNECTION_REFUSED"}));
  await new Promise(setImmediate);
 }
 if (mode==="aborted-replacement") {
  assert.ok(pendingLoad);
  trace.push("initial navigation superseded");
  pendingLoad.reject(Object.assign(Error("synthetic superseded navigation"),{errno:-3}));
  await new Promise(setImmediate);
  const win=windows[0];win.webContents.emit("did-finish-load");win.emit("ready-to-show");
  electron.ipcMain.emit("lh:appearance",{sender:win.webContents,trusted:true},{});
  app.emit("second-instance",{},[]);
 }
 const result={
  mode, trace, windows:windows.length, lock:lock.held, navigationObservers, fakeCreateCount,
  owned:vm.runInContext("inspectFixture()",sandbox),
  loggedWindowOpen:lines.some(line=>line.includes("window open:")),
  startupFailureLog:lines.some(line=>line.includes("DSH startup failed:")),
  productNetworkOrIO:0,
 };
 if(notes){
  const take=handlers.get("lh:update:highlights");
  if(name!=="learnharness-dsh") assert.equal(take,undefined);
  else {
   assert.equal(take({sender:{},trusted:true}),null);
   assert.equal(take({sender:windows[0].webContents,trusted:false}),null);
   assert.equal(claims.length,0);
   result.highlights=take({sender:windows[0].webContents,trusted:true});
  }
  result.claims=claims;
 }
 return result;
}

test("a native veto after quick-update arm keeps the server and retries the draft check on ordinary quit",async()=>{
 const {trace}=await run("quick-veto");
 assert.deepEqual(trace.filter(step=>["draft check","quit","pause","child-cleanup"].includes(step)),
  ["draft check","quit","draft check","pause","draft check","pause","quit","child-cleanup"]);
});

test("only a trusted first Release window can claim offline highlights after an upgrade",async()=>{
 const notes={version:"1.0.7",zh:["从知识点开练"],en:["Practice a topic"]};
 for(const fixture of [{hasData:true},{argv:["--updated"]}]){
  const upgraded=await run("ready",{notes,...fixture});
  assert.deepEqual(upgraded.highlights,notes);
  assert.deepEqual(upgraded.claims,[true]);
 }
 const fresh=await run("ready",{notes});
 assert.equal(fresh.highlights,null);
 assert.deepEqual(fresh.claims,[false]);
 for(const fixture of [{env:{LH_DSH_ROLLED_BACK:"1.0.8"}},{notes:{...notes,version:"1.0.8"}},{name:"learnharness"}]){
  const suppressed=await run("ready",{notes,hasData:true,...fixture});
  assert.ok(!suppressed.highlights);
  assert.deepEqual(suppressed.claims,[]);
 }
});

test("Main tray initialization failure still warns on X and menu exit, with cancel as default",async()=>{
 const result=await run("tray-unavailable",{name:"learnharness-dsh-main"});
 assert.deepEqual(result.trace.filter(step=>["close prevented","fallback exit warning","quit"].includes(step)),
  ["close prevented","fallback exit warning","fallback exit warning","quit"]);
});

const dialog = result => result.trace.find(event => typeof event === "object" && event.dialog);
const checkedNoError = result => {
 assert.equal(dialog(result), undefined);
 assert.equal(result.trace.includes("exit 1"), false);
 assert.equal(result.startupFailureLog, false);
};

test("a first DSH window navigation failure after health releases the lock for an explicit new launch", async () => {
 const lock = { held: false };
 const failed = await run("load-failure", { lock });
 assert.ok(failed.trace.includes("server readiness passed"));
 assert.ok(failed.trace.includes("main-frame navigation rejected"));
 assert.equal(failed.trace.includes("show successful paint"), false);
 assert.equal(failed.loggedWindowOpen, false, "a rejected load is not a successful open");
 assert.equal(failed.owned, 0);
 assert.equal(failed.lock, false);
 assert.equal(lock.held, false);
 assert.equal(failed.trace.filter(v => v === "child-cleanup").length, 1);
 assert.match(dialog(failed)?.message ?? "", /课堂窗口未能打开/);
 assert.deepEqual(failed.trace.slice(-4), ["child-cleanup", "unlock", dialog(failed), "exit 1"]);
 assert.equal(failed.fakeCreateCount, 1, "do not restart the server automatically");
 const restarted = await run("ready", { lock });
 assert.equal(restarted.lock, true);
 assert.equal(restarted.windows, 1);
 assert.ok(restarted.trace.includes("show successful paint"));
 assert.ok(restarted.trace.includes("focus existing window"), "later shortcuts still focus an opened classroom");
 checkedNoError(restarted);
});

test("only packaged Windows Main routes menu quit through the task interruption warning", async () => {
 for (const name of ["learnharness-dsh-main", "learnharness-dsh", "learnharness"]) {
  const r=await run("menu-exit", { name });
  checkedNoError(r);
  assert.deepEqual(r.trace.filter(value=>value==="tray exit warning"||value==="quit"),
   name==="learnharness-dsh-main" ? ["tray exit warning"] : []);
 }
});

test("before-quitting or closing the first DSH window does not report the late navigation error", async () => {
 for (const mode of ["quit-during-load", "close-during-load", "quit-with-cleanup-error"]) {
  const r=await run(mode);
  assert.equal(r.windows, 1);
  checkedNoError(r);
  assert.equal(r.loggedWindowOpen, false);
  assert.equal(r.trace.includes("show successful paint"), false);
 }
});

test("an Electron-canceled first navigation is not treated as a genuine startup failure", async () => {
 const r=await run("aborted");
 assert.ok(r.trace.includes("main-frame navigation rejected"));
 checkedNoError(r);
 assert.equal(r.loggedWindowOpen, false);
 assert.equal(r.trace.includes("unlock"), false);
});

test("a superseding navigation can still show the classroom with the original startup checks scheduled", async () => {
 const r=await run("aborted-replacement");
 checkedNoError(r);
 assert.equal(r.windows, 1);
 assert.equal(r.owned, 1);
 assert.equal(r.lock, true);
 assert.ok(r.trace.includes("show successful paint"));
 assert.ok(r.trace.includes("focus existing window"));
 for (const call of ["mock startup check", "mock scheduled check"]) {
  assert.equal(r.trace.filter(value => value === call).length, 1);
  assert.ok(r.trace.indexOf(call) < r.trace.indexOf("initial navigation superseded"));
 }
});

test("the existing pre-window readiness recovery and the default desktop shell keep their separate behavior", async () => {
 const stalled=await run("server-failure");
 assert.equal(stalled.windows, 0);
 assert.equal(stalled.lock, false);
 assert.ok(stalled.trace.includes("child-cleanup"));
 assert.match(dialog(stalled)?.message ?? "", /课堂服务启动失败/);
 assert.equal(stalled.trace.at(-1), "exit 1");
 const ordinary=await run("load-failure", { name: "learnharness" });
 assert.equal(ordinary.windows, 1);
 checkedNoError(ordinary);
 assert.equal(ordinary.navigationObservers, 0);
});

for (const name of ["learnharness-dsh", "learnharness-dsh-main"]) {
 test(name+" hands the local splash to only the painted, mounted classroom",async()=>{
  for(const mode of ["ready","mounted-first"]) {
   const r=await run(mode,{name});
   checkedNoError(r);
   assert.equal(r.windows,1);
   assert.equal(r.owned,1);
   assert.deepEqual(r.trace.filter(value=>String(value).startsWith("tray ")),name==="learnharness-dsh-main"
    ? ["tray bridge","tray installed",...(mode==="ready"?["tray restore"]:[])] : []);
   assert.deepEqual(r.trace.filter(value=>/splash|React mount|successful paint|mock child/.test(value)),[
    "splash created","show splash","focus splash","mock child created","React mount","show successful paint","destroy splash",
   ]);
   assert.equal(r.trace.includes("quit"),false);
  }
 });
 test(name+" cancels on splash close and cleans up before startup errors",async()=>{
  const cancelled=await run("cancel-splash",{name});
  checkedNoError(cancelled);
  assert.ok(cancelled.trace.includes("quit"));
  assert.equal(cancelled.fakeCreateCount,0);
  for(const mode of ["server-failure","load-failure"]) {
   const failed=await run(mode,{name});
   assert.ok(dialog(failed));
   assert.equal(failed.trace.includes("tray disposed"),name==="learnharness-dsh-main" && mode==="load-failure");
   assert.ok(failed.trace.includes("destroy splash"));
   assert.ok(failed.trace.indexOf("destroy splash")<failed.trace.indexOf(dialog(failed)));
  }
 });
}
