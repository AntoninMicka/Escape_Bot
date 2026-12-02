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
