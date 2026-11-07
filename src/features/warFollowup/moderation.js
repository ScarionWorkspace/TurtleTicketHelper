'use strict';

const { isStaffMember, canTakeAnyWarFollowupCase } = require('../permissions/staffPermissions');
const workflow = require('./workflow');
const service = require('./service');
const automatedCases = require('./automatedCases');
const { runPolicy } = require('./policyV2');

const OPEN_CASE_STATUSES = new Set(['needs_review', 'waiting', 'needs_dm', 'removal_pending', 'hero_down', 'ready']);
const MEMBER_FETCH_CONCURRENCY = 4;
const INACTIVITY_REASSIGN_MS = 72 * 60 * 60 * 1000;
const REASSIGNMENT_COOLDOWN_MS = 24 * 60 * 60 * 1000;

function toText(value) {
    return value == null ? '' : String(value);
}

function moderatorDisplayName(member, fallback = 'Moderator') {
    return toText(member?.displayName || member?.user?.globalName || member?.user?.username || fallback)
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 80) || fallback;
}

function caseClanTag(itemRaw) {
    const item = itemRaw && typeof itemRaw === 'object' ? itemRaw : {};
    return workflow.normalizeTag(item.case?.sourceClanTag || item.player?.clanTag);
}

function isOpenItem(item) {
    return Boolean(item && OPEN_CASE_STATUSES.has(toText(item.status)));
}

async function mapWithConcurrency(items, mapper) {
    const input = Array.isArray(items) ? items : [];
    let nextIndex = 0;
    async function worker() {
        while (nextIndex < input.length) {
            const index = nextIndex;
            nextIndex += 1;
            await mapper(input[index]);
        }
    }
    await Promise.all(Array.from(
        { length: Math.min(MEMBER_FETCH_CONCURRENCY, input.length) },
        () => worker()
    ));
}

function createMemberResolver(guild) {
    const pending = new Map();
    return async discordId => {
        if (pending.has(discordId)) return pending.get(discordId);
        const request = (async () => {
            if (!guild?.members || typeof guild.members.fetch !== 'function') return null;
            const cached = guild.members.cache?.get?.(discordId);
            if (cached) return cached;
            try {
                return await guild.members.fetch({ user: discordId, cache: false, force: true });
            } catch {
                return null;
            }
        })();
        pending.set(discordId, request);
        return request;
    };
}

async function getEligibleModerators(guild, guildRecord, clanTagRaw, options = {}) {
    const clanTag = workflow.normalizeTag(clanTagRaw);
    if (!clanTag && !options.anyClan) return [];
    const resolveMember = options.resolveMember || createMemberResolver(guild);
    const preferences = Object.values(guildRecord?.moderators || {})
        .filter(preference =>
            preference?.accepting === true &&
            (options.anyClan || Array.isArray(preference.clanTags) &&
                preference.clanTags.map(workflow.normalizeTag).includes(clanTag))
        );
    const eligible = [];
    await mapWithConcurrency(preferences, async preference => {
        const member = await resolveMember(preference.discordId);
        if (!member || !isStaffMember(member)) return;
        eligible.push({
            ...preference,
            displayName: moderatorDisplayName(member, preference.displayName || preference.discordId),
            member
        });
    });
    return eligible.sort((left, right) => left.discordId.localeCompare(right.discordId));
}

function openCaseCounts(itemsRaw) {
    const counts = {};
    for (const item of Array.isArray(itemsRaw) ? itemsRaw : []) {
        if (!isOpenItem(item)) continue;
        const moderatorId = toText(item.case?.assignedModeratorId).trim();
        if (moderatorId) counts[moderatorId] = (counts[moderatorId] || 0) + 1;
    }
    return counts;
}

function chooseModerator(eligibleRaw, itemsRaw, options = {}) {
    let candidates = Array.isArray(eligibleRaw) ? eligibleRaw.slice() : [];
    const avoidModeratorId = toText(options.avoidModeratorId).trim();
    if (avoidModeratorId && candidates.some(candidate => candidate.discordId !== avoidModeratorId)) {
        candidates = candidates.filter(candidate => candidate.discordId !== avoidModeratorId);
    }
    const blockedModeratorId = toText(options.blockedModeratorId).trim();
    const blockedUntilMs = workflow.parseMs(options.blockedUntil);
    const nowMs = Number(options.nowMs) || Date.now();
    if (blockedModeratorId && blockedUntilMs > nowMs) {
        candidates = candidates.filter(candidate => candidate.discordId !== blockedModeratorId);
    }
    const counts = openCaseCounts(itemsRaw);
    return candidates.sort((left, right) =>
        (counts[left.discordId] || 0) - (counts[right.discordId] || 0) ||
        (workflow.parseMs(left.lastAssignedAt) || 0) - (workflow.parseMs(right.lastAssignedAt) || 0) ||
        left.discordId.localeCompare(right.discordId)
    )[0] || null;
}

