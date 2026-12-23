type Anchor = { cssSelector: string; xpath: string; elementTag: string };

const { raw } = String;
const TAG = raw`[-\w.\u0080-\uffff]+`;
const ID = raw`\[@id=(?:'[^']*'|concat\('[^']*'(?:,"'",'[^']*')+\))\]`;
const NTH = raw`\[\d+\]`;
const XPATH = new RegExp(
  `^(?:(?://${TAG}(?:${ID}|${NTH})|/html/body)(?:/${TAG}${NTH}){0,6}|\\.(?:/${TAG}(?:${ID}|${NTH}))+)$`,
);

// A name as CSS.escape() writes it.
const NAME = raw`(?:[-\w\u0080-\uffff]|\\[\da-f]{1,6} |\\[^\n\da-f])`;
const PART = raw`(?:[#.]${NAME}+|\[[a-z-]+="${NAME}*"\]|[-\w\u0080-\uffff]+(?::nth-(?:child|of-type)\(\d+\))?)`;
const SELECTOR = new RegExp(`^${PART}(?:(?: >>>| >)? ${PART})*$`);
const ELEMENT = new RegExp(`^${TAG}$`);

// SitePing runs all three in every reader's browser, where a crafted one takes minutes.
// So only what its own generators write is kept, and the rest is replaced by what matches nothing.
export const safeAnchor = <T extends Anchor>(anchor: T): T => ({
  ...anchor,
  cssSelector: SELECTOR.test(anchor.cssSelector) ? anchor.cssSelector : ":not(*)",
  xpath: XPATH.test(anchor.xpath) ? anchor.xpath : "/..",
  elementTag: ELEMENT.test(anchor.elementTag) ? anchor.elementTag : "",
});
