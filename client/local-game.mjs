import {newCheckpointState,restoreCheckpointState,checkpointCommand,checkpointView,validateCheckpointScenario} from './checkpoint-engine.mjs';
import {validateOfflineMap} from './offline-contract.mjs';
const PREFIX='escapeBotLocalSession:';
export function localProgress(scenario,state){const nodes=(scenario.scenario_flow||[]).map(node=>({...node,status:state.checkpoint_states[node.id]?.status==='solved'?'complete':state.checkpoint_states[node.id]?.status==='found'?'active':(node.requires||[]).every(id=>state.checkpoint_states[id]?.status==='solved')?'available':'locked'}));return{scenario_id:scenario.id,title:scenario.title,current_phase:state.phase,phase:state.phase,score:state.score,inventory:state.inventory||[],nodes,completed_nodes:nodes.filter(node=>node.status==='complete').length,total_nodes:nodes.length,world:scenario.world,components:scenario.components,presentation:scenario.presentation,testing:scenario.testing};}
function upgradeCheckpointState(previous,scenario,saved){
    const state=structuredClone(saved);
    state.scenario_version=scenario.version;
    state.geo_presence={};state.last_position_timestamp=0;
    const normalize=answers=>JSON.stringify((answers||[]).map(answer=>String(answer).normalize('NFD').replace(/[\u0300-\u036f]/g,'').trim().toLowerCase()).sort());
    for(const [id,progress] of Object.entries(state.checkpoint_states)){
        const checkpoint=scenario.checkpoints[id],old=previous.checkpoints[id];
        if(!checkpoint||!old){delete state.checkpoint_states[id];continue;}
        const puzzle=scenario.puzzles[checkpoint.puzzle_id],before=previous.puzzles[old.puzzle_id];
        if(progress.status==='solved'&&(!before||puzzle.content_pending||normalize(puzzle.answers)!==normalize(before.answers)||puzzle.fragment!==before.fragment)){
            progress.status='found';delete progress.solved_at;
        }
    }
    let changed;
    do{changed=false;for(const id of Object.keys(state.checkpoint_states))if((scenario.checkpoints[id].requires||[]).some(required=>state.checkpoint_states[required]?.status!=='solved')){delete state.checkpoint_states[id];changed=true;}}while(changed);
    const restored=restoreCheckpointState(scenario,state);
    return {...state,checkpoint_states:restored.checkpoint_states,inventory:restored.inventory,phase:restored.phase,flags:{...state.flags,game_completed:restored.flags.game_completed,completed_at:restored.flags.game_completed?state.flags.completed_at:undefined}};
}
export class LocalGame {
    constructor({storage,clientId,emit,send,onStatus=()=>{}}){this.storage=storage;this.clientId=clientId;this.emit=emit;this.send=send;this.onStatus=onStatus;this.record=null;this.sent=new Set();this.mapData=null;this.validatedSession=null}
    get ready(){return Boolean(this.record?.prepared)}
    get pending(){return this.record?.pending||[]}
    key(id){return PREFIX+this.clientId+':'+id}
    persist(){this.storage.setItem(this.key(this.record.session.session_id),JSON.stringify(this.record))}
    async prepare(session){
        this.onStatus('Kontroluji aktuální herní data…');
        const response=await fetch(`/scenarios/${encodeURIComponent(session.scenario_id)}.json`,{cache:'no-store'});
        if(!response.ok)throw Error('Herní data nelze stáhnout.');
        const scenario=await response.json();
        if(scenario.id!==session.scenario_id)throw Error('Stažená data nepatří vybrané hře.');
        validateCheckpointScenario(scenario,{playable:true});validateOfflineMap(scenario);
        const saved=this.storage.getItem(this.key(session.session_id));
        let record=this.ready&&this.record.session.session_id===session.session_id?this.record:(saved?JSON.parse(saved):null);
        if(record?.scenario.id!==undefined&&record.scenario.id!==scenario.id)throw Error('Uložená relace patří jiné hře.');
        if(record&&record.scenario.version!==scenario.version&&record.pending.length)throw Error('Hra má neodeslané výsledky jiné verze.');
        const changed=!record||JSON.stringify(record.scenario)!==JSON.stringify(scenario);
        const cache=await caches.open(`escape-game-data-${scenario.id}-${scenario.version}`);let mapData=null;
        if(scenario.components?.map?.enabled&&scenario.world?.mode==='geo'){
            this.onStatus('Připravuji mapu pro oblast hry…');
            const pack=scenario.components.map.package,url=new URL(pack.url,location.origin+'/');
            let map=changed?null:await cache.match(url);
            if(!map){map=await fetch(url,{cache:'no-store'});if(!map.ok)throw Error('Mapový balík nelze stáhnout.');}
            const bytes=await map.clone().arrayBuffer();
            const digest=Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',bytes))).map(value=>value.toString(16).padStart(2,'0')).join('');
            if(digest!==pack.sha256)throw Error('Kontrolní součet mapy nesouhlasí.');
            mapData=JSON.parse(new TextDecoder().decode(bytes));
            const coverage=scenario.components.map.coverage,b=mapData.coverage;
            if(!b||b.west>coverage.west||b.east<coverage.east||b.south>coverage.south||b.north<coverage.north)throw Error('Mapový balík nepokrývá oblast hry.');
            await cache.put(url,map);
        }
        for(const asset of scenario.assets||[]){
            if(typeof asset!=='string'||!asset.startsWith('assets/')||asset.split('/').includes('..'))throw Error('Neplatná cesta offline dat.');
            if(asset===scenario.components?.map?.package?.url)continue;
            const url=new URL(asset,location.origin+'/');
            if(changed||!await cache.match(url)){
                const response=await fetch(url,{cache:'no-store'});
                if(!response.ok)throw Error(`Herní soubor nelze stáhnout: ${asset}`);
                await cache.put(url,response);
            }
        }
        await cache.put(new URL(`/scenarios/${encodeURIComponent(session.scenario_id)}.json`,location.origin),new Response(JSON.stringify(scenario),{headers:{'Content-Type':'application/json'}}));
        // Cache only the common player shell; never fetch other games or their 3D engines.
        this.onStatus('Ukládám společné herní rozhraní…');
        const shell=await caches.open('escape-client-local-shell-v1');
        const urls=['/','/index.html','/manifest.json','/icon-192.png','/icon-512.png','/local-game.mjs','/offline-map.mjs','/offline-contract.mjs','/checkpoint-engine.mjs',...Array.from(document.scripts).map(script=>script.src).filter(url=>url&&new URL(url).origin===location.origin)];
        await shell.addAll([...new Set(urls)]);
        // Re-read progress after network work: the player may have submitted another event meanwhile.
        record=this.ready&&this.record.session.session_id===session.session_id?this.record:record;
        if(record&&record.scenario.version!==scenario.version&&record.pending.length)throw Error('Hra má neodeslané výsledky jiné verze.');
        let next;
        if(!record)next={session,scenario,state:newCheckpointState(scenario),pending:[],nextSequence:1,prepared:true};
        else{
            let state=record.state;
            if(record.scenario.version!==scenario.version){
                state=upgradeCheckpointState(record.scenario,scenario,state);
                this.storage.setItem(`${this.key(session.session_id)}:backup:${record.scenario.version}`,JSON.stringify(record));
            }
            next={...record,session,scenario,state,prepared:true};
        }
        const previous=this.record;
        this.record=next;
        try{this.persist()}catch(error){this.record=previous;throw error}
        this.mapData=mapData;this.validatedSession=session.session_id;
        this.onStatus('Herní data i mapa jsou připravené.');this.publish();this.flush();
    }
    async resume(sessionId){const saved=this.storage.getItem(this.key(sessionId));if(!saved)return false;const record=JSON.parse(saved);if(!record.prepared)return false;validateCheckpointScenario(record.scenario,{playable:true});const cache=await caches.open(`escape-game-data-${record.scenario.id}-${record.scenario.version}`);if(record.scenario.components?.map?.enabled&&record.scenario.world?.mode==='geo'){const map=await cache.match(new URL(record.scenario.components.map.package.url,location.origin+'/'));if(!map)return false;this.mapData=await map.json();}this.record=record;this.record.state.geo_presence={};this.record.state.last_position_timestamp=0;return true}
    handle(type,payload){if(!this.ready||!['geo.position','puzzle.submit'].includes(type))return false;if(this.record.state.flags.game_completed)return true;const at=Date.now(),result=checkpointCommand(this.record.scenario,this.record.state,type,payload,at);const sequence=this.record.nextSequence;const event={type:'offline.event',payload:{version:this.record.scenario.version,type,command:payload,at,sequence},operation_id:crypto.randomUUID()};const previous=this.record;this.record={...previous,state:result.state,nextSequence:sequence+1,pending:[...previous.pending,{message:event,failed:false}]};try{this.persist()}catch(error){this.record=previous;throw error}for(const message of result.messages){if(message.type!=='game.complete')this.emit(message)}this.publish();this.flush();return true}
    publish(){if(!this.ready)return;this.emit({type:'game.state',payload:checkpointView(this.record.scenario,this.record.state),local:true});this.emit({type:'scenario.progress',payload:localProgress(this.record.scenario,this.record.state),local:true});this.onStatus(this.pending.length?`Offline výsledky čekají na server: ${this.pending.length}`:'Výsledky jsou synchronizované se serverem.')}
    receive(message){const entry=this.pending.find(entry=>entry.message.operation_id===message.operation_id);if(entry){if(['command.rejected','error'].includes(message.type)){entry.failed=true;this.persist();this.onStatus(`Server odmítl offline událost: ${message.payload.reason||message.payload.message}`);return}else{this.record.pending=this.pending.filter(value=>value!==entry);this.persist();this.sent.delete(message.operation_id);this.onStatus(this.pending.length?`Offline výsledky čekají na server: ${this.pending.length}`:'Výsledky jsou synchronizované se serverem.');this.flush()}}if(!this.ready||message.local)return;
        if(message.type==='scenario.progress'&&message.payload?.scenario_id===this.record.scenario.id&&typeof message.payload.testing?.allow_position_simulation==='boolean'){
            this.record.scenario.testing={...this.record.scenario.testing,allow_position_simulation:message.payload.testing.allow_position_simulation};
            this.persist();
        }
        if(message.type==='game.state'&&!this.pending.length){const state=message.payload;this.record.nextSequence=Math.max(this.record.nextSequence,(state.flags?.offline_sequences?.[this.clientId]?.sequence||0)+1);this.record.state={...this.record.state,checkpoint_states:state.checkpoint_states||{},inventory:state.inventory||[],puzzle_attempts:state.puzzle_attempts||{},unlocked_cipher_tools:state.unlocked_cipher_tools||[],paid_cipher_tools:state.paid_cipher_tools||[],score:state.score,phase:state.phase,flags:{...this.record.state.flags,...state.flags}};this.persist()}return this.pending.length>0&&['game.state','scenario.progress'].includes(message.type)}
    flush(){if(!this.ready)return;const entry=this.pending[0];if(entry&&!entry.failed&&!this.sent.has(entry.message.operation_id)&&this.send(entry.message))this.sent.add(entry.message.operation_id)}
    disconnected(){this.sent.clear();this.validatedSession=null}
}
