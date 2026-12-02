import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {LocalGame} from '../local-game.mjs';
import {newCheckpointState} from '../checkpoint-engine.mjs';
import {validateOfflineEvent,validateOfflineMap} from '../offline-contract.mjs';
const scenario=JSON.parse(await readFile(new URL('../../cloudflare/dist/scenarios/podhura.json',import.meta.url)));
scenario.publication_status='published';
for(const [id,puzzle] of Object.entries(scenario.puzzles)) Object.assign(puzzle,{content_pending:false,instructions:id,answers:[id==='final'?'123456':id.split('_')[1]],fragment:id});
function runtime(){const values=new Map(),messages=[],sent=[];const storage={getItem:key=>values.get(key)||null,setItem:(key,value)=>values.set(key,value)};const game=new LocalGame({storage,clientId:'tester',emit:message=>messages.push(message),send:message=>{sent.push(message);return false}});game.record={session:{session_id:'local-test',scenario_id:scenario.id},scenario,state:newCheckpointState(scenario),pending:[],nextSequence:1,prepared:true};return{game,storage,messages,sent}}
test('offline event survives reload and is removed only by server acknowledgement',()=>{
 const {game,storage,messages}=runtime();game.record.state.checkpoint_states.riddle_1={status:'found'};assert.equal(game.handle('puzzle.submit',{puzzle_id:'riddle_1',answer:'1'}),true);assert.equal(game.record.state.checkpoint_states.riddle_1.status,'solved');assert.equal(game.pending.length,1);const saved=JSON.parse(storage.getItem(game.key('local-test')));assert.equal(saved.pending[0].message.payload.type,'puzzle.submit');assert.equal(messages.some(message=>message.type==='game.complete'),false);game.receive({type:'offline.accepted',operation_id:saved.pending[0].message.operation_id,payload:{sequence:1}});assert.equal(game.pending.length,0);
});
test('rejected server event is retained and does not silently become a result',()=>{
 const {game}=runtime();game.handle('geo.position',{lat:50,lon:15,accuracy:5,timestamp:Date.now()});const id=game.pending[0].message.operation_id;game.receive({type:'command.rejected',operation_id:id,payload:{reason:'version'}});assert.equal(game.pending.length,1);assert.equal(game.pending[0].failed,true);assert.equal(game.handle('player.message',{channel:'general',text:'test'}),false);
});
test('replay checks sequence, version, original time and supported command types',()=>{
 const state=newCheckpointState(scenario,100000),event={version:scenario.version,type:'puzzle.submit',command:{puzzle_id:'riddle_1',answer:'1'},sequence:1,at:120000};assert.equal(validateOfflineEvent(scenario,state,event,'tester',1000000),event);for(const patch of [{sequence:2},{version:'bad'},{type:'finale.activate'},{at:2000000}])assert.throws(()=>validateOfflineEvent(scenario,state,{...event,...patch},'tester',1000000));
});
test('map is mandatory, covered, packaged and styled by game data',()=>{
 validateOfflineMap(scenario);for(const mutate of [g=>delete g.components.map.coverage,g=>delete g.components.map.package,g=>g.components.map.coverage.north=49.9]){const game=structuredClone(scenario);mutate(game);assert.throws(()=>validateOfflineMap(game));}assert.ok(scenario.components.map.style.marker_symbol);const noMap=structuredClone(scenario);noMap.components.map.enabled=false;delete noMap.components.map.coverage;delete noMap.components.map.package;validateOfflineMap(noMap);
});

test('failed local persistence cannot acknowledge an unsaved puzzle result',()=>{
 const {game,storage,messages}=runtime();game.record.state.checkpoint_states.riddle_1={status:'found'};storage.setItem=()=>{throw Error('storage full')};assert.throws(()=>game.handle('puzzle.submit',{puzzle_id:'riddle_1',answer:'1'}));assert.equal(game.record.state.checkpoint_states.riddle_1.status,'found');assert.equal(game.pending.length,0);assert.equal(messages.length,0);
});

test('server progress refreshes GPS simulation availability in an already prepared offline session',()=>{
 const {game,storage}=runtime();
 game.record.scenario=structuredClone(game.record.scenario);
 game.record.scenario.testing.allow_position_simulation=false;
 game.receive({type:'scenario.progress',payload:{scenario_id:scenario.id,testing:{allow_position_simulation:true}}});
 assert.equal(game.record.scenario.testing.allow_position_simulation,true);
 assert.equal(JSON.parse(storage.getItem(game.key('local-test'))).scenario.testing.allow_position_simulation,true);
 game.receive({type:'scenario.progress',payload:{scenario_id:'another-game',testing:{allow_position_simulation:false}}});
 assert.equal(game.record.scenario.testing.allow_position_simulation,true);
});

