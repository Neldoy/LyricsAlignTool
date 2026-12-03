// LyricsAlignTool 前端纯函数单测（Node 22+，无第三方依赖）。
//
// 用法:
//   node --test scripts/frontend_unit_tests.mjs
//
// 只覆盖无 DOM / 无全局副作用的模块：pre_text.js（预处理文本编解码）、
// model.js（行规范化 / 质量检查 / 播放行定位）、state.js（测试用 S）。
// 不读写文件、不起浏览器；需要 S 的用例在 try/finally 里设置并恢复。

import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import {
  buildPreText,
  parsePreWords,
  parsePreText,
  preBlockAtCaret,
  preBlockMeta,
  preBlockText
} from '../app/static/assets/pre_text.js';
import {
  buildDoc,
  copyWords,
  findPlayingLine,
  lineQuality,
  normLine,
  recomputeLine,
  reflowLine
} from '../app/static/assets/model.js';
import { S } from '../app/static/assets/state.js';

// ---------------------------------------------------------------- 固定构造

const LINE_A = {
  ocr_start_ms: 1000,
  ocr_end_ms: 2500,
  ocr_text: '甲乙',
  start_ms: 1200,
  end_ms: 2000,
  words: [
    { char: '甲', start_ms: 1200, end_ms: 1500 },
    { char: '乙', start_ms: 1500, end_ms: 2000 }
  ]
};

const LINE_B = {
  ocr_start_ms: 1000,
  ocr_end_ms: 2000,
  ocr_text: '丙丁',
  start_ms: 1100,
  end_ms: 2000,
  words: [
    { char: '丙', start_ms: 1100, end_ms: 1500 },
    { char: '丁', start_ms: 1500, end_ms: 2000 }
  ]
};

const TWO_BLOCK_TEXT = buildPreText([LINE_A, LINE_B]);

// S 的快照 / 恢复（只碰测试用到的字段）
function snapS() {
  return { lines: S.lines, durationMs: S.durationMs };
}
function restoreS(snap) {
  S.lines = snap.lines;
  S.durationMs = snap.durationMs;
}

// ---------------------------------------------------------------- preBlockText

describe('preBlockText', () => {
  test('普通行：OCR 窗口 / 逐字时间 / 文本按格式输出', () => {
    assert.equal(
      preBlockText(LINE_A),
      '[字幕] [1000,1500]甲乙\n[语音] [1200,800]甲(1200,300)乙(1500,500)'
    );
  });

  test('placeholder 行补 "？"，OCR 窗口回退到行起止', () => {
    assert.equal(
      preBlockText({ kind: 'placeholder', start_ms: 500, end_ms: 900, words: [] }),
      '[字幕] [500,400]？\n[语音] [500,400]'
    );
  });

  test('负时长按 0 输出；数字取整', () => {
    assert.equal(
      preBlockText({
        ocr_start_ms: 100,
        ocr_end_ms: 50,
        ocr_text: '甲',
        start_ms: 90,
        end_ms: 50,
        words: [{ char: '甲', start_ms: 99.6, end_ms: 50 }]
      }),
      '[字幕] [100,0]甲\n[语音] [90,0]甲(100,0)'
    );
  });

  test('words 缺省：token 串为空', () => {
    assert.equal(
      preBlockText({ ocr_start_ms: 0, ocr_end_ms: 0, start_ms: 0, end_ms: 0 }),
      '[字幕] [0,0]\n[语音] [0,0]'
    );
  });

  test('w.char 为 null / undefined：按空串输出，仅剩时间括号', () => {
    assert.equal(
      preBlockText({
        ocr_start_ms: 0,
        ocr_end_ms: 100,
        start_ms: 0,
        end_ms: 100,
        words: [
          { char: null, start_ms: 0, end_ms: 50 },
          { start_ms: 50, end_ms: 100 }
        ]
      }),
      '[字幕] [0,100]\n[语音] [0,100](0,50)(50,50)'
    );
  });
});

// ---------------------------------------------------------------- buildPreText

