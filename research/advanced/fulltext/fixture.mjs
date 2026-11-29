export const topics = [
  { en: ['orbital', 'telescope'], th: ['ระบบสุริยะ', 'กล้องโทรทรรศน์'] },
  { en: ['light', 'scattering'], th: ['แสง', 'การกระเจิง'] },
  { en: ['seed', 'germination'], th: ['เมล็ด', 'การงอก'] },
  { en: ['basalt', 'mineral'], th: ['หิน', 'แร่ธาตุ'] },
  { en: ['sound', 'resonance'], th: ['เสียง', 'การสั่น'] },
  { en: ['ocean', 'salinity'], th: ['ทะเล', 'ความเค็ม'] },
  { en: ['binary', 'algorithm'], th: ['ระบบ', 'คอมพิวเตอร์'] },
  { en: ['polymer', 'tensile'], th: ['วัสดุ', 'ความแข็งแรง'] },
  { en: ['solvent', 'reaction'], th: ['สารละลาย', 'ปฏิกิริยา'] },
  { en: ['rainfall', 'climate'], th: ['ฝน', 'สภาพอากาศ'] },
  { en: ['compass', 'bearing'], th: ['เข็มทิศ', 'ทิศทาง'] },
  { en: ['bicycle', 'brake'], th: ['จักรยาน', 'เบรก'] },
];
const filler = ['study', 'sample', 'report', 'observed', 'measure', 'result', 'review', 'method', 'change', 'process'];
export function makeCorpus(count, { sections = 1 } = {}) {
  const rows = [];
  for (let i = 0; i < count; i++) {
    const topic = i % topics.length, secondary = (topic + 3 + i % 5) % topics.length;
    const main = topics[topic], other = topics[secondary], language = Math.floor(i / topics.length) % 4;
    const title = language === 0 ? main.th.join('') + 'รายงาน' : main.en.join(' ') + ' study';
    const pieces = [];
    const cycles = (3 + (Math.floor(i / 7) % 12)) * sections;
    for (let j = 0; j < cycles; j++) {
      const pair = j % 5 === 4 ? other : main;
      pieces.push(language === 0 || (language === 1 && j % 2) ? pair.th.join('') : pair.en.join(' '));
      pieces.push(filler[(i + j) % filler.length], 'specimen' + (i * 17 + j * 13) % 4096);
    }
    // Both words occur in every document; their adjacency is independently controlled.
    pieces.push(i % 997 === 0 ? 'signal echo' : 'signal distant reflection and delayed echo');
    rows.push({ id: String(i + 1).padStart(9, '0'), title, body: pieces.join(' '), topic, secondary, language });
  }
  return rows;
}
export const queries = [
  { name: 'rare-and', text: 'orbital telescope', mode: 'and', relevantTopic: 0 },
  { name: 'weighted-title', text: 'light scattering', mode: 'and', relevantTopic: 1 },
  { name: 'or-two-topics', text: 'basalt bicycle', mode: 'or' },
  { name: 'phrase-common', text: 'signal echo', mode: 'phrase' },
  { name: 'ordered-near', text: 'signal echo', mode: 'near', slop: 4 },
  { name: 'reversed-phrase', text: 'echo signal', mode: 'phrase' },
  { name: 'thai-word', text: 'กล้องโทรทรรศน์', mode: 'and', relevantTopic: 0 },
  { name: 'thai-multiple', text: 'เมล็ด การงอก', mode: 'and', relevantTopic: 2 },
  { name: 'mixed-script', text: 'แสง scattering', mode: 'and', relevantTopic: 1 },
  { name: 'typo-term', text: 'orbital telescpoe', mode: 'and', maxEdits: 1, maxExpansions: 32, relevantTopic: 0 },
  { name: 'absent', text: 'unobtainiumxyz', mode: 'and' },
  { name: 'repeat-term', text: 'study study', mode: 'phrase' },
];
