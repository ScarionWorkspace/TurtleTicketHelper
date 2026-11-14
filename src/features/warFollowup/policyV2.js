'use strict';

const workflow = require('./workflow');

const DAY_MS = 24 * 60 * 60 * 1000;
const OBSERVATION_MS = 30 * DAY_MS;
const RECHECK_MS = 60 * 60 * 1000;
const WAR_TARGET = 3;
const MAX_CHANGES = 8;
const ATTENDANCE_LOOKBACK_MS = 14 * DAY_MS;
const COACHING_LOOKBACK_MS = 18 * DAY_MS;
const CWL_CATEGORIES = new Set(['cwl_missed', 'cwl_performance']);

function addFact(facts, playerTag, fact) {
    if (!playerTag) return;
    const slot = fact.season ? `${fact.season}:${fact.round}` : fact.id;
    const key = `${playerTag}:${fact.clan}:${slot}`;
    if (facts.has(key)) {
        const previous = facts.get(key);
        // Repeated roster projections describe one war. Disagreement is an
        // unknown observation, including a disputed clean result.
        if (!previous || previous.id !== fact.id || previous.ended !== fact.ended || previous.prepared !== fact.prepared ||
            previous.season !== fact.season || previous.used !== fact.used || previous.possible !== fact.possible) {
            facts.set(key, null);
        } else if (previous.score?.stars !== fact.score?.stars || previous.score?.destruction !== fact.score?.destruction) {
            previous.score = null;
        }
        return;
    }
    facts.set(key, { ...fact, playerTag });
}

function buildFacts(rosterData, nowMs) {
    const regular = new Map();
    const cwl = new Map();
    const upcoming = new Map();
    const activeSeasons = new Set();
    for (const roster of rosterData?.rosters || []) {
        const clan = workflow.normalizeTag(roster.connectedClanTag);
        if (!clan) continue;
        for (const [key, war] of Object.entries(roster.warPerformance?.regularWarHistoryByKey || {})) {
            const prepared = workflow.parseMs(war?.moderationTiming?.preparationStartTime);
            const ended = workflow.parseMs(war?.moderationTiming?.endTime);
            if (!war?.authoritative || war.incomplete || !prepared || ended <= prepared || ended > nowMs || nowMs - ended > OBSERVATION_MS) continue;
            for (const [rawTag, stats] of Object.entries(war.statsByTag || {})) {
                const possible = stats?.possibleAttacks;
                const used = stats?.usedAttacks;
                const missed = stats?.attacksMissed ?? stats?.missedAttacks;
                if (!Number.isInteger(possible) || possible < 1 || possible > 4 ||
                    !Number.isInteger(used) || used < 0 || used > possible || missed !== possible - used) continue;
                const tag = workflow.normalizeTag(rawTag);
                const id = war.warKey || key;
                const form = workflow.getTaggedValue(war.formStatsByTag, tag);
                addFact(regular, tag, { id, clan, ended, prepared, possible, used, stats, form });
            }
        }

        const seasonRaw = String(roster.cwlStats?.season || '');
        if (!/^\d{4}-\d{2}(-\d{2})?$/.test(seasonRaw)) continue;
        const season = seasonRaw.slice(0, 7);
        const current = roster.cwlStats?.currentWar;
        const currentEnd = workflow.parseMs(workflow.normalizeWarTimestamp(current?.endTime));
        const refreshed = workflow.parseMs(roster.cwlStats?.lastRefreshedAt);
        for (const day of roster.cwlStats?.attackDays || []) {
            const id = workflow.normalizeTag(day?.warTag);
            if (!id || id === '#0' || !Number.isInteger(day.roundIndex) || day.roundIndex < 0 || day.roundIndex >= 7) continue;
            const state = String(day.state).toLowerCase();
            if (id === workflow.normalizeTag(current?.warTag) && ['preparation', 'inwar'].includes(state) &&
                currentEnd > nowMs && refreshed > nowMs - 3 * RECHECK_MS && refreshed <= nowMs) {
                activeSeasons.add(`${clan}:${season}`);
                for (const [tag, stars] of Object.entries(day.starsByTag || {})) {
                    if (stars === -1) upcoming.set(`${workflow.normalizeTag(tag)}:${clan}:${season}`, { id, round: day.roundIndex });
                }
            }
            const ended = workflow.parseMs(day.verifiedEndedAt);
            if (state !== 'warended' || !ended || ended > nowMs || nowMs - ended > OBSERVATION_MS) continue;
            for (const [rawTag, stars] of Object.entries(day.starsByTag || {})) {
                if (!Number.isInteger(stars) || stars < -1 || stars > 3) continue;
                const tag = workflow.normalizeTag(rawTag);
                const results = workflow.getTaggedValue(roster.cwlStats.byTag, tag)?.attackResults;
                const result = Array.isArray(results) ? results.find(attack => workflow.normalizeTag(attack?.warId) === id) : null;
                const score = stars >= 0 && result?.moderationComparable === true && result.missed === false &&
                    result.townHallDelta === 0 && result.stars === stars && workflow.parseMs(result.endedAt) === ended &&
                    Number.isInteger(result.destruction) && result.destruction >= 0 && result.destruction <= 100
                    ? { stars, destruction: result.destruction } : null;
                addFact(cwl, tag, { id, clan, season, ended, round: day.roundIndex, possible: 1, used: Number(stars >= 0), score });
            }
        }
    }
    const byPlayer = new Map();
    for (const fact of [...regular.values(), ...cwl.values()]) {
        if (!fact) continue;
        const key = `${fact.playerTag}:${fact.clan}`;
        if (!byPlayer.has(key)) byPlayer.set(key, { regular: [], cwl: [] });
        byPlayer.get(key)[fact.season ? 'cwl' : 'regular'].push(fact);
    }
    for (const events of byPlayer.values()) {
        const cwlIdCounts = new Map();
        for (const war of events.cwl) cwlIdCounts.set(war.id, (cwlIdCounts.get(war.id) || 0) + 1);
        events.cwl = events.cwl.filter(war => cwlIdCounts.get(war.id) === 1);
        for (const kind of ['regular', 'cwl']) events[kind].sort((a, b) => a.ended - b.ended || a.id.localeCompare(b.id));
    }
    return { byPlayer, upcoming, activeSeasons };
}