describe('buildPreText', () => {
  test('块之间恰好一个空行', () => {
    assert.equal(TWO_BLOCK_TEXT, preBlockText(LINE_A) + '\n\n' + preBlockText(LINE_B));
    assert.equal(TWO_BLOCK_TEXT.split('\n\n').length, 2);
    assert.equal(TWO_BLOCK_TEXT.includes('\n\n\n'), false);
  });

  test('空行列表得到空文本', () => {
    assert.equal(buildPreText([]), '');
  });
});

// ---------------------------------------------------------------- parsePreWords

describe('parsePreWords', () => {
  test('解析逐字 token，dur 转 end', () => {
    assert.deepEqual(parsePreWords('甲(100,50)乙(200,30)', 1), [
      { char: '甲', start_ms: 100, end_ms: 150 },
      { char: '乙', start_ms: 200, end_ms: 230 }
    ]);
  });

  test('token 前允许空白；负 dur 文本被当作无时间字符', () => {
    assert.deepEqual(parsePreWords(' 甲 (100,50)', 2), [
      { char: '甲', start_ms: 100, end_ms: 150 }
    ]);
    assert.throws(() => parsePreWords('甲(100,-5)', 2), /存在无时间的字符/);
  });
});

// ---------------------------------------------------------------- parsePreText

