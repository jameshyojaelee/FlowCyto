/**
 * Compact, zero-dependency, pure-TypeScript XML parser & serializer
 * for Gating-ML 2.0, FlowJo .wsp, ACS TOC.xml, and GraphPad Prism .pzfx.
 */

export type XmlContentItem =
  | { kind: 'text'; text: string }
  | { kind: 'element'; node: XmlNode };

export interface XmlNode {
  tag: string;
  localName: string;
  attrs: Record<string, string>;
  children: XmlNode[];
  text: string;
  /** Exact interleaved untrimmed text nodes and child elements in document order (for lossless SVG / roxmltree parity). */
  content?: XmlContentItem[];
}

export interface ParseXmlOptions {
  /** Enforce strict XML 1.0 well-formedness (valid Char code points, strict entity checks, quoted unique attrs, no trailing content). */
  strictXml10?: boolean;
}

export function isValidXml10CodePoint(cp: number): boolean {
  return (
    cp === 0x09 ||
    cp === 0x0a ||
    cp === 0x0d ||
    (cp >= 0x20 && cp <= 0xd7ff) ||
    (cp >= 0xe000 && cp <= 0xfffd) ||
    (cp >= 0x10000 && cp <= 0x10ffff)
  );
}

function assertValidXml10Source(s: string): void {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff) {
      const next = i + 1 < s.length ? s.charCodeAt(i + 1) : 0;
      if (next < 0xdc00 || next > 0xdfff) {
        throw new Error(`Invalid lone high UTF-16 surrogate in XML at offset ${i}`);
      }
      i++;
      continue;
    }
    if (c >= 0xdc00 && c <= 0xdfff) {
      throw new Error(`Invalid lone low UTF-16 surrogate in XML at offset ${i}`);
    }
    if (!isValidXml10CodePoint(c)) {
      throw new Error(`Forbidden non-XML-1.0 character U+${c.toString(16).toUpperCase().padStart(4, '0')} at offset ${i}`);
    }
  }
}

function unescapeXmlStrict(s: string): string {
  const out: string[] = [];
  let pos = 0;
  while (pos < s.length) {
    const amp = s.indexOf('&', pos);
    if (amp < 0) {
      out.push(s.slice(pos));
      break;
    }
    if (amp > pos) out.push(s.slice(pos, amp));
    const semi = s.indexOf(';', amp + 1);
    if (semi < 0) {
      throw new Error(`Unescaped '&' or unterminated XML entity at offset ${amp}`);
    }
    const body = s.slice(amp + 1, semi);
    if (body === 'amp') out.push('&');
    else if (body === 'lt') out.push('<');
    else if (body === 'gt') out.push('>');
    else if (body === 'quot') out.push('"');
    else if (body === 'apos') out.push("'");
    else if (/^#[0-9]+$/.test(body)) {
      const cp = Number.parseInt(body.slice(1), 10);
      if (!Number.isSafeInteger(cp) || !isValidXml10CodePoint(cp)) {
        throw new Error(`XML numeric entity "&${body};" resolves to forbidden XML 1.0 character`);
      }
      out.push(String.fromCodePoint(cp));
    } else if (/^#[xX][0-9a-fA-F]+$/.test(body)) {
      const cp = Number.parseInt(body.slice(2), 16);
      if (!Number.isSafeInteger(cp) || !isValidXml10CodePoint(cp)) {
        throw new Error(`XML hex entity "&${body};" resolves to forbidden XML 1.0 character`);
      }
      out.push(String.fromCodePoint(cp));
    } else {
      throw new Error(`Unsupported or undeclared XML entity "&${body};"`);
    }
    pos = semi + 1;
  }
  return out.join('');
}

