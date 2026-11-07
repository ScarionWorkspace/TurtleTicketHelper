'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const workflow = require('../src/features/warFollowup/workflow');
const { buildFacts, startDecision, regularProgress, runPolicy } = require('../src/features/warFollowup/policyV2');
const { processQueuedDiscordDms } = require('../src/features/warFollowup/automation');
const service = require('../src/features/warFollowup/service');

const player = { tag: '#P0LYGQ', name: 'Player', clanTag: '#9PYLQG', rosterId: 'main', discordId: '123456789012345678', automaticEligible: true };
const guildId = '234567890123456789';
const day = 24 * 60 * 60 * 1000;
const now = Date.parse('2026-11-18T12:00:00Z');
const ago = days => new Date(now - days * day).toISOString();

function regular(id, preparedDays, endedDays, used, overrides = {}) {
    return {
        warKey: id, authoritative: true,
        moderationTiming: { preparationStartTime: ago(preparedDays), endTime: ago(endedDays) },
        statsByTag: { [player.tag]: { possibleAttacks: 2, usedAttacks: used, missedAttacks: 2 - used } },
        ...overrides
    };
}

function rosterData(wars = {}, cwlStats = null) {
    return {
        rosters: [{ id: 'main', connectedClanTag: player.clanTag,
            warPerformance: { regularWarHistoryByKey: wars }, cwlStats }]
    };
}

function factsFor(data) {
    return buildFacts(data, now).byPlayer.get(`${player.tag}:${player.clanTag}`);
}

test('only exact completed wars and selected CWL rounds count, including a zero-star attack', () => {
    const data = rosterData({
        exact: regular('exact', 4, 2, 1),
        reconstructed: regular('reconstructed', 5, 3, 0, { moderationTiming: null }),
        incomplete: regular('incomplete', 5, 3, 0, { incomplete: true }),
        conflicting: regular('conflicting', 3, 1, 0)
    }, {
        season: '2026-11',
        attackDays: [
            { warTag: '#QPYLQ', roundIndex: 0, state: 'warEnded', verifiedEndedAt: ago(8), starsByTag: { [player.tag]: 0 } },
            { warTag: '#QPYLR', roundIndex: 1, state: 'warEnded', verifiedEndedAt: ago(7), starsByTag: {} },
            { warTag: '#QPYLG', roundIndex: 2, state: 'warEnded', starsByTag: { [player.tag]: -1 } },
            { warTag: '#QPYLJ', roundIndex: 3, state: 'warEnded', verifiedEndedAt: ago(5), starsByTag: { [player.tag]: -1 } }
        ]
    });
    data.rosters.push(rosterData({ conflicting: regular('conflicting', 3, 1, 2) }).rosters[0]);
    const facts = factsFor(data);
    assert.deepEqual(facts.regular.map(war => war.id), ['exact']);
    assert.deepEqual(facts.cwl.map(war => [war.id, war.used]), [['#QPYLQ', 1], ['#QPYLJ', 0]]);
});

test('a quiet single miss, verified repeats, and baseline history produce distinct decisions', () => {
    const data = rosterData({ one: regular('one', 6, 4, 1), two: regular('two', 4, 2, 1) });
    const facts = factsFor(data);
    const workspace = { rosterData: data, work: { settings: workflow.sanitizeSettings({}) } };
    assert.equal(startDecision(player, { ...facts, regular: facts.regular.slice(0, 1) }, workspace, 0, 0, now), null);
    assert.equal(startDecision(player, facts, workspace, Date.parse(ago(3)), 0, now)?.category, 'regular_missed');
    assert.equal(startDecision(player, facts, workspace, Date.parse(ago(1)), 0, now), null);
});