describe('parsePreText', () => {
  test('build → parse 往返字段一致', () => {
    const blocks = parsePreText(TWO_BLOCK_TEXT, 2);
    assert.deepEqual(blocks, [
      {
        ocrStart: 1000,
        ocrDur: 1500,
        ocrText: '甲乙',
        start: 1200,
        dur: 800,
        words: [
          { char: '甲', start_ms: 1200, end_ms: 1500 },
          { char: '乙', start_ms: 1500, end_ms: 2000 }
        ],
        text: '甲乙'
      },
      {
        ocrStart: 1000,
        ocrDur: 1000,
        ocrText: '丙丁',
        start: 1100,
        dur: 900,
        words: [
          { char: '丙', start_ms: 1100, end_ms: 1500 },
          { char: '丁', start_ms: 1500, end_ms: 2000 }
        ],
        text: '丙丁'
      }
    ]);
  });

  test('expectedLines 不匹配抛错', () => {
    assert.throws(
      () => parsePreText(TWO_BLOCK_TEXT, 3),
      /块数 2 与模型行数 3 不一致/
    );
  });

  test('expectedLines 为 null 时不校验块数', () => {
    assert.equal(parsePreText(TWO_BLOCK_TEXT, null).length, 2);
  });

  test('行 start 以首字为准（括号 start 不参与）', () => {
    const blocks = parsePreText(
      '[字幕] [66100,6000]原来纱帽罩哇罩嫦娥哪\n' +
      '[语音] [73280,4260]我(72720,560)考(73280,679)',
      1
    );
    assert.equal(blocks[0].start, 72720);
  });

  test('空 [语音] 行抛错', () => {
    assert.throws(
      () => parsePreText('[字幕] [0,100]x\n[语音] [0,100]', 1),
      { message: '第 1 块[语音]行为空' }
    );
  });

  test('块只有 1 行抛错', () => {
    assert.throws(
      () => parsePreText('[字幕] [0,500]甲', 1),
      /第 1 块应为 2 行（\[字幕\] \+ \[语音\]），实际 1 行/
    );
  });

  test('[字幕]/[语音] 顺序错抛错', () => {
    assert.throws(
      () => parsePreText('[语音] [0,500]\n[字幕] [0,500]甲', 1),
      /第 1 块第 1 行必须是 \[字幕\]/
    );
    assert.throws(
      () => parsePreText('[字幕] [0,500]甲\n[字幕] [0,500]乙', 1),
      /第 1 块第 2 行必须是 \[语音\]/
    );
  });

  test('行格式破损抛错', () => {
    assert.throws(
      () => parsePreText('[字幕]oops\n[语音] [0,100]', 1),
      /第 1 块第 1 行格式破损/
    );
  });

  test('token 非单字抛错', () => {
    assert.throws(
      () => parsePreText('[字幕] [0,100]x\n[语音] [0,100]甲乙(0,50)', 1),
      /非单字标注/
    );
  });

  test('无时间字符残留抛错', () => {
    assert.throws(
      () => parsePreText('[字幕] [0,100]x\n[语音] [0,100]甲(0,50)x', 1),
      { message: '第 1 块[语音]行存在无时间的字符：x' }
    );
    assert.throws(
      () => parsePreText('[字幕] [0,100]x\n[语音] [0,100]甲()', 1),
      { message: '第 1 块[语音]行存在无时间的字符：甲()' }
    );
  });

  test('块内 3 行及以上抛错', () => {
    assert.throws(
      () => parsePreText(
        '[字幕] [0,100]甲\n[语音] [0,100]甲(0,50)\n多余行',
        1
      ),
      { message: '第 1 块应为 2 行（[字幕] + [语音]），实际 3 行' }
    );
  });

  test('块内空白行被过滤，kept 仍为 2 行', () => {
    const text =
      '[字幕] [0,100]甲\n[语音] [0,100]甲(0,50)\n\n\n' +
      '[字幕] [100,100]乙\n[语音] [100,100]乙(100,50)';
    const blocks = parsePreText(text, 2);
    assert.equal(blocks.length, 2);
    assert.equal(blocks[0].text, '甲');
    assert.equal(blocks[0].start, 0);
    assert.equal(blocks[1].text, '乙');
    assert.equal(blocks[1].start, 100);
    assert.equal(blocks[1].ocrStart, 100);
    assert.equal(blocks[1].ocrDur, 100);
    assert.equal(blocks[1].dur, 100);
  });

  test('ocrText 去掉首尾空白', () => {
    const blocks = parsePreText('[字幕] [0,100]  甲  \n[语音] [0,100]甲(0,50)', 1);
    assert.equal(blocks[0].ocrText, '甲');
    assert.equal(blocks[0].text, '甲');
  });

  test('空文本：expectedLines=0 返回空数组，否则块数不符', () => {
    assert.deepEqual(parsePreText('', 0), []);
    assert.throws(() => parsePreText('', 1), /块数 0 与模型行数 1 不一致/);
  });

  test('CRLF / 多余空行容错：解析字段完整', () => {
    const text = '[字幕] [100,250]甲乙\r\n[语音] [120,80]甲(120,30)乙(150,50)\r\n\r\n\r\n';
    assert.deepEqual(parsePreText(text, 1), [
      {
        ocrStart: 100,
        ocrDur: 250,
        ocrText: '甲乙',
        start: 120,
        dur: 80,
        words: [
          { char: '甲', start_ms: 120, end_ms: 150 },
          { char: '乙', start_ms: 150, end_ms: 200 }
        ],
        text: '甲乙'
      }
    ]);
  });
});

// ---------------------------------------------------------------- 块元数据

