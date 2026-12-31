// Numbers written the way they are said, for the downloadable voice only. The model misreads
// digits next to units, versions and money; the screen keeps the original text. Where the reading depends on
// meaning (option 2번 or twice 2번, a 3장 chapter or three sheets), the digits stay and the model decides.
/** Every Korean word the conversion writes. */
const KO = {
  digits: '영일이삼사오육칠팔구',
  places: ['', '십', '백', '천'],
  groups: ['', '만', '억', '조'],
  units: {
    KB: '킬로바이트', MB: '메가바이트', GB: '기가바이트', TB: '테라바이트',
    GiB: '기비바이트', MiB: '메비바이트', ms: '밀리초', '%': '퍼센트',
    GHz: '기가헤르츠', MHz: '메가헤르츠', kHz: '킬로헤르츠', Hz: '헤르츠',
    px: '픽셀', km: '킬로미터', kg: '킬로그램', cm: '센티미터', mm: '밀리미터',
    fps: '프레임', '°C': '도',
  } as Record<string, string>,
  currencies: { '$': '달러', '₩': '원', '€': '유로', '¥': '엔' } as Record<string, string>,
  /** Counters that take 한, 두, 세. */
  native: '개 명 시간 시 번째 살 마리 곳 군데 가지 종류 건 배 글자 자리 사람 칸 잔 병 채 벌 달'.split(' '),
  /** What can follow such a counter without making it another word, as 개발 does. */
  particles: '가간고과까나는다당도동든들라랑로를마만며면밖부뿐서씩야였에여예와요으은을의이인일입전정중짜째쯤하한후뒤',
  /** Counted or numbered depending on the sentence, so left as written. */
  ambiguous: '번 대 장 권 줄'.split(' '),
  /** Words that start like a counter but are not counted with it, such as 2개국 and 2시즌. */
  compounds: '개월 개국 개년 시즌 시리즈 달러'.split(' '),
  /** Other words a number can stand before. */
  others: '년 월 일 분 초 주 층 호 차'.split(' '),
  /** Written with a leading zero in dates and times, and said without it. */
  clock: '월 일 시 분 초'.split(' '),
  ones: ['', '한', '두', '세', '네', '다섯', '여섯', '일곱', '여덟', '아홉'],
  alone: ['', '하나', '둘', '셋', '넷'],
  tens: ['', '열', '스물', '서른', '마흔', '쉰', '예순', '일흔', '여든', '아흔'],
  twenty: '스무',
  first: '첫',
  june: '유',
  october: '시',
  month: '월',
  year: '년',
  day: '일',
  cent: '센트',
  point: ' 점 ',
  minus: '마이너스 ',
  version: '버전',
  from: '에서 ',
};

function spell(value: string): string {
  return value.replace(/\d/g, d => KO.digits[Number(d)]);
}

function integer(value: string): string {
  if (value.startsWith('0') || value.length > 16) return spell(value);
  const parts: string[] = [];
  for (let end = value.length, group = 0; end > 0; end -= 4, group++) {
    let part = '';
    for (let i = Math.max(0, end - 4); i < end; i++) {
      const d = Number(value[i]);
      const place = end - i - 1;
      if (d) part += (d === 1 && place ? '' : KO.digits[d]) + KO.places[place];
    }
    if (part) parts.unshift((group === 1 && part === '일' ? '' : part) + KO.groups[group]);
  }
  return parts.join(' ');
}

function decimal(value: string): string {
  const [whole, fraction] = value.split('.');
  return integer(whole) + (fraction ? KO.point + spell(fraction) : '');
}

function money(value: string, symbol: string): string {
  const [whole, fraction = ''] = value.split('.');
  const significant = fraction.match(/^\d*[1-9]/)?.[0] ?? '';
  if (symbol === '$' && whole === '0' && significant && significant.length <= 2) {
    return integer(String(Number(significant.padEnd(2, '0')))) + ' ' + KO.cent;
  }
  return decimal(whole + '.' + significant) + ' ' + KO.currencies[symbol];
}

function count(value: string, counter: string, standalone: boolean): string {
  const n = Number(value);
  if (value.startsWith('0') || n >= 100 || value.includes('.')) return decimal(value);
  if (!standalone && n === 20) return KO.twenty;
  if (!standalone && counter === '번째' && n === 1) return KO.first;
  const last = n % 10;
  const full = KO.alone[last];
  return KO.tens[Math.floor(n / 10)] + (standalone && full ? full : KO.ones[last]);
}

function month(value: string): string {
  return (value === '6' ? KO.june : value === '10' ? KO.october : integer(value)) + KO.month;
}

// Consume complete numeric runs, including protected phone numbers and ratios.
const number = String.raw`\d+(?:,\d{3}(?!\d))*(?:\.\d+)*`;
const protectedForm = String.raw`\d+(?:-\d+){2,}|\d+(?:\.\d+)*(?::\d+)+|\d+(?:\/\d+)+|\d{3,4}-\d{4}(?!\d)`;
// Longer words first where one starts another.
const suffix = [...Object.keys(KO.units), ...KO.compounds, ...KO.native, ...KO.ambiguous, ...KO.others].join('|');
const token = new RegExp(
  String.raw`([-−]?)(${KO.version}[ \t]*[vV]?|[vV$₩€¥])?(?:(${protectedForm})|(${number})` +
  // A spaced dash separates two things; only a tilde or an attached dash makes a range.
  String.raw`(?:([ \t]*(?:${suffix}))?(?:[ \t]*[~～][ \t]*|[–-])(${number}))?` +
  String.raw`([ \t]*(?:${suffix})(?![a-zA-Z_]))?)`, 'g',
);

