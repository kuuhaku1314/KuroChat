// Run on the display text of a confirmed export only. Keep provider annotations
// and the contents of the files intact. The device downloads via its file card.
export function artifactReplyText(text: string) {
  const card = "见下方文件卡片";
  return text
    .replace(/!?\[[^[\]\r\n]{0,512}\]\([ \t]*<?(?:sandbox:\/|\/mnt\/data\/)(?:[^()\r\n]|\([^()\r\n]*\))*\)/gi, card)
    .replace(/<sandbox:\/[^<>\r\n]*>|(?<![\w/.?&=#%-])sandbox:\/[^\s<>\x60\])，。；：、！？）】》]*/gi, card);
}
