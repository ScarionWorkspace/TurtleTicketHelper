'use strict';

const workflow = require('./workflow');
const service = require('./service');
const { isPlayerReplyCaptureEnabled, warFollowupStateStore } = require('./stateStore');
const { resolveConfiguredChannel, isPrivateStaffChannel } = require('./dashboard');
const { prepareContactMessage } = require('./contactMessages');
const { executeMutation } = require('./mutationOutbox');
const { isStaffMember } = require('../permissions/staffPermissions');

const DISCORD_USER_ID_PATTERN = /^\d{17,20}$/;
const MAX_RESPONSE_LENGTH = 2000;
const RECEIPT = 'Thanks — your response was forwarded to the moderation team.';

function text(value) {
    return value == null ? '' : String(value);
}

function cleanInline(value, maxLength = 120) {
    return text(value)
        .replace(/[`*_~|>\[\]\\]/g, '\\$&')
        .replace(/@/g, '@\u200b')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, maxLength);
}

function cleanMessage(value, maxLength = 700) {
    return text(value)
        .replace(/[`*_~|>\[\]\\]/g, '\\$&')
        .replace(/@/g, '@\u200b')
        .replace(/\r\n?/g, '\n')
        .replace(/[ \t]+/g, ' ')
        .replace(/\n{3,}/g, '\n\n')
        .trim()
        .slice(0, maxLength);
}

function conversationExcerpt(caseValue) {
    const messages = Array.isArray(caseValue?.conversation) ? caseValue.conversation.slice(-4) : [];
    if (!messages.length) return `**Player replied**\n${cleanMessage(caseValue?.playerResponse, 1200)}`;
    return messages.map(message => {
        const staff = message?.direction === 'staff';
        const label = staff ? `Sent by ${cleanInline(message?.actor || 'Staff')}` : 'Player replied';
        const when = workflow.formatDate(message?.at);
        return `**${label}${when ? ` · ${when}` : ''}**\n${cleanMessage(message?.text)}`;
    }).join('\n\n').slice(0, 3000);
}

function responseText(message) {
    const content = text(message?.content).trim();
    const attachments = message?.attachments?.values
        ? Array.from(message.attachments.values())
            .map(attachment => cleanInline(attachment?.name || 'attachment', 160))
            .filter(Boolean)
        : [];
    const attachmentNote = attachments.length
        ? `[Player sent ${attachments.length === 1 ? 'an attachment' : `${attachments.length} attachments`}: ${attachments.join(', ')}]`
        : '';
    return [content, attachmentNote].filter(Boolean).join('\n\n').slice(0, MAX_RESPONSE_LENGTH);
}

function isDirectMessage(message) {
    return Boolean(message && !message.guildId && message.author?.bot !== true);
}