function isAddress(value: string): boolean {
  const parts = value.split('.');
  return parts.length === 4 && parts.every(p => p.length <= 3 && +p <= 255);
}

export function spokenKorean(text: string): string {
  if (!/\d/.test(text)) return text;
  return text.replace(token, (raw, sign, prefix, special, first, firstUnit, last, tail, start) => {
    const before = text[start - 1] ?? '';
    const end = start + raw.length;
    const after = text[end] ?? '';
    const unit = tail?.trim() ?? '';
    // Korean dates and times can run together, as in 6월6일 or 12시30분.
    const adjacent = unit && !KO.units[unit] && /\d/.test(after);
    if (/\w/.test(before) || (!adjacent && /\w/.test(after)) || /^-[a-zA-Z_]/.test(text.slice(end, end + 2))) return raw;
    const date = /^(\d{4})([-.])(0[1-9]|1[0-2])\2(0[1-9]|[12]\d|3[01])$/.exec(special ?? first);
    if (date && !sign && !prefix && !last && !unit) return integer(date[1]) + KO.year + ' ' + month(String(+date[3])) + ' ' + integer(String(+date[4])) + KO.day;
    if (special) return raw;

    const left: string = first.replace(/,/g, '');
    const right: string = last?.replace(/,/g, '') ?? '';
    if (!prefix && (isAddress(left) || isAddress(right))) return raw;
    // A hyphen between bare numbers is as likely a section or score as a range.
    if (right && !firstUnit && !unit && /\d[ \t]*-/.test(raw)) return raw;
    if (KO.ambiguous.includes(unit)) return raw;
    const hangul = /[가-힣]/.test(after);
    // A counter is taken only when attached to its number and not starting another word: 11 시작, 3 개발.
    if (KO.native.includes(unit) && (tail !== unit || (hangul && !KO.particles.includes(after)))) return raw;
    // The same for a spaced 월 or 일: 10 일부, 10 월간.
    if ((unit === '월' || unit === '일') && tail !== unit && hangul) return raw;
    // A short number before a word not listed here is left to the model, as in 3등.
    if (!unit && !sign && !prefix && !right && hangul && /^\d\d?$/.test(left)) return raw;
    // 2025.12월 is a year and a month, V8 is a name, and 버전 2개 counts versions.
    if ((unit === '월' && (left.includes('.') || right.includes('.'))) || (prefix === 'V' && !left.includes('.'))) return raw;
    if (prefix?.startsWith(KO.version) && unit) return raw;
    const minus = !sign ? '' : before && !/[\s([{=:,]/.test(before) ? sign : KO.minus;
    const currency = KO.currencies[prefix];
    // $100만 is a hundred 만, not 100 dollars 만; $1.5 billion is not 1.5 dollars.
    if (currency && /^[ \t]*(?:[십백천만억조]|(?:thousand|million|billion|trillion)\b)/i.test(text.slice(end, end + 12))) return raw;
    const version = prefix && !currency;
    function read(value: string, ending = '', standalone = false): string {
      const parts = value.split('.');
      const keep = standalone ? '' : ending;
      if (version || parts.length > 2) return parts.map(integer).join(KO.point) + keep;
      if (currency) return money(value, prefix) + keep;
      const counter = ending.trim();
      if (KO.clock.includes(counter) && /^0\d$/.test(value)) value = String(Number(value));
      if (counter === '월') return month(value);
      // Hours past noon are said as 이십 시, not 스무 시.
      const native = KO.native.includes(counter) && !(counter === '시' && Number(value) > 12);
      const spoken = native ? count(value, counter, standalone) : decimal(value);
      if (standalone || !counter) return spoken;
      // A calendar year runs together; 2년 stays apart so it does not sound like a slur.
      if (counter === '일' || (counter === '년' && Number(value) >= 1000)) return spoken + counter;
      return spoken + ' ' + (KO.units[counter] ?? counter);
    }
    // Not said twice when the sentence already names it, as in 버전은 v2.
    const lead = minus + (version && !/버전[은는이가을를도의]?[ \t]*$/.test(text.slice(Math.max(0, start - 8), start)) ? KO.version + ' ' : '');
    const range = right ? read(left, firstUnit || tail, !firstUnit) + KO.from : '';
    return lead + range + read(right || left, tail) + (adjacent ? ' ' : '');
  });
}

const english: Record<string, string> = {
  KB: 'kilobytes', MB: 'megabytes', GB: 'gigabytes', TB: 'terabytes', ms: 'milliseconds', MHz: 'megahertz', GHz: 'gigahertz',
};

/** English needs far less: plain numbers are read correctly, glued units, dotted versions and cent amounts are not. */
export function spokenEnglish(text: string): string {
  return text
    .replace(/\b([Vv]ersion )?v(\d+(?:\.\d+)+)/g, (_, named: string | undefined, version: string) => `${named ?? 'version '}${version}`)
    .replace(/(?<![A-Za-z])\$0\.(\d\d)(?![\dA-Za-z]| ?(?:thousand|million|billion|trillion)\b)/g, (_, cents: string) => `${Number(cents)} ${cents === '01' ? 'cent' : 'cents'}`)
    .replace(/(?<![\w.,])(\d+(?:[.,]\d+)*) ?(KB|MB|GB|TB|ms|MHz|GHz)(?![A-Za-z])/g,
      (_, value: string, unit: string) => `${value} ${value === '1' ? english[unit]!.replace(/s$/, '') : english[unit]}`);
}
