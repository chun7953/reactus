import assert from 'node:assert/strict';
import test from 'node:test';
import { PermissionsBitField } from 'discord.js';
import setcalendar from '../src/commands/calendar/setcalendar.js';
import removecalendar from '../src/commands/calendar/removecalendar.js';
import setreaction from '../src/commands/reaction/setreaction.js';
import removereaction from '../src/commands/reaction/removereaction.js';
import reacttomessage from '../src/commands/reaction/reacttomessage.js';
import startannounce from '../src/commands/announce/startannounce.js';
import stopannounce from '../src/commands/announce/stopannounce.js';
import calendarpost from '../src/commands/calendar/calendarpost.js';
import calendaredit from '../src/commands/calendar/calendaredit.js';
import giveaway from '../src/commands/giveaway/giveaway.js';
import {
    assertMemberCanUseMentions,
    collectMentionIntent,
} from '../src/lib/permissionUtils.js';

function fakeInteraction({
    permissions = [],
    channelPermissions = [],
    options = {},
    subcommand = null,
    roles = [],
} = {}) {
    const member = {
        id: 'user-1',
        permissions: new PermissionsBitField(permissions),
    };
    const channel = {
        id: '100000000000000001',
        guildId: 'guild-1',
        isTextBased: () => true,
        isDMBased: () => false,
        permissionsFor: () => new PermissionsBitField(channelPermissions),
    };
    const guild = {
        id: 'guild-1',
        channels: {
            cache: new Map([[channel.id, channel]]),
            fetch: async id => (id === channel.id ? channel : null),
        },
        roles: {
            cache: new Map([
                ['guild-1', { id: 'guild-1', name: '@everyone', mentionable: false }],
                ...roles.map(r => [r.id, r]),
            ]),
        },
        members: {
            cache: new Map([[member.id, member]]),
            fetch: async id => (id === member.id ? member : null),
        },
    };
    const replies = [];
    return {
        guildId: 'guild-1',
        channelId: channel.id,
        channel,
        guild,
        member,
        user: { id: 'user-1' },
        client: { user: { id: 'bot-1' } },
        options: {
            getSubcommand: () => subcommand,
            getString: name => options[name] ?? null,
            getChannel: name => options[name] ?? channel,
            getRole: name => options[name] ?? null,
        },
        deferReply: async () => {},
        editReply: async payload => {
            replies.push(typeof payload === 'string' ? payload : payload.content);
        },
        replies,
    };
}

test('all mutating calendar, reaction, and announcement slash commands declare ManageMessages default permission', () => {
    const manageMessagesBit = String(PermissionsBitField.Flags.ManageMessages);
    for (const command of [
        setcalendar,
        removecalendar,
        calendarpost,
        calendaredit,
        setreaction,
        removereaction,
        reacttomessage,
        startannounce,
        stopannounce,
    ]) {
        const json = command.data.toJSON();
        assert.equal(
            json.default_member_permissions,
            manageMessagesBit,
            `${json.name} must require ManageMessages by default`,
        );
    }
});

test('/giveaway does not require ManageMessages default permission so delegated roles and /giveaway list remain accessible', () => {
    const json = giveaway.data.toJSON();
    assert.equal(json.default_member_permissions, undefined);
});

test('mutating commands reject members without ManageMessages on the target channel at runtime', async () => {
    for (const [command, options, subcommand] of [
        [setcalendar, { trigger_keyword: '連絡', calendar_id: 'test@cal' }, null],
        [removecalendar, { trigger_keyword: '連絡' }, null],
        [calendarpost, {}, 'post'],
        [calendarpost, {}, 'giveaway'],
        [setreaction, { emojis: '👍', trigger: 'hello' }, null],
        [removereaction, { trigger: 'hello' }, null],
        [reacttomessage, { message_id: '123456789012345678' }, null],
        [startannounce, { message: '案内文' }, null],
        [stopannounce, {}, null],
    ]) {
        const interaction = fakeInteraction({
            channelPermissions: [PermissionsBitField.Flags.ViewChannel],
            options,
            subcommand,
        });
        await command.execute(interaction);
        assert.equal(interaction.replies.length, 1);
        assert.match(interaction.replies[0], /権限がありません/);
    }
});

test('/startannounce blocks @everyone and unmentionable roles without MentionEveryone', async () => {
    const interaction = fakeInteraction({
        channelPermissions: [
            PermissionsBitField.Flags.ViewChannel,
            PermissionsBitField.Flags.ManageMessages,
        ],
        options: { message: 'お知らせ @everyone' },
    });
    await startannounce.execute(interaction);
    assert.equal(interaction.replies.length, 1);
    assert.match(interaction.replies[0], /@everyone/);
});

test('collectMentionIntent and assertMemberCanUseMentions enforce Discord mention rules', () => {
    const intent = collectMentionIntent({
        text: '重要:@here／<@&300000000000000001> <#100000000000000001>',
        mention: { mode: 'custom', targets: [{ type: 'role', id: '300000000000000002' }] },
    });
    assert.equal(intent.hasBroadcast, true);
    assert.deepEqual([...intent.roleIds], ['300000000000000001', '300000000000000002']);

    const guild = {
        id: 'guild-1',
        roles: {
            cache: new Map([
                ['300000000000000001', { id: '300000000000000001', mentionable: true }],
                ['300000000000000002', { id: '300000000000000002', mentionable: false }],
            ]),
        },
    };
    const member = { id: 'mod-1' };
    const channelNoMentionAll = {
        permissionsFor: () => new PermissionsBitField([PermissionsBitField.Flags.ManageMessages]),
    };
    const channelWithMentionAll = {
        permissionsFor: () => new PermissionsBitField([
            PermissionsBitField.Flags.ManageMessages,
            PermissionsBitField.Flags.MentionEveryone,
        ]),
    };

    assert.doesNotThrow(() => assertMemberCanUseMentions({
        guild,
        member,
        channel: channelNoMentionAll,
        text: '<@&300000000000000001> <#100000000000000001>',
    }));
    assert.throws(() => assertMemberCanUseMentions({
        guild,
        member,
        channel: channelNoMentionAll,
        text: '<@&300000000000000002>',
    }), /メンション不可のロール/);
    assert.throws(() => assertMemberCanUseMentions({
        guild,
        member,
        channel: channelNoMentionAll,
        text: '<@&999999999999999999>',
    }), /存在しないロール/);
    assert.doesNotThrow(() => assertMemberCanUseMentions({
        guild,
        member,
        channel: channelWithMentionAll,
        text: '@everyone <@&300000000000000002>',
    }));
});
