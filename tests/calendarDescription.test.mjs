import assert from 'node:assert/strict';
import test from 'node:test';
import { formatCalendarPostDescription } from '../src/lib/calendarDescription.js';

const cases = [
    [
        "<br>【レイドアンケ】<br>毎週水曜<h3><b>入口週｜入口英雄</b></h3><h3><b>地下週｜地下英雄</b></h3><br>確認お願いします。<br><strong><b>⚠締め切り 火曜日22時⚠</b></strong>",
        "\n【レイドアンケ】\n毎週水曜\n### **入口週｜入口英雄**\n### **地下週｜地下英雄**\n\n確認お願いします。\n**⚠締め切り 火曜日22時⚠**"
    ],
    [
        "<@&961468425262207047>\n> 今週のみ欠席 → ❌\n**既存の太字** <:custom:123> <t:123:F> <#123>",
        "<@&961468425262207047>\n> 今週のみ欠席 → ❌\n**既存の太字** <:custom:123> <t:123:F> <#123>"
    ],
    [
        "&lt;@&amp;123&gt;<BR /><div class=\"text\">A&nbsp;&amp; B</div><p><i>斜体</i> <u>下線</u></p>",
        "<@&123>\nA & B\n*斜体* __下線__\n"
    ],
    [
        "&lt;b&gt; literal &lt;/b&gt;",
        "<b> literal </b>"
    ],
    [
        "",
        ""
    ]
];

for (const [index, [input, expected]] of cases.entries()) {
    test(`Calendar post description regression ${index + 1}`, () => {
        assert.equal(formatCalendarPostDescription(input), expected);
    });
}