describe('preBlockMeta / preBlockAtCaret', () => {
  const text = '[字幕] [0,10]甲\n[语音] [0,10]甲(0,10)\n\n[字幕] [10,10]乙\n[语音] [10,10]乙(10,10)';
  const gap = text.indexOf('\n\n');
  const meta = preBlockMeta(text);

  test('charStart / charEnd / 块号', () => {
    assert.deepEqual(meta, [
      { block: 1, charStart: 0, charEnd: gap },
      { block: 2, charStart: gap + 2, charEnd: text.length }
    ]);
  });

  test('块首 / 块尾命中，块间空行与块外返回 -1', () => {
    assert.equal(preBlockAtCaret(0, meta), 1);
    assert.equal(preBlockAtCaret(meta[0].charEnd, meta), 1);
    assert.equal(preBlockAtCaret(gap + 1, meta), -1);
    assert.equal(preBlockAtCaret(meta[1].charStart, meta), 2);
    assert.equal(preBlockAtCaret(meta[1].charEnd, meta), 2);
    assert.equal(preBlockAtCaret(text.length + 1, meta), -1);
    assert.equal(preBlockAtCaret(0, undefined), -1);
  });

  test('负坐标钳制为 0 后按第 1 块处理，超大坐标返回 -1', () => {
    assert.equal(preBlockAtCaret(-10, meta), 1);
    assert.equal(preBlockAtCaret(-1e9, meta), 1);
    assert.equal(preBlockAtCaret(1e9, meta), -1);
  });

  test('空文本无块', () => {
    assert.deepEqual(preBlockMeta(''), []);
    assert.deepEqual(preBlockMeta(null), []);
  });

  test('孤立 [字幕] 行：charEnd 为该行行尾', () => {
    const t = '孤立文本\n[字幕] [0,10]甲\n后面没有语音';
    assert.deepEqual(preBlockMeta(t), [
      { block: 1, charStart: t.indexOf('[字幕]'), charEnd: t.indexOf('[字幕]') + '[字幕] [0,10]甲'.length }
    ]);
  });

  test('孤立 [语音] 行（前面无 [字幕]）不产生块', () => {
    const t = '[语音] [0,10]\n[字幕] [0,10]甲\n[语音] [0,10]甲(0,10)';
    const blocks = preBlockMeta(t);
    assert.equal(blocks.length, 1);
    assert.deepEqual(blocks[0], {
      block: 1,
      charStart: t.indexOf('[字幕]'),
      charEnd: t.length
    });
  });

  test('非连续块（块间夹无关文本 / 多空行）的块号与范围', () => {
    const t =
      '[字幕] [0,10]甲\n[语音] [0,10]甲(0,10)\n\n无关文本\n\n\n' +
      '[字幕] [10,10]乙\n[语音] [10,10]乙(10,10)';
    const firstEnd = t.indexOf('\n\n无关文本');
    const secondStart = t.indexOf('[字幕] [10,10]乙');
    assert.deepEqual(preBlockMeta(t), [
      { block: 1, charStart: 0, charEnd: firstEnd },
      { block: 2, charStart: secondStart, charEnd: t.length }
    ]);
  });

  test('预置 [语音] 后的下一块正常编号', () => {
    const t = '[语音] 噪声\n[字幕] [0,10]甲\n[语音] [0,10]甲(0,10)\n\n[字幕] [10,10]乙\n[语音] [10,10]乙(10,10)';
    assert.deepEqual(preBlockMeta(t).map((b) => b.block), [1, 2]);
  });
});

// ---------------------------------------------------------------- model

describe('model：normLine', () => {
  test('有 words：取整、行 start 用首字 start、end 用末字 end', () => {
    const out = normLine({
      start_ms: 1000,
      end_ms: 9999,
      text: '',
      ocr_text: 'OCR',
      words: [
        { char: '甲', start_ms: 1111.4, end_ms: 1500.6 },
        { char: '乙', start_ms: 2000, end_ms: 2500 }
      ]
    });
    assert.deepEqual(out.words, [
      { char: '甲', start_ms: 1111, end_ms: 1501 },
      { char: '乙', start_ms: 2000, end_ms: 2500 }
    ]);
    assert.equal(out.start_ms, 1111);
    assert.equal(out.end_ms, 2500);
    assert.equal(out.text, '甲乙');
    assert.equal(out.ocr_text, 'OCR');
  });

  test('只有文本：按行起止均分字块', () => {
    const out = normLine({ start_ms: 1000, end_ms: 2000, text: '甲乙' });
    assert.deepEqual(out.words, [
      { char: '甲', start_ms: 1000, end_ms: 1500 },
      { char: '乙', start_ms: 1500, end_ms: 2000 }
    ]);
    assert.equal(out.start_ms, 1000);
    assert.equal(out.end_ms, 2000);
    assert.equal(out.text, '甲乙');
  });

  test('start==end==0 不伪造字块', () => {
    const out = normLine({ start_ms: 0, end_ms: 0, text: '甲乙' });
    assert.deepEqual(out.words, []);
    assert.equal(out.text, '甲乙');
    assert.equal(out.start_ms, 0);
    assert.equal(out.end_ms, 0);
  });

  test('丢弃空字符的字，文本仍取拼接', () => {
    const out = normLine({
      words: [
        { char: '', start_ms: 1, end_ms: 2 },
        { char: '甲', start_ms: 10, end_ms: 20 }
      ]
    });
    assert.deepEqual(out.words, [{ char: '甲', start_ms: 10, end_ms: 20 }]);
    assert.equal(out.start_ms, 10);
    assert.equal(out.end_ms, 20);
    assert.equal(out.text, '甲');
  });
});