function matchingCases(workspace, discordId, referencedMessageId = '') {
    const nowMs = Date.now();
    const referencedId = text(referencedMessageId).trim();
    const candidates = (workspace?.work?.items || [])
        .filter(item => {
            const itemId = text(item?.player?.discordId || item?.case?.discordId).trim();
            const automaticIds = Array.isArray(item.case?.automationDmMessageIds) ? item.case.automationDmMessageIds : [];
            const messageIds = [item.case?.dmMessageId, item.case?.contactReminderMessageId, ...automaticIds];
            const exactReply = Boolean(referencedId && messageIds
                .map(value => text(value).trim())
                .includes(referencedId));
            const captureWindowOpen = workflow.parseMs(item.case?.replyCaptureUntil) >= nowMs;
            const policyCapture = !!item.case?.policy && (item.case.automationVersion === 2 ||
                item.case.policy.replyMode || automaticIds.length);
            const captureState = item.status === 'waiting' ||
                (['automated_checkin', 'automated_warning'].includes(item.case?.contactPurpose) &&
                    ['watching', 'needs_dm'].includes(item.status)) ||
                (['needs_review', 'closed', 'dismissed'].includes(item.status) && (captureWindowOpen || (!policyCapture && exactReply))) ||
                (policyCapture && captureWindowOpen && ['needs_dm', 'watching'].includes(item.status));
            const currentBotDm = item.case?.dmDeliveryMode === 'bot' &&
                DISCORD_USER_ID_PATTERN.test(text(item.case?.dmMessageId).trim()) &&
                workflow.parseMs(item.case?.dmSentAt) > 0;
            const priorAutomaticDm = ['automated_checkin', 'automated_warning'].includes(item.case?.contactPurpose) &&
                automaticIds.length > 0 && workflow.parseMs(item.case?.automationLastDmAt) > 0;
            const priorPolicyDm = policyCapture && captureWindowOpen && automaticIds.length > 0;
            return itemId === discordId && (!item.case?.policy?.discordId || item.case.policy.discordId === discordId) &&
                captureState &&
                (['general', 'automated_checkin', 'automated_warning'].includes(item.case?.contactPurpose) || priorPolicyDm) &&
                (currentBotDm || priorAutomaticDm || priorPolicyDm);
        })
        .sort((left, right) => workflow.parseMs(right.case?.automationLastDmAt || right.case?.dmSentAt) -
            workflow.parseMs(left.case?.automationLastDmAt || left.case?.dmSentAt));
    return referencedId
        ? candidates.filter(item => [item.case?.dmMessageId, item.case?.contactReminderMessageId,
            ...(Array.isArray(item.case?.automationDmMessageIds) ? item.case.automationDmMessageIds : [])]
            .map(value => text(value).trim())
            .includes(referencedId))
        : candidates;
}

function ambiguousReplyNotice(candidatesRaw) {
    const candidates = Array.isArray(candidatesRaw) ? candidatesRaw : [];
    const accounts = candidates.slice(0, 10).map(item => {
        const name = cleanInline(item?.player?.name || item?.case?.name || item?.tag, 80);
        const tag = cleanInline(workflow.normalizeTag(item?.tag), 24);
        return `- ${name} (${tag})`;
    });
    const remaining = Math.max(0, candidates.length - accounts.length);
    return [
        "I couldn't tell which account your response is about because more than one linked account has an open conversation:",
        '',
        accounts.join('\n'),
        remaining ? `- and ${remaining} more` : '',
        '',
        "Please use Discord's Reply action on the relevant bot message and send your response again. Nothing was added to either case."
    ].filter((line, index, all) => line || (index > 0 && all[index - 1] !== '')).join('\n').slice(0, 2000);
}

function notificationDestinations(preference) {
    const mode = text(preference?.notificationMode).trim().toLowerCase();
    if (mode === 'dm') return ['dm'];
    if (mode === 'both') return ['channel', 'dm'];
    return ['channel'];
}

function normalizeDisplayName(value) {
    return text(value).replace(/\s+/g, ' ').trim().toLocaleLowerCase('en');
}

function legacyDmSenderId(item, guildRecord) {
    const explicitId = text(item.case?.dmSentByDiscordId).trim();
    if (DISCORD_USER_ID_PATTERN.test(explicitId)) return explicitId;
    const activity = Array.isArray(item.case?.activity) ? item.case.activity : [];
    const dmActivity = [...activity].reverse().find(entry => entry?.type === 'dm_sent');
    const senderName = normalizeDisplayName(item.case?.dmSentByName || dmActivity?.actor);
    if (!senderName) return '';
    const matches = Object.values(guildRecord?.moderators || {}).filter(moderator =>
        DISCORD_USER_ID_PATTERN.test(text(moderator?.discordId).trim()) &&
        normalizeDisplayName(moderator?.displayName) === senderName
    );
    return matches.length === 1 ? text(matches[0].discordId).trim() : '';
}

