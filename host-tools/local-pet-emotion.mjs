/**
 * SurfCore pet MVP emotion director (local, deterministic, zero model cost).
 *
 * The main conversation model should keep its own voice. This lightweight layer
 * only chooses which outward expression the character should show in the pet.
 * Later an LLM tagger can replace this without changing the renderer protocol:
 *   { emotion: 'neutral' | 'shy' | 'annoyed' | 'sad', intensity: 0..1 }
 */

export const PET_EMOTIONS = Object.freeze(['neutral', 'shy', 'annoyed', 'sad']);

const CUES = {
  shy: {
    user: /(?:好可爱|真可爱|可爱|好漂亮|真漂亮|漂亮|好看|真美|好美|迷人|心动|喜欢你|爱你|想你了|好想你|亲亲|抱抱|贴贴|摸摸头|摸摸你|摸摸|夸夸你|夸夸|你好乖|真乖|好乖|真棒|好棒|好厉害|真厉害|好能干|真能干|好温柔|真温柔|宝贝|小可爱|亲爱的|你真好|对我真好|谢谢你|投喂|给你糖|脸红|害羞|被撩|撒娇)/g,
    reply: /(?:才没有|才不是|别乱说|别胡说|少来|不许笑|别笑|哪有那么|说什么呢|你、你|脸都红了|害羞|随你怎么想|别夸我)/g,
    weight: 1,
  },
  annoyed: {
    user: /(?:笨蛋|傻瓜|讨厌鬼|烦人|好烦|真烦|烦死了|闭嘴|给我听话|听话嘛|欺负你|欺负一下|戳你|戳戳|欠揍|不乖|捣乱|别碰|过分了|坏蛋|小坏蛋|拿捏你|使唤你|命令你|再这样|再说一遍|凶我|惹我|气我|生气|炸毛|讨厌)/g,
    reply: /(?:哼|少来这套|想得美|别碰|不许|讨厌|烦死|再说一遍试试|关你|管得着|要你管|不许再|别闹|够了|你才)/g,
    weight: 1,
  },
  sad: {
    user: /(?:难过|伤心|想哭|哭了|流泪|委屈|孤独|孤单|寂寞|没人陪|没人理|没人要|没人爱我|冷落|失望|辜负|失败|崩溃|心累|好累|难受|好痛苦|不要你|不想要你|不理你了|离开你|走了算了|分手|失恋|被骂|被欺负|欺负我|讨厌自己|没意思|不想活|活不下去|不想说话|不用你管|滚开|滚)/g,
    reply: /(?:对不起|抱歉|别难过|我会在|我在呢|心疼|难受吗|别哭|低落|原来你这么)/g,
    weight: 1.1,
  },
};

function cueCount(text, pattern) {
  try {
    const re = new RegExp(pattern.source, pattern.flags.includes('g') ? pattern.flags : pattern.flags + 'g');
    const hits = String(text ?? '').match(re);
    return hits ? hits.length : 0;
  } catch {
    return 0;
  }
}

/**
 * Pick one of the four MVP expression states from the owner's message and the
 * pet's reply. Explicit negative feelings in the owner's message (sadness,
 * being ignored, harsh words) take priority over playful teasing cues.
 */
export function inferPetEmotion({ userText = '', replyText = '' } = {}) {
  const user = String(userText ?? '').trim();
  const reply = String(replyText ?? '').trim();
  const scores = {};
  for (const [name, rule] of Object.entries(CUES)) {
    // The message from the owner is the primary cue. The reply is a small tie-breaker
    // so a bland answer does not erase a clear emotional stimulus.
    scores[name] = (cueCount(user, rule.user) * rule.weight) + (cueCount(reply, rule.reply) * 0.55);
  }
  const best = Object.entries(scores).sort((a, b) => b[1] - a[1])[0];
  if (!best || best[1] < 1) return { emotion: 'neutral', intensity: 0 };
  const [emotion, score] = best;
  let intensity = 0.55 + Math.min(0.3, (score - 1) * 0.11);
  if (/[!！]{2,}|[？?]{2,}|[!！][？?]|[？?][!！]/.test(user)) intensity += 0.08;
  if (user.length <= 24 && score >= 2) intensity += 0.04;
  return { emotion, intensity: Math.round(Math.min(0.95, Math.max(0.45, intensity)) * 100) / 100 };
}