function mockPreparationBrowser(t,fresh){
 const stores=new Map(),requests=[];
 const cacheFor=name=>{
  if(!stores.has(name))stores.set(name,new Map());
  const data=stores.get(name),key=url=>String(url.url||url);
  return {match:async url=>data.get(key(url))?.clone(),put:async(url,response)=>{data.set(key(url),response.clone());},addAll:async()=>{}};
 };
 const replacements={
  location:{origin:'https://game.test'},document:{scripts:[]},
  caches:{open:async name=>cacheFor(name)},
  fetch:async(url,options)=>{
   requests.push({url:String(url),options});
   if(String(url).includes('/scenarios/'))return new Response(JSON.stringify(fresh));
   const path=new URL(String(url),'https://game.test').pathname.slice(1);
   return new Response(await readFile(new URL(`../${path}`,import.meta.url)));
  },
 };
 for(const [name,value] of Object.entries(replacements)){
  const descriptor=Object.getOwnPropertyDescriptor(globalThis,name);
  Object.defineProperty(globalThis,name,{value,writable:true,configurable:true});
  t.after(()=>{if(descriptor)Object.defineProperty(globalThis,name,descriptor);else delete globalThis[name];});
 }
 return {requests,cacheFor};
}

test('online prepare refreshes placeholder content in an already ready session without losing pending results',async t=>{
 const {game,storage}=runtime();game.record.scenario=structuredClone(scenario);
 game.record.scenario.puzzles.riddle_1.instructions='[K DOPLNĚNÍ: zadání]';
 game.record.state.checkpoint_states.riddle_5={status:'found'};
 game.handle('puzzle.submit',{puzzle_id:'riddle_5',answer:'5'});
 const fresh=structuredClone(scenario);fresh.puzzles.riddle_1.instructions='Aktuální kompletní zadání.';
 const before=structuredClone(game.record);
 const {requests}=mockPreparationBrowser(t,fresh);
 await game.prepare(game.record.session);
 assert.equal(game.record.scenario.puzzles.riddle_1.instructions,'Aktuální kompletní zadání.');
 assert.deepEqual(game.record.state,before.state);
 assert.deepEqual(game.record.pending,before.pending);
 assert.equal(game.record.nextSequence,before.nextSequence);
 assert.equal(game.validatedSession,'local-test');
 assert.equal(JSON.parse(storage.getItem(game.key('local-test'))).scenario.puzzles.riddle_1.instructions,'Aktuální kompletní zadání.');
 assert.equal(requests[0].options.cache,'no-store');
});

test('a restored offline session refreshes current content when the server reconnects',async t=>{
 const {game,storage}=runtime();game.record.scenario=structuredClone(scenario);
 game.record.scenario.puzzles.riddle_2.instructions='Starý placeholder';game.persist();
 const fresh=structuredClone(scenario);fresh.puzzles.riddle_2.instructions='Obnovená Brána do pekla.';
 const {cacheFor}=mockPreparationBrowser(t,fresh);
 const cache=cacheFor(`escape-game-data-${scenario.id}-${scenario.version}`);
 await cache.put(new URL(scenario.components.map.package.url,'https://game.test/'),new Response(await readFile(new URL(`../${scenario.components.map.package.url}`,import.meta.url))));
 game.record=null;
 assert.equal(await game.resume('local-test'),true);
 assert.equal(game.validatedSession,null);
 await game.prepare({session_id:'local-test',scenario_id:scenario.id});
 assert.equal(game.record.scenario.puzzles.riddle_2.instructions,'Obnovená Brána do pekla.');
 assert.equal(JSON.parse(storage.getItem(game.key('local-test'))).scenario.puzzles.riddle_2.instructions,'Obnovená Brána do pekla.');
});

test('version upgrade preserves unlocks and unchanged solutions, but changed solutions must be solved again',async t=>{
 const {game,storage}=runtime();game.record.scenario=structuredClone(scenario);
 game.record.scenario.version='0.5.3';game.record.state.scenario_version='0.5.3';
 game.record.state.checkpoint_states={riddle_1:{status:'solved'},riddle_5:{status:'solved'}};
 game.record.nextSequence=7;game.persist();
 const fresh=structuredClone(scenario);fresh.puzzles.riddle_1.answers=['7318'];fresh.puzzles.riddle_1.fragment='7318';
 mockPreparationBrowser(t,fresh);
 await game.prepare(game.record.session);
 assert.equal(game.record.state.checkpoint_states.riddle_1.status,'found');
 assert.equal(game.record.state.checkpoint_states.riddle_5.status,'solved');
 assert.deepEqual(game.record.state.inventory,['riddle_5']);
 assert.equal(game.record.state.scenario_version,scenario.version);
 assert.equal(game.record.nextSequence,7);
 assert.equal(JSON.parse(storage.getItem(game.key('local-test')+':backup:0.5.3')).scenario.version,'0.5.3');
});

test('content refresh never rewrites or removes queued events of another game version',async t=>{
 const {game}=runtime();game.record.scenario=structuredClone(scenario);game.record.scenario.version='0.5.3';
 game.handle('geo.position',{lat:50,lon:15,accuracy:5});
 const before=structuredClone(game.record);
 mockPreparationBrowser(t,scenario);
 await assert.rejects(game.prepare(game.record.session),/neodeslané výsledky jiné verze/);
 assert.deepEqual(game.record,before);
});
