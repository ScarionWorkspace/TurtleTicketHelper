'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test, afterEach } = require('node:test');
const { createWarFollowupStateStore } = require('../src/features/warFollowup/stateStore');
const { processAttackReminders } = require('../src/features/warFollowup/attackReminders');
const plan = require('../src/features/warFollowup/attackReminderPlan');
const workflow = require('../src/features/warFollowup/workflow');
const { Client, MessagePayload } = require('discord.js');
const GUILD = '111111111111111111', STAFF = '222222222222222222', FALLBACK = '333333333333333333';
const USER = '444444444444444444', TAG = '#P0LYGQ', ALT = '#P9LYGQ', CLAN = '#2LUCULP';
const NOW = Date.parse('2026-10-05T10:00:00Z');
const directories = [];
afterEach(() => { for (const dir of directories.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });

function snapshot(options = {}) {
    const mode = options.mode || 'cwl';
    const byTag = options.byTag || { [TAG]: { name: 'In-game name', attacksUsed: 0 } };
    return { mode, clanTag: CLAN, clanName: 'Turtle', warId: mode === 'cwl' ? '#YYQUP' : CLAN + '|#9PYLQG|war',
        state: 'inwar', startTime: new Date(NOW - 21 * 3600_000).toISOString(),
        endTime: new Date(NOW + 3 * 3600_000).toISOString(), observedAt: new Date(NOW).toISOString(),
        teamSize: Object.keys(byTag).length, attacksAllowed: mode === 'cwl' ? 1 : 2,
        authoritative: true, complete: true, ...options, byTag };
}

function environment(war = snapshot()) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'verified-war-reminders-'));
    directories.push(directory);
    const filePath = path.join(directory, 'state.json');
    const store = createWarFollowupStateStore({ filePath });
    store.patchConfig(GUILD, { enabled: true, channelId: STAFF, attackReminderChannelId: FALLBACK,
        features: { attackReminders: true } }, new Date(NOW));
    const data = { rosters: [{ id: 'main', connectedClanTag: CLAN, trackingMode: war.mode === 'cwl' ? 'cwl' : 'regularWar',
        [war.mode === 'cwl' ? 'cwlStats' : 'regularWar']: { reminderWar: war } }],
        playerMetrics: { byTag: Object.fromEntries(Object.keys(war.byTag).map(tag => [tag, { identity: { discordId: USER } }])) } };
    const sends = [], fallbackSends = [], requests = [];
    let now = NOW;
    let verified = war;
    const client = { users: { fetch: async () => ({ send: async payload => { sends.push(payload); return { id: USER }; } }) },
        channels: { fetch: async () => ({ guildId: GUILD, isTextBased: () => true, isThread: () => false,
            send: async payload => { fallbackSends.push(payload); return { id: USER }; } }) } };
    const options = { clock: () => now, verifyWar: async request => {
        requests.push(request);
        if (verified instanceof Error) throw verified;
        return { snapshot: { ...verified, observedAt: new Date(now).toISOString() } };
    } };
    return { store, data, client, sends, fallbackSends, requests, options, filePath,
        setNow: ms => { now = ms; }, setVerified: value => { verified = value; },
        run: (extra = {}, payload = data, state = store) => processAttackReminders(client, GUILD, payload, state, { ...options, ...extra }) };
}

