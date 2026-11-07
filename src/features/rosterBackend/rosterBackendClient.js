const {
    ROSTER_BACKEND_URL,
    ROSTER_BOT_SECRET
} = require('../../config/env');

const DEFAULT_TIMEOUT_MS = 60_000;
const DISCORD_IDENTITY_SYNC_TIMEOUT_MS = 180_000;
const CWL_EVENT_REFRESH_TIMEOUT_MS = 180_000;
const SEASON_EVENT_TIMEOUT_MS = 45_000;
const SEASON_EVENT_MAX_ATTEMPTS = 2;
const SEASON_EVENT_RETRY_DELAY_MS = 250;
const WAR_FOLLOWUP_TIMEOUT_MS = 45_000;
const WAR_FOLLOWUP_MAX_ATTEMPTS = 2;
const APPS_SCRIPT_RESULT_RETRY_DELAYS_MS = Object.freeze([350, 1_000]);

function normalizeBackendUrl(value) {
    const raw = String(value || '').trim();

    if (!raw) {
        return '';
    }

    try {
        const url = new URL(raw);
        url.hash = '';
        return url.toString().replace(/[\/\\]+$/, '');
    } catch {
        return raw.replace(/[\/\\]+$/, '');
    }
}

function formatUrlForDiagnostics(value) {
    const raw = String(value || '').trim();

    if (!raw) {
        return '';
    }

    try {
        const url = new URL(raw);
        url.search = '';
        url.hash = '';
        return url.toString();
    } catch {
        return raw.replace(/[?#].*$/, '');
    }
}

const ROSTER_BACKEND_REQUEST_URL = normalizeBackendUrl(ROSTER_BACKEND_URL);

class RosterBackendError extends Error {
    constructor(message, details = {}) {
        super(message);
        this.name = 'RosterBackendError';
        this.status = details.status ?? null;
        this.code = details.code ?? null;
        this.method = details.method ?? null;
        this.attempts = details.attempts ?? null;
    }
}

function isAppsScriptContentRedirect(requestUrlRaw, redirectUrlRaw) {
    try {
        const requestUrl = new URL(requestUrlRaw);
        const redirectUrl = new URL(redirectUrlRaw, requestUrl);
        return requestUrl.protocol === 'https:' &&
            requestUrl.hostname === 'script.google.com' &&
            redirectUrl.protocol === 'https:' &&
            redirectUrl.hostname === 'script.googleusercontent.com' &&
            redirectUrl.pathname === '/macros/echo';
    } catch {
        return false;
    }
}

function isAppsScriptAuthorizationRequiredHtml(response, text) {
    const status = Number(response?.status);

    if (status !== 401 && status !== 403) {
        return false;
    }

    const normalized = String(text || '')
        .replace(/<[^>]*>/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .toLowerCase();

    return normalized.includes('authorization is required') ||
        normalized.includes('authorization required') ||
        normalized.includes('authorization needed') ||
        normalized.includes('access denied') ||
        normalized.includes('you need access') ||
        normalized.includes('zugriff verweigert') ||
        normalized.includes('sie benötigen zugriff') ||
        normalized.includes('autorisierung erforderlich') ||
        normalized.includes('berechtigung erforderlich');
}

function isRosterBackendConfigured() {
    return Boolean(ROSTER_BACKEND_REQUEST_URL && ROSTER_BOT_SECRET);
}

function assertRosterBackendConfigured() {
    if (!ROSTER_BACKEND_REQUEST_URL || !ROSTER_BOT_SECRET) {
        throw new RosterBackendError('Roster backend configuration is missing.', {
            code: 'ROSTER_BACKEND_CONFIG_MISSING'
        });
    }
}

async function parseJsonResponse(response, context = {}) {
    const text = await response.text();

    if (!text) {
        return null;
    }

    try {
        return JSON.parse(text);
    } catch {
        const contentType = String(response.headers?.get?.('content-type') || '').trim();
        const snippet = text.replace(/\s+/g, ' ').trim().slice(0, 160);
        const htmlResponse = /text\/html/i.test(contentType) || /^<!doctype\b/i.test(snippet) || /^<html[\s>]/i.test(snippet);
        const requestUrl = formatUrlForDiagnostics(context.requestUrl);
        const responseUrl = formatUrlForDiagnostics(response.url);
        const urlDetails = [
            requestUrl ? `Request URL: ${requestUrl}.` : '',
            responseUrl && responseUrl !== requestUrl ? `Final URL: ${responseUrl}.` : ''
        ].filter(Boolean);
        if (htmlResponse && isAppsScriptAuthorizationRequiredHtml(response, text)) {
            throw new RosterBackendError(
                'Roster backend authorization is required. The Apps Script owner must reauthorize the production deployment.',
                {
                    status: response.status,
                    code: 'BACKEND_AUTHORIZATION_REQUIRED'
                }
            );
        }
        const detail = htmlResponse
            ? [
                'Roster backend returned an HTML response instead of JSON.',
                Number.isFinite(response.status) ? `Status: ${response.status}.` : '',
                contentType ? `Content-Type: ${contentType}.` : '',
                ...urlDetails,
                'Check ROSTER_BACKEND_URL and the deployed Apps Script logs.'
            ].filter(Boolean).join(' ')
            : [
                'Roster backend returned invalid JSON.',
                Number.isFinite(response.status) ? `Status: ${response.status}.` : '',
                contentType ? `Content-Type: ${contentType}.` : '',
                ...urlDetails,
                snippet ? `Response started with: ${snippet}` : ''
            ].filter(Boolean).join(' ');
        throw new RosterBackendError(detail, {
            status: response.status,
            code: context.appsScriptRedirect === true && Number(response.status) === 404
                ? 'APPS_SCRIPT_RESULT_UNAVAILABLE'
                : 'INVALID_JSON'
        });
    }
}

async function fetchRosterBackendResponse(requestUrl, requestInit) {
    const initialResponse = await fetch(requestUrl, {
        ...requestInit,
        redirect: 'manual'
    });
    if (![301, 302, 303].includes(Number(initialResponse.status))) {
        return { response: initialResponse, appsScriptRedirect: false };
    }

    const location = initialResponse.headers?.get?.('location') || '';
    const redirectUrl = location ? new URL(location, requestUrl).toString() : '';
    if (!redirectUrl || !isAppsScriptContentRedirect(requestUrl, redirectUrl)) {
        throw new RosterBackendError('Roster backend returned an unexpected redirect.', {
            status: initialResponse.status,
            code: 'UNSAFE_REDIRECT'
        });
    }

    let response = null;
    for (let attempt = 0; attempt <= APPS_SCRIPT_RESULT_RETRY_DELAYS_MS.length; attempt += 1) {
        response = await fetch(redirectUrl, {
            method: 'GET',
            redirect: 'error',
            headers: { 'Accept': 'application/json' },
            signal: requestInit.signal
        });
        if (Number(response.status) !== 404 || attempt >= APPS_SCRIPT_RESULT_RETRY_DELAYS_MS.length) break;

        // Google occasionally publishes the one-time Apps Script result URL a
        // moment after returning its redirect. Retry that result URL instead of
        // executing the Apps Script method again and consuming more quota.
        await wait(APPS_SCRIPT_RESULT_RETRY_DELAYS_MS[attempt]);
    }
    return { response, appsScriptRedirect: true };
}

async function callRosterBackendMethod(methodName, args, options = {}) {
    assertRosterBackendConfigured();

    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), timeoutMs);

    try {
        const fetched = await fetchRosterBackendResponse(ROSTER_BACKEND_REQUEST_URL, {
            method: 'POST',
            headers: {
                'Accept': 'application/json',
                'Content-Type': 'application/json'
            },
            body: JSON.stringify({
                method: methodName,
                methodName,
                args
            }),
            signal: controller.signal
        });
        const response = fetched.response;

        const payload = await parseJsonResponse(response, {
            requestUrl: ROSTER_BACKEND_REQUEST_URL,
            appsScriptRedirect: fetched.appsScriptRedirect
        });

        if (!response.ok) {
            throw new RosterBackendError(payload?.error || 'Roster backend returned a non-2xx response.', {
                status: response.status,
                code: payload?.code || payload?.errorCode || 'HTTP_ERROR'
            });
        }

        if (payload && Object.prototype.hasOwnProperty.call(payload, 'ok')) {
            if (payload.ok !== true) {
                throw new RosterBackendError(payload.error || 'Roster backend returned ok:false.', {
                    status: response.status,
                    code: payload.code || payload.errorCode || 'BACKEND_NOT_OK'
                });
            }

            if (Object.prototype.hasOwnProperty.call(payload, 'result')) {
                return payload.result;
            }

            return payload;
        }

        return payload;
    } catch (error) {
        if (error?.name === 'AbortError') {
            throw new RosterBackendError('Roster backend request timed out.', {
                code: 'TIMEOUT'
            });
        }

        if (error instanceof RosterBackendError) {
            throw error;
        }

        throw new RosterBackendError('Roster backend request failed.', {
            code: 'REQUEST_FAILED'
        });
    } finally {
        clearTimeout(timeoutId);
    }
}

function isTransientSeasonEventError(error) {
    const code = String(error?.code || '').trim().toUpperCase();
    const status = Number(error?.status);

    if (code === 'APPS_SCRIPT_AUTHORIZATION_REQUIRED' || code === 'BACKEND_AUTHORIZATION_REQUIRED') {
        return false;
    }

    return code === 'TIMEOUT' ||
        code === 'REQUEST_FAILED' ||
        code === 'APPS_SCRIPT_RESULT_UNAVAILABLE' ||
        (code === 'INVALID_JSON' && (status === 403 || status === 429 || status >= 500)) ||
        status === 408 ||
        status === 425 ||
        status === 429 ||
        status >= 500;
}

function wait(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

async function callSeasonEventMethod(methodName, payload = {}, options = {}) {
    const maxAttempts = Math.max(1, Number(options.maxAttempts) || SEASON_EVENT_MAX_ATTEMPTS);
    const requestOptions = {
        ...options,
        timeoutMs: options.timeoutMs ?? SEASON_EVENT_TIMEOUT_MS
    };
    delete requestOptions.maxAttempts;

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        try {
            return await callRosterBackendMethod(
                methodName,
                [payload || {}, ROSTER_BOT_SECRET],
                requestOptions
            );
        } catch (error) {
            error.method = error.method || methodName;
            error.attempts = attempt;

            if (attempt >= maxAttempts || !isTransientSeasonEventError(error)) {
                throw error;
            }

            await wait(SEASON_EVENT_RETRY_DELAY_MS);
        }
    }

    throw new RosterBackendError('Roster backend request failed.', {
        code: 'REQUEST_FAILED',
        method: methodName,
        attempts: maxAttempts
    });
}

async function callWarFollowupMethod(methodName, args = [], options = {}) {
    const maxAttempts = Math.max(1, Number(options.maxAttempts) || WAR_FOLLOWUP_MAX_ATTEMPTS);
    const requestOptions = {
        ...options,
        timeoutMs: options.timeoutMs ?? WAR_FOLLOWUP_TIMEOUT_MS
    };
    delete requestOptions.maxAttempts;

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        try {
            return await callRosterBackendMethod(methodName, args, requestOptions);
        } catch (error) {
            error.method = error.method || methodName;
            error.attempts = attempt;

            if (attempt >= maxAttempts || !isTransientSeasonEventError(error)) {
                throw error;
            }

            await wait(SEASON_EVENT_RETRY_DELAY_MS);
        }
    }

    throw new RosterBackendError('Roster backend request failed.', {
        code: 'REQUEST_FAILED',
        method: methodName,
        attempts: maxAttempts
    });
}

