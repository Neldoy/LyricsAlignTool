// LyricsAlignTool 前端纯函数单测（Node 22+，无第三方依赖）。
//
// 用法:
//   node --test scripts/frontend_unit_tests.mjs
//
// 覆盖无 DOM 的模块：pre_text.js（v2 文本编解码）、text_sync.js（结构合并）、
// checks.js（L1/L2 行时间校验）、model.js（行规范化 / 质量检查 / 播放行定位）、
// state.js（测试用 S），以及 editor.js 的 commitText（用 el.draftEditor 桩，无 DOM）。
// 不读写文件、不起浏览器；需要 S / el 的用例在 try/finally 里设置并恢复。

import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import {
  buildPreText,
  cjkChars,
  lineWindow,
  ocrCopyPlan,
  parsePreWords,
  parsePreText,
  preBlockAtCaret,
  preBlockMeta,
  preBlockText
} from '../app/static/assets/pre_text.js';
import {
  isPlaceholderText,
  lcsPairs,
  lineSig,
  mapCurrent,
  mergeLines
} from '../app/static/assets/text_sync.js';
import {
  checkBetween,
  checkLine,
  checkLines,
  checkModel,
  issueLabel,
  issueWhere
} from '../app/static/assets/checks.js';
import {
  repairLines,
  SEAM_GAP_MS
} from '../app/static/assets/repair.js';
import {
  buildDoc,
  copyWords,
  findPlayingLine,
  lineQuality,
  normLine,
  recomputeLine,
  reflowLine,
  syncLineWindow
} from '../app/static/assets/model.js';
import { editWordAt, opInsertWord, opInsertWordAfter } from '../app/static/assets/editing.js';
import { hitWordBoundary } from '../app/static/assets/canvas.js';
import { commitText, runPrecheck } from '../app/static/assets/editor.js';
import { S, el } from '../app/static/assets/state.js';

// ---------------------------------------------------------------- 固定构造

/* 模型行 fixtures。D14 已废：win_* 是派生显示字段，故意把它设得比首末字宽，
 * 用来证明 preBlockText / 校验都只认首末字。 */
const LINE_A = {
  ocr_start_ms: 1000,
  ocr_end_ms: 2500,
  ocr_text: '甲乙',
  win_start_ms: 1150,
  win_end_ms: 2050,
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
  win_start_ms: 1050,
  win_end_ms: 2050,
  start_ms: 1100,
  end_ms: 2000,
  words: [
    { char: '丙', start_ms: 1100, end_ms: 1500 },
    { char: '丁', start_ms: 1500, end_ms: 2000 }
  ]
};

const TWO_BLOCK_TEXT = buildPreText([LINE_A, LINE_B]);
const TWO_BLOCK_GAP = TWO_BLOCK_TEXT.indexOf('\n\n');

/* 按字均分 [s,e] 造模型行（测试用；够长就不会出现 0ms 字）。 */
function mkModel(text, s, e, extra) {
  const chars = Array.from(text);
  const n = chars.length;
  const words = [];
  let prev = s;
  for (let i = 0; i < n; i++) {
    const end = i === n - 1 ? e : Math.round(s + (e - s) * (i + 1) / n);
    words.push({ char: chars[i], start_ms: prev, end_ms: end });
    prev = end;
  }
  return Object.assign({
    start_ms: s,
    end_ms: e,
    text,
    words,
    win_start_ms: s,
    win_end_ms: e,
    ocr_text: 'ocr-' + text,
    ocr_start_ms: s,
    ocr_end_ms: e,
    asr_raw_text: 'asr-' + text,
    kind: 'ocr',
    aligned: true,
    flags: ['test']
  }, extra || {});
}

/* 用 parsePreText 把模型行转成文本块（不经 DOM）。 */
function blocksFrom(lines) {
  const parsed = parsePreText(buildPreText(lines));
  assert.equal(parsed.errors.length, 0, parsed.errors.map((e) => e.message).join(' | '));
  return parsed.blocks;
}

/* 测试用：解析块 → 校验最小行结构（生产代码已不再需要这个适配器）。 */
function blocksToLines(blocks) {
  return blocks.map((b) => ({
    start_ms: b.words[0].start_ms,
    end_ms: b.words[b.words.length - 1].end_ms,
    words: b.words,
    win_start_ms: b.winStart,
    win_end_ms: b.winEnd
  }));
}

/* commitText 的测试桩：文本脏（默认）或干净（opts.clean）两条路径。 */
function commitWith(text, oldLines, opts) {
  const saved = {
    lines: S.lines,
    baseline: S.preBaseline,
    ed: el.draftEditor,
    bin: S.lineBin,
    cur: S.curLine
  };
  try {
    S.lines = oldLines || [];
    S.lineBin = {};
    S.curLine = 0;
    el.draftEditor = { value: text };
    S.preBaseline = opts && opts.clean ? text : '__saved_baseline__';
    return commitText();
  } finally {
    S.lines = saved.lines;
    S.preBaseline = saved.baseline;
    S.lineBin = saved.bin;
    S.curLine = saved.cur;
    if (saved.ed === undefined) delete el.draftEditor;
    else el.draftEditor = saved.ed;
  }
}

/* S 的快照 / 恢复（只碰测试用到的字段） */
function snapS() {
  return { lines: S.lines, durationMs: S.durationMs };
}
function restoreS(snap) {
  S.lines = snap.lines;
  S.durationMs = snap.durationMs;
}

// ---------------------------------------------------------------- preBlockText

describe('preBlockText', () => {
  test('普通行：[语音] 括号由首末字生成（D14 废），[字幕] 括号读 ocr_*', () => {
    assert.equal(
      preBlockText(LINE_A),
      '[字幕] [1000,1500]甲乙\n[语音] [1200,800]甲(1200,300)乙(1500,500)'
    );
  });

  test('旧数据缺 win_*：窗口回退到首末字（视为已自愈）', () => {
    assert.equal(
      preBlockText({
        ocr_text: '',
        start_ms: 100,
        end_ms: 900,
        words: [
          { char: '甲', start_ms: 100, end_ms: 300 },
          { char: '乙', start_ms: 400, end_ms: 900 }
        ]
      }),
      '[语音] [100,800]甲(100,200)乙(400,500)'
    );
  });

  test('ocr_* 为 null：只输出 [字幕] 文本，不伪造括号', () => {
    assert.equal(
      preBlockText({
        ocr_text: '甲',
        ocr_start_ms: null,
        ocr_end_ms: null,
        win_start_ms: 0,
        win_end_ms: 5,
        words: [{ char: '甲', start_ms: 0, end_ms: 5 }]
      }),
      '[字幕] 甲\n[语音] [0,5]甲(0,5)'
    );
  });

  test('placeholder 且 ocr_text 为空：不补 [字幕] 行（D3，删了不复活）', () => {
    assert.equal(
      preBlockText({ kind: 'placeholder', win_start_ms: 500, win_end_ms: 900, words: [] }),
      '[语音] [500,400]'
    );
  });

  test('负时长按 0 输出；数字取整', () => {
    assert.equal(
      preBlockText({
        ocr_start_ms: 100,
        ocr_end_ms: 50,
        ocr_text: '甲',
        win_start_ms: 50,
        win_end_ms: 50,
        words: [{ char: '甲', start_ms: 99.6, end_ms: 50 }]
      }),
      '[字幕] [100,0]甲\n[语音] [100,0]甲(100,0)'
    );
  });

  test('words 缺省：token 串为空', () => {
    assert.equal(preBlockText({ win_start_ms: 0, win_end_ms: 0 }), '[语音] [0,0]');
  });

  test('w.char 为 null / undefined：按空串输出，仅剩时间括号', () => {
    assert.equal(
      preBlockText({
        win_start_ms: 0,
        win_end_ms: 100,
        words: [
          { char: null, start_ms: 0, end_ms: 50 },
          { start_ms: 50, end_ms: 100 }
        ]
      }),
      '[语音] [0,100](0,50)(50,50)'
    );
  });
});

// ---------------------------------------------------------------- buildPreText

describe('buildPreText', () => {
  test('非空时前置一个空行；块之间恰好一个空行', () => {
    assert.equal(TWO_BLOCK_TEXT, '\n' + preBlockText(LINE_A) + '\n\n' + preBlockText(LINE_B));
    assert.equal(TWO_BLOCK_TEXT.startsWith('\n'), true);
    assert.equal(TWO_BLOCK_TEXT.split('\n\n').length, 2);
    assert.equal(TWO_BLOCK_TEXT.includes('\n\n\n'), false);
  });

  test('空行列表得到空文本', () => {
    assert.equal(buildPreText([]), '');
  });
});

// ---------------------------------------------------------------- lineWindow