function replyNotificationPlan(item, guildRecord) {
    const plans = new Map();
    const ownerId = text(item.case?.assignedModeratorId).trim();
    const senderId = legacyDmSenderId(item, guildRecord);
    if (DISCORD_USER_ID_PATTERN.test(ownerId)) {
        const preference = guildRecord?.moderators?.[ownerId] || {};
        for (const destination of notificationDestinations(preference)) {
            plans.set(`${ownerId}:${destination}`, { recipientId: ownerId, destination, role: 'owner' });
        }
    } else {
        plans.set('leadership:channel', { recipientId: '', destination: 'channel', role: 'leadership' });
    }
    if (DISCORD_USER_ID_PATTERN.test(senderId)) {
        plans.set(`${senderId}:dm`, { recipientId: senderId, destination: 'dm', role: 'sender' });
    }
    return Array.from(plans.values());
}

function responseNotification(item, plan, staffRoleId) {
    const caseValue = item.case || {};
    const recipientId = text(plan?.recipientId).trim();
    const hasRecipient = DISCORD_USER_ID_PATTERN.test(recipientId);
    const destination = plan?.destination === 'dm' ? 'dm' : 'channel';
    const name = cleanInline(item.player?.name || caseValue.name || item.tag);
    const tag = workflow.normalizeTag(item.tag);
    const mention = hasRecipient ? `<@${recipientId}>` : (DISCORD_USER_ID_PATTERN.test(staffRoleId) ? `<@&${staffRoleId}>` : '');
    const replyContext = plan?.role === 'sender'
        ? 'The player replied to a contact DM you sent.'
        : 'The player replied to the contact DM.';
    const privateDescription = [
        `**${name}** · \`${tag}\``,
        replyContext,
        '',
        '**Recent conversation**',
        conversationExcerpt(caseValue),
        '',
        'Open War Follow Up to review and decide how to proceed.'
    ].join('\n');
    const publicDescription = [
        `**${name}** · \`${tag}\``,
        'The player replied to the contact DM. Open War Follow Up to read the private response and review it.'
    ].join('\n');
    return {
        content: mention,
        embeds: [{
            color: 0x5865f2,
            title: 'Player response received',
            description: destination === 'dm' ? privateDescription : publicDescription,
            timestamp: caseValue.playerResponseAt || undefined,
            footer: { text: 'No automatic decision was made.' }
        }],
        allowedMentions: destination === 'channel'
            ? {
                users: hasRecipient ? [recipientId] : [],
                roles: !hasRecipient && DISCORD_USER_ID_PATTERN.test(staffRoleId) ? [staffRoleId] : []
            }
            : { parse: [] },
    };
}

async function sendReplyNotification(client, guildState, item, message, plan) {
    const guildId = guildState.guildId;
    const record = warFollowupStateStore.getGuild(guildId);
    const recipientKey = text(plan?.recipientId).trim() || 'leadership';
    const destination = plan?.destination === 'dm' ? 'dm' : 'channel';
    const key = `player-response:${guildId}:${text(message.id).trim()}:${recipientKey}:${destination}`;
    if (warFollowupStateStore.hasDelivery(guildId, key)) return false;
    warFollowupStateStore.recordDeliveries(guildId, key, { disposition: 'player-response-pending' });
    try {
        const payload = responseNotification(item, plan, record.config.staffRoleId);
        const strict = !!item.case?.policy;
        if (destination === 'dm') {
            const moderatorId = text(plan?.recipientId).trim();
            if (!DISCORD_USER_ID_PATTERN.test(moderatorId)) throw new Error('The response notification has no reachable moderator.');
            if (strict) {
                const guild = client.guilds?.cache?.get(guildId) || await client.guilds?.fetch(guildId);
                const member = await guild?.members?.fetch(moderatorId);
                if (!member || !isStaffMember(member)) throw new Error('The moderator no longer has verified staff access.');
            }
            const moderator = await client.users.fetch(moderatorId);
            if (!moderator || typeof moderator.send !== 'function') throw new Error('The assigned moderator could not be reached by DM.');
            await moderator.send(payload);
        } else {
            const channel = await resolveConfiguredChannel(client, guildId, record.config.channelId);
            if (strict && !isPrivateStaffChannel(channel)) throw new Error('The configured reply inbox is not private.');
            await channel.send(payload);
        }
        warFollowupStateStore.recordDeliveries(guildId, key, { disposition: 'sent' });
        return true;
    } catch (error) {
        warFollowupStateStore.removeDeliveries(guildId, key);
        throw error;
    }
}