test('two refresh-driven windows send once each, with durable dedupe after restart and roster duplication', async () => {
    const e = environment();
    e.data.rosters.push({ ...e.data.rosters[0], id: 'duplicate' });
    await e.run();
    assert.equal(e.sends.length, 1);
    assert.match(e.sends[0].embeds[0].footer.text, /First/);
    assert.match(e.sends[0].embeds[0].description, /In-game name.*#P0LYGQ/);
    await e.run({}, e.data, createWarFollowupStateStore({ filePath: e.filePath }));
    assert.equal(e.sends.length, 1);
    e.setNow(NOW + 2 * 3600_000);
    await e.run();
    assert.equal(e.sends.length, 2);
    assert.match(e.sends[1].embeds[0].footer.text, /Final/);
    await e.run();
    assert.equal(e.sends.length, 2);
    assert.equal(e.requests.length, 2);
});

test('old observations cannot become first reminders as their end time approaches; final recovery verifies live', async () => {
    const e = environment(snapshot({ observedAt: new Date(NOW - 2 * 3600_000).toISOString() }));
    await e.run();
    assert.equal(e.requests.length, 0, 'observation was captured five hours before the end');
    e.setNow(NOW + 2 * 3600_000);
    await e.run({}, null, createWarFollowupStateStore({ filePath: e.filePath }));
    assert.equal(e.sends.length, 1);
    assert.match(e.sends[0].embeds[0].footer.text, /Final/);
});

test('legacy aggregate data is only a discovery pointer and never establishes pending attacks', async () => {
    const e = environment(snapshot({ endTime: new Date(NOW + 3600_000).toISOString() }));
    e.data.rosters[0].cwlStats = { currentWar: { state: 'inwar', clanTag: CLAN, warTag: '#YYQUP', endTime: new Date(NOW + 3600_000).toISOString() },
        byTag: { [TAG]: { currentWarAttackPending: 1 } } };
    e.setVerified(snapshot({ byTag: { [TAG]: { name: 'Done today', attacksUsed: 1 } }, endTime: new Date(NOW + 3600_000).toISOString() }));
    await e.run();
    assert.equal(e.requests.length, 1);
    assert.equal(e.sends.length, 0);
});

test('completed CWL and regular attacks, absent players, preparation and ended wars never receive reminders', async () => {
    for (const [published, verified] of [
        [snapshot(), snapshot({ byTag: { [TAG]: { attacksUsed: 1 } } })],
        [snapshot({ mode: 'regular' }), snapshot({ mode: 'regular', byTag: { [TAG]: { attacksUsed: 2 } } })],
        [snapshot(), snapshot({ byTag: { [ALT]: { attacksUsed: 0 } } })],
        [snapshot(), snapshot({ state: 'preparation' })],
        [snapshot(), snapshot({ state: 'warended' })],
    ]) {
        const e = environment(published); e.setVerified(verified); await e.run();
        assert.equal(e.sends.length + e.fallbackSends.length, 0);
    }
});

test('malformed, mismatched, old and future verification responses fail closed', async () => {
    for (const response of [
        { snapshot: snapshot({ complete: false }) },
        { snapshot: snapshot({ warId: '#YYQUQ' }) },
        { snapshot: snapshot({ byTag: { [TAG]: {} } }) },
        { snapshot: snapshot({ observedAt: new Date(NOW - 31_000).toISOString() }) },
        { snapshot: snapshot({ observedAt: new Date(NOW + 1000).toISOString() }) },
        { snapshot: null },
    ]) {
        const e = environment();
        const result = await e.run({ verifyWar: async () => response });
        assert.equal(e.sends.length + e.fallbackSends.length, 0);
        assert.equal(Object.keys(e.store.getGuild(GUILD).deliveries).length, 0);
        assert.equal(result.diagnostics[0].reason, 'verification-failed');
    }
});

test('a late start consumes both windows and groups only pending alternate accounts', async () => {
    const e = environment(snapshot({ endTime: new Date(NOW + 3600_000).toISOString(), byTag: {
        [TAG]: { name: 'Already done', attacksUsed: 1 }, [ALT]: { name: 'Pending alt', attacksUsed: 0 }
    } }));
    await e.run();
    assert.equal(e.sends.length, 1);
    assert.match(e.sends[0].embeds[0].description, /Pending alt/);
    assert.doesNotMatch(e.sends[0].embeds[0].description, /Already done/);
    assert.equal(Object.keys(e.store.getGuild(GUILD).deliveries).length, 2);
});

test('a verification failure gets only three bounded attempts until a new observation arrives', async () => {
    const e = environment(); e.setVerified(new Error('API unavailable'));
    for (const minutes of [0, 1, 5, 6, 15, 30, 40]) { e.setNow(NOW + minutes * 60_000); await e.run(); }
    assert.equal(e.requests.length, 3);
    assert.equal(e.sends.length, 0);
    const next = snapshot({ observedAt: new Date(NOW + 40 * 60_000).toISOString() });
    e.data.rosters[0].cwlStats.reminderWar = next; e.setVerified(next);
    await e.run();
    assert.equal(e.sends.length, 1);
});

test('verification is repeated immediately before delivery if Discord user lookup takes over thirty seconds', async () => {
    const e = environment();
    e.client.users.fetch = async () => {
        e.setNow(NOW + 31_000); e.setVerified(snapshot({ byTag: { [TAG]: { attacksUsed: 1 } } }));
        return { send: async value => { e.sends.push(value); } };
    };
    await e.run();
    assert.equal(e.requests.length, 2);
    assert.equal(e.sends.length, 0);
});

test('crossing into the final window during delivery consumes both windows', async () => {
    const e = environment(snapshot({ endTime: new Date(NOW + 2 * 3600_000 + 10_000).toISOString() }));
    e.client.users.fetch = async () => { e.setNow(NOW + 20_000); return { send: async value => { e.sends.push(value); return { id: USER }; } }; };
    await e.run();
    assert.match(e.sends[0].embeds[0].footer.text, /Final/);
    assert.equal(Object.keys(e.store.getGuild(GUILD).deliveries).length, 2);
});

test('an ambiguous DM failure retains its claim and never falls back or repeats after restart', async () => {
    const e = environment();
    e.client.users.fetch = async () => ({ send: async () => { throw new Error('Connection reset after send'); } });
    const first = await e.run();
    assert.equal(first.diagnostics[0].reason, 'uncertain-discord-delivery');
    assert.equal(e.fallbackSends.length, 0);
    assert.equal(Object.values(e.store.getGuild(GUILD).deliveries)[0].disposition, 'attack-uncertain');
    await e.run({}, e.data, createWarFollowupStateStore({ filePath: e.filePath }));
    assert.equal(e.fallbackSends.length, 0);
});

test('a definite blocked DM falls back with a fresh check and proper mention', async () => {
    const e = environment();
    e.client.users.fetch = async () => ({ send: async () => { throw Object.assign(new Error('DM blocked'), { code: 50007 }); } });
    await e.run();
    assert.equal(e.fallbackSends.length, 1);
    assert.equal(e.fallbackSends[0].content, `<@${USER}>`);
    assert.equal(e.requests.length, 1, 'one shared verification suffices for a short batch');
});

test('definite final-window rejection preserves the successful first-window delivery', async () => {
    const e = environment(); await e.run();
    e.setNow(NOW + 2 * 3600_000);
    e.client.users.fetch = async () => ({ send: async () => { throw Object.assign(new Error('Permission denied'), { status: 403 }); } });
    await e.run();
    const deliveries = e.store.getGuild(GUILD).deliveries;
    assert.equal(deliveries[`${plan.warKey(snapshot())}:240m:user:${USER}`].disposition, 'sent');
    assert.equal(deliveries[`${plan.warKey(snapshot())}:120m:user:${USER}`], undefined);
});

test('overlapping ticks cannot deliver the same reminder twice', async () => {
    const e = environment();
    const verificationCache = new Map();
    await Promise.all([e.run({ verificationCache }), e.run({ verificationCache })]);
    assert.equal(e.sends.length, 1);
    assert.equal(e.requests.length, 1, 'concurrent batches share the same live read');
});

test('a partial recipient batch resumes without repeating delivered users', async () => {
    const e = environment(snapshot({ byTag: { [TAG]: { attacksUsed: 0 }, [ALT]: { attacksUsed: 0 } } }));
    e.data.playerMetrics.byTag[ALT].identity.discordId = '555555555555555555';
    await e.run({ limit: 1 });
    assert.equal(e.sends.length, 1);
    e.setNow(NOW + 5 * 60_000);
    await e.run({ limit: 1 });
    assert.equal(e.sends.length, 2);
    assert.equal(Object.keys(e.store.getGuild(GUILD).deliveries).length, 2);
    await e.run();
    assert.equal(e.sends.length, 2);
});

test('every known war survives a verification budget limit and remaining wars resume next tick', async () => {
    const e = environment();
    const wars = ['P', 'L', 'Q', 'G', 'R'].map((suffix, index) => snapshot({
        warId: '#YYQU' + suffix, endTime: new Date(NOW + (3 * 3600_000) + index * 1000).toISOString()
    }));
    e.data.rosters = wars.map((war, index) => ({ ...e.data.rosters[0], id: 'war-' + index, cwlStats: { reminderWar: war } }));
    const verifyWar = async request => { e.requests.push(request); return { snapshot: wars.find(war => war.warId === request.warId) }; };
    await e.run({ verifyWar });
    assert.equal(e.requests.length, 4);
    assert.equal(e.sends.length, 4);
    assert.equal(Object.keys(e.store.getGuild(GUILD).observations.reminderWars).length, 5);
    await e.run({ verifyWar });
    assert.equal(e.requests.length, 5);
    assert.equal(e.sends.length, 5);
});

test('a full notification queue still saves war pointers for final recovery during an outage', async () => {
    const e = environment();
    await e.run({ limit: 0 });
    assert.equal(e.requests.length, 0);
    assert.equal(Object.keys(e.store.getGuild(GUILD).observations.reminderWars).length, 1);
    e.setNow(NOW + 2 * 3600_000);
    await e.run({}, null, createWarFollowupStateStore({ filePath: e.filePath }));
    assert.equal(e.sends.length, 1);
    assert.match(e.sends[0].embeds[0].footer.text, /Final/);
});

test('snapshot mode and connected clan mismatches cannot discover a reminder war', async () => {
    for (const mismatch of ['mode', 'clan']) {
        const e = environment();
        if (mismatch === 'mode') e.data.rosters[0].cwlStats.reminderWar = snapshot({ mode: 'regular' });
        else e.data.rosters[0].connectedClanTag = '#9PYLQG';
        await e.run();
        assert.equal(e.requests.length, 0);
        assert.equal(e.sends.length, 0);
    }
});

test('unlinked or ambiguous identities and disabled integrations never send', async () => {
    for (const mode of ['unlinked', 'ambiguous', 'disabled']) {
        const e = environment();
        if (mode === 'unlinked') e.data.playerMetrics.byTag[TAG].identity.discordId = '';
        if (mode === 'ambiguous') e.data.playerMetrics.byTag['p0lygq'] = { identity: { discordId: '555555555555555555' } };
        if (mode === 'disabled') e.store.patchConfig(GUILD, { enabled: false }, new Date(NOW + 1));
        await e.run(); assert.equal(e.sends.length, 0);
    }
});

test('switching tracking mode clears remembered wars and prevents stale cross-mode reminders', async () => {
    const e = environment(snapshot({ mode: 'regular' })); await e.run();
    e.data.rosters[0].trackingMode = 'cwl';
    e.setNow(NOW + 2 * 3600_000);
    await e.run(); await e.run({}, null);
    assert.equal(e.sends.length, 1);
    assert.equal(Object.keys(e.store.getGuild(GUILD).observations.reminderWars).length, 0);
});

test('a configuration change during user lookup prevents delivery', async () => {
    const e = environment();
    e.client.users.fetch = async () => {
        e.store.patchConfig(GUILD, { features: { attackReminders: false } }, new Date(NOW + 1000));
        return { send: async value => e.sends.push(value) };
    };
    await e.run(); assert.equal(e.sends.length, 0);
});

test('live API evidence cannot decrease attacks already present in the published exact war', async () => {
    for (const mode of ['cwl', 'regular']) {
        const done = snapshot({ mode, byTag: { [TAG]: { attacksUsed: mode === 'cwl' ? 1 : 2 } } });
        const e = environment(done);
        e.setVerified(snapshot({ mode, byTag: { [TAG]: { attacksUsed: 0 } } }));
        const result = await e.run();
        assert.equal(e.sends.length, 0);
        assert.equal(result.diagnostics[0].reason, 'verification-failed');
    }
});

test('verified attack completion survives restart and rejects a later API regression', async () => {
    const e = environment();
    e.setVerified(snapshot({ byTag: { [TAG]: { attacksUsed: 1 } } }));
    await e.run();
    const next = NOW + 5 * 60_000;
    e.setNow(next);
    e.data.rosters[0].cwlStats.reminderWar.observedAt = new Date(next).toISOString();
    e.setVerified(snapshot());
    await e.run({}, e.data, createWarFollowupStateStore({ filePath: e.filePath }));
    assert.equal(e.sends.length, 0);
    assert.equal(e.requests.length, 2);
});

test('a changed attack allowance is ambiguous and cannot create a pending attack', async () => {
    const e = environment(snapshot({ mode: 'regular', attacksAllowed: 1, byTag: { [TAG]: { attacksUsed: 1 } } }));
    e.setVerified(snapshot({ mode: 'regular', attacksAllowed: 2, byTag: { [TAG]: { attacksUsed: 1 } } }));
    await e.run();
    assert.equal(e.sends.length, 0);
});

test('several opted-in guilds share durable per-user claims for both reminder windows', async () => {
    const e = environment();
    const secondGuild = '666666666666666666';
    e.store.patchConfig(secondGuild, { enabled: true, channelId: STAFF, features: { attackReminders: true } }, new Date(NOW));
    const verificationCache = new Map();
    await Promise.all([e.run({ verificationCache }),
        processAttackReminders(e.client, secondGuild, e.data, e.store, { ...e.options, verificationCache })]);
    assert.equal(e.sends.length, 1);
    e.setNow(NOW + 2 * 3600_000);
    const restarted = createWarFollowupStateStore({ filePath: e.filePath });
    const finalCache = new Map();
    await Promise.all([e.run({ verificationCache: finalCache }, e.data, restarted),
        processAttackReminders(e.client, secondGuild, e.data, restarted, { ...e.options, verificationCache: finalCache })]);
    assert.equal(e.sends.length, 2, 'one first and one final reminder in total');
});

test('generic notification history pruning cannot forget active reminder claims', async () => {
    const e = environment(); await e.run();
    const key = `${plan.warKey(snapshot())}:240m:user:${USER}`;
    e.store.recordDeliveries(GUILD, Array.from({ length: 2501 }, (_, index) => 'ordinary-' + index), { at: new Date(NOW + 60_000) });
    assert.equal(e.store.getGuild(GUILD).deliveries[key], undefined, 'generic history reached its cap');
    assert.ok(e.store.getReminderRecord(GUILD).deliveries[key], 'independent reminder ledger keeps the claim');
    e.setNow(NOW + 5 * 60_000);
    e.data.rosters[0].cwlStats.reminderWar.observedAt = new Date(NOW + 5 * 60_000).toISOString();
    await e.run({}, e.data, createWarFollowupStateStore({ filePath: e.filePath }));
    assert.equal(e.sends.length, 1);
});

test('legacy delivery state migrates into the shared ledger without replay', async () => {
    const e = environment(); await e.run();
    const legacy = JSON.parse(fs.readFileSync(e.filePath, 'utf8'));
    delete legacy.attackReminderDeliveries;
    fs.writeFileSync(e.filePath, JSON.stringify(legacy));
    const restarted = createWarFollowupStateStore({ filePath: e.filePath });
    const key = `${plan.warKey(snapshot())}:240m:user:${USER}`;
    assert.ok(restarted.getReminderRecord('666666666666666666').deliveries[key]);
    assert.equal(restarted.claimDeliveries('666666666666666666', [key], { at: new Date(NOW) }), null);
});

test('old two-hour delivery records suppress a replay in the new final window', async () => {
    const e = environment(snapshot({ endTime: new Date(NOW + 3600_000).toISOString() }));
    const oldPrefix = `attack:cwl:${workflow.stableRevision('main')}:${workflow.stableRevision('#YYQUP')}`;
    e.store.recordDeliveries(GUILD, `${oldPrefix}:120m:user:${USER}`, { at: new Date(NOW - 60_000) });
    await e.run();
    assert.equal(e.sends.length, 0);
});

test('Discord receives an enforced stable nonce and separate nonces for the intended two windows', async () => {
    const e = environment(); await e.run();
    const client = new Client({ intents: [] });
    try {
        const body = MessagePayload.create({ client }, e.sends[0]).resolveBody().body;
        assert.equal(body.enforce_nonce, true);
        assert.match(body.nonce, /^[a-f0-9]{24}$/);
        e.setNow(NOW + 2 * 3600_000); await e.run();
        assert.notEqual(e.sends[0].nonce, e.sends[1].nonce);
    } finally { await client.destroy(); }
});

test('HTTP timeouts and server failures remain ambiguous even with a blocked-DM error code', async () => {
    for (const status of [408, 503]) {
        const e = environment();
        e.client.users.fetch = async () => ({ send: async () => { throw Object.assign(new Error('Unknown outcome'), { status, code: 50007 }); } });
        await e.run();
        assert.equal(e.fallbackSends.length, 0);
        assert.equal(e.store.getReminderRecord(GUILD).deliveries[`${plan.warKey(snapshot())}:240m:user:${USER}`].disposition, 'attack-uncertain');
    }
});

test('disconnected clans and unknown tracking modes cannot revive retained wars during an outage', async () => {
    for (const invalid of ['clan', 'mode']) {
        const e = environment(); await e.run();
        if (invalid === 'clan') e.data.rosters[0].connectedClanTag = '';
        else delete e.data.rosters[0].trackingMode;
        e.setNow(NOW + 2 * 3600_000);
        await e.run();
        await e.run({}, null);
        assert.equal(e.sends.length, 1);
        assert.equal(Object.keys(e.store.getGuild(GUILD).observations.reminderWars).length, 0);
    }
});

test('a verified ended war cannot regress back to active after a restart', async () => {
    const e = environment();
    e.setVerified(snapshot({ state: 'warended' }));
    await e.run();
    e.setNow(NOW + 2 * 3600_000);
    e.setVerified(snapshot());
    await e.run({}, e.data, createWarFollowupStateStore({ filePath: e.filePath }));
    assert.equal(e.sends.length, 0);
});

test('the reminder ledger suppresses new sends at capacity instead of evicting live claims', async () => {
    const e = environment();
    const root = JSON.parse(fs.readFileSync(e.filePath, 'utf8'));
    root.attackReminderDeliveries = Object.fromEntries(Array.from({ length: 20_000 }, (_, index) => [
        `attack-v2:cwl:${index.toString(36)}:240m:user:${USER}`,
        { at: new Date(NOW).toISOString(), expiresAt: new Date(NOW + 48 * 3600_000).toISOString(), disposition: 'sent' }
    ]));
    fs.writeFileSync(e.filePath, JSON.stringify(root));
    await e.run({}, e.data, createWarFollowupStateStore({ filePath: e.filePath }));
    assert.equal(e.sends.length, 0);
    assert.equal(Object.keys(JSON.parse(fs.readFileSync(e.filePath, 'utf8')).attackReminderDeliveries).length, 20_000);
});

test('a structurally corrupt delivery ledger fails closed rather than forgetting claims', () => {
    const e = environment();
    const root = JSON.parse(fs.readFileSync(e.filePath, 'utf8'));
    root.attackReminderDeliveries = [];
    const contents = JSON.stringify(root);
    fs.writeFileSync(e.filePath, contents);
    const restarted = createWarFollowupStateStore({ filePath: e.filePath });
    assert.throws(() => restarted.getReminderRecord(GUILD), /state is unreadable.*ledger is invalid/);
    assert.equal(fs.readFileSync(e.filePath, 'utf8'), contents);
});