function replaceCase(workspace, caseValue) {
    const cases = Array.isArray(workspace?.privateState?.cases) ? workspace.privateState.cases : [];
    const nextCases = cases.filter(entry => workflow.normalizeTag(entry?.tag) !== workflow.normalizeTag(caseValue?.tag));
    nextCases.push(caseValue);
    workspace.privateState.cases = nextCases;
    workspace.work = workflow.buildWorkItems(workspace.rosterData, workspace.privateState);
    return workspace.work.items.find(item => item.tag === workflow.normalizeTag(caseValue?.tag)) || null;
}

function assignmentPatch(moderator, options = {}) {
    return moderator ? {
        assignedModeratorId: moderator.discordId,
        assignedModeratorName: moderator.displayName,
        handledBy: moderator.displayName,
        assignmentCoverageOverride: options.outsideCoverage === true
    } : {};
}

function isUntouchedAutomaticCase(item) {
    const value = item?.case;
    return Boolean(value?.status === 'needs_review' && !value.automationVersion &&
        !value.dmSentAt && !value.playerResponseAt &&
        (value.activity || []).some(entry => entry.type === 'automatic_case') &&
        (value.activity || []).every(entry => ['automatic_case', 'assigned', 'unassigned'].includes(entry.type)));
}

function automationProblemContinues(category, progress) {
    return category === 'regular_performance' ? progress.problemContinues === true : progress.missed > 0;
}

async function mutateAndReplace(workspace, item, action, patch, seed) {
    const result = await service.mutateCase(item, action, patch, {
        actor: 'War Follow Up',
        seed
    });
    return replaceCase(workspace, result);
}