describe('model：buildDoc', () => {
  test('行 start/end/text 按首字/末字重算（覆盖旧括号值）', () => {
    const snap = snapS();
    try {
      S.lines = [{
        start_ms: 73280,
        end_ms: 77940,
        text: '旧',
        words: [
          { char: '我', start_ms: 72720, end_ms: 73280 },
          { char: '考', start_ms: 73280, end_ms: 73959 }
        ]
      }];
      const doc = buildDoc();
      assert.equal(doc.version, 2);
      assert.equal(doc.lines[0].start_ms, 72720);
      assert.equal(doc.lines[0].end_ms, 73959);
      assert.equal(doc.lines[0].text, '我考');
    } finally {
      restoreS(snap);
    }
  });
});

describe('model：recomputeLine / reflowLine / copyWords', () => {
  test('recomputeLine 取全行最小 start / 最大 end', () => {
    const l = {
      start_ms: 0,
      end_ms: 0,
      text: '旧',
      words: [
        { char: '甲', start_ms: 1200, end_ms: 1300 },
        { char: '乙', start_ms: 1100, end_ms: 1600 }
      ]
    };
    assert.equal(recomputeLine(l), l);
    assert.equal(l.start_ms, 1100);
    assert.equal(l.end_ms, 1600);
    assert.equal(l.text, '甲乙');
  });

  test('recomputeLine 无 words 时原样返回', () => {
    const l = { start_ms: 5, end_ms: 6, text: '旧', words: [] };
    assert.equal(recomputeLine(l), l);
    assert.equal(l.start_ms, 5);
    assert.equal(l.end_ms, 6);
  });

  test('reflowLine 严格取首字 start / 末字 end', () => {
    const l = {
      start_ms: 0,
      end_ms: 0,
      text: '旧',
      words: [
        { char: '甲', start_ms: 500, end_ms: 600 },
        { char: '乙', start_ms: 700, end_ms: 900 }
      ]
    };
    assert.equal(reflowLine(l), l);
    assert.equal(l.text, '甲乙');
    assert.equal(l.start_ms, 500);
    assert.equal(l.end_ms, 900);
  });

  test('reflowLine 无 words 只清空 text', () => {
    const l = { start_ms: 5, end_ms: 6, text: '旧', words: [] };
    reflowLine(l);
    assert.equal(l.text, '');
    assert.equal(l.start_ms, 5);
  });

  test('copyWords 深拷贝只保留三字段', () => {
    const src = [{ char: '甲', start_ms: 1, end_ms: 2, extra: 'x' }];
    const out = copyWords(src);
    assert.deepEqual(out, [{ char: '甲', start_ms: 1, end_ms: 2 }]);
    assert.notEqual(out[0], src[0]);
    out[0].start_ms = 99;
    assert.equal(src[0].start_ms, 1);
  });
});

// ---------------------------------------------------------------- lineQuality