function syncDiscordIdentityForPlayerTag(payload = {}, options = {}) {
    return callRosterBackendMethod(
        'syncDiscordIdentityForPlayerTag',
        [{
            playerTag: payload.playerTag,
            discordId: payload.discordId,
            discordUsername: payload.discordUsername,
            botSecret: ROSTER_BOT_SECRET
        }],
        {
            timeoutMs: DISCORD_IDENTITY_SYNC_TIMEOUT_MS,
            ...options
        }
    );
}

function linkDiscordIdentityForPlayerTag(payload = {}, options = {}) {
    return callRosterBackendMethod(
        'linkDiscordIdentityForPlayerTag',
        [{
            playerTag: payload.playerTag,
            discordId: payload.discordId,
            discordUsername: payload.discordUsername,
            force: payload.force === true,
            botSecret: ROSTER_BOT_SECRET
        }],
        {
            timeoutMs: DISCORD_IDENTITY_SYNC_TIMEOUT_MS,
            ...options
        }
    );
}

function deleteDiscordIdentityForPlayerTag(payload = {}, options = {}) {
    return callRosterBackendMethod(
        'deleteDiscordIdentityForPlayerTag',
        [{
            playerTag: payload.playerTag,
            botSecret: ROSTER_BOT_SECRET
        }],
        {
            timeoutMs: DISCORD_IDENTITY_SYNC_TIMEOUT_MS,
            ...options
        }
    );
}

