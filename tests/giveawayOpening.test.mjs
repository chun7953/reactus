import assert from 'node:assert/strict';
import test from 'node:test';
import { ActionRowBuilder, ButtonBuilder, ButtonStyle, EmbedBuilder } from 'discord.js';

import { openDeliveredGiveaway, reopenStuckGiveaway } from '../src/lib/taskMonitor.js';

const MARKER = 'Reactus投稿: d1015e26f29428a958024829';
const silent = { log() {}, warn() {}, error() {} };

function toMessageShape(id, payload) {
    return {
        id,
        client: {},
        embeds: payload.embeds.map(embed => (embed.toJSON ? embed.toJSON() : embed)),
        components: payload.components.map(row => {
            const json = row.toJSON ? row.toJSON() : row;
            return { components: json.components.map(button => ({ customId: button.custom_id, disabled: Boolean(button.disabled) })) };
        }),
    };
}

function fakeMessage({ id = '1583807067804794903', footer = MARKER, disabled = true, customId = 'giveaway_participate', applyEdit = true } = {}) {
    const embed = new EmbedBuilder().setTitle('🎉 景品: テスト').setFooter(footer ? { text: footer } : null);
    const button = new ButtonBuilder().setCustomId(customId).setLabel('参加する').setStyle(ButtonStyle.Primary).setDisabled(disabled);
    const message = toMessageShape(id, { embeds: [embed], components: [new ActionRowBuilder().addComponents(button)] });
    message.edits = [];
    message.edit = async payload => {
        message.edits.push(payload);
        return applyEdit ? toMessageShape(id, payload) : toMessageShape(id, {
            embeds: [embed], components: [new ActionRowBuilder().addComponents(button)],
        });
    };
    return message;
}

function fakePool(running = true) {
    return { queries: 0, async query() { this.queries += 1; return { rows: running ? [{ '?column?': 1 }] : [] }; } };
}

test('delivered calendar giveaway is opened with its message ID and an enabled button', async () => {
    const message = fakeMessage();
    await openDeliveredGiveaway(fakePool(), message, MARKER, { logger: silent });
    assert.equal(message.edits.length, 1);
    const [payload] = message.edits;
    assert.equal(payload.embeds[0].toJSON().footer.text, `メッセージID: ${message.id} | ${MARKER}`);
    assert.equal(Boolean(payload.components[0].toJSON().components[0].disabled), false);
});

test('opening throws when Discord does not confirm the enabled button, so delivery retries', async () => {
    const message = fakeMessage({ applyEdit: false });
    await assert.rejects(
        openDeliveredGiveaway(fakePool(), message, MARKER, { logger: silent }),
        /did not confirm opening giveaway/,
    );
});

test('an already-open delivered giveaway is left untouched on recovery', async () => {
    const message = fakeMessage({ disabled: false, footer: `メッセージID: 1583807067804794903 | ${MARKER}` });
    const pool = fakePool();
    await openDeliveredGiveaway(pool, message, MARKER, { logger: silent });
    assert.equal(message.edits.length, 0);
    assert.equal(pool.queries, 0);
});

test('a giveaway that is no longer running is not reopened', async () => {
    const message = fakeMessage();
    await openDeliveredGiveaway(fakePool(false), message, MARKER, { logger: silent });
    assert.equal(message.edits.length, 0);
});

test('periodic validation reopens a running giveaway stuck with a disabled button', async () => {
    const message = fakeMessage();
    assert.equal(await reopenStuckGiveaway(fakePool(), message, { logger: silent }), true);
    assert.equal(message.edits[0].embeds[0].toJSON().footer.text, `メッセージID: ${message.id} | ${MARKER}`);
    assert.equal(Boolean(message.edits[0].components[0].toJSON().components[0].disabled), false);
});

test('stuck manual giveaway keeps its own button ID and plain message ID footer', async () => {
    const message = fakeMessage({ footer: null, customId: 'giveaway_participate:1:2' });
    assert.equal(await reopenStuckGiveaway(fakePool(), message, { logger: silent }), true);
    assert.equal(message.edits[0].embeds[0].toJSON().footer.text, `メッセージID: ${message.id}`);
    assert.equal(message.edits[0].components[0].toJSON().components[0].custom_id, 'giveaway_participate:1:2');
});

test('open giveaways and other bot messages are not touched by the stuck check', async () => {
    const open = fakeMessage({ disabled: false });
    const other = fakeMessage({ customId: 'poll_vote' });
    const pool = fakePool();
    assert.equal(await reopenStuckGiveaway(pool, open, { logger: silent }), false);
    assert.equal(await reopenStuckGiveaway(pool, other, { logger: silent }), false);
    assert.equal(open.edits.length + other.edits.length, 0);
    assert.equal(pool.queries, 0);
});