describe('lineQuality', () => {
  test('无 words 且行时长 ≤ 0：error', () => {
    assert.deepEqual(
      lineQuality({ start_ms: 1000, end_ms: 1000, text: 'x', words: [] }),
      { level: 'error', reasons: ['行时长 ≤ 0'] }
    );
  });

  test('有 words 但行 end ≤ start：error', () => {
    const q = lineQuality({
      start_ms: 1000,
      end_ms: 1000,
      words: [{ char: 'a', start_ms: 1000, end_ms: 1000 }]
    });
    assert.equal(q.level, 'error');
    assert.ok(q.reasons.includes('行 end ≤ start'));
    assert.ok(q.reasons.includes('第1字 end ≤ start'));
  });

  test('行时长 < 500ms：warn', () => {
    const q = lineQuality({
      start_ms: 0,
      end_ms: 400,
      words: [{ char: 'a', start_ms: 0, end_ms: 400 }]
    });
    assert.deepEqual(q, { level: 'warn', reasons: ['行时长 < 500ms'] });
  });

  test('字重叠：warn', () => {
    const q = lineQuality({
      start_ms: 0,
      end_ms: 1000,
      words: [
        { char: 'a', start_ms: 0, end_ms: 600 },
        { char: 'b', start_ms: 500, end_ms: 1000 }
      ]
    });
    assert.equal(q.level, 'warn');
    assert.deepEqual(q.reasons, ['字重叠']);
  });

  test('时间越界（S.durationMs）：warn', () => {
    const snap = snapS();
    try {
      S.durationMs = 1000;
      const q = lineQuality({
        start_ms: 0,
        end_ms: 1200,
        words: [{ char: 'a', start_ms: 0, end_ms: 1200 }]
      });
      assert.equal(q.level, 'warn');
      assert.ok(q.reasons.includes('时间越界'));

      const q2 = lineQuality({
        start_ms: 0,
        end_ms: 500,
        words: [{ char: 'a', start_ms: -10, end_ms: 500 }]
      });
      assert.ok(q2.reasons.includes('时间越界'));
    } finally {
      restoreS(snap);
    }
  });

  test('字 end 恰等于 S.durationMs 不越界；start < 0 越界', () => {
    const snap = snapS();
    try {
      S.durationMs = 1000;
      assert.deepEqual(
        lineQuality({
          start_ms: 0,
          end_ms: 1000,
          words: [{ char: 'a', start_ms: 0, end_ms: 1000 }]
        }),
        { level: 'ok', reasons: [] }
      );

      const q = lineQuality({
        start_ms: 0,
        end_ms: 1000,
        words: [{ char: 'a', start_ms: -1, end_ms: 1000 }]
      });
      assert.equal(q.level, 'warn');
      assert.deepEqual(q.reasons, ['时间越界']);
    } finally {
      restoreS(snap);
    }
  });

  test('干净行：ok 无告警', () => {
    assert.deepEqual(
      lineQuality({
        start_ms: 0,
        end_ms: 1000,
        words: [
          { char: 'a', start_ms: 0, end_ms: 500 },
          { char: 'b', start_ms: 500, end_ms: 1000 }
        ]
      }),
      { level: 'ok', reasons: [] }
    );
  });
});

// ---------------------------------------------------------------- findPlayingLine

describe('findPlayingLine', () => {
  test('命中区间内返回该行；区间外返回最近行', () => {
    const snap = snapS();
    try {
      S.lines = [
        { start_ms: 0, end_ms: 1000 },
        { start_ms: 2000, end_ms: 3000 },
        { start_ms: 4000, end_ms: 5000 }
      ];
      assert.equal(findPlayingLine(0), 0);
      assert.equal(findPlayingLine(1000), 0);
      assert.equal(findPlayingLine(2500), 1);
      assert.equal(findPlayingLine(1500), 0); // 与两行等距，取先出现的
      assert.equal(findPlayingLine(1800), 1);
      assert.equal(findPlayingLine(3500), 1);
      assert.equal(findPlayingLine(3700), 2);
      assert.equal(findPlayingLine(-500), 0);
      assert.equal(findPlayingLine(6000), 2);
    } finally {
      restoreS(snap);
    }
  });

  test('end < start 的行按零时长处理', () => {
    const snap = snapS();
    try {
      S.lines = [{ start_ms: 5000, end_ms: 1000 }];
      assert.equal(findPlayingLine(5000), 0);
      assert.equal(findPlayingLine(1000), 0);
    } finally {
      restoreS(snap);
    }
  });

  test('空行列表返回 -1', () => {
    const snap = snapS();
    try {
      S.lines = [];
      assert.equal(findPlayingLine(123), -1);
    } finally {
      restoreS(snap);
    }
  });
});
