export function coverageBounds(value) {
    if (!value || !['west','south','east','north'].every(key => Number.isFinite(value[key])) || value.west >= value.east || value.south >= value.north || (value.coordinate_system !== 'local' && (value.west < -180 || value.east > 180 || value.south < -85 || value.north > 85))) throw Error('Mapa musí mít platně definovanou oblast pokrytí.');
    return value;
}
export function validateOfflineMap(scenario) {
    const map = scenario.components?.map;
    if (!map?.enabled) return;
    const coverage = coverageBounds(map.coverage);
    for (const point of scenario.world?.checkpoints || []) {
        if (Number.isFinite(point.lat) && Number.isFinite(point.lon) && (point.lat < coverage.south || point.lat > coverage.north || point.lon < coverage.west || point.lon > coverage.east)) throw Error('Stanoviště leží mimo oblast pokrytí mapy.');
    }
    if (scenario.execution?.offline_engine && scenario.execution.offline_engine !== 'disabled') {
        if (scenario.world?.mode !== 'geo') throw Error('Tento typ mapy zatím nepodporuje offline balík.');
        const pack = map.package;
        if (!pack || pack.format !== 'geojson' || typeof pack.url !== 'string' || !/^assets\/[a-zA-Z0-9_./-]+\.geojson$/.test(pack.url) || pack.url.split('/').includes('..') || !/^[a-f0-9]{64}$/.test(pack.sha256 || '')) throw Error('Offline hra s mapou musí definovat mapový balík a jeho kontrolní součet.');
    }
}
export function validateOfflineEvent(scenario, state, event, clientId, now) {
    if (!['optional','required'].includes(scenario.execution?.offline_engine) || scenario.execution.ruleset !== 'checkpoints-v1') throw Error('Hra nepovoluje lokální vyhodnocení.');
    if (!event || event.version !== scenario.version || !['geo.position','puzzle.submit'].includes(event.type)) throw Error('Neplatná verze nebo typ offline události.');
    if (!Number.isFinite(event.at) || event.at > now + 60000 || event.at < (Date.parse(state.flags?.operations_started_at || '') || 0) - 60000) throw Error('Neplatný čas offline události.');
    const previous = state.flags?.offline_sequences?.[clientId] || {sequence:0,at:0};
    if (!Number.isInteger(event.sequence) || event.sequence !== previous.sequence + 1 || event.at < previous.at) throw Error('Offline události musí navazovat bez mezer.');
    if (!event.command || typeof event.command !== 'object') throw Error('Chybí obsah offline události.');
    if (event.type === 'puzzle.submit' && (typeof event.command.puzzle_id !== 'string' || typeof event.command.answer !== 'string' || event.command.answer.length > 500)) throw Error('Neplatná odpověď v offline události.');
    return event;
}
