// Smoke test for the NEW-image logic: baseline -> say -> waitImage.
//
// The previous run proved the plumbing works but also exposed a bug: the newest
// picture on the page is the PREVIOUS generation unless we snapshot the page
// first. So this test takes a baseline, sends a brand-new prompt, and expects
// waitImage to reject every pre-existing image node.
import { doubaoStatus, doubaoSeticle, doubaoSay, doubaoWaitImage, doubaoBaseline } from './gui-bridge.mjs';

const OUT = 'out/smoke_yuedong.png';
const BASE = '.tmp/baseline.json';

const PROMPT = [
  '生成图片：夜间的苏州园林月洞门，门框内正对着一株盛开的红枫，',
  '前景石阶上有落下的红叶，暖黄色庭灯亮起，空气中有细微的雾气粒子，',
  '对称构图，主体居中，电影感打光，浅景深，35mm 胶片质感，高细节，无水印，4K',
].join('');

const step = async (label, fn) => {
  const t0 = Date.now();
  try {
    const r = await fn();
    console.log(`OK   ${label}  ${Date.now() - t0}ms  ${JSON.stringify(r)}`);
    return r;
  } catch (e) {
    console.log(`FAIL ${label}  ${Date.now() - t0}ms  ${e.message}`);
    if (e.detail) console.log('     ' + JSON.stringify(e.detail).slice(0, 600));
    process.exitCode = 1;
    return null;
  }
};

await step('status', () => doubaoStatus());
await step('baseline', () => doubaoBaseline(BASE));
await step('setimage', () => doubaoSeticle('image'));
await step('say', () => doubaoSay(PROMPT));
await step('waitImage', () => doubaoWaitImage(OUT, { timeoutSec: 180, baseline: BASE }));