function coachingSample(player, rosterData, wars, settings) {
    if (wars.length < WAR_TARGET) return false;
    const career = workflow.getTaggedValue(rosterData.playerWarPerformance?.byTag, player.tag);
    let count = 0;
    let stars = 0;
    let destruction = 0;
    for (const war of wars) {
        const record = career?.recentRegularWarForm?.find(entry => entry.warKey === war.id);
        const context = workflow.sanitizeRegularAttackContext(record?.context);
        if (!context || context.attacks.length !== war.used || !context.playerTownHallLevel) return false;
        const comparable = context.attacks.filter(attack =>
            attack.formEligible && attack.targetResolved && attack.targetTownHallLevel === context.playerTownHallLevel &&
            attack.targetStarsBefore < 3 && !attack.forcedHardTarget);
        count += comparable.length;
        stars += comparable.reduce((sum, attack) => sum + attack.stars, 0);
        destruction += comparable.reduce((sum, attack) => sum + attack.destruction, 0);
    }
    return count >= Math.max(6, settings.regularMinimumAttacks) &&
        stars / count < settings.regularAverageStarsThreshold && destruction / count < settings.regularAverageDestructionThreshold;
}

function cwlCoachingSample(wars, settings) {
    if (!settings.cwlPerformanceEnabled) return [];
    const minimum = Math.max(4, settings.cwlMinimumAttacks);
    const sample = wars.filter(war => war.score).slice(-minimum);
    if (sample.length < minimum) return [];
    const weak = war => war.score.stars < settings.cwlAverageStarsThreshold &&
        war.score.destruction < settings.cwlAverageDestructionThreshold;
    const weakCount = sample.filter(weak).length;
    const averageStars = sample.reduce((sum, war) => sum + war.score.stars, 0) / sample.length;
    const averageDestruction = sample.reduce((sum, war) => sum + war.score.destruction, 0) / sample.length;
    return weakCount >= Math.ceil(sample.length * 0.75) && weak(sample.at(-1)) &&
        averageStars < settings.cwlAverageStarsThreshold && averageDestruction < settings.cwlAverageDestructionThreshold
        ? sample : [];
}