function deleteDiscordIdentityLink(payload = {}, options = {}) {
    return callRosterBackendMethod(
        'deleteDiscordIdentityLink',
        [{
            playerTag: payload.playerTag,
            discordId: payload.discordId,
            discordUsername: payload.discordUsername,
            botSecret: ROSTER_BOT_SECRET
        }],
        {
            timeoutMs: DISCORD_IDENTITY_SYNC_TIMEOUT_MS,
            ...options
        }
    );
}

function reconcileCurrentSeasonEvents(payload = {}, options = {}) {
    return callSeasonEventMethod('reconcileCurrentSeasonEvents', payload, options);
}

function getCurrentSeasonEvents(payload = {}, options = {}) {
    return callSeasonEventMethod('getCurrentSeasonEvents', payload, options);
}

function ensureCurrentCwlSeasonEvent(payload = {}, options = {}) {
    return callSeasonEventMethod('ensureCurrentCwlSeasonEvent', payload, options);
}

function refreshCurrentCwlSeasonEvent(payload = {}, options = {}) {
    return callSeasonEventMethod(
        'refreshCurrentCwlSeasonEvent',
        payload,
        {
            timeoutMs: CWL_EVENT_REFRESH_TIMEOUT_MS,
            ...options
        }
    );
}

function getCurrentCwlSeasonEvent(payload = {}, options = {}) {
    return callSeasonEventMethod('getCurrentCwlSeasonEvent', payload, options);
}

