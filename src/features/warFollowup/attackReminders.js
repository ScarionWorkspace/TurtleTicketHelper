'use strict';

const crypto = require('node:crypto');
const backend = require('../rosterBackend/rosterBackendClient');
const workflow = require('./workflow');
const plan = require('./attackReminderPlan');
const { buildNotificationPayload, resolveConfiguredChannel } = require('./dashboard');

const MAX_VERIFICATIONS_PER_GUILD_TICK = 4;
const MAX_RETRIES = 3;

function definiteDiscordRejection(error) {
    // Transport failures / 5xx can mean the send succeeded. Retain the claim in
    // that case; only a definite rejection can safely be retried or fall back.
    const status = Number(error?.status ?? error?.httpStatus);
    if (status === 408 || status >= 500) return false;
    return (status >= 400 && status < 500 && status !== 408) || [50007, 50001, 50013, 10003, 10013].includes(Number(error?.code));
}

async function processAttackReminders(client, guildId, rosterData, store, options = {}) {
    const startedAt = Date.now();
    const baseMs = options.now ? new Date(options.now).getTime() : startedAt;
    const clock = options.clock || (() => baseMs + Date.now() - startedAt);
    const config = store.getGuild(guildId).config;
    const result = { planned: 0, sent: [], diagnostics: [] };
    if (!config.enabled || config.features?.attackReminders !== true) return result;
    const cache = options.verificationCache || new Map();
    const maxNotifications = Math.max(0, options.limit ?? 12);
    let verifications = 0;
    const directory = rosterData ? plan.buildReminderDirectory(rosterData) : null;
    const record = store.getGuild(guildId);
    const sources = new Map();
    const publishedSources = plan.rosterWarSources(rosterData);
    if (rosterData) store.retainReminderWars(guildId, publishedSources.map(source => plan.warKey(source.war)));
    // Retain known wars for recovery even when publication or workspace loading
    // fails. A known pointer is only discovery; it never proves pending attacks.
    for (const [key, remembered] of Object.entries(record.observations.reminderWars || {})) {
        const war = plan.normalizeWarDescriptor(remembered.war);
        if (!war) continue;
        if (rosterData && !publishedSources.some(source => plan.warKey(source.war) === key)) continue;
        sources.set(key, { war, ...remembered, snapshot: null });
    }
    for (const source of publishedSources) {
        const key = plan.warKey(source.war), previous = record.observations.reminderWars?.[key] || {};
        const identities = {};
        for (const tag of source.tags) if (directory[tag]) identities[tag] = directory[tag];
        sources.set(key, { ...previous, ...source, identities,
            observedAt: source.snapshot?.observedAt || '', authoritativeObservation: Boolean(source.snapshot?.state === 'inwar') });
    }

    for (const [key, source] of sources) {
        Object.assign(source, store.getReminderWarEvidence(key));
        if (source.snapshot && ['inwar', 'warended'].includes(source.snapshot.state)) {
            source.evidenceWarEnded ||= source.snapshot.state === 'warended';
            if (source.evidenceAttacksAllowed && source.evidenceAttacksAllowed !== source.snapshot.attacksAllowed) source.evidenceConflict = true;
            source.evidenceAttacksAllowed ||= source.snapshot.attacksAllowed;
            for (const [tag, member] of Object.entries(source.snapshot.byTag)) {
                source.maxAttacksByTag[tag] = Math.max(source.maxAttacksByTag[tag] || 0, member.attacksUsed);
            }
        }
        // Remember active/preparation pointers even before the reminder windows
        // so a later publication outage does not prevent final-window recovery.
        const saved = record.observations.reminderWars?.[key];
        if (['inwar', 'preparation'].includes(source.war.state) && workflow.parseMs(source.war.endTime) > clock() &&
            (!saved || saved.observedAt !== source.observedAt || JSON.stringify(saved.identities) !== JSON.stringify(source.identities) ||
                JSON.stringify(saved.maxAttacksByTag) !== JSON.stringify(source.maxAttacksByTag) || saved.evidenceConflict !== source.evidenceConflict ||
                saved.evidenceWarEnded !== source.evidenceWarEnded)) {
            store.setReminderWar(guildId, key, source);
        }
    }
    // Give the wars ending soonest priority, while remembering every pointer
    // even if delivery or verification capacity is exhausted this tick.
    const orderedSources = Array.from(sources).sort((a, b) =>
        workflow.parseMs(a[1].war.endTime) - workflow.parseMs(b[1].war.endTime));
    for (const [key, source] of orderedSources) {
        if (result.planned >= maxNotifications || verifications >= MAX_VERIFICATIONS_PER_GUILD_TICK) break;
        const nowMs = clock(), window = plan.eligibleReminder(source.war.endTime, nowMs);
        if (!window) continue;
        const observedMs = workflow.parseMs(source.observedAt);
        const freshOpportunity = source.authoritativeObservation && observedMs <= nowMs &&
            plan.eligibleReminder(source.war.endTime, observedMs) && observedMs > workflow.parseMs(source.handledObservedAt);
        const recoveryOpportunity = window.minutes === 120 && source.handledWindow !== 120;
        if (!freshOpportunity && !recoveryOpportunity && !source.pending) continue;
        const attemptKey = `${window.minutes}:${source.observedAt || 'recovery'}`;
        if (source.attemptKey !== attemptKey) Object.assign(source, { attemptKey, failures: 0, nextAttemptAt: '', pending: false });
        if (source.failures >= MAX_RETRIES || workflow.parseMs(source.nextAttemptAt) > nowMs) continue;
        source.checkedAt = new Date(nowMs).toISOString();
        // Save the pointer before network work so it remains recoverable.
        store.setReminderWar(guildId, key, source);
        const identities = directory || source.identities;
        if (!Object.keys(source.identities || {}).length) {
            Object.assign(source, { lastResult: 'no-linked-participants', handledObservedAt: source.observedAt,
                handledWindow: window.minutes, pending: false });
            store.setReminderWar(guildId, key, source);
            continue;
        }

        async function verifiedSnapshot() {
            let cached = cache.get(key);
            if (cached?.pending) {
                await cached.pending;
                cached = cache.get(key);
            }
            if (cached?.error) throw cached.error;
            let snapshot = cached?.snapshot;
            if (!snapshot || clock() - workflow.parseMs(snapshot.observedAt) > plan.VERIFICATION_MAX_AGE_MS) {
                verifications++;
                if (verifications > MAX_VERIFICATIONS_PER_GUILD_TICK) throw new Error('verification-budget-exhausted');
                try {
                    const pending = (options.verifyWar || backend.verifyAttackReminderWar)(source.war);
                    cache.set(key, { pending });
                    const response = await pending;
                    snapshot = plan.normalizeReminderSnapshot(response?.snapshot);
                    if (!snapshot || ['mode', 'clanTag', 'warId'].some(field => snapshot[field] !== source.war[field])) throw new Error(response?.reason || 'invalid-verification');
                    cache.set(key, { snapshot });
                } catch (error) {
                    cache.set(key, { error });
                    throw error;
                }
            }
            const age = clock() - workflow.parseMs(snapshot.observedAt);
            if (age < 0 || age > plan.VERIFICATION_MAX_AGE_MS) throw new Error('expired-verification');
            if (['mode', 'clanTag', 'warId'].some(field => snapshot[field] !== source.war[field])) throw new Error('war-identifier-mismatch');
            const evidence = store.getReminderWarEvidence(key);
            if (evidence.evidenceConflict || (evidence.evidenceWarEnded && snapshot.state !== 'warended') ||
                (evidence.evidenceAttacksAllowed && evidence.evidenceAttacksAllowed !== snapshot.attacksAllowed) ||
                Object.entries(evidence.maxAttacksByTag).some(([tag, used]) => !snapshot.byTag[tag] || snapshot.byTag[tag].attacksUsed < used)) {
                throw new Error('regressed-war-evidence');
            }
            Object.assign(source, { evidenceAttacksAllowed: snapshot.attacksAllowed,
                evidenceWarEnded: evidence.evidenceWarEnded || snapshot.state === 'warended',
                maxAttacksByTag: Object.fromEntries(Object.entries(snapshot.byTag).map(([tag, member]) => [tag, member.attacksUsed])) });
            if (evidence.evidenceAttacksAllowed !== source.evidenceAttacksAllowed ||
                evidence.evidenceWarEnded !== source.evidenceWarEnded ||
                JSON.stringify(evidence.maxAttacksByTag) !== JSON.stringify(source.maxAttacksByTag)) {
                store.setReminderWar(guildId, key, source);
            }
            return snapshot;
        }

        function currentConfig() {
            const live = store.getGuild(guildId).config;
            return live.enabled && live.features?.attackReminders === true && live.updatedAt === config.updatedAt ? live : null;
        }

        async function sendTo(target, userId, fallback) {
            const snapshot = await verifiedSnapshot();
            if (!currentConfig()) return 'configuration-changed';
            const notification = plan.buildReminderNotifications(snapshot, identities, store.getReminderRecord(guildId), clock(), source.rosterIds)
                .find(value => value.recipientUserId === userId);
            if (!notification) return 'no-longer-pending';
            if (fallback) {
                notification.content = `<@${userId}>`;
                notification.allowedUserIds = [userId];
            }
            const claimed = store.claimDeliveries(guildId, notification.consumeKeys, { at: new Date(clock()), endTime: snapshot.endTime });
            if (!claimed) return 'already-delivered';
            try {
                const payload = { ...buildNotificationPayload(notification), enforceNonce: true,
                    nonce: crypto.createHash('sha256').update(notification.key).digest('hex').slice(0, 24) };
                const message = await target.send(payload);
                store.recordDeliveries(guildId, notification.consumeKeys, { messageId: message?.id, disposition: 'sent', at: new Date(clock()), endTime: snapshot.endTime });
                result.sent.push(notification.key);
                return 'sent';
            } catch (error) {
                if (definiteDiscordRejection(error)) {
                    store.removeDeliveries(guildId, claimed);
                    throw error;
                }
                store.recordDeliveries(guildId, notification.consumeKeys, { disposition: 'attack-uncertain', at: new Date(clock()), endTime: snapshot.endTime });
                result.diagnostics.push({ war: key, reason: 'uncertain-discord-delivery' });
                return 'uncertain';
            }
        }

        try {
            const snapshot = await verifiedSnapshot();
            const verifiedWindow = plan.eligibleReminder(snapshot.endTime, clock());
            const notifications = plan.buildReminderNotifications(snapshot, identities, store.getReminderRecord(guildId), clock(), source.rosterIds);
            const recipients = notifications.slice(0, maxNotifications - result.planned);
            let deliveryFailed = false;
            for (const notification of recipients) {
                if (!currentConfig()) { source.lastResult = 'configuration-changed'; break; }
                result.planned++;
                try {
                    const user = await client?.users?.fetch?.(notification.recipientUserId);
                    if (!user?.send) throw Object.assign(new Error('Discord user unavailable'), { code: 10013 });
                    await sendTo(user, notification.recipientUserId, false);
                } catch (error) {
                    if (Number(error?.code) !== 50007) { deliveryFailed = true; continue; }
                    const live = currentConfig();
                    const fallbackId = live?.attackReminderChannelId;
                    const hubId = store.getGuild(guildId).moderationHub.channelId;
                    if (!fallbackId || fallbackId === live.channelId || fallbackId === hubId) { deliveryFailed = true; continue; }
                    try {
                        const channel = await resolveConfiguredChannel(client, guildId, fallbackId);
                        await sendTo(channel, notification.recipientUserId, true);
                    } catch { deliveryFailed = true; }
                }
            }
            source.pending = deliveryFailed || recipients.length < notifications.length;
            source.lastResult = source.pending ? 'delivery-deferred' : notifications.length ? 'verified-and-processed' : 'verified-no-pending-attacks';
            if (source.pending) {
                source.failures = deliveryFailed ? (source.failures || 0) + 1 : 0;
                source.nextAttemptAt = new Date(clock() + 5 * 60_000 * Math.max(1, source.failures)).toISOString();
            } else {
                source.handledObservedAt = source.observedAt;
                source.handledWindow = verifiedWindow?.minutes || window.minutes;
                source.failures = 0;
                source.nextAttemptAt = '';
            }
        } catch {
            source.failures = (source.failures || 0) + 1;
            source.pending = true;
            source.nextAttemptAt = new Date(clock() + 5 * 60_000 * source.failures).toISOString();
            source.lastResult = 'verification-failed';
            result.diagnostics.push({ war: key, reason: source.lastResult });
        }
        store.setReminderWar(guildId, key, source);
    }
    return result;
}

module.exports = { processAttackReminders, definiteDiscordRejection };