async function notifyStaffOfResponse(client, guildState, item, message) {
    const record = warFollowupStateStore.getGuild(guildState.guildId);
    for (const plan of replyNotificationPlan(item, record)) {
        try {
            await sendReplyNotification(client, guildState, item, message, plan);
        } catch (error) {
            console.error('War Follow Up player response notification failed:', error?.message || String(error));
            if (plan.destination === 'dm') {
                await sendReplyNotification(client, guildState, item, message, { ...plan, destination: 'channel' })
                    .catch(failure => console.error('War Follow Up response fallback failed:', failure?.message || String(failure)));
            }
        }
    }
}

async function recoverReferencedDelivery(workspace, guildState, message, client) {
    const reference = text(message.reference?.messageId).trim();
    if (!reference || workspace.work.settings?.moderationVersion !== 2) return null;
    const candidates = workspace.work.items.filter(item => item.status === 'needs_dm' && item.case?.dmQueueId &&
        item.case.discordId === message.author.id && (!item.case.policy?.guildId || item.case.policy.guildId === guildState.guildId));
    let referencedMessage;
    for (const item of candidates) {
        const queueId = item.case.dmQueueId;
        const key = `queued-player-dm:${guildState.guildId}:${item.tag}:${queueId}`;
        const delivery = warFollowupStateStore.getDelivery(guildState.guildId, key);
        if (!delivery) continue;
        const expectedText = prepareContactMessage(item.case.dmText, item.case.contactPurpose);
        if (delivery.messageId !== reference) {
            if (delivery.disposition !== 'queued-dm-pending' || !client.user?.id || typeof message.fetchReference !== 'function') continue;
            referencedMessage ??= await message.fetchReference().catch(() => null);
            if (referencedMessage?.author?.id !== client.user.id || referencedMessage.content !== expectedText ||
                !referencedMessage.createdTimestamp || referencedMessage.createdTimestamp < workflow.parseMs(item.case.dmQueuedAt)) continue;
        }
        const updated = await service.mutateCase(item, 'mark_dm_sent', {
            dmQueueId: queueId, dmText: expectedText, dmDeliveryMode: 'bot', dmMessageId: reference,
            dmDeliveredAt: referencedMessage?.createdAt || delivery.at,
            dmSentByDiscordId: item.case.dmQueuedByDiscordId || '',
            dmSentByName: item.case.dmQueuedByName || 'Moderator'
        }, { actor: item.case.dmQueuedByName || 'Moderator', seed: `scheduler:queued-dm-commit:${item.tag}:${queueId}` });
        return { ...item, status: updated.status, case: updated };
    }
    return null;
}

async function publishRetriedPlayerReply(client, result) {
    if (result.record?.action !== 'player_response' || result.record.state !== 'committed' || !result.result) return;
    const guildId = result.guildId;
    const record = warFollowupStateStore.getGuild(guildId);
    const value = result.result;
    const replyId = result.record.request.responseMessageId;
    const item = { tag: value.tag, player: { name: value.name }, case: value };
    if (record.config.enabled) await notifyStaffOfResponse(client, { guildId }, item, { id: replyId });
    const key = `player-response-receipt:${replyId}`;
    if (warFollowupStateStore.hasDelivery(guildId, key)) return;
    warFollowupStateStore.recordDeliveries(guildId, key, { disposition: 'player-response-receipt' });
    const player = await client.users.fetch(result.record.request.responseDiscordId);
    await player.send({ content: RECEIPT, allowedMentions: { parse: [] } });
}

