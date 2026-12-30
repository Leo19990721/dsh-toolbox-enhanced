// Optional read-only replay. Never export message text, tool arguments or credentials.
import { openSync, fstatSync, readSync, closeSync } from 'node:fs';
import { zstdDecompressSync } from 'node:zlib';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';
import './runtime-hook.mjs';
import { installIndependentSearch } from '../src/standalone-search.js';

function* headers(path) {
  const fd = openSync(path, 'r');
  const size = fstatSync(fd).size;
  const buf = Buffer.alloc(Math.min(size, 32*1024*1024));
  try { readSync(fd,buf,0,buf.length,size-buf.length); } finally { closeSync(fd); }
  const signature = Buffer.from('28b52ffd','hex');
  for (let end=buf.length;end>0;) {
    const begin=buf.lastIndexOf(signature,end-1);
    if (begin<0) break;
    const frame=buf.subarray(begin,end); end=begin;
    let data;
    try { data=zstdDecompressSync(frame,{maxOutputLength:16*1024*1024}).toString(); } catch {continue;}
    if (!data.includes('request/header')) continue;
    for (const line of data.trim().split('\n').reverse()) {
      if (!line.includes('request/header')) continue;
      let event;
      try {event=JSON.parse(line);} catch {continue;}
      if (event.type==='request/header' && Array.isArray(event.data?.header?.tools)) yield event;
    }
  }
}
const group=process.argv[3] || 'tencent-docs';
const matches=t=>t.name.startsWith(`mcp__${group}__`);
const summary=tools=>({tools:tools.length,group:tools.filter(matches).length,search:tools.some(t=>t.name==='toolbox_search'),estimate:Math.ceil(JSON.stringify(tools).length/4)+4});
for (const e of headers(process.argv[2])) {
  const tools=e.data.header.tools;
  if (!tools.some(matches) || tools.some(t=>['toolbox_search','tool_search'].includes(t.name))) {
    console.log('current',e.seq,summary(tools));
    break;
  }
  console.log('baseline',e.seq,summary(tools));
  const test={assemble:async()=>({tools:declared,sections:[]})},declared=tools.slice(),disposers=[];
  const registry={register(item){declared.push(item);return ()=>declared.pop();},getAll:()=>declared,get:name=>declared.find(x=>x.name===name),guard:()=>()=>{}};
  const profile = process.env.DSH_PROFILE_DIR;
  assert(profile);
  const loader={entries:()=>[{options:{id:'include',name:'cordis:include',config:{path:join(profile,'cordis.yml')}}}]};
  const scope={baseUrl:pathToFileURL(join(process.env.DSH_INSTALL_DIR,'package.json')).href,loader,get:key=>({tools:registry,systemPrompt:test})[key],on(){},effect:fn=>disposers.push(fn()),logger:{warn:msg=>{throw Error(msg);}}};
  installIndependentSearch(scope,{});
  try {
    const agent={session:{}},toolStep={agent,declarations:declared},exec={agent,toolStep};
    const initial=(await test.assemble(exec)).tools;
    console.log('isolated',summary(initial));
    assert.equal(initial.filter(matches).length,0);
    const search=registry.get('toolbox_search');
    const browse=JSON.parse(await search.execute({server:group,mode:'browse',max_results:1},exec));
    assert.equal(browse.total,tools.filter(matches).length);
    const selected=tools.filter(matches).at(-1);
    const found=JSON.parse(await search.execute({query:`select:${selected.name}`},exec));
    assert.equal(found.entries[0].name,selected.name);
    const next=(await test.assemble({...exec,toolStep:{...toolStep}})).tools;
    assert.deepEqual(next.filter(matches),[selected]);
    console.log('reachable',browse.total,'selected',summary(next));
  } finally {for(const dispose of disposers.reverse())dispose();}
  break;
}
