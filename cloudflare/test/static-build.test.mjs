import assert from "node:assert/strict";
import { readFile, readdir, stat } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import test from "node:test";
import { Script } from "node:vm";
import { fileURLToPath } from "node:url";

const cloudflareDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const outputDir = join(cloudflareDir, "dist");

async function listFiles(directory) {
  const entries = await readdir(directory, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) files.push(...(await listFiles(path)));
    if (entry.isFile()) files.push(path);
  }
  return files;
}

test("Static Assets build is minimal, fingerprinted and internally complete", async () => {
  const wrangler = await readFile(join(cloudflareDir, "wrangler.jsonc"), "utf8");
  assert.match(wrangler, /"run_worker_first"\s*:\s*true/);

  const files = await listFiles(outputDir);
  const relativeFiles = files.map((path) => relative(outputDir, path).split(sep).join("/"));
  assert.ok(relativeFiles.includes("index.html"));
  assert.ok(relativeFiles.includes("display.html"));
  assert.ok(relativeFiles.includes("sw.js"));
  assert.ok(relativeFiles.includes("runtime-catalog.json"));
  assert.ok(relativeFiles.includes("scenarios/chronos_online.json"));
  assert.ok(relativeFiles.includes("chronos-webgl/dist/index.html"));
  assert.ok(relativeFiles.some((path) => /^assets\/app\/operation-queue-[a-f0-9]{12}\.js$/.test(path)));
  assert.ok(relativeFiles.some((path) => /^assets\/app\/chronos3d-[a-f0-9]{12}\.js$/.test(path)));
  assert.ok(relativeFiles.some((path) => /^chronos-webgl\/dist\/assets\/chronos-[A-Za-z0-9_-]+\.js$/.test(path)));
  assert.ok(relativeFiles.every((path) => !path.split("/").includes("node_modules")));
  assert.ok(relativeFiles.every((path) => !path.split("/").includes("src")));

  const index = await readFile(join(outputDir, "index.html"), "utf8");
  assert.doesNotMatch(index, /src="(?:operation-queue|chronos3d)\.js"/);
  assert.match(index, /fetch\('\/api\/admin\/overview'/);
  assert.match(index, /fetch\('\/api\/admin\/player-recovery'/);
  assert.match(index, /fetch\('\/api\/admin\/terminal-reserve'/);
  assert.match(index, /fetch\(`\/api\/admin\/events\/\$\{encodeURIComponent\(eventId\)\}`/);
  assert.match(index, /fetch\('\/api\/admin\/events\/active'/);
  assert.match(index, /fetch\('\/api\/admin\/events\/active\/runtime'/);
  assert.match(index, /fetch\('\/api\/admin\/events\/active\/start'/);
  assert.match(index, /fetch\('\/api\/admin\/teams'/);
  assert.match(index, /fetch\(`\/api\/admin\/sessions\/\$\{encodeURIComponent\(sessionId\)\}`/);
  assert.match(index, /adminSupports\('managed_start_override'\)/);
  assert.match(index, /PŘIPOJOVACÍ KÓD/);
  assert.match(index, /\/api\/admin\/events\/active\/leaderboard\/finalize/);
  assert.match(index, /\/api\/admin\/sessions\/\$\{encodeURIComponent\(sessionId\)\}\/finalize/);
  assert.match(index, /channel=event&event_id=/);
  assert.match(index, /launchMode = msg\.payload\.launch_mode === 'managed'/);
  assert.match(index, /onclick="toggleDisplayLeaderboard\(\)"/);
  assert.match(index, /\/api\/admin\/sessions\/\$\{encodeURIComponent\(sessionId\)\}\/support/);
  assert.match(index, /runCloudflareAdminAction\(sessionId,'extend',\{minutes\}\)/);
  assert.match(index, /runCloudflareAdminAction\(sessionId,'end',\{reason\}\)/);
  assert.match(index, /runCloudflareAdminAction\(sessionId,'score-adjustment',\{delta,reason\}\)/);
  assert.match(index, /runCloudflareAdminAction\(sessionId,'checkpoint',\{checkpoint_id:checkpointId,status,penalty_preset:presetId\}\)/);
  assert.match(index, /runCloudflareAdminAction\(sessionId,'game-reset',\{puzzle_id:puzzleId\}\)/);
  assert.match(index, /fetch\('\/api\/admin\/scenario-play-modes'/);
  assert.match(index, /operation_id:crypto\.randomUUID\?\.\(\).*game-player-/);
  assert.match(index, /adminCapabilityValues\('checkpoint_states'\)/);
  assert.match(index, /adminCapabilityValues\('game_reset_adapters'\)/);
  assert.match(index, /adminCapabilityValues\('game_player_actions'\)/);
  assert.match(index, /adminCapabilityValues\('actions'\)/);
  assert.match(index, /adminCapabilityValues\('http_actions'\)/);
  assert.match(index, /\/api\/admin\/terminal-catalog/);
  assert.doesNotMatch(index, /cloudflare_limited/);
  assert.match(index, /!team\.game_completed && !team\.administratively_ended/);
  assert.match(index, /\/api\/admin\/sessions\/\$\{encodeURIComponent\(adminSpectatingSession\)\}\/spectate\?player_id=/);
  assert.match(index, /ZOBRAZIT HRÁČE/);
  assert.match(index, /const spectatorView = adminModeRequested && Boolean\(adminSpectatingSession\)/);
  assert.match(index, /if \(!spectatorView\) \{\s*sessionId = payload\.session_id;/);
  assert.match(index, /id="event-daily-windows"/);
  assert.match(index, /daily_windows:eventDailyWindowDraft/);
  assert.match(index, /if\(Array\.isArray\(msg\.payload\.start_queue\)\)runtimeStartQueue = msg\.payload\.start_queue/);
  assert.match(index, /msg\.type === 'queue\.auto_started'/);
  assert.match(index, /Authorization:`Bearer \$\{token\}`/);
  assert.match(index, /type:'lobby\.leave'/);
  assert.match(index, /msg\.type === 'lobby\.left'/);
  assert.match(index, /TRVALE OPUSTIT HRU/);
  assert.match(index, /id="lobby-no-games"/);
  const lobbyTypeFunction = index.match(/function lobbyTypesForGames\(games\) \{[^\n]+\}/)?.[0];
  assert.ok(lobbyTypeFunction, "Lobby neobsahuje filtr dostupných typů her.");
  const lobbyTypesForGames = new Function("games", `${lobbyTypeFunction};return lobbyTypesForGames(games);`);
  assert.deepEqual(lobbyTypesForGames([]), []);
  assert.deepEqual(lobbyTypesForGames([{ lobby_types: ["geo"] }]), ["geo"]);
  assert.deepEqual(
    lobbyTypesForGames([{ lobby_types: ["on_site_qr", "online_doom"] }, { lobby_types: ["geo"] }]),
    ["online_doom", "on_site_qr", "geo"],
  );
  const display = await readFile(join(outputDir, "display.html"), "utf8");
  const extractFunction = (name) => {
    const match = display.match(new RegExp(`function ${name}\\(\\)\\{[^\\n]+\\}`));
    assert.ok(match, `Veřejná nástěnka neobsahuje funkci ${name}.`);
    return match[0];
  };
  const filterLeaderboard = new Function(
    "leaderboard",
    "event",
    "selectedGameId",
    `${extractFunction("visibleLeaderboard")};return visibleLeaderboard();`,
  );
  const leaderboardFixture = [
    { id: "matching", event_id: "event-a", scenario_id: "game-a", leaderboard_enabled: true, competition_role: "primary" },
    { id: "other-game", event_id: "event-a", scenario_id: "game-b", leaderboard_enabled: true, competition_role: "competitive" },
    { id: "other-event", event_id: "event-b", scenario_id: "game-a", leaderboard_enabled: true, competition_role: "primary" },
    { id: "disabled", event_id: "event-a", scenario_id: "game-a", leaderboard_enabled: false, competition_role: "primary" },
    { id: "side", event_id: "event-a", scenario_id: "game-a", leaderboard_enabled: true, competition_role: "side" },
  ];
  assert.deepEqual(
    filterLeaderboard(leaderboardFixture, { id: "event-a" }, "game-a").map((entry) => entry.id),
    ["matching"],
  );
  assert.deepEqual(
    filterLeaderboard(leaderboardFixture, { id: "event-a" }, "game-b").map((entry) => entry.id),
    ["other-game"],
  );

  const filterAnnouncements = new Function(
    "announcements",
    "event",
    "selectedGameId",
    `${extractFunction("activeAnnouncements")};return activeAnnouncements();`,
  );
  const announcements = filterAnnouncements([
    { text: "Pro všechny", published: true },
    { text: "Správný event a hra", published: true, event_id: "event-a", game_id: "game-a" },
    { text: "Jiný event", published: true, event_id: "event-b", game_id: "game-a" },
    { text: "Jiná hra", published: true, event_id: "event-a", game_id: "game-b" },
    { text: "Koncept", published: false, event_id: "event-a", game_id: "game-a" },
  ], { id: "event-a" }, "game-a");
  assert.deepEqual(announcements.map((item) => item.text), ["Pro všechny", "Správný event a hra"]);
  const serviceWorker = await readFile(join(outputDir, "sw.js"), "utf8");
  const workerVersion = serviceWorker.match(/const CACHE_NAME = 'escape-bot-([a-f0-9]{12})';/)?.[1];
  const clientVersion = index.match(/const APP_BUILD_VERSION = '([a-f0-9]{12})';/)?.[1];
  assert.ok(workerVersion);
  assert.equal(clientVersion, workerVersion);
  assert.match(index, /const AVAILABILITY_BOOTSTRAP_TIMEOUT_MS = 30000;/);
  assert.match(index, /PROVOZNÍ STAV SE NEPODAŘILO NAČÍST/);
  assert.match(index, /retryAvailabilityBootstrap/);
  assert.match(index, /updateClientApplication/);
  for (const match of serviceWorker.matchAll(/"\.\/([^"?]+)"/g)) {
    if (match[1] === "") continue;
    assert.ok(relativeFiles.includes(match[1]), `Precache odkaz ${match[1]} neexistuje.`);
  }

  const runtimeCatalog = JSON.parse(
    await readFile(join(outputDir, "runtime-catalog.json"), "utf8"),
  );
  assert.ok(runtimeCatalog.some((game) => game.id === "chronos_online"));
  assert.ok(
    runtimeCatalog.find((game) => game.id === "chronos_online").lobby_types.includes("online_doom"),
  );
  const chronosScenario = JSON.parse(
    await readFile(join(outputDir, "scenarios", "chronos_online.json"), "utf8"),
  );
  assert.equal(chronosScenario.id, "chronos_online_rescue");
  assert.match(chronosScenario.phases.searching_lost.enter_message.text, /Výzkumného ústavu CHRONOS/);

  for (const path of files) assert.ok((await stat(path)).size <= 25 * 1024 * 1024);
});


test("PWA manifest and mobile icons are shipped in the offline shell", async () => {
  const manifest = JSON.parse(await readFile(join(outputDir, "manifest.json"), "utf8"));
  assert.equal(manifest.display, "standalone");
  assert.equal(manifest.scope, "./");
  const worker = await readFile(join(outputDir, "sw.js"), "utf8");
  for (const size of [192, 512]) {
    const icon = manifest.icons.find(icon => icon.sizes === `${size}x${size}`);
    assert.ok(icon);
    const png = await readFile(join(outputDir, icon.src));
    assert.equal(png.readUInt32BE(16), size);
    assert.equal(png.readUInt32BE(20), size);
    assert.ok(worker.includes(`./${icon.src}`));
  }
  const index = await readFile(join(outputDir, "index.html"), "utf8");
  assert.match(index, /apple-touch-icon" href="icon-180.png"/);
  assert.match(index, /assets\/app\/pwa-install-[a-f0-9]{12}\.js/);
});


test("local engine is a generic optional addon and Podhura is scenario data", async () => {
  const files = (await listFiles(outputDir)).map(path => relative(outputDir, path).split(sep).join("/"));
  assert.ok(!files.some(path => path.startsWith("podhura/")));
  assert.ok(files.includes("checkpoint-engine.mjs"));
  assert.ok(!files.some(path => path.startsWith("offline/")), "Separate offline installer/player must not be shipped");
  for (const module of ["local-game.mjs","offline-map.mjs","offline-contract.mjs"]) assert.ok(files.includes(module));
  const engine = await readFile(join(outputDir, "checkpoint-engine.mjs"), "utf8");
  assert.doesNotMatch(engine, /podhura|riddle_1|length === 6/);
  const catalog = JSON.parse(await readFile(join(outputDir, "runtime-catalog.json"), "utf8"));
  assert.equal(catalog.find(game => game.id === "podhura")?.offline_engine, "required");
  assert.ok(catalog.every(game => ["disabled", "optional", "required"].includes(game.offline_engine)));
  const scenario=JSON.parse(await readFile(join(outputDir,"scenarios/podhura.json"),"utf8"));
  assert.ok(files.includes(scenario.components.map.package.url));
  const rootWorker=await readFile(join(outputDir,"sw.js"),"utf8");
  assert.doesNotMatch(rootWorker,/chronos-webgl\/dist\/assets\/chronos-/);

});


test("browser inline scripts parse completely and PWA installer is included once", async () => {
  for (const path of [resolve(cloudflareDir, "../client/index.html"), join(outputDir, "index.html")]) {
    const html = await readFile(path, "utf8");
    let checked = 0;
    // HTML closes script elements at the first closing tag, even inside JS strings.
    for (const match of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi)) {
      if (/\bsrc\s*=|\btype\s*=\s*["']module["']/i.test(match[1])) continue;
      assert.doesNotThrow(() => new Script(match[2], { filename: path }), `Invalid browser script in ${path}`);
      checked++;
    }
    assert.ok(checked > 0);
    assert.equal((html.match(/<script\b[^>]*src=["'][^"']*pwa-install[^"']*["'][^>]*>/g) || []).length, 1);
  }
});

test('service worker fetches scenario updates from network and only falls back when offline',async()=>{
 const source=await readFile(resolve(cloudflareDir,'../client/sw.js'),'utf8');
 const handlers={};let networkCalls=0,cacheCalls=0,offline=false,status=200;
 const scope={
  self:{addEventListener:(type,handler)=>{handlers[type]=handler;}},URL,
  fetch:async()=>{networkCalls++;if(offline)throw Error('offline');return new Response('current',{status});},
  caches:{match:async()=>{cacheCalls++;return new Response('placeholder');}},
 };
 new Script(source).runInNewContext(scope);
 const request=async(cache='default')=>{
  let response;
  handlers.fetch({request:{url:'https://game.test/scenarios/podhura.json',method:'GET',cache,mode:'cors'},respondWith:promise=>{response=promise;}});
  return await response;
 };
 assert.equal(await(await request()).text(),'current');assert.equal(cacheCalls,0);
 status=404;assert.equal((await request()).status,404);assert.equal(cacheCalls,0);
 offline=true;assert.equal(await(await request()).text(),'placeholder');assert.equal(cacheCalls,1);
 await assert.rejects(request('no-store'),/offline/);assert.equal(cacheCalls,1);
 assert.equal(networkCalls,4);
});

test("Final reference book lists only collected fragments in scenario order", async () => {
  const html = await readFile(join(outputDir, "index.html"), "utf8");
  const render = html.match(/        function renderCollectedFragments\(puzzles\) \{[\s\S]*?\n        \}/)?.[0];
  assert.ok(render);
  const context = { escapeHtml: value => String(value).replaceAll("<", "&lt;") };
  const { runInNewContext } = await import("node:vm");
  const renderFragments = runInNewContext(`${render}; renderCollectedFragments`, context);
  const result = renderFragments([
    {title:"1 — <brána>", status:"solved", fragment:"7318"},
    {title:"2 — Palouček", status:"found", fragment:"45938"},
    {title:"3 — Vrch", status:"solved", fragment:"3617"},
  ]);
  assert.ok(result.includes("&lt;brána>"));
  assert.ok(result.indexOf("7318") < result.indexOf("3617"));
  assert.ok(!result.includes("45938"));
  assert.equal(renderFragments([]), "");
  assert.match(html, /\$\{collectedFragments\}\s*\$\{referenceBook\}/);
});

test("Newest active puzzles precede solved tasks and reference letters stay inside descriptions", async () => {
  const html = await readFile(join(outputDir, "index.html"), "utf8");
  const {runInNewContext} = await import('node:vm');
  const extract = name => html.match(new RegExp(`        function ${name}\\([^]*?\\n        \\}`))?.[0];
  const sort = runInNewContext(`${extract('newestPuzzlesFirst')}; newestPuzzlesFirst`);
  const input = [{id:'old',status:'found',found_at:10},{id:'solved',status:'solved',found_at:30},{id:'new',status:'found',found_at:20}];
  assert.equal(sort(input).map(p=>p.id).join(','), 'new,old,solved');
  assert.equal(input[0].id, 'old');
  const render = runInNewContext(`${extract('renderPuzzleReferenceBook')}; renderPuzzleReferenceBook`, {escapeHtml: x=>String(x).replaceAll('<','&lt;')});
  const book = render([{id:'7318',name:'Bonifác',sin:'Během pouti',sin_highlight_index:0,punishment:'Brána'}]);
  assert.match(book, /<summary>7318 · Bonifác<\/summary><p><b>B<\/b>ěhem pouti/);
  assert.ok(!book.includes('<mark>'));
  const saved = new Map();
  const puzzle = {id:'one',title:'Brána',fragment:'7318',status:'solved'};
  const context = {sessionId:'session',puzzlesState:[puzzle],localStorage:{getItem:k=>saved.get(k),setItem:(k,v)=>saved.set(k,v)},renderPuzzles(){},showNotification(){},escapeHtml:String};
  const note = runInNewContext(`${extract('resultNoteKey')}\n${extract('recordPuzzleResult')}\n${extract('renderResultNote')}; ({recordPuzzleResult,renderResultNote})`,context);
  note.recordPuzzleResult('one');
  assert.match(note.renderResultNote(puzzle), /ZAZNAMENÁNO V NOTESU/);
  assert.equal(JSON.parse(saved.get('escapeBotResultNote:session:one')).fragment,'7318');
});
