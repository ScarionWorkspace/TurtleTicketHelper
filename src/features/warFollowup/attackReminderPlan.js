'use strict';

const workflow = require('./workflow');

const REMINDER_THRESHOLDS = Object.freeze([
    { minutes: 240, label: 'First reminder' },
    { minutes: 120, label: 'Final reminder' }
]);
const VERIFICATION_MAX_AGE_MS = 30_000;

function eligibleReminder(endTime, nowMs) {
    const remaining = workflow.parseMs(endTime) - nowMs;
    if (!(remaining > 0) || remaining > 240 * 60_000) return null;
    return REMINDER_THRESHOLDS[remaining <= 120 * 60_000 ? 1 : 0];
}

function reminderKeys(prefix, minutes) {
    return REMINDER_THRESHOLDS.filter(value => value.minutes >= minutes).map(value => `${prefix}:${value.minutes}m`);
}

function normalizeWarDescriptor(raw) {
    if (!raw || !['regular', 'cwl'].includes(raw.mode)) return null;
    const clanTag = workflow.normalizeTag(raw.clanTag);
    const warId = String(raw.warId || '').trim();
    const endMs = workflow.parseMs(raw.endTime);
    if (!/^#[PYLQGRJCUV0289]{3,15}$/.test(clanTag) || !warId || warId.length > 240 || !endMs ||
        (raw.mode === 'cwl' && !/^#[PYLQGRJCUV0289]{3,15}$/.test(warId)) ||
        (raw.mode === 'regular' && warId.split('|')[0] !== clanTag)) return null;
    return { mode: raw.mode, clanTag, warId, endTime: new Date(endMs).toISOString(),
        state: String(raw.state || '').toLowerCase(), clanName: String(raw.clanName || '').slice(0, 80) };
}

function normalizeReminderSnapshot(raw) {
    const war = normalizeWarDescriptor(raw);
    if (!war || raw.authoritative !== true || raw.complete !== true ||
        !['preparation', 'inwar', 'warended'].includes(war.state) ||
        !workflow.parseMs(raw.observedAt) || !workflow.parseMs(raw.startTime) ||
        workflow.parseMs(raw.startTime) >= workflow.parseMs(war.endTime) ||
        !Number.isInteger(raw.teamSize) || raw.teamSize < 1 || raw.teamSize > 100 ||
        !Number.isInteger(raw.attacksAllowed) || raw.attacksAllowed < 1 || raw.attacksAllowed > 4 ||
        (war.mode === 'cwl' && raw.attacksAllowed !== 1) ||
        !raw.byTag || typeof raw.byTag !== 'object' || Array.isArray(raw.byTag)) return null;
    const byTag = {};
    for (const [key, entry] of Object.entries(raw.byTag)) {
        const tag = workflow.normalizeTag(key);
        if (!/^#[PYLQGRJCUV0289]{3,15}$/.test(tag) || byTag[tag] || !entry ||
            !Number.isInteger(entry.attacksUsed) || entry.attacksUsed < 0 || entry.attacksUsed > raw.attacksAllowed) return null;
        byTag[tag] = { name: String(entry.name || tag).slice(0, 80), attacksUsed: entry.attacksUsed,
            attacksAllowed: raw.attacksAllowed, attacksRemaining: raw.attacksAllowed - entry.attacksUsed };
    }
    if (Object.keys(byTag).length !== raw.teamSize) return null;
    return { ...war, observedAt: new Date(workflow.parseMs(raw.observedAt)).toISOString(),
        startTime: raw.startTime, teamSize: raw.teamSize, attacksAllowed: raw.attacksAllowed,
        authoritative: true, complete: true, byTag };
}

function warKey(war) {
    return `attack-v2:${war.mode}:${workflow.stableRevision(JSON.stringify([war.clanTag, war.warId]))}`;
}

function buildReminderDirectory(rosterData) {
    const identities = {};
    const ambiguous = new Set();
    for (const [key, metric] of Object.entries(rosterData?.playerMetrics?.byTag || {})) {
        const tag = workflow.normalizeTag(key), identity = metric?.identity || {};
        const id = String(identity.discordId || '').trim();
        if (!/^\d{17,20}$/.test(id) ||
            (identity.tag && workflow.normalizeTag(identity.tag) !== tag)) continue;
        if (identities[tag] && identities[tag].discordId !== id) ambiguous.add(tag);
        identities[tag] = { discordId: id };
    }
    for (const tag of ambiguous) delete identities[tag];
    return identities;
}

function rosterWarSources(rosterData) {
    const sources = new Map();
    for (const roster of rosterData?.rosters || []) {
        for (const mode of ['regular', 'cwl']) {
            if (roster.trackingMode && roster.trackingMode !== (mode === 'regular' ? 'regularWar' : 'cwl')) continue;
            const stats = mode === 'regular' ? roster.regularWar : roster.cwlStats;
            const candidate = normalizeReminderSnapshot(stats?.reminderWar);
            const snapshot = candidate?.mode === mode ? candidate : null;
            const pointer = stats?.currentWar;
            const war = snapshot || normalizeWarDescriptor({ mode, clanTag: pointer?.clanTag || roster.connectedClanTag,
                warId: mode === 'cwl' ? pointer?.warTag : pointer?.warKey, state: pointer?.state,
                endTime: pointer?.endTime, clanName: pointer?.clanName || roster.title });
            if (!war) continue;
            if (roster.connectedClanTag && workflow.normalizeTag(roster.connectedClanTag) !== war.clanTag) continue;
            const key = warKey(war), previous = sources.get(key);
            const tags = snapshot ? Object.keys(snapshot.byTag) : Object.keys(stats?.byTag || {}).map(workflow.normalizeTag);
            const source = { war: normalizeWarDescriptor(war), snapshot, tags,
                rosterIds: [...(previous?.rosterIds || []), roster.id] };
            if (previous?.snapshot && (!snapshot || workflow.parseMs(previous.snapshot.observedAt) > workflow.parseMs(snapshot.observedAt))) {
                source.snapshot = previous.snapshot;
                source.war = previous.war;
                source.tags = previous.tags;
            }
            sources.set(key, source);
        }
    }
    return Array.from(sources.values());
}

function alreadyDelivered(record, war, window, userId, rosterIds = []) {
    const prefix = warKey(war);
    if (record?.deliveries?.[`${prefix}:${window.minutes}m:user:${userId}`]) return true;
    // Carry forward the old two-hour and thirty-minute delivery records.
    for (const id of rosterIds) {
        const oldPrefix = `attack:${war.mode}:${[id, war.warId].map(value => workflow.stableRevision(String(value))).join(':')}`;
        const oldWindows = window.minutes === 240 ? [120, 30] : [30];
        if (oldWindows.some(minutes => record?.deliveries?.[`${oldPrefix}:${minutes}m`] ||
            record?.deliveries?.[`${oldPrefix}:${minutes}m:user:${userId}`])) return true;
    }
    return false;
}

function safeInline(value) {
    return String(value).replace(/[`*_~|>\[\]\\]/g, '\\$&').replace(/@/g, '@\u200b').replace(/\s+/g, ' ').slice(0, 100);
}

function buildReminderNotifications(snapshotRaw, identities, record, nowMs, rosterIds = []) {
    const snapshot = normalizeReminderSnapshot(snapshotRaw);
    const window = snapshot?.state === 'inwar' && workflow.parseMs(snapshot.startTime) <= nowMs ? eligibleReminder(snapshot.endTime, nowMs) : null;
    if (!window) return [];
    const users = new Map();
    for (const [tag, current] of Object.entries(snapshot.byTag)) {
        const userId = identities?.[tag]?.discordId;
        if (current.attacksRemaining <= 0 || !/^\d{17,20}$/.test(userId || '')) continue;
        if (!users.has(userId)) users.set(userId, []);
        users.get(userId).push({ tag, ...current });
    }
    const prefix = warKey(snapshot);
    return Array.from(users, ([userId, accounts]) => {
        if (alreadyDelivered(record, snapshot, window, userId, rosterIds)) return null;
        const lines = accounts.slice(0, 40).map(account =>
            `• **${safeInline(account.name)}** · \`${account.tag}\` — ${account.attacksRemaining} ${snapshot.mode === 'cwl' ? 'CWL attack' : 'attack'}${account.attacksRemaining === 1 ? '' : 's'} remaining`);
        if (accounts.length > 40) lines.push(`• +${accounts.length - 40} more accounts.`);
        return { key: `${prefix}:${window.minutes}m:user:${userId}`,
            consumeKeys: reminderKeys(prefix, window.minutes).map(key => `${key}:user:${userId}`),
            kind: `${snapshot.mode}-attack-reminder`, featureKey: 'attackReminders', destination: 'attack-dm',
            recipientUserId: userId, accountTags: accounts.map(account => account.tag), content: '',
            embeds: [{ color: 0xed4245, title: `${safeInline(snapshot.clanName || snapshot.clanTag)} · attacks still open`,
                description: [`The ${snapshot.mode === 'cwl' ? 'CWL war' : 'regular war'} in \`${snapshot.clanTag}\` ends ${workflow.discordRelativeTimestamp(snapshot.endTime)}.`, '', ...lines].join('\n').slice(0, 4000),
                footer: { text: window.label } }], allowedUserIds: [], allowedRoleIds: [] };
    }).filter(Boolean);
}

module.exports = { REMINDER_THRESHOLDS, VERIFICATION_MAX_AGE_MS, eligibleReminder, reminderKeys,
    normalizeWarDescriptor, normalizeReminderSnapshot, warKey, buildReminderDirectory, rosterWarSources,
    alreadyDelivered, buildReminderNotifications };
