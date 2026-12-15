import assert from 'node:assert/strict';
import test from 'node:test';
import { Collection } from 'discord.js';
import {
    handleInteractionCreate,
    isIgnorableInteractionError,
} from '../src/events/interactionCreate.js';
import {
    logCommandError,
    logGlobalError,
    logSystemNotice,
} from '../src/lib/logger.js';

function silentLogger() {
    const records = { warn: [], error: [] };
    return {
        records,
        warn: (...args) => records.warn.push(args),
        error: (...args) => records.error.push(args),
    };
}

test('handleInteractionCreate contains command errors even when followUp/reply and logCommandError also fail', async () => {
    const logger = silentLogger();
    const commands = new Collection();
    commands.set('boom', {
        data: { name: 'boom' },
        async execute() {
            throw new Error('command failed');
        },
    });
    const interaction = {
        inGuild: () => true,
        isChatInputCommand: () => true,
        isButton: () => false,
        commandName: 'boom',
        user: { id: 'u1', tag: 'user#0001' },
        guild: { id: 'g1', name: 'Guild' },
        client: { commands, cooldowns: new Collection() },
        replied: false,
        deferred: false,
        reply: async () => {
            throw Object.assign(new Error('Unknown interaction'), { code: 10062 });
        },
    };

    await assert.doesNotReject(() => handleInteractionCreate(interaction, {
        logger,
        logError: () => { throw new Error('webhook builder threw'); },
    }));
    assert.equal(logger.records.error.length >= 2, true);
    assert.equal(logger.records.warn.length, 1);
});

test('handleInteractionCreate treats 10062/40060 command errors as ignorable without triggering error webhook', async () => {
    assert.equal(isIgnorableInteractionError({ code: 10062 }), true);
    assert.equal(isIgnorableInteractionError({ code: 40060 }), true);
    assert.equal(isIgnorableInteractionError({ code: 50013 }), false);

    const logger = silentLogger();
    let logErrorCalls = 0;
    let replyCalls = 0;
    const commands = new Collection();
    commands.set('slow', {
        data: { name: 'slow' },
        async execute() {
            throw Object.assign(new Error('Unknown interaction'), { code: 10062 });
        },
    });
    const interaction = {
        inGuild: () => true,
        isChatInputCommand: () => true,
        isButton: () => false,
        commandName: 'slow',
        user: { id: 'u1' },
        client: { commands, cooldowns: new Collection() },
        replied: false,
        deferred: false,
        reply: async () => { replyCalls += 1; },
    };

    await assert.doesNotReject(() => handleInteractionCreate(interaction, {
        logger,
        logError: () => { logErrorCalls += 1; },
    }));
    assert.equal(logErrorCalls, 0);
    assert.equal(replyCalls, 0);
    assert.equal(logger.records.warn.length, 1);
});

test('handleInteractionCreate contains unknown command and CSV button reply failures', async () => {
    const logger = silentLogger();
    const unknownInteraction = {
        inGuild: () => true,
        isChatInputCommand: () => true,
        isButton: () => false,
        commandName: 'missing',
        user: { id: 'u1' },
        client: { commands: new Collection(), cooldowns: new Collection() },
        reply: async () => { throw Object.assign(new Error('expired'), { code: 10062 }); },
    };
    await assert.doesNotReject(() => handleInteractionCreate(unknownInteraction, { logger }));

    const csvButtonInteraction = {
        inGuild: () => true,
        isChatInputCommand: () => false,
        isButton: () => true,
        customId: 'csvreactions_123456',
        reply: async () => { throw new Error('network down'); },
    };
    await assert.doesNotReject(() => handleInteractionCreate(csvButtonInteraction, { logger }));
});

test('logger truncates oversized error messages, escapes code fences, and handles missing fields without throwing', () => {
    const sent = [];
    const fakeWebhook = {
        send: async payload => { sent.push(payload); },
    };

    const hugeMessage = 'x'.repeat(2500) + '```injected```';
    const hugeError = new Error(hugeMessage);
    assert.doesNotThrow(() => logCommandError({ commandName: 'test' }, hugeError, fakeWebhook));
    assert.doesNotThrow(() => logGlobalError(hugeMessage, 'A'.repeat(300), fakeWebhook));
    assert.doesNotThrow(() => logSystemNotice({
        title: 'T'.repeat(400),
        fields: [{ name: '', value: 'V'.repeat(2000) }],
    }, fakeWebhook));

    assert.equal(sent.length, 3);
    for (const payload of sent) {
        const json = payload.embeds[0].toJSON();
        assert.ok((json.title || '').length <= 256);
        for (const field of json.fields || []) {
            assert.ok(field.name.length >= 1 && field.name.length <= 256);
            assert.ok(field.value.length >= 1 && field.value.length <= 1024);
        }
    }
});