export function escapeXml(s: string): string {
  return s
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

export function unescapeXml(s: string): string {
  return s.replace(
    /&(?:#(\d+)|#[xX]([0-9a-fA-F]+)|(amp|lt|gt|quot|apos));/g,
    (match, dec: string | undefined, hex: string | undefined, named: string | undefined) => {
      if (dec !== undefined) {
        const cp = Number.parseInt(dec, 10);
        if (cp >= 0 && cp <= 0x10ffff) {
          try {
            return String.fromCodePoint(cp);
          } catch {
            return match;
          }
        }
        return match;
      }
      if (hex !== undefined) {
        const cp = Number.parseInt(hex, 16);
        if (cp >= 0 && cp <= 0x10ffff) {
          try {
            return String.fromCodePoint(cp);
          } catch {
            return match;
          }
        }
        return match;
      }
      switch (named) {
        case 'amp':
          return '&';
        case 'lt':
          return '<';
        case 'gt':
          return '>';
        case 'quot':
          return '"';
        case 'apos':
          return "'";
        default:
          return match;
      }
    },
  );
}

function getLocalName(tag: string): string {
  const idx = tag.indexOf(':');
  return idx >= 0 ? tag.slice(idx + 1) : tag;
}

export function getAttr(node: XmlNode, name: string): string | undefined {
  if (Object.prototype.hasOwnProperty.call(node.attrs, name)) return node.attrs[name];
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(node.attrs)) {
    if (k.toLowerCase() === lower || getLocalName(k).toLowerCase() === lower) {
      return v;
    }
  }
  return undefined;
}

export function findChildren(node: XmlNode, localName: string): XmlNode[] {
  const lower = localName.toLowerCase();
  return node.children.filter((c) => c.localName.toLowerCase() === lower);
}

export function findChild(node: XmlNode, localName: string): XmlNode | undefined {
  const lower = localName.toLowerCase();
  return node.children.find((c) => c.localName.toLowerCase() === lower);
}

export function findDescendants(node: XmlNode, localName: string): XmlNode[] {
  const lower = localName.toLowerCase();
  const out: XmlNode[] = [];
  const stack: XmlNode[] = [];
  for (let i = node.children.length - 1; i >= 0; i--) {
    stack.push(node.children[i]);
  }
  while (stack.length > 0) {
    const cur = stack.pop()!;
    if (cur.localName.toLowerCase() === lower) out.push(cur);
    for (let i = cur.children.length - 1; i >= 0; i--) {
      stack.push(cur.children[i]);
    }
  }
  return out;
}

export const MAX_XML_DEPTH = 512;

export function parseXml(rawXml: string, options?: ParseXmlOptions): XmlNode {
  const strict = options?.strictXml10 === true;
  if (strict) {
    assertValidXml10Source(rawXml);
  }
  // XML 1.0 §2.11 end-of-line normalization (\r\n and standalone \r -> \n) in strict mode
  const xml = strict && rawXml.includes('\r') ? rawXml.replace(/\r\n?/g, '\n') : rawXml;
  const decodeEntities = strict ? unescapeXmlStrict : unescapeXml;
  const len = xml.length;
  let pos = 0;

  const skipWs = () => {
    while (pos < len && /\s/.test(xml[pos])) pos++;
  };

  const skipDoctype = () => {
    pos += 9; // '<!DOCTYPE'
    let bracketDepth = 0;
    while (pos < len) {
      const ch = xml[pos];
      if (ch === '"' || ch === "'") {
        pos++;
        const endQ = xml.indexOf(ch, pos);
        if (endQ < 0) throw new Error('Unterminated quoted string in DOCTYPE declaration');
        pos = endQ + 1;
      } else if (ch === '[') {
        bracketDepth++;
        pos++;
      } else if (ch === ']') {
        if (bracketDepth > 0) bracketDepth--;
        pos++;
      } else if (ch === '>' && bracketDepth === 0) {
        pos++;
        return;
      } else {
        pos++;
      }
    }
    throw new Error('Unterminated DOCTYPE declaration');
  };

  const skipCommentsAndDecl = () => {
    while (pos < len) {
      skipWs();
      if (xml.startsWith('<?', pos)) {
        const end = xml.indexOf('?>', pos + 2);
        if (end < 0) throw new Error('Unterminated XML processing instruction');
        pos = end + 2;
      } else if (xml.startsWith('<!--', pos)) {
        const end = xml.indexOf('-->', pos + 4);
        if (end < 0) throw new Error('Unterminated XML comment');
        if (strict && xml.slice(pos + 4, end).includes('--')) {
          throw new Error('XML comment contains forbidden "--" sequence');
        }
        pos = end + 3;
      } else if (
        xml.slice(pos, pos + 9).toUpperCase() === '<!DOCTYPE' &&
        (pos + 9 >= len || /[\s[>]/.test(xml[pos + 9]))
      ) {
        skipDoctype();
      } else {
        break;
      }
    }
  };

  const readName = (): string => {
    const start = pos;
    while (pos < len && !/[\s/>=<]/.test(xml[pos])) pos++;
    return xml.slice(start, pos);
  };

  const parseOpeningTag = (): { node: XmlNode; selfClosing: boolean } => {
    if (xml[pos] !== '<') {
      throw new Error(`Expected '<' at offset ${pos}`);
    }
    pos++; // '<'
    const tag = readName();
    if (!tag) {
      throw new Error(`Empty or invalid XML tag name at offset ${pos}`);
    }
    const attrs: Record<string, string> = {};
    const seenAttrs = strict ? new Set<string>() : null;
    let selfClosing = false;
    let closed = false;

    while (pos < len) {
      skipWs();
      if (xml.startsWith('/>', pos)) {
        pos += 2;
        selfClosing = true;
        closed = true;
        break;
      }
      if (xml[pos] === '>') {
        pos++;
        closed = true;
        break;
      }
      const attrName = readName();
      if (!attrName) {
        throw new Error(`Unexpected character "${xml[pos]}" inside tag <${tag}> at offset ${pos}`);
      }
      if (seenAttrs) {
        if (seenAttrs.has(attrName)) {
          throw new Error(`Duplicate XML attribute "${attrName}" on <${tag}>`);
        }
        seenAttrs.add(attrName);
      }
      skipWs();
      let attrVal = '';
      if (xml[pos] === '=') {
        pos++;
        skipWs();
        const quote = xml[pos];
        if (quote === '"' || quote === "'") {
          pos++;
          const start = pos;
          const end = xml.indexOf(quote, start);
          if (end < 0) throw new Error(`Unterminated attribute value for ${attrName}`);
          const rawAttrSlice = xml.slice(start, end);
          if (strict && rawAttrSlice.includes('<')) {
            throw new Error(`Unescaped '<' inside attribute "${attrName}" on <${tag}>`);
          }
          attrVal = decodeEntities(rawAttrSlice);
          pos = end + 1;
        } else if (strict) {
          throw new Error(`Unquoted XML attribute value for "${attrName}" on <${tag}>`);
        } else {
          const start = pos;
          while (pos < len && !/[\s/>]/.test(xml[pos])) pos++;
          attrVal = decodeEntities(xml.slice(start, pos));
        }
      } else if (strict) {
        throw new Error(`Attribute "${attrName}" missing value on <${tag}>`);
      }
      Object.defineProperty(attrs, attrName, {
        value: attrVal,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }

    if (!closed) {
      throw new Error(`Unterminated opening tag <${tag}>`);
    }

    return {
      node: { tag, localName: getLocalName(tag), attrs, children: [], text: '', content: [] },
      selfClosing,
    };
  };

  const skipTrailingCommentsAndWs = () => {
    while (pos < len) {
      skipWs();
      if (pos >= len) break;
      if (xml.startsWith('<!--', pos)) {
        const end = xml.indexOf('-->', pos + 4);
        if (end < 0) throw new Error('Unterminated trailing XML comment');
        if (strict && xml.slice(pos + 4, end).includes('--')) {
          throw new Error('XML comment contains forbidden "--" sequence');
        }
        pos = end + 3;
      } else {
        throw new Error(`Unexpected trailing content after root closing tag at offset ${pos}`);
      }
    }
  };

  skipCommentsAndDecl();
  if (pos >= len || xml[pos] !== '<') {
    throw new Error(`Expected '<' at offset ${pos}`);
  }

  const first = parseOpeningTag();
  if (first.selfClosing) {
    if (strict) skipTrailingCommentsAndWs();
    return first.node;
  }

  const stack: Array<{ node: XmlNode; textParts: string[]; content: XmlContentItem[] }> = [
    { node: first.node, textParts: [], content: first.node.content! },
  ];

  const appendTextSegment = (entry: { textParts: string[]; content: XmlContentItem[] }, segment: string) => {
    if (segment.length === 0) return;
    entry.textParts.push(segment);
    const last = entry.content[entry.content.length - 1];
    if (last && last.kind === 'text') {
      last.text += segment;
    } else {
      entry.content.push({ kind: 'text', text: segment });
    }
  };

  while (stack.length > 0) {
    if (pos >= len) {
      const unclosed = stack[stack.length - 1].node.tag;
      throw new Error(`Unclosed XML tag <${unclosed}>`);
    }

    const top = stack[stack.length - 1];

    if (xml.startsWith('</', pos)) {
      pos += 2;
      skipWs();
      const closeTag = readName();
      skipWs();
      if (pos >= len || xml[pos] !== '>') {
        throw new Error(`Malformed closing tag </${closeTag}> at offset ${pos}`);
      }
      pos++;
      if (closeTag !== top.node.tag) {
        throw new Error(`Mismatched closing tag </${closeTag}> for <${top.node.tag}>`);
      }
      top.node.text = top.textParts.join('').trim();
      stack.pop();
      if (stack.length === 0) {
        if (strict) skipTrailingCommentsAndWs();
        return top.node;
      }
      const parent = stack[stack.length - 1];
      parent.node.children.push(top.node);
      parent.content.push({ kind: 'element', node: top.node });
    } else if (xml.startsWith('<!--', pos)) {
      const end = xml.indexOf('-->', pos + 4);
      if (end < 0) throw new Error('Unterminated XML comment');
      if (strict && xml.slice(pos + 4, end).includes('--')) {
        throw new Error('XML comment contains forbidden "--" sequence');
      }
      pos = end + 3;
    } else if (xml.startsWith('<![CDATA[', pos)) {
      const end = xml.indexOf(']]>', pos + 9);
      if (end < 0) throw new Error('Unterminated CDATA');
      appendTextSegment(top, xml.slice(pos + 9, end));
      pos = end + 3;
    } else if (xml.startsWith('<?', pos)) {
      if (strict) {
        throw new Error(`Forbidden XML processing instruction at offset ${pos}`);
      }
      const end = xml.indexOf('?>', pos + 2);
      if (end < 0) throw new Error('Unterminated XML processing instruction');
      pos = end + 2;
    } else if (xml[pos] === '<') {
      const child = parseOpeningTag();
      if (child.selfClosing) {
        top.node.children.push(child.node);
        top.content.push({ kind: 'element', node: child.node });
      } else {
        if (stack.length >= MAX_XML_DEPTH) {
          throw new Error(`XML nesting depth exceeds maximum (${MAX_XML_DEPTH})`);
        }
        stack.push({ node: child.node, textParts: [], content: child.node.content! });
      }
    } else {
      const nextLt = xml.indexOf('<', pos);
      const raw = nextLt >= 0 ? xml.slice(pos, nextLt) : xml.slice(pos);
      if (strict && raw.includes(']]>')) {
        throw new Error('XML text contains forbidden "]]>" sequence outside CDATA');
      }
      appendTextSegment(top, decodeEntities(raw));
      pos = nextLt >= 0 ? nextLt : len;
    }
  }

  return first.node;
}
