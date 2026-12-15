const MAX_MENTION_TARGETS = 20;
const ID_PATTERN = /^\d+$/;
const TARGET_TYPES = new Set(['role', 'user', 'everyone', 'here']);

function normalizeTarget(raw) {
    const type = String(raw?.type || '').trim();
    if (!TARGET_TYPES.has(type)) throw new Error('メンション対象の種類が正しくありません。');
    if (type === 'everyone' || type === 'here') return { type };
    const id = String(raw?.id || '').trim();
    if (!ID_PATTERN.test(id)) throw new Error(type === 'role'
        ? 'メンションするロールを選択してください。'
        : 'メンションするユーザーを選択してください。');
    return { type, id };
}

function targetKey(target) {
    return target.id ? `${target.type}:${target.id}` : target.type;
}

export function normalizeMentionConfig(input = {}) {
    const requestedMode = String(input?.mode || 'default').trim();

    if (requestedMode === 'role') {
        return {
            mode: 'custom',
            targets: [normalizeTarget({ type: 'role', id: input?.roleId })],
        };
    }

    if (requestedMode === 'default' || requestedMode === 'none') {
        return { mode: requestedMode, targets: [] };
    }
    if (requestedMode !== 'custom') throw new Error('メンション設定が正しくありません。');

    const rawTargets = Array.isArray(input?.targets) ? input.targets : [];
    if (rawTargets.length === 0) throw new Error('メンション対象を1つ以上追加してください。');
    if (rawTargets.length > MAX_MENTION_TARGETS) {
        throw new Error(`メンション対象は最大${MAX_MENTION_TARGETS}件までです。`);
    }

    const seen = new Set();
    const targets = [];
    for (const raw of rawTargets) {
        const target = normalizeTarget(raw);
        const key = targetKey(target);
        if (seen.has(key)) continue;
        seen.add(key);
        targets.push(target);
    }
    if (targets.length === 0) throw new Error('メンション対象を1つ以上追加してください。');
    return { mode: 'custom', targets };
}

export function encodeMentionTargets(targets = []) {
    return targets.map(target => {
        if (target.type === 'role') return `r:${target.id}`;
        if (target.type === 'user') return `u:${target.id}`;
        if (target.type === 'everyone') return 'everyone';
        if (target.type === 'here') return 'here';
        throw new Error('メンション対象の種類が正しくありません。');
    }).join(',');
}

export function decodeMentionTargets(value = '') {
    const targets = [];
    const seen = new Set();
    for (const part of String(value || '').split(',').map(item => item.trim()).filter(Boolean)) {
        let target = null;
        if (part === 'everyone') target = { type: 'everyone' };
        else if (part === 'here') target = { type: 'here' };
        else if (/^r:\d+$/.test(part)) target = { type: 'role', id: part.slice(2) };
        else if (/^u:\d+$/.test(part)) target = { type: 'user', id: part.slice(2) };
        if (!target) continue;
        const key = targetKey(target);
        if (seen.has(key)) continue;
        seen.add(key);
        targets.push(target);
        if (targets.length >= MAX_MENTION_TARGETS) break;
    }
    return targets;
}

export function mentionPrivateProperties(input = {}) {
    const config = normalizeMentionConfig(input);
    if (config.mode === 'default') return { reactusMentionMode: 'default' };
    if (config.mode === 'none') return { reactusMentionMode: 'none' };
    // Keep the mature notification path in "none" mode so it does not add the
    // monitor's default role. Structured targets are stored separately and the
    // compatibility delivery path receives explicit tokens in the description.
    return {
        reactusMentionMode: 'none',
        reactusMentionTargets: encodeMentionTargets(config.targets),
    };
}

export function applyMentionPrivateProperties(existing = {}, input = {}, {
    forInsert = false,
    masterProperties = null,
} = {}) {
    const next = { ...existing };
    const patch = mentionPrivateProperties(input);
    next.reactusMentionMode = patch.reactusMentionMode;

    if (forInsert) {
        delete next.reactusMentionRoleId;
        delete next.reactusMentionTargets;
        if (patch.reactusMentionTargets) {
            next.reactusMentionTargets = patch.reactusMentionTargets;
        }
        return next;
    }

    // Google Calendar events.patch requires explicit null values to delete keys
    // from extendedProperties.private; omitting a key leaves the old value intact.
    next.reactusMentionRoleId = null;
    if (patch.reactusMentionTargets) {
        next.reactusMentionTargets = patch.reactusMentionTargets;
    } else if (decodeMentionTargets(masterProperties?.reactusMentionTargets).length > 0) {
        // When overriding a recurring master's custom targets on a single instance,
        // deleting the key on the instance would allow the master value to bleed back
        // during { ...master, ...instance } resolution; store empty string to shadow it.
        next.reactusMentionTargets = '';
    } else {
        next.reactusMentionTargets = null;
    }
    return next;
}

