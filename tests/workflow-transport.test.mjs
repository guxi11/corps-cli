// Exercise the real paste helper and mirror submission function with fake tmux I/O.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import ts from 'typescript';
import {createTmuxBufferPaster} from '../src/daemon/tmux-buffer.ts';
import {queuedCopies} from '../src/daemon/mirror-bridge.ts';
import {ENV,envOf} from '../src/shared/home.ts';
const ok=(stdout='')=>({ok:true,stdout,stderr:'',code:0});
for(const version of ['tmux 1.8','tmux 3.4']){
 let valid=true;const commands=[];
 const paste=createTmuxBufferPaster(async(args)=>{commands.push(args[0]);if(args[0]==='-V')return ok(version);if(args[0]==='load-buffer'){await Promise.resolve();valid=false;}return ok();});
 const r=await paste('%1','effect',()=>valid);
 assert.equal(r.ok,false);assert.ok(!commands.includes('paste-buffer'),'check after async load and legacy lock');
}
// 步 1: injectViaTmuxText 搬进 daemon/session/inject.ts (自由变量注入物理层替身, 无缝可 import → 仍切片, 只换文件)。
const injectSource=readFileSync('src/daemon/session/inject.ts','utf8');
const a=injectSource.indexOf('const injectViaTmuxText =');const b=injectSource.indexOf('const injectViaSpawn =',a);
const code=ts.transpileModule(injectSource.slice(a,b)+'\nreturn injectViaTmuxText;', {compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.None}}).outputText;
let valid=true,reads=0;const commands=[];
const env={ENV,envOf,queuedCopies,detectModalPicker:async()=>({modal:false,screen:''}),NO_WITNESS:{status:'',submitted:()=>false},fingerprints:()=>({headFp:'effect',tailFp:''}),probeOf:s=>s,
 readInputBox:async()=>({known:true,body:reads++?'effect':''}),readPaneInput:async()=>({cap:'effect',box:{known:true,body:reads++?'effect':''}}),
 pasteTmuxBuffer:async(target,text,guard)=>{assert.ok(guard());commands.push('paste');valid=false;return {ok:true};},
 captureUndimmed:async()=>'',sleep:async()=>{},runTmux:async(args)=>{commands.push(args[0]);return ok();}};
const inject=new Function(...Object.keys(env),code)(...Object.values(env));
const result=await inject('%1','effect',{warn(){},info(){}},false,undefined,()=>valid);
assert.equal(result.ok,false);assert.deepEqual(commands,['paste'],'no Enter after cancellation during paste verification');
console.log('workflow physical transport: guard after buffer load and before Enter passed');
// 步 2: 切 newSessionOnce / cloneSessionOnce / restoreFromStore 的三段源码断言已删 (设计 §4.0 表): 出生 / 克隆 / 恢复的行为由冒烟清单的 new / clone / reload 恢复覆盖。
