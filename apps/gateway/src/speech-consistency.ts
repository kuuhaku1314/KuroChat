// The Realtime transcript describes a spoken rendition. Compare the words and
// quantities independently so formatting variants don't mask a changed value.
const hanDigits = "零一二三四五六七八九";
const hanUnits: Record<string, number> = { 十: 10, 百: 100, 千: 1000 };
const smallNumbers = "zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen".split(" ");
const tens = "twenty thirty forty fifty sixty seventy eighty ninety".split(" ");
const compoundNumber = new RegExp("\\b(" + tens.join("|") + ")(?:[ -](" + smallNumbers.slice(1, 10).join("|") + "))?\\b", "g");

function hanNumber(value: string) {
  const digits = value.replace(/[〇两]/g, char => char === "〇" ? "零" : "二");
  if (!/[十百千]/.test(digits)) return Array.from(digits, char => hanDigits.indexOf(char)).join("");
  // Don't guess abbreviated quantities such as 一千二, or merge a list into one number.
  if (/[百千][一二三四五六七八九]$/.test(digits)) return value;
  let total = 0;
  let lastUnit = Infinity;
  let pending = 0;
  for (const char of digits) {
    const unit = hanUnits[char];
    if (unit) {
      if (unit >= lastUnit || (!pending && (unit !== 10 || total))) return value;
      total += (pending || 1) * unit;
      lastUnit = unit;
      pending = 0;
    } else {
      if (pending) return value;
      pending = hanDigits.indexOf(char);
    }
  }
  return String(total + pending);
}

function normalize(text: string) {
  return text.normalize("NFKC").toLowerCase()
    .replace(/[−‐‑]/g, "-")
    .replace(/\bgpt-(?=\d)/g, "gpt ")
    .replace(/(\d),(?=\d{3}(?:\D|$))/g, "$1")
    .replace(/零下(?=[零〇一二两三四五六七八九十\d])/g, "-")
    .replace(/千米/g, "公里")
    .replace(/千克/g, "公斤")
    .replace(/百分之|[零〇一二两三四五六七八九十百千]+/g, word => word === "百分之" ? word : hanNumber(word))
    .replace(compoundNumber, (_, multiple, digit) =>
      String((tens.indexOf(multiple) + 2) * 10 + (digit ? smallNumbers.indexOf(digit) : 0)))
    .replace(/\b[a-z]+\b/g, word => {
      const number = smallNumbers.indexOf(word);
      return number < 0 ? word : String(number);
    })
    .replace(/(?<!\d)(\d{4})[-/]0?([1-9]|1[0-2])[-/]0?([1-9]|[12]\d|3[01])(?!\d)/g, "$1年$2月$3日")
    .replace(/(\d)\s*(?:点|時|时)半/g, "$1:30")
    .replace(/(\d)\s*(?:点|時|时)\s*(\d{1,2})\s*分/g, (_, hour, minute) => hour + ":" + minute.padStart(2, "0"))
    .replace(/(?<!\d)0(\d:[0-5]\d)(?!\d)/g, "$1")
    .replace(/(\d)\s*(?:点|point)\s*(?=\d)/g, "$1.")
    .replace(/百分之\s*(\d+(?:\.\d+)?)/g, "$1%")
    .replace(/(\d)\s*(?:%|percent\b)/g, "$1%")
    .replace(/(?:负|\bminus\b|\bnegative\b|-)\s*(?=\p{Sc}?\s*\d)/gu, "-")
    .replace(/(\p{Sc})\s+(?=\d)/gu, "$1")
    .replace(/(\d)\s*(?:摄氏度|°\s*c\b|degrees? celsius\b)/g, "$1°C")
    .replace(/(\d)\s*(?:公斤|kilograms?\b)/g, "$1kg")
    .replace(/(\d)\s*(?:公里|kilometers?\b)/g, "$1km")
    .replace(/(\d)\s*(?:兆字节|megabytes?\b)/g, "$1mb")
    .replace(/(\d)\s*(?:吉字节|gigabytes?\b)/g, "$1gb");
}

function spokenParts(text: string) {
  const normalized = normalize(text);
  const amounts = normalized.match(/[+-]?\p{Sc}?\d+(?:[.:/-]\d+)*%?/gu) ?? [];
  const words = normalized.replace(/[^\p{L}\p{M}\p{N}\p{Sc}]/gu, "");
  return { amounts: amounts.join("|"), words };
}

export function matchesSpokenScript(script: string, transcript: string) {
  if (!transcript.trim()) return false;
  if (script === transcript) return true;
  const expected = spokenParts(script);
  const heard = spokenParts(transcript);
  if (expected.amounts !== heard.amounts) return false;
  if (expected.words === heard.words) return true;
  // Permit brief conversational insertions without accepting a rewritten
  // answer, a dropped sentence, or an extra negation.
  const extra = heard.words.length - expected.words.length;
  if (extra < 1 || extra > 8 || !expected.words) return false;
  let start = 0;
  while (start < expected.words.length && expected.words[start] === heard.words[start]) start++;
  if (expected.words.slice(start) !== heard.words.slice(start + extra)) return false;
  return /^(?:是这样(?:的)?|如下|嗯|啊|呢|哦|吧|well|okay)$/.test(heard.words.slice(start, start + extra));
}