function startDecision(player, facts, workspace, baseline, closedAt, nowMs) {
    const settings = workspace.work.settings;
    const recent = facts.regular.filter(war => war.ended > Math.max(closedAt, nowMs - ATTENDANCE_LOOKBACK_MS))
        .slice(-Math.min(6, settings.regularLookbackWars));
    const misses = recent.filter(war => war.used < war.possible);
    const recentEvidence = { regularEvents: recent.map(war => ({ id: war.id, at: new Date(war.ended).toISOString(), stats: war.stats })),
        regular: aggregate(recent) };
    const reliability = misses.length ? workflow.buildReliabilityProfile(workspace.rosterData, player.tag, recentEvidence, settings) : null;
    const threshold = Math.max(2, settings.regularMissedThreshold) + (reliability?.credit || 0);
    if (misses.at(-1)?.ended > baseline && misses.length >= 2 &&
        misses.reduce((count, war) => count + war.possible - war.used, 0) >= threshold) {
        return { category: 'regular_missed', events: misses, latest: misses.at(-1), reliability };
    }
    const season = facts.cwl.at(-1)?.season;
    const seasonWars = facts.cwl.filter(war => war.season === season && war.ended > closedAt);
    const leagueMisses = seasonWars.filter(war => war.used === 0);
    const latestCwl = leagueMisses.at(-1);
    if (leagueMisses.length >= Math.max(2, settings.cwlMissedThreshold) && latestCwl?.ended > baseline) {
        return { category: 'cwl_missed', events: leagueMisses, latest: latestCwl };
    }
    const leagueForm = cwlCoachingSample(seasonWars, settings);
    if (leagueForm.at(-1)?.ended > baseline) {
        return { category: 'cwl_performance', events: leagueForm, latest: leagueForm.at(-1) };
    }
    const form = facts.regular.filter(war => war.ended > Math.max(closedAt, nowMs - COACHING_LOOKBACK_MS))
        .slice(-settings.regularLookbackWars);
    if (settings.regularPerformanceEnabled && form.at(-1)?.ended > baseline) {
        for (let split = WAR_TARGET; split <= form.length - WAR_TARGET; split += 1) {
            if (coachingSample(player, workspace.rosterData, form.slice(0, split), settings) &&
                coachingSample(player, workspace.rosterData, form.slice(split), settings)) {
                return { category: 'regular_performance', events: form, latest: form.at(-1) };
            }
        }
    }
    return null;
}

function aggregate(events) {
    const stats = workflow.emptyStats();
    for (const war of events) {
        const entry = workflow.normalizeStats(war.form || war.stats || {});
        stats.possibleAttacks += war.possible;
        stats.usedAttacks += war.used;
        stats.missedAttacks += war.possible - war.used;
        if (war.score) {
            stats.countedAttacks += 1;
            stats.starsTotal += war.score.stars;
            stats.totalDestruction += war.score.destruction;
        }
        for (const key of ['countedAttacks', 'starsTotal', 'totalDestruction']) stats[key] += entry[key];
        stats.warCount += 1;
    }
    return workflow.statsSummary(stats);
}

function evidenceFor(decision) {
    const events = decision.events.map(war => ({
        id: war.id, label: war.season ? `CWL round ${war.round + 1}` : 'Regular war',
        clanTag: war.clan, at: new Date(war.ended).toISOString(), stats: aggregate([war])
    }));
    return CWL_CATEGORIES.has(decision.category)
        ? { cwl: aggregate(decision.events), cwlEvents: events }
        : { regular: aggregate(decision.events), regularEvents: events };
}