test('a war already in preparation at contact, a clean result, and failed contact prevent a lineup task', () => {
    const data = rosterData({
        before: regular('before', 8, 6, 0),
        afterOne: regular('afterOne', 5, 4, 1),
        afterTwo: regular('afterTwo', 4, 2, 1)
    });
    const settings = workflow.sanitizeSettings({ moderationLineupPauses: true,
        moderationPilotClanTag: player.clanTag, moderationPilotSince: ago(9) });
    const value = { status: 'watching', automationCategory: 'regular_missed', sourceClanTag: player.clanTag,
        automationStartedAt: ago(7), policy: { discordId: player.discordId, checkedInAt: ago(7) } };
    const item = { player, case: value };
    const facts = factsFor(data);
    const ready = regularProgress(item, facts, settings, now);
    assert.equal(ready.action, 'policy_lineup');
    assert.deepEqual(ready.warIds, ['afterOne', 'afterTwo']);
    assert.equal(regularProgress(item, facts, settings, now, false).action, undefined);
    assert.equal(regularProgress({ ...item, case: { ...value, dmDeliveryFailedAt: ago(6) } }, facts, settings, now).action, undefined);
    data.rosters[0].warPerformance.regularWarHistoryByKey.clean = regular('clean', 2, 1, 2);
    assert.equal(regularProgress(item, factsFor(data), settings, now).close, true);
});

test('quiet rollout and a staffed pilot use the same evidence while only the pilot queues outreach', async () => {
    const data = rosterData({ missed: regular('missed', 4, 2, 0) });
    const decisions = [];
    const workspace = {
        rosterData: data, privateState: { cases: [] },
        work: { directory: { byTag: { [player.tag]: player } }, items: [] }
    };
    const store = { initializePolicyBaseline: () => ago(5) };
    const config = { features: { directMessages: true, autoCaseDms: true } };
    for (const staffed of [false, true]) {
        workspace.work.settings = workflow.sanitizeSettings({
            moderationVersion: 2, moderationPilotClanTag: player.clanTag, moderationPilotSince: ago(3)
        });
        await runPolicy(workspace, guildId, config, store, now, {
            canRoute: async () => staffed,
            mutate: async (_item, action, patch) => decisions.push([action, patch.sendAutomaticDm])
        });
    }
    assert.deepEqual(decisions, [['policy_start', false], ['policy_start', true]]);
});

test('an interrupted Discord delivery is reconciled from the existing message without sending it again', async t => {
    const createdAt = new Date();
    const value = {
        tag: player.tag, discordId: player.discordId, status: 'needs_dm', automationVersion: 2,
        automationStage: 'checkin', contactPurpose: 'automated_checkin', dmText: 'Check-in',
        dmQueueId: 'persisted-queue', dmQueuedAt: createdAt.toISOString(), policy: { guildId }
    };
    const workspace = { rosterData: { rosters: [] }, privateState: { settings: { moderationVersion: 2 }, cases: [value] } };
    workspace.work = workflow.buildWorkItems(workspace.rosterData, workspace.privateState);
    let delivery = { disposition: 'queued-dm-pending', at: createdAt.toISOString() };
    const store = {
        getDelivery: () => delivery,
        recordDeliveries: (_guild, _key, record) => { delivery = { ...record, at: createdAt.toISOString() }; }
    };
    const messageId = '345678901234567890';
    const botId = '456789012345678901';
    const client = {
        user: { id: botId },
        users: { fetch: async () => ({
            send: async () => assert.fail('An uncertain send must never be repeated.'),
            createDM: async () => ({ messages: { fetch: async () => new Map([[messageId, {
                id: messageId, author: { id: botId }, content: value.dmText, createdAt, createdTimestamp: createdAt.getTime()
            }]]) } })
        }) }
    };
    const mutate = t.mock.method(service, 'mutateCase', async (_item, action, patch) => {
        assert.equal(action, 'mark_dm_sent');
        assert.equal(patch.dmMessageId, messageId);
        return { ...value, status: 'watching', dmQueueId: '', dmMessageId: messageId };
    });
    const result = await processQueuedDiscordDms(client, guildId, workspace, store, { features: {} });
    assert.equal(result[0].action, 'mark_dm_sent');
    assert.equal(mutate.mock.callCount(), 1);
});
