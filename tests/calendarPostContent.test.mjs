import assert from 'node:assert/strict';
import test from 'node:test';

import { parseGiveawayDescription } from '../src/lib/calendarEditHelpers.js';
import {
    assertCalendarContentFits,
    buildCalendarPostContent,
    parseCalendarGiveaway,
} from '../src/lib/calendarPostContent.js';

const PRIZES = [{ prize: '景品A', winners: 1 }, { prize: '景品B', winners: 2 }];

test('a post lists its title, body and deduplicated mentions', () => {
    assert.equal(
        buildCalendarPostContent({
            title: 'お知らせ',
            description: '本文<br>2行目 @everyone <@&5>',
            mentionTokens: ['<@&5>'],
        }),
        '**お知らせ**\n本文\n2行目\n\n<@&5> @everyone',
    );
    assert.equal(buildCalendarPostContent({ title: 'お知らせ' }), '**お知らせ**');
});

test('giveaway prizes stay separate when Google Calendar saved the description as HTML', () => {
    for (const description of [
        '【景品A/1】\n【景品B/2】\n本文 @here',
        '【景品A/1】<br>【景品B/2】<br>本文 @here',
        '<div>【景品A/1】</div><div><b>【景品B/2】</b></div><p>本文 @here</p>',
        '【景品A/1】&nbsp;<br>【景品B/2】<br><br>本文 @here',
    ]) {
        assert.deepEqual(parseCalendarGiveaway({ description, mentionTokens: ['<@&5>'] }), {
            prizes: PRIZES,
            content: '<@&5> @here\n本文',
        });
        const edited = parseGiveawayDescription(description);
        assert.deepEqual(edited.prizes, PRIZES);
        assert.equal(edited.message, '本文 @here');
    }
});

test('content over the Discord limit is refused, counting the mentions added when posting', () => {
    const monitor = { mention_role: '200000000000000001' }; // 22 characters plus two line breaks
    const post = { type: 'post', summary: 'abc', monitor }; // 7 characters plus one line break
    assertCalendarContentFits({ ...post, description: 'あ'.repeat(1968) });
    assert.throws(() => assertCalendarContentFits({ ...post, description: 'あ'.repeat(1969) }), /2001文字/);
    assertCalendarContentFits({
        ...post, description: 'あ'.repeat(1969), privateProperties: { reactusMentionMode: 'none' },
    });

    const giveaway = { type: 'giveaway', summary: 'abc', monitor };
    assertCalendarContentFits({ ...giveaway, description: `${'【景品/1】\n'.repeat(400)}本文` });
    assert.throws(
        () => assertCalendarContentFits({ ...giveaway, description: `【景品/1】\n${'あ'.repeat(2000)}` }),
        /抽選の本文とメンション/,
    );
});