function automaticText(player, category, followup = false) {
    const greeting = `Hi ${player.name || 'there'}. This is the TURTLE war follow-up bot about ${player.tag}.`;
    const reply = 'Use Discord’s Reply action on this message to share any context or correct the record. A moderator will respond.';
    if (followup) return `${greeting} We verified missed attacks in two regular wars selected after our check-in. A captain may sit you out of one upcoming regular war. You can stay in your clan. ${reply}`;
    if (category === 'regular_performance') return `${greeting} Several comparable regular-war results were below the clan’s coaching targets. If you’d like help with your attacks, a clan leader can work with you. ${reply}`;
    if (category === 'cwl_missed') return `${greeting} We recorded missed attacks in multiple completed CWL rounds this season. Please check the lineup and timing for your next round. ${reply}`;
    if (category === 'cwl_performance') return `${greeting} Several comparable CWL attacks this season fell below the clan’s coaching targets. If you’d like help planning your next attack, a clan leader can work with you. ${reply}`;
    return `${greeting} Our completed regular-war records show missed attacks. We’ll watch the next three wars you’re selected for. Please update your war availability if you need a break. ${reply}`;
}

function outreachAllows(settings, player) {
    if (!player.clanTag || player.automaticEligible === false ||
        (settings.defaultHeroDownRosterId && player.rosterId === settings.defaultHeroDownRosterId)) return false;
    return settings.moderationOutreachMode === 'all'
        ? !!settings.defaultHeroDownRosterId : settings.moderationPilotClanTag === player.clanTag;
}

function contactAllowed(item, workspace, config, nowMs) {
    const id = item.player.discordId;
    if (!/^\d{17,20}$/.test(id) || !config.features?.directMessages || !config.features?.autoCaseDms ||
        !outreachAllows(workspace.work.settings, item.player) ||
        (workspace.work.settings.moderationOutreachMode === 'all' && !workspace.work.directory.exemptWarClanTag)) return false;
    return !(workspace.privateState?.cases || []).some(value => {
        if (value.discordId !== id && value.policy?.discordId !== id) return false;
        if (value.status === 'needs_dm' && value.dmQueueId) return true;
        if (value.contactStage === 'responded' && value.status === 'needs_review' || value.status === 'waiting') return true;
        const sent = workflow.parseMs(value.automationLastDmAt || value.dmSentAt);
        return sent > nowMs - OBSERVATION_MS;
    });
}

function regularProgress(item, facts, settings, nowMs, outreachEnabled = true) {
    const value = item.case;
    const policy = value.policy;
    const after = workflow.parseMs(policy.checkedInAt || value.automationStartedAt);
    const eligible = facts.regular.filter(war => war.prepared > after);
    const observed = eligible.slice(0, WAR_TARGET);
    const missed = observed.filter(war => war.used < war.possible);
    const clean = observed.length - missed.length;
    const task = policy.task;
    const expired = task?.expiresAt && workflow.parseMs(task.expiresAt) <= nowMs;
    const canPause = value.automationCategory === 'regular_missed' && policy.checkedInAt &&
        policy.discordId && policy.discordId === item.player.discordId &&
        outreachAllows(settings, item.player) &&
        workflow.parseMs(value.automationStartedAt) >= workflow.parseMs(settings.moderationPilotSince) &&
        settings.moderationLineupPauses && outreachEnabled && !value.dmDeliveryFailedAt && !expired &&
        missed.length >= 2 && eligible.at(-1).used < eligible.at(-1).possible;
    const base = { observedWars: observed.length, cleanWars: clean };
    if (canPause) {
        const followedUp = workflow.parseMs(policy.followedUpAt);
        const sinceChecked = nowMs - workflow.parseMs(task?.checkedAt);
        const claimInProgress = task?.state === 'claimed' && nowMs - workflow.parseMs(task.claimedAt) < 10 * 60 * 1000;
        if (!claimInProgress && value.status === 'watching' && (!followedUp || nowMs - followedUp >= 2 * DAY_MS) &&
            (!task || sinceChecked >= RECHECK_MS || (task.state === 'held' && followedUp && workflow.parseMs(task.checkedAt) < followedUp + 2 * DAY_MS))) {
            return { ...base, action: 'policy_lineup', warIds: missed.map(war => war.id) };
        }
        return { ...base, reason: 'The one-war lineup step is being checked against current eligibility.' };
    }
    const close = expired || observed.length >= WAR_TARGET;
    return { ...base, close, cancelTask: !!task, reason: close
        ? (clean === WAR_TARGET ? 'Three clean eligible wars completed.' : 'Observation completed in the current clan.')
        : `Observed ${observed.length} of three eligible wars. ${clean} clean.` };
}