async function synchronizeModerationCases(guild, guildId, workspaceRaw, store, options = {}) {
    const workspace = workspaceRaw;
    const now = options.now instanceof Date ? options.now : new Date(options.now || Date.now());
    const nowMs = Number.isFinite(now.getTime()) ? now.getTime() : Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const resolveMember = createMemberResolver(guild);
    const config = options.config || store.getGuild(guildId).config;
    const mutations = [];
    const policyV2 = workspace.work.settings.moderationVersion === 2;
    if (policyV2) {
        const record = store.getGuild(guildId);
        const coverage = new Map();
        let fallbackCoverage;
        await runPolicy(workspace, guildId, config, store, nowMs, {
            async canRoute(clanTag) {
                if (options.privateInbox === false) return false;
                if (!coverage.has(clanTag)) {
                    coverage.set(clanTag, await getEligibleModerators(guild, record, clanTag, { resolveMember }));
                }
                if (coverage.get(clanTag).length) return true;
                if (workspace.work.settings.moderationOutreachMode !== 'all') return false;
                fallbackCoverage ??= await getEligibleModerators(guild, record, '', { resolveMember, anyClan: true });
                return fallbackCoverage.length > 0;
            },
            async mutate(item, action, patch) {
                try {
                    await mutateAndReplace(workspace, item, action, patch,
                        `scheduler:${action}:${item.tag}:${item.case?.updatedAt || ''}:${patch.evidenceAt || ''}`);
                    mutations.push({ tag: item.tag, action, moderatorId: '' });
                } catch (error) {
                    if (!/changed since|already open|no longer active|does not qualify|active exception/i.test(error?.message || '')) throw error;
                }
            }
        });
    }

    const tags = Array.from(new Set((workspace?.work?.items || []).map(item => item.tag)));
    let membershipChecked = false;
    for (const tag of tags) {
        let item = workspace.work.items.find(candidate => candidate.tag === tag);
        if (!item) continue;
        const currentPlayer = workspace?.work?.directory?.byTag?.[tag] || null;
        const reopeningForNewEvidence = Boolean(
            item.case &&
            ['closed', 'dismissed'].includes(item.case.status) &&
            item.status === 'needs_review'
        );
        // Preserve the old source on the closed audit record, but choose the
        // new case owner from the clan where the player is currently rostered.
        const clanTag = reopeningForNewEvidence && currentPlayer
            ? workflow.normalizeTag(currentPlayer.clanTag)
            : caseClanTag(item);
        const guildRecord = store.getGuild(guildId);

        if (!policyV2 && item.player?.automaticEligible && isUntouchedAutomaticCase(item)) {
            const category = automatedCases.categoryForItem(item) ||
                (item.case.reasonCodes?.length === 1 ? item.case.reasonCodes[0] : '');
            if (['regular_missed', 'regular_performance', 'cwl_missed'].includes(category)) {
                item = await mutateAndReplace(workspace, item, 'automation_adopt', {
                    automationCategory: category
                }, `scheduler:automation-adopt:${tag}:${item.case.updatedAt}`);
                mutations.push({ tag, action: 'automation_adopt', moderatorId: '' });
            }
        }

        if (!policyV2 && item?.case?.status === 'watching' && ['checkin', 'warning'].includes(item.case.automationStage)) {
            const progress = automatedCases.progressForItem(item, workspace);
            if (progress.ready) {
                const category = item.case.automationCategory;
                const continues = automationProblemContinues(category, progress);
                const stage = item.case.automationStage;
                let action;
                let patch = {};
                if (category === 'regular_performance' && progress.attendanceFailure) {
                    action = 'automation_review';
                    patch = {
                        automationRecommendation: 'removal',
                        automationReason: 'Insufficient attacks across the observation wars require an attendance review by a leader.'
                    };
                } else if (stage === 'checkin' && category === 'regular_missed' && progress.fullMisses >= 2) {
                    action = 'automation_review';
                    patch = {
                        automationRecommendation: 'removal',
                        automationReason: 'Two fully missed regular wars after the check-in require a leader decision.'
                    };
                } else if (!continues) {
                    action = 'automation_clear';
                    patch = {
                        automationReason: 'The observation period completed without another qualifying problem.',
                        evidence: item.currentEvidence
                    };
                } else if (stage === 'checkin') {
                    action = 'automation_warn';
                    const sendAutomaticDm = automatedCases.canSendAutomaticDm(item, workspace, config, now, 'warning');
                    patch = {
                        automationCategory: category,
                        sendAutomaticDm,
                        dmText: sendAutomaticDm ? automatedCases.automaticMessage(item, category, 'warning') : '',
                        evidence: item.currentEvidence
                    };
                } else {
                    action = 'automation_review';
                    const recommendation = category === 'cwl_missed'
                        ? 'review'
                        : (category === 'regular_missed' && !progress.engaged ? 'removal' : 'recovery');
                    patch = {
                        automationRecommendation: recommendation,
                        automationReason: category === 'regular_performance'
                            ? 'Results remained below both review targets across two observation windows of at least six counted attacks.'
                            : category === 'cwl_missed'
                                ? 'A further CWL opportunity was missed after the warning; a leader should review the season context.'
                                : 'Another regular-war attack was missed after the warning.'
                    };
                }
                item = await mutateAndReplace(workspace, item, action, patch,
                    `scheduler:${action}:${tag}:${stage}:${item.case.automationWindowStartAt}`);
                mutations.push({ tag, action, moderatorId: '' });
            }
            if (item?.case?.status === 'watching' || item?.case?.status === 'needs_dm') continue;
        }
        if (['watching', 'needs_dm'].includes(item.case?.status) && ['checkin', 'warning'].includes(item.case.automationStage)) continue;

        const eligible = await getEligibleModerators(guild, guildRecord, clanTag, { resolveMember });

        if (item.case?.status === 'watching' && !['checkin', 'warning'].includes(item.case.automationStage)) {
            if (item.status === 'needs_review' && item.signals?.length) {
                const chosen = chooseModerator(eligible, workspace.work.items, { nowMs });
                item = await mutateAndReplace(workspace, item, 'watch_triggered', {
                    reasonCodes: item.signals.map(signal => signal.reasonCode),
                    triggerSignalIds: item.signalIds,
                    evidence: item.watching?.evidence || item.evidence,
                    ...assignmentPatch(chosen)
                }, `scheduler:watch-triggered:${tag}:${workflow.buildCaseFingerprint(item)}:${chosen?.discordId || 'unassigned'}`);
                if (chosen) store.recordModeratorAssignment(guildId, chosen.discordId, item.case?.assignedAt || nowIso);
                mutations.push({ tag, action: 'watch_triggered', moderatorId: chosen?.discordId || '' });
            } else if (item.status === 'closed' && item.watching?.ready) {
                item = await mutateAndReplace(
                    workspace,
                    item,
                    'watch_complete',
                    { evidence: item.evidence },
                    `scheduler:watch-complete:${tag}:${item.case.updatedAt}:${item.watching.completedWars}`
                );
                mutations.push({ tag, action: 'watch_complete', moderatorId: '' });
            }
        }

        const needsArrival = item?.case?.status === 'hero_down' && item.case.recoveryRequiresArrival &&
            !item.case.recoveryArrivedAt && currentPlayer?.clanTag && currentPlayer.clanTag === item.case.targetClanTag;
        const needsRemovalConfirmation = item?.case?.status === 'removal_pending' && !currentPlayer &&
            (!policyV2 || item.case.removalActionedAt);
        const needsRejoinConfirmation = item?.case?.status === 'removed' && item.removalRejoinDetected && currentPlayer;
        const membershipKey = `policy-membership:${tag}:${Math.floor(nowMs / 3600000)}`;
        const canCheckMembership = !policyV2 || (!membershipChecked && !store.hasDelivery(guildId, membershipKey));
        if (canCheckMembership && policyV2 && (needsArrival || needsRemovalConfirmation || needsRejoinConfirmation)) {
            membershipChecked = true;
            store.recordDeliveries(guildId, membershipKey, { disposition: 'membership-checked' });
        }
        try {
            if (canCheckMembership && needsArrival) {
                item = await mutateAndReplace(workspace, item, 'recovery_arrived', {}, `scheduler:recovery-arrived:${tag}:${item.case.updatedAt}`);
                mutations.push({ tag, action: 'recovery_arrived', moderatorId: '' });
            } else if (canCheckMembership && needsRemovalConfirmation) {
                item = await mutateAndReplace(
                    workspace,
                    item,
                    'removal_confirmed',
                    {},
                    `scheduler:removal-confirmed:${tag}:${item.case.updatedAt}`
                );
                mutations.push({ tag, action: 'removal_confirmed', moderatorId: item.case?.assignedModeratorId || '' });
            } else if (canCheckMembership && needsRejoinConfirmation) {
                item = await mutateAndReplace(workspace, item, 'removal_rejoined', {
                    rejoinRosterId: currentPlayer.rosterId,
                    rejoinRosterTitle: currentPlayer.rosterTitle,
                    rejoinClanTag: currentPlayer.clanTag
                }, `scheduler:removal-rejoined:${tag}:${item.case.removalAbsentObservedAt}:${currentPlayer.rosterId || currentPlayer.clanTag}`);
                mutations.push({ tag, action: 'removal_rejoined', moderatorId: item.case?.assignedModeratorId || '' });
            }
        } catch (error) {
            if (!policyV2 || !/membership|not confirmed|changed since|not eligible/i.test(error?.message || '')) throw error;
        }

        const virtualAutomaticCase = !item.case && item.signals?.length > 0;
        const reopenedAutomaticCase = item.case && ['closed', 'dismissed'].includes(item.case.status) && item.status === 'needs_review';
        if (!policyV2 && (virtualAutomaticCase || reopenedAutomaticCase)) {
            const category = automatedCases.categoryForItem(item);
            const canAutomate = Boolean(category && (!item.case ||
                (item.case.automationVersion === 1 && item.case.automationStage === 'closed')));
            const chosen = canAutomate ? null : chooseModerator(eligible, workspace.work.items, { nowMs });
            const sendAutomaticDm = canAutomate && automatedCases.canSendAutomaticDm(item, workspace, config, now);
            item = await mutateAndReplace(workspace, item, 'create_automatic', {
                sourceRosterId: item.player?.rosterId || '',
                sourceRosterTitle: item.player?.rosterTitle || '',
                sourceClanTag: workflow.normalizeTag(item.player?.clanTag),
                reasonCodes: item.signals.map(signal => signal.reasonCode),
                triggerSignalIds: item.signalIds,
                evidence: item.evidence,
                ...(canAutomate ? {
                    automationStage: 'checkin',
                    automationCategory: category,
                    automationPriorWars: item.reliability?.priorWars || 0,
                    automationMissedThreshold: item.reliability?.regularMissedThreshold || 0,
                    sendAutomaticDm,
                    dmText: sendAutomaticDm ? automatedCases.automaticMessage(item, category, 'checkin') : ''
                } : {}),
                ...assignmentPatch(chosen)
            }, `scheduler:create:${tag}:${workflow.buildCaseFingerprint(item)}:${chosen?.discordId || 'unassigned'}`);
            if (chosen) store.recordModeratorAssignment(guildId, chosen.discordId, item.case?.assignedAt || nowIso);
            mutations.push({ tag, action: 'create_automatic', moderatorId: chosen?.discordId || '' });
        }

        if (!item?.case || !isOpenItem(item)) continue;
        if (['checkin', 'warning'].includes(item.case.automationStage)) continue;

        if (
            item.case.status === 'waiting' &&
            workflow.parseMs(item.case.waitingUntil) > 0 &&
            workflow.parseMs(item.case.waitingUntil) <= nowMs
        ) {
            const botManagedContact = item.case.contactPurpose === 'general' &&
                item.case.dmDeliveryMode === 'bot' &&
                item.case.dmMessageId;
            if (botManagedContact) continue;
            item = await mutateAndReplace(
                workspace,
                item,
                'waiting_due',
                {},
                `scheduler:waiting-due:${tag}:${item.case.waitingUntil}`
            );
            mutations.push({ tag, action: 'waiting_due', moderatorId: item.case?.assignedModeratorId || '' });
        }

        const assignedModeratorId = toText(item.case.assignedModeratorId).trim();
        if (assignedModeratorId) {
            const assignedEligible = eligible.find(candidate => candidate.discordId === assignedModeratorId);
            const assignedMember = item.case.assignmentCoverageOverride === true
                ? await resolveMember(assignedModeratorId)
                : null;
            const validCoverageOverride = Boolean(
                item.case.assignmentCoverageOverride === true &&
                assignedMember &&
                isStaffMember(assignedMember) &&
                canTakeAnyWarFollowupCase(assignedMember)
            );
            const waitingUntilMs = workflow.parseMs(item.case.waitingUntil);
            const hasFutureWaitingFollowup = item.case.status === 'waiting' && waitingUntilMs > nowMs;
            const anchorMs = workflow.parseMs(
                item.case.lastMeaningfulActionAt || item.case.assignedAt || item.case.updatedAt
            );
            const inactiveForMs = anchorMs > 0 ? nowMs - anchorMs : 0;
            const inactivityLimit = policyV2 && item.case.contactStage === 'responded' ? 48 * 60 * 60 * 1000 : INACTIVITY_REASSIGN_MS;
            if ((!assignedEligible && !validCoverageOverride) || (!hasFutureWaitingFollowup && inactiveForMs >= inactivityLimit)) {
                const chosen = chooseModerator(eligible, workspace.work.items, {
                    avoidModeratorId: assignedModeratorId,
                    nowMs
                });
                if (chosen && chosen.discordId !== assignedModeratorId) {
                    item = await mutateAndReplace(
                        workspace,
                        item,
                        'assign_owner',
                        assignmentPatch(chosen),
                        `scheduler:reassign:${tag}:${item.case.updatedAt}:${chosen.discordId}`
                    );
                    store.recordModeratorAssignment(guildId, chosen.discordId, item.case?.assignedAt || nowIso);
                    mutations.push({ tag, action: 'reassign', moderatorId: chosen.discordId });
                } else {
                    const blockedUntil = new Date(nowMs + REASSIGNMENT_COOLDOWN_MS).toISOString();
                    item = await mutateAndReplace(workspace, item, 'unassign_owner', {
                        blockedModeratorId: inactiveForMs >= inactivityLimit ? assignedModeratorId : '',
                        blockedUntil: inactiveForMs >= inactivityLimit ? blockedUntil : ''
                    }, `scheduler:unassign:${tag}:${item.case.updatedAt}:${assignedModeratorId}`);
                    mutations.push({ tag, action: 'unassign', moderatorId: '' });
                }
            }
            continue;
        }

        // Preserve legacy free-text assignments until a leader explicitly
        // replaces them; they cannot be safely mapped to a Discord account.
        if (toText(item.case.handledBy).trim()) continue;
        const chosen = chooseModerator(eligible, workspace.work.items, {
            blockedModeratorId: item.case.assignmentBlockedModeratorId,
            blockedUntil: item.case.assignmentBlockedUntil,
            nowMs
        });
        if (!chosen) continue;
        item = await mutateAndReplace(
            workspace,
            item,
            'assign_owner',
            assignmentPatch(chosen),
            `scheduler:assign:${tag}:${item.case.updatedAt}:${chosen.discordId}`
        );
        store.recordModeratorAssignment(guildId, chosen.discordId, item.case?.assignedAt || nowIso);
        mutations.push({ tag, action: 'assign', moderatorId: chosen.discordId });
    }

    return { workspace, mutations };
}

module.exports = {
    OPEN_CASE_STATUSES,
    INACTIVITY_REASSIGN_MS,
    REASSIGNMENT_COOLDOWN_MS,
    moderatorDisplayName,
    caseClanTag,
    isOpenItem,
    createMemberResolver,
    getEligibleModerators,
    openCaseCounts,
    chooseModerator,
    assignmentPatch,
    replaceCase,
    synchronizeModerationCases
};