describe('lineWindow', () => {
  test('优先 win_*；缺字段时用首末字；无字时用行起止', () => {
    assert.deepEqual(lineWindow(LINE_A), { s: 1150, e: 2050 });
    assert.deepEqual(
      lineWindow({ start_ms: 0, end_ms: 900, words: [{ start_ms: 100, end_ms: 300 }, { start_ms: 400, end_ms: 700 }] }),
      { s: 100, e: 700 }
    );
    assert.deepEqual(lineWindow({ start_ms: 10, end_ms: 20, words: [] }), { s: 10, e: 20 });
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

  test('多字 / 英文 token 原样解析（预处理会保留这类 token）', () => {
    assert.deepEqual(parsePreWords('你好(0,500)Feel(500,400)', 1), [
      { char: '你好', start_ms: 0, end_ms: 500 },
      { char: 'Feel', start_ms: 500, end_ms: 900 }
    ]);
  });

  test('空白 token 合法（与后端 lyrics_text 同口径）', () => {
    assert.deepEqual(parsePreWords('Hello(1000,400) (1400,100)world(1500,500)', 1), [
      { char: 'Hello', start_ms: 1000, end_ms: 1400 },
      { char: ' ', start_ms: 1400, end_ms: 1500 },
      { char: 'world', start_ms: 1500, end_ms: 2000 }
    ]);
  });

  test('preBlockText 的空白 token 能解析回来（导出的 (1400,100) 形态）', () => {
    const line = {
      start_ms: 1000, end_ms: 2000, text: 'Hello world', ocr_text: '',
      win_start_ms: 1000, win_end_ms: 2000,
      words: [
        { char: 'Hello', start_ms: 1000, end_ms: 1400 },
        { char: ' ', start_ms: 1400, end_ms: 1500 },
        { char: 'world', start_ms: 1500, end_ms: 2000 }
      ]
    };
    const body = preBlockText(line).replace(/^\[语音\] \[\d+,\d+\]/, '');
    assert.deepEqual(parsePreWords(body, 1), line.words);
  });

  test('空标注 / 超大数字（Infinity / 超 2^31ms）抛错', () => {
    assert.throws(() => parsePreWords('(0,50)', 1), /空标注/);
    assert.throws(() => parsePreWords('甲(0,' + '9'.repeat(400) + ')', 1), /时间超出范围/);
    assert.throws(() => parsePreWords('甲(3000000000,10)', 1), /时间超出范围/);
  });
});

// ---------------------------------------------------------------- parsePreText（D11）

describe('parsePreText', () => {
  test('build → parse 往返字段一致（含 win_*）', () => {
    const parsed = parsePreText(TWO_BLOCK_TEXT);
    assert.deepEqual(parsed.errors, []);
    assert.equal(parsed.errorTotal, 0);
    assert.deepEqual(parsed.blocks, [
      {
        block: 1,
        ocrStart: 1000,
        ocrDur: 1500,
        ocrText: '甲乙',
        hasOcr: true,
        winStart: 1200,
        winDur: 800,
        winEnd: 2000,
        words: [
          { char: '甲', start_ms: 1200, end_ms: 1500 },
          { char: '乙', start_ms: 1500, end_ms: 2000 }
        ],
        text: '甲乙',
        lineNo: 3
      },
      {
        block: 2,
        ocrStart: 1000,
        ocrDur: 1000,
        ocrText: '丙丁',
        hasOcr: true,
        winStart: 1100,
        winDur: 900,
        winEnd: 2000,
        words: [
          { char: '丙', start_ms: 1100, end_ms: 1500 },
          { char: '丁', start_ms: 1500, end_ms: 2000 }
        ],
        text: '丙丁',
        lineNo: 6
      }
    ]);
  });

  test('不再校验块数：语音行数任意', () => {
    assert.equal(parsePreText(TWO_BLOCK_TEXT).blocks.length, 2);
    assert.equal(parsePreText('[语音] [0,10]甲(0,10)').blocks.length, 1);
  });

  test('空文本返回空块、无错误', () => {
    assert.deepEqual(parsePreText(''), { blocks: [], errors: [], errorTotal: 0 });
  });

  test('窗口时间超 2^31ms 报 L0（parseInt 失真前拦住）', () => {
    const parsed = parsePreText('[语音] [3000000000,1000]甲(0,10)');
    assert.equal(parsed.blocks.length, 0);
    assert.equal(parsed.errors.length, 1);
    assert.match(parsed.errors[0].message, /窗口时间超出范围/);
  });

  test('L0 收集全部错误（3 处一次报 3 条）', () => {
    const text = [
      '[语音] [0,1000]甲(0,500)乙(500,500)',
      '[语音] 丙(1000,500)',                    // 格式破损
      '[语音] [2000,1000]',                     // 没有任何字
      '[语音] [3000,1000]丁(3000,500)x'         // 无时间字符
    ].join('\n');
    const parsed = parsePreText(text);
    assert.equal(parsed.errors.length, 3);
    assert.equal(parsed.errorTotal, 3);
    assert.equal(parsed.blocks.length, 1);
    assert.deepEqual(parsed.errors.map((e) => e.block), [2, 3, 4]);
    assert.match(parsed.errors[0].message, /格式破损/);
    assert.match(parsed.errors[1].message, /没有任何字/);
    assert.match(parsed.errors[2].message, /无时间的字符/);
  });

  test('错误上限 5 条，errorTotal 记全量', () => {
    const rows = [];
    for (let i = 0; i < 7; i++) rows.push(`[语音] [${i * 100},100]甲(${i * 100},50)x`);
    const parsed = parsePreText(rows.join('\n'));
    assert.equal(parsed.errors.length, 5);
    assert.equal(parsed.errorTotal, 7);
  });

  test('破损的 [语音] 行也占块号（与行号槽/左列表一致）', () => {
    const parsed = parsePreText([
      '[语音] [0,100]甲(0,50)',
      '[语音] [100,100]',          // 空：[语音] 行，占第 2 块号
      '[语音] [200,100]乙(200,50)'
    ].join('\n'));
    assert.equal(parsed.errors.length, 1);
    assert.equal(parsed.errors[0].block, 2);
    assert.equal(parsed.blocks.length, 2);
    assert.equal(parsed.blocks[1].lineNo, 3);
  });

  test('没有 [字幕] 行的 [语音] 行完全合法', () => {
    const block = parsePreText('[语音] [0,100]甲(0,50)').blocks[0];
    assert.equal(block.hasOcr, false);
    assert.equal(block.ocrText, '');
    assert.equal(block.ocrStart, 0);
    assert.equal(block.ocrDur, 0);
  });

  test('孤立的 [字幕] 行被忽略（不报错、不产生块）', () => {
    const parsed = parsePreText('[字幕] [0,10]孤');
    assert.deepEqual(parsed.blocks, []);
    assert.equal(parsed.errors.length, 0);
  });

  test('文件末尾孤立的 [字幕] 不占块、不报错', () => {
    const parsed = parsePreText('[语音] [0,10]甲(0,5)\n\n[字幕] [10,10]孤');
    assert.equal(parsed.blocks.length, 1);
    assert.equal(parsed.errors.length, 0);
  });

  test('[字幕] 在 [语音] 下面：属于下一条语音行', () => {
    const parsed = parsePreText([
      '[语音] [0,10]甲(0,5)',
      '[字幕] [10,10]乙',
      '[语音] [10,10]乙(10,5)'
    ].join('\n'));
    assert.equal(parsed.errors.length, 0);
    assert.equal(parsed.blocks[0].ocrText, '');
    assert.equal(parsed.blocks[1].ocrText, '乙');
  });

  test('[字幕] 括号读不出：不报错，只采信文本（D3）', () => {
    const block = parsePreText('[字幕] oops甲\n[语音] [0,10]甲(0,5)').blocks[0];
    assert.equal(block.hasOcr, false);
    assert.equal(block.ocrText, 'oops甲');
    assert.equal(block.ocrStart, 0);
    assert.equal(block.ocrDur, 0);
  });

  test('连续多条 [字幕]：L0 报错，不静默丢掉前面的文本', () => {
    const parsed = parsePreText('[字幕] [0,100]第一版\n[字幕] [0,100]第二版\n[语音] [0,100]x(0,10)');
    assert.equal(parsed.errors.length, 1);
    assert.equal(parsed.errors[0].block, 1);
    assert.match(parsed.errors[0].message, /多条 \[字幕\]/);
    assert.equal(parsed.blocks[0].ocrText, '第二版');
  });

  test('无法识别的非空行报错，并断开与上方 [字幕] 的配对', () => {
    const parsed = parsePreText('[字幕] [0,10]甲\n乱入\n[语音] [0,10]乙(0,5)');
    assert.equal(parsed.errors.length, 1);
    assert.deepEqual(parsed.errors[0], {
      code: 'L0', block: 0, blocks: [], message: '第 2 行无法识别：乱入'
    });
    assert.equal(parsed.blocks[0].ocrText, '');
  });

  test('[语音] 行没有括号：格式破损', () => {
    const parsed = parsePreText('[语音] 甲(0,5)');
    assert.equal(parsed.errors.length, 1);
    assert.match(parsed.errors[0].message, /格式破损/);
  });

  test('多字 / 英文 token 可解析并原样往返（H1 回归）', () => {
    const parsed = parsePreText('[语音] [0,1000]你好(0,500)Feel(500,500)');
    assert.deepEqual(parsed.errors, []);
    assert.deepEqual(parsed.blocks[0].words, [
      { char: '你好', start_ms: 0, end_ms: 500 },
      { char: 'Feel', start_ms: 500, end_ms: 1000 }
    ]);
    assert.equal(parsed.blocks[0].text, '你好Feel');
    const round = parsePreText(preBlockText({
      win_start_ms: 0,
      win_end_ms: 1000,
      words: parsed.blocks[0].words
    }));
    assert.deepEqual(round.blocks[0].words, parsed.blocks[0].words);
  });

  test('无时间字符残留报错', () => {
    const parsed = parsePreText('[语音] [0,100]甲(0,50)x');
    assert.match(parsed.errors[0].message, /无时间的字符：x/);
    const parsed2 = parsePreText('[语音] [0,100]甲()');
    assert.match(parsed2.errors[0].message, /无时间的字符：甲\(\)/);
  });

  test('插字占位符「※」阻断（L0），「？」按普通字放行', () => {
    const bad = parsePreText('[语音] [0,10]甲(0,5)※(5,5)');
    assert.equal(bad.errors.length, 1);
    assert.match(bad.errors[0].message, /插字占位符「※」/);
    assert.equal(bad.blocks.length, 0);
    /* 「？」不是插字占位符：多字行里是普通字，单个成行是无语音占位行 */
    const q = parsePreText('[语音] [0,1000]甲(0,500)？(500,500)');
    assert.equal(q.errors.length, 0);
    assert.equal(q.blocks.length, 1);
    const ph = parsePreText('[语音] [0,1000]？(0,1000)');
    assert.equal(ph.errors.length, 0);
    assert.equal(ph.blocks.length, 1);
  });

  test('空行只是排版，不要求块内恰好两行', () => {
    const text =
      '[字幕] [0,100]甲\n[语音] [0,100]甲(0,50)\n\n\n' +
      '[字幕] [100,100]乙\n[语音] [100,100]乙(100,50)';
    const parsed = parsePreText(text);
    assert.equal(parsed.blocks.length, 2);
    assert.equal(parsed.blocks[0].lineNo, 2);
    assert.equal(parsed.blocks[1].lineNo, 6);
  });

  test('ocrText 去掉首尾空白', () => {
    const block = parsePreText('[字幕] [0,100]  甲  \n[语音] [0,100]甲(0,50)').blocks[0];
    assert.equal(block.ocrText, '甲');
    assert.equal(block.text, '甲');
  });

  test('CRLF 容错：解析字段完整', () => {
    const parsed = parsePreText('[字幕] [100,250]甲乙\r\n[语音] [120,80]甲(120,30)乙(150,50)\r\n\r\n');
    assert.deepEqual(parsed.blocks, [{
      block: 1,
      ocrStart: 100,
      ocrDur: 250,
      ocrText: '甲乙',
      hasOcr: true,
      winStart: 120,
      winDur: 80,
      winEnd: 200,
      words: [
        { char: '甲', start_ms: 120, end_ms: 150 },
        { char: '乙', start_ms: 150, end_ms: 200 }
      ],
      text: '甲乙',
      lineNo: 2
    }]);
  });
});

// ---------------------------------------------------------------- 块元数据

describe('preBlockMeta / preBlockAtCaret', () => {
  const text = TWO_BLOCK_TEXT;
  const meta = preBlockMeta(text);
  const voice1 = text.indexOf('[语音]');
  const voice2 = text.lastIndexOf('[语音]');

  test('块 = [语音] 行；charStart 含上方的 [字幕] 行，voiceStart 指 [语音] 行首', () => {
    assert.deepEqual(meta, [
      { block: 1, charStart: 1, charEnd: TWO_BLOCK_GAP, voiceStart: voice1 },
      { block: 2, charStart: TWO_BLOCK_GAP + 2, charEnd: text.length, voiceStart: voice2 }
    ]);
  });

  test('块首 / 块尾命中，首行空行、块间空行与块外返回 -1', () => {
    assert.equal(preBlockAtCaret(0, meta), -1);
    assert.equal(preBlockAtCaret(meta[0].charStart, meta), 1);
    assert.equal(preBlockAtCaret(meta[0].charEnd, meta), 1);
    assert.equal(preBlockAtCaret(TWO_BLOCK_GAP + 1, meta), -1);
    assert.equal(preBlockAtCaret(meta[1].charStart, meta), 2);
    assert.equal(preBlockAtCaret(meta[1].charEnd, meta), 2);
    assert.equal(preBlockAtCaret(text.length + 1, meta), -1);
    assert.equal(preBlockAtCaret(0, undefined), -1);
  });

  test('负坐标钳制为 0（首行空行）后不属于任何块，超大坐标返回 -1', () => {
    assert.equal(preBlockAtCaret(-10, meta), -1);
    assert.equal(preBlockAtCaret(-1e9, meta), -1);
    assert.equal(preBlockAtCaret(1e9, meta), -1);
  });

  test('空文本无块', () => {
    assert.deepEqual(preBlockMeta(''), []);
    assert.deepEqual(preBlockMeta(null), []);
  });

  test('孤立 [字幕] 行不产生块', () => {
    const t = '孤立文本\n[字幕] [0,10]甲\n后面没有语音';
    assert.deepEqual(preBlockMeta(t), []);
  });

  test('没有 [字幕] 的 [语音] 行：charStart = voiceStart', () => {
    const t = '前言\n[语音] [0,10]甲(0,10)';
    assert.deepEqual(preBlockMeta(t), [
      { block: 1, charStart: t.indexOf('[语音]'), charEnd: t.length, voiceStart: t.indexOf('[语音]') }
    ]);
  });

  test('[字幕] 与 [语音] 之间夹无关文本：字幕不再配对', () => {
    const t = '[字幕] [0,10]甲\n乱入\n[语音] [0,10]甲(0,10)';
    assert.deepEqual(preBlockMeta(t), [
      { block: 1, charStart: t.indexOf('[语音]'), charEnd: t.length, voiceStart: t.indexOf('[语音]') }
    ]);
  });

  test('破损的 [语音] 行也占块号（行号槽与提交块号一致）', () => {
    const t = '[语音] 噪声\n[字幕] [0,10]甲\n[语音] [0,10]甲(0,10)';
    const blocks = preBlockMeta(t);
    assert.deepEqual(blocks.map((b) => b.block), [1, 2]);
    assert.equal(blocks[0].charStart, 0);
    assert.equal(blocks[1].charStart, t.indexOf('[字幕]'));
  });

  test('CRLF 与 LF 的块偏移完全一致', () => {
    const lf = '[字幕] [0,10]甲\n[语音] [0,10]甲(0,10)\n\n[语音] [20,10]乙(20,10)\n';
    const crlf = lf.replace(/\n/g, '\r\n');
    assert.deepEqual(preBlockMeta(crlf), preBlockMeta(lf));
  });
});

// ---------------------------------------------------------------- ocrCopyPlan（字幕→语音）

describe('cjkChars', () => {
  test('只取 CJK（含扩展 A / 兼容区），忽略标点、英文、空格、数字', () => {
    assert.deepEqual(cjkChars('A甲,乙！ 2 㐀豈'), ['甲', '乙', '㐀', '豈']);
    assert.deepEqual(cjkChars(''), []);
    assert.deepEqual(cjkChars(null), []);
  });
});

describe('ocrCopyPlan（字幕→语音逐行替换）', () => {
  const EQUAL = '[字幕] [1000,900]甲乙\n[语音] [1100,900]丙(1100,300)丁(1400,500)';

  test('字数相等、全单字：ok，按位替换，时间不变', () => {
    const plan = ocrCopyPlan(EQUAL, 1);
    assert.equal(plan.ok, true);
    assert.equal(plan.count, 2);
    assert.equal(plan.body, '甲(1100,300)乙(1400,500)');
    assert.equal(plan.delta, -100);
    assert.equal(plan.bodyStart, EQUAL.indexOf('丙'));
    assert.equal(plan.lineEnd, EQUAL.length);
    /* 替换范围只覆盖 [语音] 括号之后的 body，前缀原样保留 */
    const replaced = EQUAL.slice(0, plan.bodyStart) + plan.body + EQUAL.slice(plan.lineEnd);
    assert.equal(replaced.split('\n')[1], '[语音] [1100,900]甲(1100,300)乙(1400,500)');
    assert.equal(replaced.split('\n')[0], '[字幕] [1000,900]甲乙');
  });

  test('字数不等：不 ok（reason=count）', () => {
    const plan = ocrCopyPlan('[字幕] [0,100]甲乙丙\n[语音] [0,100]甲(0,50)乙(50,50)', 1);
    assert.equal(plan.ok, false);
    assert.equal(plan.reason, 'count');
    assert.equal(plan.count, 3);
    assert.equal(plan.wordCount, 2);
  });

  test('内容已一致：不 ok（reason=same）', () => {
    const plan = ocrCopyPlan('[字幕] [0,100]甲乙\n[语音] [0,100]甲(0,50)乙(50,50)', 1);
    assert.equal(plan.ok, false);
    assert.equal(plan.reason, 'same');
  });

  test('多字 token：不 ok（reason=multi）', () => {
    const plan = ocrCopyPlan('[字幕] [0,1000]甲乙\n[语音] [0,1000]你好(0,500)丙(500,500)', 1);
    assert.equal(plan.ok, false);
    assert.equal(plan.reason, 'multi');
  });

  test('OCR 含标点/英文：只数、只复制汉字', () => {
    const plan = ocrCopyPlan('[字幕] [0,1000]A甲,乙！\n[语音] [0,1000]丙(0,500)丁(500,500)', 1);
    assert.equal(plan.ok, true);
    assert.equal(plan.count, 2);
    assert.equal(plan.body, '甲(0,500)乙(500,500)');
  });

  test('？占位 token + OCR 1 字：ok（？是单码点，参与替换）', () => {
    const plan = ocrCopyPlan('[字幕] [0,100]甲\n[语音] [0,100]？(0,100)', 1);
    assert.equal(plan.ok, true);
    assert.equal(plan.body, '甲(0,100)');
  });

  test('没有 [字幕] 行（manual 块）：不 ok（reason=no-ocr）', () => {
    const plan = ocrCopyPlan('[语音] [0,100]甲(0,100)', 1);
    assert.equal(plan.ok, false);
    assert.equal(plan.reason, 'no-ocr');
  });

  test('[字幕] 无括号（hasOcr=false）：ok，delta=null（tooltip 省略起点差）', () => {
    const plan = ocrCopyPlan('[字幕] 甲乙\n[语音] [0,1000]丙(0,500)丁(500,500)', 1);
    assert.equal(plan.ok, true);
    assert.equal(plan.delta, null);
    assert.equal(plan.body, '甲(0,500)乙(500,500)');
  });

  test('当前块 [语音] 行语法破损：不 ok（reason=parse）', () => {
    const plan = ocrCopyPlan('[字幕] [0,100]甲乙\n[语音] 丙(0,500)丁(500,500)', 1);
    assert.equal(plan.ok, false);
    assert.equal(plan.reason, 'parse');
  });

  test('前面有破损 [语音] 行时块号仍能对上（block:no）', () => {
    const text = '[语音] 破损\n[字幕] [0,1000]甲乙\n[语音] [0,1000]丙(0,500)丁(500,500)';
    assert.equal(ocrCopyPlan(text, 1).ok, false);
    const plan = ocrCopyPlan(text, 2);
    assert.equal(plan.ok, true);
    assert.equal(plan.bodyStart, text.indexOf('丙'));
    assert.equal(plan.count, 2);
  });

  test('块号越界 / 非法：不 ok（reason=no-block）', () => {
    assert.equal(ocrCopyPlan(EQUAL, 0).reason, 'no-block');
    assert.equal(ocrCopyPlan(EQUAL, 9).reason, 'no-block');
    assert.equal(ocrCopyPlan('', 1).reason, 'no-block');
  });

  test('CRLF：偏移基于原始入参，切片不会错位', () => {
    const lf = '[字幕] [0,1000]甲乙\n[语音] [0,1000]丙(0,500)丁(500,500)';
    const crlf = lf.replace(/\n/g, '\r\n');
    const plan = ocrCopyPlan(crlf, 1);
    assert.equal(plan.ok, true);
    assert.equal(crlf.slice(plan.bodyStart, plan.lineEnd), '丙(0,500)丁(500,500)');
  });

  test('行尾空白留在替换区间外', () => {
    const text = '[字幕] [0,1000]甲乙\n[语音] [0,1000]丙(0,500)丁(500,500)   ';
    const plan = ocrCopyPlan(text, 1);
    assert.equal(plan.ok, true);
    const replaced = text.slice(0, plan.bodyStart) + plan.body + text.slice(plan.lineEnd);
    assert.equal(replaced.endsWith('   '), true);
    assert.equal(replaced.includes('甲(0,500)乙(500,500)   '), true);
  });

  test('全角空格：窗口前缀仍能认出', () => {
    const text = '[字幕] [0,1000]甲乙\n[语音]\u3000[0,1000]丙(0,500)丁(500,500)';
    const plan = ocrCopyPlan(text, 1);
    assert.equal(plan.ok, true);
    assert.equal(plan.body, '甲(0,500)乙(500,500)');
  });

  test('替换 body 重新解析后每个 token 的 start/end 与替换前一致', () => {
    const before = parsePreText(EQUAL).blocks[0].words;
    const plan = ocrCopyPlan(EQUAL, 1);
    const replaced = EQUAL.slice(0, plan.bodyStart) + plan.body + EQUAL.slice(plan.lineEnd);
    const after = parsePreText(replaced).blocks[0].words;
    assert.deepEqual(
      after.map((w) => [w.start_ms, w.end_ms]),
      before.map((w) => [w.start_ms, w.end_ms])
    );
    assert.equal(after.map((w) => w.char).join(''), '甲乙');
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

  test('有 words 时 text 恒由 words 重算（stale text 自愈）', () => {
    const out = normLine({
      text: '旧文本',
      words: [{ char: '甲', start_ms: 0, end_ms: 100 },
              { char: '乙', start_ms: 100, end_ms: 200 }]
    });
    assert.equal(out.text, '甲乙');
  });

  test('缺 win_* 时按首末字兜底；已有则原样保留（D14）', () => {
    const noWin = normLine({
      start_ms: 0,
      end_ms: 0,
      words: [{ char: '甲', start_ms: 100, end_ms: 300 }]
    });
    assert.equal(noWin.win_start_ms, 100);
    assert.equal(noWin.win_end_ms, 300);
    const withWin = normLine({
      win_start_ms: 50,
      win_end_ms: 900,
      words: [{ char: '甲', start_ms: 100, end_ms: 300 }]
    });
    assert.equal(withWin.win_start_ms, 50);
    assert.equal(withWin.win_end_ms, 900);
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

  test('时长不够逐字（< 字数）时不伪造字块（D17 迁移会丢弃）', () => {
    const out = normLine({ start_ms: 0, end_ms: 2, text: '甲乙丙' });
    assert.deepEqual(out.words, []);
    assert.equal(out.text, '甲乙丙');
  });

  test('超上限时间钳到 MAX_MS（与后端 common.MAX_MS 一致）', () => {
    const out = normLine({ words: [{ char: '甲', start_ms: 0, end_ms: 1e12 }] });
    assert.equal(out.words[0].end_ms, 0x7fffffff);
    assert.equal(out.end_ms, 0x7fffffff);
  });

  test('负时间钳到 0（与后端 normalize 一致，避免导出负 start）', () => {
    const out = normLine({
      words: [{ char: '甲', start_ms: -50, end_ms: -10 }],
      start_ms: -50,
      end_ms: -10
    });
    assert.deepEqual(out.words, [{ char: '甲', start_ms: 0, end_ms: 0 }]);
    assert.equal(out.start_ms, 0);
    assert.equal(out.end_ms, 0);
    assert.equal(out.win_start_ms, 0);
    assert.equal(out.win_end_ms, 0);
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

  test('syncLineWindow：窗口同步到首末字；无 words 不动', () => {
    const l = {
      start_ms: 0, end_ms: 0, text: '甲乙',
      win_start_ms: 500, win_end_ms: 4000,
      words: [{ char: '甲', start_ms: 1000, end_ms: 2000 },
              { char: '乙', start_ms: 2000, end_ms: 2500 }]
    };
    assert.equal(syncLineWindow(l), l);
    assert.equal(l.win_start_ms, 1000);
    assert.equal(l.win_end_ms, 2500);
    const empty = { win_start_ms: 1, win_end_ms: 2, words: [] };
    syncLineWindow(empty);
    assert.equal(empty.win_start_ms, 1);
    assert.equal(empty.win_end_ms, 2);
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

describe('lineQuality（只保留不阻断的警告）', () => {
  test('无 words：不再报 error（无字行由加载迁移 / L0 处理）', () => {
    assert.deepEqual(
      lineQuality({ start_ms: 1000, end_ms: 1000, text: 'x', words: [] }),
      { level: 'ok', reasons: [] }
    );
  });

  test('有 words 但行时长为 0：warn（0 时长的阻断在 L1）', () => {
    const q = lineQuality({
      start_ms: 1000,
      end_ms: 1000,
      words: [{ char: 'a', start_ms: 1000, end_ms: 1000 }]
    });
    assert.deepEqual(q, { level: 'warn', reasons: ['行时长 < 500ms'] });
  });

  test('行时长 < 500ms：warn', () => {
    const q = lineQuality({
      start_ms: 0,
      end_ms: 400,
      words: [{ char: 'a', start_ms: 0, end_ms: 400 }]
    });
    assert.deepEqual(q, { level: 'warn', reasons: ['行时长 < 500ms'] });
  });

  test('同行字交叉：不再 warn（L1 阻断）', () => {
    const q = lineQuality({
      start_ms: 0,
      end_ms: 1000,
      words: [
        { char: 'a', start_ms: 0, end_ms: 600 },
        { char: 'b', start_ms: 500, end_ms: 1000 }
      ]
    });
    assert.deepEqual(q, { level: 'ok', reasons: [] });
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

  test('相邻行边界归后一行（左闭右开）', () => {
    const snap = snapS();
    try {
      S.lines = [
        { start_ms: 0, end_ms: 1000 },
        { start_ms: 1000, end_ms: 2000 }
      ];
      assert.equal(findPlayingLine(999), 0);
      assert.equal(findPlayingLine(1000), 1); /* 共享边界归后一行 */
      assert.equal(findPlayingLine(1999), 1);
      assert.equal(findPlayingLine(2000), 1); /* 末行末端靠“最近行”兜底 */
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

// ---------------------------------------------------------------- text_sync

describe('text_sync：签名 / LCS / mapCurrent', () => {
  test('lineSig 只取逐字文本（null 为空串，代理对按一个字符）', () => {
    assert.equal(lineSig('甲乙'), '甲乙');
    assert.equal(lineSig(null), '');
    assert.equal(lineSig('𠀀甲'), '𠀀甲');
  });

  test('isPlaceholderText 只认单个？', () => {
    assert.equal(isPlaceholderText('？'), true);
    assert.equal(isPlaceholderText('？？'), false);
    assert.equal(isPlaceholderText(''), false);
    assert.equal(isPlaceholderText(null), false);
  });

  test('lcsPairs 找到有序锚点', () => {
    assert.deepEqual(lcsPairs(['a', 'b', 'c'], ['a', 'x', 'c']), [[0, 0], [2, 2]]);
    assert.deepEqual(lcsPairs(['a', 'b'], ['a', 'b']), [[0, 0], [1, 1]]);
    assert.deepEqual(lcsPairs([], ['a']), []);
  });

  test('lcsPairs 重复后缀保持旧回溯口径（不因裁剪改配对）', () => {
    // 旧实现：CAA vs A 用 a[1]，不是末尾的 a[2]
    assert.deepEqual(lcsPairs(['C', 'A', 'A'], ['A']), [[1, 0]]);
    // 重复 C 的尾部也不能提前锚定
    assert.deepEqual(lcsPairs(['A', 'C', 'C'], ['B', 'A', 'C', 'C', 'C']),
      [[0, 1], [1, 2], [2, 3]]);
    // 两侧完全相同：逐行配对
    assert.deepEqual(lcsPairs(['A', 'A'], ['A', 'A']), [[0, 0], [1, 1]]);
  });

  test('mapCurrent：自身存活跟随，被删落到后一个存活行，末尾夹回前一个', () => {
    assert.equal(mapCurrent([0, 1, 2], 1), 1);
    assert.equal(mapCurrent([0, -1, 1], 1), 1);
    assert.equal(mapCurrent([0, -1, -1], 1), 0);
    assert.equal(mapCurrent([-1, 0, 1], 0), 0);
    assert.equal(mapCurrent([], 3), 3);
    assert.equal(mapCurrent([0], -1), 0);
  });
});

describe('text_sync：mergeLines', () => {
  const A = mkModel('甲乙', 0, 1000);
  const B = mkModel('丙丁', 1000, 2000);
  const C = mkModel('戊己', 2000, 3000);

  test('中段插入：顺序跟随文本，新行 kind=manual，旧行扩展字段不串行', () => {
    const X = mkModel('庚辛', 1000, 2000);
    const r = mergeLines([A, B, C], blocksFrom([A, X, B, C]), {});
    assert.deepEqual(r.lines.map((l) => l.text), ['甲乙', '庚辛', '丙丁', '戊己']);
    assert.equal(r.added, 1);
    assert.equal(r.removed, 0);
    assert.deepEqual(r.map, [0, 2, 3]);
    assert.equal(r.lines[1].kind, 'manual');
    assert.deepEqual(r.lines[1].flags, ['manual']);
    assert.equal(r.lines[1].asr_raw_text, '');
    assert.equal(r.lines[2].kind, 'ocr');
    assert.equal(r.lines[2].asr_raw_text, 'asr-丙丁');
  });

  test('中段删除：旧行进回收站，map 标 -1', () => {
    const bin = {};
    const r = mergeLines([A, B, C], blocksFrom([A, C]), bin);
    assert.deepEqual(r.lines.map((l) => l.text), ['甲乙', '戊己']);
    assert.equal(r.added, 0);
    assert.equal(r.removed, 1);
    assert.deepEqual(r.map, [0, -1, 1]);
    assert.equal(bin[lineSig('丙丁')].asr_raw_text, 'asr-丙丁');
  });

  test('回收站：同一签名再次出现时恢复扩展字段', () => {
    const bin = {};
    mergeLines([A, B, C], blocksFrom([A, C]), bin);
    const r = mergeLines([A, B, C], blocksFrom([A, B, C]), bin);
    assert.equal(r.lines[1].text, '丙丁');
    assert.equal(r.lines[1].kind, 'ocr');
    assert.equal(r.lines[1].asr_raw_text, 'asr-丙丁');
    assert.equal(r.lines[1].aligned, true);
    assert.deepEqual(r.lines[1].flags, ['test']);
    assert.equal(r.added, 0);
  });

  test('回收站一条只恢复一次：两个同名新增块，第二个是 manual', () => {
    const bin = {};
    mergeLines([A], [], bin); /* 删掉 A -> 进回收站 */
    const r = mergeLines([], blocksFrom([A, A]), bin);
    assert.equal(r.lines.length, 2);
    assert.equal(r.lines[0].kind, 'ocr');
    assert.equal(r.lines[0].asr_raw_text, 'asr-甲乙');
    assert.equal(r.lines[1].kind, 'manual');
    assert.equal(r.lines[1].asr_raw_text, '');
  });

  test('只改字：按顺序配对，保留 kind / asr / flags；ocr_* 以文本块为准', () => {
    const changed = mkModel('甲丙', 0, 1000);
    const r = mergeLines([A], blocksFrom([changed]), {});
    assert.equal(r.lines[0].text, '甲丙');
    assert.equal(r.lines[0].kind, 'ocr');
    assert.equal(r.lines[0].asr_raw_text, 'asr-甲乙');
    assert.deepEqual(r.lines[0].flags, ['test']);
    assert.equal(r.lines[0].ocr_text, 'ocr-甲丙');
    assert.equal(r.added, 0);
    assert.equal(r.removed, 0);
  });

  test('只改时间：签名不变直接锚定，扩展字段与 win_* 跟随文本块', () => {
    const moved = mkModel('甲乙', 5000, 6000);
    const r = mergeLines([A], blocksFrom([moved]), {});
    assert.equal(r.lines[0].start_ms, 5000);
    assert.equal(r.lines[0].end_ms, 6000);
    assert.equal(r.lines[0].win_start_ms, 5000);
    assert.equal(r.lines[0].win_end_ms, 6000);
    assert.equal(r.lines[0].kind, 'ocr');
    assert.equal(r.lines[0].asr_raw_text, 'asr-甲乙');
    assert.deepEqual(r.map, [0]);
  });

  test('整段复制：多出一条（交给 L2 拦），复制体是 manual', () => {
    const r = mergeLines([A, B, C], blocksFrom([A, B, B, C]), {});
    assert.deepEqual(r.lines.map((l) => l.text), ['甲乙', '丙丁', '丙丁', '戊己']);
    assert.equal(r.added, 1);
    assert.equal(r.removed, 0);
    assert.deepEqual(r.map, [0, 1, 3]);
    assert.equal(r.lines[2].kind, 'manual');
  });

  test('首部 / 尾部插入', () => {
    const X = mkModel('庚辛', 4000, 5000);
    const Y = mkModel('壬癸', 5000, 6000);
    const head = mergeLines([A, B], blocksFrom([X, A, B]), {});
    assert.deepEqual(head.lines.map((l) => l.text), ['庚辛', '甲乙', '丙丁']);
    assert.deepEqual(head.map, [1, 2]);
    const tail = mergeLines([A, B], blocksFrom([A, B, Y]), {});
    assert.deepEqual(tail.lines.map((l) => l.text), ['甲乙', '丙丁', '壬癸']);
    assert.deepEqual(tail.map, [0, 1]);
  });

  test('空行增删不影响合并（空行只是排版）', () => {
    const normal = buildPreText([A, B]);
    const spaced = normal.replace('\n\n', '\n\n\n\n') + '\n\n';
    const compact = normal.replace('\n\n', '\n');
    assert.deepEqual(blocksFrom([A, B]).map((b) => b.text), parsePreText(spaced).blocks.map((b) => b.text));
    assert.deepEqual(blocksFrom([A, B]).map((b) => b.text), parsePreText(compact).blocks.map((b) => b.text));
    const r = mergeLines([A, B], parsePreText(spaced).blocks, {});
    assert.deepEqual(r.lines.map((l) => l.text), ['甲乙', '丙丁']);
  });

  test('？占位行改成真字：kind 换成 manual，flags 去掉 no_voice', () => {
    const ph = mkModel('？', 0, 1000, { kind: 'placeholder', flags: ['no_voice'], asr_raw_text: '' });
    const real = mkModel('甲乙', 0, 1000);
    const r = mergeLines([ph], blocksFrom([real]), {});
    assert.equal(r.lines[0].kind, 'manual');
    assert.equal(r.lines[0].flags.includes('no_voice'), false);
    assert.deepEqual(r.lines[0].flags, ['manual']);
  });

  test('文本顺序对调：合并顺序跟随文本（扩展字段按 LCS 尽力而为）', () => {
    const r = mergeLines([A, B, C], blocksFrom([C, A, B]), {});
    assert.deepEqual(r.lines.map((l) => l.text), ['戊己', '甲乙', '丙丁']);
    assert.deepEqual(r.map, [1, 2, -1]);
  });
});

// ---------------------------------------------------------------- win_* 派生自首末字（D14 废）

/* 逐字构造旧模型行：pairs = [[字, start, end], ...]，win = [start, end] */
function lineOf(pairs, win, extra) {
  const words = pairs.map(([char, s, e]) => ({ char, start_ms: s, end_ms: e }));
  return Object.assign({
    start_ms: words[0].start_ms,
    end_ms: words[words.length - 1].end_ms,
    text: pairs.map((p) => p[0]).join(''),
    words,
    win_start_ms: win[0],
    win_end_ms: win[1]
  }, extra || {});
}

/* 文本 + 旧行 → 合并后的候选行（解析必须无 L0） */
function mergeWin(oldLines, text) {
  const parsed = parsePreText(text);
  assert.equal(parsed.errors.length, 0, parsed.errors.map((e) => e.message).join(' | '));
  return mergeLines(oldLines, parsed.blocks, {}).lines;
}

describe('text_sync：win_* = 首末字（D14 废）', () => {
  test('行首添 1 字、起点早于旧窗口：win_start 扩到新首字', () => {
    const old = mkModel('甲乙', 1000, 2000);
    const lines = mergeWin([old], '[语音] [1000,1000]丙(500,500)甲(1000,500)乙(1500,500)');
    assert.equal(lines[0].win_start_ms, 500);
    assert.equal(lines[0].win_end_ms, 2000);
  });

  test('行首一次添 3 字：扩到最早首字（min 分支）', () => {
    const old = mkModel('甲乙', 1000, 2000);
    const lines = mergeWin([old],
      '[语音] [1000,1000]丙(200,200)丁(400,200)戊(600,400)甲(1000,500)乙(1500,500)');
    assert.equal(lines[0].win_start_ms, 200);
    assert.equal(lines[0].win_end_ms, 2000);
  });

  test('行首删 1 字 / 删 3 字：win_start 收紧到新首字', () => {
    const one = lineOf(
      [['甲', 1000, 1500], ['乙', 1500, 2000], ['丙', 2000, 2500]], [1000, 2500]);
    const r1 = mergeWin([one], '[语音] [1000,1500]乙(1500,500)丙(2000,500)');
    assert.equal(r1[0].win_start_ms, 1500);
    assert.equal(r1[0].win_end_ms, 2500);
    assert.equal(r1[0].win_end_ms - r1[0].win_start_ms, 1000);

    const three = lineOf(
      [['甲', 1000, 1300], ['乙', 1300, 1600], ['丙', 1600, 1900], ['丁', 1900, 2200], ['戊', 2200, 2500]],
      [1000, 2500]);
    const r3 = mergeWin([three], '[语音] [1000,1500]丁(1900,300)戊(2200,300)');
    assert.equal(r3[0].win_start_ms, 1900);
    assert.equal(r3[0].win_end_ms, 2500);
  });

  test('行尾添 1 字 / 删 2 字：win_end 镜像（越界扩、回缩收紧）', () => {
    const base = mkModel('甲乙', 1000, 2000);
    const add = mergeWin([base], '[语音] [1000,1000]甲(1000,500)乙(1500,500)丙(2000,500)');
    assert.equal(add[0].win_start_ms, 1000);
    assert.equal(add[0].win_end_ms, 2500);

    const four = lineOf(
      [['甲', 1000, 1500], ['乙', 1500, 2000], ['丙', 2000, 2300], ['丁', 2300, 2600]],
      [1000, 2600]);
    const del = mergeWin([four], '[语音] [1000,1600]甲(1000,500)乙(1500,500)');
    assert.equal(del[0].win_start_ms, 1000);
    assert.equal(del[0].win_end_ms, 2000);
  });

  test('行首添字：win_start 跟着新首字（不再保留宽窗口）', () => {
    const wide = mkModel('甲乙', 1000, 2000, { win_start_ms: 800, win_end_ms: 2500 });
    const lines = mergeWin([wide], '[语音] [800,1700]丙(900,100)甲(1000,500)乙(1500,500)');
    assert.equal(lines[0].win_start_ms, 900);
    assert.equal(lines[0].win_end_ms, 2000);
  });

  test('只改中间字：窗口不变', () => {
    const old = lineOf([['甲', 1000, 1500], ['乙', 1500, 2000], ['丙', 2000, 2500]], [1000, 2500]);
    const lines = mergeWin([old], '[语音] [1000,1500]甲(1000,500)子(1500,500)丙(2000,500)');
    assert.equal(lines[0].win_start_ms, 1000);
    assert.equal(lines[0].win_end_ms, 2500);
  });

  test('首字改错字、时间不变：窗口不动（采信文本框括号）', () => {
    const old = mkModel('甲乙', 1000, 2000);
    const lines = mergeWin([old], '[语音] [1000,1000]子(1000,500)乙(1500,500)');
    assert.equal(lines[0].win_start_ms, 1000);
    assert.equal(lines[0].win_end_ms, 2000);
  });

  test('首字时间挪早/挪晚：win_start 恒等于首字 start', () => {
    const wide = mkModel('甲乙', 1000, 2000, { win_start_ms: 800, win_end_ms: 2500 });
    const inside = mergeWin([wide], '[语音] [800,1700]甲(900,600)乙(1500,500)');
    assert.equal(inside[0].win_start_ms, 900);
    assert.equal(inside[0].win_end_ms, 2000);

    const outside = mergeWin([wide], '[语音] [800,1700]甲(700,800)乙(1500,500)');
    assert.equal(outside[0].win_start_ms, 700);
    assert.equal(outside[0].win_end_ms, 2000);
  });

  test('宽窗口的行没动：提交后 win_* 也被收成首末字', () => {
    const wide = mkModel('甲乙', 1000, 2000, { win_start_ms: 800, win_end_ms: 2500 });
    const other = mkModel('丙丁', 3000, 4000);
    const text = buildPreText([wide, other]).replace('丙(3000', '戊(3000');
    const r = commitWith(text, [wide, other]);
    assert.equal(r.ok, true, JSON.stringify(r.issues));
    assert.equal(r.lines[0].text, '甲乙');
    assert.equal(r.lines[0].win_start_ms, 1000);
    assert.equal(r.lines[0].win_end_ms, 2000);
    assert.equal(r.lines[1].text, '戊丁');
  });

  test('粘贴新块（无配对旧行）括号与字不符：按字重算后通过', () => {
    const r = commitWith('[语音] [5000,1000]甲(100,500)乙(600,400)', []);
    assert.equal(r.ok, true, JSON.stringify(r.issues));
    assert.equal(r.lines[0].win_start_ms, 100);
    assert.equal(r.lines[0].win_end_ms, 1000);
  });

  test('连续同字：前面添一个同字扩、删掉最早的同字收', () => {
    const old = lineOf([['啊', 1000, 1300], ['啊', 1300, 1600], ['啊', 1600, 1900]], [1000, 1900]);
    const add = mergeWin([old], '[语音] [700,1200]啊(700,300)啊(1000,300)啊(1300,300)啊(1600,300)');
    assert.equal(add[0].win_start_ms, 700);
    assert.equal(add[0].win_end_ms, 1900);

    const del = mergeWin([old], '[语音] [1000,900]啊(1300,300)啊(1600,300)');
    assert.equal(del[0].win_start_ms, 1300);
    assert.equal(del[0].win_end_ms, 1900);
  });

  test('首尾同一次提交一起增删：两端各算各的', () => {
    const old = lineOf([['甲', 1000, 1500], ['乙', 1500, 2000], ['丙', 2000, 2500]], [1000, 2500]);
    const lines = mergeWin([old], '[语音] [1000,1500]子(500,500)甲(1000,500)乙(1500,500)');
    assert.equal(lines[0].win_start_ms, 500);
    assert.equal(lines[0].win_end_ms, 2000);
  });

  test('预检与提交同源：行首添字预检无 L1、提交通过', () => {
    const old = [mkModel('甲乙', 1000, 2000)];
    const text = '[语音] [1000,1000]丙(500,500)甲(1000,500)乙(1500,500)';
    const saved = {
      lines: S.lines, baseline: S.preBaseline, ed: el.draftEditor,
      bin: S.lineBin, cur: S.curLine, precheck: S.precheck, commitIssues: S.commitIssues
    };
    try {
      S.lines = old;
      S.lineBin = {};
      S.curLine = 0;
      S.commitIssues = null;
      el.draftEditor = { value: text };
      S.preBaseline = '__saved_baseline__';
      const pre = runPrecheck();
      assert.equal(pre.filter((i) => i.code === 'L1').length, 0, JSON.stringify(pre));
      const r = commitText();
      assert.equal(r.ok, true, JSON.stringify(r.issues));
      assert.equal(r.lines[0].win_start_ms, 500);
    } finally {
      S.lines = saved.lines;
      S.preBaseline = saved.baseline;
      S.lineBin = saved.bin;
      S.curLine = saved.cur;
      S.precheck = saved.precheck;
      S.commitIssues = saved.commitIssues;
      if (saved.ed === undefined) delete el.draftEditor;
      else el.draftEditor = saved.ed;
    }
  });

  test('预检对“只有字幕/空行”与提交同口径报 L0', () => {
    const saved = {
      lines: S.lines, baseline: S.preBaseline, ed: el.draftEditor,
      bin: S.lineBin, cur: S.curLine, precheck: S.precheck, commitIssues: S.commitIssues
    };
    try {
      S.lines = [mkModel('甲乙', 0, 1000)];
      S.lineBin = {};
      S.curLine = 0;
      S.commitIssues = null;
      el.draftEditor = { value: '[字幕] [0,100]只有字幕\n\n' };
      S.preBaseline = '__saved_baseline__';
      const pre = runPrecheck();
      assert.equal(pre.length, 1);
      assert.equal(pre[0].code, 'L0');
      assert.match(pre[0].message, /没有任何 \[语音\] 行/);
    } finally {
      S.lines = saved.lines;
      S.preBaseline = saved.baseline;
      S.lineBin = saved.bin;
      S.curLine = saved.cur;
      S.precheck = saved.precheck;
      S.commitIssues = saved.commitIssues;
      if (saved.ed === undefined) delete el.draftEditor;
      else el.draftEditor = saved.ed;
    }
  });

  test('只改括号、不动字：括号被首末字覆盖', () => {
    const old = mkModel('甲乙', 1000, 2000);
    const lines = mergeWin([old], '[语音] [600,2000]甲(1000,500)乙(1500,500)');
    assert.equal(lines[0].win_start_ms, 1000);
    assert.equal(lines[0].win_end_ms, 2000);
  });

  test('行尾字变晚：win_end 跟着末字走（不再保留宽窗口）', () => {
    const wide = mkModel('甲乙', 1000, 2000, { win_start_ms: 1000, win_end_ms: 3000 });
    const lines = mergeWin([wide], '[语音] [1000,2000]甲(1000,500)丙(1500,1000)');
    assert.equal(lines[0].win_start_ms, 1000);
    assert.equal(lines[0].win_end_ms, 2500);
  });

  test('行尾字变、时间不变：win_end 仍等于末字', () => {
    const old = mkModel('甲乙', 1000, 2000, { win_start_ms: 1000, win_end_ms: 2600 });
    const lines = mergeWin([old], '[语音] [1000,1600]甲(1000,500)丙(1500,500)');
    assert.equal(lines[0].win_start_ms, 1000);
    assert.equal(lines[0].win_end_ms, 2000);
  });

  test('回收站恢复的扩展字段没有 words：win_* 按字重算，不再拦 L1', () => {
    const old = mkModel('甲乙', 1000, 2000);
    const bin = {};
    mergeLines([old], [], bin); /* old -> 回收站（只存扩展字段，无 words / 时间） */
    const parsed = parsePreText('[语音] [5000,1000]甲(100,500)乙(600,400)');
    assert.equal(parsed.errors.length, 0);
    const r = mergeLines([], parsed.blocks, bin);
    assert.equal(r.added, 1);
    assert.equal(r.lines[0].kind, 'ocr'); /* 扩展字段确实从回收站恢复 */
    assert.equal(r.lines[0].win_start_ms, 100);
    assert.equal(r.lines[0].win_end_ms, 1000);
    assert.deepEqual(checkLines(r.lines), []);
  });

});

// ---------------------------------------------------------------- checks

/* 校验用最小行：words = [[字, start, end], ...]，win = [start, end]（缺省取首末字） */
function checkLineOf(words, win) {
  const ws = words.map(([char, s, e]) => ({ char, start_ms: s, end_ms: e }));
  return {
    words: ws,
    start_ms: ws[0].start_ms,
    end_ms: ws[ws.length - 1].end_ms,
    win_start_ms: win ? win[0] : ws[0].start_ms,
    win_end_ms: win ? win[1] : ws[ws.length - 1].end_ms
  };
}

describe('checks：blocksToLines', () => {
  test('取块的首末字与 win_*，不带扩展字段', () => {
    const blocks = parsePreText('[语音] [100,200]甲(100,50)乙(150,50)').blocks;
    assert.deepEqual(blocksToLines(blocks), [{
      start_ms: 100,
      end_ms: 200,
      words: [
        { char: '甲', start_ms: 100, end_ms: 150 },
        { char: '乙', start_ms: 150, end_ms: 200 }
      ],
      win_start_ms: 100,
      win_end_ms: 300
    }]);
  });
});

describe('checks：L1 行内', () => {
  test('窗口不再参与判据（D14 废）：括号与字不符也不报', () => {
    assert.deepEqual(checkLine(0, checkLineOf([['甲', 100, 200]], [300, 1000])), []);
    assert.deepEqual(checkLine(0, checkLineOf([['甲', 100, 200]], [0, 150])), []);
    assert.deepEqual(checkLine(0, checkLineOf([['甲', 50000, 50500]], [50000, 50000])), []);
  });

  test('字时长为 0 -> 报，带 token 与建议值', () => {
    const issues = checkLine(0, checkLineOf([['甲', 100, 100], ['乙', 200, 300]]));
    assert.equal(issues.length, 1);
    assert.match(issues[0].message, /时长为 0ms：甲\(100,0\) → 建议 甲\(100,100\)/);
  });

  test('相邻字交叉 -> 报，建议缩短前字 dur', () => {
    const issues = checkLine(0, checkLineOf([['甲', 100, 200], ['乙', 150, 250]]));
    assert.equal(issues.length, 1);
    assert.match(issues[0].message, /交叉（重叠 50ms）：甲\(100,100\) 与 乙\(150,100\) → 建议 甲\(100,50\)/);
  });

  test('两字 start 相同 -> 报「吸收不了」并建议后字让位', () => {
    const issues = checkLine(0, checkLineOf([['甲', 100, 200], ['乙', 100, 200]]));
    assert.equal(issues.length, 1);
    assert.match(issues[0].message, /吸收不了：甲\(100,100\) 与 乙\(100,100\) → 建议 乙\(200,100\)/);
  });

  test('倒挂 -> 报「吸收不了」', () => {
    const issues = checkLine(0, checkLineOf([['甲', 300, 400], ['乙', 100, 200]]));
    assert.equal(issues.length, 1);
    assert.match(issues[0].message, /吸收不了/);
  });

  test('首尾相接 / 正常有序 / 行内缝隙 -> 放行', () => {
    assert.deepEqual(checkLine(0, checkLineOf([['甲', 100, 200], ['乙', 200, 300]])), []);
    assert.deepEqual(checkLine(0, checkLineOf([['甲', 100, 200], ['乙', 250, 400]])), []);
  });

  test('没有字 -> L1 报，并给两个出口', () => {
    const issues = checkLine(0, { words: [], win_start_ms: 0, win_end_ms: 1000 });
    assert.equal(issues.length, 1);
    assert.match(issues[0].message, /没有任何字/);
    assert.match(issues[0].message, /删掉这条/);
  });
});

describe('checks：L2 行间', () => {
  test('正常有序 / 首尾相接 -> 放行', () => {
    assert.deepEqual(checkBetween([
      checkLineOf([['甲', 0, 1000]]),
      checkLineOf([['乙', 1200, 2000]])
    ]), []);
    assert.deepEqual(checkBetween([
      checkLineOf([['甲', 0, 1000]]),
      checkLineOf([['乙', 1000, 2000]])
    ]), []);
  });

  test('真重叠 -> 报后一块与前一一块', () => {
    const issues = checkBetween([
      checkLineOf([['甲', 0, 1000]]),
      checkLineOf([['乙', 500, 1500]])
    ]);
    assert.equal(issues.length, 1);
    assert.equal(issues[0].code, 'L2');
    assert.deepEqual(issues[0].blocks, [1, 2]);
    assert.equal(issues[0].block, 2);
  });

  test('两行 start 相同、end 不同 -> 报', () => {
    const issues = checkBetween([
      checkLineOf([['甲', 0, 1000]]),
      checkLineOf([['乙', 0, 500]])
    ]);
    assert.equal(issues.length, 1);
  });

  test('文本顺序倒挂（C 在 B 后但时间早）-> 报 C 与 B', () => {
    const issues = checkBetween([
      checkLineOf([['甲', 0, 1000]]),
      checkLineOf([['乙', 2000, 3000]]),
      checkLineOf([['丙', 500, 600]])
    ]);
    assert.equal(issues.length, 1);
    assert.deepEqual(issues[0].blocks, [2, 3]);
    assert.match(issues[0].message, /第 3 块与第 2 块/);
  });

  test('无长度的行由 L1 报，L2 跳过', () => {
    assert.deepEqual(checkBetween([
      checkLineOf([['甲', 1000, 1000]]),
      checkLineOf([['乙', 0, 500]])
    ]), []);
  });
});

describe('checks：问题分类 / 位置（右上角摘要用）', () => {
  test('问题类型文案', () => {
    assert.equal(issueLabel({ code: 'L0', message: '第 2 行无法识别' }), '语法错误');
    assert.equal(issueLabel({ code: 'DOT', message: '插字占位符' }), '插字占位符');
    assert.equal(issueLabel({ code: 'L2', message: '第 2 块与第 1 块时间交叉或倒挂' }), '行时间重叠/倒挂');
    assert.equal(issueLabel({ code: 'L1', message: '第 2 字与第 1 字交叉（重叠 50ms）' }), '字块重叠');
    assert.equal(issueLabel({ code: 'L1', message: '第 1 字「甲」时长为 0ms：甲(100,0) → 建议 甲(100,100)' }), '字时长为 0');
    assert.equal(issueLabel({ code: 'L1', message: '第 2 字「乙」start 100 不晚于第 1 字「甲」start 100，持续时间吸收不了' }), '字时间倒挂');
    assert.equal(issueLabel({ code: 'L1', message: '第 1 块没有任何字' }), '空行没有字');
    assert.equal(issueLabel({ code: 'BE', message: '后端' }), '后端体检');
  });

  test('问题位置文案', () => {
    assert.equal(issueWhere({ blocks: [8] }), '第 8 块');
    assert.equal(issueWhere({ blocks: [3, 4] }), '第 3–4 块');
    assert.equal(issueWhere({ blocks: [5, 3] }), '第 3–5 块');
    assert.equal(issueWhere({ block: 5, blocks: [] }), '第 5 块');
    assert.equal(issueWhere({ block: 0, blocks: [] }), '全文');
  });
});

describe('checks：checkLines / checkModel', () => {
  test('checkLines = 全部 L1 + L2（不是只报第一条）', () => {
    const issues = checkLines([
      checkLineOf([['甲', 100, 200], ['乙', 150, 250]]),
      checkLineOf([['丙', 100, 200], ['丁', 150, 250]])
    ]);
    assert.ok(issues.filter((i) => i.code === 'L1').length >= 2);
    assert.ok(issues.some((i) => i.code === 'L2'));
  });

  test('checkModel 拦插字占位符「※」，并带 L1/L2；「？」放行', () => {
    const issues = checkModel([
      mkModel('甲※', 0, 1000)
    ]);
    assert.equal(issues.length, 1);
    assert.equal(issues[0].code, 'DOT');
    assert.match(issues[0].message, /插字占位符「※」/);
    const q = checkModel([mkModel('甲？', 0, 1000)]);
    assert.equal(q.length, 0);
    const ph = checkModel([mkModel('？', 0, 1000)]);
    assert.equal(ph.length, 0);
  });
});

// ---------------------------------------------------------------- repair（D19：只改 dur，不动 start）

/* 逐字构造行：pairs = [[字, start, end], ...] */
function rline(pairs, extra) {
  const words = pairs.map(([char, s, e]) => ({ char, start_ms: s, end_ms: e }));
  return Object.assign({
    start_ms: words[0].start_ms,
    end_ms: words[words.length - 1].end_ms,
    text: pairs.map((p) => p[0]).join(''),
    words,
    win_start_ms: words[0].start_ms,
    win_end_ms: words[words.length - 1].end_ms
  }, extra || {});
}

describe('repair：行内交叉 / 新接缝 / 行间', () => {
  test('行内 3ms 交叉 -> 缩短前字 dur，start 一字不动', () => {
    const cand = [rline([['罩', 66720, 67003], ['婵', 67000, 67560]])];
    const r = repairLines(cand, cand, null);
    assert.deepEqual(r.lines[0].words, [
      { char: '罩', start_ms: 66720, end_ms: 67000 },
      { char: '婵', start_ms: 67000, end_ms: 67560 }
    ]);
    assert.equal(r.fixes.length, 1);
    assert.equal(r.fixes[0].kind, 'overlap');
    assert.equal(r.fixes[0].text, '第 1 块 第 1 字 罩(66720,283) → 罩(66720,280) ｜ 吸收 3ms 行内重叠');
  });

  test('既有接缝的缝隙：一律不动（用户有意留的缝隙不会被吃）', () => {
    const cand = [rline([['甲', 0, 200], ['乙', 230, 400]])];
    const r = repairLines(cand, cand, null);
    assert.equal(r.fixes.length, 0);
    assert.equal(r.lines[0].words[0].end_ms, 200);
  });

  test('新接缝的 ≤50ms 缝隙 -> 拉长前字补上', () => {
    const old = [rline([['甲', 0, 200], ['X', 200, 400]])];
    const cand = [rline([['甲', 0, 200], ['乙', 230, 400]])];
    const r = repairLines(cand, old, [0]);
    assert.equal(r.lines[0].words[0].end_ms, 230);
    assert.equal(r.fixes[0].kind, 'seamGap');
    assert.ok(SEAM_GAP_MS >= 30);
  });

  test('新接缝的大缝隙不吸收（搬字可能隔着一整句停顿）', () => {
    const old = [rline([['甲', 0, 200], ['X', 200, 400]])];
    const cand = [rline([['甲', 0, 200], ['乙', 900, 1000]])];
    const r = repairLines(cand, old, [0]);
    assert.equal(r.lines[0].words[0].end_ms, 200);
    assert.equal(r.fixes.length, 0);
  });

  test('行间交叉 -> 缩短前一末字；行间缝隙从不吸收', () => {
    const cand = [rline([['甲', 0, 200], ['乙', 200, 600]]), rline([['丙', 500, 900]])];
    const r = repairLines(cand, cand, null);
    assert.equal(r.lines[0].words[1].end_ms, 500);
    assert.equal(r.fixes[0].kind, 'l2');
    const gap = [rline([['甲', 0, 200]]), rline([['丙', 230, 400]])];
    assert.equal(repairLines(gap, gap, null).fixes.length, 0);
  });

  test('0 时长字 -> 按后字 start 补齐', () => {
    const cand = [rline([['甲', 0, 0], ['乙', 200, 400]])];
    const r = repairLines(cand, cand, null);
    assert.equal(r.lines[0].words[0].end_ms, SEAM_GAP_MS);
    assert.equal(r.fixes[0].kind, 'zeroDur');
  });

  test('同 start / 倒挂：原样不动，留给 checks 报', () => {
    const same = [rline([['甲', 100, 200], ['乙', 100, 200]])];
    const r1 = repairLines(same, same, null);
    assert.equal(r1.fixes.length, 0);
    assert.deepEqual(r1.lines[0].words[1], { char: '乙', start_ms: 100, end_ms: 200 });
    assert.ok(checkLines(r1.lines).some((i) => /吸收不了/.test(i.message)));

    const invert = [rline([['甲', 300, 400], ['乙', 100, 200]])];
    const r2 = repairLines(invert, invert, null);
    assert.equal(r2.fixes.length, 0);
    assert.ok(checkLines(r2.lines).length > 0);
  });

  test('行间压到 ≤0：不动，留给 checkBetween 报', () => {
    const cand = [rline([['甲', 200, 400]]), rline([['乙', 150, 300]])];
    const r = repairLines(cand, cand, null);
    assert.equal(r.fixes.length, 0);
    assert.equal(checkBetween(r.lines).length, 1);
  });

  test('不改输入对象（纯波形路径传的是模型浅拷贝）', () => {
    const cand = [rline([['甲', 0, 283], ['乙', 280, 840]])];
    const before = JSON.parse(JSON.stringify(cand));
    repairLines(cand, cand, null);
    assert.deepEqual(cand, before);
  });

  test('win_* 恒等于首末字', () => {
    const cand = [rline([['甲', 0, 200]], { win_start_ms: -50, win_end_ms: 900 })];
    const r = repairLines(cand, cand, null);
    assert.equal(r.lines[0].win_start_ms, 0);
    assert.equal(r.lines[0].win_end_ms, 200);
  });

  test('幂等：对修过的结果再跑一遍 0 处改动', () => {
    const cand = [rline([['甲', 0, 283], ['乙', 280, 840]]), rline([['丙', 900, 1000]])];
    const once = repairLines(cand, cand, null);
    assert.equal(once.fixes.length, 1);
    const twice = repairLines(once.lines, once.lines, null);
    assert.equal(twice.fixes.length, 0);
    assert.deepEqual(twice.lines, once.lines);
  });

  test('新块（无配对旧行）：行内缝隙按新接缝处理', () => {
    const r = repairLines([rline([['甲', 0, 200], ['乙', 230, 400]])], [], []);
    assert.equal(r.lines[0].words[0].end_ms, 230);
    assert.equal(r.fixes[0].kind, 'seamGap');
  });

  test('同一字的连锁修正合并成一条明细（不出现中间值）', () => {
    const cand = [
      rline([['甲', 0, 1000], ['乙', 1000, 1000]]),
      rline([['丙', 1020, 1120]])
    ];
    const r = repairLines(cand, cand, null);
    assert.equal(r.fixes.length, 1);
    assert.equal(r.fixes[0].text,
      '第 1 块 第 2 字 乙(1000,0) → 乙(1000,20) ｜ 行末字补 50ms＋让开 30ms 行间重叠');
    assert.equal(r.lines[0].words[1].end_ms, 1020);
    assert.equal(r.lines[1].words[0].start_ms, 1020);
  });

  test('自动校正不会把「能存」变成「不能存」（阻断数不增加）', () => {
    const cases = [
      [rline([['甲', 0, 283], ['乙', 280, 840]])],
      [rline([['甲', 0, 200], ['乙', 230, 400]])],
      [rline([['甲', 100, 200], ['乙', 100, 200]])],
      [rline([['甲', 300, 400], ['乙', 100, 200]])],
      [rline([['甲', 0, 200], ['乙', 200, 600]]), rline([['丙', 500, 900]])],
      [rline([['甲', 200, 400]]), rline([['乙', 150, 300]])],
      [rline([['甲', 100, 100]]), rline([['乙', 50, 60]])]
    ];
    for (let i = 0; i < cases.length; i++) {
      const before = checkLines(cases[i]).length;
      const after = checkLines(repairLines(cases[i], cases[i], null).lines).length;
      assert.ok(after <= before, 'case ' + i + '：' + before + ' -> ' + after);
    }
  });

  test('buildDoc 也派生 win_*（纯波形路径不再把旧窗口写盘）', () => {
    const saved = S.lines;
    try {
      S.lines = [rline([['甲', 0, 200]], { win_start_ms: -50, win_end_ms: 900 })];
      const doc = buildDoc();
      assert.equal(doc.lines[0].win_start_ms, 0);
      assert.equal(doc.lines[0].win_end_ms, 200);
    } finally {
      S.lines = saved;
    }
  });

  test('拆行（把下一行开头搬到上一行尾）：3ms 交叉被吸收，直接能存', () => {
    /* 旧：第 1 块 甲 乙 / 第 2 块 丙 丁 ；新：第 1 块 甲 乙 丙（新接缝 3ms 缝隙）/ 第 2 块 丁 */
    const old = [
      rline([['甲', 0, 1000], ['乙', 1000, 2000]]),
      rline([['丙', 2000, 3000], ['丁', 3000, 4000]])
    ];
    const text = [
      '[语音] [0,2000]甲(0,1000)乙(1000,1000)丙(1997,1000)',
      '[语音] [3000,1000]丁(3000,1000)'
    ].join('\n\n');
    const r = commitWith(text, old);
    assert.equal(r.ok, true, JSON.stringify(r.issues));
    assert.equal(r.fixes.length, 1);
    assert.equal(r.fixes[0].kind, 'overlap'); /* 截图那种：搬过来的字 start 早 3ms */
    assert.equal(r.lines[0].words[1].end_ms, 1997);
    assert.equal(r.lines[0].win_end_ms, 2997);
    assert.equal(r.lines[1].words[0].start_ms, 3000);
  });
});

// ---------------------------------------------------------------- 提交管线（§8.2 故障注入）

describe('commitText：L0 / 合并 / L1 / L2 串联', () => {
  const L1 = mkModel('甲乙', 0, 1000);
  const L2 = mkModel('丙丁', 1000, 2000);
  const L3 = mkModel('戊己庚', 2000, 2300);
  const L4 = mkModel('辛壬', 3000, 4000);
  const L5 = mkModel('癸子', 4000, 5000);
  const BASE = [L1, L2, L3, L4, L5];
  const BASE_TEXT = buildPreText(BASE);

  /* 把某个块（文本片段）插到第 n 个块之后 */
  function insertBlockAfter(text, n, blockText) {
    const blocks = text.split('\n\n');
    blocks.splice(n, 0, blockText);
    return blocks.join('\n\n');
  }

  test('3 处破损：L0 一次报 3 条，模型不动', () => {
    const text = [
      '[语音] [0,1000]甲(0,500)乙(500,500)',
      '[语音] 丙(1000,500)',
      '[语音] [2000,1000]',
      '[语音] [3000,1000]丁(3000,500)x'
    ].join('\n');
    const lines = [L1];
    const before = JSON.parse(JSON.stringify(lines));
    const r = commitWith(text, lines);
    assert.equal(r.ok, false);
    assert.equal(r.stage, 'L0');
    assert.equal(r.issues.length, 3);
    assert.equal(r.total, 3);
    assert.deepEqual(lines, before);
  });

  test('空文本 / 无语音行：拒绝提交（提示删工程）', () => {
    const r = commitWith('', [L1]);
    assert.equal(r.ok, false);
    assert.equal(r.stage, 'L0');
    assert.match(r.issues[0].message, /删除工程/);
  });

  test('文本不脏且模型为空：也拒绝提交（空模型保护覆盖两条路径）', () => {
    const r = commitWith('', [], { clean: true });
    assert.equal(r.ok, false);
    assert.equal(r.stage, 'L0');
    assert.match(r.issues[0].message, /删除工程/);
  });

  test('整段复制第 3 块插到它后面：L2 必须报（第 4 块与第 3 块）', () => {
    const text = insertBlockAfter(BASE_TEXT, 3, preBlockText(L3));
    const r = commitWith(text, BASE);
    assert.equal(r.ok, false);
    const l2 = r.issues.filter((i) => i.code === 'L2');
    assert.equal(l2.length, 1);
    assert.deepEqual(l2[0].blocks, [3, 4]);
    assert.match(l2[0].message, /第 4 块与第 3 块/);
  });

  test('复制后只把首字后移成倒挂：dur 修不掉，L1 报「吸收不了」', () => {
    const copy = '[语音] [2000,300]戊(2150,50)己(2100,100)庚(2200,100)';
    const text = insertBlockAfter(BASE_TEXT, 3, copy);
    const r = commitWith(text, BASE);
    assert.equal(r.ok, false);
    assert.equal(r.fixes.length, 0);
    assert.ok(r.issues.some((i) => i.code === 'L1' && /吸收不了/.test(i.message)), JSON.stringify(r.issues));
    assert.equal(r.lines[3].words[0].start_ms, 2150);
    assert.equal(r.lines[3].words[1].start_ms, 2100);
  });

  test('复制后把 [语音] 括号改成 21000,3000、字不动：窗口按字重算后通过', () => {
    const copy = '[语音] [21000,3000]戊(2000,100)己(2100,100)庚(2200,100)';
    const text = insertBlockAfter(BASE_TEXT, 3, copy);
    const r = commitWith(text, BASE);
    assert.equal(r.lines[3].win_start_ms, 2000);
    assert.equal(r.lines[3].win_end_ms, 2300);
    assert.ok(r.issues.every((i) => i.code === 'L2'), JSON.stringify(r.issues));
  });

  test('复制后整行平移到别处、字与括号全部改到位：L1/L2 都不报', () => {
    const copy = '[语音] [6000,300]戊(6000,100)己(6100,100)庚(6200,100)';
    const text = insertBlockAfter(BASE_TEXT, 5, copy);
    const r = commitWith(text, BASE);
    assert.equal(r.ok, true, JSON.stringify(r.issues));
    assert.equal(r.lines.length, 6);
    assert.deepEqual(r.lines[5].text, '戊己庚');
    assert.equal(r.lines[5].win_start_ms, 6000);
  });

  test('上一行 end == 下一行 start（首尾相接）：L2 放行', () => {
    const text = [
      '[语音] [0,1000]甲(0,500)乙(500,500)',
      '[语音] [1000,1000]丙(1000,500)丁(1500,500)'
    ].join('\n');
    assert.equal(commitWith(text, []).ok, true);
  });

  test('两行 start 相同、end 不同：L2 必须报', () => {
    const text = [
      '[语音] [0,1000]甲(0,500)乙(500,500)',
      '[语音] [0,500]丙(0,250)丁(250,250)'
    ].join('\n');
    const r = commitWith(text, []);
    assert.equal(r.ok, false);
    assert.ok(r.issues.some((i) => i.code === 'L2'));
  });

  test('文本顺序 A[0,1000] / B[2000,3000] / C[500,600]：L2 报 C 与 B', () => {
    const text = [
      '[语音] [0,1000]甲(0,500)乙(500,500)',
      '[语音] [2000,1000]丙(2000,500)丁(2500,500)',
      '[语音] [500,100]戊(500,50)己(550,50)'
    ].join('\n');
    const r = commitWith(text, []);
    assert.equal(r.ok, false);
    const l2 = r.issues.filter((i) => i.code === 'L2');
    assert.equal(l2.length, 1);
    assert.deepEqual(l2[0].blocks, [2, 3]);
  });

  test('相邻字交叉：自动缩短前字后通过', () => {
    const r = commitWith('[语音] [0,1000]甲(100,100)乙(150,100)', []);
    assert.equal(r.ok, true, JSON.stringify(r.issues));
    assert.equal(r.fixes[0].kind, 'overlap');
    assert.equal(r.lines[0].words[0].end_ms, 150);
    assert.equal(r.lines[0].words[1].start_ms, 150);
  });

  test('两字时间完全相同：dur 无解，L1 必须报并给建议值', () => {
    const r = commitWith('[语音] [0,1000]甲(100,100)乙(100,100)', []);
    assert.equal(r.ok, false);
    assert.equal(r.fixes.length, 0);
    assert.ok(r.issues.some((i) => i.code === 'L1' && /吸收不了/.test(i.message) && /建议 乙\(200,100\)/.test(i.message)),
      JSON.stringify(r.issues));
  });

  test('[语音] [50000,0]？(50000,0)：字时长为 0，自动补齐后通过', () => {
    const r = commitWith('[语音] [50000,0]？(50000,0)', []);
    assert.equal(r.ok, true, JSON.stringify(r.issues));
    assert.equal(r.fixes[0].kind, 'zeroDur');
    assert.equal(r.lines[0].words[0].end_ms, 50000 + 50);
  });

  test('[语音] [50000,0]甲(50000,500)：窗口不参与判据，行时长按字算', () => {
    const r = commitWith('[语音] [50000,0]甲(50000,500)', []);
    assert.equal(r.ok, true, JSON.stringify(r.issues));
    assert.equal(r.lines[0].start_ms, 50000);
    assert.equal(r.lines[0].end_ms, 50500);
    assert.equal(r.lines[0].win_end_ms, 50500);
  });

  test('某个字 end == start（插字残留）：自动按后字补齐', () => {
    const r = commitWith('[语音] [0,1000]甲(100,0)乙(200,300)', []);
    assert.equal(r.ok, true, JSON.stringify(r.issues));
    assert.equal(r.fixes[0].kind, 'zeroDur');
    assert.equal(r.lines[0].words[0].end_ms, 200);
  });

  test('只改 [字幕] 行括号为乱码：L0/L1/L2 都不报', () => {
    const text = '[字幕] [?]乱码\n[语音] [0,1000]甲(0,500)乙(500,500)';
    const r = commitWith(text, []);
    assert.equal(r.ok, true, JSON.stringify(r.issues));
    assert.equal(r.lines[0].ocr_text, '[?]乱码');
    assert.equal(r.lines[0].ocr_start_ms, null);
  });

  test('placeholder 行删掉上方 [字幕]：不复活 [字幕] ？', () => {
    const old = [mkModel('？', 0, 1000, { kind: 'placeholder', flags: ['no_voice'], ocr_text: '字幕甲' })];
    const r = commitWith('[语音] [0,1000]？(0,1000)', old);
    assert.equal(r.ok, true, JSON.stringify(r.issues));
    assert.equal(r.lines[0].kind, 'placeholder');
    assert.equal(buildPreText(r.lines).includes('[字幕]'), false);
  });

  test('删掉某行上方的 [字幕] 行：不报错，保存后文本里不再出现（删除生效）', () => {
    const old = [mkModel('甲乙', 0, 1000)];
    assert.ok(buildPreText(old).includes('[字幕]'));
    const text = '[语音] [0,1000]甲(0,500)乙(500,500)';
    const r = commitWith(text, old);
    assert.equal(r.ok, true, JSON.stringify(r.issues));
    assert.equal(r.lines[0].ocr_text, '');
    assert.equal(buildPreText(r.lines).includes('[字幕]'), false);
    assert.equal(r.removed, 0); // 只删字幕行不算删整行
  });

  test('文本末尾留一条孤立 [字幕]：不报错，行数不变', () => {
    const text = '[语音] [0,1000]甲(0,500)乙(500,500)\n\n[字幕] [0,10]孤';
    const r = commitWith(text, []);
    assert.equal(r.ok, true, JSON.stringify(r.issues));
    assert.equal(r.lines.length, 1);
  });

  test('[语音] 行上方没有 [字幕]：合法，ocr_text 为空', () => {
    const r = commitWith('[语音] [0,1000]甲(0,500)乙(500,500)', []);
    assert.equal(r.ok, true);
    assert.equal(r.lines[0].ocr_text, '');
    assert.equal(r.lines[0].ocr_start_ms, null);
    assert.equal(r.lines[0].ocr_end_ms, null);
  });

  test('提交被拦时内存模型保持原样（§3 关键顺序）', () => {
    const old = [L1, L2];
    const before = JSON.parse(JSON.stringify(old));
    const text = buildPreText(old) + '\n\n' + preBlockText(L1); // 复制首块 -> L2
    const r = commitWith(text, old);
    assert.equal(r.ok, false);
    assert.deepEqual(old, before);
  });

  test('合并顺序跟随文本；同时 L2 报倒挂', () => {
    const r = commitWith(buildPreText([L3, L1, L2]), [L1, L2, L3]);
    assert.equal(r.ok, false);
    assert.deepEqual(r.lines.map((l) => l.text), ['戊己庚', '甲乙', '丙丁']);
    const l2 = r.issues.filter((i) => i.code === 'L2');
    assert.equal(l2.length, 1);
    assert.deepEqual(l2[0].blocks, [1, 2]);
  });

  test('文本里出现插字占位符「※」：L0 拦', () => {
    const r = commitWith('[语音] [0,1000]甲(0,500)※(500,500)', []);
    assert.equal(r.ok, false);
    assert.equal(r.stage, 'L0');
    assert.match(r.issues[0].message, /插字占位符「※」/);
  });

  test('文本不脏：win_* 也被收成首末字（D14 废）', () => {
    const wide = mkModel('甲乙', 1000, 2000, { win_start_ms: 500, win_end_ms: 2500 });
    const text = buildPreText([wide]);
    const r = commitWith(text, [wide], { clean: true });
    assert.equal(r.ok, true, JSON.stringify(r.issues));
    assert.equal(r.lines[0].win_start_ms, 1000);
    assert.equal(r.lines[0].win_end_ms, 2000);
  });

  test('波形改首字后立即同步本行窗口，切文本改字仍可保存', () => {
    const saved = {
      lines: S.lines, baseline: S.preBaseline, ed: el.draftEditor, bin: S.lineBin,
      cur: S.curLine, word: S.curWord, rev: S.rev, dirty: S.dirty,
      undo: S.undo, redo: S.redo, duration: S.durationMs
    };
    const raf = globalThis.requestAnimationFrame;
    try {
      S.lines = [mkModel('甲乙', 2000, 3000, { win_start_ms: 1000, win_end_ms: 4000 })];
      S.curLine = 0;
      S.curWord = 0;
      S.durationMs = 0;
      S.preBaseline = null;
      S.undo = [];
      S.redo = [];
      S.lineBin = {};
      el.draftEditor = { value: '' };
      globalThis.requestAnimationFrame = function () { return 0; };
      editWordAt(0, 'start', 800);
      assert.equal(S.lines[0].start_ms, 800);
      assert.equal(S.lines[0].win_start_ms, 800);
      assert.equal(S.lines[0].win_end_ms, 3000);
      const base = buildPreText(S.lines);
      el.draftEditor.value = base.replace(']甲(', ']丙('); /* 只改 [语音] 的逐字 token */
      S.preBaseline = base;
      const r = commitText();
      assert.equal(r.ok, true, JSON.stringify(r.issues));
      assert.equal(r.lines[0].text, '丙乙');
    } finally {
      S.lines = saved.lines;
      S.preBaseline = saved.baseline;
      S.lineBin = saved.bin;
      S.curLine = saved.cur;
      S.curWord = saved.word;
      S.rev = saved.rev;
      S.dirty = saved.dirty;
      S.undo = saved.undo;
      S.redo = saved.redo;
      S.durationMs = saved.duration;
      if (saved.ed === undefined) delete el.draftEditor;
      else el.draftEditor = saved.ed;
      if (raf === undefined) delete globalThis.requestAnimationFrame;
      else globalThis.requestAnimationFrame = raf;
    }
  });

  test('提交被拦不改写会话回收站（lineBin 用副本合并）', () => {
    const saved = {
      lines: S.lines, baseline: S.preBaseline, ed: el.draftEditor,
      bin: S.lineBin, cur: S.curLine
    };
    try {
      S.lines = [L1, L2];
      S.lineBin = {};
      S.curLine = 0;
      /* 删掉 L1 并复制 L2 -> L2 报错；但 L1 不得进入会话回收站 */
      el.draftEditor = { value: buildPreText([L2]) + '\n\n' + preBlockText(L2) };
      S.preBaseline = '__saved_baseline__';
      const r = commitText();
      assert.equal(r.ok, false);
      assert.deepEqual(S.lineBin, {});
    } finally {
      S.lines = saved.lines;
      S.preBaseline = saved.baseline;
      S.lineBin = saved.bin;
      S.curLine = saved.cur;
      if (saved.ed === undefined) delete el.draftEditor;
      else el.draftEditor = saved.ed;
    }
  });

  test('提交成功返回回收站副本，供 saveAll 落定', () => {
    const r = commitWith(buildPreText([L2]), [L1, L2]);
    assert.equal(r.ok, true);
    assert.ok(r.bin && Object.keys(r.bin).length === 1, JSON.stringify(r.bin));
  });

  test('文本不脏也要跑 L1/L2：能修的自动修，修不掉的仍拦', () => {
    const bad = mkModel('甲乙', 0, 1000);
    bad.words = [
      { char: '甲', start_ms: 100, end_ms: 300 },
      { char: '乙', start_ms: 200, end_ms: 400 }
    ];
    bad.start_ms = 100;
    bad.end_ms = 400;
    bad.win_start_ms = 0;
    bad.win_end_ms = 1000;
    const text = buildPreText([bad]);
    const r = commitWith(text, [bad], { clean: true });
    assert.equal(r.ok, true, JSON.stringify(r.issues));
    assert.equal(r.fixes[0].kind, 'overlap');
    assert.equal(r.lines[0].words[0].end_ms, 200);

    /* 纯波形路径修不掉的那类（同 start）仍然拦 */
    const hard = mkModel('甲乙', 0, 1000);
    hard.words = [
      { char: '甲', start_ms: 100, end_ms: 300 },
      { char: '乙', start_ms: 100, end_ms: 400 }
    ];
    hard.start_ms = 100;
    hard.end_ms = 400;
    hard.win_start_ms = 0;
    hard.win_end_ms = 1000;
    const r2 = commitWith(buildPreText([hard]), [hard], { clean: true });
    assert.equal(r2.ok, false);
    assert.ok(r2.issues.some((i) => i.code === 'L1' && /吸收不了/.test(i.message)));
  });
});

// ---------------------------------------------------------------- editWordAt 贴合

describe('editWordAt：左闭右开贴合', () => {
  function withSandbox(fn) {
    const saved = {
      lines: S.lines, curLine: S.curLine, curWord: S.curWord,
      duration: S.durationMs, baseline: S.preBaseline,
      undo: S.undo, redo: S.redo, rev: S.rev, dirty: S.dirty
    };
    const raf = globalThis.requestAnimationFrame;
    try {
      S.durationMs = 0;
      S.preBaseline = null;
      S.undo = [];
      S.redo = [];
      globalThis.requestAnimationFrame = function () { return 0; };
      return fn();
    } finally {
      S.lines = saved.lines;
      S.curLine = saved.curLine;
      S.curWord = saved.curWord;
      S.durationMs = saved.duration;
      S.preBaseline = saved.baseline;
      S.undo = saved.undo;
      S.redo = saved.redo;
      S.rev = saved.rev;
      S.dirty = saved.dirty;
      if (raf === undefined) delete globalThis.requestAnimationFrame;
      else globalThis.requestAnimationFrame = raf;
    }
  }

  /* 两字之间留 100ms 空隙，用来验证“最多贴到邻字边界”，而不是边界再让 1ms。 */
  function gappedLine() {
    return [{
      start_ms: 1000, end_ms: 2000, text: '甲乙',
      words: [
        { char: '甲', start_ms: 1000, end_ms: 1400 },
        { char: '乙', start_ms: 1500, end_ms: 2000 }
      ],
      win_start_ms: 1000, win_end_ms: 2000
    }];
  }

  test('start 最左贴到前字 end（相接合法，不再 +1）', () => {
    withSandbox(() => {
      S.lines = gappedLine();
      S.curLine = 0;
      S.curWord = 1;
      editWordAt(1, 'start', 1300); /* 想拖进前字内部 */
      assert.equal(S.lines[0].words[1].start_ms, 1400); /* 甲.end */
    });
  });

  test('end 最右贴到后字 start（相接合法，不再 -1）', () => {
    withSandbox(() => {
      S.lines = gappedLine();
      S.curLine = 0;
      S.curWord = 0;
      editWordAt(0, 'end', 1600); /* 想拖进后字内部 */
      assert.equal(S.lines[0].words[0].end_ms, 1500); /* 乙.start */
    });
  });

  test('start 越过自身 end：交换后最多到后字 start', () => {
    withSandbox(() => {
      S.lines = [{
        start_ms: 1000, end_ms: 2000, text: '甲乙',
        words: [
          { char: '甲', start_ms: 1000, end_ms: 1500 },
          { char: '乙', start_ms: 1600, end_ms: 2000 }
        ],
        win_start_ms: 1000, win_end_ms: 2000
      }];
      S.curLine = 0;
      S.curWord = 0;
      const kind = editWordAt(0, 'start', 1700);
      assert.equal(kind, 'end');
      assert.equal(S.lines[0].words[0].start_ms, 1500); /* 旧 end 变新 start */
      assert.equal(S.lines[0].words[0].end_ms, 1600);   /* 后字 start，相接合法 */
    });
  });

  test('end 越过自身 start：交换后最多到前字 end', () => {
    withSandbox(() => {
      S.lines = [{
        start_ms: 1000, end_ms: 2000, text: '甲乙',
        words: [
          { char: '甲', start_ms: 1000, end_ms: 1400 },
          { char: '乙', start_ms: 1500, end_ms: 2000 }
        ],
        win_start_ms: 1000, win_end_ms: 2000
      }];
      S.curLine = 0;
      S.curWord = 1;
      const kind = editWordAt(1, 'end', 1300);
      assert.equal(kind, 'start');
      assert.equal(S.lines[0].words[1].start_ms, 1400); /* 前字 end，相接合法 */
      assert.equal(S.lines[0].words[1].end_ms, 1500);   /* 旧 start 变新 end */
    });
  });
});

// ---------------------------------------------------------------- 联动拖动（D18）

/* 联动口径（DESIGN §4.1 / D18）："推得动邻居才联动，退让只动自己"。
 * 可移动范围以被推邻居缩到只剩 1ms 为界，中间毫秒值原样生效（不是吸附到 1ms）。 */
describe('editWordAt：联动拖动（推不拉）', () => {
  function withLine(words, curWord, fn) {
    const saved = {
      lines: S.lines, curLine: S.curLine, curWord: S.curWord, duration: S.durationMs,
      baseline: S.preBaseline, undo: S.undo, redo: S.redo, rev: S.rev, dirty: S.dirty
    };
    const raf = globalThis.requestAnimationFrame;
    try {
      S.durationMs = 0;
      S.preBaseline = null;
      S.undo = [];
      S.redo = [];
      globalThis.requestAnimationFrame = function () { return 0; };
      S.lines = [{
        start_ms: words[0].start_ms,
        end_ms: words[words.length - 1].end_ms,
        text: words.map((w) => w.char).join(''),
        words,
        win_start_ms: words[0].start_ms,
        win_end_ms: words[words.length - 1].end_ms
      }];
      S.curLine = 0;
      S.curWord = curWord;
      return fn();
    } finally {
      S.lines = saved.lines;
      S.curLine = saved.curLine;
      S.curWord = saved.curWord;
      S.durationMs = saved.duration;
      S.preBaseline = saved.baseline;
      S.undo = saved.undo;
      S.redo = saved.redo;
      S.rev = saved.rev;
      S.dirty = saved.dirty;
      if (raf === undefined) delete globalThis.requestAnimationFrame;
      else globalThis.requestAnimationFrame = raf;
    }
  }

  const touching = () => [
    { char: '甲', start_ms: 1000, end_ms: 1400 },
    { char: '乙', start_ms: 1400, end_ms: 2000 }
  ];

  test('拖 start 向左：前字 end 跟着走', () => {
    withLine(touching(), 1, () => {
      editWordAt(1, 'start', 1100, { link: true });
      assert.equal(S.lines[0].words[0].end_ms, 1100);
      assert.equal(S.lines[0].words[1].start_ms, 1100);
    });
  });

  test('拖 end 向右：后字 start 跟着走', () => {
    withLine(touching(), 0, () => {
      editWordAt(0, 'end', 1600, { link: true });
      assert.equal(S.lines[0].words[0].end_ms, 1600);
      assert.equal(S.lines[0].words[1].start_ms, 1600);
    });
  });

  test('拖 start 向右：不联动，只造缺口', () => {
    withLine(touching(), 1, () => {
      editWordAt(1, 'start', 1600, { link: true });
      assert.equal(S.lines[0].words[0].end_ms, 1400);   /* 前字不动 */
      assert.equal(S.lines[0].words[1].start_ms, 1600);
    });
  });

  test('拖 end 向左：不联动，只造缺口', () => {
    withLine(touching(), 0, () => {
      editWordAt(0, 'end', 1200, { link: true });
      assert.equal(S.lines[0].words[0].end_ms, 1200);
      assert.equal(S.lines[0].words[1].start_ms, 1400);  /* 后字不动 */
    });
  });

  test('start 侧地板：邻居缩到 1ms 就停，中间值不吸附', () => {
    withLine(touching(), 1, () => {
      editWordAt(1, 'start', 1100, { link: true });
      assert.equal(S.lines[0].words[0].end_ms, 1100);   /* 拖到哪就是哪 */
      editWordAt(1, 'start', 0, { link: true });        /* 推过头 */
      assert.equal(S.lines[0].words[0].end_ms, 1001);   /* 甲正好剩 1ms */
      assert.equal(S.lines[0].words[1].start_ms, 1001);
    });
  });

  test('end 侧地板：后字缩到 1ms 就停', () => {
    withLine([
      { char: '甲', start_ms: 1000, end_ms: 1400 },
      { char: '乙', start_ms: 1400, end_ms: 1500 }
    ], 0, () => {
      editWordAt(0, 'end', 3000, { link: true });
      assert.equal(S.lines[0].words[0].end_ms, 1499);   /* 乙正好剩 1ms */
      assert.equal(S.lines[0].words[1].start_ms, 1499);
    });
  });

  test('缺口贴住后继续推：先只动自己，再联动', () => {
    const gapped = () => [
      { char: '甲', start_ms: 1000, end_ms: 1300 },
      { char: '乙', start_ms: 1400, end_ms: 2000 }
    ];
    withLine(gapped(), 1, () => {
      editWordAt(1, 'start', 1300, { link: true });   /* 刚好贴住前字 end */
      assert.equal(S.lines[0].words[0].end_ms, 1300);
      assert.equal(S.lines[0].words[1].start_ms, 1300);
      editWordAt(1, 'start', 1200, { link: true });   /* 继续往左 = 推前字 */
      assert.equal(S.lines[0].words[0].end_ms, 1200);
      assert.equal(S.lines[0].words[1].start_ms, 1200);
    });
  });

  test('不传 link（键盘 / I/O）：行为与今天一致，只夹取不联动', () => {
    withLine(touching(), 1, () => {
      editWordAt(1, 'start', 1100);
      assert.equal(S.lines[0].words[0].end_ms, 1400);   /* 前字不动 */
      assert.equal(S.lines[0].words[1].start_ms, 1400); /* 被前字 end 夹住 */
    });
  });

  test('零时长邻居：联动顺手把它补到 1ms', () => {
    withLine([
      { char: '甲', start_ms: 1000, end_ms: 1000 },
      { char: '乙', start_ms: 1000, end_ms: 2000 }
    ], 1, () => {
      editWordAt(1, 'start', 900, { link: true });
      assert.equal(S.lines[0].words[0].end_ms, 1001);   /* 甲补到 1ms */
      assert.equal(S.lines[0].words[1].start_ms, 1001);
    });
  });

  test('重叠坏数据不联动：向右拖 start 不会把前字往回拉', () => {
    withLine([
      { char: '甲', start_ms: 1000, end_ms: 1500 },
      { char: '乙', start_ms: 1200, end_ms: 2000 }
    ], 1, () => {
      editWordAt(1, 'start', 1300, { link: true });
      assert.equal(S.lines[0].words[0].end_ms, 1500);   /* 甲一动不动 */
      assert.equal(S.lines[0].words[1].start_ms, 1500); /* 走旧单侧夹取 */
      /* 数据已被夹成共线，再往左拖就该联动——证明是「共线前提」挡的，不是 link 没接线 */
      editWordAt(1, 'start', 1400, { link: true });
      assert.equal(S.lines[0].words[0].end_ms, 1400);
      assert.equal(S.lines[0].words[1].start_ms, 1400);
    });
  });

  test('重叠坏数据不联动：向左拖 end 不会把后字往前推', () => {
    withLine([
      { char: '甲', start_ms: 1000, end_ms: 2000 },
      { char: '乙', start_ms: 1500, end_ms: 3000 }
    ], 0, () => {
      editWordAt(0, 'end', 1600, { link: true });
      assert.equal(S.lines[0].words[1].start_ms, 1500);  /* 乙一动不动 */
      assert.equal(S.lines[0].words[0].end_ms, 1500);   /* 走旧单侧夹取 */
      /* 已夹成共线：再往右拖就必须联动 */
      editWordAt(0, 'end', 1700, { link: true });
      assert.equal(S.lines[0].words[0].end_ms, 1700);
      assert.equal(S.lines[0].words[1].start_ms, 1700);
    });
  });

  test('生产组合：noUndo + link（视图已压栈）不再自己压栈', () => {
    withLine(touching(), 1, () => {
      editWordAt(1, 'start', 1100, { link: true, noUndo: true });
      assert.equal(S.undo.length, 0);
      assert.equal(S.lines[0].words[0].end_ms, 1100);
      assert.equal(S.lines[0].words[1].start_ms, 1100);
    });
  });

  test('联动一次移动只压一步撤销，快照是编辑前', () => {
    withLine(touching(), 1, () => {
      editWordAt(1, 'start', 1100, { link: true });
      assert.equal(S.undo.length, 1);
      assert.equal(S.undo[0].lines[0].words[0].end_ms, 1400);
      assert.equal(S.undo[0].lines[0].words[1].start_ms, 1400);
    });
  });
});

describe('hitWordBoundary：紧贴邻居（联动预告）', () => {
  const t2x = (ms) => ms * 0.1;

  test('命中 start 时带出前字 end', () => {
    const lines = [{
      start_ms: 1000, end_ms: 2000, text: '甲乙',
      words: [
        { char: '甲', start_ms: 1000, end_ms: 1400 },
        { char: '乙', start_ms: 1400, end_ms: 2000 }
      ]
    }];
    const hit = hitWordBoundary(140, t2x, lines, 0, 1);
    assert.equal(hit.kind, 'start');
    assert.deepEqual(hit.link, { word: 0, kind: 'end' });
  });

  test('命中 end 时带出后字 start', () => {
    const lines = [{
      start_ms: 1000, end_ms: 2000, text: '甲乙',
      words: [
        { char: '甲', start_ms: 1000, end_ms: 1400 },
        { char: '乙', start_ms: 1400, end_ms: 2000 }
      ]
    }];
    const hit = hitWordBoundary(140, t2x, lines, 0, 0);
    assert.equal(hit.kind, 'end');
    assert.deepEqual(hit.link, { word: 1, kind: 'start' });
  });

  test('有缺口时不预告', () => {
    const lines = [{
      start_ms: 1000, end_ms: 2000, text: '甲乙',
      words: [
        { char: '甲', start_ms: 1000, end_ms: 1300 },
        { char: '乙', start_ms: 1400, end_ms: 2000 }
      ]
    }];
    const hit = hitWordBoundary(140, t2x, lines, 0, 1);
    assert.equal(hit.kind, 'start');
    assert.equal(hit.link, null);
  });

  test('重叠坏数据不预告（共线判据与编辑层同一把尺子）', () => {
    const lines = [{
      start_ms: 1000, end_ms: 2000, text: '甲乙',
      words: [
        { char: '甲', start_ms: 1000, end_ms: 1500 },
        { char: '乙', start_ms: 1200, end_ms: 2000 }
      ]
    }];
    const hit = hitWordBoundary(120, t2x, lines, 0, 1);
    assert.equal(hit.kind, 'start');
    assert.equal(hit.link, null);
  });
});

// ---------------------------------------------------------------- 插字紧贴分支

describe('插字紧贴分支：1ms 拒绝 / 2ms 接受', () => {
  function withWords(words, curWord, fn) {
    const saved = { lines: S.lines, curLine: S.curLine, curWord: S.curWord };
    try {
      S.lines = [{
        start_ms: 900, end_ms: 1100, text: words.map((w) => w.char).join(''),
        words, win_start_ms: 900, win_end_ms: 1100
      }];
      S.curLine = 0;
      S.curWord = curWord;
      return fn();
    } finally {
      S.lines = saved.lines;
      S.curLine = saved.curLine;
      S.curWord = saved.curWord;
    }
  }

  test('前添字：1ms 字拒绝；2ms 字拆成 1+1', () => {
    withWords([
      { char: '甲', start_ms: 900, end_ms: 1000 },
      { char: '乙', start_ms: 1000, end_ms: 1001 }
    ], 1, () => {
      assert.equal(opInsertWord(1), null); /* 1ms 分不出两段 */
      assert.equal(S.lines[0].words.length, 2);
    });
    withWords([
      { char: '甲', start_ms: 900, end_ms: 1000 },
      { char: '乙', start_ms: 1000, end_ms: 1002 }
    ], 1, () => {
      assert.ok(opInsertWord(1));
      const ws = S.lines[0].words;
      assert.equal(ws.length, 3);
      assert.deepEqual([ws[1].start_ms, ws[1].end_ms], [1000, 1001]);
      assert.deepEqual([ws[2].start_ms, ws[2].end_ms], [1001, 1002]);
    });
  });

  test('后添字：1ms 字拒绝；2ms 字拆成 1+1', () => {
    withWords([
      { char: '甲', start_ms: 1000, end_ms: 1001 },
      { char: '乙', start_ms: 1001, end_ms: 1100 }
    ], 0, () => {
      assert.equal(opInsertWordAfter(0), null); /* 1ms 分不出两段 */
      assert.equal(S.lines[0].words.length, 2);
    });
    withWords([
      { char: '甲', start_ms: 1000, end_ms: 1002 },
      { char: '乙', start_ms: 1002, end_ms: 1100 }
    ], 0, () => {
      assert.ok(opInsertWordAfter(0));
      const ws = S.lines[0].words;
      assert.equal(ws.length, 3);
      assert.deepEqual([ws[0].start_ms, ws[0].end_ms], [1000, 1001]);
      assert.deepEqual([ws[1].start_ms, ws[1].end_ms], [1001, 1002]);
    });
  });
});