function untouched(value) {
    const allowed = ['automatic_case', 'automation_checkin', 'automation_warning', 'automation_review',
        'dm_sent', 'dm_delivery_failed', 'assigned', 'unassigned'];
    return value && value.automationVersion !== 2 && (!value.handledBy || value.assignedModeratorId) && !value.playerResponseAt &&
        ['watching', 'needs_dm', 'needs_review'].includes(value.status) &&
        (!value.contactPurpose || ['automated_checkin', 'automated_warning'].includes(value.contactPurpose)) &&
        value.activity?.some(entry => entry.type === 'automatic_case') && value.activity.every(entry =>
            allowed.includes(entry.type) && (!['assigned', 'unassigned'].includes(entry.type) || entry.actor === 'War Follow Up'));
}

function checkinEvidenceChanged(value, facts, settings) {
    if (value.status !== 'needs_dm' || value.contactPurpose !== 'automated_checkin') return false;
    const category = value.automationCategory;
    const wars = (CWL_CATEGORIES.has(category) ? facts.cwl : facts.regular)
        .filter(war => value.policy.warIds.includes(war.id));
    if (wars.length !== value.policy.warIds.length) return true;
    if (category === 'cwl_performance') return cwlCoachingSample(wars, settings).length === 0;
    if (category === 'cwl_missed') {
        return wars.length < Math.max(2, settings.cwlMissedThreshold) || wars.some(war => war.used > 0);
    }
    if (category === 'regular_missed') {
        return wars.length < 2 || wars.some(war => war.used === war.possible) ||
            wars.reduce((count, war) => count + war.possible - war.used, 0) < Math.max(2, settings.regularMissedThreshold);
    }
    return !settings.regularPerformanceEnabled;
}