function getSeasonEvent(payload = {}, options = {}) {
    return callSeasonEventMethod('getSeasonEvent', payload, options);
}

function getSeasonEventMutationContext(payload = {}, options = {}) {
    return callSeasonEventMethod('getSeasonEventMutationContext', payload, options);
}

function registerSeasonEventSignup(payload = {}, options = {}) {
    return callSeasonEventMethod('registerSeasonEventSignup', payload, options);
}

function updateSeasonEventParticipantAccounts(payload = {}, options = {}) {
    return callSeasonEventMethod(
        'updateSeasonEventParticipantAccounts',
        payload,
        options
    );
}

function cancelSeasonEventSignup(payload = {}, options = {}) {
    return callSeasonEventMethod('cancelSeasonEventSignup', payload, options);
}

function updateSeasonEvent(payload = {}, options = {}) {
    return callSeasonEventMethod('updateSeasonEvent', payload, options);
}

function getSeasonEventLeaderboard(payload = {}, options = {}) {
    return callSeasonEventMethod('getSeasonEventLeaderboard', payload, options);
}

function getCurrentSeasonEventLeaderboards(payload = {}, options = {}) {
    return callSeasonEventMethod(
        'getCurrentSeasonEventLeaderboards',
        payload,
        options
    );
}

function getCwlLeagueSignupOptions(payload = {}, options = {}) {
    return callSeasonEventMethod('getCwlLeagueSignupOptions', payload, options);
}

function setCwlLeaguePreference(payload = {}, options = {}) {
    return callSeasonEventMethod('setCwlLeaguePreference', payload, options);
}

function getCwlLeaguePreferencesForDiscordUser(payload = {}, options = {}) {
    return callSeasonEventMethod('getCwlLeaguePreferencesForDiscordUser', payload, options);
}

function getCwlLeagueSignupContextForDiscordUser(payload = {}, options = {}) {
    return callSeasonEventMethod('getCwlLeagueSignupContextForDiscordUser', payload, options);
}

function clearCwlLeaguePreference(payload = {}, options = {}) {
    return callSeasonEventMethod('clearCwlLeaguePreference', payload, options);
}

function resetCwlLeaguePreferences(payload = {}, options = {}) {
    return callSeasonEventMethod('resetCwlLeaguePreferences', payload, options);
}

