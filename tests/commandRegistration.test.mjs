import assert from 'node:assert/strict';
import test from 'node:test';
import { getCommandRegistrationStatus, syncApplicationCommands } from '../src/lib/commandRegistration.js';

const commands = new Map([['editpost', { data: { toJSON: () => ({ name: 'editpost', type: 1 }) } }]]);
const applicationId = '123456789012345678';

test('command sync verifies registered command names with Discord readback', async () => {
    const calls = [];
    const rest = {
        put: async (route, payload) => calls.push(['put', route, payload]),
        get: async route => { calls.push(['get', route]); return [{ name: 'editpost', type: 1 }]; },
    };
    assert.equal(await syncApplicationCommands(commands, { applicationId, rest }), 1);
    assert.equal(calls.length, 2);
    assert.equal(calls[0][1], calls[1][1]);
    assert.equal(getCommandRegistrationStatus().state, 'verified');
    assert.equal(getCommandRegistrationStatus().registeredCount, 1);
});

test('missing registration cannot be reported as success', async () => {
    const rest = { put: async () => [], get: async () => [] };
    await assert.rejects(syncApplicationCommands(commands, { applicationId, rest }), /readback differs/);
    assert.equal(getCommandRegistrationStatus().state, 'failed');
    assert.deepEqual(getCommandRegistrationStatus().missingCommands, ['editpost']);
});

test('provider failures expose only the numeric error code', async () => {
    const rest = { put: async () => { throw Object.assign(new Error('private provider detail'), { code: 50001 }); } };
    await assert.rejects(syncApplicationCommands(commands, { applicationId, rest }));
    const status = getCommandRegistrationStatus();
    assert.equal(status.state, 'failed');
    assert.equal(status.errorCode, 50001);
    assert.equal(JSON.stringify(status).includes('private provider detail'), false);
});