async function runPolicy(workspace, guildId, config, store, nowMs, hooks) {
    const index = buildFacts(workspace.rosterData, nowMs);
    const settings = workspace.work.settings;
    const baseline = workflow.parseMs(store.initializePolicyBaseline(guildId, new Date(nowMs).toISOString()));
    const cases = new Map((workspace.privateState.cases || []).map(value => [value.tag, value]));
    const directory = workspace.work.directory.byTag;
    const tags = new Set([...cases.keys(), ...Object.keys(directory)]);
    let changed = 0;
    let checkedLive = false;
    for (const tag of tags) {
        if (changed >= MAX_CHANGES) break;
        const player = directory[tag];
        const value = cases.get(tag);
        if (settings.trustedPlayerTags.includes(tag) || workflow.parseMs(value?.policy?.excusedUntil) > nowMs) continue;
        const item = workspace.work.items.find(candidate => candidate.tag === tag) || { tag, player, case: value };
        const facts = index.byPlayer.get(`${tag}:${player?.clanTag}`) || { regular: [], cwl: [] };
        let action;
        let patch;
        const active = value?.automationVersion === 2 && value.policy?.guildId === guildId &&
            ['checkin', 'warning'].includes(value.automationStage) &&
            (value.status === 'watching' || value.status === 'needs_dm' && value.contactPurpose.startsWith('automated_'));
        const quiet = active && value.status === 'watching' && value.automationStage === 'checkin' &&
            !value.policy.checkedInAt && !value.policy.task && !value.dmDeliveryFailedAt && player?.clanTag === value.sourceClanTag;
        const adoption = untouched(value);
        const canStart = player?.automaticEligible && (quiet || adoption || !value || ['closed', 'dismissed'].includes(value.status));
        const canContact = canStart && !adoption && contactAllowed({ ...item, player }, workspace, config, nowMs);
        const decision = canStart && (!quiet || canContact)
            ? startDecision(player, facts, workspace, baseline,
                Math.max(workflow.parseMs(value?.closedAt), workflow.parseMs(value?.policy?.excusedUntil)), nowMs)
            : null;
        const latest = decision?.latest;
        const upcoming = index.upcoming.get(`${tag}:${player?.clanTag}:${latest?.season}`);
        const send = canContact && latest?.ended > workflow.parseMs(settings.moderationPilotSince) &&
            (!CWL_CATEGORIES.has(decision.category) || upcoming?.round > latest.round) && await hooks.canRoute(player.clanTag);

        if (canStart && (decision || adoption) && (!quiet || send)) {
            const category = decision?.category || (['regular_missed', 'regular_performance', 'cwl_missed'].includes(value.automationCategory)
                ? value.automationCategory : (value.reasonCodes?.includes('cwl_missed') ? 'cwl_missed' : 'regular_missed'));
            action = 'policy_start';
            patch = {
                sourceClanTag: player.clanTag, sourceRosterId: player.rosterId, sourceRosterTitle: player.rosterTitle,
                automationCategory: category,
                automationReason: adoption ? 'Existing case moved to quiet observation under the new rules.' : 'Monitoring verified opportunities in the current clan.',
                evidence: decision ? evidenceFor(decision) : value.evidence,
                evidenceAt: latest ? new Date(latest.ended).toISOString() : '',
                policy: { guildId, discordId: player.discordId, season: latest?.season, upcomingWarTag: upcoming?.id,
                    warIds: decision?.events.map(war => war.id) || [] },
                sendAutomaticDm: !!send,
                dmText: send ? automaticText(player, category) : ''
            };
        } else if (active) {
            let progress;
            const age = nowMs - workflow.parseMs(value.automationStartedAt);
            if (player && (player.clanTag !== value.sourceClanTag || !player.automaticEligible)) {
                progress = { close: true, reason: 'Clan or eligibility changed. Any pending task was cleared.' };
            } else if (checkinEvidenceChanged(value, facts, settings)) {
                progress = { close: true, reason: 'The evidence behind the queued check-in changed.' };
            } else if (CWL_CATEGORIES.has(value.automationCategory) && player) {
                const misses = facts.cwl.filter(war => war.season === value.policy.season && war.used === 0);
                if (!checkedLive && misses.length >= 2 && age < OBSERVATION_MS &&
                    !index.activeSeasons.has(`${player.clanTag}:${value.policy.season}`) &&
                    nowMs - workflow.parseMs(value.policy.leagueCheckedAt) >= RECHECK_MS) {
                    progress = { action: 'policy_cwl_digest', warIds: misses.map(war => war.id) };
                }
                progress ||= { close: age >= OBSERVATION_MS, reason: 'Observing verified CWL rounds for the same season.' };
            } else if (age >= OBSERVATION_MS) {
                progress = { close: true, reason: 'The observation window ended.' };
            } else if (!player) {
                progress = { cancelTask: !!value.policy.task, reason: 'Current membership could not be verified.' };
            } else {
                progress = regularProgress(item, facts, settings, nowMs, config.features?.directMessages && config.features?.autoCaseDms);
            }
            if (progress.action) {
                if (checkedLive) continue;
                if (progress.action === 'policy_lineup' && !await hooks.canRoute(player.clanTag)) continue;
                checkedLive = true;
                action = progress.action;
                patch = {
                    policy: { ...progress, warIds: progress.warIds },
                    dmText: action === 'policy_lineup' ? automaticText(player, value.automationCategory, true) : ''
                };
            } else if (progress.close || progress.cancelTask || value.automationReason !== progress.reason ||
                (progress.observedWars != null && (progress.observedWars !== value.policy.observedWars || progress.cleanWars !== value.policy.cleanWars))) {
                action = 'policy_progress';
                patch = { policy: { ...value.policy, ...progress }, closePolicy: progress.close,
                    cancelTask: progress.cancelTask, automationReason: progress.reason };
            }
        }
        if (!action) continue;
        await hooks.mutate({ ...item, player: player || item.player }, action, patch);
        changed += 1;
    }
}

module.exports = { buildFacts, startDecision, regularProgress, runPolicy };
