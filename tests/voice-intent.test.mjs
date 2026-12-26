import test from 'node:test';
import assert from 'node:assert/strict';
import { wantsVoiceReply } from '../host-tools/local-voice.mjs';

test('explicit voice commands are recognized across natural phrasings', () => {
  const positives = [
    '发语音', '发条语音给我', '发一条语音', '用语音', '请使用音频',
    '那你能用语音介绍一下自己吗', '你能不能语音介绍一下自己？', '你可以用语音解释一下吗？',
    '我想听你用语音介绍自己', '发条语音，内容就说：测试成功。',
    '请发一条语音，内容就说：测试成功。', '发一条语音，内容就说：测试成功。',
    '我妹妹字写得不好，用语音告诉她怎么练，简短即可', // command after a context clause
    '不是是你要使用音频告诉她', '对就是使用音频发给我', '用语音给发给我',
    '用语音告诉她怎么练字，简短一点就可以', '用语音告诉我怎么练字，简短一点',
    '你能用语音讲个故事吗', '用语音回复我一下', '那么用语音回答我',
  ];
  for (const text of positives) assert.equal(wantsVoiceReply(text), true, `expected voice: ${text}`);
});

test('mentions, capability questions and negations do not trigger voice', () => {
  const negatives = [
    '语音功能是什么', '语音怎么用', '你可以发语音吗', '你可以用语音吗', '你能不能发语音',
    '不要发语音', '别发语音给我', '不用语音回复', '你刚刚发的语音我听到了',
    '我刚才用语音叫你，你不习惯吗', '我平常需要用语音叫你', '对就是发给我，我给她听',
    '我想用文字回复', '我们来聊聊语音模块的设计',
  ];
  for (const text of negatives) assert.equal(wantsVoiceReply(text), false, `must stay text: ${text}`);
});

test('suffix punctuation and whitespace do not change the decision', () => {
  assert.equal(wantsVoiceReply('  用语音  '), true);
  assert.equal(wantsVoiceReply('请使用音频回复我!!'), true);
  assert.equal(wantsVoiceReply('不要用语音！！！'), false);
});