async function handleWarFollowupPlayerReply(message, client) {
    if (!isDirectMessage(message)) return { handled: false, captured: false };
    const discordId = text(message.author?.id).trim();
    const reply = responseText(message);
    if (!DISCORD_USER_ID_PATTERN.test(discordId) || !reply) return { handled: true, captured: false };

    const guilds = warFollowupStateStore.listEnabledGuilds()
        .filter(guildState => isPlayerReplyCaptureEnabled(guildState.config));
    if (!guilds.length) return { handled: true, captured: false };

    let workspace;
    try {
        workspace = await service.loadWorkspace({ forcePrivate: true });
    } catch (error) {
        console.error('War Follow Up could not read cases for a player DM reply:', error?.message || String(error));
        return { handled: true, captured: false };
    }

    let captured = false;
    let ambiguousCandidates = [];
    for (const guildState of guilds) {
        let candidates = matchingCases(workspace, discordId, message.reference?.messageId)
            .filter(item => !item.case.policy?.guildId || item.case.policy.guildId === guildState.guildId);
        if (!candidates.length && message.reference?.messageId) {
            const recovered = await recoverReferencedDelivery(workspace, guildState, message, client).catch(() => null);
            if (recovered) candidates = [recovered];
        }
        if (candidates.length !== 1) {
            if (candidates.length > 1) {
                if (!ambiguousCandidates.length) ambiguousCandidates = candidates;
                console.warn('War Follow Up received an ambiguous player DM reply:', { discordId, guildId: guildState.guildId });
            }
            continue;
        }
        const item = candidates[0];
        try {
            const options = { responseDiscordId: discordId, responseToMessageId: message.reference?.messageId || '' };
            let updated;
            if (workspace.work.settings?.moderationVersion === 2) {
                const request = service.buildPlayerResponseRequest(item, reply, message.id, options);
                const now = new Date().toISOString();
                const saved = warFollowupStateStore.enqueueMutation(guildState.guildId, {
                    id: request.mutationId, action: request.action, tag: item.tag, state: 'pending',
                    actorName: 'Player DM', request, createdAt: now, updatedAt: now
                });
                if (saved.state === 'committed') return { handled: true, captured: true };
                const result = await executeMutation(guildState.guildId, request.mutationId);
                if (result.record?.state === 'pending') return { handled: true, captured: false, deferred: true };
                updated = result.result;
                if (!updated) continue;
                service.invalidatePrivateStateCache();
            } else {
                updated = await service.recordPlayerResponse(item, reply, message.id, options);
            }
            captured = true;
            console.info('War Follow Up captured a player DM reply:', {
                guildId: guildState.guildId,
                discordId,
                tag: item.tag,
                messageId: text(message.id).trim()
            });
            const updatedItem = {
                ...item,
                status: updated?.status || item.status,
                case: updated || item.case
            };
            await notifyStaffOfResponse(client, guildState, updatedItem, message);
            break;
        } catch (error) {
            if (!/not currently awaiting|changed since it was opened|mutation ID was already used/i.test(String(error?.message || error))) {
                console.error('War Follow Up could not record a player DM reply:', error?.message || String(error));
            }
        }
    }

    if (typeof message.channel?.send === 'function') {
        const acknowledgement = captured
            ? RECEIPT
            : (ambiguousCandidates.length ? ambiguousReplyNotice(ambiguousCandidates) : '');
        if (acknowledgement) {
            await message.channel.send({
                content: acknowledgement,
                allowedMentions: { parse: [] }
            }).catch(error => console.error('War Follow Up could not acknowledge a player DM reply:', error?.message || String(error)));
        }
    }
    return { handled: true, captured };
}

module.exports = {
    handleWarFollowupPlayerReply,
    publishRetriedPlayerReply,
    responseText,
    matchingCases,
    ambiguousReplyNotice,
    legacyDmSenderId,
    replyNotificationPlan
};