function getWarFollowupState(options = {}) {
    return callWarFollowupMethod(
        'getWarFollowupState',
        [ROSTER_BOT_SECRET],
        options
    );
}

function verifyAttackReminderWar(war, options = {}) {
    return callWarFollowupMethod('verifyAttackReminderWar', [{ mode: war.mode, clanTag: war.clanTag, warId: war.warId }, ROSTER_BOT_SECRET],
        { timeoutMs: 45_000, ...options, maxAttempts: 1 });
}

function syncWarFollowupModerator(moderator = {}, options = {}) {
    return callWarFollowupMethod(
        'syncWarFollowupModerator',
        [moderator, ROSTER_BOT_SECRET],
        options
    );
}

function getWarFollowupCase(playerTag, options = {}) {
    return callWarFollowupMethod(
        'getWarFollowupCase',
        [playerTag, ROSTER_BOT_SECRET],
        options
    );
}

function verifyWarFollowupDelivery(request, options = {}) {
    return callWarFollowupMethod('verifyWarFollowupDelivery', [request, ROSTER_BOT_SECRET],
        { timeoutMs: 45_000, ...options, maxAttempts: 1 });
}

function checkWarFollowupGameAction(tag, updatedAt, options = {}) {
    return callWarFollowupMethod('checkWarFollowupGameAction', [tag, updatedAt, ROSTER_BOT_SECRET],
        { timeoutMs: 45_000, ...options, maxAttempts: 1 });
}

function mutateWarFollowupCase(request = {}, options = {}) {
    return callWarFollowupMethod(
        'mutateWarFollowupCase',
        [request, ROSTER_BOT_SECRET],
        options
    );
}

function saveWarFollowupSettings(settings = {}, expectedRulesUpdatedAt = '', mutationId = '', options = {}) {
    return callWarFollowupMethod(
        'saveWarFollowupSettings',
        [settings, ROSTER_BOT_SECRET, expectedRulesUpdatedAt, mutationId],
        options
    );
}

function getWarFollowupRulesStatus(mutationId, options = {}) {
    return callWarFollowupMethod(
        'getWarFollowupRulesStatus',
        [mutationId, ROSTER_BOT_SECRET],
        options
    );
}

function getWarFollowupTrustStatus(playerTag, mutationId = '', options = {}) {
    return callWarFollowupMethod(
        'getWarFollowupTrustStatus',
        [playerTag, ROSTER_BOT_SECRET, mutationId],
        options
    );
}

function setWarFollowupTrustedAccount(playerTag, trusted, mutationId = '', options = {}) {
    return callWarFollowupMethod(
        'setWarFollowupTrustedAccount',
        [playerTag, trusted === true, ROSTER_BOT_SECRET, mutationId],
        options
    );
}

module.exports = {
    RosterBackendError,
    isRosterBackendConfigured,
    deleteDiscordIdentityForPlayerTag,
    deleteDiscordIdentityLink,
    linkDiscordIdentityForPlayerTag,
    syncDiscordIdentityForPlayerTag,
    reconcileCurrentSeasonEvents,
    getCurrentSeasonEvents,
    ensureCurrentCwlSeasonEvent,
    refreshCurrentCwlSeasonEvent,
    getCurrentCwlSeasonEvent,
    getSeasonEvent,
    getSeasonEventMutationContext,
    registerSeasonEventSignup,
    updateSeasonEventParticipantAccounts,
    cancelSeasonEventSignup,
    updateSeasonEvent,
    getSeasonEventLeaderboard,
    getCurrentSeasonEventLeaderboards,
    getCwlLeagueSignupOptions,
    setCwlLeaguePreference,
    getCwlLeaguePreferencesForDiscordUser,
    getCwlLeagueSignupContextForDiscordUser,
    clearCwlLeaguePreference,
    resetCwlLeaguePreferences,
    getWarFollowupState,
    verifyAttackReminderWar,
    syncWarFollowupModerator,
    getWarFollowupCase,
    verifyWarFollowupDelivery,
    checkWarFollowupGameAction,
    mutateWarFollowupCase,
    saveWarFollowupSettings,
    getWarFollowupRulesStatus,
    getWarFollowupTrustStatus,
    setWarFollowupTrustedAccount
};