export function mentionConfigFromPrivate(properties = {}) {
    const structuredTargets = decodeMentionTargets(properties?.reactusMentionTargets);
    if (structuredTargets.length) return { mode: 'custom', targets: structuredTargets };

    const mode = String(properties?.reactusMentionMode || 'default');
    if (mode === 'none') return { mode: 'none', targets: [] };
    if (mode === 'custom') return { mode: 'none', targets: [] };
    if (mode === 'role' && ID_PATTERN.test(String(properties.reactusMentionRoleId || ''))) {
        return {
            mode: 'custom',
            targets: [{ type: 'role', id: String(properties.reactusMentionRoleId) }],
        };
    }
    return { mode: 'default', targets: [] };
}

export function mentionToken(target) {
    if (target.type === 'role') return `<@&${target.id}>`;
    if (target.type === 'user') return `<@${target.id}>`;
    if (target.type === 'everyone') return '@everyone';
    if (target.type === 'here') return '@here';
    return null;
}

export function eventMentionTokens(properties = {}, defaultRoleId = null) {
    const config = mentionConfigFromPrivate(properties);
    const targets = config.mode === 'default' && ID_PATTERN.test(String(defaultRoleId || ''))
        ? [{ type: 'role', id: String(defaultRoleId) }]
        : (config.mode === 'custom' ? config.targets : []);
    return targets.map(mentionToken).filter(Boolean);
}

const MENTION_PATTERN = /<@&\d+>|<@\d+>|<@everyone>|<@here>|@everyone|@here/g;

function normalizeMentionToken(token) {
    if (token === '<@everyone>') return '@everyone';
    if (token === '<@here>') return '@here';
    return token;
}

function targetFromToken(token) {
    const normalized = normalizeMentionToken(token);
    const role = normalized.match(/^<@&(\d+)>$/);
    if (role) return { type: 'role', id: role[1] };
    const user = normalized.match(/^<@(\d+)>$/);
    if (user) return { type: 'user', id: user[1] };
    if (normalized === '@everyone') return { type: 'everyone' };
    if (normalized === '@here') return { type: 'here' };
    return null;
}

function uniqueTargets(targets = []) {
    const seen = new Set();
    const result = [];
    for (const target of targets) {
        if (!target) continue;
        const key = targetKey(target);
        if (!key || seen.has(key)) continue;
        seen.add(key);
        result.push(target);
    }
    return result;
}

export function extractDiscordMentions(text = '') {
    const raw = String(text || '');
    const matches = raw.match(MENTION_PATTERN) || [];
    const mentions = [...new Set(matches.map(normalizeMentionToken))];
    const cleaned = raw.replace(MENTION_PATTERN, '').replace(/[ \t]+\n/g, '\n').trim();
    return { cleaned, mentions };
}

export function extractMentionTargets(text = '') {
    const raw = String(text || '');
    const matches = raw.match(MENTION_PATTERN) || [];
    const targets = uniqueTargets(matches.map(targetFromToken));
    const cleaned = raw.replace(MENTION_PATTERN, '').replace(/[ \t]+\n/g, '\n').trim();
    return { cleaned, targets };
}

export function mergeDetailMentions(detail, monitor = null) {
    const field = detail.type === 'giveaway' ? 'message' : 'body';
    const extracted = extractMentionTargets(detail[field] || '');
    detail[field] = extracted.cleaned;

    // Structured metadata is authoritative, while explicit tokens in legacy or
    // manually edited descriptions are also preserved. Merge both and dedupe.
    let targets = [
        ...(detail.mention?.mode === 'custom' ? (detail.mention.targets || []) : []),
        ...extracted.targets,
    ];

    if (detail.mention?.mode === 'role' && detail.mention.roleId) {
        targets.push({ type: 'role', id: String(detail.mention.roleId) });
    }

    // A legacy/default event can combine the monitor default role with explicit
    // mentions in its description. Preserve the exact delivery result when it
    // is first opened in the structured editor.
    if (targets.length && detail.mention?.mode === 'default' && monitor?.mention_role) {
        targets.unshift({ type: 'role', id: String(monitor.mention_role) });
    }

    targets = uniqueTargets(targets);
    if (targets.length) {
        detail.mention = { mode: 'custom', targets };
    }
    return detail;
}

export { MAX_MENTION_TARGETS };
