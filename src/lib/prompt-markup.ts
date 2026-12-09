// 問題文の中の下線部は <u>…</u> で書いておく。画面では下線として描き、読み上げ・採点・履歴では記号を取り除く。
const UNDERLINE_PATTERN = /<u>([\s\S]*?)<\/u>/g;

/** 問題文を、下線部の部分とそれ以外に分ける（下線部は underline: true）。 */
export function splitUnderline(text: string): Array<{ text: string; underline: boolean }> {
  const parts: Array<{ text: string; underline: boolean }> = [];
  let last = 0;
  for (const match of text.matchAll(UNDERLINE_PATTERN)) {
    if (match.index > last) parts.push({ text: text.slice(last, match.index), underline: false });
    parts.push({ text: match[1], underline: true });
    last = match.index + match[0].length;
  }
  if (last < text.length) parts.push({ text: text.slice(last), underline: false });
  return parts;
}

/** 下線の記号を取り除いた、ふつうの文字列にする。 */
export function stripUnderline(text: string): string {
  return text.replace(UNDERLINE_PATTERN, "$1");
}
