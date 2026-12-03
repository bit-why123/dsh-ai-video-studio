/**
 * 冒烟测试：不起真实网络请求，只验证「工具注册 → 参数校验 → 落盘 → 状态」
 * 这条链路是通的。跑法：node test/smoke.mjs
 */
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

const { apply, inject } = await import('../index.js');

const tools = new Map();
const ctx = {
  tools: { register: (t) => { tools.set(t.name, t); return { name: t.name }; }, list: () => [] },
  logger: { info() {}, warn() {} }
};

apply(ctx, {});
assert.deepEqual(inject, ['tools']);
const expected = ['studio_start', 'studio_storyboard', 'studio_image', 'studio_video', 'studio_voice', 'studio_assemble', 'studio_status'];
for (const name of expected) assert.ok(tools.has(name), `缺少工具 ${name}`);
console.log('✓ 注册了', tools.size, '个工具');

// 每个工具的契约：name/description/parameters/output.render/output.schema
for (const [name, tool] of tools) {
  assert.equal(typeof tool.name, 'string');
  assert.ok(tool.description.length > 20, `${name} description 太短`);
  assert.equal(tool.parameters.type, 'object');
  assert.equal(typeof tool.output.render, 'function', `${name} 缺 output.render`);
  assert.ok(tool.output.schema, `${name} 缺 output.schema`);
  assert.equal(typeof tool.execute, 'function');
}
console.log('✓ 全部工具契约完整');

const workspace = await mkdtemp(path.join(tmpdir(), 'studio-smoke-'));
try {
  const start = tools.get('studio_start');
  const started = await start.execute({ script: '一只猫在雨夜的霓虹街头慢慢走过，回头看了一眼镜头。', aspect: '9:16' });
  assert.ok(!started.isError, started.value?.text);
  const text = started.value.text;
  assert.match(text, /工程已建/);
  console.log('✓ studio_start:', text.split('\n')[0]);

  const slug = /工程已建：\*\*(.+?)\*\*/.exec(text)[1];
  console.log('  slug =', slug);

  const board = tools.get('studio_storyboard');
  const written = await board.execute({
    project: slug,
    shots: [
      { on_screen: '雨夜霓虹街头，橘猫踩水走过，低机位', copy: '这座城从来不下雨。', seconds: 4 },
      { on_screen: '橘猫停步回头，逆光，镜头推近', copy: '它只是在找回家的路。', seconds: 3 }
    ]
  });
  assert.ok(!written.isError, written.value?.text);
  assert.match(written.value.text, /2 镜/);
  console.log('✓ studio_storyboard: 2 镜');

  const status = tools.get('studio_status');
  const report = await status.execute({ project: slug });
  const reportText = report.value.text;
  assert.match(reportText, /0\/2/);
  assert.match(reportText, /studio_image/);
  console.log('✓ studio_status 进度正确');

  const list = await status.execute({});
  assert.match(list.value.text, new RegExp(slug));
  console.log('✓ studio_status 列表包含工程');

  // 生图/生视频：没配密钥时必须给出可读的 NO_PROVIDER，而不是崩
  const img = await tools.get('studio_image').execute({ project: slug, shots: ['s01'] });
  assert.ok(img.isError);
  assert.match(img.value.text, /NO_PROVIDER|失败/);
  console.log('✓ 无密钥时生图给出可读错误');

  const asm = await tools.get('studio_assemble').execute({ project: slug });
  assert.ok(asm.isError);
  assert.match(asm.value.text, /没有|ffmpeg|NOTHING/);
  console.log('✓ 无素材时合成给出可读错误');

  const missing = await status.execute({ project: '不存在的工程' });
  assert.ok(missing.isError);
  assert.match(missing.value.text, /找不到工程/);
  console.log('✓ 不存在的工程给出提示');
} finally {
  await rm(workspace, { recursive: true, force: true });
}

console.log('\n全部通过。');
